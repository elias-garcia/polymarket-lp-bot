import type EventEmitter from "eventemitter3";
import type { BotEvents, OrderPlacedEvent, DumpSubmittedEvent } from "../domain/events";
import type { StateStore } from "../core/state";
import type { WsClobUserAdapter, WsClobUserAuth, UserMessage } from "../adapters/ws-clob";
import type { NotifierAdapter } from "../adapters/notifier";
import type { LogAdapter } from "../domain/log";
import type { Engine } from "./index";
import { computeWeightedFillPrice, computeFillCost } from "../pure/fill-math";
import { parseWsTimestamp } from "../pure/time";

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

  /**
   * Dump orders awaiting on-chain confirmation, keyed by the FAK SELL orderId.
   *
   * Populated by the `dump:submitted` event (emitted by the unwind engine after
   * a successful HTTP POST). Entries are removed on WS MINED (success) or FAILED.
   *
   * Note: `position:dumped` was already emitted by the unwind engine when this
   * entry was created, so the position is already cleared from state. On FAILED
   * we re-emit `position:opened` to restore it for the next unwind retry.
   */
  const pendingDumpByOrderId = new Map<string, DumpSubmittedEvent>();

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
      case "MATCHED":   return handleMatched(msg);
      case "MINED":     return handleMined(msg);
      case "CONFIRMED": return handleConfirmed(msg);
      case "FAILED":    return handleFailed(msg);
      // RETRYING: tx failed but Polymarket will resubmit — keep pending fill alive.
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

    // Dump FAK MATCHED: our dump orderId is the taker, not in placedOrders.
    // We don't need to stash anything — pendingDumpByOrderId already has the
    // details from dump:submitted. Just log so there's an observable trace.
    if (pendingDumpByOrderId.has(msg.taker_order_id)) {
      log.debug(
        { tradeId: msg.id, orderId: msg.taker_order_id },
        "Fill handler: dump FAK MATCHED — awaiting MINED confirmation",
      );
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
      // Route by the order's own tokenId — under two-sided quoting this
      // market can have BUYs on both yesTokenId and noTokenId, and routing
      // the fill to the wrong token would send dump/unwind into a position
      // we don't hold. `placedOrders.tokenId` is the authoritative source
      // set at placement time.
      pendingFills.set(msg.id, {
        marketId,
        tokenId: takerEntry.tokenId,
        negRisk: marketConfig.negRisk,
        makerFeeRate: marketConfig.makerFeeRate,
        tickSize: market.tickSize,
        minOrderSize: marketConfig.clobMinOrderSize,
        fills: [{ orderId: msg.taker_order_id, side: takerEntry.side, price: msg.price, size: msg.size }],
        avgPrice: msg.price,
        totalSize: msg.size,
        side: takerEntry.side,
        phaseAtMatch: market.phase,
        matchTimestamp: parseWsTimestamp(msg.timestamp, (raw) =>
          log.warn({ raw, tradeId: msg.id, path: "A.matchTimestamp" }, "Fill handler: unparseable WS timestamp — defaulted to now()"),
        ),
      });
      return;
    }

    // ── Path B: normal maker fill ────────────────────────────────────
    const makerOrders = msg.maker_orders ?? [];
    if (makerOrders.length === 0) {
      log.warn({ tradeId: msg.id, marketId }, "Fill handler: MATCHED has no maker_orders — ignoring");
      return;
    }

    const lookupMakerMeta = (
      orderId: string,
    ): { side: "BUY" | "SELL"; tokenId: string } | undefined => {
      const placed = placedOrders.get(orderId);
      if (placed !== undefined) return { side: placed.side, tokenId: placed.tokenId };
      const activeOrder = market.activeOrders[orderId];
      if (activeOrder !== undefined) return { side: activeOrder.side, tokenId: activeOrder.tokenId };
      return undefined;
    };

    const ourFills: Array<{ orderId: string; side: "BUY" | "SELL"; tokenId: string; price: number; size: number }> = [];

    for (const makerOrder of makerOrders) {
      const meta = lookupMakerMeta(makerOrder.order_id);
      if (meta === undefined) {
        log.debug({ tradeId: msg.id, orderId: makerOrder.order_id }, "Fill handler: maker order not ours — skipping");
        continue;
      }
      ourFills.push({
        orderId: makerOrder.order_id,
        side: meta.side,
        tokenId: meta.tokenId,
        price: makerOrder.price,
        size: makerOrder.matched_amount,
      });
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

    // Route by the tokenId of the order that actually filled — not the
    // hard-coded yesTokenId. Under two-sided quoting our maker orders can
    // sit on either YES or NO; routing to the wrong tokenId would hand
    // the wrong inventory to the unwind/dump path.
    //
    // Invariant: all ourFills for a single trade message share the same
    // tokenId (the match engine pairs orders of the same token side of
    // the merged book). We assert this defensively below.
    const fillTokenId = ourFills[0]!.tokenId;
    for (const f of ourFills) {
      if (f.tokenId !== fillTokenId) {
        log.warn(
          { tradeId: msg.id, expected: fillTokenId, got: f.tokenId, orderId: f.orderId },
          "Fill handler: mixed tokenIds in a single trade message — unexpected, using first",
        );
      }
    }
    pendingFills.set(msg.id, {
      marketId,
      tokenId: fillTokenId,
      negRisk: marketConfig.negRisk,
      makerFeeRate: marketConfig.makerFeeRate,
      tickSize: market.tickSize,
      minOrderSize: marketConfig.clobMinOrderSize,
      fills: ourFills,
      avgPrice,
      totalSize,
      side,
      phaseAtMatch: market.phase,
      matchTimestamp: parseWsTimestamp(msg.timestamp, (raw) =>
        log.warn({ raw, tradeId: msg.id, path: "B.matchTimestamp" }, "Fill handler: unparseable WS timestamp — defaulted to now()"),
      ),
    });
  }

  /**
   * MINED — transaction landed in a block.
   *
   * For dump FAK SELL orders: on-chain settlement is confirmed — emit
   * lp:dump-completed (Telegram "Dump done" + DB write). Dump MINED is
   * sufficient here because we are not immediately spending the received
   * USDC; there is no downstream race condition.
   *
   * For BUY fills: do NOT act yet. The tokens are in a block but may not
   * be fully propagated across Polymarket's RPC infrastructure. Acting on
   * MINED was the root cause of TRANSFER_FROM_FAILED on the subsequent dump
   * FAK: the SELL tx was submitted while the BUY settlement was still racing
   * on-chain. We keep the pending fill entry alive and wait for CONFIRMED.
   */
  function handleMined(msg: TradeMessage): void {
    // ── Dump FAK SELL: confirm on-chain ───────────────────────────────
    const dumpPending = pendingDumpByOrderId.get(msg.taker_order_id);
    if (dumpPending !== undefined) {
      pendingDumpByOrderId.delete(msg.taker_order_id);
      const txHash = msg.transaction_hash ?? "";

      // Compute accurate dump price from WS fill data — NOT from dumpPending.dumpPrice.
      //
      // The HTTP POST /order response's `takingAmount` reflects the signed order
      // struct's limit-price takerAmount (limitPrice × size). For a FAK SELL at
      // limit $0.61 that actually fills at $0.603 against the best bids, the HTTP
      // response returns takingAmount = 0.61 × 179.48 = $109.48 — the USDC we
      // ASKED for, not the USDC we RECEIVED. This makes dumpPrice = $0.61 and
      // spreadCost = $0, both wrong.
      //
      // The WS MINED maker_orders carry the real matched bid prices, giving us the
      // true weighted-average fill price and, from that, the correct spread cost.
      const makerOrders = msg.maker_orders ?? [];
      let actualDumpPrice: number;
      if (makerOrders.length > 0) {
        // Weighted-average across all matched maker orders (most accurate).
        let totalUsdc = 0;
        let totalTokens = 0;
        for (const mo of makerOrders) {
          totalUsdc += mo.price * mo.matched_amount;
          totalTokens += mo.matched_amount;
        }
        actualDumpPrice = totalTokens > 0 ? totalUsdc / totalTokens : dumpPending.dumpPrice;
      } else {
        // Fallback: top-level trade price from the WS message (less granular
        // for multi-level fills, but still more accurate than the HTTP limit price).
        actualDumpPrice = msg.price > 0 ? msg.price : dumpPending.dumpPrice;
      }
      const actualSpreadCost = Math.max(0, (dumpPending.avgFillPrice - actualDumpPrice) * dumpPending.size);

      log.info(
        {
          tradeId: msg.id,
          txHash,
          orderId: msg.taker_order_id,
          marketId: dumpPending.marketId,
          size: dumpPending.size,
          actualDumpPrice: actualDumpPrice.toFixed(4),
          httpDumpPrice: dumpPending.dumpPrice.toFixed(4),
          actualSpreadCost: actualSpreadCost.toFixed(4),
        },
        "Fill handler: dump MINED on-chain — emitting lp:dump-completed",
      );
      bus.emit("lp:dump-completed", {
        marketId: dumpPending.marketId,
        tokenId: dumpPending.tokenId,
        dumpPrice: actualDumpPrice,
        size: dumpPending.size,
        spreadCost: actualSpreadCost,
        // Use the WS tx hash if present; fall back to the one from the HTTP response.
        transactionHashes: txHash ? [txHash] : [...dumpPending.transactionHashes],
        timestamp: parseWsTimestamp(msg.timestamp, (raw) =>
          log.warn({ raw, tradeId: msg.id, path: "dump.MINED" }, "Fill handler: unparseable WS timestamp — defaulted to now()"),
        ),
      });
      return;
    }

    // ── BUY fill MINED: keep pending, wait for CONFIRMED ─────────────
    const pending = pendingFills.get(msg.id);
    if (pending === undefined) {
      log.debug({ tradeId: msg.id }, "Fill handler: MINED for untracked trade — ignoring");
      return;
    }

    log.info(
      { tradeId: msg.id, marketId: pending.marketId, totalSize: pending.totalSize },
      "Fill handler: fill MINED — awaiting CONFIRMED before opening position",
    );
    // pendingFills entry intentionally kept alive — handleConfirmed will act on it.
  }

  /**
   * CONFIRMED — trade achieved finality. Act on the pending BUY fill:
   * emit order:filled (with tx hash), trip the market, record the position.
   *
   * Acting on CONFIRMED (rather than MINED) guarantees the YES tokens are
   * fully settled and available on-chain before the unwind engine attempts
   * a FAK SELL dump, eliminating the TRANSFER_FROM_FAILED race condition.
   *
   * If CONFIRMED arrives for an unknown trade ID (bot restart between MINED
   * and CONFIRMED, or CONFIRMED fires after a duplicate MINED already cleared
   * the entry), it is silently ignored — correct and safe behaviour.
   */
  function handleConfirmed(msg: TradeMessage): void {
    const pending = pendingFills.get(msg.id);
    if (pending === undefined) {
      log.debug({ tradeId: msg.id }, "Fill handler: CONFIRMED for untracked trade — ignoring");
      return;
    }
    pendingFills.delete(msg.id);

    const txHash = msg.transaction_hash ?? "";
    if (!txHash) {
      log.warn({ tradeId: msg.id }, "Fill handler: CONFIRMED has no transaction_hash — acting anyway");
    }

    log.info(
      { tradeId: msg.id, txHash, marketId: pending.marketId, totalSize: pending.totalSize },
      "Fill handler: fill CONFIRMED — emitting domain events",
    );

    // Emit one order:filled per individual maker order (granular event log).
    const confirmedTs = parseWsTimestamp(msg.timestamp, (raw) =>
      log.warn({ raw, tradeId: msg.id, path: "CONFIRMED" }, "Fill handler: unparseable WS timestamp — defaulted to now()"),
    );
    for (const fill of pending.fills) {
      bus.emit("order:filled", {
        orderId: fill.orderId,
        marketId: pending.marketId,
        tokenId: pending.tokenId,
        side: fill.side,
        price: fill.price,
        filledSize: fill.size,
        transactionHash: txHash,
        timestamp: confirmedTs,
      });
    }

    // Read current phase — could differ from phaseAtMatch if another fill landed first.
    const currentPhase = store.getState().markets[pending.marketId]?.phase ?? pending.phaseAtMatch;
    // For SELL (passive ASK drain) we emit a single position:dumped / lp:dump-completed pair
    // per CONFIRMED trade. In practice the bot only maintains one passive ASK per tokenId,
    // so there is a single resting maker order per trade — we pass its ID through for
    // correlation. (If pending.fills is somehow empty we fall back to empty string.)
    const makerOrderId = pending.fills[0]?.orderId ?? "";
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
      orderId: makerOrderId,
      transactionHash: txHash,
      timestamp: confirmedTs,
    });
  }

  /**
   * FAILED — the tx was permanently rejected by the chain.
   *
   * For BUY fills: the fill never actually happened; drop the pending entry.
   *   No events, no DB writes — as if the match never occurred.
   *
   * For dump (SELL FAK): `position:dumped` was already emitted optimistically
   *   to clear the position from state. We must reverse that by re-emitting
   *   `position:opened` with the original cost basis so the unwind engine can
   *   retry on its next tick.
   */
  function handleFailed(msg: TradeMessage): void {
    // ── Check for pending dump failure ────────────────────────────────
    const dumpPending = pendingDumpByOrderId.get(msg.taker_order_id);
    if (dumpPending !== undefined) {
      pendingDumpByOrderId.delete(msg.taker_order_id);
      log.warn(
        {
          tradeId: msg.id,
          orderId: msg.taker_order_id,
          marketId: dumpPending.marketId,
          tokenId: dumpPending.tokenId,
          size: dumpPending.size,
        },
        "Fill handler: dump FAILED on-chain — restoring position for unwind retry",
      );
      // Re-open the position so the unwind engine retries on its next tick.
      // Use originalSize (full pre-dump position size), not size (matched amount).
      //
      // Why originalSize: reducePositionDumped deletes the entry when the
      // un-filled remainder falls below minOrderSize (treats it as dust).
      // In that case restoring only `size` (matchedSize) would leave the dust
      // tokens permanently missing from accounting. Restoring `originalSize`
      // recreates the full position as if the dump never happened.
      bus.emit("position:opened", {
        marketId: dumpPending.marketId,
        tokenId: dumpPending.tokenId,
        negRisk: dumpPending.negRisk,
        makerFeeRate: dumpPending.makerFeeRate,
        tickSize: dumpPending.tickSize,
        minOrderSize: dumpPending.minOrderSize,
        size: dumpPending.originalSize,
        price: dumpPending.avgFillPrice,
        timestamp: parseWsTimestamp(msg.timestamp, (raw) =>
          log.warn({ raw, tradeId: msg.id, path: "dump.FAILED" }, "Fill handler: unparseable WS timestamp — defaulted to now()"),
        ),
      });
      void notifier.notify(
        `⚠️ <b>Dump failed on-chain</b> — position restored, will retry\n` +
        `market: <code>${dumpPending.marketId}</code>\n` +
        `SELL ${dumpPending.size.toFixed(2)} YES @ $${dumpPending.dumpPrice.toFixed(4)}\n` +
        `tx reverted (TRANSFER_FROM_FAILED or similar)`,
      );
      return;
    }

    // ── Regular BUY fill FAILED ───────────────────────────────────────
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

  /**
   * Route a CONFIRMED fill to the right set of domain events.
   *
   * BUY fills (original LP entry):
   *   - emit market:phase-changed → FILL_TRIPPED (first fill only)
   *   - emit market:fill-tripped
   *   - emit position:opened
   *
   * SELL fills (passive ASK drain posted by the unwind engine):
   *   - the market is already FILL_TRIPPED from the original BUY, so no
   *     phase events are emitted.
   *   - emit position:dumped so reducePositionDumped subtracts the matched
   *     size (deleting the entry at dust).
   *   - emit lp:dump-completed so the DB writer records the settlement and
   *     the notifier publishes the Telegram confirmation.
   *   - send a notifier message for visibility — passive drains can occur
   *     over minutes, so operators benefit from a per-fill ping.
   *
   * FAK-based dumps are handled by the parallel `pendingDumpByOrderId` path
   * (the taker orderId matches our dump submission, not a maker order), so
   * they bypass this function entirely.
   */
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
    /**
     * For SELL (passive-ASK drain) this is the resting maker order ID —
     * propagated onto the `position:dumped` event so dump events join cleanly
     * to fill / order_placed / order_cancelled. Unused for BUY fills.
     */
    orderId: string;
    transactionHash: string;
    timestamp: Date;
  }): void {
    if (p.side === "BUY") {
      if (p.currentPhase !== "FILL_TRIPPED") {
        bus.emit("market:phase-changed", {
          marketId: p.marketId,
          oldPhase: p.currentPhase,
          newPhase: "FILL_TRIPPED",
          reason: "fill_tripped",
          timestamp: p.timestamp,
        });
        bus.emit("market:fill-tripped", {
          marketId: p.marketId,
          timestamp: p.timestamp,
        });
      }

      bus.emit("position:opened", {
        marketId: p.marketId,
        tokenId: p.tokenId,
        negRisk: p.negRisk,
        makerFeeRate: p.makerFeeRate,
        tickSize: p.tickSize,
        minOrderSize: p.minOrderSize,
        size: p.size,
        price: p.price,
        timestamp: p.timestamp,
      });
      return;
    }

    // SELL fill — passive ASK drain.
    //
    // Read the open position BEFORE emitting position:dumped so we have the
    // original avgFillPrice for spread-cost accounting. The reducer subtracts
    // size on the event; reading after would miss it or return the deleted
    // entry.
    const openPosition = store.getState().openPositions[p.tokenId];
    const avgFillPrice = openPosition?.avgFillPrice ?? p.price;
    const spreadCost = Math.max(0, (avgFillPrice - p.price) * p.size);

    log.info(
      {
        marketId: p.marketId,
        tokenId: p.tokenId,
        size: p.size,
        dumpPrice: p.price.toFixed(4),
        avgFillPrice: avgFillPrice.toFixed(4),
        spreadCost: spreadCost.toFixed(4),
        txHash: p.transactionHash,
      },
      "Fill handler: passive ASK drained — emitting position:dumped + lp:dump-completed",
    );

    bus.emit("position:dumped", {
      orderId: p.orderId,
      tokenId: p.tokenId,
      size: p.size,
      dumpPrice: p.price,
      transactionHashes: p.transactionHash ? [p.transactionHash] : [],
      timestamp: p.timestamp,
    });

    bus.emit("lp:dump-completed", {
      marketId: p.marketId,
      tokenId: p.tokenId,
      dumpPrice: p.price,
      size: p.size,
      spreadCost,
      transactionHashes: p.transactionHash ? [p.transactionHash] : [],
      timestamp: p.timestamp,
    });

    void notifier.notify(
      `💰 <b>Passive unwind filled</b>\n` +
      `market: <code>${p.marketId}</code>\n` +
      `SELL ${p.size.toFixed(2)} YES @ $${p.price.toFixed(4)}\n` +
      `avg entry: $${avgFillPrice.toFixed(4)}  spread cost: $${spreadCost.toFixed(4)}`,
    );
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

  // ─── Dump Submitted Listener ────────────────────────────────────

  function onDumpSubmitted(event: DumpSubmittedEvent): void {
    pendingDumpByOrderId.set(event.orderId, event);
    log.debug(
      { orderId: event.orderId, tokenId: event.tokenId, marketId: event.marketId, size: event.size },
      "Fill handler: pending dump registered — awaiting WS MINED/FAILED",
    );
  }

  return {
    async start(): Promise<void> {
      bus.on("order:placed", onOrderPlaced);
      bus.on("dump:submitted", onDumpSubmitted);

      await wsAdapter.connect(auth, (message) => {
        if (message.event_type === "trade") {
          handleTrade(message);
        }
      });

      log.info({}, "LP Fill handler engine started (MINED-only mode)");
    },

    async stop(): Promise<void> {
      bus.removeListener("order:placed", onOrderPlaced);
      bus.removeListener("dump:submitted", onDumpSubmitted);
      await wsAdapter.disconnect();
      pendingFills.clear();
      placedOrders.clear();
      pendingDumpByOrderId.clear();
      log.info({}, "LP Fill handler engine stopped");
    },
  };
}
