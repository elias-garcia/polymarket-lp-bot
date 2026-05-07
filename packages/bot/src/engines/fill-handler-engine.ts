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
import { vwAvgInTakerSpace, type TakerOutcome } from "../pure/fill-attribution";

type TradeMessage = Extract<UserMessage, { event_type: "trade" }>;

/**
 * Time after `order:cancelled` past which a placedOrders entry is safe
 * to evict. The actual race window between the matcher pairing a fill
 * and our cancel reaching the matcher is on the order of seconds — 10
 * minutes is wildly conservative but cheap, and avoids relying on
 * exchange-internal timing assumptions for a memory bound. Same TTL
 * applies to `processedTradeIds`: WS reconnect replay windows are
 * minutes, not hours.
 */
export const POST_CANCEL_TTL_MS = 10 * 60 * 1_000;
export const TTL_SWEEP_INTERVAL_MS = 60 * 1_000;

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
 * `placedOrders` here carries `{side, tokenId, marketId}` — the
 * maker_orders entries don't include a `side` field, and on a
 * complementary same-market match (BUY YES paired against BUY NO via
 * the CTF / negRisk Exchange split mechanism) `msg.asset_id` is the
 * *taker's* token, not ours. Recording our placed
 * side+tokenId+marketId at placement time is the only deterministic
 * source for those three fields when we are the maker. (`msg.market`
 * is always our conditionId on binary markets — both plain and
 * negRisk binary — since each conditionId is its own binary market.)
 *
 * Restart rehydration: `placedOrders` is in-memory and empty after a
 * bot restart. Without re-seeding it, fills on resting orders that
 * survived the restart would fall through to case 3 (external taker)
 * and record from `msg.side` — which on the two-sided LP is exactly
 * the bug this whole rewrite addresses. We pull `getOpenOrders()` once
 * at boot before the WS connects so the map is hot for any pre-restart
 * orders that fill afterwards.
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
 *      keep msg.side (the same-market complementary case where a BUY YES
 *      and BUY NO matched against each other via the split mechanism).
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
  /**
   * Used at startup to rehydrate `placedOrders` from the exchange's
   * open-order book. See module docstring for why this matters.
   */
  clobAdapter: HttpClobAdapter;
  notifier: NotifierAdapter;
  log: LogAdapter;
};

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
   * orderId → {side, tokenId, marketId, cancelledAt?} for every order
   * this bot has placed. Populated on `order:placed` and via
   * `getOpenOrders()` at boot. Used to attach our recorded
   * side+token+market to a maker fill (the WS event doesn't carry a
   * `side` on each `maker_orders[i]` entry, and on a complementary
   * same-market match `msg.asset_id` is the taker's token, not ours)
   * and to recognise our taker orders.
   *
   * Cancellation handling: on `order:cancelled` we DO NOT delete the
   * entry — fills can race in after the cancel WS event (Sandro Kopp
   * 2026-04-30 incident). Instead we stamp `cancelledAt` and let the
   * periodic sweep evict entries older than `POST_CANCEL_TTL_MS`.
   * Active (uncancelled) entries have `cancelledAt === undefined` and
   * are never swept — the only way they leave the map is `stop()` or
   * a successful re-cancel after their fill arrives.
   */
  type PlacedOrder = {
    side: Side;
    tokenId: TokenId;
    marketId: MarketId;
    cancelledAt?: number;
  };
  const placedOrders = new Map<string, PlacedOrder>();

  /**
   * tradeId → processedAt timestamp (ms). Protects against duplicate
   * WS deliveries (e.g. reconnect replay). Periodic sweep drops
   * entries older than `POST_CANCEL_TTL_MS` — WS replay windows are
   * minutes, so a 10-minute TTL is comfortably safe while still
   * bounding the map.
   */
  const processedTradeIds = new Map<string, number>();

  /** Sweep handle so `stop()` can cancel it cleanly under fake timers. */
  let sweepTimer: ReturnType<typeof setInterval> | undefined;

  /**
   * Our wallet's UUID, bootstrapped from the first event we successfully
   * identify as ours via `placedOrders`. Used for case 3/4 detection of
   * external orders from the same wallet (manual UI sells, stale rests).
   */
  let ourUuid: string | undefined;

  function onOrderPlaced(event: OrderPlacedEvent): void {
    placedOrders.set(event.orderId, {
      side: event.side,
      tokenId: event.tokenId,
      marketId: event.marketId,
    });
  }

  /**
   * Stamp the entry with `cancelledAt` so the periodic sweep can
   * evict it after `POST_CANCEL_TTL_MS`. We do NOT delete here: the
   * Sandro Kopp 2026-04-30 incident proved fills can MINE after our
   * cancel reaches the WS bus, and Case 1 attribution depends on the
   * entry surviving that race.
   *
   * Idempotent: if `order:cancelled` fires twice (e.g. reconcile +
   * shutdown), we keep the first stamp so a second cancel doesn't
   * extend the eviction window. Unknown orderIds are ignored.
   */
  function onOrderCancelled(event: OrderCancelledEvent): void {
    const placed = placedOrders.get(event.orderId);
    if (placed === undefined) return;
    if (placed.cancelledAt !== undefined) return;
    placed.cancelledAt = Date.now();
  }

  /**
   * Evict cancelled-and-aged entries from `placedOrders` and aged
   * entries from `processedTradeIds`. Bounded by TTL — active orders
   * are immune (no `cancelledAt` stamp). Runs on a timer so the cost
   * is amortised across the bot's lifetime instead of paid on every
   * cancel/trade event.
   */
  function sweepExpired(): void {
    const cutoff = Date.now() - POST_CANCEL_TTL_MS;
    let evictedOrders = 0;
    for (const [orderId, placed] of placedOrders) {
      if (placed.cancelledAt !== undefined && placed.cancelledAt <= cutoff) {
        placedOrders.delete(orderId);
        evictedOrders += 1;
      }
    }
    let evictedTrades = 0;
    for (const [tradeId, processedAt] of processedTradeIds) {
      if (processedAt <= cutoff) {
        processedTradeIds.delete(tradeId);
        evictedTrades += 1;
      }
    }
    if (evictedOrders > 0 || evictedTrades > 0) {
      log.debug(
        {
          evictedOrders,
          evictedTrades,
          placedOrdersSize: placedOrders.size,
          processedTradeIdsSize: processedTradeIds.size,
        },
        "Fill handler: TTL sweep evicted aged entries",
      );
    }
  }

  /**
   * Resolve the marketId for a tokenId by scanning loaded marketConfigs.
   * Used by case 4 (external maker), where we have a maker_orders entry
   * owned by us but no `placedOrders` record (stale order from prior
   * session), so we have to recover the marketId from the asset_id.
   * For binary markets `msg.market` IS our market (every conditionId is
   * its own binary market on Polymarket today, so no cross-market
   * resolution is needed) — this lookup is a defensive fallback.
   */
  function findMarketByTokenId(token: TokenId): MarketId | undefined {
    const configs = store.getState().marketConfigs;
    for (const [marketId, cfg] of Object.entries(configs)) {
      if (cfg.yesTokenId === token || cfg.noTokenId === token) {
        return marketId as MarketId;
      }
    }
    return undefined;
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
      },
      "Fill handler: trade event received",
    );

    // MINED is the status we act on. Polygon's MINED is post-settlement in
    // practice, so the BUY-then-FAK race the old code worried about doesn't
    // require a cooldown. MATCHED can revert; CONFIRMED can be late or
    // missing entirely; RETRYING / FAILED are not terminal-success.
    if (msg.status !== "MINED") return;

    if (processedTradeIds.has(msg.id)) {
      log.debug({ tradeId: msg.id }, "Fill handler: duplicate MINED — skipping");
      return;
    }
    processedTradeIds.set(msg.id, Date.now());

    // Forward the raw payload AFTER MINED+dedup so the operator sees one
    // telegram per trade (not three across MATCHED → MINED → CONFIRMED,
    // and not duplicates from WS replay).
    notifyRawTradeEvent(msg);

    // ── Identification ─────────────────────────────────────────────
    // Case 1: bot's resting order was hit (we are a maker).
    const ourMakers = (msg.maker_orders ?? []).filter((m) =>
      placedOrders.has(m.order_id),
    );
    // Case 2: bot's taker order (FAK SELL, BUY taker).
    const isOurTaker = placedOrders.has(msg.taker_order_id);

    let side: Side;
    let tokenId: TokenId;
    /**
     * Resolved per-case. On binary markets every conditionId is its
     * own market, so `msg.market` is reliably ours when WE are
     * identified as the taker (Case 3) — but on Case 1/2/4 we still
     * prefer the marketId we recorded at place-time, since trusting
     * `msg.market` would leak the assumption that all binary fills
     * are same-market (true today, but the place-time record is the
     * authoritative source we control).
     */
    let marketId: MarketId;
    let size: number;
    let price: number;
    let orderId: string;
    let role: "maker" | "taker" | "external_taker" | "external_maker";

    if (ourMakers.length > 0) {
      const placed = placedOrders.get(ourMakers[0]!.order_id)!;
      side = placed.side;
      tokenId = placed.tokenId;
      marketId = placed.marketId;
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
      marketId = placed.marketId;
      // For takers, sum across ALL maker_orders — those are the levels
      // we hit. The vw-avg gives the true clearing price.
      //
      // Each maker entry is from THAT maker's perspective: `outcome` and
      // `price` are in their token's space. On a complementary fill via
      // the CTF / negRiskCtf split mechanism (e.g. our SELL NO matched
      // against a YES SELLer), the maker's `price` is in YES-space and
      // has to be flipped to NO-space (`1 − price`) before averaging.
      // Without that flip, every dump price persisted to DB is the
      // INVERSE of the real fill price for complementary matches —
      // which silently destroyed the cockpit / telegram numbers for
      // negRisk binary unwinds. `vwAvgInTakerSpace` does the flip.
      const allMakers = msg.maker_orders ?? [];
      const agg = vwAvgInTakerSpace(msg.outcome as TakerOutcome, allMakers);
      size = agg.size > 0 ? agg.size : msg.size;
      price = agg.size > 0 ? agg.price : msg.price;
      orderId = msg.taker_order_id;
      role = "taker";
      // Bootstrap ourUuid: prod payloads carry the taker UUID in either
      // `owner` or `trade_owner`. Per the WS docs both name the taker; we
      // accept whichever is populated so the lazy cache works on real
      // payloads.
      ourUuid = ourUuid ?? msg.owner ?? msg.trade_owner;
    } else if (ourUuid !== undefined && (msg.owner === ourUuid || msg.trade_owner === ourUuid)) {
      // Case 3 — we are the taker on an order we didn't place ourselves.
      // The Polymarket UI uses the same wallet/api-key, so a manual sell
      // there shows up here. Trust msg.market because we ARE the taker;
      // its perspective IS ours. Same complementary-fill conversion as
      // case 2 above.
      side = msg.side;
      tokenId = msg.asset_id as TokenId;
      marketId = msg.market as MarketId;
      const allMakers = msg.maker_orders ?? [];
      const agg = vwAvgInTakerSpace(msg.outcome as TakerOutcome, allMakers);
      size = agg.size > 0 ? agg.size : msg.size;
      price = agg.size > 0 ? agg.price : msg.price;
      orderId = msg.taker_order_id;
      role = "external_taker";
    } else if (
      ourUuid !== undefined &&
      (msg.maker_orders ?? []).some((m) => m.owner === ourUuid)
    ) {
      // Case 4 — external maker fill (rare; e.g. a resting order from a
      // prior bot session whose orderId we no longer track in placedOrders
      // because rehydration missed it). We recover OUR market by looking
      // up our maker entry's asset_id in the loaded marketConfigs.
      const ourEntries = (msg.maker_orders ?? []).filter((m) => m.owner === ourUuid);
      const sample = ourEntries[0]!;
      // Outcome rule for same-market complementary fills (BUY YES paired
      // against BUY NO via the split mechanism): same outcome → invert
      // msg.side; different outcome → keep msg.side. Applies to both
      // plain binary and negRisk binary markets — the complementary
      // direction works identically through the CTF and negRiskCtf
      // exchange contracts.
      side =
        sample.outcome === msg.outcome
          ? msg.side === "BUY"
            ? "SELL"
            : "BUY"
          : msg.side;
      tokenId = sample.asset_id as TokenId;
      // Best-effort marketId resolution. For binary markets `msg.market`
      // IS our market (every conditionId is its own binary market on
      // Polymarket), but the lookup is preferred for state consistency
      // with what we have loaded.
      marketId = findMarketByTokenId(tokenId) ?? (msg.market as MarketId);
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
        marketId,
        msgMarket: msg.market,
        txHash,
      },
      "Fill handler: trade attributed to bot — emitting domain events",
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

    // ── Look up market metadata for position events ─────────────────
    // Use the resolved `marketId` (from placedOrders or findMarketByTokenId),
    // not `msg.market`. They line up for binary same-market fills, but
    // place-time / token-lookup remains the authoritative source.
    const state = store.getState();
    const marketConfig = state.marketConfigs[marketId];
    if (marketConfig === undefined) {
      log.warn(
        {
          tradeId: msg.id,
          marketId,
          msgMarket: msg.market,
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
      sweepTimer = setInterval(sweepExpired, TTL_SWEEP_INTERVAL_MS);
      // Don't keep the event loop alive just for this sweep — Node
      // would refuse to exit otherwise. Tests using fake timers are
      // unaffected (vitest's fake setInterval has no .unref).
      sweepTimer.unref?.();

      // Restart rehydration: any orders the bot placed before a previous
      // shutdown that are still live on the exchange are unknown to our
      // empty in-memory `placedOrders`. A fill on one of them after we
      // come back online would route to case 3/4 (external) and either
      // record from msg.side (case 3 — wrong on a complementary
      // same-market match where msg.side is the taker's perspective)
      // or guess via outcome rule (case 4). Pull the open-order book once at boot
      // and seed the map authoritatively. Failures are logged and
      // tolerated — better to be online for newly-placed orders than
      // to refuse to start on a transient HTTP blip.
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
          "Fill handler: failed to rehydrate placedOrders from exchange — restart-window fill attribution may fall through to case 3/4 until affected orders cancel or fully fill",
        );
      }

      await wsAdapter.connect(auth, (message) => {
        if (message.event_type === "trade") {
          handleTrade(message);
        }
      });
      log.info({}, "LP Fill handler engine started (MINED-only, wallet-level)");
    },

    async stop(): Promise<void> {
      bus.removeListener("order:placed", onOrderPlaced);
      bus.removeListener("order:cancelled", onOrderCancelled);
      if (sweepTimer !== undefined) {
        clearInterval(sweepTimer);
        sweepTimer = undefined;
      }
      await wsAdapter.disconnect();
      placedOrders.clear();
      processedTradeIds.clear();
      ourUuid = undefined;
      log.info({}, "LP Fill handler engine stopped");
    },
  };
}
