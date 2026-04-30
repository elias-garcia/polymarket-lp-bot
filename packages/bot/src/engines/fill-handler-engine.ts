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

/**
 * `pendingToMine` entry — a snapshot of a `PlacedOrder` pinned at the
 * moment a trade event was first observed for that orderId (typically on
 * status=MATCHED). Survives subsequent `order:cancelled` events so we can
 * still attribute the eventual MINED settlement correctly, even if the
 * order-manager cancelled the (already-matched) order in the meantime —
 * the depth_change race that produced the prod incident.
 */
type PendingToMineEntry = Readonly<{
  placed: PlacedOrder;
  /** Wall-clock ms when this entry was first pinned, for TTL cleanup. */
  pinnedAt: number;
}>;

/**
 * Time window for `pendingToMine` cleanup. Polymarket's MATCHED→MINED
 * latency is on the order of seconds; 5 minutes is comfortably longer
 * than any observed window while bounding the leak from a missed-MINED
 * (e.g. WS disconnect mid-flight). Any entry older than this is pruned.
 */
const PENDING_TO_MINE_TTL_MS = 5 * 60 * 1_000;

/** How often to sweep `pendingToMine` for expired entries. */
const PENDING_TO_MINE_PRUNE_INTERVAL_MS = 60 * 1_000;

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
   * orderId → {side, tokenId} for every order the bot currently has
   * RESTING on the exchange. Populated on `order:placed`, evicted on
   * `order:cancelled`. An orderId leaves this map either when the bot
   * cancels it OR when the bot mistakenly cancels an already-filled
   * order — see `pendingToMine` below for the latter.
   */
  const placedOrders = new Map<string, PlacedOrder>();

  /**
   * orderId → {side, tokenId, pinnedAt} for every order whose maker
   * metadata must outlive its presence in `placedOrders`. Pinned via two
   * paths, both bridging the MATCHED ↔ cancel ↔ MINED race window:
   *
   *   • `pinOurOrderIds(msg)` — on the FIRST trade event we see for an
   *     orderId (typically status=MATCHED). Handles the canonical
   *     depth_change race: trade MATCHED → book shifts → reconcile
   *     cancels the already-matched order → MINED arrives. The pin
   *     survives the cancel-time eviction.
   *
   *   • `onOrderCancelled(event)` — when our cancel WINS the race
   *     against the matcher and `pinOurOrderIds(MATCHED)` hasn't run
   *     yet. The matcher has already paired our resting order against
   *     a taker, but the MATCHED message arrives AFTER our cancel WS
   *     event. Without a cancel-time snapshot the trade would fall
   *     through to Case 3 on MINED. See the prod incident in
   *     `onOrderCancelled` for the concrete scenario.
   *
   * Naturally bounded: entries are pruned at the end of MINED handling
   * (and on FAILED). A periodic cleanup sweeps any leak from trades
   * that never reach MINED (WS disconnect mid-flight, or cancels that
   * never see a follow-up trade) using `PENDING_TO_MINE_TTL_MS`.
   */
  const pendingToMine = new Map<string, PendingToMineEntry>();

  /** MINED tradeIds we've already acted on. Defends against WS replay. */
  const processedTradeIds = new Set<string>();

  /** Periodic prune timer — created on start(), cleared on stop(). */
  let pruneTimer: ReturnType<typeof setInterval> | null = null;

  /**
   * Look up a placed-order record for the given orderId, falling back
   * to the trade-event snapshot. Either map is sufficient evidence that
   * the orderId is ours; the dual-map design exists only to bridge the
   * MATCHED→cancel→MINED race. Lookup order is irrelevant — the data
   * is identical for any orderId present in both — but `placedOrders`
   * is checked first so the common (non-race) path stays cheap.
   */
  function lookupPlaced(orderId: string): PlacedOrder | undefined {
    const live = placedOrders.get(orderId);
    if (live !== undefined) return live;
    return pendingToMine.get(orderId)?.placed;
  }

  /**
   * Snapshot any of our orderIds that appear in this trade event into
   * `pendingToMine`. Runs on EVERY status (MATCHED, MINED, CONFIRMED,
   * RETRYING, FAILED) — but actual snapshotting only happens for
   * orderIds still present in `placedOrders` and not already pinned.
   * Idempotent on repeat WS delivery (same status, same trade).
   */
  function pinOurOrderIds(msg: TradeMessage): void {
    const now = Date.now();
    let pinned = 0;
    for (const m of msg.maker_orders ?? []) {
      const placed = placedOrders.get(m.order_id);
      if (placed !== undefined && !pendingToMine.has(m.order_id)) {
        pendingToMine.set(m.order_id, { placed, pinnedAt: now });
        pinned++;
      }
    }
    const placedTaker = placedOrders.get(msg.taker_order_id);
    if (placedTaker !== undefined && !pendingToMine.has(msg.taker_order_id)) {
      pendingToMine.set(msg.taker_order_id, { placed: placedTaker, pinnedAt: now });
      pinned++;
    }
    if (pinned > 0) {
      log.debug(
        {
          tradeId: msg.id,
          status: msg.status,
          pinned,
          pendingToMineSize: pendingToMine.size,
        },
        "Fill handler: pinned orderId(s) to pendingToMine",
      );
    }
  }

  /** Drop any pendingToMine entries belonging to this trade. */
  function unpinTradeOrderIds(msg: TradeMessage): void {
    for (const m of msg.maker_orders ?? []) pendingToMine.delete(m.order_id);
    pendingToMine.delete(msg.taker_order_id);
  }

  /**
   * Sweep expired entries from `pendingToMine`. Belt-and-suspenders for
   * the case where MINED never arrives (WS disconnect mid-flight,
   * exchange-side issue). Without this the map would leak indefinitely.
   */
  function pruneExpiredPending(): void {
    if (pendingToMine.size === 0) return;
    const cutoff = Date.now() - PENDING_TO_MINE_TTL_MS;
    let pruned = 0;
    for (const [oid, entry] of pendingToMine) {
      if (entry.pinnedAt < cutoff) {
        pendingToMine.delete(oid);
        pruned++;
      }
    }
    if (pruned > 0) {
      log.debug(
        { pruned, remaining: pendingToMine.size },
        "Fill handler: pruned expired pendingToMine entries (MATCHED without subsequent MINED)",
      );
    }
  }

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
    const placed = placedOrders.get(event.orderId);
    if (placed === undefined) return;
    // Snapshot the cancelled order into `pendingToMine` BEFORE removing
    // it from `placedOrders`. Two races converge here:
    //
    //   1. MATCHED-before-cancel: a trade was MATCHED, the resulting
    //      depth_change kicked the reconcile loop, and our cancel won
    //      the WS-emit race against the matcher's MINED event. The
    //      snapshot from pinOurOrderIds(MATCHED) already lives in
    //      pendingToMine, so this branch is just defensive idempotency.
    //
    //   2. MATCHED-AFTER-cancel: the matcher had already paired our
    //      resting order against an incoming taker BEFORE our cancel
    //      reached the matcher (the cancel was racing trade #N's
    //      MATCHED, not following it). The order is gone from our
    //      open-orders book by the time MATCHED arrives — so
    //      pinOurOrderIds(MATCHED) finds NOTHING in placedOrders and
    //      doesn't snapshot. Without this cancel-time snapshot the
    //      eventual MINED would route to Case 3 (defensive silent skip)
    //      and the fill would be lost — the exact prod incident this
    //      patch fixes (Sandro Kopp 4th partial fill, 2026-04-30).
    //
    // Idempotent: skip if already pinned (e.g. by a MATCHED that
    // arrived before this cancel).
    if (!pendingToMine.has(event.orderId)) {
      pendingToMine.set(event.orderId, { placed, pinnedAt: Date.now() });
    }
    placedOrders.delete(event.orderId);
    log.debug(
      {
        orderId: event.orderId,
        placedOrdersSize: placedOrders.size,
        pendingToMineSize: pendingToMine.size,
      },
      "Fill handler: untracking cancelled order (pinned to pendingToMine for MATCHED-after-cancel race)",
    );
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

    // ── Pin our orderIds to pendingToMine BEFORE the status filter ──
    // Polymarket emits one message per status transition (MATCHED →
    // MINED → CONFIRMED). We only ACT on MINED, but we use any
    // earlier-status delivery as the first opportunity to snapshot our
    // PlacedOrder data into `pendingToMine`. This is the depth_change
    // race fix: between MATCHED and MINED, the order-manager can
    // observe the post-fill book change, run a reconcile, cancel the
    // already-matched order, and clear it from `placedOrders`. Without
    // this snapshot, the MINED handler would see no match in
    // `placedOrders` and fall through to Case 3 — recording the trade
    // from the taker's perspective with the wrong size, token, and
    // price.
    pinOurOrderIds(msg);

    // Drop the pin only on the terminal-failure status FAILED. Per
    // Polymarket's WS spec (see ws-clob.ts), RETRYING means "the
    // operator is resubmitting the underlying transaction" — the
    // trade may STILL eventually mine. Treating RETRYING as terminal
    // would re-introduce the depth_change race for any trade whose
    // first on-chain attempt got reorged or ran out of gas: by the
    // time MINED arrives the pin would be gone, and Case 3 would
    // record a phantom from the taker's perspective. Only FAILED is
    // terminal. MATCHED itself is never unpinned here — that IS the
    // happy path that must reach MINED with its pin intact.
    if (msg.status === "FAILED") {
      unpinTradeOrderIds(msg);
      return;
    }

    // MINED is the earliest on-chain status. CONFIRMED comes after
    // multi-block finality (we already acted on MINED so it's a
    // no-op below). MATCHED is pre-chain (revertible) — we've done
    // our snapshotting, now wait.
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
    // Lookup checks both `placedOrders` (currently resting) AND
    // `pendingToMine` (snapshot pinned at first sight of this trade).
    // Either is sufficient evidence the orderId is ours.
    const ourMakers = (msg.maker_orders ?? []).filter((m) =>
      lookupPlaced(m.order_id) !== undefined,
    );
    const isOurTaker = lookupPlaced(msg.taker_order_id) !== undefined;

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
     * fill to the correct market.
     */
    let marketId: MarketId;

    if (ourMakers.length > 0) {
      // Case 1: a taker hit one or more of our resting orders. Use the
      // side+tokenId+marketId we recorded at place-time (msg.side is
      // the taker's perspective; msg.asset_id and msg.market are the
      // taker's token and market on negRisk complementary matches).
      const placed = lookupPlaced(ourMakers[0]!.order_id)!;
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
      const placed = lookupPlaced(msg.taker_order_id)!;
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
      // Case 3: no `placedOrders` and no `pendingToMine` evidence that
      // this trade involves an order the bot placed. Most plausibly:
      // the user manually placed an order via the Polymarket UI on the
      // same wallet, or another tool sharing the same API key did.
      //
      // The OLD behaviour was to trust `msg.side` / `msg.asset_id` /
      // `msg.size` / `msg.price` and record a position from the taker's
      // perspective. That's wrong on at least two counts:
      //
      //   • If we're an external MAKER (manual UI buy), the taker's
      //     fields describe a totally different position — wrong side,
      //     wrong token, often a much larger size from the opposing
      //     leg's notional. The exact prod incident this comment
      //     documents: a manually-placed BUY YES @ $0.48 of 2604 shares
      //     was recorded as BUY 9816.14 NO @ $0.52, then the unwind
      //     engine tried to SELL 9816.14 NO that didn't exist on-chain.
      //
      //   • If we're an external TAKER (manual UI market sell), msg
      //     fields are correct, but blindly opening a managed position
      //     fights the unwind engine: it'll try to drain a position
      //     the bot didn't open and isn't responsible for.
      //
      // The defensive choice: log loudly, telegram the raw payload for
      // operator audit, but DO NOT mutate position state. Any real
      // wallet state is reconcilable on next bot restart via
      // `getOpenOrders` rehydration; missing a manual-UI fill is a
      // far smaller problem than a phantom position triggering
      // failed-FAK loops.
      log.warn(
        {
          tradeId: msg.id,
          marketId: msg.market,
          assetId: msg.asset_id,
          tradeSide: msg.side,
          tradeSize: msg.size,
          tradePrice: msg.price,
          takerOrderId: msg.taker_order_id,
          makerCount: msg.maker_orders?.length ?? 0,
          placedOrdersSize: placedOrders.size,
          pendingToMineSize: pendingToMine.size,
        },
        "Fill handler: trade has no placedOrders/pendingToMine match — NOT recording position (defensive: avoids phantom from external maker fills)",
      );
      // The raw payload is already in telegram (sent above, before this
      // branch); the WARN log above carries the structured diagnostic.
      return;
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
      // Trade settled — drop our pinned snapshot(s). A subsequent
      // CONFIRMED delivery for the same trade is a no-op via
      // `processedTradeIds`.
      unpinTradeOrderIds(msg);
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
    // Trade settled — drop our pinned snapshot(s).
    unpinTradeOrderIds(msg);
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

      // Periodic sweep of `pendingToMine` so a missed-MINED (e.g. WS
      // disconnect mid-flight or exchange-side issue) doesn't leak
      // entries indefinitely. Most entries are pruned synchronously
      // inside handleTrade — this is the safety net.
      pruneTimer = setInterval(pruneExpiredPending, PENDING_TO_MINE_PRUNE_INTERVAL_MS);

      log.info({}, "LP Fill handler engine started (MINED-only, placedOrders-routed)");
    },

    async stop(): Promise<void> {
      bus.off("order:placed", onOrderPlaced);
      bus.off("order:cancelled", onOrderCancelled);
      if (pruneTimer !== null) {
        clearInterval(pruneTimer);
        pruneTimer = null;
      }
      placedOrders.clear();
      pendingToMine.clear();
      processedTradeIds.clear();
      await wsAdapter.disconnect();
      log.info({}, "LP Fill handler engine stopped");
    },
  };
}
