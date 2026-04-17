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
 * Two-phase approach: parse on MATCHED, act on MINED.
 *
 * MATCHED (off-chain): Polymarket has matched the trade internally and sent
 *   it to the on-chain executor. We parse which fills are ours and stash
 *   them in `pendingFills` — but emit NO events and write NOTHING to the DB.
 *   Ghost fills (MATCHED but tx reverted or never submitted) never make it past
 *   this stage, so no stale data accumulates.
 *
 * MINED (on-chain): the transaction is confirmed in a block and `transaction_hash`
 *   is present. We look up the stashed fill, emit all domain events (order:filled,
 *   market:phase-changed, market:fill-tripped, position:opened), and hand off to
 *   the unwind engine. Every DB write is therefore tied to a real on-chain event.
 *
 * FAILED (permanent): the tx was permanently rejected. We remove the pending fill
 *   and log a warning. No events, no DB writes — as if the match never happened.
 *
 * RETRYING / CONFIRMED: ignored. RETRYING keeps the pending fill alive; the
 *   eventual MINED (or FAILED) resolves it. CONFIRMED is terminal success but
 *   we already acted on MINED.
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

  /**
   * Fills parsed from MATCHED events, waiting for on-chain confirmation.
   * Key: WS trade ID. Value: everything needed to emit domain events on MINED.
   * Entries are removed on MINED (success) or FAILED (permanent failure).
   * Cleared on stop().
   */
  type PendingFill = {
    marketId: string;
    tokenId: string;
    negRisk: boolean;
    makerFeeRate: number;
    tickSize: number;
    minOrderSize: number;
    /** Per-maker-order fills for granular order:filled events (Path B).
     *  Single-element for Path A (negRisk taker). */
    fills: Array<{ orderId: string; side: "BUY" | "SELL"; price: number; size: number }>;
    /** Weighted-average fill price across all our fills in this trade. */
    avgPrice: number;
    /** Total filled size across all our fills in this trade. */
    totalSize: number;
    /** Dominant side (BUY for LP fills, occasionally SELL). */
    side: "BUY" | "SELL";
    /** Market phase at the time of MATCHED — used to avoid double-tripping. */
    phaseAtMatch: import("../domain/state").MarketPhase;
    matchTimestamp: Date;
  };
  const pendingFills = new Map<string, PendingFill>();

  // ─── Trade message handler ───────────────────────────────────────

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

    switch (msg.status) {
      case "MATCHED": return handleMatched(msg);
      case "MINED":   return handleMined(msg);
      case "FAILED":  return handleFailed(msg);
      // RETRYING: tx failed but Polymarket will resubmit — keep pending fill alive.
      // CONFIRMED: terminal success, already handled on MINED.
      default:
        log.debug({ tradeId: msg.id, status: msg.status }, "Fill handler: status ignored");
    }
  }

  /**
   * MATCHED — parse which fills are ours and stash in pendingFills.
   * No domain events, no DB writes. Ghost fills die here silently.
   */
  function handleMatched(msg: TradeMessage): void {
    if (pendingFills.has(msg.id)) {
      log.warn({ tradeId: msg.id }, "Fill handler: duplicate MATCHED — ignoring");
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
        "Fill handler: MATCHED for unknown market — ignoring",
      );
      return;
    }

    // ── Path A: negRisk cross-side taker fill ───────────────────────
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
        "Fill handler: LP order MATCHED as TAKER (negRisk complementary) — awaiting MINED",
      );
      pendingFills.set(msg.id, {
        marketId,
        tokenId: marketConfig.yesTokenId,
        negRisk: marketConfig.negRisk,
        makerFeeRate: marketConfig.makerFeeRate,
        tickSize: market.tickSize,
        minOrderSize: marketConfig.clobMinOrderSize,
        fills: [{ orderId: msg.taker_order_id, side: takerEntry.side, price: msg.price, size: msg.size }],
        avgPrice: msg.price,
        totalSize: msg.size,
        side: takerEntry.side,
        phaseAtMatch: market.phase,
        matchTimestamp: new Date(msg.timestamp),
      });
      return;
    }

    // ── Path B: normal maker fill ────────────────────────────────────
    const makerOrders = msg.maker_orders ?? [];
    if (makerOrders.length === 0) {
      log.warn({ tradeId: msg.id, marketId }, "Fill handler: MATCHED has no maker_orders — ignoring");
      return;
    }

    const lookupMakerSide = (orderId: string): "BUY" | "SELL" | undefined => {
      const placed = placedOrders.get(orderId);
      if (placed !== undefined) return placed.side;
      const activeOrder = market.activeOrders[orderId];
      if (activeOrder !== undefined) return activeOrder.side;
      return undefined;
    };

    const ourFills: Array<{ orderId: string; side: "BUY" | "SELL"; price: number; size: number }> = [];

    for (const makerOrder of makerOrders) {
      const makerSide = lookupMakerSide(makerOrder.order_id);
      if (makerSide === undefined) {
        log.debug({ tradeId: msg.id, orderId: makerOrder.order_id }, "Fill handler: maker order not ours — skipping");
        continue;
      }
      ourFills.push({ orderId: makerOrder.order_id, side: makerSide, price: makerOrder.price, size: makerOrder.matched_amount });
    }

    if (ourFills.length === 0) return;

    const avgPrice = computeWeightedFillPrice(ourFills.map((f) => ({ price: f.price, size: f.size })));
    const totalSize = ourFills.reduce((sum, f) => sum + f.size, 0);
    const side = ourFills[ourFills.length - 1]!.side;
    const fillCost = computeFillCost(side, avgPrice, market.midpoint);

    log.info(
      { marketId, tradeId: msg.id, fillCost: fillCost.toFixed(4), avgPrice: avgPrice.toFixed(4), totalSize },
      fillCost > 0
        ? "LP maker order MATCHED (adverse) — awaiting MINED before acting"
        : "LP maker order MATCHED (favorable) — awaiting MINED before acting",
    );

    pendingFills.set(msg.id, {
      marketId,
      tokenId: marketConfig.yesTokenId,
      negRisk: marketConfig.negRisk,
      makerFeeRate: marketConfig.makerFeeRate,
      tickSize: market.tickSize,
      minOrderSize: marketConfig.clobMinOrderSize,
      fills: ourFills,
      avgPrice,
      totalSize,
      side,
      phaseAtMatch: market.phase,
      matchTimestamp: new Date(msg.timestamp),
    });
  }

  /**
   * MINED — the transaction landed on-chain. Act on the pending fill:
   * emit order:filled (with tx hash), trip the market, record the position.
   */
  function handleMined(msg: TradeMessage): void {
    const pending = pendingFills.get(msg.id);
    if (pending === undefined) {
      log.debug({ tradeId: msg.id }, "Fill handler: MINED for untracked trade — ignoring");
      return;
    }
    pendingFills.delete(msg.id);

    const txHash = msg.transaction_hash ?? "";
    if (!txHash) {
      log.warn({ tradeId: msg.id }, "Fill handler: MINED has no transaction_hash — acting anyway");
    }

    log.info(
      { tradeId: msg.id, txHash, marketId: pending.marketId, totalSize: pending.totalSize },
      "Fill handler: fill MINED — emitting domain events",
    );

    // Emit one order:filled per individual maker order (granular event log).
    for (const fill of pending.fills) {
      bus.emit("order:filled", {
        orderId: fill.orderId,
        marketId: pending.marketId,
        tokenId: pending.tokenId,
        side: fill.side,
        price: fill.price,
        filledSize: fill.size,
        transactionHash: txHash,
        timestamp: new Date(msg.timestamp),
      });
    }

    // Read current phase — could differ from phaseAtMatch if another fill landed first.
    const currentPhase = store.getState().markets[pending.marketId]?.phase ?? pending.phaseAtMatch;
    tripAndRecord({
      marketId: pending.marketId,
      tokenId: pending.tokenId,
      negRisk: pending.negRisk,
      makerFeeRate: pending.makerFeeRate,
      tickSize: pending.tickSize,
      minOrderSize: pending.minOrderSize,
      side: pending.side,
      price: pending.avgPrice,
      size: pending.totalSize,
      currentPhase,
    });
  }

  /**
   * FAILED — the tx was permanently rejected by the chain. The fill never
   * actually happened; drop the pending entry and move on. No events, no DB writes.
   */
  function handleFailed(msg: TradeMessage): void {
    const pending = pendingFills.get(msg.id);
    if (pending === undefined) {
      log.debug({ tradeId: msg.id }, "Fill handler: FAILED for untracked trade — ignoring");
      return;
    }
    pendingFills.delete(msg.id);
    log.warn(
      { tradeId: msg.id, marketId: pending.marketId, totalSize: pending.totalSize },
      "Fill handler: fill FAILED on-chain — discarding pending fill (no position recorded)",
    );
  }

  // ─── Helpers ─────────────────────────────────────────────────────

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

      log.info({}, "LP Fill handler engine started (MINED-only mode)");
    },

    async stop(): Promise<void> {
      bus.removeListener("order:placed", onOrderPlaced);
      await wsAdapter.disconnect();
      pendingFills.clear();
      placedOrders.clear();
      log.info({}, "LP Fill handler engine stopped");
    },
  };
}
