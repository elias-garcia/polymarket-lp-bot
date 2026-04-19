import type EventEmitter from "eventemitter3";
import type { BotEvents } from "../domain/events";
import type { StateStore } from "../core/state";
import type { HttpClobAdapter } from "../adapters/http-clob";
import type { ChainAdapter } from "../adapters/chain";
import type { NotifierAdapter } from "../adapters/notifier";
import type { LogAdapter } from "../domain/log";
import type { TokenId } from "../domain/market";
import type { OpenPosition } from "../domain/position";
import type { Engine } from "./index";
import { selectDumpPrice, ceilToTick, floorDumpSize, type OrderbookLevel } from "../pure/dump";

/**
 * Unwind Engine (LP — drain open positions).
 *
 * Polls `state.openPositions` on a fixed interval and attempts to dump each
 * held position via a FAK SELL. Zero retry logic: the interval IS the retry.
 * If a dump partially fills, the position reducer subtracts the matched size
 * and the next tick picks up what's left. If a dump fails (HTTP error, thin
 * book, slippage exceeded) we simply wait for the next tick — only HTTP
 * errors generate a Telegram alert since those indicate a transient outage.
 *
 * Architecture:
 *   fill-handler  →  state.openPositions[tokenId] = { size, negRisk, ... }
 *        ↓                     (reducer grows)
 *   unwind-engine →  setInterval(intervalMs)
 *                 →  for each position:
 *                      fetch book  →  selectDumpPrice  →  sign FAK SELL  →  post
 *                      on match:   emit position:dumped (clears state immediately)
 *                                  emit dump:submitted  (fill-handler awaits WS MINED/FAILED)
 *                      on error:   notifier.notify (Telegram)
 *                 →  reducer subtracts matched size, deletes at dust
 *
 * Two-phase dump confirmation (mirrors BUY fill flow):
 *   position:dumped fires immediately on HTTP match → clears openPositions,
 *     prevents double-dump on the next unwind tick.
 *   dump:submitted → fill-handler stashes orderId, waits for WS status:
 *     MINED  → emit lp:dump-completed (Telegram "Dump done" + DB write)
 *     FAILED → emit position:opened (restore) + Telegram "Dump failed" alert
 *   This ensures lp:dump-completed is always tied to a real on-chain settlement,
 *   not to a matched-but-reverted transaction.
 *
 * Concurrency:
 *   `inFlightUnwinds` gates against the same tokenId being dumped twice
 *   concurrently (tick N's FAK still pending when tick N+1 fires). Entries
 *   are added before the await and removed in a finally block.
 *
 * No state persisted by this engine — openPositions is rebuilt from the
 * Polymarket data-api on boot (slice 4).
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
};

export function createUnwindEngine({
  bus,
  store,
  clobAdapter,
  chainAdapter,
  notifier,
  log,
  intervalMs,
  maxDumpSlippage,
}: UnwindEngineDeps): Engine {
  /**
   * TokenIds currently being dumped. Prevents double-submission when a FAK
   * POST is slower than the tick interval. Cleared on stop().
   */
  const inFlightUnwinds = new Set<TokenId>();

  let timer: NodeJS.Timeout | undefined;

  async function tick(): Promise<void> {
    const positions = Object.values(store.getState().openPositions);
    if (positions.length === 0) return;

    // Fire all unwinds in parallel — they operate on independent tokenIds.
    await Promise.all(positions.map((p) => tryUnwind(p)));
  }

  async function tryUnwind(position: OpenPosition): Promise<void> {
    const { tokenId, marketId, size, avgFillPrice, negRisk, makerFeeRate, tickSize, minOrderSize } = position;

    if (inFlightUnwinds.has(tokenId)) {
      log.debug({ tokenId, marketId }, "Unwind: skipping — dump already in flight");
      return;
    }

    if (size <= 0) return;

    // Round the held size DOWN to the CLOB's maker-accuracy grid for this
    // market's tick (see `floorDumpSize`). Raw `position.size` accumulates
    // FP noise from partial fills / weighted averaging; signing that directly
    // yielded HTTP 400 "invalid amounts, the sell orders maker amount supports
    // a max accuracy of 2 decimals, taker amount a max of 4 decimals".
    //
    // If the grid-aligned size falls below the market's minOrderSize, the
    // exchange would reject the FAK anyway — leave the residual in state and
    // let `reducePositionDumped` drop the entry once the next fill reconciles.
    const dumpSize = floorDumpSize(size, tickSize);
    if (dumpSize < minOrderSize) {
      log.info(
        { tokenId, marketId, size, dumpSize, minOrderSize, tickSize },
        "Unwind: floored dump size below minOrderSize — skipping",
      );
      return;
    }

    inFlightUnwinds.add(tokenId);
    try {
      // ── Fetch live orderbook ───────────────────────────────────────
      let bids: ReadonlyArray<OrderbookLevel>;
      try {
        const book = await clobAdapter.getOrderbook(tokenId);
        bids = book.bids;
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

      // ── Price selection ────────────────────────────────────────────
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
          },
          "Unwind: skipping this tick — dump price unacceptable",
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
        },
        "Unwind: signing FAK SELL",
      );

      // ── Sign + POST FAK ────────────────────────────────────────────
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
        log.error({ tokenId, marketId, err: msg }, "Unwind: failed to sign dump order");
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
        log.error({ tokenId, marketId, err: msg }, "Unwind: HTTP error posting dump FAK");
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

      // ── Interpret response ─────────────────────────────────────────
      // Only treat as a real fill when settlement hashes are present —
      // `status: "matched"` alone can be reverted on-chain.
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
          "Unwind: FAK returned no confirmed fill — will retry next tick",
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
        "Unwind: FAK matched — clearing position, awaiting on-chain confirmation",
      );

      // Immediately clear the position from state so the next unwind tick
      // doesn't try to re-dump the same tokens. The inventory reducer subtracts
      // matched size (deletes the entry at dust).
      bus.emit("position:dumped", {
        tokenId,
        size: matchedSize,
        dumpPrice: actualDumpPrice,
        timestamp: now,
      });

      // Notify the fill handler that a dump order is in flight. It will wait
      // for the WS MINED event before emitting lp:dump-completed (Telegram +
      // DB write). On WS FAILED it restores the position and sends an alert.
      // This prevents false "Dump done" notifications for reverted transactions.
      bus.emit("dump:submitted", {
        orderId: response.orderId,
        tokenId,
        marketId,
        size: matchedSize,
        // Full position size before the dump — may differ from matchedSize on a
        // partial FAK fill. Used by the fill handler to restore the correct amount
        // on WS FAILED (reducePositionDumped deletes dust, so we can't just
        // restore matchedSize if the un-filled remainder fell below minOrderSize).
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
      inFlightUnwinds.delete(tokenId);
    }
  }

  return {
    async start(): Promise<void> {
      timer = setInterval(() => {
        void tick().catch((err: unknown) => {
          log.error(
            { err: err instanceof Error ? err.message : String(err) },
            "Unwind: unexpected error in tick loop",
          );
        });
      }, intervalMs);
      log.info({ intervalMs, maxDumpSlippage }, "Unwind engine started");
    },

    async stop(): Promise<void> {
      if (timer !== undefined) {
        clearInterval(timer);
        timer = undefined;
      }
      inFlightUnwinds.clear();
      log.info({}, "Unwind engine stopped");
    },
  };
}
