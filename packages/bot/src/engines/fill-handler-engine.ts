import type EventEmitter from "eventemitter3";
import type { BotEvents, LpDumpFailedEvent, OrderPlacedEvent } from "../domain/events";
import type { StateStore } from "../core/state";
import type { WsClobUserAdapter, WsClobUserAuth, UserMessage } from "../adapters/ws-clob";
import type { HttpClobAdapter } from "../adapters/http-clob";
import type { ChainAdapter } from "../adapters/chain";
import type { LogAdapter } from "../domain/log";
import type { Engine } from "./index";
import {
  computeWeightedFillPrice,
  computeFillCost,
  computeSpreadCost,
  dumpSideFor,
} from "../pure/fill-math";
import { selectDumpPrice, ceilToCent } from "../pure/dump";

type TradeMessage = Extract<UserMessage, { event_type: "trade" }>;
type OrderMessage = Extract<UserMessage, { event_type: "order" }>;

/**
 * Fill Handler Engine (LP version — dump & discard).
 *
 * When an unwanted fill is detected:
 *  1. Emit order:filled so the state store updates balances
 *  2. Emit market:removed(fill_tripped) — permanently discard the market this session,
 *     cancel all resting LP orders, and free the slot for the scanner to replace
 *  3. Execute the dump: place aggressive FAK at worst available book price to go flat
 *  4. Emit lp:dump-completed so P&L accounting reflects the spread cost
 *
 * Fills are treated as information shocks — the market is considered hostile for the
 * rest of the session. The slot is freed immediately for a safer replacement.
 */

export type FillHandlerEngineDeps = {
  bus: EventEmitter<BotEvents>;
  store: StateStore;
  wsAdapter: WsClobUserAdapter;
  clobAdapter: HttpClobAdapter;
  chainAdapter: ChainAdapter;
  auth: WsClobUserAuth;
  log: LogAdapter;
  /**
   * Maximum acceptable slippage for the dump FAK, as a fraction of the fill price.
   * If the best available bid is more than this far below the fill price, the dump
   * is aborted and lp:dump-failed is emitted so ASK-only quoting handles the position.
   * Example: 0.25 = abort if best bid < fillPrice × 0.75.
   */
  maxDumpSlippage: number;
};

export function createFillHandlerEngine({
  bus,
  store,
  wsAdapter,
  clobAdapter,
  chainAdapter,
  auth,
  log,
  maxDumpSlippage,
}: FillHandlerEngineDeps): Engine {
  /**
   * Deduplication set for WS trade events. Polymarket delivers one message per
   * status transition (MATCHED → MINED → CONFIRMED) and may also replay MATCHED.
   * We only act on MATCHED — this set blocks any duplicate delivery.
   *
   * Cleared on stop(). Size is bounded by the number of trades in all subscribed
   * markets during a session — small enough to never need active eviction.
   */
  const processedTradeIds = new Set<string>();

  /**
   * Independent record of every LP order we placed, keyed by orderId.
   * Survives the cancel race: reconcileOrders may cancel an already-filled
   * order (exchange returns it as "not in not_canceled" because it's gone),
   * which removes it from the state store's activeOrders BEFORE the WS fill
   * event arrives. This map lets the fill handler still recognize the order
   * as ours and trigger the dump.
   *
   * Never evicted proactively — fills can arrive slightly after the cancel WS
   * event, so removing on cancel would break the cancel-race protection.
   * Cleared on stop(). Size is bounded by orders placed per session (small).
   */
  type PlacedOrder = { side: "BUY" | "SELL"; marketId: string; tokenId: string };
  const placedOrders = new Map<string, PlacedOrder>();

  /**
   * Dump orders placed by executeDump, awaiting WS confirmation.
   * Keyed by the dump order's orderId (from postOrders response).
   *
   * On fill  → taker_order_id in "trade" WS event matches → emit dump-completed.
   * On FOK cancel → "order" CANCELLATION WS event matches → emit dump-failed.
   * On timeout → fallback after DUMP_CONFIRM_TIMEOUT_MS → emit dump-failed.
   */
  type PendingDump = {
    marketId: string;
    dumpSide: "BUY" | "SELL";
    size: number;
    fillPrice: number;  // original LP fill price (for spread cost)
    dumpPrice: number;  // price we placed the dump at
    timeoutHandle: ReturnType<typeof setTimeout>;
  };
  const pendingDumpOrders = new Map<string, PendingDump>();
  const DUMP_CONFIRM_TIMEOUT_MS = 30_000; // 30 s — generous for on-chain settle

  function resolvePendingDump(orderId: string, pending: PendingDump, actualDumpPrice: number): void {
    clearTimeout(pending.timeoutHandle);
    pendingDumpOrders.delete(orderId);
    const spreadCost = computeSpreadCost(pending.fillPrice, actualDumpPrice, pending.size);
    log.info(
      {
        marketId: pending.marketId,
        dumpOrderId: orderId,
        dumpSide: pending.dumpSide,
        dumpPrice: actualDumpPrice.toFixed(4),
        fillPrice: pending.fillPrice.toFixed(4),
        priceDelta: Math.abs(pending.fillPrice - actualDumpPrice).toFixed(4),
        size: pending.size,
        spreadCost: spreadCost.toFixed(4),
      },
      "Dump order fill confirmed via WS — emitting dump-completed",
    );
    bus.emit("lp:dump-completed", {
      marketId: pending.marketId,
      dumpPrice: actualDumpPrice,
      size: pending.size,
      spreadCost,
      timestamp: new Date(),
    });
  }

  function rejectPendingDump(orderId: string, pending: PendingDump, reason: string): void {
    clearTimeout(pending.timeoutHandle);
    pendingDumpOrders.delete(orderId);
    log.warn(
      { marketId: pending.marketId, dumpOrderId: orderId, reason },
      "Dump order did not fill — emitting dump-failed, quoting will resume",
    );
    const failedEvent: LpDumpFailedEvent = {
      marketId: pending.marketId,
      dumpSide: pending.dumpSide,
      size: pending.size,
      attempts: 1,
      timestamp: new Date(),
    };
    bus.emit("lp:dump-failed", failedEvent);
  }

  function handleTrade(msg: TradeMessage): void {
    // ── Diagnostic entry log — emitted for every trade event reaching this handler ──
    log.info(
      {
        tradeId: msg.id,
        status: msg.status,
        marketId: msg.market,
        takerOrderId: msg.taker_order_id,
        makerOrderCount: msg.maker_orders?.length ?? 0,
        makerOrderIds: msg.maker_orders?.map((m) => m.order_id),
        tradePrice: msg.price,
        tradeSide: msg.side,
        tradeSize: msg.size,
        placedOrdersSize: placedOrders.size,
        pendingDumpsSize: pendingDumpOrders.size,
      },
      "Fill handler: trade event received",
    );

    // Only act on the first notification of a fill.
    // MINED and CONFIRMED are informational; acting on them would triple-dump.
    if (msg.status !== "MATCHED") {
      log.debug({ tradeId: msg.id, status: msg.status }, "Fill handler: non-MATCHED status — skipping");
      return;
    }

    // Guard against duplicate WS delivery of the same MATCHED event (tradeId).
    if (processedTradeIds.has(msg.id)) {
      log.warn({ tradeId: msg.id }, "Duplicate MATCHED trade event — ignoring");
      return;
    }
    processedTradeIds.add(msg.id);

    // Check if this trade is the fill confirmation for one of our pending dump orders.
    // Dump orders are taker orders — their orderId appears in taker_order_id, not maker_orders.
    const pendingDump = pendingDumpOrders.get(msg.taker_order_id);
    if (pendingDump !== undefined) {
      log.info({ tradeId: msg.id, dumpOrderId: msg.taker_order_id }, "Fill handler: trade is dump confirmation");
      resolvePendingDump(msg.taker_order_id, pendingDump, msg.price);
      return;
    }

    const marketId = msg.market;
    const state = store.getState();
    const market = state.markets[marketId];
    const marketConfig = state.marketConfigs[marketId];

    if (market === undefined || marketConfig === undefined) {
      log.warn(
        {
          marketId,
          tradeId: msg.id,
          knownMarkets: Object.keys(state.markets),
          knownConfigs: Object.keys(state.marketConfigs),
        },
        "Fill handler: fill received for UNKNOWN market — not in state store",
      );
      return;
    }

    // ── Taker-fill detection ──────────────────────────────────────────────────
    // In negRisk markets, a BUY YES order can be matched against a SELL NO order
    // on the complementary side — even with post_only=true — because Polymarket's
    // CLOB does not enforce PostOnly for cross-side negRisk matches. The resulting
    // trade has the bot's orderId in taker_order_id (not in maker_orders), so the
    // normal maker-order loop below would miss it entirely, leaving the bot with
    // untracked inventory and no dump triggered.
    //
    // We detect this BEFORE the makerOrders loop and route it through the same
    // fill-trip-dump path, using msg.price (the taker's YES price) and msg.size
    // (total tokens acquired) directly — which are correct here since the bot IS
    // the taker.
    const takerEntry = placedOrders.get(msg.taker_order_id);
    if (takerEntry !== undefined && takerEntry.marketId === marketId) {
      log.warn(
        {
          tradeId: msg.id,
          orderId: msg.taker_order_id,
          side: takerEntry.side,
          tradePrice: msg.price,
          tradeSize: msg.size,
          marketPhase: market.phase,
        },
        "Fill handler: LP order filled as TAKER — PostOnly not enforced (likely negRisk complementary match) — tripping market and dumping",
      );

      bus.emit("order:filled", {
        orderId: msg.taker_order_id,
        marketId,
        tokenId: marketConfig.yesTokenId,
        side: takerEntry.side,
        price: msg.price,
        filledSize: msg.size,
        timestamp: new Date(msg.timestamp),
      });

      if (market.phase !== "FILL_TRIPPED") {
        // Emit phase-changed first so market_phase_log captures the
        // ACTIVE → FILL_TRIPPED transition with the correct oldPhase.
        bus.emit("market:phase-changed", {
          marketId,
          oldPhase: market.phase,
          newPhase: "FILL_TRIPPED",
          reason: "fill_tripped",
          timestamp: new Date(),
        });
        bus.emit("market:fill-tripped", { marketId, timestamp: new Date() });
      }

      const dumpSide = dumpSideFor(takerEntry.side);
      void executeDump(
        marketId,
        dumpSide,
        msg.size,
        msg.price,
        marketConfig.yesTokenId,
        marketConfig.negRisk,
        marketConfig.makerFeeRate,
      );
      return;
    }

    // maker_orders contains ALL maker orders matched in this trade — including
    // the counterparty's complementary order (e.g. their BUY NO when we BUY YES).
    // We filter below to only act on order IDs we recognise as our own.
    const makerOrders = msg.maker_orders ?? [];
    if (makerOrders.length === 0) {
      log.warn({ tradeId: msg.id, marketId }, "Fill handler: trade has no maker_orders — cannot identify filled order");
      return;
    }

    // Diagnostic: show full state of lookup tables so we can see why orders
    // might or might not be recognized.
    log.info(
      {
        tradeId: msg.id,
        marketId,
        marketPhase: market.phase,
        makerOrderIds: makerOrders.map((m) => m.order_id),
        activeOrdersInState: Object.keys(market.activeOrders),
        placedOrdersTracked: [...placedOrders.keys()],
      },
      "Fill handler: lookup tables at time of fill",
    );

    // Look up our maker side. Primary source: placedOrders (survives cancel race).
    // Fallback: activeOrders (might be stale if cancel arrived before fill WS event).
    const lookupMakerSide = (orderId: string): "BUY" | "SELL" | undefined => {
      const placed = placedOrders.get(orderId);
      if (placed !== undefined) return placed.side;
      const activeOrder = market.activeOrders[orderId];
      if (activeOrder !== undefined) return activeOrder.side;
      return undefined; // truly unrecognized
    };

    let totalFilledSize = 0;
    const ourFills: Array<{ price: number; size: number }> = []; // for weighted avg price
    let ourFillSide: "BUY" | "SELL" = "BUY"; // will be set from first recognized fill

    for (const makerOrder of makerOrders) {
      const orderId = makerOrder.order_id;
      const filledSize = makerOrder.matched_amount;
      const price = makerOrder.price;

      // In binary prediction markets, maker_orders includes BOTH sides of a
      // trade: our LP order AND the counterparty's complementary order. Use
      // placedOrders (our own independent record) as the primary recognition
      // source — it survives the cancel race where reconcileOrders removes
      // an already-filled order from activeOrders before the WS event arrives.
      const makerSide = lookupMakerSide(orderId);

      log.debug(
        {
          tradeId: msg.id,
          orderId,
          filledSize,
          price,
          makerSide,
          inPlacedOrders: placedOrders.has(orderId),
          inActiveOrders: orderId in market.activeOrders,
          marketPhase: market.phase,
        },
        "Fill handler: evaluating maker order",
      );

      // makerSide is undefined → not our order (counterparty).
      if (makerSide === undefined) {
        log.debug({ tradeId: msg.id, orderId }, "Fill handler: maker order not recognized — treating as counterparty");
        continue;
      }

      // market.phase tells us whether this is the first fill or an additional partial.
      // The first fill sets phase to FILL_TRIPPED (synchronously, via bus.emit below).
      // Subsequent partial fills from the same sweep arrive with phase already FILL_TRIPPED.
      if (market.phase === "FILL_TRIPPED") {
        log.warn(
          { tradeId: msg.id, orderId, filledSize, price, side: makerSide },
          "Fill handler: additional partial fill for already-tripped market — accumulating for dump",
        );
      } else {
        log.info(
          {
            marketId,
            tradeId: msg.id,
            orderId,
            makerSide,
            takerSide: msg.side,
            price,
            filledSize,
          },
          "LP maker order filled — tripping market, initiating dump & discard",
        );
      }

      totalFilledSize += filledSize;
      ourFills.push({ price, size: filledSize });

      // 1. Emit order:filled so the state store updates balances and P&L.
      //    Use the maker's side (our side) so inventory tracking is correct.
      bus.emit("order:filled", {
        orderId,
        marketId,
        tokenId: marketConfig.yesTokenId,
        side: makerSide,
        price,
        filledSize,
        timestamp: new Date(msg.timestamp),
      });

      ourFillSide = makerSide;
    }

    // If all fills in this trade were replays, nothing left to do.
    if (totalFilledSize === 0) return;

    // 2. Dump direction: reverse of our fill side to go flat.
    //    If we bought YES → dump by selling. If we sold YES → dump by buying back.
    const dumpSide = dumpSideFor(ourFillSide);
    // Use the size-weighted average of our OWN maker order fill prices.
    // IMPORTANT: do NOT use msg.price (the top-level trade event price). In
    // Polymarket binary markets the top-level price is the TAKER's price, which
    // for a BUY NO taker equals (1 − our YES bid). E.g. our BUY YES at 0.40
    // yields msg.price = 0.60, making fillCost and spreadCost completely wrong.
    const avgFillPrice = computeWeightedFillPrice(ourFills);
    const midpoint = market.midpoint;
    const fillCost = computeFillCost(ourFillSide, avgFillPrice, midpoint);

    log.info(
      {
        marketId,
        tradeId: msg.id,
        fillCost: fillCost.toFixed(4),
        midpoint: midpoint.toFixed(4),
        dumpSide,
        totalFilledSize,
      },
      fillCost > 0
        ? "Adverse fill — will dump position at market"
        : "Favorable fill — will still dump to stay flat",
    );

    // 3. Permanently discard this market for the session and cancel all LP orders.
    //    Only emit on the FIRST fill — subsequent partial fills find the market
    //    already in FILL_TRIPPED phase (set synchronously by the first emit).
    if (market.phase !== "FILL_TRIPPED") {
      // Emit phase-changed first so market_phase_log captures the
      // ACTIVE → FILL_TRIPPED transition with the correct oldPhase.
      bus.emit("market:phase-changed", {
        marketId,
        oldPhase: market.phase,
        newPhase: "FILL_TRIPPED",
        reason: "fill_tripped",
        timestamp: new Date(),
      });
      bus.emit("market:fill-tripped", {
        marketId,
        timestamp: new Date(),
      });
    }

    // 4. Execute the dump as an aggressive FAK at market price
    void executeDump(marketId, dumpSide, totalFilledSize, avgFillPrice, marketConfig.yesTokenId, marketConfig.negRisk, marketConfig.makerFeeRate);
  }

  async function executeDump(
    marketId: string,
    dumpSide: "BUY" | "SELL",
    size: number,
    fillPrice: number,
    tokenId: string,
    negRisk: boolean,
    makerFeeRate: number,
  ): Promise<void> {
    // ── Market order via live orderbook ────────────────────────────────
    // Fetch the live book and sign at the worst available price on the
    // opposite side. For a SELL this is the lowest bid in the book — which
    // means "I'll accept any bid currently posted." The exchange matches
    // at actual bid prices (price improvement), so we receive the real
    // market rate, not the signed floor.
    //
    // FAK (Fill-And-Kill) fills whatever depth exists right now and cancels
    // any unfilled remainder — equivalent to clicking "Market Sell" in the
    // Polymarket UI. Partial fills are fine; the ASK-only quoting mode
    // (see buildDesiredOrders BUY suppression) handles leftover inventory.
    //
    // Only retry on "not enough balance": YES tokens may not be credited
    // on-chain yet (Polygon settlement takes 4-12 s). All other errors are
    // non-retryable — give up and emit dump-failed so ASK-only resumes.
    const MAX_ATTEMPTS = 10;
    const BASE_DELAY_MS = 2_000;
    const MAX_DELAY_MS = 6_000;

    // ── Entry log ─────────────────────────────────────────────────────────────
    // Emitted before any async work so the dump intent is always visible in logs,
    // even if the subsequent book fetch or sign step fails or hangs.
    log.info(
      {
        marketId,
        dumpSide,
        size,
        fillPrice: fillPrice.toFixed(4),
        tokenId,
        maxDumpSlippage,
        minAcceptablePrice: (fillPrice * (1 - maxDumpSlippage)).toFixed(4),
      },
      "Dump: initiated — fetching live orderbook",
    );

    try {
      // Step 1: fetch the live orderbook to get the current market prices.
      const book = await clobAdapter.getOrderbook(tokenId);

      // For a SELL dump we match against bids (buyers).
      // bids are sorted highest→lowest by getOrderbook — bids[0] = best (highest) bid.
      const levels = dumpSide === "SELL" ? book.bids : book.asks;

      // ── Orderbook snapshot log ────────────────────────────────────────────
      // This is the single most useful log for post-incident diagnosis.
      // Shows exactly what the book looked like when the dump decision was made.
      const topLevels = levels.slice(0, 5).map((l) => ({
        price: l.price.toFixed(4),
        size: l.size.toFixed(2),
      }));
      const bestPrice = levels[0]?.price;
      const worstPrice = levels[levels.length - 1]?.price;
      const slippagePct =
        bestPrice !== undefined && fillPrice > 0
          ? (((fillPrice - bestPrice) / fillPrice) * 100).toFixed(1)
          : "n/a";
      log.info(
        {
          marketId,
          dumpSide,
          bookDepth: levels.length,
          bestPrice: bestPrice?.toFixed(4),
          worstPrice: worstPrice?.toFixed(4),
          fillPrice: fillPrice.toFixed(4),
          slippageFromFillPct: slippagePct,
          minAcceptablePrice: (fillPrice * (1 - maxDumpSlippage)).toFixed(4),
          top5Levels: topLevels,
        },
        "Dump: orderbook snapshot",
      );

      // ── Dump price selection (pure, testable) ─────────────────────────────
      // selectDumpPrice enforces a slippage floor so we never sign below
      // fillPrice × (1 − maxDumpSlippage), preventing catastrophic dumps into
      // deep stub bids (e.g. a lone 10¢ bid in a 52¢ market).
      const priceDecision = selectDumpPrice(levels, fillPrice, maxDumpSlippage);

      if (!priceDecision.proceed) {
        if (priceDecision.reason === "empty_book") {
          log.warn(
            { marketId, dumpSide, size },
            "Dump aborted — book is empty on the matching side; ASK-only quoting will unwind the position",
          );
        } else {
          // slippage_exceeded — this is what catches the Shymanovich scenario
          const actualSlippagePct =
            priceDecision.bestPrice !== undefined
              ? (((fillPrice - priceDecision.bestPrice) / fillPrice) * 100).toFixed(1)
              : "n/a";
          log.warn(
            {
              marketId,
              dumpSide,
              size,
              bestPrice: priceDecision.bestPrice?.toFixed(4),
              fillPrice: fillPrice.toFixed(4),
              minAcceptablePrice: (fillPrice * (1 - maxDumpSlippage)).toFixed(4),
              actualSlippagePct,
              maxSlippagePct: (maxDumpSlippage * 100).toFixed(0),
            },
            "Dump aborted — best available price exceeds slippage limit; ASK-only quoting will unwind the position gradually",
          );
        }
        const failedEvent: LpDumpFailedEvent = {
          marketId,
          dumpSide,
          size,
          attempts: 0,
          timestamp: new Date(),
        };
        bus.emit("lp:dump-failed", failedEvent);
        return;
      }

      const { dumpPrice: rawDumpPrice, bestPrice: decidedBestPrice, worstPrice: decidedWorstPrice } = priceDecision;

      // ── Amount precision guard ────────────────────────────────────────────
      // The exchange enforces: SELL maker_amount (tokens) ≤ 2 decimal places,
      //                        SELL taker_amount (USDC)   ≤ 4 decimal places.
      //
      // taker_amount = size × price.  With size ≤ 2dp and price ≤ 2dp, the
      // product is at most 4dp.  But selectDumpPrice returns prices like 0.3997
      // (floating-point artifact of fillPrice × (1 − slippage)), which gives
      // 7.68 × 0.3997 = 3.069696 — 6dp — and the exchange rejects the order.
      //
      // Fix: ceil rawDumpPrice to the nearest cent before signing.
      // Ceiling (not floor) keeps us at or above the slippage floor, so we
      // never accidentally sign at a price we rejected as too low.
      const dumpPrice = ceilToCent(rawDumpPrice);

      // ── Price decision log ────────────────────────────────────────────────
      // Shows exactly what price was selected and why — useful to distinguish
      // "swept the full book" (dumpPrice = worstBid) from "floored at slippage
      // limit" (dumpPrice = minAcceptable > worstBid).
      const isFlooredAtSlippage = dumpPrice > decidedWorstPrice;
      log.info(
        {
          marketId,
          dumpSide,
          size,
          fillPrice: fillPrice.toFixed(4),
          dumpPrice: dumpPrice.toFixed(4),
          bestPrice: decidedBestPrice.toFixed(4),
          worstPrice: decidedWorstPrice.toFixed(4),
          minAcceptablePrice: (fillPrice * (1 - maxDumpSlippage)).toFixed(4),
          isFlooredAtSlippage,
          bookDepth: levels.length,
        },
        isFlooredAtSlippage
          ? "Dump: price floored at slippage limit — deep stub bids below floor will not be swept"
          : "Dump: price set to worst available bid — sweeping full book depth",
      );

      // Step 2: sign the order once at the computed dump price.
      const signedOrder = await chainAdapter.signOrder({
        tokenId,
        side: dumpSide,
        price: dumpPrice,
        size,
        negRisk,
        feeRateBps: makerFeeRate,
      });

      log.debug(
        { marketId, dumpSide, dumpPrice: dumpPrice.toFixed(4), size, tokenId },
        "Dump: order signed — submitting FAK",
      );

      // Step 3: place the FAK, retrying only on balance-not-settled errors.
      let dumpOrderId: string | undefined;
      for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
        try {
          const responses = await clobAdapter.postOrders([
            { tokenId, side: dumpSide, price: dumpPrice, size, signedOrder, orderType: "FAK" },
          ]);
          dumpOrderId = responses[0]?.orderId;
          const responseStatus = responses[0]?.status;
          log.info(
            { marketId, attempt, dumpOrderId, responseStatus },
            "Dump: FAK placement response received",
          );
          break; // placed successfully — await WS fill/cancel confirmation
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          const isBalanceError = msg.includes("not enough balance");

          if (isBalanceError && attempt < MAX_ATTEMPTS) {
            const delayMs = Math.min(BASE_DELAY_MS * Math.pow(1.5, attempt - 1), MAX_DELAY_MS);
            log.warn(
              { marketId, attempt, maxAttempts: MAX_ATTEMPTS, delayMs, error: msg },
              "Dump rejected — YES tokens not yet settled on-chain, retrying...",
            );
            await new Promise((resolve) => setTimeout(resolve, delayMs));
            continue;
          }

          log.error(
            { marketId, attempt, maxAttempts: MAX_ATTEMPTS, isBalanceError, error: msg },
            "Dump FAK placement failed — non-retryable error",
          );
          throw err; // non-retryable or out of retries → outer catch → dump-failed
        }
      }

      if (dumpOrderId === undefined) {
        throw new Error("Dump FAK placed but no orderId returned from exchange");
      }

      // Step 4: register the pending dump, await WS confirmation.
      //
      // WS resolution paths for FAK:
      //   • Partial or full fill → "trade" event → taker_order_id matches →
      //     resolvePendingDump (dump-completed with the matched size)
      //   • Unfilled remainder cancelled → "order" CANCELLATION event →
      //     rejectPendingDump → dump-failed → ASK-only quoting continues
      //   • Zero fills (book went empty) → no trade, only CANCELLATION →
      //     same path as above
      //
      // 30-second timeout handles lost WS events (reconnect, etc.).
      const timeoutHandle = setTimeout(() => {
        const pending = pendingDumpOrders.get(dumpOrderId!);
        if (pending !== undefined) {
          rejectPendingDump(dumpOrderId!, pending, "WS confirmation timeout — assuming FAK was not filled");
        }
      }, DUMP_CONFIRM_TIMEOUT_MS);

      pendingDumpOrders.set(dumpOrderId, {
        marketId,
        dumpSide,
        size,
        fillPrice,
        dumpPrice,
        timeoutHandle,
      });

      log.info(
        {
          marketId,
          dumpOrderId,
          dumpSide,
          dumpPrice: dumpPrice.toFixed(4),
          fillPrice: fillPrice.toFixed(4),
          size,
          confirmTimeoutMs: DUMP_CONFIRM_TIMEOUT_MS,
        },
        "Dump FAK order placed — awaiting WS fill/cancel confirmation",
      );
    } catch (err: unknown) {
      log.error(
        {
          error: err,
          marketId,
          dumpSide,
          size,
          fillPrice: fillPrice.toFixed(4),
          maxAttempts: MAX_ATTEMPTS,
        },
        "Dump FAK failed with unhandled error — re-enabling ASK-only quoting to gradually offload inventory",
      );

      const failedEvent: LpDumpFailedEvent = {
        marketId,
        dumpSide,
        size,
        attempts: MAX_ATTEMPTS,
        timestamp: new Date(),
      };
      bus.emit("lp:dump-failed", failedEvent);
    }
  }

  /**
   * Handle WS order lifecycle events. We only care about CANCELLATION events
   * for pending dump orders — this is how we learn a FOK dump was not filled.
   */
  function handleOrderEvent(msg: OrderMessage): void {
    if (msg.type !== "CANCELLATION") return;
    const pending = pendingDumpOrders.get(msg.id);
    if (pending !== undefined) {
      rejectPendingDump(msg.id, pending, "FAK order cancelled — no matching liquidity (empty book)");
    }
  }

  // ─── Order Placed Listener ──────────────────────────────────────

  function onOrderPlaced(event: OrderPlacedEvent): void {
    placedOrders.set(event.orderId, {
      side: event.side,
      marketId: event.marketId,
      tokenId: event.tokenId,
    });
    log.debug(
      {
        orderId: event.orderId,
        side: event.side,
        marketId: event.marketId,
        placedOrdersTotal: placedOrders.size,
      },
      "Fill handler: order registered in placedOrders",
    );
  }

  return {
    async start(): Promise<void> {
      bus.on("order:placed", onOrderPlaced);

      await wsAdapter.connect(auth, (message) => {
        if (message.event_type === "trade") {
          handleTrade(message);
        } else if (message.event_type === "order") {
          handleOrderEvent(message);
        }
      });

      log.info({}, "LP Fill handler engine started (dump & reset mode)");
    },

    async stop(): Promise<void> {
      bus.removeListener("order:placed", onOrderPlaced);
      await wsAdapter.disconnect();
      processedTradeIds.clear();
      placedOrders.clear();
      // Cancel pending dump timeouts so they don't fire after shutdown
      for (const pending of pendingDumpOrders.values()) {
        clearTimeout(pending.timeoutHandle);
      }
      pendingDumpOrders.clear();
      log.info({}, "LP Fill handler engine stopped");
    },
  };
}
