import type EventEmitter from "eventemitter3";
import type { BotEvents, MarketRemovedEvent, OrderCancelledEvent } from "../domain/events";
import type { StateStore } from "../core/state";
import type { HttpClobAdapter } from "../adapters/http-clob";
import type { ChainAdapter } from "../adapters/chain";
import type { NotifierAdapter } from "../adapters/notifier";
import type { LogAdapter } from "../domain/log";
import type { TokenId, MarketId } from "../domain/market";
import type { OrderId } from "../domain/order";
import type { OpenPosition } from "../domain/position";
import type { Engine } from "./index";
import { ceilToTick, floorDumpSize, type OrderbookLevel } from "../pure/dump";
import {
  computePassivePrice,
  computePanicTrigger,
} from "../pure/unwind-price";
import {
  formatPriceForTick,
  marketLink,
  shortMarketId,
} from "../pure/telegram-format";

/**
 * Resolve a "YES" / "NO" side label from a market config for a given token.
 * Used in telegram messages so operators can tell at a glance which leg of
 * a two-sided market the engine is unwinding. Falls back to "NO" when the
 * config is missing — which only happens during unsynchronised state, so
 * "NO" is the harmless default (the alternative — throwing — would crash
 * the alert path entirely).
 */
function sideOf(
  marketConfig: { yesTokenId?: string } | undefined,
  tokenId: string,
): "YES" | "NO" {
  return marketConfig?.yesTokenId === tokenId ? "YES" : "NO";
}

/**
 * Unwind Engine (LP — drain open positions).
 *
 * Two-phase unwind, chosen per-tick per-position:
 *
 *   Phase 1 — passive ASK (preferred):
 *     Post a GTC postOnly SELL at max(bestAsk − 1 tick, bestBid + 1 tick) for
 *     the remaining position — tick-improves when the spread is wider than
 *     one tick, joins the bestAsk queue otherwise. The bestBid + tick floor
 *     is cross-protection: any price ≤ bestBid would be a taker.
 *     Re-quote when the target tick moves. Fills flow through the
 *     fill-handler's normal MATCHED → MINED → CONFIRMED pipeline and emit
 *     position:dumped + lp:dump-completed when CONFIRMED.
 *
 *     Note: there is intentionally no avgFillPrice floor. The passive leg
 *     may fill below entry — the stop-loss threshold enforces the real
 *     downside limit by escalating to Phase 2 FAK before the loss grows
 *     unbounded.
 *
 *   Phase 2 — FAK fallback:
 *     Sign a FAK SELL and sweep the bid book down to the slippage floor.
 *     Partial fills are tolerated; the next tick picks up the remainder.
 *     The dump goes through the pendingDumpByOrderId path (taker orderId),
 *     not the maker-order path.
 *
 * Escalation triggers (Phase 1 → Phase 2):
 *   • Pre-event buffer: now ≥ eventStartTime − preEventFakBufferMs
 *   • Fallback timeout: eventStartTime null AND elapsed ≥ fallbackAbsoluteTimeoutMs
 *   • Stop-loss: bestBid < avgFillPrice × (1 − stopLossThreshold)
 *   • market:removed (pre-game cutoff, reward end, etc.)
 *   • preEventFakBufferMs ≤ 0 (feature disabled → FAK only)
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
  /**
   * Stop-loss threshold (0–1). When bestBid drops below avgFillPrice ×
   * (1 − stopLossThreshold), the engine escalates the passive ASK to a
   * Phase-2 FAK. This is the *trigger*; `maxDumpSlippage` governs what
   * prices the FAK will accept past the trigger.
   *
   * Taker fees are not folded in; maker rebates offset them on net.
   */
  stopLossThreshold: number;
  /**
   * Execution slippage tolerance past the stop-loss trigger (0–1). When a
   * stop-loss-triggered FAK's bestBid is below fillPrice × (1 − stopLoss −
   * maxDumpSlippage), the FAK refuses this tick (waits for book recovery).
   * Forced exits (pre-event timeout, market-removed, fallback) bypass this
   * and sweep the book at any price.
   */
  maxDumpSlippage: number;
  /**
   * Pre-event FAK buffer (ms). When `now >= eventStart − preEventFakBufferMs`
   * and the position is still open, we escalate to a Phase-2 FAK on the next
   * tick regardless of book quality or stop-loss state.
   * Pass a non-positive value to disable Phase 1 entirely (FAK-only mode).
   */
  preEventFakBufferMs: number;
  /**
   * Fallback elapsed timeout (ms) used only when the market's `eventStartTime`
   * is null. Compared against `now − firstFilledAt` as a conservative cap.
   */
  fallbackAbsoluteTimeoutMs: number;
};

type PassiveAsk = Readonly<{
  orderId: string;
  marketId: MarketId;
  price: number;
  size: number;
  postedAt: Date;
}>;

/**
 * Unwind engine extends the base Engine contract with an introspection
 * method consumed by the periodic orphan-order reconciler. Keeping the
 * extra method on the engine surface (instead of hoisting passiveAsks
 * into the global store) preserves the encapsulation that this engine
 * is the single owner of its `passiveAsks` lifecycle.
 */
export type UnwindEngine = Engine & {
  /** Snapshot of orderIds for unwind passive ASKs currently tracked locally. */
  getTrackedPassiveAskIds(): ReadonlySet<string>;
};

export function createUnwindEngine({
  bus,
  store,
  clobAdapter,
  chainAdapter,
  notifier,
  log,
  intervalMs,
  stopLossThreshold,
  maxDumpSlippage,
  preEventFakBufferMs,
  fallbackAbsoluteTimeoutMs,
}: UnwindEngineDeps): UnwindEngine {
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

  /**
   * Consecutive Phase-1 sign-or-post failures per token. Reset to 0 on a
   * successful post. When the count crosses ALERT_AFTER_FAILURES, a
   * telegram notification is sent (exactly once per breach — we store
   * the "already alerted" state under a second map keyed by tokenId).
   *
   * Previously Phase 1 post failures were swallowed silently with the
   * reasoning that retries would recover. They do, for transient
   * failures — but a persistent error (nonce desync, auth token
   * expired, signing exception) is invisible end-to-end: the position
   * sits, the passive SELL is never re-posted, no alert fires, and the
   * market waits until the 90-minute Phase-2 timeout. This counter
   * turns that into an operator alert within ~15 seconds (3 ticks).
   */
  const phase1FailureCount = new Map<TokenId, number>();
  const phase1AlertSent = new Set<TokenId>();
  const ALERT_AFTER_FAILURES = 3;

  /**
   * Same throttle pattern as `phase1FailureCount`, but for the
   * pre-decision `getOrderbook` fetch — the unwind tick can't proceed
   * without a book, and the call can fail intermittently (network,
   * 429, gateway). Without throttling, the alert telegram fires every
   * tick (sub-second at the fastest interval). Reset on the next
   * successful fetch for that token; alert once per streak after
   * `ALERT_AFTER_FAILURES` consecutive failures.
   */
  const orderbookFetchFailureCount = new Map<TokenId, number>();
  const orderbookFetchAlertSent = new Set<TokenId>();

  /**
   * Phase-2 (FAK) per-tokenId throttle state.
   *
   * Bug context: under the old code a stop-loss panic + a stale `state.
   * openPositions[tokenId]` (e.g. balance:0 from a dump that the WS missed
   * + position state still showing the original size) caused the unwind
   * tick to fire a FAK every 5s. Each attempt fired both `🛑 FAK triggered`
   * and `⚠️ Unwind failed` telegrams — hundreds of messages over a few
   * minutes.
   *
   * The throttle replicates the Phase-1 streak-gate pattern:
   *   • `failureCount`     — consecutive failed FAK attempts.
   *   • `nextAttemptAt`    — earliest epoch-ms a retry is allowed (exp. backoff).
   *   • `triggerAlerted`   — first `🛑 FAK triggered` in this streak fired.
   *   • `failedAlerted`    — `🚨 FAK failed` (manual intervention) fired after N.
   *
   * After PHASE2_GIVE_UP_AFTER_FAILURES consecutive failures we fire one
   * "give up" alert and then keep retrying silently at the cap interval.
   * On a successful HTTP POST the entire entry is deleted (clean slate).
   */
  type Phase2Streak = {
    failureCount: number;
    nextAttemptAt: number;
    triggerAlerted: boolean;
    failedAlerted: boolean;
  };
  const phase2Streak = new Map<TokenId, Phase2Streak>();
  const PHASE2_GIVE_UP_AFTER_FAILURES = 10;
  const PHASE2_BACKOFF_INITIAL_MS = 5_000;
  const PHASE2_BACKOFF_CAP_MS = 5 * 60 * 1_000;

  /**
   * Tokens with an in-flight FAK awaiting WebSocket CONFIRMED. The HTTP
   * /order response tells us the FAK matched, but state.openPositions
   * doesn't shrink until the fill-handler processes the WS CONFIRMED
   * event (single source of truth for fills). While we wait, the next
   * unwind tick must NOT try to FAK again on the same position — the
   * second attempt would either re-sell tokens we've already drained
   * (HTTP "not enough balance") or, worse, double-dump if the wait was
   * a few seconds.
   *
   * Stored as a `submittedAt` epoch-ms so we can time out an entry that
   * never gets a WS confirmation (network hiccup, WS reconnect window).
   * After `FAK_CONFIRMATION_TIMEOUT_MS` the entry is dropped and the
   * unwind loop is allowed to retry.
   */
  const fakAwaitingConfirmation = new Map<TokenId, number>();
  const FAK_CONFIRMATION_TIMEOUT_MS = 90_000;

  function recordPhase1Success(tokenId: TokenId): void {
    phase1FailureCount.delete(tokenId);
    phase1AlertSent.delete(tokenId);
    // A successful place implies the book is now above floor (the
    // floor guard would have refused otherwise), so the parking
    // streak is over — clear the dedup so a future re-park sends a
    // fresh telegram.
    phase1ParkedNotified.delete(tokenId);
  }

  /**
   * Phase-2 throttle helpers. The streak entry is created lazily on the
   * first attempt of a streak; it accumulates state across consecutive
   * failures and gets nuked entirely on the first success.
   */
  function getOrCreatePhase2Streak(tokenId: TokenId): Phase2Streak {
    const existing = phase2Streak.get(tokenId);
    if (existing !== undefined) return existing;
    const fresh: Phase2Streak = {
      failureCount: 0,
      nextAttemptAt: 0,
      triggerAlerted: false,
      failedAlerted: false,
    };
    phase2Streak.set(tokenId, fresh);
    return fresh;
  }

  function recordFakSuccess(tokenId: TokenId): void {
    phase2Streak.delete(tokenId);
  }

  function recordFakFailure(tokenId: TokenId): void {
    const s = getOrCreatePhase2Streak(tokenId);
    s.failureCount += 1;
    const backoff = Math.min(
      PHASE2_BACKOFF_INITIAL_MS * Math.pow(2, s.failureCount - 1),
      PHASE2_BACKOFF_CAP_MS,
    );
    s.nextAttemptAt = Date.now() + backoff;
  }

  /** True when the streak's backoff window hasn't elapsed yet. */
  function isFakBackoffActive(tokenId: TokenId): boolean {
    const s = phase2Streak.get(tokenId);
    return s !== undefined && Date.now() < s.nextAttemptAt;
  }

  /**
   * Bump the streak counter, set the next backoff window, and fire the
   * "FAK failed — manual intervention" telegram exactly once per streak
   * (after `PHASE2_GIVE_UP_AFTER_FAILURES` consecutive failures). Earlier
   * failures stay silent — the operator already saw the `🛑 FAK triggered`
   * alert at the top of the streak.
   */
  function recordFakFailureAndMaybeAlert(
    tokenId: TokenId,
    marketId: string,
    reason: string,
    size: number,
    errMsg: string,
  ): void {
    recordFakFailure(tokenId);
    const s = getOrCreatePhase2Streak(tokenId);
    if (s.failureCount >= PHASE2_GIVE_UP_AFTER_FAILURES && !s.failedAlerted) {
      s.failedAlerted = true;
      const mc = store.getState().marketConfigs[marketId as MarketId];
      const title = marketLink(mc?.title ?? shortMarketId(marketId), mc?.eventSlug);
      const ERR_MAX = 180;
      const shortErr = errMsg.length > ERR_MAX ? `${errMsg.slice(0, ERR_MAX)}…` : errMsg;
      void notifier.notify(
        `🚨 <b>FAK failed</b> — manual intervention needed\n` +
          `${title}\n` +
          `${s.failureCount.toString()} consecutive ${reason} failures · size ${size.toFixed(2)}\n` +
          shortErr,
      );
    }
  }

  // ── Lifecycle notifications (task #82) ──────────────────────────
  //
  // Scope rules:
  //  • Phase 1 start — once per (tokenId) on the FIRST successful passive
  //    post. Silenced on reprice so the telegram channel doesn't flood.
  //  • Phase 2 FAK trigger — fires every time runPhase2Fak signs. Includes
  //    reason (panic / pre_event / fallback / market_removed) + expected
  //    net (fee-adjusted worst-bid × size).
  //  • Unwind complete — fires when a position:dumped event drives the
  //    position's remaining size to ≤ 0 (state reducer has dropped it).
  //    Includes realized net P&L aggregated by the `positionLedger` map.
  //
  // A small in-memory ledger tracks per-position cumulative-dumped amounts
  // so the completion message can report realized P&L without re-querying
  // the DB. Populated on position:opened + position:dumped bus events.
  const phase1StartNotified = new Set<TokenId>();

  // Phase-1 floor-refuse alert dedup. The MicroStrategy crash showed that
  // Phase-1 can silently park (refuse to place because bestAsk−tick fell
  // below the safety floor) with no operator-visible telegram —
  // `computePanicTrigger` returns false on an empty bid book, so the
  // FAK-triggered alert never fires either. This set carries a "we have
  // already alerted that this token is parked" flag so the warning is
  // sent exactly once per parking streak. Cleared when Phase-1 places
  // successfully again or the position fully resolves.
  const phase1ParkedNotified = new Set<TokenId>();
  type Ledger = {
    marketId: MarketId;
    avgFillPrice: number;
    openedSize: number;
    dumpedSize: number;
    dumpedUsdc: number;
    firstFilledAt: Date;
  };
  const positionLedger = new Map<TokenId, Ledger>();

  function recordPhase1Failure(
    tokenId: TokenId,
    marketId: string,
    stage: "sign" | "cancel" | "post",
    size: number,
    price: number | null,
    err: unknown,
  ): void {
    const msg = err instanceof Error ? err.message : String(err);
    const stack = err instanceof Error ? err.stack : undefined;
    const count = (phase1FailureCount.get(tokenId) ?? 0) + 1;
    phase1FailureCount.set(tokenId, count);
    log.error(
      { tokenId, marketId, stage, size, price, consecutiveFailures: count, err: msg, stack },
      `Unwind Phase 1: ${stage} failed (attempt ${count.toString()})`,
    );
    // Fire telegram once per streak — further failures beyond this
    // threshold stay silent until the counter resets via a success.
    if (count >= ALERT_AFTER_FAILURES && !phase1AlertSent.has(tokenId)) {
      phase1AlertSent.add(tokenId);
      // Compact format matching Fill / Dump / Unwind started: title +
      // one-line summary + (optional) error line. Verbose multi-line
      // payload is in the structured log line above.
      const mc = store.getState().marketConfigs[marketId as MarketId];
      const sideLabel = sideOf(mc, tokenId);
      const title = marketLink(mc?.title ?? shortMarketId(marketId), mc?.eventSlug);
      // Render at the market's grid (3dp on negRisk binaries with
      // tickSize 0.001; 2dp otherwise). Without this the operator sees
      // "$0.65" on a market whose actual price is 0.651 and can't
      // distinguish the bot's behaviour at sub-cent precision.
      const tickSize = mc?.tickSize ?? 0.01;
      const priceFragment = price !== null ? ` @ $${formatPriceForTick(price, tickSize)}` : "";
      // Truncate the error to keep the message compact — full stack lives
      // in the structured logs so this is just a quick triage hint.
      const ERR_MAX = 180;
      const shortErr = msg.length > ERR_MAX ? `${msg.slice(0, ERR_MAX)}…` : msg;
      void notifier.notify(
        `🚨 <b>Unwind stuck</b> — Phase 1 ${stage} failed ${count.toString()}×\n` +
          `${title}\n` +
          `SELL ${size.toFixed(2)} ${sideLabel}${priceFragment}\n` +
          shortErr,
      );
    }
  }

  let timer: NodeJS.Timeout | undefined;

  const passiveDisabled = !(preEventFakBufferMs > 0);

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

  // ── Lifecycle listeners (for ledger + completion notification) ──

  function onPositionOpened(event: BotEvents["position:opened"][0]): void {
    const existing = positionLedger.get(event.tokenId as TokenId);
    if (existing !== undefined) {
      // Position grew — accumulate opened size and adjust avg fill.
      const newOpened = existing.openedSize + event.size;
      const newAvg =
        (existing.avgFillPrice * existing.openedSize + event.price * event.size) / newOpened;
      existing.openedSize = newOpened;
      existing.avgFillPrice = newAvg;
    } else {
      positionLedger.set(event.tokenId as TokenId, {
        marketId: event.marketId as MarketId,
        avgFillPrice: event.price,
        openedSize: event.size,
        dumpedSize: 0,
        dumpedUsdc: 0,
        firstFilledAt: event.timestamp,
      });
    }
  }

  function onPositionDumped(event: BotEvents["position:dumped"][0]): void {
    const tokenId = event.tokenId as TokenId;
    // Any position:dumped (passive ASK or FAK) clears the FAK confirmation
    // wait — the WS has confirmed the dump on-chain, so the next tick is
    // free to act on whatever's left of the position.
    fakAwaitingConfirmation.delete(tokenId);

    // If the position is fully drained (reducer dropped the openPositions
    // entry below dust) any cached per-tokenId state is stale and would
    // bleed into the next position that opens on the same tokenId. Most
    // visibly, leftover `phase2Streak.failedAlerted` / `triggerAlerted`
    // would silence the next FAK lifecycle telegrams; leftover
    // `nextAttemptAt` would block the next FAK behind the old backoff.
    // Clear everything keyed by this tokenId.
    const stillOpenAfterDump = store.getState().openPositions[tokenId] !== undefined;
    if (!stillOpenAfterDump) {
      const stale = passiveAsks.get(tokenId);
      if (stale !== undefined) {
        passiveAsks.delete(tokenId);
        orderIdToToken.delete(stale.orderId);
      }
      phase1FailureCount.delete(tokenId);
      phase1AlertSent.delete(tokenId);
      phase1ParkedNotified.delete(tokenId);
      orderbookFetchFailureCount.delete(tokenId);
      orderbookFetchAlertSent.delete(tokenId);
      phase2Streak.delete(tokenId);
      escalated.delete(tokenId);
    }

    const ledger = positionLedger.get(tokenId);
    if (ledger === undefined) return;
    ledger.dumpedSize += event.size;
    ledger.dumpedUsdc += event.size * event.dumpPrice;

    // Position drained if the bot's state no longer tracks this token (the
    // reducer dropped it below dust). We also double-check by comparing
    // opened vs. dumped — if we've dumped >= opened, the unwind is done.
    const drained = !stillOpenAfterDump || ledger.dumpedSize >= ledger.openedSize - 1e-9;
    if (!drained) return;

    // Completion telegram: realized P&L on this drain. Matches the compact
    // shape of the Fill/Dump messages from event-notifier.ts — one summary
    // line instead of a multi-line payload the operator has to parse.
    const realizedUsdc = ledger.dumpedUsdc - ledger.openedSize * ledger.avgFillPrice;
    const realizedPct =
      ledger.avgFillPrice > 0
        ? realizedUsdc / (ledger.openedSize * ledger.avgFillPrice)
        : 0;
    const outcomeEmoji = realizedUsdc >= 0 ? "🟢" : "🔴";
    const signSymbol = realizedUsdc >= 0 ? "+" : "-";
    const avgDumpPrice =
      ledger.dumpedSize > 0 ? ledger.dumpedUsdc / ledger.dumpedSize : ledger.avgFillPrice;
    const mcComplete = store.getState().marketConfigs[ledger.marketId];
    const sideComplete = sideOf(mcComplete, tokenId);
    const titleComplete = marketLink(
      mcComplete?.title ?? ledger.marketId,
      mcComplete?.eventSlug,
    );
    const tickComplete = mcComplete?.tickSize ?? 0.01;
    void notifier.notify(
      `${outcomeEmoji} <b>Unwind complete</b>\n` +
        `${titleComplete}\n` +
        `${ledger.openedSize.toFixed(2)} ${sideComplete} @ $${formatPriceForTick(ledger.avgFillPrice, tickComplete)} → $${formatPriceForTick(avgDumpPrice, tickComplete)} avg = ` +
        `<b>${signSymbol}$${Math.abs(realizedUsdc).toFixed(2)}</b> ` +
        `(${signSymbol}${Math.abs(realizedPct * 100).toFixed(2)}%)`,
    );

    positionLedger.delete(tokenId);
    phase1StartNotified.delete(tokenId);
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

    // FAK awaiting WS CONFIRMED — don't retry until the fill-handler shrinks
    // state.openPositions. Auto-expires after FAK_CONFIRMATION_TIMEOUT_MS so
    // a missed WS event can't permanently freeze the position.
    const fakSubmittedAt = fakAwaitingConfirmation.get(tokenId);
    if (fakSubmittedAt !== undefined) {
      const elapsed = Date.now() - fakSubmittedAt;
      if (elapsed < FAK_CONFIRMATION_TIMEOUT_MS) {
        log.debug(
          { tokenId, marketId, elapsedMs: elapsed },
          "Unwind: skipping — FAK awaiting WS confirmation",
        );
        return;
      }
      log.warn(
        { tokenId, marketId, elapsedMs: elapsed },
        "Unwind: FAK confirmation wait timed out — dropping cooldown and retrying",
      );
      fakAwaitingConfirmation.delete(tokenId);
    }

    if (size <= 0) return;

    // Grid-align size to the CLOB maker-accuracy rules (see floorDumpSize).
    const dumpSize = floorDumpSize(size, tickSize);
    if (dumpSize <= 0) {
      log.info(
        { tokenId, marketId, size, dumpSize, tickSize },
        "Unwind: floored dump size is zero — nothing to sell",
      );
      return;
    }
    // `minimum_order_size` on Polymarket constrains MAKER orders only —
    // taker (FAK) orders are not subject to it. So Phase 1 (passive ASK,
    // a maker) cannot proceed when the position is below the minimum,
    // but Phase 2 (FAK, a taker) can. Below-minimum positions therefore
    // skip Phase 1 entirely and route straight to Phase 2 — the safety
    // floor still applies, so we still refuse to dump at catastrophic
    // prices, we just stop holding sub-minimum dust forever waiting for
    // a Phase-1 path that's structurally unreachable.
    const subMinimumForceFak = dumpSize < minOrderSize;

    // ── Fetch live orderbook ────────────────────────────────────────
    let bids: ReadonlyArray<OrderbookLevel>;
    let asks: ReadonlyArray<OrderbookLevel>;
    try {
      const book = await clobAdapter.getOrderbook(tokenId);
      bids = book.bids;
      asks = book.asks;
      // Reset the streak — book is healthy again. Closes the loop on the
      // alert: if a follow-up failure stretches into a new streak, the
      // operator hears about it again.
      orderbookFetchFailureCount.delete(tokenId);
      orderbookFetchAlertSent.delete(tokenId);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      const count = (orderbookFetchFailureCount.get(tokenId) ?? 0) + 1;
      orderbookFetchFailureCount.set(tokenId, count);
      log.error(
        { tokenId, marketId, consecutiveFailures: count, err: msg },
        "Unwind: failed to fetch orderbook",
      );
      // Compact format mirroring `🛑 FAK triggered` / `🚨 Unwind stuck`:
      // title link + one-line summary + truncated error. Verbose payload
      // (stack, full URL) lives in the structured log line above.
      if (count >= ALERT_AFTER_FAILURES && !orderbookFetchAlertSent.has(tokenId)) {
        orderbookFetchAlertSent.add(tokenId);
        const mc = store.getState().marketConfigs[marketId as MarketId];
        const sideLabel = sideOf(mc, tokenId);
        const title = marketLink(mc?.title ?? shortMarketId(marketId), mc?.eventSlug);
        const tickSize = mc?.tickSize ?? 0.01;
        const ERR_MAX = 180;
        const shortErr = msg.length > ERR_MAX ? `${msg.slice(0, ERR_MAX)}…` : msg;
        void notifier.notify(
          `⚠️ <b>Unwind stuck</b> — orderbook unreachable ${count.toString()}×\n` +
            `${title}\n` +
            `SELL ${size.toFixed(2)} ${sideLabel} (entry $${formatPriceForTick(avgFillPrice, tickSize)})\n` +
            shortErr,
        );
      }
      return;
    }

    // ── Decide Phase 1 vs Phase 2 ───────────────────────────────────
    // Depth-aware stop-loss: walk the bid book for dumpSize tokens and compare
    // the volume-weighted avg clearing price against the floor. Comparing
    // bestBid alone is optimistic when the top of the book is thin — a
    // 100-token bestBid followed by deeper levels at worse prices drags the
    // real execution avg below bestBid. See pure/unwind-price.ts.
    const { panic, floor: panicFloor, walkedAvg, allFilled: walkFilled } =
      computePanicTrigger(bids, dumpSize, avgFillPrice, stopLossThreshold);
    // Decide whether we've entered the pre-event FAK window.
    //
    //   If market has an eventStartTime:
    //     timedOut ⇔ now >= eventStart − preEventFakBufferMs
    //
    //   If eventStartTime is null (shouldn't happen for LP markets, but we
    //   don't want to hold indefinitely):
    //     timedOut ⇔ now − firstFilledAt >= fallbackAbsoluteTimeoutMs
    //
    // This replaces the fixed 90-minute Phase-1 cap. Two wins:
    //   1. A position opened with 30 minutes till event start gets FAK'd
    //      immediately instead of waiting out a stale 90-minute budget.
    //   2. A position opened with 10 hours till event start keeps trying
    //      passive for ~2 extra hours than the old 90-minute default.
    //
    // The marketConfig is read from state fresh each tick — reconciler seeds
    // it at startup for FILL_TRIPPED positions, and live fills always have
    // it present because the fill came from the same config.
    const marketConfig = store.getState().marketConfigs[marketId];
    const eventStartTime = marketConfig?.eventStartTime ?? null;
    const now = Date.now();
    let timedOut = false;
    let timeoutReason: "pre_event" | "fallback" | "disabled" | "none" = "none";
    if (passiveDisabled) {
      timedOut = true;
      timeoutReason = "disabled";
    } else if (eventStartTime !== null) {
      const eventStartMs = new Date(eventStartTime).getTime();
      // Reject NaN defensively — malformed date strings shouldn't crash
      // the tick loop.
      if (Number.isFinite(eventStartMs) && now >= eventStartMs - preEventFakBufferMs) {
        timedOut = true;
        timeoutReason = "pre_event";
      }
    } else {
      const elapsed = now - firstFilledAt.getTime();
      if (elapsed >= fallbackAbsoluteTimeoutMs) {
        timedOut = true;
        timeoutReason = "fallback";
      }
    }
    const escalatedByEvent = escalated.has(tokenId);

    if (panic || timedOut || escalatedByEvent || subMinimumForceFak) {
      // Phase-2 throttle: skip silently while the streak's exponential
      // backoff window is still active. Without this gate a stuck FAK
      // (e.g. balance:0 because state.openPositions is wrong) would
      // re-fire every 5s — both a FAK telegram AND an Unwind-failed
      // telegram per attempt — and produce hundreds of messages.
      if (isFakBackoffActive(tokenId)) {
        log.debug(
          { tokenId, marketId, nextAttemptAt: phase2Streak.get(tokenId)?.nextAttemptAt },
          "Unwind Phase 2: skipping — backoff window still active",
        );
        return;
      }
      // Drop the escalation flag now that we're acting on it — if the FAK
      // partially fills, the next tick re-checks triggers from scratch.
      escalated.delete(tokenId);
      if (subMinimumForceFak) {
        log.info(
          { tokenId, marketId, dumpSize, minOrderSize },
          "Unwind: position below maker-order minimum — forcing Phase 2 FAK",
        );
      }
      await runPhase2Fak(position, bids, dumpSize, {
        panic, timedOut, escalatedByEvent,
        subMinimumForceFak,
        timeoutReason,
        panicFloor,
        walkedAvg,
        walkFilled,
      });
      return;
    }

    await runPhase1Passive(position, bids, asks, dumpSize);
  }

  // ─── Phase 1: passive ASK ───────────────────────────────────────────

  async function runPhase1Passive(
    position: OpenPosition,
    bids: ReadonlyArray<OrderbookLevel>,
    asks: ReadonlyArray<OrderbookLevel>,
    dumpSize: number,
  ): Promise<void> {
    const { tokenId, marketId, avgFillPrice, negRisk, makerFeeRate, tickSize } = position;

    if (asks.length === 0) {
      log.debug({ tokenId, marketId }, "Unwind Phase 1: empty ask side — waiting next tick");
      return;
    }

    // ── Defensive: corrupted position state ─────────────────────────
    // The safety-floor guard below is `avgFillPrice * (1 − sl − ms)`.
    // If avgFillPrice is 0 or non-finite (corrupted state, division
    // bug, etc.) the floor would degrade to 0 / NaN and `desiredPrice
    // < safetyFloor` would silently be `false`, re-opening the
    // catastrophic-dump hole the floor exists to close. Bail out
    // explicitly so the failure mode surfaces in logs and the next
    // tick re-evaluates.
    if (!(avgFillPrice > 0) || !Number.isFinite(avgFillPrice)) {
      log.error(
        { tokenId, marketId, avgFillPrice },
        "Unwind Phase 1: invalid avgFillPrice — refusing to place (defensive guard)",
      );
      await cancelTrackedPassiveAsk(tokenId);
      return;
    }

    // Target price delegated to `computePassivePrice` (pure helper):
    //   price = max(bestAsk − tick, bestBid + tick, tickSize), ceil to grid.
    //
    // See `pure/unwind-price.ts` for the full rationale. Summary: tick-improve
    // on bestAsk when the spread is wider than one tick, else join the bestAsk
    // queue.
    const priceResult = computePassivePrice(bids, asks, tickSize);
    if (!priceResult.ok) {
      log.warn(
        { tokenId, marketId, bestAsk: asks[0]?.price, bestBid: bids[0]?.price, tickSize, reason: priceResult.reason },
        "Unwind Phase 1: price target unavailable — skipping this tick",
      );
      return;
    }
    const desiredPrice = priceResult.price;
    const bestAsk = asks[0]!.price;

    // ── Safety-floor guard ────────────────────────────────────────
    // INVARIANT: Phase-1 refuses to place a passive ASK below the same
    // safety floor that bounds Phase-2 FAK fills:
    //   floor = avgFillPrice × (1 − stopLossThreshold − maxDumpSlippage)
    //
    // The historical contract was that `computePanicTrigger` would
    // catch any adverse move and ESCALATE to Phase-2 FAK at the floor
    // before Phase-1 could dump at catastrophic prices. That contract
    // has a hole: the panic check returns `false` when `matchedSize:0`
    // (empty bid book), so a market where buy-side liquidity has
    // evaporated — exactly the scenario where Phase-1 is most
    // dangerous — produces no panic. The MicroStrategy 2026/12/31
    // BTC-sale market crashed from $0.46 NO down through $0.04 NO with
    // nothing on the bid side; Phase-1 silently re-quoted at every
    // level following bestAsk down (postOnly ASKs at 0.08 → 0.06 →
    // 0.04 → 0.03 → 0.02 → 0.01) and got hit at $0.04 / $0.01 by
    // external takers MARKET BUYing through our resting ASK.
    //
    // Stopping here keeps the position parked: no resting ASK below
    // the floor means takers can't fill against us at catastrophic
    // prices. The position waits for one of three exits:
    //   • bid book refills above floor → panic fires → Phase-2 FAK
    //   • bestAsk recovers above floor → Phase-1 places again
    //   • pre-event timeout / market-removed → forced Phase-2 FAK
    //
    // Phase-2 FAK at the same floor on a hostile book just fills 0
    // (matching engine refuses bids below limit), so this guard
    // doesn't change Phase-2 behaviour — it just removes the silent
    // Phase-1 dump path.
    //
    // Comparison uses the RAW floor (not ceil-to-tick'd). The
    // operator-displayed value is the snapped floor for readability —
    // when desiredPrice is e.g. $0.42 and rawFloor is $0.4288, the
    // log shows "floor $0.43 (snapped)" which matches what Phase-2
    // FAK would sign at, so both phases are visibly aligned on the
    // same tick-grid floor.
    const safetyFloor = avgFillPrice * (1 - stopLossThreshold - maxDumpSlippage);
    if (!Number.isFinite(safetyFloor)) {
      log.error(
        { tokenId, marketId, avgFillPrice, stopLossThreshold, maxDumpSlippage, safetyFloor },
        "Unwind Phase 1: non-finite safety floor — refusing to place (defensive guard)",
      );
      await cancelTrackedPassiveAsk(tokenId);
      return;
    }
    if (desiredPrice < safetyFloor) {
      // Take the in-flight slot BEFORE awaiting the cancel, so a
      // concurrent tick can't enter the same refuse path and double-
      // cancel the same orderId. We hold it across the cancel call
      // and release before returning. Mirrors the placement-path
      // pattern below (line ~792).
      inFlightPassive.add(tokenId);
      try {
        const snappedFloor = ceilToTick(safetyFloor, tickSize);
        log.info(
          {
            tokenId,
            marketId,
            desiredPrice: desiredPrice.toFixed(4),
            safetyFloor: safetyFloor.toFixed(4),
            snappedFloor: snappedFloor.toFixed(4),
            bestAsk: bestAsk.toFixed(4),
            bestBid: bids[0]?.price?.toFixed(4) ?? "—",
            avgFillPrice: avgFillPrice.toFixed(4),
          },
          "Unwind Phase 1: bestAsk−tick below safety floor — skipping placement",
        );
        // Operator alert: panic check returned false (typically because
        // the bid book is empty), so the FAK-triggered telegram never
        // fired; without this notification the operator has no signal
        // that the position is parked. One-shot per parking streak —
        // recordPhase1Success below clears the flag when Phase-1 places
        // again, and the position-resolved cleanup clears it on full
        // unwind.
        if (!phase1ParkedNotified.has(tokenId)) {
          phase1ParkedNotified.add(tokenId);
          const mc = store.getState().marketConfigs[marketId as MarketId];
          const sideLabel = sideOf(mc, tokenId);
          const titleParked = marketLink(mc?.title ?? shortMarketId(marketId), mc?.eventSlug);
          void notifier.notify(
            `⏸️ <b>Phase-1 parked</b> — book below safety floor\n` +
              `${titleParked}\n` +
              `${sideLabel} ${dumpSize.toFixed(2)} · entry $${formatPriceForTick(avgFillPrice, tickSize)} ` +
              `· bestAsk $${formatPriceForTick(bestAsk, tickSize)} · floor $${formatPriceForTick(snappedFloor, tickSize)}\n` +
              `Resumes when bestAsk recovers above floor or panic fires (bid book refills).`,
          );
        }
        // Cancel any stale passive ASK still resting from a previous tick
        // when the book was friendlier. Leaving it on a now-hostile book
        // would re-create the dump-through-the-crash failure mode.
        await cancelTrackedPassiveAsk(tokenId);
      } finally {
        inFlightPassive.delete(tokenId);
      }
      return;
    }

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
          // Cancel failure counts against the streak but we still proceed
          // to sign + post. A 404-equivalent cancel means the order may
          // already be gone (CLOB/WS race); a real error means the book
          // still has a stale SELL, which the bot will self-heal once the
          // next POST succeeds (the exchange rejects duplicate orders).
          recordPhase1Failure(tokenId, marketId, "cancel", dumpSize, existing.price, err);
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
        recordPhase1Failure(tokenId, marketId, "sign", dumpSize, desiredPrice, err);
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
        recordPhase1Failure(tokenId, marketId, "post", dumpSize, desiredPrice, err);
        return;
      }

      const now = new Date();
      // Successful post — clear the stuck-state counter. If a prior
      // streak crossed the alert threshold, this also re-arms the
      // alerter so a future streak will fire a fresh notification.
      recordPhase1Success(tokenId);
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

      // Lifecycle telegram — first passive post for this position only.
      // Reposts during reprice stay silent (would flood the channel). Shape
      // matches the Fill/Dump messages: title + one-line summary.
      if (!phase1StartNotified.has(tokenId)) {
        phase1StartNotified.add(tokenId);
        const impliedPnlPct =
          avgFillPrice > 0 ? (desiredPrice - avgFillPrice) / avgFillPrice : 0;
        const sign = impliedPnlPct >= 0 ? "+" : "-";
        // YES vs NO — handy for operators when two-sided quoting means
        // either leg can trip. Derived from marketConfigs, not the
        // position itself, because OpenPosition only carries tokenId.
        const mc = store.getState().marketConfigs[marketId];
        const sideLabel = sideOf(mc, tokenId);
        const title = marketLink(mc?.title ?? shortMarketId(marketId), mc?.eventSlug);
        void notifier.notify(
          `📤 <b>Unwind started</b>\n` +
            `${title}\n` +
            `SELL ${dumpSize.toFixed(2)} ${sideLabel} @ $${formatPriceForTick(desiredPrice, tickSize)} ` +
            `(entry $${formatPriceForTick(avgFillPrice, tickSize)}) → ` +
            `<b>${sign}${Math.abs(impliedPnlPct * 100).toFixed(2)}%</b>`,
        );
      }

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

  // ─── Helpers shared by Phase 1 / Phase 2 ────────────────────────────

  /**
   * Cancel any tracked passive ASK for `tokenId` and clear local state.
   * Emits `order:cancelled` with reason `unwind_repost` for the audit
   * trail. Cancel-API failure is logged but not thrown — the bot's
   * top-level cancelAll on shutdown is the safety net for any orphan.
   */
  async function cancelTrackedPassiveAsk(tokenId: TokenId): Promise<void> {
    const existing = passiveAsks.get(tokenId);
    if (existing === undefined) return;
    let cancelledOk = false;
    try {
      await clobAdapter.cancelOrder(existing.orderId);
      cancelledOk = true;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log.warn(
        { orderId: existing.orderId, tokenId, err: msg },
        "Unwind: cancel of passive ASK failed — proceeding",
      );
    }
    if (cancelledOk) {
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

  /**
   * REMOVED — historical comment for context.
   *
   * `maintainStuckFakFallbackPassive` used to post a passive ASK at the
   * deepest valid in-zone price when Phase 2's FAK was refused by the
   * slippage cap. That fallback was retired because in deep spikes the
   * passive ended up filling well below the safety floor it was meant
   * to protect (the zone-edge floats with the current mid; in a flash
   * crash the mid drops far below fillPrice × (1 − stopLoss) and the
   * passive lands deep in the loss). Stop-loss now FAKs unconditionally
   * at the slippage floor every tick — fills cleanly when the book has
   * any qualifying bid, fills 0 (and retries next tick) when it doesn't.
   * Forced exits (pre-event timeout, market-removed, shutdown) bypass
   * the floor entirely and FAK at any available bid.
   */
  // ─── Phase 2: FAK fallback ──────────────────────────────────────────

  async function runPhase2Fak(
    position: OpenPosition,
    bids: ReadonlyArray<OrderbookLevel>,
    dumpSize: number,
    triggers: {
      panic: boolean;
      timedOut: boolean;
      escalatedByEvent: boolean;
      /**
       * True iff the position size is below the maker-order minimum.
       * Sub-min positions can't post passive orders (maker-only
       * constraint), so we always exit them via Phase-2 FAK at the
       * safety floor — never via Phase 1.
       */
      subMinimumForceFak: boolean;
      /** Why the timeout fired ("none" if it didn't). */
      timeoutReason: "pre_event" | "fallback" | "disabled" | "none";
      /** Stop-loss floor at trigger time (fillPrice × (1 − threshold)). */
      panicFloor: number;
      /** Walked avg clearing price for a full-size FAK, if the book had bids. */
      walkedAvg: number | undefined;
      /** Whether the walked book could fully absorb the position. */
      walkFilled: boolean;
    },
  ): Promise<void> {
    const { tokenId, marketId, size, avgFillPrice, negRisk, makerFeeRate, tickSize } = position;

    inFlightFaks.add(tokenId);
    try {
      // ── Price selection ──────────────────────────────────────────
      // INVARIANT: realized clearing price never drops below
      //   `avgFillPrice × (1 − stopLossThreshold − maxDumpSlippage)`,
      // regardless of which Phase-2 trigger fired. The FAK is signed at
      // exactly that floor across all four paths (panic, pre-event
      // timer, fallback timeout, market-removed) — the exchange refuses
      // to match any bid below the SELL's limit, so on a hostile book
      // the FAK fills 0 and the engine retries next tick.
      //
      // We used to refuse the FAK pre-flight when bestBid was below
      // floor and post a passive ASK at the rewards-zone edge as a
      // fallback. That fallback caught fills at the zone edge — which
      // floats with the current mid — meaning in deep spikes the
      // passive lined up well *below* the safety floor and crystallised
      // worse losses than the floor was meant to permit. The fallback
      // is gone; the floor itself is the only guarantee, and it holds
      // strictly because the matching engine enforces the FAK limit.
      //
      // The catastrophic `SELL N tokens @ $0.01` sweep remains
      // structurally impossible — the floor never drops to 0.
      const floor = avgFillPrice * (1 - stopLossThreshold - maxDumpSlippage);
      const bestBid = bids[0]?.price;
      if (bestBid === undefined) {
        log.info(
          { tokenId, marketId, avgFillPrice, floor, size, triggers },
          "Unwind Phase 2: skipping this tick — bid book empty",
        );
        return;
      }

      // Cancel any Phase-1 passive ASK still resting so the FAK doesn't
      // race against our own inventory reserved on the book.
      await cancelTrackedPassiveAsk(tokenId);

      // Snap the floor up to the nearest tick — the FAK limit must land
      // on the exchange grid, and rounding up rather than down avoids
      // leaving a sub-tick gap where the order would refuse a bid that
      // is mathematically above the unsnapped floor.
      const dumpPrice = ceilToTick(floor, tickSize);

      log.info(
        {
          tokenId,
          marketId,
          size,
          dumpSize,
          dumpPrice,
          bestBid,
          floor,
          avgFillPrice,
          triggers,
        },
        "Unwind Phase 2: signing FAK SELL",
      );

      // Lifecycle telegram — gated by the Phase-2 streak so we fire ONCE
      // per streak. Subsequent failed attempts within the same streak stay
      // silent (operator already knows about the situation; the streak
      // give-up alert below is the next signal).
      const primaryReason: string = triggers.escalatedByEvent
        ? "market_removed"
        : triggers.panic
          ? "stop_loss"
          : triggers.timeoutReason !== "none"
            ? triggers.timeoutReason // "pre_event" / "fallback" / "disabled"
            : "unknown";
      const reasonEmoji =
        primaryReason === "stop_loss" ? "🛑"
        : primaryReason === "pre_event" ? "⏱️"
        : primaryReason === "market_removed" ? "🪦"
        : "⚠️";
      const expectedNet = dumpPrice * dumpSize;
      const costVsEntry = avgFillPrice * dumpSize - expectedNet;
      const costPct = avgFillPrice > 0 ? costVsEntry / (avgFillPrice * dumpSize) : 0;
      const mcFak = store.getState().marketConfigs[marketId];
      const sideFak = sideOf(mcFak, tokenId);
      const titleFak = marketLink(mcFak?.title ?? shortMarketId(marketId), mcFak?.eventSlug);
      const fakSignCost = costVsEntry >= 0 ? "-" : "+"; // cost is positive ⇒ loss
      // Extra context line only surfaces when the stop-loss trigger
      // carries enough information to be worth showing — the walked-
      // average vs. the panic floor and whether the walk could fully
      // fill at all. Drop it entirely on the timeout paths so the
      // message stays two lines for the most common case. No leading
      // emoji here — the header already carries the reason icon.
      const extra = triggers.panic && triggers.walkedAvg !== undefined
        ? `Walked avg $${formatPriceForTick(triggers.walkedAvg, tickSize)} &lt; floor $${formatPriceForTick(triggers.panicFloor, tickSize)}` +
          (triggers.walkFilled ? "" : " · book shallow")
        : "";
      const streak = getOrCreatePhase2Streak(tokenId);
      if (!streak.triggerAlerted) {
        streak.triggerAlerted = true;
        void notifier.notify(
          `${reasonEmoji} <b>FAK triggered</b> — ${primaryReason}\n` +
            `${titleFak}\n` +
            `SELL ${dumpSize.toFixed(2)} ${sideFak} @ $${formatPriceForTick(dumpPrice, tickSize)} ` +
            `(entry $${formatPriceForTick(avgFillPrice, tickSize)}) = ` +
            `<b>${fakSignCost}$${Math.abs(costVsEntry).toFixed(2)}</b> ` +
            `(${fakSignCost}${Math.abs(costPct * 100).toFixed(2)}%)` +
            (extra !== "" ? `\n${extra}` : ""),
        );
      }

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
        recordFakFailureAndMaybeAlert(tokenId, marketId, "signing error", size, msg);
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
        // Polymarket's "no qualifying bids ≥ FAK limit" response is an
        // HTTP 400 with the message "no orders found to match with FAK
        // order. FAK orders are partially filled or killed if no match
        // is found." This is the EXPECTED outcome on every retry tick
        // when the bid book is below our safety floor — the matching
        // engine refusing the fill is exactly what protects us. Treat
        // it as a silent no-fill (don't increment the failure streak,
        // don't escalate to a "manual intervention" alert). The engine
        // will retry next tick automatically.
        const isNoMatch =
          msg.includes("no orders found to match with FAK order") ||
          msg.includes("FAK orders are partially filled or killed if no match is found");
        if (isNoMatch) {
          log.info(
            { tokenId, marketId, dumpPrice, bestBid, floor },
            "Unwind Phase 2: FAK had no qualifying bids — will retry next tick",
          );
          return;
        }
        log.error({ tokenId, marketId, err: msg }, "Unwind Phase 2: HTTP error posting dump FAK");
        recordFakFailureAndMaybeAlert(tokenId, marketId, "HTTP error posting FAK", size, msg);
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
        "Unwind Phase 2: FAK matched — awaiting WS MINED to shrink position",
      );

      // Tell the fill-handler about this taker order so its `placedOrders`
      // map can recognise the WS event when MINED arrives. Without this, the
      // fill-handler would fall into the external-trade branch and the dump
      // wouldn't get its accurate maker-orders weighted-average price (the
      // exact gap that made the old dump-detection path unreliable).
      bus.emit("order:placed", {
        orderId: response.orderId as OrderId,
        marketId,
        tokenId,
        side: "SELL",
        price: dumpPrice,
        size: dumpSize,
        layer: 0,
        timestamp: new Date(),
      });

      // Park the position so the next unwind tick skips it; fill-handler's
      // position:dumped (driven by WS MINED) clears the entry. No optimistic
      // emission — WS is the single source of truth for fills.
      fakAwaitingConfirmation.set(tokenId, Date.now());

      // Phase-2 FAK reached the chain — reset the streak gate so a future
      // failure starts the alert sequence from scratch.
      recordFakSuccess(tokenId);
    } finally {
      inFlightFaks.delete(tokenId);
    }
  }

  /**
   * Snapshot of orderIds the unwind engine currently believes are
   * resting on Polymarket. Includes:
   *   • Tracked Phase-1 passive ASKs.
   *
   * Excludes:
   *   • In-flight FAK takers — those are taker orders, not resting; they
   *     don't appear in `getOpenOrders` and the orphan reconciler
   *     wouldn't see them anyway.
   *
   * Used by the periodic orphan-order reconciler in `core/reconciler.ts`
   * to build the union of all bot-tracked orderIds before diffing
   * against Polymarket's `getOpenOrders` truth.
   */
  function getTrackedPassiveAskIds(): ReadonlySet<string> {
    const ids = new Set<string>();
    for (const ask of passiveAsks.values()) {
      ids.add(ask.orderId);
    }
    return ids;
  }

  return {
    getTrackedPassiveAskIds,
    async start(): Promise<void> {
      bus.on("market:removed", onMarketRemoved);
      bus.on("order:cancelled", onOrderCancelled);
      bus.on("position:opened", onPositionOpened);
      bus.on("position:dumped", onPositionDumped);

      timer = setInterval(() => {
        void tick().catch((err: unknown) => {
          log.error(
            { err: err instanceof Error ? err.message : String(err) },
            "Unwind: unexpected error in tick loop",
          );
        });
      }, intervalMs);
      log.info(
        {
          intervalMs,
          stopLossThreshold,
          maxDumpSlippage,
          preEventFakBufferMs,
          fallbackAbsoluteTimeoutMs,
          passiveDisabled,
        },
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
      bus.removeListener("position:opened", onPositionOpened);
      bus.removeListener("position:dumped", onPositionDumped);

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
      fakAwaitingConfirmation.clear();
      escalated.clear();
      passiveAsks.clear();
      orderIdToToken.clear();
      phase1FailureCount.clear();
      phase1AlertSent.clear();
      phase1StartNotified.clear();
      phase1ParkedNotified.clear();
      orderbookFetchFailureCount.clear();
      orderbookFetchAlertSent.clear();
      phase2Streak.clear();
      positionLedger.clear();
      log.info({}, "Unwind engine stopped");
    },
  };
}
