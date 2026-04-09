import type EventEmitter from "eventemitter3";
import type { BotEvents, LpDumpRequestedEvent, LpDumpFailedEvent, MarketsRefreshedEvent, OrderPlacedEvent } from "../domain/events";
import type { MarketId } from "../domain/market";
import type { StateStore } from "../core/state";
import type { WsClobUserAdapter, WsClobUserAuth, UserMessage } from "../adapters/ws-clob";
import type { HttpClobAdapter } from "../adapters/http-clob";
import type { ChainAdapter } from "../adapters/chain";
import type { LogAdapter } from "../domain/log";
import type { Engine } from "./index";

type TradeMessage = Extract<UserMessage, { event_type: "trade" }>;
type OrderMessage = Extract<UserMessage, { event_type: "order" }>;

/**
 * Fill Handler Engine (LP version — dump & reset).
 *
 * When an unwanted fill is detected:
 *  1. Emit order:filled so the state store updates balances
 *  2. Emit lp:dump-requested to signal an immediate market sell
 *  3. Execute the dump: cancel same-side orders, place aggressive market sell
 *  4. Emit lp:dump-completed so the spread engine re-posts symmetric orders
 *
 * This replaces the previous inventory-skew approach. The rationale:
 * fills are rare by design, and the small spread cost of dumping is cheaper
 * than the compounding loss of suboptimal reward-minutes from skewed quotes.
 */

export type FillHandlerEngineDeps = {
  bus: EventEmitter<BotEvents>;
  store: StateStore;
  wsAdapter: WsClobUserAdapter;
  clobAdapter: HttpClobAdapter;
  chainAdapter: ChainAdapter;
  auth: WsClobUserAuth;
  log: LogAdapter;
};

export function createFillHandlerEngine({
  bus,
  store,
  wsAdapter,
  clobAdapter,
  chainAdapter,
  auth,
  log,
}: FillHandlerEngineDeps): Engine {
  /**
   * Deduplication set: Polymarket sends one WS message per status transition
   * (MATCHED → MINED → CONFIRMED). We only act on MATCHED — track processed
   * trade IDs to guard against any duplicate deliveries of that status too.
   */
  const processedTradeIds = new Set<string>();

  /**
   * Order-level deduplication: once an orderId triggers a dump cycle we
   * cancel all open orders for that market (including the filled one). Any
   * subsequent fill event for the same orderId is a WS replay or a race
   * between partial fills and the cancel. Either way, the position has been
   * handled — ignore it to prevent cascade dump loops.
   *
   * The set is bounded: orders older than DUMP_DEDUP_TTL_MS are evicted so
   * the set doesn't grow unboundedly across long-running sessions.
   */
  const dumpedOrderIds = new Map<string, number>(); // orderId → timestamp
  const DUMP_DEDUP_TTL_MS = 10 * 60 * 1_000; // 10 min

  /**
   * Independent record of every LP order we placed, keyed by orderId.
   * Survives the cancel race: reconcileOrders may cancel an already-filled
   * order (exchange returns it as "not in not_canceled" because it's gone),
   * which removes it from the state store's activeOrders BEFORE the WS fill
   * event arrives. This map lets the fill handler still recognize the order
   * as ours and trigger the dump.
   *
   * TTL-evicted alongside dumpedOrderIds so it doesn't grow unboundedly.
   */
  type PlacedOrder = { side: "BUY" | "SELL"; marketId: string; tokenId: string; ts: number };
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
    const spreadCost = Math.abs(pending.fillPrice - actualDumpPrice);
    log.info(
      {
        marketId: pending.marketId,
        dumpOrderId: orderId,
        dumpSide: pending.dumpSide,
        dumpPrice: actualDumpPrice.toFixed(4),
        fillPrice: pending.fillPrice.toFixed(4),
        spreadCost: spreadCost.toFixed(4),
        size: pending.size,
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

  function evictExpiredEntries(): void {
    const cutoff = Date.now() - DUMP_DEDUP_TTL_MS;
    for (const [orderId, ts] of dumpedOrderIds) {
      if (ts < cutoff) dumpedOrderIds.delete(orderId);
    }
    for (const [orderId, entry] of placedOrders) {
      if (entry.ts < cutoff) placedOrders.delete(orderId);
    }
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

    // Evict old entries periodically (cheap — runs per-fill, set is tiny).
    evictExpiredEntries();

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
    const activeOrderIds = Object.keys(market.activeOrders);
    const placedOrderIds = [...placedOrders.keys()];
    log.info(
      {
        tradeId: msg.id,
        marketId,
        makerOrderIds: makerOrders.map((m) => m.order_id),
        activeOrdersInState: activeOrderIds,
        placedOrdersTracked: placedOrderIds,
        dumpedOrderIds: [...dumpedOrderIds.keys()],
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
          inDumped: dumpedOrderIds.has(orderId),
        },
        "Fill handler: evaluating maker order",
      );

      if (makerSide === undefined && !dumpedOrderIds.has(orderId)) {
        // Not in placedOrders, not in activeOrders, not a dumped replay → counterparty
        log.debug({ tradeId: msg.id, orderId }, "Fill handler: maker order not recognized — treating as counterparty");
        continue;
      }

      // Guard: once an orderId has triggered a dump, any subsequent fill event
      // for it is either a WS replay or a race with the cancel-all that ran
      // after the first dump. The position has already been handled — skip.
      if (dumpedOrderIds.has(orderId)) {
        log.warn(
          { tradeId: msg.id, orderId, filledSize, price },
          "Fill received for already-dumped order — WS replay or race, ignoring",
        );
        continue;
      }

      // After the two guards above, makerSide is guaranteed to be defined:
      // guard 1 skips if (undefined && !dumped), guard 2 skips if dumped.
      const side = makerSide!; // eslint-disable-line @typescript-eslint/no-non-null-assertion

      totalFilledSize += filledSize;

      log.info(
        {
          marketId,
          tradeId: msg.id,
          orderId,
          makerSide: side,
          takerSide: msg.side,
          price,
          filledSize,
        },
        "LP maker order filled — initiating dump & reset",
      );

      // Mark this order as handled so replays are ignored.
      dumpedOrderIds.set(orderId, Date.now());

      // 1. Emit order:filled so the state store updates balances and P&L.
      //    Use the maker's side (our side) so inventory tracking is correct.
      bus.emit("order:filled", {
        orderId,
        marketId,
        tokenId: marketConfig.yesTokenId,
        side,
        price,
        filledSize,
        timestamp: new Date(msg.timestamp),
      });

      ourFillSide = side;
    }

    // If all fills in this trade were replays, nothing left to do.
    if (totalFilledSize === 0) return;

    // 2. Dump direction: reverse of our fill side to go flat.
    //    If we bought YES → dump by selling. If we sold YES → dump by buying back.
    const dumpSide: "BUY" | "SELL" = ourFillSide === "BUY" ? "SELL" : "BUY";
    const avgFillPrice = msg.price; // top-level price is the execution price
    const midpoint = market.midpoint;
    const fillCost = ourFillSide === "BUY"
      ? avgFillPrice - midpoint
      : midpoint - avgFillPrice;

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

    // 3. Emit dump-requested (order manager cancels all resting LP orders)
    const dumpEvent: LpDumpRequestedEvent = {
      marketId,
      dumpSide,
      tokenId: marketConfig.yesTokenId,
      size: totalFilledSize,
      fillPrice: avgFillPrice,
      timestamp: new Date(),
    };
    bus.emit("lp:dump-requested", dumpEvent);

    // 4. Execute the dump as an aggressive limit order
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
    // Retry budget:
    //   - "not enough balance": fill arrives via WS before YES tokens are
    //     credited on-chain. Give Polygon a few blocks to settle.
    //     Settlement takes ~4s (MINED) to ~12s (CONFIRMED) on Polygon.
    //   - any other transient error (network timeout, 5xx): same retry helps.
    // After MAX_ATTEMPTS we give up and emit lp:dump-failed so the order
    // manager can re-enable quoting. The open inventory will be covered by
    // the fresh SELL order the order manager posts when quoting resumes.
    //
    // Backoff schedule: 2s, 3s, 4.5s, 6s, 6s, 6s, 6s, 6s = ~39.5s total window.
    // This comfortably covers the worst-case ~12s settlement + network jitter.
    const MAX_ATTEMPTS = 8;
    const BASE_DELAY_MS = 2_000;
    const MAX_DELAY_MS = 6_000;

    try {
      const state = store.getState();
      const market = state.markets[marketId];
      if (market === undefined) return;

      // Price aggressively to cross the spread and fill immediately.
      // For a SELL dump: place below midpoint to hit the best bid.
      // For a BUY dump: place above midpoint to hit the best ask.
      // Round to the market's tick size to avoid CLOB rejection.
      const tick = market.tickSize;
      const tickDecimals = Math.round(-Math.log10(tick));
      const tickMult = Math.pow(10, tickDecimals);
      const dumpPrice = dumpSide === "SELL"
        ? Math.max(tick, Math.round((market.midpoint - tick) * tickMult) / tickMult)
        : Math.min(1 - tick, Math.round((market.midpoint + tick) * tickMult) / tickMult);

      // Dump orders use FOK (Fill-or-Kill) — the exchange fills immediately or
      // cancels atomically. No lingering GTC order if the book moves away.
      const signedOrder = await chainAdapter.signOrder({
        tokenId,
        side: dumpSide,
        price: dumpPrice,
        size,
        negRisk,
        feeRateBps: makerFeeRate,
      });

      let dumpOrderId: string | undefined;
      for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
        try {
          const responses = await clobAdapter.postOrders([
            { tokenId, side: dumpSide, price: dumpPrice, size, signedOrder, orderType: "FOK" },
          ]);
          dumpOrderId = responses[0]?.orderId;
          break; // success
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          const isBalanceError = msg.includes("not enough balance");
          const isFokKill = msg.includes("fully filled");

          if ((isBalanceError || isFokKill) && attempt < MAX_ATTEMPTS) {
            const delayMs = Math.min(BASE_DELAY_MS * Math.pow(1.5, attempt - 1), MAX_DELAY_MS);
            log.warn(
              { marketId, attempt, maxAttempts: MAX_ATTEMPTS, delayMs, isBalanceError, isFokKill },
              isBalanceError
                ? "Dump rejected — tokens not yet settled on-chain, retrying..."
                : "Dump FOK killed — no matching liquidity at dump price, retrying...",
            );
            await new Promise((resolve) => setTimeout(resolve, delayMs));
            continue;
          }

          throw err; // non-retryable error or out of retries — escalate to outer catch
        }
      }

      if (dumpOrderId === undefined) {
        throw new Error("Dump order placed but no orderId returned from exchange");
      }

      // Register the pending dump — dump-completed/failed will be emitted when the
      // WS confirms the FOK filled (taker_order_id in "trade" event) or was
      // cancelled (CANCELLATION in "order" event). A 30-second timeout covers the
      // case where the WS event is lost (connection drop, etc.).
      const timeoutHandle = setTimeout(() => {
        const pending = pendingDumpOrders.get(dumpOrderId!);
        if (pending !== undefined) {
          rejectPendingDump(dumpOrderId!, pending, "WS confirmation timeout — assuming FOK was not filled");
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
        { marketId, dumpOrderId, dumpSide, dumpPrice: dumpPrice.toFixed(4), size },
        "Dump FOK order placed — awaiting WS fill confirmation",
      );
    } catch (err: unknown) {
      log.error(
        { error: err, marketId, dumpSide, size, attempts: MAX_ATTEMPTS },
        "Dump order failed after all retries — re-enabling quoting so inventory can be covered by LP orders",
      );

      // Emit lp:dump-failed so the order manager removes this market from
      // dumpingMarkets and re-enables quoting. The open inventory (YES tokens
      // from the fill) will be covered naturally by the fresh SELL order the
      // order manager places when quoting resumes — no manual intervention
      // required in most cases.
      //
      // This is preferable to leaving the market dark indefinitely: a dark
      // market earns zero rewards AND leaves the position unhedged with no
      // self-correcting mechanism. Re-enabling quoting at least gives the
      // bot a chance to offload the inventory through its normal LP orders.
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
      rejectPendingDump(msg.id, pending, "FOK order cancelled — no matching liquidity");
    }
  }

  /**
   * When the reward scanner activates new markets, subscribe to them on the
   * user WS so we receive fill events for orders placed there.
   *
   * This handles the case where the bot starts with no markets (common on
   * first run) and the reward scanner discovers them dynamically after startup.
   * Without this, fills go undetected because the initial WS subscription
   * was sent with an empty market list.
   */
  function onMarketsRefreshed(event: MarketsRefreshedEvent): void {
    const newMarketIds = Object.keys(event.markets) as MarketId[];
    log.info(
      { marketIds: newMarketIds, count: newMarketIds.length },
      "Fill handler: markets:refreshed — updating user WS subscriptions",
    );
    if (newMarketIds.length > 0) {
      wsAdapter.addMarkets(newMarketIds).catch((err: unknown) => {
        log.error({ err }, "Fill handler: failed to reconnect user WS for new markets");
      });
    }
  }

  // ─── Order Placed Listener ──────────────────────────────────────

  function onOrderPlaced(event: OrderPlacedEvent): void {
    placedOrders.set(event.orderId, {
      side: event.side,
      marketId: event.marketId,
      tokenId: event.tokenId,
      ts: event.timestamp.getTime(),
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
      bus.on("markets:refreshed", onMarketsRefreshed);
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
      bus.removeListener("markets:refreshed", onMarketsRefreshed);
      bus.removeListener("order:placed", onOrderPlaced);
      await wsAdapter.disconnect();
      processedTradeIds.clear();
      dumpedOrderIds.clear();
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
