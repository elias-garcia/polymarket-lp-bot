import type EventEmitter from "eventemitter3";
import type { BotEvents } from "../domain/events";
import type { StateStore } from "../core/state";
import type { WsClobUserAdapter, WsClobUserAuth, UserMessage } from "../adapters/ws-clob";
import type { LogAdapter } from "../domain/log";
import type { Engine } from "./index";
import type { MarketId, TokenId, Side } from "../domain/market";
import type { OrderId } from "../domain/order";
import { parseWsTimestamp } from "../pure/time";

type TradeMessage = Extract<UserMessage, { event_type: "trade" }>;

/**
 * Fill Handler Engine — wallet-level CONFIRMED-only fill processing.
 *
 * The Polymarket user-channel WebSocket is filtered server-side to our
 * authenticated user, so every trade event we receive involves us. Our job
 * is to figure out which side (BUY vs SELL) we ended up on and translate
 * the trade into one of two state mutations:
 *
 *   1. BUY  → emit position:opened (+ market:phase-changed → FILL_TRIPPED
 *             on first fill) + order:filled.
 *   2. SELL → emit position:dumped + lp:dump-completed + order:filled.
 *
 * Side disambiguation is structural: if any `maker_orders[i].owner` equals
 * the top-level `trade_owner` (also us) then we were a maker and our side
 * is the opposite of the trade's `side` (the trade's `side` is the taker's
 * direction — the maker takes the other side). Otherwise we were the
 * taker and our side is the trade's `side` directly.
 *
 * We act only on CONFIRMED. MATCHED and MINED can revert; RETRYING and
 * FAILED never settle. Acting only on the terminal-success status means
 * we can never record a fill that didn't actually happen on-chain — and
 * removes the entire MATCHED/MINED/FAILED bookkeeping path.
 *
 * No client-side maps are needed. The WS server already filters to our
 * user; the `owner` matching above is a single inequality check. No
 * `placedOrders`, no `pendingFills`, no `pendingDumpByOrderId`.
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

  function handleTrade(msg: TradeMessage): void {
    log.info(
      {
        tradeId: msg.id,
        status: msg.status,
        marketId: msg.market,
        tradeSide: msg.side,
        tradeSize: msg.size,
        tradePrice: msg.price,
        makerOrderCount: msg.maker_orders?.length ?? 0,
      },
      "Fill handler: trade event received",
    );

    // CONFIRMED is the only terminal-success status. MATCHED and MINED can
    // revert; RETRYING and FAILED never settle. Skipping everything else
    // means a non-finalized trade never produces a fill record.
    if (msg.status !== "CONFIRMED") return;

    // ── Disambiguate maker vs. taker ────────────────────────────────
    // The user channel is server-filtered to our user. If any maker_order's
    // `owner` matches `trade_owner`, our resting order was matched (we were
    // a maker) and our side is the OPPOSITE of the trade's `side` (the
    // trade direction is the taker's; the maker takes the other side).
    // Otherwise we were the taker — our side is the trade's `side`.
    //
    // Two-sided quoting note: this routing is naturally side-correct for both
    // YES BUY fills and NO BUY fills. The trade event's `asset_id` carries
    // the actual tokenId that traded; we use it directly so a NO BUY fill
    // produces a `position:opened` for the noTokenId, not the yesTokenId.
    // Likewise for taker maker_orders[].asset_id when we're a maker.
    const ourMakers = (msg.maker_orders ?? []).filter(
      (m) => m.owner === msg.trade_owner,
    );

    let side: Side;
    let size: number;
    let price: number;
    let orderId: string;

    if (ourMakers.length > 0) {
      side = msg.side === "BUY" ? "SELL" : "BUY";
      // Aggregate across all our maker fills in this trade — a single taker
      // can sweep multiple of our resting orders at different prices.
      let totalUsdc = 0;
      let totalSize = 0;
      for (const m of ourMakers) {
        totalUsdc += m.price * m.matched_amount;
        totalSize += m.matched_amount;
      }
      size = totalSize;
      // Volume-weighted average. Falls back to top-level price if size is 0
      // (defensive — shouldn't happen since we filtered to non-empty entries).
      price = totalSize > 0 ? totalUsdc / totalSize : msg.price;
      orderId = ourMakers[0]!.order_id;
    } else {
      side = msg.side;
      size = msg.size;
      price = msg.price;
      orderId = msg.taker_order_id;
    }

    const txHash = msg.transaction_hash ?? "";
    const ts = parseWsTimestamp(msg.timestamp, (raw) =>
      log.warn({ raw, tradeId: msg.id }, "Fill handler: unparseable WS timestamp — defaulted to now()"),
    );

    // ── Always record the fill ─────────────────────────────────────
    // order:filled feeds the event-notifier (🔔 Fill telegram for BUYs)
    // and the event-logger (fill_events DB row for the audit trail).
    bus.emit("order:filled", {
      orderId: orderId as OrderId,
      marketId: msg.market as MarketId,
      tokenId: msg.asset_id as TokenId,
      side,
      price,
      filledSize: size,
      transactionHash: txHash,
      timestamp: ts,
    });

    // ── Derive market metadata from state.marketConfigs ─────────────
    // For an LP market with a known config, we can populate the full
    // position record. Without a config (e.g., a fill on a market that
    // was already removed and not yet refreshed), we still recorded the
    // fill above — we just can't track per-position state for it. That
    // case is alerted, not silently dropped.
    const state = store.getState();
    const marketConfig = state.marketConfigs[msg.market];
    if (marketConfig === undefined) {
      log.warn(
        {
          tradeId: msg.id,
          marketId: msg.market,
          side,
          size,
          knownMarkets: Object.keys(state.marketConfigs).length,
        },
        "Fill handler: CONFIRMED fill for market with no loaded config — fill recorded, position NOT tracked",
      );
      return;
    }

    if (side === "BUY") {
      // Opens or grows a position. The first BUY on a market trips it from
      // ACTIVE/ELIGIBLE to FILL_TRIPPED so the LP engine stops quoting and
      // the unwind engine takes over.
      const market = state.markets[msg.market];
      const currentPhase = market?.phase ?? "ELIGIBLE";
      if (currentPhase !== "FILL_TRIPPED") {
        bus.emit("market:phase-changed", {
          marketId: msg.market as MarketId,
          oldPhase: currentPhase,
          newPhase: "FILL_TRIPPED",
          reason: "fill_tripped",
          timestamp: ts,
        });
        bus.emit("market:fill-tripped", {
          marketId: msg.market as MarketId,
          timestamp: ts,
        });
      }
      bus.emit("position:opened", {
        marketId: msg.market as MarketId,
        tokenId: msg.asset_id as TokenId,
        negRisk: marketConfig.negRisk,
        makerFeeRate: marketConfig.makerFeeRate,
        tickSize: marketConfig.tickSize,
        minOrderSize: marketConfig.clobMinOrderSize,
        size,
        price,
        timestamp: ts,
      });
      return;
    }

    // ── SELL: shrink the position and complete the dump ────────────
    // Compute spread-cost vs. avg entry BEFORE emitting position:dumped —
    // the reducer subtracts size on that event and reading after would
    // either miss the size or return undefined for a fully-drained token.
    const openPosition = state.openPositions[msg.asset_id as TokenId];
    const avgFillPrice = openPosition?.avgFillPrice ?? price;
    const spreadCost = Math.max(0, (avgFillPrice - price) * size);

    bus.emit("position:dumped", {
      orderId: orderId as OrderId,
      tokenId: msg.asset_id as TokenId,
      size,
      dumpPrice: price,
      transactionHashes: txHash ? [txHash] : [],
      timestamp: ts,
    });
    bus.emit("lp:dump-completed", {
      marketId: msg.market as MarketId,
      tokenId: msg.asset_id as TokenId,
      dumpPrice: price,
      size,
      spreadCost,
      transactionHashes: txHash ? [txHash] : [],
      timestamp: ts,
    });
  }

  return {
    async start(): Promise<void> {
      await wsAdapter.connect(auth, (message) => {
        if (message.event_type === "trade") {
          handleTrade(message);
        }
      });
      log.info({}, "LP Fill handler engine started (CONFIRMED-only, wallet-level)");
    },

    async stop(): Promise<void> {
      await wsAdapter.disconnect();
      log.info({}, "LP Fill handler engine stopped");
    },
  };
}
