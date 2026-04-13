import type EventEmitter from "eventemitter3";
import type {
  BotEvents,
  MidpointUpdatedEvent,
  LpSpreadCalculatedEvent,
  LpDumpCompletedEvent,
  MarketPhaseChangedEvent,
} from "../domain/events";
import type { MarketId } from "../domain/market";
import type { StateStore } from "../core/state";
import type { LogAdapter } from "../domain/log";
import type { Engine } from "./index";
import { isMidpointSafeToQuote } from "../pure/lp-spread";

/**
 * LP Spread Engine — book-anchored pricing.
 *
 * Strategy:
 *   bid = bestBid   (rounded to tick — joins the best bid)
 *   ask = bestAsk   (rounded to tick — joins the best ask)
 *
 * We place GTC PostOnly orders at the best bid/ask. PostOnly guarantees
 * we are always the maker — if the book moves and our price would cross
 * the spread, the exchange rejects the order instead of filling us as a
 * taker. The depth-shield walk (order-manager-engine) may step us back
 * from the best level when there is insufficient USDC queued ahead of us.
 *
 * The s/v ratio becomes a pure function of the market's own spread,
 * which we filter for at market selection time (see reward scanner).
 *
 * Re-post triggers:
 *   - Initial placement (no orders yet)
 *   - Best bid/ask changed (book moved, our orders are stale)
 *   - Dump completed (orders were cancelled, need fresh ones)
 */

export type LpSpreadEngineDeps = {
  bus: EventEmitter<BotEvents>;
  store: StateStore;
  log: LogAdapter;
};

export function createLpSpreadEngine({
  bus,
  store,
  log,
}: LpSpreadEngineDeps): Engine {
  // Track last emitted spread per market to avoid redundant re-posts
  const lastEmitted = new Map<MarketId, LpSpreadCalculatedEvent>();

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
    if (market.phase !== "ACTIVE") return;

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

    // Quote AT the best bid/ask. The depth-shield walk in order-manager-engine
    // steps us back only as far as needed to have enough USDC queued ahead.
    const tick = market.tickSize;
    const bidPrice = computeBidPrice(market.bestBid, tick);
    const askPrice = computeAskPrice(market.bestAsk, tick);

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
        trigger: effectiveTrigger,
      },
      "LP spread calculated",
    );

    bus.emit("lp:spread-calculated", event);
  }

  // ─── Price Helpers ────────────────────────────────────────────────

  function computeBidPrice(bestBid: number, tick: number): number {
    const tickDecimals = Math.round(-Math.log10(tick));
    const tickMult = Math.pow(10, tickDecimals);
    return Math.round(bestBid * tickMult) / tickMult;
  }

  function computeAskPrice(bestAsk: number, tick: number): number {
    const tickDecimals = Math.round(-Math.log10(tick));
    const tickMult = Math.pow(10, tickDecimals);
    return Math.round(bestAsk * tickMult) / tickMult;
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

  return {
    start(): Promise<void> {
      bus.on("midpoint:updated", onMidpointUpdated);
      bus.on("lp:dump-completed", onDumpCompleted);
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
          market.phase === "ACTIVE" &&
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
      bus.removeListener("market:phase-changed", onPhaseChanged);
      lastEmitted.clear();
      log.info({}, "LP Spread engine stopped");
      return Promise.resolve();
    },
  };
}
