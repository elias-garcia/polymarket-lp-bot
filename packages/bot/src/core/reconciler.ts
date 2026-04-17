import type { BotState } from "../domain/state";
import type { LpMarketConfig } from "../domain/config";
import type { HttpClobAdapter } from "../adapters/http-clob";
import type { ChainAdapter } from "../adapters/chain";
import type { LogAdapter } from "../domain/log";
import type { DbAdapter } from "../adapters/db";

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
 * LP Bot Reconciler — clean-slate startup.
 *
 * Strategy: wipe everything and let the reward scanner rebuild from scratch.
 *
 * 1. Cancel any open CLOB orders left over from a crash (clean shutdowns
 *    already cancel orders before exiting, so this is a no-op in normal flow).
 * 2. Disable all market_configs rows in DB so the scanner starts with an empty
 *    desired set. This prevents ghost markets appearing in the cockpit and
 *    ensures config changes (shield multiplier, capital, etc.) take effect on
 *    the very first scan rather than waiting for a second poll.
 * 3. Return empty BotState — the reward scanner's onReady() fires its first
 *    scan() immediately after engines start (~1–2 s round trip) and will
 *    populate both state and DB with the fresh desired set.
 *
 * On first run (no persisted state), this is a graceful no-op.
 */
export async function reconcile(
  { clob, db, log }: ReconcilerDeps,
): Promise<{ state: BotState; markets: Record<string, LpMarketConfig> }> {
  log.info({}, "Starting LP bot reconciliation...");

  // ── 1. Cancel any stale CLOB orders (crash recovery) ─────────────
  // On a clean shutdown the bot cancels all orders before stopping, so this
  // call returns immediately with an empty cancelled list. On a crash, any
  // still-live orders are cancelled here before the scanner re-quotes.
  const openOrders = await clob.getOpenOrders();

  if (openOrders.length > 0) {
    log.warn(
      { count: openOrders.length },
      "Reconciler: found stale open orders from previous session — cancelling",
    );
    try {
      const result = await clob.cancelAll();
      log.info(
        { cancelled: result.cancelled.length, failed: result.failed.length },
        "Reconciler: stale orders cancelled",
      );
    } catch (err: unknown) {
      log.error({ error: err }, "Reconciler: failed to cancel stale orders — manual cleanup may be required");
    }
  } else {
    log.info({}, "Reconciler: no stale open orders");
  }

  // ── 2. Disable all market_configs rows ───────────────────────────
  // The reward scanner will re-add only its current desired set on the first
  // scan. This guarantees the cockpit never shows ghost markets from a
  // previous session, and that any config change takes effect immediately.
  await db.disableAllMarkets();
  log.info({}, "Reconciler: all markets disabled — scanner will repopulate");

  log.info({}, "Reconciler: done — reward scanner will populate markets on first scan");

  return {
    state: { markets: {}, marketConfigs: {}, openPositions: {} },
    markets: {},
  };
}
