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
import {
  snapPrice,
  computeShieldThreshold,
  lookupFromMap,
  shieldedBidPrice,
  shieldedAskPrice,
} from "../pure/depth-shield";

/**
 * Order Manager Engine (LP version).
 *
 * Key differences from the MM bot:
 *  - Listens to `lp:spread-calculated` instead of `spread:calculated`
 *  - Fewer layers (1–2) with larger sizes (maximize score per market)
 *  - All orders are GTC — only cancel + re-place when desired price/size changes (preserves FIFO queue position)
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
   * "Active" = phase is ACTIVE (actually quoting).
   * Floor at 1 to avoid division by zero.
   */
  function capitalForMarket(): number {
    const state = store.getState();
    const activeCount = Object.values(state.markets).filter(
      (m) => m.phase === "ACTIVE",
    ).length;
    return config.orderSizing.totalCapital / Math.max(activeCount, 1);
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
    const bypassMinOrderSizeCheck = config.orderSizing.bypassMinOrderSizeCheck;
    const desired: DesiredOrder[] = [];

    const state = store.getState();
    const market = state.markets[spread.marketId];
    const book = getBook(spread.marketId);
    const tickSize = market?.tickSize ?? 0.01;
    const bestBid = market?.bestBid ?? spread.bidPrice;
    const bestAsk = market?.bestAsk ?? spread.askPrice;

    // Depth-shielded placement prices. These start from spread.bidPrice
    // (best bid/ask) and step further back only if there isn't enough depth
    // queued ahead of us at that price. The walk is capped at the rewards
    // boundary so we never step outside the zone that earns LP score.
    const marketCfg = state.marketConfigs[spread.marketId];
    const rewardsMaxSpread = marketCfg?.rewardsMaxSpread ?? 0.05;

    const volume24h = marketCfg?.volume24h ?? 0;
    const shield = computeShieldThreshold(volume24h, config.lp.depthShieldMultiplier, config.lp.depthShieldMinUsdc);

    const bidLookup = book ? lookupFromMap(book.bids, tickSize) : undefined;
    const bidPrice = bidLookup
      ? shieldedBidPrice(spread.bidPrice, bestBid, bestAsk, tickSize, rewardsMaxSpread, shield, bidLookup)
      : spread.bidPrice;

    if (bidPrice === null) {
      log.warn(
        { bestBid, depthShield: Math.round(shield), volume24h: Math.round(volume24h), rewardsMaxSpread },
        "BUY depth shield unsatisfied — skipping BUY order this tick",
      );
    }

    const askLookup = book ? lookupFromMap(book.asks, tickSize) : undefined;
    const askPrice = askLookup
      ? shieldedAskPrice(spread.askPrice, bestBid, bestAsk, tickSize, rewardsMaxSpread, shield, askLookup)
      : spread.askPrice;

    // BUY order: skip if depth shield can't be satisfied (null return)
    if (bidPrice !== null) {
      const buySize = Math.floor(capital / bidPrice);
      if (buySize >= minOrderSize || (bypassMinOrderSizeCheck && buySize > 0)) {
        desired.push({ side: "BUY", price: bidPrice, size: buySize, layer: 0 });
      }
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

  /**
   * Compare desired orders against resting orders. Returns true when the
   * resting set already matches what we'd place — same count, and for each
   * desired order there's a resting order at the same side + price + size.
   *
   * Price comparison uses snapped values to avoid float drift. Size uses
   * exact equality because both sides come from the same `capitalForMarket`
   * calculation.
   */
  function restingOrdersMatch(
    desired: ReadonlyArray<DesiredOrder>,
    resting: ReadonlyArray<{ side: string; price: number; size: number }>,
    tickSize: number,
  ): boolean {
    if (desired.length !== resting.length) return false;
    // For our 1–2 order set, O(n²) is fine
    const matched = new Set<number>();
    for (const d of desired) {
      const dSnap = snapPrice(d.price, tickSize);
      let found = false;
      for (let i = 0; i < resting.length; i++) {
        if (matched.has(i)) continue;
        const r = resting[i]!;
        if (r.side === d.side && snapPrice(r.price, tickSize) === dSnap && r.size === d.size) {
          matched.add(i);
          found = true;
          break;
        }
      }
      if (!found) return false;
    }
    return true;
  }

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

    // ── Compare desired vs resting ────────────────────────────────────
    // Build the desired order set first. If it matches what's already on the
    // book (same side + price + size for every order), skip the cancel/place
    // cycle entirely. This preserves our FIFO queue position and saves two
    // API round-trips per tick for the common "nothing changed" case.
    const desired = buildDesiredOrders(spread, market.yesBalance, entry.minOrderSize);
    const tickSize = market.tickSize ?? 0.01;

    const allActive = Object.values(market.activeOrders);
    if (restingOrdersMatch(desired, allActive, tickSize)) {
      log.debug({ marketId: spread.marketId, orders: allActive.length }, "Orders unchanged — skipping reconcile");
      return;
    }

    // ── Cancel stale orders ───────────────────────────────────────────
    if (allActive.length > 0) {
      try {
        const ids = allActive.map((o) => o.orderId);
        const result = await clobAdapter.cancelOrders(ids);
        const now = new Date();
        for (const orderId of result.cancelled) {
          bus.emit("order:cancelled", { orderId, marketId: spread.marketId, reason: "stale", timestamp: now });
        }
        log.debug(
          { marketId: spread.marketId, count: result.cancelled.length },
          "LP orders cancelled — price/size changed",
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

    // Rebuild desired orders with fresh balance (may differ if a fill came in
    // during the cancel window)
    const freshDesired = buildDesiredOrders(spread, freshMarket.yesBalance, entry.minOrderSize);
    if (freshDesired.length > 0) {
      await placeOrders(spread.marketId, freshDesired);
    }
  }

  // ─── Cancel All For Market ─────────────────────────────────────────

  async function cancelAllForMarket(
    marketId: MarketId,
    reason: "circuit_breaker" | "stale" | "exchange" | "market_disabled" | "drift",
    logMessage: string,
  ): Promise<void> {
    const state = store.getState();
    const market = state.markets[marketId];

    if (market === undefined) return;

    const activeOrders = Object.values(market.activeOrders);

    // NOTE: do NOT skip when activeOrders.length === 0 for "exchange" (dump) reason.
    // Stale orders from a previous session (not tracked in memory) may still be
    // live on the exchange and filling. We must always hit the exchange on dump.
    // The cancelMarketOrders call is idempotent — a no-op if nothing is open.
    // For all other reasons, skip when nothing is tracked — no point looking up
    // the tokenId or making an API call when we know the book is clean.
    if (activeOrders.length === 0 && reason !== "exchange") return;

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
   * Re-evaluates desired orders (recalculates depth shield from fresh book
   * data) and only cancels + re-places if price/size changed. At 2s ticks
   * this gives near-real-time reaction to book changes while preserving
   * FIFO queue position when nothing has moved.
   */
  function onTickReconcile(event: TickSpreadEvent): void {
    const state = store.getState();
    const market = state.markets[event.marketId];
    if (market === undefined) return;
    if (market.phase !== "ACTIVE") return;
    if (dumpingMarkets.has(event.marketId)) return;

    const spread = lastSpread.get(event.marketId);
    if (spread === undefined) return;

    void serializedReconcile(spread);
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
      (m) => m.phase === "ACTIVE",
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
      if (m.phase !== "ACTIVE") continue;
      void serializedReconcile(spread);
    }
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
      bus.on("market:phase-changed", onPhaseChangedRebalance);
      // Seed active count from current state
      const state = store.getState();
      lastActiveCount = Object.values(state.markets).filter(
        (m) => m.phase === "ACTIVE",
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
      bus.removeListener("market:phase-changed", onPhaseChangedRebalance);
      lastSpread.clear();
      dumpingMarkets.clear();
      lastActiveCount = 0;
      log.info({}, "LP Order manager engine stopped");
      return Promise.resolve();
    },
  };
}
