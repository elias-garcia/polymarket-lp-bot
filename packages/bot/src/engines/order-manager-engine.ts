import type EventEmitter from "eventemitter3";
import type {
  BotEvents,
  LpSpreadCalculatedEvent,
  LpDumpRequestedEvent,
  LpDumpCompletedEvent,
  LpDumpFailedEvent,
  CircuitTrippedEvent,
  MarketRemovedEvent,
  MarketPhaseChangedEvent,
  PreGameExitEvent,
  EventStartedEvent,
  TickSpreadEvent,
} from "../domain/events";
import type { MarketId } from "../domain/market";
import type { Config } from "../domain/config";
import type { StateStore } from "../core/state";
import type { HttpClobAdapter } from "../adapters/http-clob";
import type { ChainAdapter } from "../adapters/chain";
import type { LogAdapter } from "../domain/log";
import type { Engine } from "./index";
import type { BookSide } from "./data-feed-engine";
import { createRateLimiter } from "../utils/rate-limiter";

/**
 * Order Manager Engine (LP version).
 *
 * Key differences from the MM bot:
 *  - Listens to `lp:spread-calculated` instead of `spread:calculated`
 *  - Fewer layers (1–2) with larger sizes (maximize score per market)
 *  - Handles `schedule:pre-game-exit` → cancel all orders for that market
 *  - Handles `schedule:event-started` → re-enter with wide spreads (if live mode enabled)
 *  - All orders are GTC — cancel-all + re-place every tick to keep at back of FIFO queue
 *  - Dark-market watchdog: if zero active orders detected, self-heals via reconcileOrders
 *  - No adaptive capital multiplier (no fill metrics)
 */

type DesiredOrder = Readonly<{
  side: "BUY" | "SELL";
  price: number;
  size: number;
  layer: number;
}>;

export type OrderManagerEngineDeps = {
  bus: EventEmitter<BotEvents>;
  store: StateStore;
  config: Config;
  clobAdapter: HttpClobAdapter;
  chainAdapter: ChainAdapter;
  /** Live order book accessor from the data-feed engine. */
  getBook: (marketId: MarketId) => BookSide | undefined;
  log: LogAdapter;
};

export function createOrderManagerEngine({
  bus,
  store,
  config,
  clobAdapter,
  chainAdapter,
  getBook,
  log,
}: OrderManagerEngineDeps): Engine {
  const rateLimiter = createRateLimiter({
    maxTokens: config.api.rateLimitPerMinute,
    refillRate: config.api.rateLimitPerMinute,
    refillIntervalMs: 60_000,
  });

  // Markets currently mid-dump — block all LP order placement until completed
  const dumpingMarkets = new Set<MarketId>();

  // ─── Per-Market Reconcile Serialization ─────────────────────────
  // Prevents overlapping cancel+place cycles for the same market.
  // While a reconcile is in flight, at most one "pending" spread is queued.
  // New spreads replace the pending one (only the latest matters).
  const reconcileInFlight = new Set<MarketId>();
  const reconcilePending = new Map<MarketId, LpSpreadCalculatedEvent>();

  async function serializedReconcile(spread: LpSpreadCalculatedEvent): Promise<void> {
    const { marketId } = spread;
    if (reconcileInFlight.has(marketId)) {
      // Already running — queue (or replace) the next run
      reconcilePending.set(marketId, spread);
      return;
    }
    reconcileInFlight.add(marketId);
    try {
      await reconcileOrders(spread);
    } finally {
      reconcileInFlight.delete(marketId);
      // If a spread was queued while we were running, drain it now
      const next = reconcilePending.get(marketId);
      if (next !== undefined) {
        reconcilePending.delete(marketId);
        void serializedReconcile(next);
      }
    }
  }

  // ─── Dynamic Capital Allocation ───────────────────────────────────

  /**
   * Compute per-market capital: totalCapital / activeMarketCount.
   * "Active" = phase is ACTIVE or LIVE (actually quoting).
   * Floor at 1 to avoid division by zero.
   */
  function capitalForMarket(): number {
    const state = store.getState();
    const activeCount = Object.values(state.markets).filter(
      (m) => m.phase === "ACTIVE" || m.phase === "LIVE",
    ).length;
    return config.orderSizing.totalCapital / Math.max(activeCount, 1);
  }

  // ─── Depth-Aware Price Selection ──────────────────────────────────

  /**
   * Snap a price to the nearest tick to use as a Map key.
   * Avoids float precision drift (e.g. 0.17000000001).
   */
  function snapPrice(price: number, tick: number): number {
    const inv = Math.round(1 / tick);
    return Math.round(price * inv) / inv;
  }

  /**
   * Compute the maximum number of ticks we can step back from best bid/ask
   * while still earning LP rewards.
   *
   * The rewards formula requires: bid ≥ mid − v  (ask ≤ mid + v)
   * where v = rewardsMaxSpread and mid = (bestBid + bestAsk) / 2.
   *
   *   maxTicksBack = floor((v − spread/2) / tick)
   *
   * This is symmetric for both sides. A value of 0 means there's no room
   * to step back at all — placing at best bid/ask is the only option.
   */
  function rewardsBoundaryTicks(
    bestBid: number,
    bestAsk: number,
    tickSize: number,
    rewardsMaxSpread: number,
  ): number {
    const spread = bestAsk - bestBid;
    const slack = rewardsMaxSpread - spread / 2;
    if (slack <= 0) return 0;
    return Math.floor(slack / tickSize);
  }

  /**
   * Find the placement price for a BUY order such that the cumulative USDC
   * value (tokens × price) queued ahead of our order meets depthShieldUsdc,
   * capped at the rewards boundary so the order still earns LP score.
   *
   * Using USDC makes the threshold price-independent: 400 USDC of depth is
   * equivalent protection whether the market is at 5¢ or 95¢.
   *
   * Includes size at the target level — those tokens arrived before ours in
   * FIFO order and shield us just as well as better-priced orders.
   */
  function depthShieldedBidPrice(
    spreadBidPrice: number,
    bestBid: number,
    bestAsk: number,
    tickSize: number,
    rewardsMaxSpread: number,
    book: BookSide | undefined,
  ): number {
    const depthShield = config.lp.depthShieldUsdc;
    if (depthShield <= 0 || book === undefined || book.bids.size === 0) {
      return spreadBidPrice;
    }

    // Never step back further than the rewards zone allows
    const maxTicks = rewardsBoundaryTicks(bestBid, bestAsk, tickSize, rewardsMaxSpread);

    let price = bestBid;
    let cumulativeUsdc = 0;

    for (let i = 0; i <= maxTicks; i++) {
      const tokens = book.bids.get(snapPrice(price, tickSize)) ?? 0;
      cumulativeUsdc += tokens * price;
      if (cumulativeUsdc >= depthShield) break;
      if (i < maxTicks) price = snapPrice(price - tickSize, tickSize);
    }

    // Never closer to mid than the spreadTickOffset floor
    return Math.min(snapPrice(price, tickSize), spreadBidPrice);
  }

  /**
   * Symmetric logic for SELL orders — walk up from bestAsk within the rewards zone.
   */
  function depthShieldedAskPrice(
    spreadAskPrice: number,
    bestBid: number,
    bestAsk: number,
    tickSize: number,
    rewardsMaxSpread: number,
    book: BookSide | undefined,
  ): number {
    const depthShield = config.lp.depthShieldUsdc;
    if (depthShield <= 0 || book === undefined || book.asks.size === 0) {
      return spreadAskPrice;
    }

    const maxTicks = rewardsBoundaryTicks(bestBid, bestAsk, tickSize, rewardsMaxSpread);

    let price = bestAsk;
    let cumulativeUsdc = 0;

    for (let i = 0; i <= maxTicks; i++) {
      const tokens = book.asks.get(snapPrice(price, tickSize)) ?? 0;
      cumulativeUsdc += tokens * price;
      if (cumulativeUsdc >= depthShield) break;
      if (i < maxTicks) price = snapPrice(price + tickSize, tickSize);
    }

    // Never closer to mid than the spreadTickOffset floor
    return Math.max(snapPrice(price, tickSize), spreadAskPrice);
  }

  // ─── Build Desired Orders ──────────────────────────────────────────

  function buildDesiredOrders(
    spread: LpSpreadCalculatedEvent,
    yesBalance: number,
    minOrderSize: number,
  ): ReadonlyArray<DesiredOrder> {
    // Size is always the full capital allocation for this market.
    // Position management (avoiding overshoot) is handled by the dumpingMarkets
    // gate in reconcileOrders — no inventory taper or side suppression needed.
    const capital = capitalForMarket();
    const bypassMinOrderSizeCheck = config.orderSizing.bypassMinOrderSizeCheck ?? false;
    const desired: DesiredOrder[] = [];

    const state = store.getState();
    const market = state.markets[spread.marketId];
    const book = getBook(spread.marketId);
    const tickSize = market?.tickSize ?? 0.01;
    const bestBid = market?.bestBid ?? spread.bidPrice;
    const bestAsk = market?.bestAsk ?? spread.askPrice;

    // Depth-shielded placement prices. These start from spread.bidPrice
    // (which already has spreadTickOffset applied) and step further back
    // only if there isn't enough depth queued ahead of us at that price.
    // The walk is capped at the rewards boundary so we never step outside
    // the zone that earns LP score.
    const marketCfg = state.marketConfigs[spread.marketId];
    const rewardsMaxSpread = marketCfg?.rewardsMaxSpread ?? 0.05;

    const bidPrice = depthShieldedBidPrice(spread.bidPrice, bestBid, bestAsk, tickSize, rewardsMaxSpread, book);
    const askPrice = depthShieldedAskPrice(spread.askPrice, bestBid, bestAsk, tickSize, rewardsMaxSpread, book);

    // BUY order: tokens we can buy with the full capital at bid price
    const buySize = Math.floor(capital / bidPrice);
    if (buySize >= minOrderSize || (bypassMinOrderSizeCheck && buySize > 0)) {
      desired.push({ side: "BUY", price: bidPrice, size: buySize, layer: 0 });
    }

    // SELL order: only when we hold YES tokens. Polymarket CLOB requires the
    // maker to own the tokens — there's no USDC-backed short selling.
    const hasSellInventory = yesBalance >= minOrderSize;
    if (hasSellInventory) {
      const sellSize = Math.floor(capital / (1 - askPrice));
      if (sellSize >= minOrderSize || (bypassMinOrderSizeCheck && sellSize > 0)) {
        desired.push({ side: "SELL", price: askPrice, size: sellSize, layer: 0 });
      }
    }

    return desired;
  }

  // ─── Place Orders ──────────────────────────────────────────────────

  async function placeOrders(
    marketId: MarketId,
    orders: ReadonlyArray<DesiredOrder>,
  ): Promise<void> {
    const entry = store.getState().marketConfigs[marketId];
    if (entry === undefined) {
      log.warn({ marketId }, "No market config, skipping order placement");
      return;
    }

    if (!rateLimiter.consume()) {
      log.warn({ marketId }, "Rate limit hit, deferring order placement");
      return;
    }

    const signedOrders = await Promise.all(
      orders.map((order) =>
        chainAdapter.signOrder({
          tokenId: entry.yesTokenId,
          side: order.side,
          price: order.price,
          size: order.size,
          negRisk: entry.negRisk,
          feeRateBps: entry.makerFeeRate,
        }),
      ),
    );

    const requests = orders.map((order, i) => {
      const signed = signedOrders[i];
      if (signed === undefined) throw new Error(`Missing signed order at index ${i.toString()}`);
      return { tokenId: entry.yesTokenId, side: order.side, price: order.price, size: order.size, signedOrder: signed };
    });

    try {
      const responses = await clobAdapter.postOrders(requests);
      const now = new Date();

      let placed = 0;
      let placedBids = 0;
      let placedAsks = 0;

      for (let j = 0; j < orders.length; j++) {
        const order = orders[j];
        const response = responses[j];
        if (order === undefined || response === undefined) {
          const req = requests[j];
          log.warn(
            {
              marketId,
              index: j,
              side: order?.side,
              price: order?.price,
              maker: req?.signedOrder.maker,
              signatureType: req?.signedOrder.signatureType,
            },
            "Order placement returned no response — API may have rejected it silently",
          );
          continue;
        }

        placed++;
        if (order.side === "BUY") placedBids++;
        else placedAsks++;

        log.info(
          {
            marketId,
            orderId: response.orderId,
            status: response.status,
            side: order.side,
            price: order.price,
            size: order.size,
            maker: requests[j]?.signedOrder.maker,
            signatureType: requests[j]?.signedOrder.signatureType,
          },
          "Order placed",
        );

        bus.emit("order:placed", {
          orderId: response.orderId,
          marketId,
          tokenId: entry.yesTokenId,
          side: order.side,
          price: order.price,
          size: order.size,
          layer: order.layer,
          timestamp: now,
        });
      }

      if (placed > 0) {
        log.info(
          { marketId, count: placed, bids: placedBids, asks: placedAsks },
          "LP orders placed",
        );
      }
    } catch (err: unknown) {
      log.error({ error: String(err), marketId, count: orders.length }, "Place LP orders failed");
    }
  }

  // ─── Reconcile Orders ─────────────────────────────────────────────

  async function reconcileOrders(spread: LpSpreadCalculatedEvent): Promise<void> {
    const state = store.getState();
    const market = state.markets[spread.marketId];
    const entry = state.marketConfigs[spread.marketId];

    if (market === undefined || entry === undefined) return;

    // Don't reconcile while a dump is in flight — the fill-handler owns the
    // book during this window and will re-post orders via dump_reset spread.
    if (dumpingMarkets.has(spread.marketId)) return;

    // Don't reconcile when circuit breaker is active
    if (market.circuitBreaker.tripped) return;

    // Don't reconcile when not in ACTIVE phase
    if (market.phase !== "ACTIVE") return;

    // Cancel all active orders before re-quoting. Orders are GTC so they only
    // leave the book via explicit cancel or fill. Re-posting every tick keeps
    // our orders at the back of the FIFO queue, maximising the depth that
    // shields us from fills.
    const allActive = Object.values(market.activeOrders);
    if (allActive.length > 0) {
      if (!rateLimiter.consume()) {
        log.warn({ marketId: spread.marketId }, "Rate limit hit, deferring cancel");
        return;
      }

      try {
        const ids = allActive.map((o) => o.orderId);
        const result = await clobAdapter.cancelOrders(ids);
        const now = new Date();
        for (const orderId of result.cancelled) {
          bus.emit("order:cancelled", { orderId, marketId: spread.marketId, reason: "stale", timestamp: now });
        }
        log.debug(
          { marketId: spread.marketId, count: result.cancelled.length },
          "LP orders cancelled for tick refresh",
        );
      } catch (err: unknown) {
        log.error({ error: err, marketId: spread.marketId }, "Cancel LP orders failed");
        return; // don't place if cancel failed — avoid doubling up
      }
    }

    // Re-check the dump gate after the async cancel. A fill may have arrived
    // while we were awaiting the cancel HTTP call, setting dumpingMarkets.
    // Without this second check, we'd place fresh LP orders during a dump.
    if (dumpingMarkets.has(spread.marketId)) return;

    // Re-read fresh state — yesBalance may have changed from fills during the cancel
    const freshMarket = store.getState().markets[spread.marketId];
    if (freshMarket === undefined) return;

    const desired = buildDesiredOrders(spread, freshMarket.yesBalance, entry.minOrderSize);
    if (desired.length > 0) {
      await placeOrders(spread.marketId, desired);
    }
  }

  // ─── Cancel All For Market ─────────────────────────────────────────

  async function cancelAllForMarket(
    marketId: MarketId,
    reason: "circuit_breaker" | "stale" | "exchange" | "market_disabled" | "pre_game_exit" | "drift",
    logMessage: string,
  ): Promise<void> {
    const state = store.getState();
    const market = state.markets[marketId];

    if (market === undefined) return;

    const activeOrders = Object.values(market.activeOrders);
    log.info({ marketId, count: activeOrders.length }, logMessage);

    // The market config may already be removed from state by the time this runs
    // (e.g., reduceMarketRemoved fires before our handler on market:removed).
    // Fall back to extracting the yesTokenId from an active order — always available.
    const entry = state.marketConfigs[marketId];
    const yesTokenId = entry?.yesTokenId ?? activeOrders[0]?.tokenId;

    if (yesTokenId === undefined) {
      log.warn({ marketId }, "Cannot cancel — no tokenId available");
      return;
    }

    // NOTE: do NOT skip when activeOrders.length === 0.
    // Stale orders from a previous session (not tracked in memory) may still be
    // live on the exchange and filling. We must always hit the exchange on dump.
    // The cancelMarketOrders call is idempotent — a no-op if nothing is open.
    if (activeOrders.length === 0 && reason !== "exchange" && reason !== "pre_game_exit") {
      // Skip non-urgent cancel reasons when we have nothing tracked — avoid
      // unnecessary API calls for stale/drift checks.
      return;
    }

    if (!rateLimiter.consume()) {
      log.warn({ marketId }, "Rate limit hit during cancel-all");
      return;
    }

    try {
      await clobAdapter.cancelMarketOrders(marketId, yesTokenId);
      const now = new Date();
      for (const order of activeOrders) {
        bus.emit("order:cancelled", { orderId: order.orderId, marketId, reason, timestamp: now });
      }
      log.debug({ marketId, hadTrackedOrders: activeOrders.length }, "Market cancel-all complete");
    } catch (err: unknown) {
      log.error({ error: err, marketId }, "Market cancel-all failed");
    }
  }

  // ─── Event Handlers ────────────────────────────────────────────────

  function onSpreadCalculated(event: LpSpreadCalculatedEvent): void {
    lastSpread.set(event.marketId, event);
    void serializedReconcile(event);
  }

  function onDumpRequested(event: LpDumpRequestedEvent): void {
    // Block LP order placement for this market until the dump completes.
    // Without this, a midpoint update arriving mid-dump triggers a spread event
    // and the order manager places new LP orders before the dump order is filled.
    dumpingMarkets.add(event.marketId);
    log.info(
      { marketId: event.marketId, dumpSide: event.dumpSide },
      "Dump initiated — cancelling all LP orders",
    );
    void cancelAllForMarket(event.marketId, "exchange", "Dump initiated — cancelling LP orders");
  }

  function onDumpCompleted(event: LpDumpCompletedEvent): void {
    dumpingMarkets.delete(event.marketId);
  }

  function onDumpFailed(event: LpDumpFailedEvent): void {
    // The dump order could not be placed after MAX_ATTEMPTS retries.
    // Remove the market from the dump gate so quoting resumes — the open
    // inventory from the fill will be covered by the SELL LP order that the
    // order manager posts on the next spread event.
    dumpingMarkets.delete(event.marketId);

    log.error(
      {
        marketId: event.marketId,
        dumpSide: event.dumpSide,
        size: event.size,
        attempts: event.attempts,
      },
      "Dump failed — re-enabling LP quoting. Open inventory will be offloaded via normal SELL order.",
    );

    // Trigger an immediate reconciliation using the last known spread so we
    // don't have to wait for the next midpoint:updated / tick:spread event.
    const spread = lastSpread.get(event.marketId);
    if (spread !== undefined) {
      void serializedReconcile(spread);
    }
  }

  function onCircuitTripped(event: CircuitTrippedEvent): void {
    void cancelAllForMarket(event.marketId, "circuit_breaker", "Circuit breaker tripped — cancelling orders");
  }

  function onMarketRemoved(event: MarketRemovedEvent): void {
    void cancelAllForMarket(event.marketId, "market_disabled", "Market removed — cancelling orders");
  }

  // Track last spread per market so the dark-market watchdog and dump-failed handler
  // can re-run reconciliation without waiting for the next spread event.
  const lastSpread = new Map<MarketId, LpSpreadCalculatedEvent>();

  /**
   * Tick handler — triggered every tickIntervalMs by the tick engine.
   * Cancels all active orders and re-places them at the last known spread.
   * This keeps our orders at the back of the FIFO queue on every tick,
   * even when the midpoint hasn't changed (no new spread event).
   */
  function onTickReconcile(event: TickSpreadEvent): void {
    const state = store.getState();
    const market = state.markets[event.marketId];
    if (market === undefined) return;
    if (market.phase !== "ACTIVE" && market.phase !== "LIVE") return;
    if (dumpingMarkets.has(event.marketId)) return;

    const spread = lastSpread.get(event.marketId);
    if (spread === undefined) return;

    void serializedReconcile(spread);
  }

  function onPreGameExit(event: PreGameExitEvent): void {
    log.info(
      { marketId: event.marketId, minutesRemaining: event.minutesRemaining },
      "Pre-game exit triggered — cancelling all orders before event starts",
    );
    void cancelAllForMarket(event.marketId, "pre_game_exit", "Pre-game exit — cancelling orders");
  }

  // ─── Dynamic Capital Rebalance ─────────────────────────────────────

  /** Track active market count so we only rebalance when it actually changes. */
  let lastActiveCount = 0;

  /**
   * When a market transitions to/from ACTIVE, the per-market capital changes
   * for ALL markets (totalCapital / activeCount). Re-run reconcileOrders on
   * every other active market so order sizes adjust to the new allocation.
   */
  function onPhaseChangedRebalance(event: MarketPhaseChangedEvent): void {
    const enteredActive = event.newPhase === "ACTIVE" && event.oldPhase !== "ACTIVE";
    const leftActive =
      event.oldPhase === "ACTIVE" &&
      event.newPhase !== "ACTIVE";

    if (!enteredActive && !leftActive) return;

    const state = store.getState();
    const activeCount = Object.values(state.markets).filter(
      (m) => m.phase === "ACTIVE" || m.phase === "LIVE",
    ).length;

    if (activeCount === lastActiveCount) return;

    const oldCap = config.orderSizing.totalCapital / Math.max(lastActiveCount, 1);
    const newCap = config.orderSizing.totalCapital / Math.max(activeCount, 1);
    lastActiveCount = activeCount;

    log.info(
      {
        activeCount,
        oldCapitalPerMarket: Math.round(oldCap),
        newCapitalPerMarket: Math.round(newCap),
        trigger: enteredActive ? "market_activated" : "market_deactivated",
        marketId: event.marketId,
      },
      "Active market count changed — rebalancing capital across all markets",
    );

    // Re-reconcile all OTHER active markets with their last known spread.
    // The transitioning market itself is handled by the spread engine.
    for (const [marketId, spread] of lastSpread) {
      if (marketId === event.marketId) continue;
      const m = state.markets[marketId];
      if (m === undefined) continue;
      if (m.phase !== "ACTIVE" && m.phase !== "LIVE") continue;
      void serializedReconcile(spread);
    }
  }

  function onEventStarted(event: EventStartedEvent): void {
    if (!event.liveModeEnabled) {
      log.info({ marketId: event.marketId }, "Event started, live mode disabled — staying out");
      return;
    }
    // Live mode: the LP spread engine will re-post at wide spreads
    // This handler just logs the transition
    log.info({ marketId: event.marketId }, "Event started, live mode enabled — LP spread engine will re-post");
  }

  return {
    start(): Promise<void> {
      bus.on("lp:spread-calculated", onSpreadCalculated);
      bus.on("tick:spread", onTickReconcile);
      bus.on("lp:dump-requested", onDumpRequested);
      bus.on("lp:dump-completed", onDumpCompleted);
      bus.on("lp:dump-failed", onDumpFailed);
      bus.on("circuit:tripped", onCircuitTripped);
      bus.on("market:removed", onMarketRemoved);
      bus.on("schedule:pre-game-exit", onPreGameExit);
      bus.on("schedule:event-started", onEventStarted);
      bus.on("market:phase-changed", onPhaseChangedRebalance);
      // Seed active count from current state
      const state = store.getState();
      lastActiveCount = Object.values(state.markets).filter(
        (m) => m.phase === "ACTIVE" || m.phase === "LIVE",
      ).length;
      log.info({}, "LP Order manager engine started");
      return Promise.resolve();
    },

    stop(): Promise<void> {
      bus.removeListener("lp:spread-calculated", onSpreadCalculated);
      bus.removeListener("tick:spread", onTickReconcile);
      bus.removeListener("lp:dump-requested", onDumpRequested);
      bus.removeListener("lp:dump-completed", onDumpCompleted);
      bus.removeListener("lp:dump-failed", onDumpFailed);
      bus.removeListener("circuit:tripped", onCircuitTripped);
      bus.removeListener("market:removed", onMarketRemoved);
      bus.removeListener("schedule:pre-game-exit", onPreGameExit);
      bus.removeListener("schedule:event-started", onEventStarted);
      bus.removeListener("market:phase-changed", onPhaseChangedRebalance);
      lastSpread.clear();
      dumpingMarkets.clear();
      lastActiveCount = 0;
      log.info({}, "LP Order manager engine stopped");
      return Promise.resolve();
    },
  };
}
