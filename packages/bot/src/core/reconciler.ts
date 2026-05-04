import type { BotState, MarketState } from "../domain/state";
import type { LpMarketConfig } from "../domain/config";
import type { HttpClobAdapter } from "../adapters/http-clob";
import type { ChainAdapter } from "../adapters/chain";
import type { LogAdapter } from "../domain/log";
import type { DbAdapter } from "../adapters/db";
import { initialMarketState } from "../domain/state";

// ─── Dependencies ─────────────────────────────────────────────────

export type ReconcilerDeps = {
  clob: HttpClobAdapter;
  /** Chain adapter — optional in LP bot (used only for balance seeding). */
  chain?: ChainAdapter;
  db: DbAdapter;
  log: LogAdapter;
  /** Kept for API compatibility — no longer used (all markets are disabled). */
  maxActiveMarkets: number;
};

// ─── Reconciler ───────────────────────────────────────────────────

/**
 * LP Bot Reconciler — clean-slate startup for ACTIVE markets, preservation
 * for FILL_TRIPPED markets with inventory.
 *
 * Strategy:
 *   • ACTIVE / ELIGIBLE markets: wiped — the reward scanner rebuilds from
 *     scratch on its first poll (~1–2 s after engines start). Prevents
 *     ghost markets in the cockpit and makes config changes take effect
 *     immediately.
 *   • FILL_TRIPPED markets with a non-zero open position: preserved. The
 *     bot still holds tokens from the fill on-chain; the unwind engine
 *     must resume draining them across the restart boundary. Wiping here
 *     would orphan the position (unwind tick reads state.openPositions,
 *     which would be empty).
 *
 * Steps:
 *   1. Cancel any stale CLOB orders (LP quotes AND old unwind passives).
 *      The unwind engine will re-post its passive SELL from a clean
 *      state on the next tick.
 *   2. Disable all non-FILL_TRIPPED market_configs rows.
 *   3. Rebuild `openPositions` from position_opened − position_dumped
 *      events so every still-open position is tracked in-memory.
 *   4. Seed `state.markets` with phase=FILL_TRIPPED for those positions
 *      so downstream consumers (cockpit, unwind) see the right phase.
 *   5. Return the populated state — the reward scanner will add the
 *      ACTIVE set on top during its first scan.
 *
 * On first run (no persisted state), every step is a graceful no-op.
 */
export async function reconcile(
  { clob, db, log }: ReconcilerDeps,
): Promise<{ state: BotState; markets: Record<string, LpMarketConfig> }> {
  log.info({}, "Starting LP bot reconciliation...");

  // ── 1. Cancel any stale CLOB orders (crash recovery) ─────────────
  // Verify-and-retry loop. The single cancelAll() call we used to run here
  // has been observed in production to leave orders live on Polymarket
  // (the Detroit Tigers AL Central incident — 4 orphans across two
  // restarts). Root cause is unclear (transient gateway race, partial
  // batch on Polymarket's side, /cancel-all silently dropping IDs) and
  // probably unfixable on our end. Defending in depth instead:
  //
  //   1. Fetch open orders.
  //   2. If any: try to cancel — first attempt uses cancelAll (single
  //      batch call), subsequent attempts use cancelOrders with the
  //      explicit list of survivors so we surface non-cancellable
  //      individual IDs instead of letting them hide in a batch.
  //   3. Re-fetch open orders. Repeat up to MAX_RETRY.
  //   4. If anything is STILL live after the retry budget, log error
  //      with the offending IDs so the operator can manually cancel.
  //
  // Each cancelled order is persisted to `order_cancelled_events` with
  // reason="boot_reconcile" so the DB audit trail records what got
  // cleaned up across the restart boundary (the previous version
  // cancelled silently — that gap is what made the Detroit Tigers
  // incident hard to diagnose).
  //
  // Note on unwind passives: cancelling every open order here also clears
  // any in-flight passive SELL from the previous session. That's intentional
  // — the unwind engine will re-post on the next tick once openPositions is
  // rehydrated below, starting from a known-clean book state.
  const MAX_RETRY = 3;
  let totalCancelled = 0;
  let lastSeen: ReadonlyArray<Awaited<ReturnType<typeof clob.getOpenOrders>>[number]> = [];
  for (let attempt = 1; attempt <= MAX_RETRY; attempt++) {
    const openOrders = await clob.getOpenOrders();
    lastSeen = openOrders;
    if (openOrders.length === 0) {
      if (attempt === 1) {
        log.info({}, "Reconciler: no stale open orders");
      } else {
        log.info(
          { attempts: attempt - 1, totalCancelled },
          "Reconciler: stale orders cancelled cleanly after retry",
        );
      }
      break;
    }

    log.warn(
      {
        attempt,
        count: openOrders.length,
        orderIds: openOrders.map((o) => o.id),
      },
      attempt === 1
        ? "Reconciler: found stale open orders from previous session — cancelling"
        : "Reconciler: stale orders still live after previous attempt — retrying",
    );

    try {
      // Attempt 1: cancelAll (single broad call, fastest if it works).
      // Attempt 2+: cancelOrders by explicit ID list so the next
      // verification round can identify which specific orders are
      // refusing to cancel (vs. being silently dropped from a batch).
      const result = attempt === 1
        ? await clob.cancelAll()
        : await clob.cancelOrders(openOrders.map((o) => o.id));

      // Persist each confirmed cancellation with reason="boot_reconcile".
      const now = new Date();
      for (const orderId of result.cancelled) {
        const order = openOrders.find((o) => o.id === orderId);
        if (order !== undefined) {
          await db.insertOrderCancelledEvent({
            orderId,
            marketId: order.market,
            reason: "boot_reconcile",
            timestamp: now,
          });
        }
      }
      totalCancelled += result.cancelled.length;

      const unconfirmed = openOrders.length - result.cancelled.length - result.failed.length;
      log.info(
        {
          attempt,
          found: openOrders.length,
          cancelled: result.cancelled.length,
          failed: result.failed.length,
          unconfirmed,
        },
        `Reconciler: attempt ${attempt.toString()} cancelled ${result.cancelled.length.toString()} of ${openOrders.length.toString()} orders`,
      );
    } catch (err: unknown) {
      log.error(
        { error: err, attempt },
        "Reconciler: cancel call threw — will retry on next attempt",
      );
    }
  }

  // ── Final verification — anything still alive is a true orphan ───
  // We've exhausted the retry budget (or short-circuited above on a
  // clean attempt). One last fetch confirms whether we actually got
  // everything; survivors here cannot be cleaned up automatically and
  // require operator attention.
  if (lastSeen.length > 0) {
    // Re-fetch only if the last attempt actually ran a cancel call,
    // otherwise lastSeen is already authoritative.
    const finalCheck = await clob.getOpenOrders();
    if (finalCheck.length > 0) {
      log.error(
        {
          attempts: MAX_RETRY,
          totalCancelled,
          orphanCount: finalCheck.length,
          orphans: finalCheck.map((o) => ({
            orderId: o.id,
            marketId: o.market,
            side: o.side,
            price: o.price,
            size: o.originalSize,
          })),
        },
        "Reconciler: orders STILL live after retry budget exhausted — manual Polymarket cancellation required",
      );
    }
  }

  // ── 2. Disable all non-FILL_TRIPPED market_configs rows ──────────
  // The reward scanner will re-add its current desired set on the first
  // scan. FILL_TRIPPED rows are intentionally preserved so the unwind
  // engine and cockpit can continue to track the open position.
  await db.disableAllMarkets();
  log.info(
    {},
    "Reconciler: ACTIVE/ELIGIBLE markets disabled — scanner will repopulate (FILL_TRIPPED preserved)",
  );

  // ── 3. Rehydrate open positions from the event log ───────────────
  // `state.openPositions` is in-memory only. Rebuild it from
  // position_opened − position_dumped events so the unwind engine can
  // pick up where it left off. Without this, the unwind tick sees 0
  // positions and exits early, silently orphaning inventory.
  const openPositionsList = await db.loadOpenPositionsFromEvents();
  const openPositions: Record<string, (typeof openPositionsList)[number]> = {};
  for (const p of openPositionsList) {
    openPositions[p.tokenId] = p;
  }
  if (openPositionsList.length > 0) {
    log.warn(
      {
        count: openPositionsList.length,
        tokens: openPositionsList.map((p) => ({
          tokenId: p.tokenId,
          marketId: p.marketId,
          size: p.size,
          avgFillPrice: p.avgFillPrice,
        })),
      },
      "Reconciler: rehydrated open positions from events — unwind engine will resume draining",
    );
  } else {
    log.info({}, "Reconciler: no open positions to rehydrate");
  }

  // ── 4. Load surviving FILL_TRIPPED market_configs + seed markets ─
  // `disableAllMarkets` above spared FILL_TRIPPED rows. Pull them back
  // as `LpMarketConfig`s so the unwind engine (and cockpit API) can
  // resolve yesTokenId / noTokenId / tickSize / makerFeeRate / negRisk.
  // Also populate state.markets[id] with phase=FILL_TRIPPED so the
  // cockpit's unwinding card renders correctly.
  const persistedConfigs = await db.loadMarketConfigs();
  const fillTrippedConfigs = persistedConfigs.filter((c) => c.status === "FILL_TRIPPED");

  const markets: Record<string, LpMarketConfig> = {};
  const marketsState: Record<string, MarketState> = {};
  for (const p of fillTrippedConfigs) {
    // Strip the persisted-only `status` so the payload matches
    // LpMarketConfig exactly (same shape the scanner emits).
    const { status: _status, ...config } = p;
    markets[p.marketId] = config;
    marketsState[p.marketId] = {
      ...initialMarketState(),
      phase: "FILL_TRIPPED",
      tickSize: config.tickSize,
    };
  }
  if (fillTrippedConfigs.length > 0) {
    log.info(
      { count: fillTrippedConfigs.length, markets: fillTrippedConfigs.map((c) => c.marketId) },
      "Reconciler: preserved FILL_TRIPPED market configs across restart",
    );
  }

  log.info({}, "Reconciler: done — reward scanner will populate ACTIVE markets on first scan");

  return {
    state: {
      markets: marketsState,
      marketConfigs: markets,
      openPositions,
    },
    markets,
  };
}
