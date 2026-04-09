import type EventEmitter from "eventemitter3";
import type {
  BotEvents,
  MidpointUpdatedEvent,
  LpSpreadCalculatedEvent,
  LpDumpCompletedEvent,
  EventStartedEvent,
  MarketPhaseChangedEvent,
} from "../domain/events";
import type { MarketId } from "../domain/market";
import type { Config } from "../domain/config";
import type { StateStore } from "../core/state";
import type { LogAdapter } from "../domain/log";
import type { Engine } from "./index";
import { isMidpointSafeToQuote } from "../pure/lp-spread";

/**
 * LP Spread Engine — book-anchored pricing.
 *
 * Strategy:
 *   bid = bestBid - tick   (always one tick behind the best bid)
 *   ask = bestAsk + tick   (always one tick behind the best ask)
 *
 * This is the simplest viable LP strategy: we never improve the best
 * bid/ask, never sit at the same level, and always stay one tick behind.
 * No target spread ratio, no rounding ambiguity, no clamping needed.
 *
 * The s/v ratio becomes a pure function of the market's own spread,
 * which we filter for at market selection time (see reward scanner).
 *
 * Re-post triggers:
 *   - Initial placement (no orders yet)
 *   - Best bid/ask changed (book moved, our orders are stale)
 *   - Dump completed (orders were cancelled, need fresh ones)
 *   - Live mode started (switch to wider spread offset)
 */

export type LpSpreadEngineDeps = {
  bus: EventEmitter<BotEvents>;
  store: StateStore;
  config: Config;
  log: LogAdapter;
};

export function createLpSpreadEngine({
  bus,
  store,
  config,
  log,
}: LpSpreadEngineDeps): Engine {
  // Track last emitted spread per market to avoid redundant re-posts
  const lastEmitted = new Map<MarketId, LpSpreadCalculatedEvent>();
  // Track markets that are in live mode (wider offset)
  const liveModeMarkets = new Set<MarketId>();

  // ─── Core Calculation ─────────────────────────────────────────────

  function calculateForMarket(
    marketId: MarketId,
    forceTrigger: "drift" | "dump_reset" | "initial" | null,
  ): void {
    const state = store.getState();
    const market = state.markets[marketId];
    const marketConfig = state.marketConfigs[marketId];

    if (market === undefined || marketConfig === undefined) return;
    if (market.midpoint === 0) return;
    if (market.circuitBreaker.tripped) return;
    if (market.phase !== "ACTIVE" && market.phase !== "LIVE") return;

    // Don't quote at extreme midpoints (< 0.10 or > 0.90)
    if (!isMidpointSafeToQuote(market.midpoint)) {
      log.info(
        { marketId, midpoint: market.midpoint },
        "Midpoint outside safe range [0.10, 0.90] — suppressing spread",
      );
      return;
    }

    // Need best bid/ask from the book to anchor our orders
    if (market.bestBid <= 0 || market.bestAsk <= 0) {
      log.debug({ marketId }, "No best bid/ask yet — waiting for book data");
      return;
    }

    // Decide whether to emit
    const activeOrderList = Object.values(market.activeOrders);
    const hasOrders = activeOrderList.length > 0;
    const trigger = forceTrigger
      ?? (!hasOrders ? "initial" : null);

    // If we have orders and no force trigger, check if the book moved
    if (trigger === null && hasOrders) {
      const existingBid = activeOrderList.find((o) => o.side === "BUY");
      const existingAsk = activeOrderList.find((o) => o.side === "SELL");
      const expectedBid = computeBidPrice(market.bestBid, market.tickSize);
      const expectedAsk = computeAskPrice(market.bestAsk, market.tickSize);

      if (
        existingBid !== undefined && existingBid.price === expectedBid &&
        existingAsk !== undefined && existingAsk.price === expectedAsk
      ) {
        // Orders are where they should be — no action needed
        return;
      }
      // Book moved — fall through to re-post with "drift" trigger
    }

    const effectiveTrigger = trigger ?? "drift";

    // Normal mode: place AT the best bid/ask (ticksBehind = 0) to minimise s/v.
    // We sit at the back of the queue behind existing resting depth.
    // Live mode: wider offset to reduce fill risk on in-play markets.
    const isLive = liveModeMarkets.has(marketId);
    const ticksBehind = isLive
      ? config.eventSchedule.liveTicksBehind ?? 3
      : config.lp.spreadTickOffset;

    const tick = market.tickSize;
    const bidPrice = computeBidPrice(market.bestBid, tick, ticksBehind);
    const askPrice = computeAskPrice(market.bestAsk, tick, ticksBehind);

    const totalSpread = askPrice - bidPrice;
    const spreadRatio = marketConfig.rewardsMaxSpread > 0
      ? (totalSpread / 2) / marketConfig.rewardsMaxSpread
      : 0;

    // Validate
    if (
      bidPrice <= 0 ||
      askPrice >= 1 ||
      !Number.isFinite(bidPrice) ||
      !Number.isFinite(askPrice) ||
      totalSpread <= 0
    ) {
      log.warn(
        { marketId, bidPrice, askPrice, totalSpread },
        "Invalid LP spread — skipping",
      );
      return;
    }

    // At s/v >= 1.0 the reward score is zero — placing orders wastes capital
    // and exposes us to fill risk for no reward. Log and skip.
    if (spreadRatio >= 1.0) {
      log.info(
        { marketId, spreadRatio: spreadRatio.toFixed(3), bestBid: market.bestBid, bestAsk: market.bestAsk },
        "Book too wide (s/v ≥ 1.0, score = 0) — suppressing orders",
      );
      return;
    }

    // Deduplicate: skip if prices are identical to last emission
    const last = lastEmitted.get(marketId);
    if (
      last !== undefined &&
      last.bidPrice === bidPrice &&
      last.askPrice === askPrice &&
      effectiveTrigger !== "dump_reset"
    ) {
      return;
    }

    const event: LpSpreadCalculatedEvent = {
      marketId,
      bidPrice,
      askPrice,
      totalSpread,
      spreadRatio,
      trigger: effectiveTrigger,
      timestamp: new Date(),
    };

    lastEmitted.set(marketId, event);

    log.info(
      {
        marketId,
        bid: bidPrice.toFixed(4),
        ask: askPrice.toFixed(4),
        bestBid: market.bestBid.toFixed(4),
        bestAsk: market.bestAsk.toFixed(4),
        totalSpread: totalSpread.toFixed(4),
        spreadRatio: spreadRatio.toFixed(3),
        ticksBehind,
        trigger: effectiveTrigger,
        isLive,
      },
      "LP spread calculated",
    );

    bus.emit("lp:spread-calculated", event);
  }

  // ─── Price Helpers ────────────────────────────────────────────────

  function computeBidPrice(bestBid: number, tick: number, ticksBehind = 0): number {
    const tickDecimals = Math.round(-Math.log10(tick));
    const tickMult = Math.pow(10, tickDecimals);
    return Math.round((bestBid - tick * ticksBehind) * tickMult) / tickMult;
  }

  function computeAskPrice(bestAsk: number, tick: number, ticksBehind = 0): number {
    const tickDecimals = Math.round(-Math.log10(tick));
    const tickMult = Math.pow(10, tickDecimals);
    return Math.round((bestAsk + tick * ticksBehind) * tickMult) / tickMult;
  }

  // ─── Event Handlers ───────────────────────────────────────────────

  function onMidpointUpdated(event: MidpointUpdatedEvent): void {
    // React to real-time book changes immediately via WebSocket.
    // No periodic tick needed — if the book doesn't move, orders stay valid.
    calculateForMarket(event.marketId, null);
  }

  function onDumpCompleted(event: LpDumpCompletedEvent): void {
    log.info(
      {
        marketId: event.marketId,
        spreadCost: event.spreadCost.toFixed(4),
        size: event.size,
      },
      "Dump completed — re-posting symmetric orders",
    );
    calculateForMarket(event.marketId, "dump_reset");
  }

  /**
   * When a market transitions to ACTIVE, immediately calculate the spread.
   *
   * This closes a race condition: the first midpoint:updated arrives while the
   * market is still ELIGIBLE (so the spread engine ignores it). By the time the
   * event-schedule engine promotes the market to ACTIVE on the next tick:spread,
   * the midpoint hasn't changed — so no new midpoint:updated fires and the
   * spread engine never runs. Listening to phase changes breaks this deadlock.
   */
  function onPhaseChanged(event: MarketPhaseChangedEvent): void {
    if (event.newPhase === "ACTIVE") {
      log.info(
        { marketId: event.marketId, reason: event.reason },
        "Market activated — calculating initial spread",
      );
      calculateForMarket(event.marketId, "initial");
    }
  }

  function onEventStarted(event: EventStartedEvent): void {
    if (event.liveModeEnabled) {
      liveModeMarkets.add(event.marketId);
      log.info({ marketId: event.marketId }, "Live mode enabled — switching to wide spreads");
      calculateForMarket(event.marketId, "initial");
    } else {
      log.info({ marketId: event.marketId }, "Event started, live mode off — staying flat");
    }
  }

  return {
    start(): Promise<void> {
      bus.on("midpoint:updated", onMidpointUpdated);
      bus.on("lp:dump-completed", onDumpCompleted);
      bus.on("schedule:event-started", onEventStarted);
      bus.on("market:phase-changed", onPhaseChanged);
      log.info({}, "LP Spread engine started (book-anchored mode)");
      return Promise.resolve();
    },

    /**
     * Startup sweep — called by the bootstrap after ALL engines have
     * started and registered their bus listeners.
     *
     * Markets restored from DB as ACTIVE already have midpoints (set by
     * book snapshots during reconciliation), but no market:phase-changed
     * event fires for them — they were ACTIVE before we started listening.
     * Without this sweep the spread engine sits idle until the book
     * happens to move for those markets.
     */
    onReady(): void {
      const state = store.getState();
      let sweptCount = 0;
      for (const marketId of Object.keys(state.marketConfigs)) {
        const market = state.markets[marketId];
        if (
          market !== undefined &&
          (market.phase === "ACTIVE" || market.phase === "LIVE") &&
          market.midpoint > 0
        ) {
          calculateForMarket(marketId, "initial");
          sweptCount++;
        }
      }
      if (sweptCount > 0) {
        log.info(
          { sweptCount },
          "Startup sweep: calculated initial spreads for already-active markets",
        );
      }
    },

    stop(): Promise<void> {
      bus.removeListener("midpoint:updated", onMidpointUpdated);
      bus.removeListener("lp:dump-completed", onDumpCompleted);
      bus.removeListener("schedule:event-started", onEventStarted);
      bus.removeListener("market:phase-changed", onPhaseChanged);
      lastEmitted.clear();
      liveModeMarkets.clear();
      log.info({}, "LP Spread engine stopped");
      return Promise.resolve();
    },
  };
}
