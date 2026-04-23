import type EventEmitter from "eventemitter3";
import type {
  BotEvents,
  LpSpreadCalculatedEvent,
  MarketRemovedEvent,
  MarketFillTrippedEvent,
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
} from "../pure/depth-shield";
import {
  computePeriodicOffsetSec,
  computeInitialDelayMs,
} from "../pure/periodic-repost";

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
  side: "BUY";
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
  // ─── TokenId Cache ────────────────────────────────────────────────
  // Populated by placeOrders on every successful placement. Used by
  // cancelAllLpForMarket when the market has already been removed from
  // marketConfigs (race: fill arrives while placeOrders is in-flight and
  // activeOrders in state is still empty).
  const marketTokenIds = new Map<MarketId, string>();


  // ─── Hard Active-Market Cap ────────────────────────────────────────
  // Tracks markets that are in the process of placing orders (HTTP in-flight).
  // Combined with the live order count from state, this closes the race window
  // where two new markets both pass the cap check before either's placement
  // has updated state, which would allow maxActiveMarkets + 1 simultaneous markets.
  //
  // Invariant: (markets with activeOrders in state) + pendingPlacements.size
  //            is always ≤ maxActiveMarkets at the moment placeOrders is called.
  const pendingPlacements = new Set<MarketId>();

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

  // ─── Build Desired Orders ──────────────────────────────────────────

  function buildDesiredOrders(
    spread: LpSpreadCalculatedEvent,
    minOrderSize: number,
  ): ReadonlyArray<DesiredOrder> {
    const bypassMinOrderSizeCheck = config.orderSizing.bypassMinOrderSizeCheck;
    const desired: DesiredOrder[] = [];

    const state = store.getState();
    const market = state.markets[spread.marketId];
    // Use the capital the scanner stamped on the config at its last run
    // (totalCapital / desired.length at scan time, recomputed on every scan
    // and on every fast-scan eviction for surviving markets).
    //
    // Note: allocatedCapital starts at 0 for DB-loaded configs on boot —
    // the ?? fallback only fires when the config itself is missing (should
    // never happen in practice). A value of 0 produces buySize = 0, which
    // means no orders are placed until the scanner's first run overwrites it.
    const capital = state.marketConfigs[spread.marketId]?.allocatedCapital
      ?? config.orderSizing.totalCapital;
    const book = getBook(spread.marketId);
    const tickSize = market?.tickSize ?? 0.01;

    // Read bestBid/bestAsk from the LIVE order book — never from state.
    //
    // state.bestBid/bestAsk are snapshots maintained by the reducer and can lag
    // behind the actual book. The Varillas/Mena incident was caused by exactly
    // this: state.bestAsk was 0.61 while the live book had asks at 0.59; the
    // cross-spread guard used 0.61, missed the cross, and the order was filled
    // as a taker.
    //
    // If the book isn't yet available for this market (fresh subscription, WS
    // reconnect window, just-activated market) we skip this reconcile pass
    // entirely. Quoting on stale data is strictly worse than not quoting — the
    // next WS book message will trigger another spread-calculated event within
    // milliseconds.
    if (book === undefined || book.bids.size === 0 || book.asks.size === 0) {
      log.debug(
        { marketId: spread.marketId },
        "Live book not yet available — skipping order placement this tick",
      );
      return [];
    }
    const liveBestAsk = Math.min(...book.asks.keys());
    const liveBestBid = Math.max(...book.bids.keys());
    if (liveBestBid <= 0 || liveBestAsk <= 0) {
      log.debug(
        { marketId: spread.marketId, liveBestBid, liveBestAsk },
        "Invalid live best bid/ask — skipping order placement this tick",
      );
      return [];
    }

    // Depth-shielded placement prices. These start from spread.bidPrice
    // (best bid/ask) and step further back only if there isn't enough depth
    // queued ahead of us at that price. The walk is capped at the rewards
    // boundary so we never step outside the zone that earns LP score.
    const marketCfg = state.marketConfigs[spread.marketId];
    const rewardsMaxSpread = marketCfg?.rewardsMaxSpread ?? 0.05;

    const bidVol12h = marketCfg?.bidVol12h ?? 0;
    const shield = computeShieldThreshold(bidVol12h, config.lp.depthShieldMultiplier, config.lp.depthShieldMinUsdc);

    // Build a depth lookup that excludes our OWN resting BUY orders.
    //
    // The shield walk counts USDC queued AHEAD of our placement in FIFO order.
    // At placement time every token at bestBid is from other LPs (ours doesn't
    // exist yet), so including them all is correct.  On subsequent ticks our
    // order is now IN the book at that price — but it can't protect itself.
    // Counting it inflates the apparent depth: e.g. our $1,000 order + $700 of
    // others = $1,700 ≥ $1,624 shield → "satisfied" even though only $700 of
    // real protection remains.  Stripping our own size gives the correct view:
    // $700 < $1,624 → unsatisfied → cancel before we're exposed.
    const ourRestingBuyTokensByPrice = new Map<number, number>();
    for (const o of Object.values(market?.activeOrders ?? {})) {
      if (o.side !== "BUY") continue;
      const snapped = snapPrice(o.price, tickSize);
      ourRestingBuyTokensByPrice.set(snapped, (ourRestingBuyTokensByPrice.get(snapped) ?? 0) + o.size);
    }

    const rawBidLookup = book ? lookupFromMap(book.bids, tickSize) : undefined;
    const bidLookup: typeof rawBidLookup = rawBidLookup
      ? (price: number) => {
          const raw = rawBidLookup(price);
          const ours = ourRestingBuyTokensByPrice.get(snapPrice(price, tickSize)) ?? 0;
          return Math.max(0, raw - ours);
        }
      : undefined;

    const bidPrice = bidLookup
      ? shieldedBidPrice(spread.bidPrice, liveBestBid, liveBestAsk, tickSize, rewardsMaxSpread, shield, bidLookup)
      : spread.bidPrice;

    if (bidPrice === null) {
      // Classify the failure: zone_too_narrow (spread wider than reward zone,
      // so there are 0 ticks of room below bestBid) vs shield_unsatisfied
      // (zone has room but in-zone depth is insufficient).
      const inv = Math.round(1 / tickSize);
      const spreadTicks = Math.round((liveBestAsk - liveBestBid) * inv);
      const maxSpreadTicks = Math.floor(rewardsMaxSpread * inv);
      const slackTicks = Math.max(0, Math.floor((2 * maxSpreadTicks - spreadTicks) / 2));
      const reason = slackTicks === 0 ? "zone_too_narrow" : "shield_unsatisfied";

      log.warn(
        {
          marketId: spread.marketId,
          reason,
          liveBestBid,
          liveBestAsk,
          slackTicks,
          depthShield: Math.round(shield),
          bidVol12h: Math.round(bidVol12h),
          rewardsMaxSpread,
        },
        "BUY placement suppressed — no valid shield-safe price in reward zone",
      );
    }

    // BUY-only LP: we never place SELL orders. Any YES tokens acquired from a
    // fill are dumped immediately via FAK (fill-handler-engine) and the market
    // is FILL_TRIPPED, so there's no SELL quoting path and no inventory unwind.
    //
    // Skip the BUY when:
    //   (a) depth shield can't be satisfied (null return), OR
    //   (b) the computed bid price is at or above the current best ask.
    //
    // Guard (b) prevents crossing the spread as a taker. Polymarket has no
    // PostOnly order type, so if our bid >= bestAsk the exchange will match
    // us immediately as a taker rather than resting as a maker. This can
    // happen when the book state is stale (e.g. a large trade widens the
    // spread just before our order arrives). Skipping the tick is safe —
    // the next spread-calculated event will use the refreshed book.
    if (bidPrice !== null) {
      if (liveBestAsk > 0 && bidPrice >= liveBestAsk) {
        log.warn(
          { marketId: spread.marketId, bidPrice, liveBestAsk },
          "BUY skipped — bid price at or above live best ask; would cross spread as taker",
        );
      } else {
        const buySize = Math.floor(capital / bidPrice);
        if (buySize >= minOrderSize || (bypassMinOrderSizeCheck && buySize > 0)) {
          desired.push({ side: "BUY", price: bidPrice, size: buySize, layer: 0 });
        }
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

    // Cache the tokenId before any async work. Belt-and-suspenders fallback for
    // cancelAllLpForMarket in edge cases where marketConfig may not be accessible
    // while we are awaiting signatures or the HTTP post below.
    marketTokenIds.set(marketId, entry.yesTokenId);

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

    // ── Race guard 1: fill during signing ────────────────────────────
    // A fill WS event can arrive while we await signOrder above. The
    // market:fill-tripped handler fires synchronously and sets phase to
    // FILL_TRIPPED. Re-read state before submitting to the exchange — if
    // the market tripped, abort.
    if (store.getState().markets[marketId]?.phase === "FILL_TRIPPED") {
      log.warn({ marketId }, "Market fill-tripped during order signing — aborting placement");
      return;
    }

    const requests = orders.map((order, i) => {
      const signed = signedOrders[i];
      if (signed === undefined) throw new Error(`Missing signed order at index ${i.toString()}`);
      return {
        tokenId: entry.yesTokenId,
        side: order.side,
        price: order.price,
        size: order.size,
        signedOrder: signed,
        // LP orders are always GTC resting orders — PostOnly guarantees we are
        // always the maker. If the book moves between our price computation and
        // the POST reaching the exchange, the order is rejected (not filled as a
        // taker). The spread engine re-quotes on the next book update.
        postOnly: true,
      };
    });

    try {
      const responses = await clobAdapter.postOrders(requests);

      // ── Race guard 2: fill during postOrders HTTP call ────────────
      // A fill can arrive while we await postOrders. cancelAllLpForMarket from
      // onMarketFillTripped may have already run — but if activeOrders was
      // empty at that moment, that call was a no-op and these newly placed
      // orders are now live with no pending cancel. Cancel them here directly
      // (targeted, so the unwind engine's passive ASK is unaffected).
      if (store.getState().markets[marketId]?.phase === "FILL_TRIPPED") {
        const idsToCancel = responses
          .map((r) => r?.orderId)
          .filter((id): id is string => id !== undefined);
        log.warn(
          { marketId, orderCount: idsToCancel.length },
          "Market fill-tripped during order posting — cancelling newly placed orders",
        );
        if (idsToCancel.length > 0) {
          try {
            await clobAdapter.cancelOrders(idsToCancel);
          } catch (cancelErr: unknown) {
            log.error({ error: cancelErr, marketId, idsToCancel }, "Failed to cancel post-trip orders — manual cleanup required");
          }
        }
        return; // do NOT emit order:placed — these orders are being discarded
      }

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
   * desired order there's a resting order at the same side + price + size
   * (within tolerance).
   *
   * Price comparison uses snapped values to avoid float drift. Size uses a
   * fractional tolerance (`sizeTolerance`) so that small `allocatedCapital`
   * oscillations (e.g. active-set ±1 market ≈ 7% swing) don't trigger a
   * cancel+replace round-trip. A resting size `r` is considered matching
   * desired size `d` when |r − d| / d ≤ sizeTolerance.
   *
   * Set sizeTolerance = 0 to require exact size equality (original behaviour).
   */
  function restingOrdersMatch(
    desired: ReadonlyArray<DesiredOrder>,
    resting: ReadonlyArray<{ side: string; price: number; size: number }>,
    tickSize: number,
    sizeTolerance: number,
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
        if (r.side !== d.side || snapPrice(r.price, tickSize) !== dSnap) continue;
        const sizeOk = sizeTolerance > 0
          ? d.size === 0
            ? r.size === 0
            : Math.abs(r.size - d.size) / d.size <= sizeTolerance
          : r.size === d.size;
        if (sizeOk) {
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

    // Don't reconcile when not in ACTIVE phase
    if (market.phase !== "ACTIVE") return;

    // ── Compare desired vs resting ────────────────────────────────────
    // Build the desired order set first. If it matches what's already on the
    // book (same side + price + size for every order), skip the cancel/place
    // cycle entirely. This preserves our FIFO queue position and saves two
    // API round-trips per tick for the common "nothing changed" case.
    const desired = buildDesiredOrders(spread, entry.minOrderSize);
    const tickSize = market.tickSize ?? 0.01;

    // Only compare against BUY orders. SELL orders belong to the unwind engine,
    // which manages their lifecycle independently — the LP strategy must never
    // cancel an unwind SELL or its queue position on an active drain is lost.
    const allActive = Object.values(market.activeOrders).filter((o) => o.side === "BUY");
    const sizeTolerance = config.orderSizing.orderSizingTolerancePct;
    if (restingOrdersMatch(desired, allActive, tickSize, sizeTolerance)) {
      // Special case: desired=[] AND resting=[] means we WANT to quote but can't
      // (depth shield unsatisfied, bid would cross best ask, buySize < minOrderSize,
      // etc.). "Orders unchanged" is misleading here — nothing is where we want it.
      // The real reason is already logged inside buildDesiredOrders; this log just
      // surfaces the suppression state per-market so it's observable.
      if (desired.length === 0 && allActive.length === 0) {
        log.debug(
          { marketId: spread.marketId },
          "Quoting suppressed — no desired orders this tick (see prior shield/cross warn)",
        );
      } else {
        log.debug(
          { marketId: spread.marketId, orders: allActive.length },
          "Orders unchanged — skipping reconcile",
        );
      }
      return;
    }

    // ── Cancel stale orders ───────────────────────────────────────────
    if (allActive.length > 0) {
      // Classify per-order so the Orders tab can show *why* we cancelled:
      //   • depth_change → shield walk stepped the desired price back (or empty
      //     desired set because shield couldn't be satisfied at all) ⇒ liquidity
      //     at our placement tick changed.
      //   • drift        → desired price matches the raw spread target, but the
      //     resting order is at a different price ⇒ the spread (best bid/ask)
      //     moved.
      //   • stale        → only size differs (e.g. capital rebalance).
      const reasonFor = (o: { side: string; price: number; size: number }):
        "depth_change" | "drift" | "stale" => {
        const d = desired.find((x) => x.side === o.side);
        if (d === undefined) {
          // No desired order on this side — shield unsatisfied (BUY-only model,
          // so only our BUY can go missing here).
          return "depth_change";
        }
        const dSnap = snapPrice(d.price, tickSize);
        const rSnap = snapPrice(o.price, tickSize);
        if (dSnap !== rSnap) {
          // Price changed — was it the spread target (bid) or the shield walk?
          const targetSnap = snapPrice(spread.bidPrice, tickSize);
          return dSnap === targetSnap ? "drift" : "depth_change";
        }
        return "stale"; // size-only change
      };

      try {
        const ids = allActive.map((o) => o.orderId);
        const result = await clobAdapter.cancelOrders(ids);
        const now = new Date();
        const orderById = new Map(allActive.map((o) => [o.orderId, o]));
        for (const orderId of result.cancelled) {
          const o = orderById.get(orderId);
          const reason = o !== undefined ? reasonFor(o) : "stale";
          bus.emit("order:cancelled", { orderId, marketId: spread.marketId, reason, timestamp: now });
        }

        // Abort placement if the CLOB didn't confirm all cancels.
        // An unconfirmed cancel means the order may still be live on the exchange.
        // Placing new orders on top would create duplicate live orders at different
        // prices (exactly the Whitecaps incident: 87¢ wasn't confirmed cancelled,
        // 88¢ was placed anyway → 2 live orders).
        const notCancelled = ids.filter((id) => !result.cancelled.includes(id));
        if (notCancelled.length > 0) {
          log.warn(
            { marketId: spread.marketId, notCancelled, confirmed: result.cancelled.length, total: ids.length },
            "Some orders not confirmed cancelled by CLOB — aborting placement to avoid doubling up",
          );
          return;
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

    // Re-read fresh state — phase may have changed to FILL_TRIPPED while the
    // cancel HTTP call was in flight.
    const freshState = store.getState();
    const freshMarket = freshState.markets[spread.marketId];
    if (freshMarket === undefined) return;

    // Re-check phase after the async cancel. A fill may have arrived while we were
    // awaiting the cancel HTTP call, transitioning the market to FILL_TRIPPED.
    // Without this check we'd place fresh LP orders right after cancelling.
    if (freshMarket.phase !== "ACTIVE") return;

    // ── Hard active-market cap ────────────────────────────────────────
    // Before placing, check that we won't exceed maxActiveMarkets.
    // We count two things:
    //   1. Markets that currently have active orders in state (cancels-in-flight
    //      still show here until order:cancelled clears them — intentional).
    //   2. Markets whose placeOrders HTTP call is already in-flight but hasn't
    //      updated state yet (pendingPlacements). This closes the race where two
    //      new markets both pass the check before either's HTTP call returns.
    //
    // A market that already has orders (price/size update path) is exempt —
    // it's replacing its own existing slot, not claiming a new one.
    const alreadyHasOrders = Object.keys(freshMarket.activeOrders).length > 0;
    if (!alreadyHasOrders) {
      const marketsWithOrders = Object.values(freshState.markets).filter(
        (m) => Object.keys(m.activeOrders).length > 0,
      ).length;
      const claimedSlots = marketsWithOrders + pendingPlacements.size;
      if (claimedSlots >= config.rewardScanner.maxActiveMarkets) {
        log.debug(
          {
            marketId: spread.marketId,
            marketsWithOrders,
            pendingPlacements: pendingPlacements.size,
            maxActiveMarkets: config.rewardScanner.maxActiveMarkets,
          },
          "Active market cap reached — deferring placement until a slot frees",
        );
        return;
      }
    }

    // Place the desired set that triggered the cancel — NOT a fresh rebuild.
    //
    // Previously this re-called buildDesiredOrders against the latest book,
    // but the book can shift back during the ~200ms cancel HTTP round-trip.
    // That caused no-op cancel→re-place cycles at the same price/size,
    // destroying FIFO queue position for no benefit. The phase/fill-tripped
    // guards above already protect against stale decisions; the desired set
    // computed at the top of reconcileOrders is the correct one to act on.
    if (desired.length > 0) {
      pendingPlacements.add(spread.marketId);
      try {
        await placeOrders(spread.marketId, desired);
      } finally {
        pendingPlacements.delete(spread.marketId);
      }
    }
  }

  // ─── Cancel All LP (BUY) Orders For Market ────────────────────────
  //
  // Targets ONLY the LP's resting BUY orders. SELL orders are owned by the
  // unwind engine (passive ASKs during Phase 1) and must survive every
  // mid-run LP-side cancel path — cancelling them would cost queue position
  // on an active drain. Startup/shutdown global cancels still wipe SELLs via
  // reconciler.cancelAll() and unwind-engine.stop(), which is correct.
  //
  // We deliberately do NOT call the market-wide /cancel-market-orders
  // endpoint here because it has no side filter and would nuke our own
  // passive ASKs along with the LP BUYs.

  async function cancelAllLpForMarket(
    marketId: MarketId,
    reason: "stale" | "market_disabled" | "drift" | "depth_change" | "fill_tripped" | "periodic",
    logMessage: string,
  ): Promise<void> {
    const state = store.getState();
    const market = state.markets[marketId];

    if (market === undefined) return;

    // Filter to BUY — SELLs are unwind-owned and never touched here.
    const buyOrders = Object.values(market.activeOrders).filter((o) => o.side === "BUY");

    if (buyOrders.length === 0) {
      // Nothing tracked. The in-flight placeOrders race guard (inside
      // placeOrders itself) already covers the "fill_tripped arrives mid-POST"
      // case by cancelling each just-placed id before emitting order:placed.
      return;
    }

    log.info({ marketId, count: buyOrders.length, reason }, logMessage);

    try {
      const ids = buyOrders.map((o) => o.orderId);
      const result = await clobAdapter.cancelOrders(ids);
      const now = new Date();
      const orderById = new Map(buyOrders.map((o) => [o.orderId, o]));
      for (const orderId of result.cancelled) {
        if (orderById.has(orderId)) {
          bus.emit("order:cancelled", { orderId, marketId, reason, timestamp: now });
        }
      }
      log.debug(
        { marketId, confirmed: result.cancelled.length, requested: ids.length },
        "LP cancel-all (BUY-only) complete",
      );
    } catch (err: unknown) {
      log.error({ error: err, marketId }, "LP cancel-all failed");
    }
  }

  // ─── Periodic Cancel-And-Repost ─────────────────────────────────────
  // Bounds how long our order can be queue-stale. Polymarket WS does NOT
  // broadcast cancels by other LPs, so after placement our observed FIFO
  // position silently degrades as the queue drains around us. Re-posting
  // every N seconds resets that observation window at a small cost: a
  // momentary loss of queue position on every repost.
  //
  // Per-market deterministic offset keeps the fleet desynced and never
  // fires at the `:00` second (the obvious reward-snapshot candidate).

  const periodicTimers = new Map<MarketId, ReturnType<typeof setTimeout>>();

  function schedulePeriodicRepost(marketId: MarketId): void {
    const intervalMs = config.lp.periodicRepost?.intervalMs ?? 0;
    if (intervalMs <= 0) return; // feature disabled
    if (periodicTimers.has(marketId)) return; // already scheduled

    const intervalSec = Math.max(2, Math.floor(intervalMs / 1000));
    const offsetSec = computePeriodicOffsetSec(marketId, intervalSec);

    const fire = (): void => {
      // Re-check that we still care about this market. If it was removed or
      // fill-tripped between scheduling and firing, skip the cancel — the
      // lifecycle handlers already cleared the orders.
      const state = store.getState();
      const market = state.markets[marketId];
      if (market === undefined || market.phase !== "ACTIVE") {
        clearPeriodicRepost(marketId);
        return;
      }
      void cancelAllLpForMarket(
        marketId,
        "periodic",
        "Periodic cancel-and-repost — resetting FIFO queue",
      );
      // Chain the next fire. Using setTimeout instead of setInterval so each
      // fire's jitter (HTTP latency, event loop pressure) does NOT drift the
      // wall-clock alignment — every schedule is a fresh offset computation.
      const nextDelay = computeInitialDelayMs(Date.now(), intervalMs, offsetSec);
      const nextHandle = setTimeout(fire, nextDelay);
      periodicTimers.set(marketId, nextHandle);
    };

    const initialDelay = computeInitialDelayMs(Date.now(), intervalMs, offsetSec);
    const handle = setTimeout(fire, initialDelay);
    periodicTimers.set(marketId, handle);
    log.debug(
      { marketId, offsetSec, intervalMs, initialDelayMs: initialDelay },
      "Periodic repost timer scheduled",
    );
  }

  function clearPeriodicRepost(marketId: MarketId): void {
    const handle = periodicTimers.get(marketId);
    if (handle !== undefined) {
      clearTimeout(handle);
      periodicTimers.delete(marketId);
    }
  }

  function clearAllPeriodicRepost(): void {
    for (const handle of periodicTimers.values()) clearTimeout(handle);
    periodicTimers.clear();
  }

  // ─── Event Handlers ────────────────────────────────────────────────

  function onSpreadCalculated(event: LpSpreadCalculatedEvent): void {
    lastSpread.set(event.marketId, event);
    // Schedule the periodic timer on first activity for this market.
    // Safe to call repeatedly — schedulePeriodicRepost no-ops if already set.
    schedulePeriodicRepost(event.marketId);
    void serializedReconcile(event);
  }

  function onMarketRemoved(event: MarketRemovedEvent): void {
    clearPeriodicRepost(event.marketId);
    // LP BUY orders only — unwind engine's onMarketRemoved handler escalates
    // any open SELL ASKs to Phase-2 FAK on the next tick.
    void cancelAllLpForMarket(event.marketId, "market_disabled", "Market removed — cancelling LP orders");
  }

  function onMarketFillTripped(event: MarketFillTrippedEvent): void {
    // Market tripped due to a fill — cancel the LP's resting BUY orders.
    // Phase is already FILL_TRIPPED in state (reducer ran synchronously before
    // this handler fires), so reconcileOrders will never re-quote this market.
    // Any just-placed BUY that hasn't hit activeOrders yet is handled by the
    // post-place race guard inside placeOrders. SELLs (unwind ASKs) are left
    // alone — the unwind engine drains the resulting position independently.
    clearPeriodicRepost(event.marketId);
    void cancelAllLpForMarket(event.marketId, "fill_tripped", "Market fill-tripped — cancelling LP orders");
  }

  // Track last spread per market so the dark-market watchdog and dump-failed handler
  // can re-run reconciliation without waiting for the next spread event.
  const lastSpread = new Map<MarketId, LpSpreadCalculatedEvent>();

  /**
   * Tick handler — triggered every tickIntervalMs by the tick engine.
   * Re-evaluates desired orders (recalculates depth shield from fresh book
   * data) and only cancels + re-places if price/size changed. At 1s ticks
   * this gives near-real-time reaction to book changes while preserving
   * FIFO queue position when nothing has moved.
   */
  function onTickReconcile(event: TickSpreadEvent): void {
    const state = store.getState();
    const market = state.markets[event.marketId];
    if (market === undefined) return;
    if (market.phase !== "ACTIVE") return;

    const spread = lastSpread.get(event.marketId);
    if (spread === undefined) return;

    void serializedReconcile(spread);
  }

  return {
    start(): Promise<void> {
      bus.on("lp:spread-calculated", onSpreadCalculated);
      bus.on("tick:spread", onTickReconcile);
      bus.on("market:removed", onMarketRemoved);
      bus.on("market:fill-tripped", onMarketFillTripped);
      log.info({}, "LP Order manager engine started");
      return Promise.resolve();
    },

    stop(): Promise<void> {
      bus.removeListener("lp:spread-calculated", onSpreadCalculated);
      bus.removeListener("tick:spread", onTickReconcile);
      bus.removeListener("market:removed", onMarketRemoved);
      bus.removeListener("market:fill-tripped", onMarketFillTripped);
      lastSpread.clear();
      pendingPlacements.clear();
      marketTokenIds.clear();
      clearAllPeriodicRepost();
      log.info({}, "LP Order manager engine stopped");
      return Promise.resolve();
    },
  };
}
