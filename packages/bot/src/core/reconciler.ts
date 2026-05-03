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
  // On a clean shutdown the bot cancels all orders before stopping, so this
  // call returns immediately with an empty cancelled list. On a crash, any
  // still-live orders are cancelled here before the scanner re-quotes.
  //
  // Note on unwind passives: cancelling every open order here also clears
  // any in-flight passive SELL from the previous session. That's intentional
  // — the unwind engine will re-post on the next tick once openPositions is
  // rehydrated below, starting from a known-clean book state.
  const openOrders = await clob.getOpenOrders();

  if (openOrders.length > 0) {
    log.warn(
      { count: openOrders.length },
      "Reconciler: found stale open orders from previous session — cancelling",
    );
    try {
      const result = await clob.cancelAll();
      // After the cancelAll-adapter fix surfaced real counts, the
      // (found vs cancelled) delta is the primary self-heal signal:
      //   • equal → all stale orders wiped, clean slate.
      //   • unconfirmed > 0 → some orders we found via getOpenOrders
      //     were not in the API's `canceled` list AND not in
      //     `not_canceled` either (transient gateway race, or the
      //     /cancel-all endpoint silently dropped them). They may
      //     still be live on Polymarket. Surface at error level so
      //     the operator can investigate (manual cancel, or wait for
      //     the next cycle to retry).
      const unconfirmed = openOrders.length - result.cancelled.length - result.failed.length;
      const logLevel = unconfirmed > 0 || result.failed.length > 0 ? "error" : "info";
      log[logLevel](
        {
          found: openOrders.length,
          cancelled: result.cancelled.length,
          failed: result.failed.length,
          unconfirmed,
        },
        unconfirmed > 0
          ? "Reconciler: cancel-all left orders unaccounted for — possible orphans still live on Polymarket"
          : result.failed.length > 0
            ? "Reconciler: cancel-all rejected some orders — see warn log for details"
            : "Reconciler: stale orders cancelled cleanly",
      );
    } catch (err: unknown) {
      log.error({ error: err }, "Reconciler: failed to cancel stale orders — manual cleanup may be required");
    }
  } else {
    log.info({}, "Reconciler: no stale open orders");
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
