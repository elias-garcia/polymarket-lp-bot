import { env } from "../env";
import { config } from "../config";
import { bus } from "../core/event-bus";
import { createStateStore } from "../core/state";
import { reconcile } from "../core/reconciler";
import { createLogAdapter } from "../adapters/log";
import { createWsClobMarketAdapter, createWsClobUserAdapter } from "../adapters/ws-clob";
import { createHttpClobAdapter } from "../adapters/http-clob";
import { createChainAdapter } from "../adapters/chain";
import { createDbAdapter } from "../adapters/db";
import { createHttpRewardsAdapter } from "../adapters/http-rewards";
import { createEventLogger } from "../core/event-logger";
import { createEventNotifier } from "../core/event-notifier";
import { createNotifierFromEnv } from "../adapters/notifier";
import {
  createTickEngine,
  createDataFeedEngine,
  createLpSpreadEngine,
  createOrderManagerEngine,
  createCircuitBreakerEngine,
  createSnapshotEngine,
  createRewardScannerEngine,
  createEventScheduleEngine,
  createRewardTrackerEngine,
  createUnwindEngine,
} from "../engines";
import type { Engine } from "../engines";

import { createDryRunClobAdapter } from "./adapters/dry-run-clob";
import { createDryRunChainAdapter } from "./adapters/dry-run-chain";
import { createDryRunMarketWsAdapter } from "./adapters/dry-run-market-ws";
import { createFillSimulator } from "./fill-simulator";

/**
 * LP Bot Dry-run entry point — paper trading mode.
 *
 * Runs the full LP pipeline against live WebSocket market data,
 * but intercepts order placement, signing, and on-chain operations.
 * Simulated fills are generated from real trade events using the
 * taker-side filter model.
 *
 * No real orders are placed. No gas is spent. No capital is at risk.
 *
 * Uses a real PostgreSQL database (dry-run DB) for persistence,
 * enabling reconciliation and reward tracking same as production.
 * Markets are discovered automatically by the reward scanner.
 *
 * Usage: DRY_RUN=true npm start
 */
async function main(): Promise<void> {
  const log = createLogAdapter({ level: env.LOG_LEVEL, nodeEnv: env.NODE_ENV });

  log.info({}, "");
  log.info({}, "╔══════════════════════════════════════════════════════╗");
  log.info({}, "║   LP BOT — PAPER TRADING MODE (no real orders)       ║");
  log.info({}, "╚══════════════════════════════════════════════════════╝");
  log.info({}, "");

  // 1. Create REAL adapters (needed for reads + credential derivation)
  const realChain = createChainAdapter({ env, chainConfig: config.chain });
  const l1Headers = await realChain.signL1Headers(0);
  const realClob = await createHttpClobAdapter({
    apiConfig: config.api,
    l1Headers,
    signatureType: realChain.signatureType,
    log: log.child("clob"),
  });

  const db = createDbAdapter(env.DATABASE_URL);

  // 2. Wrap adapters for dry-run mode
  // Chain first — the dry-run clob depends on it to adjust virtual balances
  // when a FAK/FOK simulates on-chain settlement.
  const dryRunChain = createDryRunChainAdapter({
    real: realChain,
    startingUsdcBalance: config.orderSizing.totalCapital,
    log: log.child("dry-run-chain"),
  });

  const dryRunClob = createDryRunClobAdapter({
    real: realClob,
    dryRunChain,
    log: log.child("dry-run-clob"),
  });

  // 3. Reconcile state from DB + CLOB
  // (No virtual token-balance seeding — the LP bot is BUY-only and dumps
  // acquired YES immediately via FAK, so no inventory persists across runs.)
  const { state: reconciledState } = await reconcile({
    clob: dryRunClob,
    db,
    log: log.child("reconciler"),
    maxActiveMarkets: config.rewardScanner.maxActiveMarkets,
  });

  // 5. Event logger (writes to DB)
  const eventLogger = createEventLogger({ db, bus, log: log.child("event-logger") });

  // 6. Wire state store
  const store = createStateStore(bus, config, reconciledState);

  // 6b. Event notifier (Telegram, optional)
  const notifier = createNotifierFromEnv(log.child("notifier"));
  const eventNotifier = createEventNotifier({
    bus,
    store,
    notifier,
    log: log.child("event-notifier"),
    explorerTxBaseUrl: config.chain.explorerTxBaseUrl,
  });
  void notifier.notify("🚀 <b>Polymarket LP bot</b> started (paper)");

  // 7. Rewards adapter (real — needed to discover markets)
  const rewardsAdapter = createHttpRewardsAdapter({
    apiConfig: config.api,
    clobAdapter: dryRunClob,
    capitalPerMarket: config.orderSizing.totalCapital / config.rewardScanner.maxActiveMarkets,
    minRatePerDay: config.rewardScanner.minRatePerDay,
    allowedTagSlugs: config.rewardScanner.allowedTagSlugs,
    skipMarketsStartingWithinMs: config.rewardScanner.skipMarketsStartingWithinHours * 60 * 60 * 1_000,
    bypassMinOrderSizeCheck: config.orderSizing.bypassMinOrderSizeCheck,
    depthShieldMultiplier: config.lp.depthShieldMultiplier,
    depthShieldMinUsdc: config.lp.depthShieldMinUsdc,
    maxMakerFeeBps: config.rewardScanner.maxMakerFeeBps,
    maxDumpSlippage: config.lp.maxDumpSlippage,
    log: log.child("rewards"),
  });

  // 8. Fill simulator + wrapped WS adapters
  const fillSimulator = createFillSimulator({
    dryRunClob,
    dryRunChain,
    bus,
    store,
    log: log.child("fill-simulator"),
  });

  const realMarketWs = createWsClobMarketAdapter({
    apiConfig: config.api,
    log: log.child("market-ws"),
  });

  const dryRunMarketWs = createDryRunMarketWsAdapter({
    real: realMarketWs,
    onTrade: fillSimulator,
  });

  const userWs = createWsClobUserAdapter({
    apiConfig: config.api,
    log: log.child("user-ws"),
  });

  // 9. Create engines
  const dryRunDataFeedEngine = createDataFeedEngine({
    bus,
    store,
    wsAdapter: dryRunMarketWs,
    log: log.child("data-feed"),
  });

  const engines: ReadonlyArray<Engine> = [
    dryRunDataFeedEngine,
    // FillHandlerEngine is replaced by the fill simulator in dry-run — the
    // simulator emits position:opened and the real unwind-engine drains it
    // via the dry-run clob's FAK-aware postOrder. Identical code path to
    // production; only the I/O boundary is stubbed.
    createUnwindEngine({
      bus,
      store,
      clobAdapter: dryRunClob,
      chainAdapter: dryRunChain,
      notifier,
      log: log.child("unwind"),
      intervalMs: config.unwind.intervalMs,
      maxDumpSlippage: config.lp.maxDumpSlippage,
    }),
    createSnapshotEngine({ bus, store, db, log: log.child("snapshot") }),
    createCircuitBreakerEngine({ bus, store, config, log: log.child("circuit-breaker") }),
    createRewardScannerEngine({
      bus,
      store,
      config,
      rewardsAdapter,
      wsAdapter: userWs,
      db,
      log: log.child("reward-scanner"),
      getBook: (marketId) => dryRunDataFeedEngine.getBook(marketId),
    }),
    createEventScheduleEngine({ bus, store, log: log.child("event-schedule") }),
    createLpSpreadEngine({ bus, store, getBook: (id) => dryRunDataFeedEngine.getBook(id), log: log.child("lp-spread") }),
    createOrderManagerEngine({
      bus,
      store,
      config,
      clobAdapter: dryRunClob,
      chainAdapter: dryRunChain,
      getBook: (marketId) => dryRunDataFeedEngine.getBook(marketId),
      log: log.child("order-manager"),
    }),
    createRewardTrackerEngine({
      bus,
      store,
      config,
      rewardsAdapter,
      clobAdapter: dryRunClob,
      db,
      log: log.child("reward-tracker"),
    }),
    createTickEngine({ bus, store, config, db, log: log.child("tick") }),
  ];

  for (const engine of engines) {
    await engine.start();
  }

  // All engines are listening — run onReady hooks (e.g. spread startup sweep)
  for (const engine of engines) {
    engine.onReady?.();
  }

  // Subscribe user WS to receive fill events (used by fill simulator).
  // Exclude FILL_TRIPPED markets — tripped is session-only so this is
  // defensive, but keeps behavior consistent with other subscribers.
  const startState = store.getState();
  const tokenIds = Object.entries(startState.marketConfigs)
    .filter(([id]) => startState.markets[id]?.phase !== "FILL_TRIPPED")
    .flatMap(([, m]) => [m.yesTokenId, m.noTokenId]);
  if (tokenIds.length > 0) {
    await userWs.connect(
      { credentials: realClob.credentials, markets: tokenIds },
      (_msg) => {/* fills come from simulator, not WS in dry-run */},
    );
  }

  log.info({}, "LP Paper trading bot is running — watching live reward markets");

  // 10. Graceful shutdown
  let shuttingDown = false;

  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;

    log.info({ signal }, "Shutting down LP paper trading...");

    try {
      await dryRunClob.cancelAll();
      log.info({}, "Simulated orders cancelled");
    } catch (err: unknown) {
      log.error({ error: err }, "Failed to cancel simulated orders");
    }

    for (const engine of [...engines].reverse()) {
      await engine.stop();
    }

    eventNotifier.destroy();
    eventLogger.destroy();
    store.destroy();
    await db.close();

    log.info({}, "LP Paper trading shutdown complete");
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("uncaughtException", (err) => {
    log.error({ error: err }, "Uncaught exception — emergency shutdown");
    void shutdown("uncaughtException");
  });
  process.on("unhandledRejection", (reason) => {
    log.error({ error: reason }, "Unhandled rejection — emergency shutdown");
    void shutdown("unhandledRejection");
  });
}

main().catch((err: unknown) => {
  const msg = err instanceof Error ? err.message : String(err);
  console.error(`\n[FATAL] LP dry-run failed to start: ${msg}\n`);
  process.exit(1);
});
