import type EventEmitter from "eventemitter3";
import type { BotEvents, OrderPlacedEvent, OrderCancelledEvent } from "../domain/events";
import type { StateStore } from "../core/state";
import type { WsClobUserAdapter, WsClobUserAuth, UserMessage } from "../adapters/ws-clob";
import type { HttpClobAdapter } from "../adapters/http-clob";
import type { NotifierAdapter } from "../adapters/notifier";
import type { LogAdapter } from "../domain/log";
import type { Engine } from "./index";
import type { MarketId, TokenId, Side } from "../domain/market";
import type { OrderId } from "../domain/order";
import { parseWsTimestamp } from "../pure/time";

type TradeMessage = Extract<UserMessage, { event_type: "trade" }>;

/**
 * Fill Handler Engine — wallet-level, placedOrders-routed fill processing.
 *
 * The Polymarket user-channel WebSocket is filtered server-side to our
 * authenticated user, so every trade event we receive involves us. Our job
 * is to figure out whether we ended up as the maker or the taker — and
 * therefore which `side` (BUY vs SELL) belongs to *us* — then translate
 * the event into the right state mutation.
 *
 * ── Disambiguation ──────────────────────────────────────────────────────
 *
 * Earlier versions of this file tried to disambiguate by comparing
 * `maker_orders[i].owner` against the trade event's top-level
 * `trade_owner` field on the assumption that `trade_owner` was "us". Per
 * Polymarket's docs that field is the API key of the **taker**, so when
 * we are the maker on a complementary negRisk match the comparison
 * always failed and we recorded the trade from the taker's perspective.
 * Concrete prod symptom: a fill of our resting `BUY YES @ $0.26` got
 * recorded as `BUY 5.22 NO @ $0.74` — wrong side, wrong token, wrong
 * price, identical dollar notional.
 *
 * The fix is to identify ourselves structurally by orderId, not by
 * owner UUID. Whenever the bot successfully POSTs an order to the
 * exchange the order-manager / unwind engines emit `order:placed`. We
 * subscribe to that bus event and stash `{side, tokenId}` keyed by the
 * exchange-issued `orderId` in the `placedOrders` map.
 *
 * On each trade event we then check, in order:
 *
 *   1. Any `maker_orders[i].order_id` ∈ placedOrders ⇒ we were a MAKER.
 *      Aggregate matched_amount across our makers (volume-weighted
 *      average price) and use the `side` we recorded at place-time. We
 *      do NOT trust `msg.side` here — it's the taker's perspective. We
 *      do NOT trust `msg.asset_id` — on negRisk complementary matches
 *      that's the taker's token, not ours.
 *
 *   2. `msg.taker_order_id` ∈ placedOrders ⇒ we were a TAKER (typically
 *      a Phase-2 FAK from the unwind engine). Aggregate over all maker
 *      legs to compute the volume-weighted execution price; use the
 *      side we recorded at place-time.
 *
 *   3. Neither matches ⇒ external taker. Most common cause is the user
 *      manually selling via the Polymarket web UI — same API key, but
 *      no `order:placed` event was emitted because the bot didn't post
 *      that order. The WS filter still delivered it because it's our
 *      user. Record using `msg.side` / `msg.asset_id` / `msg.price` /
 *      `msg.taker_order_id` — taker's perspective IS ours when we're
 *      the taker.
 *
 * ── Status filter ───────────────────────────────────────────────────────
 *
 * We act on MINED. The exchange progresses each trade through
 * MATCHED → MINED → CONFIRMED. MATCHED is sent on order match before
 * the on-chain transaction lands and can revert; CONFIRMED comes after
 * Polygon finality, which is multi-block. MINED (transaction observed
 * on-chain, pre-finality) is the earliest status where the tokens have
 * actually moved. Acting on MINED reduces the post-BUY → unwind-tick
 * latency by several seconds on the happy path while still gating us
 * behind the on-chain transaction landing.
 *
 * Reverts after MINED are extremely rare (would require a chain reorg
 * past the inclusion block); the structured logs carry enough context
 * to back-post a reversal manually if it ever happened.
 *
 * ── Raw WS payload telegram ─────────────────────────────────────────────
 *
 * Every trade event — regardless of status, regardless of routing —
 * is forwarded as a `<pre>`-wrapped JSON dump to the operator
 * telegram. Lets us audit fill attribution from the channel itself
 * when prod behaviour is surprising. Truncated to keep the message
 * inside Telegram's 4096-char limit.
 *
 * ── Dedup ───────────────────────────────────────────────────────────────
 *
 * Polymarket sends one message per status transition for the same
 * trade. Acting on MINED only would already filter to one message per
 * trade, but we additionally maintain a `processedTradeIds` set so
 * that any re-delivery (WS reconnect replay, etc.) is a no-op.
 */

export type FillHandlerEngineDeps = {
  bus: EventEmitter<BotEvents>;
  store: StateStore;
  wsAdapter: WsClobUserAdapter;
  auth: WsClobUserAuth;
  /**
   * Used at startup to rehydrate `placedOrders` from the exchange's
   * open-order book. Without rehydration, fills on resting orders that
   * survived a restart fall through to the "external taker" branch
   * (msg.side trusted directly) — which on negRisk is exactly the
   * pre-fix bug. We pay one extra HTTP call at boot to close that gap.
   */
  clobAdapter: HttpClobAdapter;
  notifier: NotifierAdapter;
  log: LogAdapter;
};

type PlacedOrder = Readonly<{
  side: Side;
  tokenId: TokenId;
  /**
   * The marketId we recorded at place-time. Critical on negRisk: the
   * trade event's `msg.market` is the *taker's* marketId on
   * complementary matches, so using it for marketConfig lookup or for
   * the position:opened/dumped emit would attribute our fill to the
   * wrong market (wrong negRisk flag, wrong fee rate, wrong tickSize).
   * Always prefer `placed.marketId` over `msg.market` when we can
   * identify ourselves as maker or taker via placedOrders.
   */
  marketId: MarketId;
}>;

export function createFillHandlerEngine({
  bus,
  store,
  wsAdapter,
  auth,
  clobAdapter,
  notifier,
  log,
}: FillHandlerEngineDeps): Engine {
  /**
   * orderId → {side, tokenId} for every order the bot has POSTed during
   * this run. Populated on `order:placed`, evicted on `order:cancelled`.
   * Memory growth is bounded by the placement rate; stale entries (fully
   * filled but not cancelled) leak slowly but cause no correctness issues
   * since orderIds never repeat.
   */
  const placedOrders = new Map<string, PlacedOrder>();

  /** MINED tradeIds we've already acted on. Defends against WS replay. */
  const processedTradeIds = new Set<string>();

  function onOrderPlaced(event: OrderPlacedEvent): void {
    placedOrders.set(event.orderId, {
      side: event.side,
      tokenId: event.tokenId,
      marketId: event.marketId,
    });
    log.debug(
      {
        orderId: event.orderId,
        side: event.side,
        tokenId: event.tokenId,
        marketId: event.marketId,
        placedOrdersSize: placedOrders.size,
      },
      "Fill handler: tracking placed order",
    );
  }

  function onOrderCancelled(event: OrderCancelledEvent): void {
    if (placedOrders.delete(event.orderId)) {
      log.debug(
        { orderId: event.orderId, placedOrdersSize: placedOrders.size },
        "Fill handler: untracking cancelled order",
      );
    }
  }

  /** Forward a raw WS payload to telegram for operator audit. */
  function notifyRawTradeEvent(msg: TradeMessage): void {
    try {
      const json = JSON.stringify(msg, null, 2);
      // Telegram caps messages at 4096 chars. Leave headroom for the
      // wrapping <pre>...</pre> + header so we don't truncate at a
      // weird place in escape sequences.
      const MAX = 3500;
      const body = json.length > MAX ? `${json.slice(0, MAX)}\n…` : json;
      void notifier.notify(`🛰️ <b>WS trade event</b>\n<pre>${body}</pre>`);
    } catch (err: unknown) {
      const errMsg = err instanceof Error ? err.message : String(err);
      log.warn(
        { tradeId: msg.id, err: errMsg },
        "Fill handler: failed to notify raw trade event",
      );
    }
  }

  function handleTrade(msg: TradeMessage): void {
    log.info(
      {
        tradeId: msg.id,
        status: msg.status,
        marketId: msg.market,
        tradeSide: msg.side,
        tradeSize: msg.size,
        tradePrice: msg.price,
        takerOrderId: msg.taker_order_id,
        makerOrderCount: msg.maker_orders?.length ?? 0,
      },
      "Fill handler: trade event received",
    );

    // MINED is the earliest on-chain status. MATCHED is pre-chain
    // (revertible); CONFIRMED comes after multi-block finality. RETRYING
    // and FAILED never settle.
    if (msg.status !== "MINED") return;
    if (processedTradeIds.has(msg.id)) {
      log.debug(
        { tradeId: msg.id },
        "Fill handler: skipping duplicate MINED delivery",
      );
      return;
    }
    processedTradeIds.add(msg.id);

    // Forward the raw payload AFTER the MINED + dedup checks so the
    // operator sees one telegram per trade (not three across MATCHED
    // → MINED → CONFIRMED, and not duplicates from WS replay).
    notifyRawTradeEvent(msg);

    // ── Disambiguate maker vs. taker by orderId ─────────────────────
    const ourMakers = (msg.maker_orders ?? []).filter((m) =>
      placedOrders.has(m.order_id),
    );
    const isOurTaker = placedOrders.has(msg.taker_order_id);

    let side: Side;
    let size: number;
    let price: number;
    let tokenId: TokenId;
    let orderId: string;
    /**
     * `marketId` is resolved per-case. On negRisk complementary matches,
     * `msg.market` carries the *taker's* marketId, NOT ours. When we
     * can identify ourselves through placedOrders we MUST use the
     * marketId we recorded at place-time so downstream consumers
     * (marketConfig lookup, position state, telegrams) attribute the
     * fill to the correct market. The external-taker fallback uses
     * `msg.market` because in that case we *are* the taker and the
     * msg's perspective is ours.
     */
    let marketId: MarketId;

    if (ourMakers.length > 0) {
      // Case 1: a taker hit one or more of our resting orders. Use the
      // side+tokenId+marketId we recorded at place-time (msg.side is
      // the taker's perspective; msg.asset_id and msg.market are the
      // taker's token and market on negRisk complementary matches).
      const placed = placedOrders.get(ourMakers[0]!.order_id)!;
      side = placed.side;
      tokenId = placed.tokenId;
      marketId = placed.marketId;
      let totalUsdc = 0;
      let totalSize = 0;
      for (const m of ourMakers) {
        totalUsdc += m.price * m.matched_amount;
        totalSize += m.matched_amount;
      }
      size = totalSize;
      price = totalSize > 0 ? totalUsdc / totalSize : msg.price;
      orderId = ourMakers[0]!.order_id;
    } else if (isOurTaker) {
      // Case 2: we initiated the trade as a taker (typical: Phase-2
      // FAK from unwind-engine). Walk all maker legs for the
      // volume-weighted execution price. Use the side+tokenId+marketId
      // we recorded at place-time.
      const placed = placedOrders.get(msg.taker_order_id)!;
      side = placed.side;
      tokenId = placed.tokenId;
      marketId = placed.marketId;
      const makers = msg.maker_orders ?? [];
      let totalUsdc = 0;
      let totalSize = 0;
      for (const m of makers) {
        totalUsdc += m.price * m.matched_amount;
        totalSize += m.matched_amount;
      }
      size = totalSize > 0 ? totalSize : msg.size;
      price = totalSize > 0 ? totalUsdc / totalSize : msg.price;
      orderId = msg.taker_order_id;
    } else {
      // Case 3: external taker (manual UI sell, third-party API client
      // using the same API key, etc). The WS filter delivered this
      // because it involves our user. Trust msg.side and msg.market
      // because the taker's perspective IS our perspective when we're
      // the taker.
      log.info(
        {
          tradeId: msg.id,
          marketId: msg.market,
          assetId: msg.asset_id,
          tradeSide: msg.side,
          takerOrderId: msg.taker_order_id,
          makerCount: msg.maker_orders?.length ?? 0,
        },
        "Fill handler: external taker fill (no placedOrders match) — recording from msg.side",
      );
      side = msg.side;
      size = msg.size;
      price = msg.price;
      tokenId = msg.asset_id as TokenId;
      marketId = msg.market as MarketId;
      orderId = msg.taker_order_id;
    }

    const txHash = msg.transaction_hash ?? "";
    const ts = parseWsTimestamp(msg.timestamp, (raw) =>
      log.warn(
        { raw, tradeId: msg.id },
        "Fill handler: unparseable WS timestamp — defaulted to now()",
      ),
    );

    // ── Always record the fill ─────────────────────────────────────
    bus.emit("order:filled", {
      orderId: orderId as OrderId,
      marketId,
      tokenId,
      side,
      price,
      filledSize: size,
      transactionHash: txHash,
      timestamp: ts,
    });

    // ── Derive market metadata from state.marketConfigs ─────────────
    const state = store.getState();
    const marketConfig = state.marketConfigs[marketId];
    if (marketConfig === undefined) {
      log.warn(
        {
          tradeId: msg.id,
          marketId,
          msgMarket: msg.market,
          side,
          size,
          knownMarkets: Object.keys(state.marketConfigs).length,
        },
        "Fill handler: MINED fill for market with no loaded config — fill recorded, position NOT tracked",
      );
      return;
    }

    if (side === "BUY") {
      const market = state.markets[marketId];
      const currentPhase = market?.phase ?? "ELIGIBLE";
      if (currentPhase !== "FILL_TRIPPED") {
        bus.emit("market:phase-changed", {
          marketId,
          oldPhase: currentPhase,
          newPhase: "FILL_TRIPPED",
          reason: "fill_tripped",
          timestamp: ts,
        });
        bus.emit("market:fill-tripped", {
          marketId,
          timestamp: ts,
        });
      }
      bus.emit("position:opened", {
        marketId,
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
      marketId,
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
      bus.on("order:cancelled", onOrderCancelled);

      // Restart rehydration: any orders the bot placed before a previous
      // shutdown that are still live on the exchange are unknown to our
      // empty in-memory `placedOrders`. A fill on one of them after we
      // come back online would route to the "external taker" branch and
      // attribute the fill from `msg.side` (taker's perspective) — the
      // exact bug this rewrite fixes. Pull current open orders once at
      // boot and seed the map.
      //
      // If the call fails we log and continue rather than failing the
      // boot — the bot is still useful for newly-placed orders, and
      // most operator restarts happen in low-activity windows.
      try {
        const openOrders = await clobAdapter.getOpenOrders();
        for (const o of openOrders) {
          placedOrders.set(o.id, {
            side: o.side,
            tokenId: o.tokenId,
            marketId: o.market,
          });
        }
        log.info(
          { rehydrated: openOrders.length, placedOrdersSize: placedOrders.size },
          "Fill handler: rehydrated placedOrders from exchange",
        );
      } catch (err: unknown) {
        const errMsg = err instanceof Error ? err.message : String(err);
        log.warn(
          { err: errMsg },
          "Fill handler: failed to rehydrate placedOrders from exchange — restart-window fill attribution may be wrong until the affected orders cancel or fully fill",
        );
      }

      await wsAdapter.connect(auth, (message) => {
        if (message.event_type === "trade") {
          handleTrade(message);
        }
      });
      log.info({}, "LP Fill handler engine started (MINED-only, placedOrders-routed)");
    },

    async stop(): Promise<void> {
      bus.off("order:placed", onOrderPlaced);
      bus.off("order:cancelled", onOrderCancelled);
      placedOrders.clear();
      processedTradeIds.clear();
      await wsAdapter.disconnect();
      log.info({}, "LP Fill handler engine stopped");
    },
  };
}
