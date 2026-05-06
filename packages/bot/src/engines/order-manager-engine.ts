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
  applyShieldTolerance,
  lookupFromMap,
  shieldedBidPrice,
  mirrorBookMap,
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
  /**
   * Token we are placing the order against. For two-sided quoting we emit
   * a BUY on the YES token AND a BUY on the NO token per market. The NO
   * BUY lands on the merged matching engine as an ask at (1 − no_price) —
   * exactly the "ask side" of the reward formula's Q_two calculation.
   */
  tokenId: string;
  /** Always BUY — we never place SELL/short orders from the LP strategy. */
  side: "BUY";
  /** Price in the token's own price space (YES price for YES BUY, NO price for NO BUY). */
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

    const bidVol24h = marketCfg?.bidVol24h ?? 0;
    const askVol24h = marketCfg?.askVol24h ?? 0;
    // Per-leg shields: the same physical depth has different USDC values in
    // YES vs NO price space (a 3,100-token level prices to $2,697 at YES=$0.87
    // and $403 at NO=$0.13). Sizing each leg's shield off its own side's
    // 24h flow keeps the gate symmetric on asymmetric markets and matches
    // the scanner's per-leg shield computation in http-rewards.
    const shieldYes = computeShieldThreshold(bidVol24h, config.lp.depthShieldMultiplier, config.lp.depthShieldMinUsdc);
    const shieldNo = computeShieldThreshold(askVol24h, config.lp.depthShieldMultiplier, config.lp.depthShieldMinUsdc);
    // Effective gate: relax the strict shield by `depthShieldTolerancePct`
    // so the order-manager admits placements when in-zone depth is at least
    // (1 − tolerance) × shield. Has to match the scanner's gate exactly —
    // otherwise a market the scanner admitted at 0.81×shield would still be
    // rejected here and produce a zombie active slot. See pure/depth-shield's
    // applyShieldTolerance docstring for the full rationale.
    const shieldYesGate = applyShieldTolerance(shieldYes, config.lp.depthShieldTolerancePct);
    const shieldNoGate = applyShieldTolerance(shieldNo, config.lp.depthShieldTolerancePct);

    // ── Two-sided quoting ─────────────────────────────────────────────
    //
    // We place two BUY orders per market:
    //   • BUY on YES at YES best bid (contributes to Q_one)
    //   • BUY on NO  at NO  best bid (contributes to Q_two; appears on the
    //     merged matching engine as an ASK at 1 − no_price)
    //
    // Polymarket's LP reward formula penalises one-sided liquidity by a
    // factor of 3 (Q_min = max(min(Q1,Q2), max(Q1,Q2)/3)); running both
    // sides lifts us out of the /3 regime. The pure-function pipeline for
    // the NO BUY is identical to the YES BUY — we just feed it the mirrored
    // book (YES asks re-expressed as NO bids via p → 1−p), which gives the
    // same bid-side semantics in NO price space.
    //
    // Capital is split 50/50 by default across the two sides. The total
    // allocated notional per market matches single-sided behaviour.
    // Clamp the ratio to [0, 1] and default to 0.5 on missing/NaN — the
    // knob is load-bearing, a bad value would push capital into NaN sizes.
    const rawRatio = config.lp.askSideCapitalRatio;
    const askSideCapitalRatio =
      typeof rawRatio === "number" && isFinite(rawRatio)
        ? Math.min(1, Math.max(0, rawRatio))
        : 0.5;
    const capitalYes = capital * (1 - askSideCapitalRatio);
    const capitalNo = capital * askSideCapitalRatio;

    // ── Per-tokenId own-order strip ─────────────────────────────────────
    //
    // The shield walk counts USDC queued AHEAD of our placement in FIFO
    // order — we must exclude our OWN orders on that side (see below for
    // the single-sided rationale). With two-sided, we key the strip by
    // tokenId so the YES-side shield excludes only our YES BUYs and the
    // NO-side shield excludes only our NO BUYs.
    const ourYesBuyTokensByPrice = new Map<number, number>();
    const ourNoBuyTokensByPrice = new Map<number, number>();
    const yesTokenId = marketCfg?.yesTokenId;
    const noTokenId = marketCfg?.noTokenId;
    for (const o of Object.values(market?.activeOrders ?? {})) {
      if (o.side !== "BUY") continue;
      const snapped = snapPrice(o.price, tickSize);
      if (o.tokenId === yesTokenId) {
        ourYesBuyTokensByPrice.set(snapped, (ourYesBuyTokensByPrice.get(snapped) ?? 0) + o.size);
      } else if (o.tokenId === noTokenId) {
        ourNoBuyTokensByPrice.set(snapped, (ourNoBuyTokensByPrice.get(snapped) ?? 0) + o.size);
      }
    }

    // ── YES BUY (same logic as single-sided, now parameterised) ─────────
    const rawYesBidLookup = lookupFromMap(book.bids, tickSize);
    const yesBidLookup = (price: number): number => {
      const raw = rawYesBidLookup(price);
      const ours = ourYesBuyTokensByPrice.get(snapPrice(price, tickSize)) ?? 0;
      return Math.max(0, raw - ours);
    };
    const yesBidPrice = shieldedBidPrice(
      spread.bidPrice, liveBestBid, liveBestAsk, tickSize, rewardsMaxSpread, shieldYesGate, yesBidLookup,
    );

    // ── NO BUY (mirrored book, same bid-side logic) ─────────────────────
    //
    // Mirror the live merged YES book into NO prices, then run the exact
    // same bid-side shield logic on the mirrored book. In NO space:
    //   • NO best bid = 1 − YES best ask
    //   • NO best ask = 1 − YES best bid
    //   • NO bids     = YES asks mirrored through p → 1−p
    //
    // The spread engine already computed `spread.askPrice` = YES best ask;
    // the NO BUY target is `1 − askPrice` (snapped).
    //
    // Short-circuit when capitalNo == 0 (single-sided mode, e.g.
    // askSideCapitalRatio = 0): no NO order will be sized regardless of
    // placement, so skip the mirror + shield walk entirely. Saves
    // O(levels) book mirroring and one shield walk per market per tick
    // — meaningful at scan-wide cadence with deep books.
    //
    // The default values (noBestBid/noBestAsk = 0, noBidPrice = null) are
    // deliberately unused downstream when capitalNo == 0:
    //   • Self-cross guard short-circuits on `noBidPrice !== null`.
    //   • pushOrder("no", ...) returns at its `price === null` guard
    //     before reading `noBestAsk`.
    //   • classify("no") is gated on `capitalNo > 0`.
    // Treat them as sentinels, not real values.
    let noBidPrice: number | null = null;
    let noBestBid: number = 0;
    let noBestAsk: number = 0;
    if (capitalNo > 0) {
      const noBook = mirrorBookMap({ bids: book.bids, asks: book.asks }, tickSize);
      noBestBid = snapPrice(1 - liveBestAsk, tickSize);
      noBestAsk = snapPrice(1 - liveBestBid, tickSize);
      const noBidTarget = snapPrice(1 - spread.askPrice, tickSize);
      const rawNoBidLookup = lookupFromMap(noBook.bids, tickSize);
      const noBidLookup = (price: number): number => {
        const raw = rawNoBidLookup(price);
        const ours = ourNoBuyTokensByPrice.get(snapPrice(price, tickSize)) ?? 0;
        return Math.max(0, raw - ours);
      };
      noBidPrice = shieldedBidPrice(
        noBidTarget, noBestBid, noBestAsk, tickSize, rewardsMaxSpread, shieldNoGate, noBidLookup,
      );
    }

    // ── Classify shield/zone failures for diagnostics ───────────────────
    const classify = (
      side: "yes" | "no",
      placement: number | null,
      bBid: number,
      bAsk: number,
    ): void => {
      if (placement !== null) return;
      const inv = Math.round(1 / tickSize);
      const spreadTicks = Math.round((bAsk - bBid) * inv);
      const maxSpreadTicks = Math.floor(rewardsMaxSpread * inv);
      const slackTicks = Math.max(0, Math.floor((2 * maxSpreadTicks - spreadTicks) / 2));
      const reason = slackTicks === 0 ? "zone_too_narrow" : "shield_unsatisfied";
      const sideShield = side === "yes" ? shieldYes : shieldNo;
      const sideVol = side === "yes" ? bidVol24h : askVol24h;
      log.warn(
        {
          marketId: spread.marketId,
          side,
          reason,
          bestBid: bBid,
          bestAsk: bAsk,
          slackTicks,
          depthShield: Math.round(sideShield),
          vol24h: Math.round(sideVol),
          rewardsMaxSpread,
        },
        `${side.toUpperCase()} BUY placement suppressed — no valid shield-safe price in reward zone`,
      );
    };
    classify("yes", yesBidPrice, liveBestBid, liveBestAsk);
    // Skip the NO classifier when the leg was short-circuited (capitalNo=0).
    // It would log a spurious "placement suppressed" warning even though
    // single-sided mode is the operator's intent, not a market problem.
    if (capitalNo > 0) {
      classify("no", noBidPrice, noBestBid, noBestAsk);
    }

    // ── Self-cross guard ────────────────────────────────────────────────
    //
    // Our YES BUY at X and our NO BUY at Y both live on the same merged
    // matching engine. The NO BUY appears there as an ASK at (1 − Y). If
    // X >= 1 − Y (equivalently X + Y >= 1), our own two orders would
    // match against each other — paying the spread to ourselves plus
    // two maker fees. Normally yes_bid + no_bid = 1 − spread < 1, so this
    // only fires when stale book data or a shield walk pushes prices
    // inside the spread. When it does, drop the NO side for this tick
    // and let the next book update re-evaluate.
    const crosses =
      yesBidPrice !== null &&
      noBidPrice !== null &&
      yesBidPrice + noBidPrice >= 1 - tickSize / 2;
    if (crosses) {
      log.warn(
        { marketId: spread.marketId, yesBidPrice, noBidPrice, sum: (yesBidPrice ?? 0) + (noBidPrice ?? 0) },
        "Self-cross guard: YES bid + NO bid ≥ 1 − tick; dropping NO side this tick",
      );
    }

    // ── Emit desired orders ─────────────────────────────────────────────
    const pushOrder = (
      sideLabel: "yes" | "no",
      tokenId: string | undefined,
      price: number | null,
      bestAskForCross: number,
      sideCapital: number,
    ): void => {
      if (price === null || tokenId === undefined) return;
      if (bestAskForCross > 0 && price >= bestAskForCross) {
        log.warn(
          { marketId: spread.marketId, side: sideLabel, price, bestAskForCross },
          `${sideLabel.toUpperCase()} BUY skipped — price at or above best ask; would cross spread as taker`,
        );
        return;
      }
      const size = Math.floor(sideCapital / price);
      if (size < minOrderSize && !(bypassMinOrderSizeCheck && size > 0)) return;
      desired.push({ tokenId, side: "BUY", price, size, layer: 0 });
    };

    pushOrder("yes", yesTokenId, yesBidPrice, liveBestAsk, capitalYes);
    if (!crosses) {
      pushOrder("no", noTokenId, noBidPrice, noBestAsk, capitalNo);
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

    // Cache the tokenId set before any async work. Belt-and-suspenders
    // fallback for cancelAllLpForMarket in edge cases where marketConfig may
    // not be accessible while we are awaiting signatures or the HTTP post
    // below. Under two-sided quoting each market has at most two active
    // tokenIds (yes + no) — track them as a set.
    marketTokenIds.set(marketId, entry.yesTokenId);

    const signedOrders = await Promise.all(
      orders.map((order) =>
        chainAdapter.signOrder({
          tokenId: order.tokenId,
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
        tokenId: order.tokenId,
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
          tokenId: order.tokenId,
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
    resting: ReadonlyArray<{ tokenId: string; side: string; price: number; size: number }>,
    tickSize: number,
    sizeTolerance: number,
  ): boolean {
    if (desired.length !== resting.length) return false;
    // For our 1–2 order set, O(n²) is fine. Matching key: (tokenId, side, price)
    // — under two-sided quoting a single market may have two BUYs at
    // different tokenIds, so the token must participate in the match.
    const matched = new Set<number>();
    for (const d of desired) {
      const dSnap = snapPrice(d.price, tickSize);
      let found = false;
      for (let i = 0; i < resting.length; i++) {
        if (matched.has(i)) continue;
        const r = resting[i]!;
        if (r.tokenId !== d.tokenId) continue;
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
      const reasonFor = (o: { tokenId: string; side: string; price: number; size: number }):
        "depth_change" | "drift" | "stale" => {
        // Match by (tokenId, side) — under two-sided quoting the market can
        // have two BUYs at different tokenIds, and we must compare each
        // resting order to its corresponding desired one.
        const d = desired.find((x) => x.tokenId === o.tokenId && x.side === o.side);
        if (d === undefined) {
          // No desired order for this (tokenId, side) pair — shield
          // unsatisfied or cross guard triggered. Either way the liquidity
          // at our placement tick changed.
          return "depth_change";
        }
        const dSnap = snapPrice(d.price, tickSize);
        const rSnap = snapPrice(o.price, tickSize);
        if (dSnap !== rSnap) {
          // Price changed — was it the spread target (bid) or the shield walk?
          // Spread target is tokenId-specific: bidPrice for YES, (1−askPrice)
          // for NO (which is the NO best bid in NO price space).
          const targetSnap = o.tokenId === entry.yesTokenId
            ? snapPrice(spread.bidPrice, tickSize)
            : snapPrice(1 - spread.askPrice, tickSize);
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

      // Verify Polymarket confirmed every requested cancel. The
      // `onSpreadCalculated` reconcile path has carried this guard since
      // the Whitecaps incident (lines 680–687); `cancelAllLpForMarket`
      // historically didn't, which let partial-cancel responses orphan
      // any not-confirmed order forever:
      //
      //   1. Bot asks Polymarket to cancel [id1, id2].
      //   2. Response confirms only id1.
      //   3. Bot emits order:cancelled for id1 → reducer drops id1
      //      from state.markets[id].activeOrders.
      //   4. id2 stays live on Polymarket but is invisible to the bot.
      //   5. Next placement cycle sees activeOrders without id2 and
      //      places a fresh order on the same leg → duplicate orders
      //      at slightly different prices.
      //
      // Across 53 ACTIVE↔DISABLED churn cycles on a single FIFA market
      // (24 h window, 2026-05-02 → 2026-05-03), this exact race left
      // 4 orphan BUYs that survived multiple bot restarts.
      //
      // Guard semantics: KEEP not-confirmed-cancelled orders in
      // in-memory state. Each subsequent reason-firing event
      // (periodic, market_disabled, etc.) will retry them, and the
      // periodic-repost timer guarantees we re-attempt within
      // ~30 s — eventually catching up if the first cancel was a
      // transient API blip. Crucially, do NOT emit order:cancelled
      // for ids the API didn't confirm: the in-memory invariant
      // "tracked ⇒ live on Polymarket" is what prevents duplicates.
      const notCancelled = ids.filter((id) => !result.cancelled.includes(id));
      if (notCancelled.length > 0) {
        log.error(
          {
            marketId,
            reason,
            notCancelled,
            confirmed: result.cancelled.length,
            requested: ids.length,
          },
          "LP cancel-all: some orders NOT confirmed cancelled by CLOB — "
            + "leaving them tracked in state to retry on the next cycle. "
            + "If this repeats, the orders may be stuck live on Polymarket.",
        );
      } else {
        log.debug(
          { marketId, confirmed: result.cancelled.length, requested: ids.length },
          "LP cancel-all (BUY-only) complete",
        );
      }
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
