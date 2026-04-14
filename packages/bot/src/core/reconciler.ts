import type { BotState, MarketState, MarketPhase } from "../domain/state";
import type { MarketId } from "../domain/market";
import type { OrderId, ActiveOrder } from "../domain/order";
import type { LpMarketConfig } from "../domain/config";
import type { HttpClobAdapter } from "../adapters/http-clob";
import type { ChainAdapter } from "../adapters/chain";
import type { LogAdapter } from "../domain/log";
import type { DbAdapter, PersistedRuntimeState, PersistedCostBasis } from "../adapters/db";
import { createInitialMarketState } from "./state";
import { calcUnrealizedPnl } from "../pure/inventory";

// ─── Dependencies ─────────────────────────────────────────────────

export type ReconcilerDeps = {
  clob: HttpClobAdapter;
  /** Chain adapter — optional in LP bot (used only for balance seeding). */
  chain?: ChainAdapter;
  db: DbAdapter;
  log: LogAdapter;
  /** Cap the number of markets restored on startup. Markets beyond this limit
   *  are marked DISABLED in DB so the scanner can fill slots cleanly. */
  maxActiveMarkets: number;
};

// ─── Reconciler ───────────────────────────────────────────────────

/**
 * LP Bot Reconciler — rebuild BotState from CLOB + DB on startup.
 *
 * Startup sequence:
 * 1. Load persisted market configs from DB (market_configs table) — restores
 *    the active market set without waiting for the reward scanner's first poll.
 * 2. Fetch open orders from CLOB
 * 3. Load persisted runtime state (cost basis, circuit breakers) from DB
 * 4. Build MarketState for each known market, restoring phase from DB config status
 *
 * On first run (no persisted state), returns an empty BotState gracefully.
 * The reward scanner's first poll will populate market configs and write them to DB.
 */
export async function reconcile(
  { clob, db, log, maxActiveMarkets }: ReconcilerDeps,
): Promise<{ state: BotState; markets: Record<string, LpMarketConfig> }> {
  log.info({}, "Starting LP bot reconciliation...");

  // ── 1. Load everything in parallel ───────────────────────
  const [persistedConfigs, openOrders, runtimeState, costBasis, dailyStartingPnl] =
    await Promise.all([
      db.loadMarketConfigs().catch((err: unknown) => {
        log.error({ error: err }, "Failed to load market configs from DB — starting empty");
        return [];
      }),
      clob.getOpenOrders(),
      db.loadAllMarketRuntimeState().catch((): Record<string, PersistedRuntimeState> => ({})),
      db.loadCostBasis().catch((): Record<string, PersistedCostBasis> => ({})),
      db.loadDailyStartingPnl().catch(() => 0),
    ]);

  log.info(
    { configs: persistedConfigs.length, openOrders: openOrders.length },
    "Loaded persisted state from DB and CLOB",
  );

  // ── 2. Build marketConfigs map from DB ────────────────────
  // These are the markets the bot was quoting before shutdown.
  // The reward scanner will refresh/update them on its first poll.
  //
  // Cap at maxActiveMarkets so we never start quoting more markets than
  // configured. Excess markets (from a previous run with a higher limit)
  // are marked DISABLED in DB so the scanner's slot accounting is clean.
  const activeConfigs = persistedConfigs
    .filter((cfg) => cfg.status !== "DISABLED")
    .sort((a, b) => b.rewardScore - a.rewardScore);

  const kept = activeConfigs.slice(0, maxActiveMarkets);
  const excess = activeConfigs.slice(maxActiveMarkets);

  if (excess.length > 0) {
    log.info(
      {
        maxActiveMarkets,
        loaded: activeConfigs.length,
        excess: excess.length,
        disabled: excess.map((c) => c.marketId),
      },
      "Startup: capping active markets — disabling excess",
    );
    for (const cfg of excess) {
      await db.updateMarketConfigStatus(cfg.marketId, "DISABLED");
      // Also patch the in-memory status so phaseByMarket (built from
      // persistedConfigs below) correctly skips these markets during
      // state initialisation — the DB write above doesn't retroactively
      // update the already-loaded persistedConfigs array.
      cfg.status = "DISABLED";
    }
  }

  const marketConfigs: Record<string, LpMarketConfig> = {};
  for (const cfg of kept) {
    const { status: _status, ...lpConfig } = cfg;
    marketConfigs[cfg.marketId] = lpConfig;
  }

  // ── 3. Discover all market IDs to reconcile ───────────────
  const persistedMarketIds = new Set([
    ...Object.keys(marketConfigs),
    ...Object.keys(runtimeState),
    ...Object.keys(costBasis),
    ...openOrders.map((o) => o.market),
  ]);

  if (persistedMarketIds.size === 0) {
    log.info({}, "No persisted markets — reward scanner will populate on first poll");
    return {
      state: { markets: {}, marketConfigs: {}, dailyStartingPnl },
      markets: {},
    };
  }

  log.info(
    { marketCount: persistedMarketIds.size },
    "Reconciling persisted markets...",
  );

  // ── 4. Build MarketState per market ───────────────────────

  // Build a phase lookup from the persisted configs
  const phaseByMarket: Record<string, MarketPhase> = {};
  for (const cfg of persistedConfigs) {
    phaseByMarket[cfg.marketId] = cfg.status;
  }

  const markets: Record<MarketId, MarketState> = {};

  for (const marketId of persistedMarketIds) {
    // Skip DISABLED markets entirely — they're done and should not be loaded
    // into state, subscribed to WS, or counted as active markets on restart.
    if (phaseByMarket[marketId] === "DISABLED") {
      log.debug({ marketId }, "Skipping DISABLED market on startup");
      continue;
    }

    const marketOrders = openOrders.filter((o) => o.market === marketId);
    const persisted = runtimeState[marketId];
    const basis = costBasis[marketId];

    // Build active orders from CLOB data
    const activeOrders: Record<OrderId, ActiveOrder> = {};
    for (const order of marketOrders) {
      const remainingSize = order.originalSize - order.sizeMatched;
      if (remainingSize <= 0) continue;
      activeOrders[order.id] = {
        orderId: order.id,
        marketId,
        tokenId: order.tokenId,
        side: order.side,
        price: order.price,
        size: remainingSize,
        layer: 0, // Unknown from API — recalculated on first tick
        placedAt: new Date(order.createdAt),
      };
    }

    // Restore phase from DB config status; default to ELIGIBLE for unknown markets
    const restoredPhase: MarketPhase = phaseByMarket[marketId] ?? "ELIGIBLE";

    let market: MarketState = {
      ...createInitialMarketState(),
      activeOrders,
      phase: restoredPhase,
    };

    if (persisted !== undefined) {
      market = {
        ...market,
        // Restore token balances — critical for FILL_TRIPPED markets where the
        // dump failed and the bot must resume ASK-only quoting after a restart.
        // Without this, yesBalance stays 0 and the BUY-suppression guard never
        // fires, causing the bot to place fresh BUY orders into a hostile market.
        yesBalance: persisted.yesBalance,
        noBalance: persisted.noBalance,
        avgYesCost: persisted.avgYesCost,
        avgNoCost: persisted.avgNoCost,
        realizedPnl: persisted.realizedPnl,
        unrealizedPnl: calcUnrealizedPnl(
          {
            yesBalance: persisted.yesBalance,
            noBalance: persisted.noBalance,
            avgYesCost: persisted.avgYesCost,
            avgNoCost: persisted.avgNoCost,
          },
          persisted.midpoint,
        ),
        circuitBreaker: {
          tripped: persisted.tripped,
          hardTripped: persisted.hardTripped,
          reason: persisted.reason,
          trippedAt: persisted.trippedAt,
        },
      };

      log.debug(
        {
          marketId,
          phase: restoredPhase,
          tripped: persisted.tripped,
          hardTripped: persisted.hardTripped,
          realizedPnl: persisted.realizedPnl,
          yesBalance: persisted.yesBalance,
          noBalance: persisted.noBalance,
        },
        "Restored runtime state from DB",
      );
    } else if (basis !== undefined) {
      market = {
        ...market,
        avgYesCost: basis.avgYesCost,
        avgNoCost: basis.avgNoCost,
      };
    }

    markets[marketId] = market;
    log.debug({ marketId, phase: restoredPhase, openOrders: marketOrders.length }, "Market reconciled");
  }

  log.info(
    { marketCount: Object.keys(markets).length, configCount: Object.keys(marketConfigs).length },
    "LP reconciliation complete",
  );

  return {
    state: { markets, marketConfigs, dailyStartingPnl },
    markets: marketConfigs,
  };
}

// ─── Helper ──────────────────────────────────────────────────────

/**
 * Fetch token balances from chain for a market, if we have its token IDs.
 * Used when rebuilding positions from the chain on restart.
 */
export async function fetchMarketBalances(
  chain: ChainAdapter,
  yesTokenId: string,
  noTokenId: string,
): Promise<{ yesBalance: number; noBalance: number }> {
  const [yesBalance, noBalance] = await Promise.all([
    chain.getTokenBalance(yesTokenId),
    chain.getTokenBalance(noTokenId),
  ]);
  return { yesBalance, noBalance };
}
