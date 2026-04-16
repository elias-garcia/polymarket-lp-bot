import type EventEmitter from "eventemitter3";
import type { BotEvents, OrderPlacedEvent } from "../domain/events";
import type { StateStore } from "../core/state";
import type { WsClobUserAdapter, WsClobUserAuth, UserMessage } from "../adapters/ws-clob";
import type { LogAdapter } from "../domain/log";
import type { Engine } from "./index";
import { computeWeightedFillPrice, computeFillCost } from "../pure/fill-math";

type TradeMessage = Extract<UserMessage, { event_type: "trade" }>;

/**
 * Fill Handler Engine (LP — detect-and-flag only).
 *
 * When the WS user feed reports a trade that matched one of our LP orders:
 *   1. Emit `order:filled` so the state store updates `activeOrders` / metrics.
 *   2. Emit `market:phase-changed` (→ FILL_TRIPPED) + `market:fill-tripped`.
 *      The market is permanently hostile this session: order-manager cancels
 *      all resting LP orders, reward scanner frees the slot.
 *   3. Emit `position:opened` so the reducer grows `state.openPositions[tokenId]`
 *      with the filled size and weighted-avg price.
 *
 * Unwinding is owned by a separate engine (unwind-engine) that iterates
 * `state.openPositions` on a timer and submits FAK SELLs — no retry logic
 * lives here.
 *
 * Two fill paths are recognized:
 *   a) Normal maker fill: our orderId appears in `maker_orders[]`.
 *   b) negRisk cross-side taker fill: our BUY YES is matched as the taker
 *      against a SELL NO (Polymarket's CLOB does not enforce PostOnly for
 *      complementary negRisk matches). Our orderId is in `taker_order_id`.
 */

export type FillHandlerEngineDeps = {
  bus: EventEmitter<BotEvents>;
  store: StateStore;
  wsAdapter: WsClobUserAdapter;
  auth: WsClobUserAuth;
  log: LogAdapter;
};

export function createFillHandlerEngine({
  bus,
  store,
  wsAdapter,
  auth,
  log,
}: FillHandlerEngineDeps): Engine {
  /**
   * Dedup set for WS trade events. Polymarket delivers one message per status
   * transition (MATCHED → MINED → CONFIRMED) and may replay MATCHED on
   * reconnect. We only act on MATCHED and ignore duplicates.
   *
   * Cleared on stop(). Size is bounded by trades per session — no active eviction.
   */
  const processedTradeIds = new Set<string>();

  /**
   * Independent record of every LP order we placed, keyed by orderId.
   * Survives the cancel race: `reconcileOrders` may remove an already-filled
   * order from `state.activeOrders` BEFORE the WS fill event arrives. This
   * map is the authoritative "is this order mine?" source.
   *
   * Never pruned on cancel (fills can race in after cancel WS events).
   * Cleared on stop(). Bounded by orders placed per session.
   */
  type PlacedOrder = { side: "BUY" | "SELL"; marketId: string; tokenId: string };
  const placedOrders = new Map<string, PlacedOrder>();

  function handleTrade(msg: TradeMessage): void {
    log.info(
      {
        tradeId: msg.id,
        status: msg.status,
        marketId: msg.market,
        takerOrderId: msg.taker_order_id,
        makerOrderCount: msg.maker_orders?.length ?? 0,
        tradePrice: msg.price,
        tradeSize: msg.size,
      },
      "Fill handler: trade event received",
    );

    // Only act on the first MATCHED; MINED/CONFIRMED are informational.
    if (msg.status !== "MATCHED") {
      log.debug({ tradeId: msg.id, status: msg.status }, "Fill handler: non-MATCHED — skipping");
      return;
    }
    if (processedTradeIds.has(msg.id)) {
      log.warn({ tradeId: msg.id }, "Fill handler: duplicate MATCHED — ignoring");
      return;
    }
    processedTradeIds.add(msg.id);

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
        "Fill handler: fill received for UNKNOWN market — ignoring",
      );
      return;
    }

    // ── Path A: negRisk cross-side taker fill ───────────────────────────
    // Our BUY YES matched a SELL NO as TAKER — post_only not enforced by CLOB
    // on complementary negRisk matches. The bot's orderId is in taker_order_id
    // (not in maker_orders), so the normal loop below would miss it.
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
        "Fill handler: LP order filled as TAKER (negRisk complementary match)",
      );

      emitFill({
        orderId: msg.taker_order_id,
        marketId,
        tokenId: marketConfig.yesTokenId,
        negRisk: marketConfig.negRisk,
        makerFeeRate: marketConfig.makerFeeRate,
        tickSize: market.tickSize,
        minOrderSize: marketConfig.clobMinOrderSize,
        side: takerEntry.side,
        price: msg.price,
        filledSize: msg.size,
        tradeTimestamp: new Date(msg.timestamp),
        currentPhase: market.phase,
      });
      return;
    }

    // ── Path B: normal maker fill ───────────────────────────────────────
    // `maker_orders` includes BOTH sides of a binary match — our LP order
    // AND the counterparty's complementary order. Filter to orderIds we own.
    const makerOrders = msg.maker_orders ?? [];
    if (makerOrders.length === 0) {
      log.warn(
        { tradeId: msg.id, marketId },
        "Fill handler: trade has no maker_orders — cannot identify filled order",
      );
      return;
    }

    const lookupMakerSide = (orderId: string): "BUY" | "SELL" | undefined => {
      const placed = placedOrders.get(orderId);
      if (placed !== undefined) return placed.side;
      const activeOrder = market.activeOrders[orderId];
      if (activeOrder !== undefined) return activeOrder.side;
      return undefined;
    };

    const ourFills: Array<{ price: number; size: number }> = [];
    let totalFilledSize = 0;
    let ourFillSide: "BUY" | "SELL" = "BUY";

    for (const makerOrder of makerOrders) {
      const orderId = makerOrder.order_id;
      const filledSize = makerOrder.matched_amount;
      const price = makerOrder.price;

      const makerSide = lookupMakerSide(orderId);
      if (makerSide === undefined) {
        log.debug({ tradeId: msg.id, orderId }, "Fill handler: maker order not ours — skipping");
        continue;
      }

      log.info(
        { marketId, tradeId: msg.id, orderId, makerSide, price, filledSize },
        market.phase === "FILL_TRIPPED"
          ? "Fill handler: additional partial fill on already-tripped market"
          : "LP maker order filled — tripping market and recording position",
      );

      // Emit order:filled per maker order so state + event log stay granular.
      bus.emit("order:filled", {
        orderId,
        marketId,
        tokenId: marketConfig.yesTokenId,
        side: makerSide,
        price,
        filledSize,
        timestamp: new Date(msg.timestamp),
      });

      totalFilledSize += filledSize;
      ourFills.push({ price, size: filledSize });
      ourFillSide = makerSide;
    }

    if (totalFilledSize === 0) return;

    const avgFillPrice = computeWeightedFillPrice(ourFills);
    const midpoint = market.midpoint;
    const fillCost = computeFillCost(ourFillSide, avgFillPrice, midpoint);

    log.info(
      {
        marketId,
        tradeId: msg.id,
        fillCost: fillCost.toFixed(4),
        midpoint: midpoint.toFixed(4),
        avgFillPrice: avgFillPrice.toFixed(4),
        totalFilledSize,
      },
      fillCost > 0
        ? "Adverse fill — unwind engine will drain position"
        : "Favorable fill — unwind engine will still drain to stay flat",
    );

    // Trip + record position. order:filled events were already emitted per maker.
    tripAndRecord({
      marketId,
      tokenId: marketConfig.yesTokenId,
      negRisk: marketConfig.negRisk,
      makerFeeRate: marketConfig.makerFeeRate,
      tickSize: market.tickSize,
      minOrderSize: marketConfig.clobMinOrderSize,
      side: ourFillSide,
      price: avgFillPrice,
      size: totalFilledSize,
      currentPhase: market.phase,
    });
  }

  // ─── Helpers ─────────────────────────────────────────────────────

  /** Path A: emit order:filled AND trip+record in one shot. */
  function emitFill(p: {
    orderId: string;
    marketId: string;
    tokenId: string;
    negRisk: boolean;
    makerFeeRate: number;
    tickSize: number;
    minOrderSize: number;
    side: "BUY" | "SELL";
    price: number;
    filledSize: number;
    tradeTimestamp: Date;
    currentPhase: import("../domain/state").MarketPhase;
  }): void {
    bus.emit("order:filled", {
      orderId: p.orderId,
      marketId: p.marketId,
      tokenId: p.tokenId,
      side: p.side,
      price: p.price,
      filledSize: p.filledSize,
      timestamp: p.tradeTimestamp,
    });
    tripAndRecord({
      marketId: p.marketId,
      tokenId: p.tokenId,
      negRisk: p.negRisk,
      makerFeeRate: p.makerFeeRate,
      tickSize: p.tickSize,
      minOrderSize: p.minOrderSize,
      side: p.side,
      price: p.price,
      size: p.filledSize,
      currentPhase: p.currentPhase,
    });
  }

  /** Emit market:fill-tripped (once) + position:opened. */
  function tripAndRecord(p: {
    marketId: string;
    tokenId: string;
    negRisk: boolean;
    makerFeeRate: number;
    tickSize: number;
    minOrderSize: number;
    side: "BUY" | "SELL";
    price: number;
    size: number;
    currentPhase: import("../domain/state").MarketPhase;
  }): void {
    const now = new Date();

    if (p.currentPhase !== "FILL_TRIPPED") {
      bus.emit("market:phase-changed", {
        marketId: p.marketId,
        oldPhase: p.currentPhase,
        newPhase: "FILL_TRIPPED",
        reason: "fill_tripped",
        timestamp: now,
      });
      bus.emit("market:fill-tripped", {
        marketId: p.marketId,
        timestamp: now,
      });
    }

    // The LP bot is BUY-only, so any fill that reaches here opens (or grows)
    // a long YES position. If `side` is SELL we are flattening an existing
    // position via a resting ask — that path is handled by position:dumped
    // in the unwind engine, not here; this engine only fires for fills on
    // our resting BUYs (and negRisk taker BUYs). We still emit
    // `position:opened` for any recognised fill — the reducer only grows
    // positions for BUY-side fills and ignores SELL-side entries.
    if (p.side === "BUY") {
      bus.emit("position:opened", {
        marketId: p.marketId,
        tokenId: p.tokenId,
        negRisk: p.negRisk,
        makerFeeRate: p.makerFeeRate,
        tickSize: p.tickSize,
        minOrderSize: p.minOrderSize,
        size: p.size,
        price: p.price,
        timestamp: now,
      });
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
      { orderId: event.orderId, side: event.side, marketId: event.marketId },
      "Fill handler: placedOrders updated",
    );
  }

  return {
    async start(): Promise<void> {
      bus.on("order:placed", onOrderPlaced);

      await wsAdapter.connect(auth, (message) => {
        if (message.event_type === "trade") {
          handleTrade(message);
        }
      });

      log.info({}, "LP Fill handler engine started (detect-and-flag mode)");
    },

    async stop(): Promise<void> {
      bus.removeListener("order:placed", onOrderPlaced);
      await wsAdapter.disconnect();
      processedTradeIds.clear();
      placedOrders.clear();
      log.info({}, "LP Fill handler engine stopped");
    },
  };
}
