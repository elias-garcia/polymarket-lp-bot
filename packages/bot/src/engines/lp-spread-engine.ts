import type EventEmitter from "eventemitter3";
import type {
  BotEvents,
  MidpointUpdatedEvent,
  LpSpreadCalculatedEvent,
  OrderCancelledEvent,
  MarketPhaseChangedEvent,
  MarketsRefreshedEvent,
} from "../domain/events";
import type { MarketId } from "../domain/market";
import type { StateStore } from "../core/state";
import type { LogAdapter } from "../domain/log";
import type { Engine } from "./index";
import type { BookSide } from "./data-feed-engine";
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
 *
 * Depth erosion (external orders at our BUY tick consumed by a taker):
 *   Handled by the existing tick:spread → onTickReconcile path in the order
 *   manager. Every tick, buildDesiredOrders re-reads the live book, strips
 *   our own order from the bid depth, and re-runs the shield walk. If
 *   external depth has dropped below the threshold, the BUY is cancelled
 *   and re-placed at a safer price on the next tick once depth replenishes.
 *   No separate event chain is needed.
 */

export type LpSpreadEngineDeps = {
  bus: EventEmitter<BotEvents>;
  store: StateStore;
  /** Live order book accessor from the data-feed engine. */
  getBook: (marketId: MarketId) => BookSide | undefined;
  log: LogAdapter;
};

export function createLpSpreadEngine({
  bus,
  store,
  getBook,
  log,
}: LpSpreadEngineDeps): Engine {
  // Track last emitted spread per market to avoid redundant re-posts
  const lastEmitted = new Map<MarketId, LpSpreadCalculatedEvent>();

  // ─── Startup gate ─────────────────────────────────────────────────
  //
  // At boot we restore marketConfigs from the DB. Those markets may no longer
  // be eligible (rewards ended, score dropped, market resolved). The reward
  // scanner runs its first scan in onReady() and emits `markets:refreshed`
  // with the authoritative active set; we MUST NOT emit any spread events —
  // and therefore must not place any orders — until that first scan has
  // completed and removed any stale markets from the active set.
  //
  // Once `markets:refreshed` fires for the first time we flip this flag and
  // run the startup sweep over the now-validated market set.
  let warmedUp = false;

  // ─── Core Calculation ─────────────────────────────────────────────

  function calculateForMarket(
    marketId: MarketId,
    forceTrigger: "drift" | "depth_change" | "initial" | null,
  ): void {
    const state = store.getState();
    const market = state.markets[marketId];
    const marketConfig = state.marketConfigs[marketId];

    if (market === undefined || marketConfig === undefined) return;

    // Startup gate: don't emit until the reward scanner's first run has
    // validated the market set. See `warmedUp` declaration above.
    if (!warmedUp) {
      log.debug(
        { marketId },
        "Spread engine not yet warmed up (waiting for first reward scan) — skipping",
      );
      return;
    }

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

    // Read bestBid/bestAsk from the LIVE order book — never from state.
    //
    // state.bestBid/bestAsk are snapshots that can lag behind the actual book
    // (the Varillas/Mena incident was caused by exactly this). The live book is
    // updated in-place by every WS message in the data-feed engine and is the
    // only authoritative source for pricing decisions. If the book isn't yet
    // available for this market (fresh subscription, reconnect window), we
    // skip — quoting on stale data is worse than not quoting.
    const book = getBook(marketId);
    if (book === undefined || book.bids.size === 0 || book.asks.size === 0) {
      log.debug({ marketId }, "Live book not yet available — waiting for book data");
      return;
    }
    const liveBestBid = Math.max(...book.bids.keys());
    const liveBestAsk = Math.min(...book.asks.keys());
    if (liveBestBid <= 0 || liveBestAsk <= 0) {
      log.debug({ marketId, liveBestBid, liveBestAsk }, "Invalid live best bid/ask — waiting");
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
      const expectedBid = computeBidPrice(liveBestBid, market.tickSize);
      const expectedAsk = computeAskPrice(liveBestAsk, market.tickSize);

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

    // Quote AT the live best bid/ask. The depth-shield walk in order-manager-engine
    // steps us back only as far as needed to have enough USDC queued ahead.
    const tick = market.tickSize;
    const bidPrice = computeBidPrice(liveBestBid, tick);
    const askPrice = computeAskPrice(liveBestAsk, tick);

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
        { marketId, spreadRatio: spreadRatio.toFixed(3), liveBestBid, liveBestAsk },
        "Book too wide (s/v ≥ 1.0, score = 0) — suppressing orders",
      );
      return;
    }

    // Deduplicate: skip if prices are identical to last emission
    const last = lastEmitted.get(marketId);
    if (
      last !== undefined &&
      last.bidPrice === bidPrice &&
      last.askPrice === askPrice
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
        bestBid: liveBestBid.toFixed(4),
        bestAsk: liveBestAsk.toFixed(4),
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

  function onOrderCancelled(event: OrderCancelledEvent): void {
    // When the order manager cancels an order because depth at our tick eroded
    // (shield walk stepped back), immediately re-post at the new depth-safe price.
    // Other cancel reasons (drift, stale, circuit_breaker, etc.) are handled either
    // by the next midpoint:updated (drift) or don't need a re-post at all.
    if (event.reason === "depth_change") {
      calculateForMarket(event.marketId, "depth_change");
    }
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

  /**
   * First `markets:refreshed` event flips the warmup gate and triggers a
   * sweep over the (now-validated) ACTIVE market set. Subsequent refreshes
   * are no-ops here — newly added markets pick up spread events through the
   * normal `midpoint:updated` and `market:phase-changed` paths.
   */
  function onMarketsRefreshed(_event: MarketsRefreshedEvent): void {
    if (warmedUp) return;
    warmedUp = true;
    log.info({}, "Spread engine warmed up — first reward scan complete, running startup sweep");
    runStartupSweep();
  }

  function runStartupSweep(): void {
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
      log.info({ sweptCount }, "Startup sweep: calculated initial spreads for already-active markets");
    }
  }

  return {
    start(): Promise<void> {
      bus.on("midpoint:updated", onMidpointUpdated);
      bus.on("order:cancelled", onOrderCancelled);
      bus.on("market:phase-changed", onPhaseChanged);
      bus.on("markets:refreshed", onMarketsRefreshed);
      log.info({}, "LP Spread engine started (book-anchored mode) — gated until first reward scan");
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
      // No-op until `markets:refreshed` arrives. The startup sweep is run by
      // onMarketsRefreshed() once the first reward scan validates the active
      // market set — running it earlier risks placing orders on stale markets
      // that the scanner is about to remove.
    },

    stop(): Promise<void> {
      bus.removeListener("midpoint:updated", onMidpointUpdated);
      bus.removeListener("order:cancelled", onOrderCancelled);
      bus.removeListener("market:phase-changed", onPhaseChanged);
      bus.removeListener("markets:refreshed", onMarketsRefreshed);
      lastEmitted.clear();
      warmedUp = false;
      log.info({}, "LP Spread engine stopped");
      return Promise.resolve();
    },
  };
}
