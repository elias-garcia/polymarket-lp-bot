import type EventEmitter from "eventemitter3";
import type { BotEvents, MarketRemovedEvent, OrderCancelledEvent } from "../domain/events";
import type { StateStore } from "../core/state";
import type { HttpClobAdapter } from "../adapters/http-clob";
import type { ChainAdapter } from "../adapters/chain";
import type { NotifierAdapter } from "../adapters/notifier";
import type { LogAdapter } from "../domain/log";
import type { TokenId, MarketId } from "../domain/market";
import type { OpenPosition } from "../domain/position";
import type { Engine } from "./index";
import { selectDumpPrice, ceilToTick, floorDumpSize, type OrderbookLevel } from "../pure/dump";

/**
 * Unwind Engine (LP — drain open positions).
 *
 * Two-phase unwind, chosen per-tick per-position:
 *
 *   Phase 1 — passive ASK (preferred):
 *     Post a GTC postOnly SELL at max(bestAsk − 1 tick, fillPrice) for the
 *     remaining position. Re-quote when the target tick moves. Fills flow
 *     through the fill-handler's normal MATCHED → MINED → CONFIRMED pipeline
 *     and emit position:dumped + lp:dump-completed when CONFIRMED.
 *
 *   Phase 2 — FAK fallback:
 *     Sign a FAK SELL and sweep the bid book down to the slippage floor.
 *     Partial fills are tolerated; the next tick picks up the remainder.
 *     The dump goes through the pendingDumpByOrderId path (taker orderId),
 *     not the maker-order path.
 *
 * Escalation triggers (Phase 1 → Phase 2):
 *   • passiveUnwindTimeoutMs elapsed since the position's first fill
 *   • panic: bestBid < avgFillPrice × (1 − maxDumpSlippage)
 *   • market:removed (pre-game cutoff, reward end, etc.)
 *   • passiveUnwindTimeoutMs ≤ 0 (feature disabled → FAK only)
 *
 * When a Phase-2 FAK is about to be signed, any tracked passive ASK is
 * cancelled first so we don't race ourselves. The passive-ask map is
 * maintained locally and synchronised with state via `order:cancelled`
 * (exchange-side cancels) and `position:dumped` (fill drained it).
 *
 * Concurrency:
 *   `inFlightFaks` and `inFlightPassive` gate per-token work so we never
 *   double-submit within a tick window.
 *
 * Shutdown:
 *   `stop()` attempts a best-effort cancel of all tracked passive ASKs so
 *   the fleet never leaves dangling GTC orders. The bot's top-level
 *   cancelAll() is the ultimate safety net.
 */

export type UnwindEngineDeps = {
  bus: EventEmitter<BotEvents>;
  store: StateStore;
  clobAdapter: HttpClobAdapter;
  chainAdapter: ChainAdapter;
  notifier: NotifierAdapter;
  log: LogAdapter;
  /** Tick interval for the unwind loop in milliseconds. */
  intervalMs: number;
  /** Max acceptable loss vs. avgFillPrice when selecting a dump price (0–1). */
  maxDumpSlippage: number;
  /**
   * Time budget (ms) for the Phase-1 passive ASK. When the elapsed time since
   * the position's first fill exceeds this, we escalate to a Phase-2 FAK on
   * the next tick regardless of current book quality.
   * Pass a non-positive value to disable Phase 1 entirely (FAK-only mode,
   * useful for tests and aggressive configurations).
   */
  passiveUnwindTimeoutMs: number;
};

type PassiveAsk = Readonly<{
  orderId: string;
  marketId: MarketId;
  price: number;
  size: number;
  postedAt: Date;
}>;

export function createUnwindEngine({
  bus,
  store,
  clobAdapter,
  chainAdapter,
  notifier,
  log,
  intervalMs,
  maxDumpSlippage,
  passiveUnwindTimeoutMs,
}: UnwindEngineDeps): Engine {
  /** Tokens currently being FAK'd. Cleared in finally. */
  const inFlightFaks = new Set<TokenId>();
  /** Tokens currently being (re-)posted as passive ASK. Cleared in finally. */
  const inFlightPassive = new Set<TokenId>();
  /**
   * Tokens for which a lifecycle event has forced Phase 2 FAK on the next
   * tick (market removed, etc.). Drained when the FAK succeeds or the
   * position is gone.
   */
  const escalated = new Set<TokenId>();
  /**
   * Active passive ASK per token. Written after a successful GTC postOnly
   * POST, removed on order:cancelled or position:dumped.
   */
  const passiveAsks = new Map<TokenId, PassiveAsk>();
  /** Reverse index: orderId → tokenId, for the order:cancelled listener. */
  const orderIdToToken = new Map<string, TokenId>();

  let timer: NodeJS.Timeout | undefined;

  const passiveDisabled = !(passiveUnwindTimeoutMs > 0);

  // ─── Event listeners (escalation + passive-ask bookkeeping) ─────────

  function onMarketRemoved(event: MarketRemovedEvent): void {
    // Escalate every position whose market was removed. The tick loop will
    // FAK on the next iteration.
    const positions = Object.values(store.getState().openPositions);
    for (const p of positions) {
      if (p.marketId === event.marketId) {
        escalated.add(p.tokenId);
        log.info(
          { marketId: event.marketId, tokenId: p.tokenId, reason: event.reason },
          "Unwind: market removed — escalating to FAK on next tick",
        );
      }
    }
  }

  function onOrderCancelled(event: OrderCancelledEvent): void {
    const tokenId = orderIdToToken.get(event.orderId);
    if (tokenId === undefined) return;
    orderIdToToken.delete(event.orderId);
    passiveAsks.delete(tokenId);
    log.debug(
      { orderId: event.orderId, tokenId, reason: event.reason },
      "Unwind: passive ASK cancelled — map entry cleared",
    );
  }

  // ─── Tick loop ──────────────────────────────────────────────────────

  async function tick(): Promise<void> {
    const positions = Object.values(store.getState().openPositions);
    if (positions.length === 0) return;

    await Promise.all(positions.map((p) => tryUnwind(p)));
  }

  async function tryUnwind(position: OpenPosition): Promise<void> {
    const { tokenId, marketId, size, avgFillPrice, firstFilledAt, tickSize, minOrderSize } = position;

    if (inFlightFaks.has(tokenId) || inFlightPassive.has(tokenId)) {
      log.debug({ tokenId, marketId }, "Unwind: skipping — work already in flight");
      return;
    }
    if (size <= 0) return;

    // Grid-align size to the CLOB maker-accuracy rules (see floorDumpSize).
    const dumpSize = floorDumpSize(size, tickSize);
    if (dumpSize < minOrderSize) {
      log.info(
        { tokenId, marketId, size, dumpSize, minOrderSize, tickSize },
        "Unwind: floored dump size below minOrderSize — skipping",
      );
      return;
    }

    // ── Fetch live orderbook ────────────────────────────────────────
    let bids: ReadonlyArray<OrderbookLevel>;
    let asks: ReadonlyArray<OrderbookLevel>;
    try {
      const book = await clobAdapter.getOrderbook(tokenId);
      bids = book.bids;
      asks = book.asks;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error({ tokenId, marketId, err: msg }, "Unwind: failed to fetch orderbook");
      void notifier.notify(
        `⚠️ <b>Unwind failed</b> — could not fetch orderbook\n` +
          `market: <code>${marketId}</code>\n` +
          `token: <code>${tokenId}</code>\n` +
          `size: ${size.toFixed(2)}\n` +
          `error: ${msg}`,
      );
      return;
    }

    // ── Decide Phase 1 vs Phase 2 ───────────────────────────────────
    const bestBid = bids[0]?.price;
    const panicThreshold = avgFillPrice * (1 - maxDumpSlippage);
    const panic = bestBid !== undefined && bestBid < panicThreshold;
    const elapsed = Date.now() - firstFilledAt.getTime();
    const timedOut = passiveUnwindTimeoutMs > 0 && elapsed >= passiveUnwindTimeoutMs;
    const escalatedByEvent = escalated.has(tokenId);

    if (passiveDisabled || panic || timedOut || escalatedByEvent) {
      // Drop the escalation flag now that we're acting on it — if the FAK
      // partially fills, the next tick re-checks triggers from scratch.
      escalated.delete(tokenId);
      await runPhase2Fak(position, bids, dumpSize, {
        panic, timedOut, escalatedByEvent, passiveDisabled,
      });
      return;
    }

    await runPhase1Passive(position, asks, dumpSize);
  }

  // ─── Phase 1: passive ASK ───────────────────────────────────────────

  async function runPhase1Passive(
    position: OpenPosition,
    asks: ReadonlyArray<OrderbookLevel>,
    dumpSize: number,
  ): Promise<void> {
    const { tokenId, marketId, avgFillPrice, negRisk, makerFeeRate, tickSize } = position;

    if (asks.length === 0) {
      log.debug({ tokenId, marketId }, "Unwind Phase 1: empty ask side — waiting next tick");
      return;
    }

    // Target price: one tick inside the spread (improve on best ask by 1 tick
    // → stays passive behind bestAsk), but never below our entry price.
    //
    // If we're already at the best ask, there's nothing to improve — stay
    // resting at bestAsk rather than crossing ourselves. `max(bestAsk − tick,
    // fillPrice)` degrades gracefully when bestAsk ≈ fillPrice.
    const bestAsk = asks[0]!.price;
    const rawPrice = Math.max(bestAsk - tickSize, avgFillPrice);
    const desiredPrice = ceilToTick(rawPrice, tickSize);

    // Cross-protection: if the computed price is at or below the best bid,
    // the exchange will reject postOnly — skip this tick and re-evaluate.
    // (Happens during crossed books or when avgFillPrice < bestBid.)
    // The next tick's panic check will likely trigger Phase 2.
    // selectDumpPrice isn't used here because this is passive, not a dump.
    // We check against bid liquidity via the `panic` gate earlier.

    const existing = passiveAsks.get(tokenId);
    if (existing !== undefined && existing.price === desiredPrice && existing.size === dumpSize) {
      log.debug(
        { tokenId, marketId, price: desiredPrice, size: dumpSize },
        "Unwind Phase 1: passive ASK already at desired price — no-op",
      );
      return;
    }

    inFlightPassive.add(tokenId);
    try {
      // Cancel stale passive before reposting. We do this before signing so
      // we never race ourselves on the same tokenId.
      if (existing !== undefined) {
        let cancelledOk = false;
        try {
          await clobAdapter.cancelOrder(existing.orderId);
          cancelledOk = true;
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          log.warn(
            { orderId: existing.orderId, tokenId, err: msg },
            "Unwind Phase 1: cancel of stale passive ASK failed — proceeding",
          );
        }
        if (cancelledOk) {
          // Emit for the audit trail (event-logger persists to
          // order_cancelled_events). Reason `unwind_repost` distinguishes
          // unwind-engine self-cancels from LP-engine cancels.
          bus.emit("order:cancelled", {
            orderId: existing.orderId,
            marketId: existing.marketId,
            reason: "unwind_repost",
            timestamp: new Date(),
          });
        }
        passiveAsks.delete(tokenId);
        orderIdToToken.delete(existing.orderId);
      }

      let signedOrder;
      try {
        signedOrder = await chainAdapter.signOrder({
          tokenId,
          side: "SELL",
          price: desiredPrice,
          size: dumpSize,
          negRisk,
          feeRateBps: makerFeeRate,
        });
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        log.error({ tokenId, marketId, err: msg }, "Unwind Phase 1: sign failed");
        void notifier.notify(
          `⚠️ <b>Passive unwind failed</b> — signing error\n` +
            `market: <code>${marketId}</code>\n` +
            `token: <code>${tokenId}</code>\n` +
            `size: ${dumpSize.toFixed(2)}\n` +
            `error: ${msg}`,
        );
        return;
      }

      let response;
      try {
        response = await clobAdapter.postOrder({
          tokenId,
          side: "SELL",
          price: desiredPrice,
          size: dumpSize,
          signedOrder,
          orderType: "GTC",
          postOnly: true,
        });
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        log.error({ tokenId, marketId, err: msg }, "Unwind Phase 1: HTTP post failed");
        // Suppress notifier spam here — Phase 1 post failures are transient
        // and the next tick will retry. If we keep failing, a FAK escalation
        // will eventually trip via timeout / panic.
        return;
      }

      const now = new Date();
      log.info(
        {
          tokenId,
          marketId,
          orderId: response.orderId,
          price: desiredPrice,
          size: dumpSize,
          bestAsk,
          avgFillPrice: avgFillPrice.toFixed(4),
        },
        "Unwind Phase 1: passive ASK posted",
      );

      passiveAsks.set(tokenId, {
        orderId: response.orderId,
        marketId,
        price: desiredPrice,
        size: dumpSize,
        postedAt: now,
      });
      orderIdToToken.set(response.orderId, tokenId);

      // Emit order:placed so the fill-handler's placedOrders map knows this
      // orderId is ours — necessary for maker-side fill recognition.
      bus.emit("order:placed", {
        orderId: response.orderId,
        marketId,
        tokenId,
        side: "SELL",
        price: desiredPrice,
        size: dumpSize,
        layer: 0,
        timestamp: now,
      });
    } finally {
      inFlightPassive.delete(tokenId);
    }
  }

  // ─── Phase 2: FAK fallback ──────────────────────────────────────────

  async function runPhase2Fak(
    position: OpenPosition,
    bids: ReadonlyArray<OrderbookLevel>,
    dumpSize: number,
    triggers: { panic: boolean; timedOut: boolean; escalatedByEvent: boolean; passiveDisabled: boolean },
  ): Promise<void> {
    const { tokenId, marketId, size, avgFillPrice, negRisk, makerFeeRate, tickSize, minOrderSize } = position;

    inFlightFaks.add(tokenId);
    try {
      // Cancel stale passive ASK first so the FAK doesn't race against our own
      // inventory still reserved on the book.
      const existing = passiveAsks.get(tokenId);
      if (existing !== undefined) {
        let cancelledOk = false;
        try {
          await clobAdapter.cancelOrder(existing.orderId);
          cancelledOk = true;
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          log.warn(
            { orderId: existing.orderId, tokenId, err: msg },
            "Unwind Phase 2: cancel of passive ASK failed — proceeding",
          );
        }
        if (cancelledOk) {
          // Emit for the audit trail. Reason `unwind_repost` — the Phase-2
          // escalation is conceptually a repost of the same intent (drain
          // the position) via a different order type.
          bus.emit("order:cancelled", {
            orderId: existing.orderId,
            marketId: existing.marketId,
            reason: "unwind_repost",
            timestamp: new Date(),
          });
        }
        passiveAsks.delete(tokenId);
        orderIdToToken.delete(existing.orderId);
      }

      // ── Price selection ──────────────────────────────────────────
      const decision = selectDumpPrice(bids, avgFillPrice, maxDumpSlippage);
      if (!decision.proceed) {
        log.info(
          {
            tokenId,
            marketId,
            reason: decision.reason,
            bestPrice: decision.bestPrice,
            avgFillPrice,
            maxDumpSlippage,
            size,
            triggers,
          },
          "Unwind Phase 2: skipping this tick — dump price unacceptable",
        );
        return;
      }

      const dumpPrice = ceilToTick(decision.dumpPrice, tickSize);

      log.info(
        {
          tokenId,
          marketId,
          size,
          dumpSize,
          dumpPrice,
          bestBid: decision.bestPrice,
          worstBid: decision.worstPrice,
          avgFillPrice,
          triggers,
        },
        "Unwind Phase 2: signing FAK SELL",
      );

      // ── Sign + POST FAK ─────────────────────────────────────────
      let signedOrder;
      try {
        signedOrder = await chainAdapter.signOrder({
          tokenId,
          side: "SELL",
          price: dumpPrice,
          size: dumpSize,
          negRisk,
          feeRateBps: makerFeeRate,
        });
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        log.error({ tokenId, marketId, err: msg }, "Unwind Phase 2: signing error");
        void notifier.notify(
          `⚠️ <b>Unwind failed</b> — signing error\n` +
            `market: <code>${marketId}</code>\n` +
            `token: <code>${tokenId}</code>\n` +
            `size: ${size.toFixed(2)}\n` +
            `error: ${msg}`,
        );
        return;
      }

      let response;
      try {
        response = await clobAdapter.postOrder({
          tokenId,
          side: "SELL",
          price: dumpPrice,
          size: dumpSize,
          signedOrder,
          orderType: "FAK",
        });
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        log.error({ tokenId, marketId, err: msg }, "Unwind Phase 2: HTTP error posting dump FAK");
        void notifier.notify(
          `⚠️ <b>Unwind failed</b> — HTTP error posting FAK\n` +
            `market: <code>${marketId}</code>\n` +
            `token: <code>${tokenId}</code>\n` +
            `size: ${size.toFixed(2)}\n` +
            `dumpPrice: ${dumpPrice}\n` +
            `error: ${msg}`,
        );
        return;
      }

      // ── Interpret response ──────────────────────────────────────
      const matchedSize = response.makingAmount;
      const hashes = response.transactionsHashes ?? [];

      if (matchedSize <= 0 || hashes.length === 0) {
        log.info(
          {
            tokenId,
            marketId,
            status: response.status,
            makingAmount: response.makingAmount,
            takingAmount: response.takingAmount,
            hashCount: hashes.length,
          },
          "Unwind Phase 2: FAK returned no confirmed fill — will retry next tick",
        );
        return;
      }

      const actualDumpPrice = response.takingAmount / matchedSize;
      const spreadCost = Math.max(0, (avgFillPrice - actualDumpPrice) * matchedSize);
      const now = new Date();

      log.info(
        {
          tokenId,
          marketId,
          orderId: response.orderId,
          matchedSize,
          actualDumpPrice: actualDumpPrice.toFixed(4),
          avgFillPrice: avgFillPrice.toFixed(4),
          spreadCost: spreadCost.toFixed(4),
          hashCount: hashes.length,
        },
        "Unwind Phase 2: FAK matched — clearing position, awaiting on-chain confirmation",
      );

      bus.emit("position:dumped", {
        orderId: response.orderId,
        tokenId,
        size: matchedSize,
        dumpPrice: actualDumpPrice,
        transactionHashes: hashes,
        timestamp: now,
      });

      bus.emit("dump:submitted", {
        orderId: response.orderId,
        tokenId,
        marketId,
        size: matchedSize,
        originalSize: size,
        dumpPrice: actualDumpPrice,
        spreadCost,
        avgFillPrice,
        negRisk,
        makerFeeRate,
        tickSize,
        minOrderSize,
        transactionHashes: hashes,
      });
    } finally {
      inFlightFaks.delete(tokenId);
    }
  }

  return {
    async start(): Promise<void> {
      bus.on("market:removed", onMarketRemoved);
      bus.on("order:cancelled", onOrderCancelled);

      timer = setInterval(() => {
        void tick().catch((err: unknown) => {
          log.error(
            { err: err instanceof Error ? err.message : String(err) },
            "Unwind: unexpected error in tick loop",
          );
        });
      }, intervalMs);
      log.info(
        { intervalMs, maxDumpSlippage, passiveUnwindTimeoutMs, passiveDisabled },
        "Unwind engine started",
      );
    },

    async stop(): Promise<void> {
      if (timer !== undefined) {
        clearInterval(timer);
        timer = undefined;
      }
      bus.removeListener("market:removed", onMarketRemoved);
      bus.removeListener("order:cancelled", onOrderCancelled);

      // Best-effort cancel of tracked passive ASKs — the top-level
      // cancelAll() in the shutdown path is the ultimate safety net.
      // Snapshot BEFORE we clear local state so we can correlate orderIds
      // back to marketIds when emitting order:cancelled for the audit trail.
      const snapshot = Array.from(passiveAsks.values());
      const orderIds = snapshot.map((a) => a.orderId);
      const byOrderId = new Map(snapshot.map((a) => [a.orderId, a] as const));
      if (orderIds.length > 0) {
        try {
          const result = await clobAdapter.cancelOrders(orderIds);
          const now = new Date();
          for (const orderId of result.cancelled) {
            const ask = byOrderId.get(orderId);
            if (ask !== undefined) {
              bus.emit("order:cancelled", {
                orderId,
                marketId: ask.marketId,
                reason: "shutdown",
                timestamp: now,
              });
            }
          }
          log.info(
            {
              requested: orderIds.length,
              cancelled: result.cancelled.length,
              failed: result.failed.length,
            },
            "Unwind: cancelled tracked passive ASKs on stop",
          );
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          log.warn({ err: msg, count: orderIds.length }, "Unwind: failed to cancel passive ASKs on stop — bot-level cancelAll will retry");
        }
      }

      inFlightFaks.clear();
      inFlightPassive.clear();
      escalated.clear();
      passiveAsks.clear();
      orderIdToToken.clear();
      log.info({}, "Unwind engine stopped");
    },
  };
}
