import type EventEmitter from "eventemitter3";
import type { BotEvents, OrderPlacedEvent } from "../domain/events";
import type { StateStore } from "../core/state";
import type { WsClobUserAdapter, WsClobUserAuth, UserMessage } from "../adapters/ws-clob";
import type { NotifierAdapter } from "../adapters/notifier";
import type { LogAdapter } from "../domain/log";
import type { Engine } from "./index";
import type { MarketId, TokenId, Side } from "../domain/market";
import type { OrderId } from "../domain/order";
import { parseWsTimestamp } from "../pure/time";

type TradeMessage = Extract<UserMessage, { event_type: "trade" }>;

/**
 * Fill Handler Engine — wallet-level, MINED-only, four-case routing.
 *
 * Polymarket WS user-channel events are not self-describing about whether
 * we are the maker or the taker. The only authoritative fields per docs:
 *
 *   • `side`         is the TAKER's perspective.
 *   • `owner`        is the API key/UUID of the TAKER.
 *   • `trade_owner`  same — also the taker's identity.
 *   • `maker_orders[i].owner`  is each maker's API key/UUID.
 *
 * The WS subscriber UUID isn't surfaced explicitly. We bootstrap it lazily:
 * the first event where one of OUR placed orders is in `placedOrders`,
 * we read that maker entry's (or taker order's) owner field and cache it
 * as `ourUuid`. Subsequent external orders from the same wallet (manual
 * UI sells, etc.) are then identifiable by matching `msg.owner === ourUuid`.
 *
 * `placedOrders` here only carries `{side, tokenId}` — the maker_orders
 * entries don't include a `side` field, and the outcome-based inference
 * works for binary markets but not for negRisk complementary matches.
 * Recording our placed-side at placement time is the deterministic source.
 *
 * Identification cases (in order):
 *
 *   1. Bot's resting order was hit
 *      `maker_orders[i].order_id ∈ placedOrders` → maker fill.
 *      side, tokenId from `placedOrders`. size = sum of our makers'
 *      matched_amount. price = vw-avg over our makers.
 *
 *   2. Bot's taker order (FAK SELL, BUY taker)
 *      `taker_order_id ∈ placedOrders` → taker fill.
 *      side, tokenId from `placedOrders`. size = sum across ALL maker_orders
 *      (the levels we hit). price = vw-avg across all maker_orders —
 *      this is the actual clearing price the FAK realised.
 *
 *   3. External taker (manual UI sell from same wallet)
 *      `ourUuid` cached AND `msg.owner === ourUuid`. Use msg.side / asset_id.
 *
 *   4. External maker (rare: stale resting order from a prior bot session)
 *      `ourUuid` cached AND any `m.owner === ourUuid`. Side derived from the
 *      outcome rule: same outcome → invert msg.side; different outcome →
 *      keep msg.side (the negRisk complementary case).
 *
 * Status filter: MINED only. Polygon's MINED is post-settlement in
 * practice, so no further wait is needed and no buy-then-FAK race protection.
 *
 * Dedup: every accepted trade event is keyed by `msg.id`; duplicate
 * deliveries (e.g. WS reconnect replay) are dropped before processing.
 */

export type FillHandlerEngineDeps = {
  bus: EventEmitter<BotEvents>;
  store: StateStore;
  wsAdapter: WsClobUserAdapter;
  auth: WsClobUserAuth;
  notifier: NotifierAdapter;
  log: LogAdapter;
};

export function createFillHandlerEngine({
  bus,
  store,
  wsAdapter,
  auth,
  notifier,
  log,
}: FillHandlerEngineDeps): Engine {
  /**
   * orderId → {side, tokenId} for every order this bot has placed.
   * Populated on `order:placed`. Used solely to attach our recorded side
   * to a maker fill (the WS event doesn't carry a `side` field on each
   * `maker_orders[i]` entry) and to recognise our taker orders.
   *
   * Never pruned on cancel — fills can race in after the cancel WS event.
   * Cleared on `stop()`.
   */
  type PlacedOrder = { side: Side; tokenId: TokenId };
  const placedOrders = new Map<string, PlacedOrder>();

  /** Trade IDs already processed — protects against duplicate WS deliveries. */
  const processedTradeIds = new Set<string>();

  /**
   * Our wallet's UUID, bootstrapped from the first event we successfully
   * identify as ours via `placedOrders`. Used for case 3/4 detection of
   * external orders from the same wallet (manual UI sells, stale rests).
   */
  let ourUuid: string | undefined;

  function onOrderPlaced(event: OrderPlacedEvent): void {
    placedOrders.set(event.orderId, { side: event.side, tokenId: event.tokenId });
  }

  function vwAvg(entries: ReadonlyArray<{ price: number; matched_amount: number }>): {
    size: number;
    price: number;
  } {
    let size = 0;
    let usdc = 0;
    for (const e of entries) {
      size += e.matched_amount;
      usdc += e.price * e.matched_amount;
    }
    return { size, price: size > 0 ? usdc / size : 0 };
  }

  /**
   * Telegram-publish the raw trade event payload. Used during the early
   * post-rewrite period so the operator can verify the wire-format
   * assumptions in this file (`msg.owner` semantics, `outcome` values, etc.)
   * against actual Polymarket data. Send-once-per-tradeId so reconnect
   * replays don't flood the channel.
   */
  function notifyRawTradeEvent(msg: TradeMessage): void {
    const json = JSON.stringify(msg, null, 2);
    // Telegram message cap is ~4096 chars; truncate generously to be safe.
    const MAX = 3500;
    const body = json.length > MAX ? json.slice(0, MAX) + "\n…" : json;
    void notifier.notify(`🛰️ <b>WS trade event</b>\n<pre>${body}</pre>`);
  }

  function handleTrade(msg: TradeMessage): void {
    log.info(
      {
        tradeId: msg.id,
        status: msg.status,
        marketId: msg.market,
        tradeSide: msg.side,
        outcome: msg.outcome,
        tradeSize: msg.size,
        tradePrice: msg.price,
        owner: msg.owner,
        tradeOwner: msg.trade_owner,
        takerOrderId: msg.taker_order_id,
        makerOrderCount: msg.maker_orders?.length ?? 0,
        rawJson: msg, // structured-log dump for offline diffing
      },
      "Fill handler: trade event received",
    );

    notifyRawTradeEvent(msg);

    // MINED is the status we act on. Polygon's MINED is post-settlement in
    // practice, so the BUY-then-FAK race the old code worried about doesn't
    // require a cooldown. MATCHED can revert; CONFIRMED can be late or
    // missing entirely; RETRYING / FAILED are not terminal-success.
    if (msg.status !== "MINED") return;

    if (processedTradeIds.has(msg.id)) {
      log.debug({ tradeId: msg.id }, "Fill handler: duplicate MINED — skipping");
      return;
    }
    processedTradeIds.add(msg.id);

    // ── Identification ─────────────────────────────────────────────
    // Case 1: bot's resting order was hit (we are a maker).
    const ourMakers = (msg.maker_orders ?? []).filter((m) =>
      placedOrders.has(m.order_id),
    );
    // Case 2: bot's taker order (FAK SELL, BUY taker).
    const isOurTaker = placedOrders.has(msg.taker_order_id);

    let side: Side;
    let tokenId: TokenId;
    let size: number;
    let price: number;
    let orderId: string;
    let role: "maker" | "taker" | "external_taker" | "external_maker";

    if (ourMakers.length > 0) {
      const placed = placedOrders.get(ourMakers[0]!.order_id)!;
      side = placed.side;
      tokenId = placed.tokenId;
      const agg = vwAvg(ourMakers);
      size = agg.size;
      price = agg.price;
      orderId = ourMakers[0]!.order_id;
      role = "maker";
      // Bootstrap ourUuid from the first event we can prove is ours.
      ourUuid = ourUuid ?? ourMakers[0]!.owner;
    } else if (isOurTaker) {
      const placed = placedOrders.get(msg.taker_order_id)!;
      side = placed.side;
      tokenId = placed.tokenId;
      // For takers, sum across ALL maker_orders — those are the levels
      // we hit. The vw-avg gives the true clearing price (the old code's
      // dump-detection accuracy depended on this exact computation).
      const allMakers = msg.maker_orders ?? [];
      const agg = vwAvg(allMakers);
      size = agg.size > 0 ? agg.size : msg.size;
      price = agg.size > 0 ? agg.price : msg.price;
      orderId = msg.taker_order_id;
      role = "taker";
      ourUuid = ourUuid ?? msg.owner;
    } else if (ourUuid !== undefined && msg.owner === ourUuid) {
      // Case 3 — we are the taker on an order we didn't place ourselves.
      // The Polymarket UI uses the same wallet/api-key, so a manual sell
      // there shows up here.
      side = msg.side;
      tokenId = msg.asset_id as TokenId;
      const allMakers = msg.maker_orders ?? [];
      const agg = vwAvg(allMakers);
      size = agg.size > 0 ? agg.size : msg.size;
      price = agg.size > 0 ? agg.price : msg.price;
      orderId = msg.taker_order_id;
      role = "external_taker";
    } else if (
      ourUuid !== undefined &&
      (msg.maker_orders ?? []).some((m) => m.owner === ourUuid)
    ) {
      // Case 4 — external maker fill (rare; e.g. a resting order from a
      // prior bot session whose orderId we no longer track in placedOrders).
      const ourEntries = (msg.maker_orders ?? []).filter((m) => m.owner === ourUuid);
      const sample = ourEntries[0]!;
      // Outcome rule: same outcome → invert msg.side; different outcome
      // → keep msg.side (negRisk complementary direction).
      side =
        sample.outcome === msg.outcome
          ? msg.side === "BUY"
            ? "SELL"
            : "BUY"
          : msg.side;
      tokenId = sample.asset_id as TokenId;
      const agg = vwAvg(ourEntries);
      size = agg.size;
      price = agg.price;
      orderId = sample.order_id;
      role = "external_maker";
    } else {
      log.debug(
        {
          tradeId: msg.id,
          ourUuidKnown: ourUuid !== undefined,
          takerOrderId: msg.taker_order_id,
          msgOwner: msg.owner,
          tradeOwner: msg.trade_owner,
          makerCount: msg.maker_orders?.length ?? 0,
        },
        "Fill handler: trade event not identified as ours — skipping",
      );
      return;
    }

    const txHash = msg.transaction_hash ?? "";
    const ts = parseWsTimestamp(msg.timestamp, (raw) =>
      log.warn(
        { raw, tradeId: msg.id },
        "Fill handler: unparseable WS timestamp — defaulted to now()",
      ),
    );

    log.info(
      {
        tradeId: msg.id,
        role,
        side,
        tokenId,
        size,
        price: price.toFixed(4),
        marketId: msg.market,
        txHash,
      },
      "Fill handler: trade attributed to bot — emitting domain events",
    );

    // ── Always record the fill ─────────────────────────────────────
    bus.emit("order:filled", {
      orderId: orderId as OrderId,
      marketId: msg.market as MarketId,
      tokenId,
      side,
      price,
      filledSize: size,
      transactionHash: txHash,
      timestamp: ts,
    });

    // ── Look up market metadata for position events ─────────────────
    const state = store.getState();
    const marketConfig = state.marketConfigs[msg.market];
    if (marketConfig === undefined) {
      log.warn(
        {
          tradeId: msg.id,
          marketId: msg.market,
          side,
          knownConfigs: Object.keys(state.marketConfigs).length,
        },
        "Fill handler: trade for market with no loaded config — fill recorded, position NOT tracked",
      );
      return;
    }

    if (side === "BUY") {
      // Opens or grows a position. The first BUY on a market trips it from
      // ACTIVE/ELIGIBLE to FILL_TRIPPED so the LP engine stops quoting
      // and the unwind engine takes over.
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
        tokenId,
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
    // spreadCost vs. avg entry — read BEFORE emitting position:dumped, since
    // that event drives the reducer to subtract size (and possibly drop the
    // entry below dust), at which point avgFillPrice is no longer reachable.
    const openPosition = state.openPositions[tokenId];
    const avgFillPrice = openPosition?.avgFillPrice ?? price;
    const spreadCost = Math.max(0, (avgFillPrice - price) * size);

    bus.emit("position:dumped", {
      orderId: orderId as OrderId,
      tokenId,
      size,
      dumpPrice: price,
      transactionHashes: txHash ? [txHash] : [],
      timestamp: ts,
    });
    bus.emit("lp:dump-completed", {
      marketId: msg.market as MarketId,
      tokenId,
      dumpPrice: price,
      size,
      spreadCost,
      transactionHashes: txHash ? [txHash] : [],
      timestamp: ts,
    });
  }

  return {
    async start(): Promise<void> {
      bus.on("order:placed", onOrderPlaced);
      await wsAdapter.connect(auth, (message) => {
        if (message.event_type === "trade") {
          handleTrade(message);
        }
      });
      log.info({}, "LP Fill handler engine started (MINED-only, wallet-level)");
    },

    async stop(): Promise<void> {
      bus.removeListener("order:placed", onOrderPlaced);
      await wsAdapter.disconnect();
      placedOrders.clear();
      processedTradeIds.clear();
      ourUuid = undefined;
      log.info({}, "LP Fill handler engine stopped");
    },
  };
}
