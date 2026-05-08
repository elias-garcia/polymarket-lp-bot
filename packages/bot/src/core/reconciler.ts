import type { BotState, MarketState } from "../domain/state";
import type { LpMarketConfig } from "../domain/config";
import type { HttpClobAdapter } from "../adapters/http-clob";
import type { ChainAdapter } from "../adapters/chain";
import type { LogAdapter } from "../domain/log";
import type { DbAdapter } from "../adapters/db";
import type { NotifierAdapter } from "../adapters/notifier";
import type { StateStore } from "./state";
import { initialMarketState } from "../domain/state";
import { findOrphanOrders } from "../pure/orphan-orders";
import { formatPriceForTick, marketLink } from "../pure/telegram-format";

// ─── Dependencies ─────────────────────────────────────────────────

export type ReconcilerDeps = {
  clob: HttpClobAdapter;
  /** Chain adapter — optional in LP bot (used only for balance seeding). */
  chain?: ChainAdapter;
  db: DbAdapter;
  log: LogAdapter;
  /** Kept for API compatibility — no longer used (all markets are disabled). */
  maxActiveMarkets: number;
  /**
   * Sleep between cancel-retry attempts in the boot reconciler, in ms.
   * The reconciler retries cancelOrders forever until getOpenOrders returns
   * empty — this knob caps how often we hammer Polymarket while the loop
   * is stuck. Injectable for tests (set to 0 to disable sleep entirely).
   * Default: 5_000.
   */
  cancelRetryIntervalMs?: number;
  /**
   * Optional Telegram notifier for boot-stuck alerts. When the cancel
   * loop has retried `STUCK_ALERT_AFTER_ATTEMPTS` times without draining
   * the open-orders book, the reconciler fires a single message with the
   * offending order IDs / markets so the operator knows boot is blocked
   * (vs. the bot just being slow to start). Subsequent stuck states
   * within the same boot do NOT re-page — once is enough; the operator
   * can watch logs from there.
   * Omitting `notifier` (or passing `createNoopNotifier()`) disables the
   * alert entirely; the warn/error logs still fire either way.
   */
  notifier?: NotifierAdapter;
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
  { clob, db, log, cancelRetryIntervalMs = 5_000, notifier }: ReconcilerDeps,
): Promise<{ state: BotState; markets: Record<string, LpMarketConfig> }> {
  log.info({}, "Starting LP bot reconciliation...");

  // ── 1. Cancel any stale CLOB orders (crash recovery) ─────────────
  // Unlimited verify-and-retry loop. The single cancelAll() call we used
  // to run here has been observed in production to leave orders live on
  // Polymarket (the Detroit Tigers AL Central incident — 4 orphans across
  // two restarts). Root cause is unclear (transient gateway race, partial
  // batch on Polymarket's side, /cancel-all silently dropping IDs) and
  // probably unfixable on our end. The reconciler now refuses to proceed
  // until every order it sees has been confirmed cancelled — the bot
  // would rather block boot than start dirty.
  //
  // Loop:
  //   1. Fetch open orders. If empty → done, exit loop.
  //   2. Cancel — first attempt uses cancelAll (single broad call,
  //      fastest if Polymarket honours it), subsequent attempts use
  //      cancelOrders with the explicit survivor list so individual
  //      non-cancellable IDs surface instead of hiding inside a batch.
  //   3. Persist each confirmed cancellation to order_cancelled_events
  //      with reason="boot_reconcile" — the DB audit trail records
  //      exactly what got cleaned up.
  //   4. Sleep `cancelRetryIntervalMs` (default 5s) and retry. Every
  //      ALERT_EVERY attempts, escalate to error-level log so the
  //      operator notices when boot is genuinely stuck.
  //
  // No upper retry bound: if Polymarket is fully broken, the bot can't
  // usefully run anyway, so blocking on startup beats starting with
  // unaccounted-for live orders.
  //
  // Note on unwind passives: cancelling every open order here also clears
  // any in-flight passive SELL from the previous session. That's intentional
  // — the unwind engine will re-post on the next tick once openPositions is
  // rehydrated below, starting from a known-clean book state.
  const ALERT_EVERY = 5;
  const STUCK_ALERT_AFTER_ATTEMPTS = 5;
  let attempt = 0;
  let totalCancelled = 0;
  let alertedThisBoot = false;
  while (true) {
    attempt++;
    const openOrders = await clob.getOpenOrders();
    if (openOrders.length === 0) {
      if (attempt === 1) {
        log.info({}, "Reconciler: no stale open orders");
      } else {
        log.info(
          { attempts: attempt - 1, totalCancelled },
          "Reconciler: all stale orders cancelled across retries",
        );
      }
      break;
    }

    // First attempt is informational; every Nth attempt past that
    // escalates to error so the operator sees we're stuck.
    const stuck = attempt >= ALERT_EVERY && attempt % ALERT_EVERY === 1;
    const level: "warn" | "error" = stuck ? "error" : "warn";
    log[level](
      {
        attempt,
        count: openOrders.length,
        orderIds: openOrders.map((o) => o.id),
      },
      stuck
        ? "Reconciler: stale orders persist across multiple retries — boot is BLOCKED, will keep trying"
        : attempt === 1
          ? "Reconciler: found stale open orders from previous session — cancelling"
          : "Reconciler: stale orders still live after previous attempt — retrying",
    );

    // Single Telegram page on first stuck-alert. Quiet from then on so we
    // don't spam the operator every 5s while the loop is genuinely stuck.
    if (notifier !== undefined && !alertedThisBoot && attempt >= STUCK_ALERT_AFTER_ATTEMPTS) {
      alertedThisBoot = true;
      const orderLines = openOrders
        .slice(0, 8) // cap message length
        .map((o) => `• <code>${o.id.slice(0, 14)}…</code> ${o.side} ${o.price.toString()} (${o.originalSize.toString()})`)
        .join("\n");
      const more = openOrders.length > 8 ? `\n…and ${(openOrders.length - 8).toString()} more` : "";
      const msg =
        `⚠️ <b>Boot reconciler stuck</b>\n` +
        `${openOrders.length.toString()} order(s) won't cancel after ${attempt.toString()} attempts. Boot is blocked.\n\n` +
        `${orderLines}${more}`;
      // Fire-and-forget — telegram failure must not block boot recovery.
      notifier.notify(msg).catch((err: unknown) => {
        log.warn({ error: err }, "Reconciler: stuck-alert telegram send failed");
      });
    }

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

    // Sleep between attempts to avoid hammering Polymarket. Skipped
    // entirely when cancelRetryIntervalMs <= 0 (test injection point).
    if (cancelRetryIntervalMs > 0) {
      await new Promise<void>((resolve) => setTimeout(resolve, cancelRetryIntervalMs));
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

// ═══════════════════════════════════════════════════════════════════
// Periodic orphan-order reconcile
// ═══════════════════════════════════════════════════════════════════

/**
 * Default grace window for the orphan check. An order on Polymarket
 * younger than this is assumed to be in flight from a recent POST
 * whose local-state update hasn't landed yet — skip it. Only orders
 * older than this are treated as confirmed orphans. 60s covers the
 * slowest plausible POST + tracking-update roundtrip.
 */
const ORPHAN_GRACE_WINDOW_MS = 60_000;

/**
 * Polymarket's CLOB documents `created_at` on orders as a Unix
 * timestamp — but doesn't pin down seconds vs milliseconds, and the
 * dry-run adapter uses ms (Date.getTime()) while real production
 * responses are seconds. Auto-detect at the boundary so the pure
 * helper has a single contract (seconds, matching nowSec).
 *
 * Heuristic: any timestamp > 1e12 is necessarily milliseconds — a
 * value in seconds that big would be year ~33658, well past any
 * reasonable order lifetime.
 */
function normalizeCreatedAtToSec(createdAt: number): number {
  return createdAt > 1e12 ? createdAt / 1000 : createdAt;
}

/**
 * Module-scoped guard preventing concurrent orphan-reconcile ticks
 * from stepping on each other. setInterval(60s) keeps firing on its
 * schedule even if the previous callback is still awaiting (slow
 * getOpenOrders). Two concurrent reconciles would each cancel the
 * same orphans + write duplicate audit rows + double-fire telegram.
 */
let orphanReconcileInFlight = false;

export type ReconcileOrphanOrdersDeps = Readonly<{
  clob: HttpClobAdapter;
  store: StateStore;
  db: DbAdapter;
  log: LogAdapter;
  notifier: NotifierAdapter;
  /** Snapshot of the unwind engine's tracked passive ASKs. Keeps the
   *  `passiveAsks` Map encapsulated inside the unwind engine instead
   *  of hoisting it into the global store. */
  getUnwindPassiveAskIds: () => ReadonlySet<string>;
  /** Injectable for tests; defaults to Date.now() / 1000. */
  nowSec?: () => number;
}>;

/**
 * Periodic orphan-order reconcile. Compares Polymarket's open-orders
 * truth against the bot's union of tracked orderIds (LP active
 * orders in `state.markets[*].activeOrders` + unwind passive ASKs
 * via `getUnwindPassiveAskIds`). Anything live on Polymarket but
 * not in the union AND older than the grace window gets cancelled.
 *
 * Catches three failure modes simultaneously:
 *
 *   1. Cross-market orphan — market got removed from the active set
 *      but cancelAll didn't fully take. Orders for that market are
 *      now in `getOpenOrders` but have no `state.markets[mid]` entry
 *      to be tracked under.
 *
 *   2. Same-market orphan — the bot called cancelOrder() on a still-
 *      tracked market, the cancel returned "success", local state
 *      dropped the orderId, but the order is actually still resting
 *      on Polymarket. This is the "I got filled on something I
 *      thought was cancelled" failure mode.
 *
 *   3. (Suppressed) In-flight POST race — order just signed and POST'd,
 *      Polymarket has it but our `activeOrders` update hasn't run yet.
 *      The grace window keeps us from cancelling our own freshly-placed
 *      orders.
 *
 * Each cancellation is persisted to `order_cancelled_events` with
 * reason='orphan_sweep' and a Telegram alert fires once per call
 * with the count + a sample of the cancelled IDs (no throttling —
 * every detection is interesting until we trust this pipeline).
 *
 * Boot-warmup guard: if `state.marketConfigs` is empty we're between
 * boot reconciler and the scanner's first run; the LP engine hasn't
 * tracked any orders yet, and treating that empty set as authoritative
 * would cancel everything. Skip the tick instead — boot reconciler
 * already swept stale orders before engines started, so there's
 * nothing to do here for one cycle.
 */
export async function reconcileOrphanOrders(
  deps: ReconcileOrphanOrdersDeps,
): Promise<void> {
  const { clob, store, db, log, notifier, getUnwindPassiveAskIds } = deps;

  // Single-flight guard. setInterval keeps firing every 60s even
  // when the previous tick is still awaiting; two concurrent ticks
  // would each call cancelOrders on the same orphan IDs and write
  // duplicate audit rows.
  if (orphanReconcileInFlight) {
    log.debug({}, "Orphan reconcile: previous tick still in flight — skipping");
    return;
  }
  orphanReconcileInFlight = true;
  try {
    const nowSec = (deps.nowSec ?? (() => Date.now() / 1000))();

    const state = store.getState();
    if (Object.keys(state.marketConfigs).length === 0) {
      log.debug({}, "Orphan reconcile: marketConfigs empty (warmup) — skipping tick");
      return;
    }

    // Build the bot's tracked orderId set:
    //   • LP BUYs from state.markets[*].activeOrders, BUT only for
    //     markets currently in marketConfigs. `reduceMarketRemoved`
    //     keeps state.markets[m] entries around with phase=DISABLED
    //     after a market:removed; if the cancel-on-removal failed
    //     (not the same as cancel-said-success-but-didn't-take), the
    //     activeOrders for that DISABLED market still contain the
    //     orderIds the bot couldn't kill. Trusting those would mask
    //     the very orphans we're trying to catch. Restricting to
    //     marketConfigs membership ensures only currently-active
    //     markets contribute to the tracked set.
    //   • Unwind passive ASKs from the unwind engine (Phase-1
    //     resting SELLs). These span their own lifecycle independent
    //     of market active-set membership.
    const tracked = new Set<string>();
    for (const marketId of Object.keys(state.marketConfigs)) {
      const market = state.markets[marketId];
      if (market === undefined) continue;
      for (const orderId of Object.keys(market.activeOrders)) {
        tracked.add(orderId);
      }
    }
    for (const orderId of getUnwindPassiveAskIds()) {
      tracked.add(orderId);
    }

    let open;
    try {
      open = await clob.getOpenOrders();
    } catch (err: unknown) {
      log.error(
        { err: err instanceof Error ? err.message : String(err) },
        "Orphan reconcile: getOpenOrders failed — skipping tick",
      );
      return;
    }

    const orphans = findOrphanOrders(
      open.map((o) => ({
        id: o.id,
        // Defensive unit normalization. The CLOB's `created_at` field is
        // documented as Unix timestamp but the unit (sec vs ms) is not
        // pinned down — and the dry-run adapter writes ms. Auto-detect
        // and convert to seconds so the pure helper's contract is
        // unambiguous.
        createdAt: normalizeCreatedAtToSec(o.createdAt),
      })),
      tracked,
      ORPHAN_GRACE_WINDOW_MS,
      nowSec,
    );
    if (orphans.length === 0) {
      log.debug(
        { openCount: open.length, trackedCount: tracked.size },
        "Orphan reconcile: no orphans",
      );
      return;
    }

    // Re-attach the full open-order details for the orphan IDs (we
    // narrowed down to {id, createdAt} for the pure helper).
    const orphanIds = new Set(orphans.map((o) => o.id));
    const orphanDetails = open.filter((o) => orphanIds.has(o.id));

    log.warn(
      {
        count: orphanDetails.length,
        orderIds: orphanDetails.map((o) => o.id),
        markets: orphanDetails.map((o) => o.market),
      },
      "Orphan reconcile: found untracked open orders — cancelling",
    );

    let cancelResult;
    try {
      cancelResult = await clob.cancelOrders(orphanDetails.map((o) => o.id));
    } catch (err: unknown) {
      log.error(
        { err: err instanceof Error ? err.message : String(err) },
        "Orphan reconcile: cancelOrders threw — will retry next tick",
      );
      return;
    }

    // Persist the audit trail for each confirmed cancellation. Wrap
    // each insert individually — a single DB error must not bail the
    // loop and prevent the telegram alert from firing (operator
    // visibility matters more than a perfectly complete audit row).
    const now = new Date();
    for (const orderId of cancelResult.cancelled) {
      const o = orphanDetails.find((x) => x.id === orderId);
      if (o === undefined) continue;
      try {
        await db.insertOrderCancelledEvent({
          orderId,
          marketId: o.market,
          reason: "orphan_sweep",
          timestamp: now,
        });
      } catch (err: unknown) {
        log.error(
          { err: err instanceof Error ? err.message : String(err), orderId },
          "Orphan reconcile: failed to persist audit row — continuing",
        );
      }
    }

    log.info(
      {
        found: orphanDetails.length,
        cancelled: cancelResult.cancelled.length,
        failed: cancelResult.failed.length,
      },
      "Orphan reconcile: sweep complete",
    );

    // Telegram — every detection, no throttling. Operator wants to
    // see every orphan event until we have enough confidence in the
    // pipeline to dial back.
    const sample = orphanDetails.slice(0, 5).map((o) => {
      const cfg = state.marketConfigs[o.market];
      const link = marketLink(cfg?.title ?? o.market.slice(0, 14), cfg?.eventSlug);
      // Render at the market's grid (2/3/4dp) so a 0.001-tick orphan
      // at 0.651 doesn't render as $0.65 and look indistinguishable
      // from a 0.01-tick order. Falls back to 2dp when the config
      // isn't loaded — matches the legacy display.
      const tickSize = cfg?.tickSize ?? 0.01;
      return `• ${link} ${o.side} @ $${formatPriceForTick(o.price, tickSize)} (${o.originalSize.toFixed(0)})`;
    }).join("\n");
    const more = orphanDetails.length > 5
      ? `\n…and ${(orphanDetails.length - 5).toString()} more`
      : "";
    notifier
      .notify(
        `🧹 <b>Orphan sweep</b> — cancelled ${cancelResult.cancelled.length.toString()}/${orphanDetails.length.toString()} orders\n${sample}${more}`,
      )
      .catch((err: unknown) => {
        log.warn(
          { err: err instanceof Error ? err.message : String(err) },
          "Orphan reconcile: telegram notify failed",
        );
      });
  } finally {
    orphanReconcileInFlight = false;
  }
}
