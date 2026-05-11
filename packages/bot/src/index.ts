import { env } from "./env";
import { config as defaultConfig } from "./config";
import { mergeDbConfig, configToDbInsert } from "./core/config-loader";
import { bus } from "./core/event-bus";
import { createStateStore } from "./core/state";
import { reconcile, reconcileOrphanOrders } from "./core/reconciler";
import { reconcilePositions } from "./core/position-reconciler";
import { createLogAdapter } from "./adapters/log";
import { createWsClobMarketAdapter, createWsClobUserAdapter } from "./adapters/ws-clob";
import { createHttpClobAdapter } from "./adapters/http-clob";
import { createHttpDataApiAdapter } from "./adapters/http-data-api";
import { createChainAdapter } from "./adapters/chain";
import { createDbAdapter } from "./adapters/db";
import { createEventLogger } from "./core/event-logger";
import { createEventNotifier } from "./core/event-notifier";
import { createNotifierFromEnv } from "./adapters/notifier";
import { createHttpRewardsAdapter } from "./adapters/http-rewards";
import { createHttpGammaAdapter } from "./adapters/http-gamma";
import { resolveMarketDeadline } from "./pure/market-filter";
import {
  createTickEngine,
  createDataFeedEngine,
  createLpSpreadEngine,
  createOrderManagerEngine,
  createFillHandlerEngine,
  createUnwindEngine,
  createSnapshotEngine,
  createRewardScannerEngine,
  createEventScheduleEngine,
} from "./engines";

import type { Engine } from "./engines";
import type { BotState } from "./domain/state";
import { initialMarketState } from "./domain/state";

/**
 * Bootstrap the Polymarket LP Bot.
 *
 * Startup sequence:
 * 1. Create adapters (chain, CLOB HTTP, rewards API, DB)
 * 2. Reconcile state from chain + CLOB API + DB
 * 3. Start event logger (before engines — no events missed)
 * 4. Wire state store (reducer + event bus) with reconciled state
 * 5. Create WS adapters
 * 6. Create and start engines (reward scanner first, tick engine last)
 * 7. Graceful shutdown: cancel all orders, stop engines, close DB
 *
 * Key differences from MM bot:
 *  - No A-S spread engine (replaced by lp-spread-engine)
 *  - No merge engine (we want to stay flat; merges are optional)
 *  - New: reward-scanner-engine, event-schedule-engine
 *  - Market configs are populated dynamically by the reward scanner,
 *    not hardcoded at startup.
 */
async function main(): Promise<void> {
  const log = createLogAdapter({ level: env.LOG_LEVEL, nodeEnv: env.NODE_ENV });

  // Start with hardcoded defaults; overwritten below once the DB is available.
  let config = defaultConfig;

  log.info({ tickIntervalMs: config.tickIntervalMs }, "Starting Polymarket LP Bot");

  // ── Shutdown handler — registered immediately so Ctrl+C is caught at any
  // point during startup, not just after all engines have started.
  // `clobAdapter` and `engines` are captured by reference and populated below.
  let clobAdapterRef: Awaited<ReturnType<typeof createHttpClobAdapter>> | undefined;
  let enginesRef: ReadonlyArray<{ stop(): Promise<void> }> = [];
  let eventLoggerRef: { destroy(): void } | undefined;
  let eventNotifierRef: { destroy(): void } | undefined;
  let notifierRef: import("./adapters/notifier").NotifierAdapter | undefined;
  let storeRef: { getState(): BotState; destroy(): void } | undefined;
  let dbRef: Awaited<ReturnType<typeof createDbAdapter>> | undefined;
  let orphanReconcileIntervalRef: NodeJS.Timeout | undefined;
  let shuttingDown = false;

  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;

    log.info({ signal }, "Shutting down...");

    // Force-exit watchdog: if shutdown hangs for any reason (stuck fetch,
    // engine deadlock, pino flush blocking), kill the process after 45s
    // with a non-zero code so the operator knows something went wrong.
    // 45s allows up to 3 cancel attempts (each up to 8s) + 2 retry delays
    // (3s each) + engine/DB teardown headroom.
    // unref() so the timer itself doesn't keep the event loop alive.
    const forceExitTimer = setTimeout(() => {
      process.exit(1);
    }, 45_000);
    forceExitTimer.unref();

    // Cancel orders FIRST — this is the most critical shutdown step.
    // When the bot loses its WS connection and shuts down, the network may
    // be degraded. Retry up to 3 times with a short delay so transient
    // outages don't leave live orders unattended on the book.
    const MAX_CANCEL_ATTEMPTS = 3;
    const CANCEL_TIMEOUT_MS  = 8_000;
    const CANCEL_RETRY_DELAY_MS = 3_000;
    let cancelledSuccessfully = false;

    if (clobAdapterRef !== undefined) {
      for (let attempt = 1; attempt <= MAX_CANCEL_ATTEMPTS; attempt++) {
        try {
          const result = await Promise.race([
            clobAdapterRef.cancelAll(),
            new Promise<never>((_, reject) =>
              setTimeout(
                () => reject(new Error(`cancelAll timed out after ${(CANCEL_TIMEOUT_MS / 1000).toString()}s`)),
                CANCEL_TIMEOUT_MS,
              ),
            ),
          ]);
          if (result.failed.length === 0) {
            log.info({ attempt }, "All open orders cancelled");
          } else {
            log.warn(
              { failed: result.failed, attempt },
              `${result.failed.length.toString()} order(s) failed to cancel`,
            );
          }
          cancelledSuccessfully = true;

          // Emit order:cancelled events so the event logger writes cancellations
          // to the DB. cancelAll() bypasses the order-manager bus path, so without
          // this step shutdown cancels are silently dropped from the audit trail.
          // The event logger is still running at this point (engines stop below),
          // so all events will be persisted before teardown.
          if (storeRef !== undefined) {
            const now = new Date();
            const cancelledSet = new Set(result.cancelled);
            for (const [marketId, marketState] of Object.entries(storeRef.getState().markets)) {
              for (const order of Object.values(marketState.activeOrders)) {
                // Only emit for orders the CLOB actually confirmed as cancelled.
                // Omit orders in result.failed — they may still be live.
                if (cancelledSet.size === 0 || cancelledSet.has(order.orderId)) {
                  bus.emit("order:cancelled", {
                    orderId: order.orderId,
                    marketId: marketId as import("./domain/market").MarketId,
                    reason: "shutdown",
                    timestamp: now,
                  });
                }
              }
            }
            // Yield to let the event logger flush the DB inserts synchronously
            // before engine teardown closes the DB connection.
            await new Promise<void>((resolve) => setTimeout(resolve, 0));
          }

          break;
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          if (attempt < MAX_CANCEL_ATTEMPTS) {
            log.warn(
              { err: msg, attempt, nextAttemptInMs: CANCEL_RETRY_DELAY_MS },
              "Cancel orders failed — will retry",
            );
            await new Promise<void>((resolve) => setTimeout(resolve, CANCEL_RETRY_DELAY_MS));
          } else {
            log.error(
              { err: msg, attempt },
              "Failed to cancel orders after all attempts — MANUAL CANCELLATION REQUIRED",
            );
          }
        }
      }
    }

    // Telegram notification — different messages depending on whether cancel
    // succeeded. If cancel failed entirely, fire a critical alert first.
    if (notifierRef !== undefined) {
      if (!cancelledSuccessfully && clobAdapterRef !== undefined) {
        // Critical: orders still live on the book. Attempt this even if the
        // network is still down — it may have recovered by now.
        try {
          await Promise.race([
            notifierRef.notify(
              `🚨 <b>CRITICAL — Polymarket LP bot stopped but orders could NOT be cancelled.</b>\n` +
              `Open orders are still resting on the book. <b>Manual cancellation required!</b>`,
            ),
            new Promise<void>((resolve) => setTimeout(resolve, 5_000)),
          ]);
        } catch {
          // If the notifier also fails the network is truly gone — nothing more we can do.
        }
      }
      try {
        await Promise.race([
          notifierRef.notify(`🛑 <b>Polymarket LP bot</b> stopped`),
          new Promise<void>((resolve) => setTimeout(resolve, 3_000)),
        ]);
      } catch {
        // Notifier failure is non-fatal during shutdown.
      }
    }

    // Stop the periodic orphan-order reconcile timer first so it
    // doesn't fire one last tick mid-shutdown after engines are
    // already torn down (would log spurious "tick threw" errors).
    if (orphanReconcileIntervalRef !== undefined) {
      clearInterval(orphanReconcileIntervalRef);
      orphanReconcileIntervalRef = undefined;
    }

    // Stop engines — wrap each in try/catch so one throwing doesn't
    // prevent the rest from stopping or block process.exit below.
    for (const engine of [...enginesRef].reverse()) {
      try {
        await engine.stop();
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        log.error({ err: msg }, "Engine stop failed during shutdown");
      }
    }

    try { eventNotifierRef?.destroy(); } catch { /* noop */ }
    try { eventLoggerRef?.destroy(); } catch { /* noop */ }
    try { storeRef?.destroy(); } catch { /* noop */ }

    // Status is written exclusively by the supervisor — the bot never touches it.
    // The supervisor's exit handler will set status to "paused" or "crashed"
    // depending on whether the exit was intentional.
    try { await dbRef?.close(); } catch { /* noop */ }

    log.info({}, "LP Bot shutdown complete. Goodbye.");
    try {
      await Promise.race([
        log.flush(),
        new Promise<void>((resolve) => setTimeout(resolve, 2_000)),
      ]);
    } catch { /* noop */ }
    clearTimeout(forceExitTimer);
    process.exit(0);
  };

  process.on("SIGINT",  () => { if (!shuttingDown) void shutdown("SIGINT");  });
  process.on("SIGTERM", () => { if (!shuttingDown) void shutdown("SIGTERM"); });
  process.on("uncaughtException",  (err)    => { log.error({ err }, "Uncaught exception");  void shutdown("uncaughtException");  });
  process.on("unhandledRejection", (reason) => { log.error({ reason }, "Unhandled rejection"); void shutdown("unhandledRejection"); });

  // ── 1. Create Adapters ──────────────────────────────────────────────
  const chainAdapter = createChainAdapter({
    env,
    chainConfig: config.chain,
  });
  const l1Headers = await chainAdapter.signL1Headers(0);
  const clobAdapter = await createHttpClobAdapter({
    apiConfig: config.api,
    l1Headers,
    signatureType: chainAdapter.signatureType,
    log: log.child("clob"),
  });
  clobAdapterRef = clobAdapter;

  // ── 1a. Load config from DB (overlays hardcoded defaults) ─────────
  // Must happen BEFORE rewardsAdapter is created so it receives the
  // user-configured values (minRatePerDay, sportsTagSlugs, capital, etc.)
  // rather than the hardcoded defaults.
  // Chain and API config are infrastructure-only and never stored in the DB,
  // so chainAdapter and clobAdapter above are unaffected by this merge.
  const db = createDbAdapter(env.DATABASE_URL);
  dbRef = db;

  const dbConfigRow = await db.loadLatestBotConfig();
  config = mergeDbConfig(defaultConfig, dbConfigRow);
  if (dbConfigRow !== null) {
    log.info(
      { configId: dbConfigRow.id, createdAt: dbConfigRow.createdAt },
      "Loaded config from DB",
    );
  } else {
    // First run — persist the hardcoded defaults so the dashboard has a row to
    // display immediately (instead of showing an empty form until the user saves).
    const seedId = await db.insertBotConfig(configToDbInsert(defaultConfig));
    log.info({ configId: seedId }, "Seeded bot_config with hardcoded defaults");
  }

  const gammaAdapter = createHttpGammaAdapter({
    gammaUrl: config.api.gammaUrl,
  });

  const rewardsAdapter = createHttpRewardsAdapter({
    apiConfig: config.api,
    clobAdapter,
    gammaAdapter,
    minRatePerDay: config.rewardScanner.minRatePerDay,
    // scannerMode === "sports" → use the hardcoded slug list (one rewards-API
    // call per slug, dedup'd). scannerMode === "all" → pass empty array, which
    // makes the adapter issue one unfiltered call returning every reward
    // market regardless of category.
    allowedTagSlugs:
      config.rewardScanner.scannerMode === "all"
        ? []
        : config.rewardScanner.sportsTagSlugs,
    skipMarketsStartingWithinMs: config.rewardScanner.skipMarketsStartingWithinHours * 60 * 60 * 1_000,
    bypassMinOrderSizeCheck: config.orderSizing.bypassMinOrderSizeCheck,
    depthShieldMultiplier: config.lp.depthShieldMultiplier,
    depthShieldMinUsdc: config.lp.depthShieldMinUsdc,
    // Must match the order-manager's tolerance — the two compute the same
    // gate threshold and a mismatch produces zombie active markets.
    depthShieldTolerancePct: config.lp.depthShieldTolerancePct,
    stopLossThreshold: config.unwind.stopLossThreshold,
    // Must match the order-manager's split so the scanner's share-factor
    // prediction stays consistent with actual placement.
    askSideCapitalRatio: config.lp.askSideCapitalRatio,
    log: log.child("rewards"),
  });

  // ── 1b. Startup prerequisite checks (live mode only) ──────────────
  // Fail fast before touching any state if the wallet isn't ready.

  // ── MATIC balance ──
  // Orders are signed off-chain (EIP-712) but on-chain merges (merge positions
  // after a dump) require gas. 0.05 MATIC covers hundreds of merge txs on Polygon
  // at typical gas prices. Below 0.005 MATIC we can't reliably sign anything.
  const MATIC_WARN  = 0.1; // log.warn + continue
  const MATIC_ERROR = 1.0; // throw — refuse to start
  const maticBalance = await chainAdapter.getNativeBalance();
  if (maticBalance < MATIC_ERROR) {
    throw new Error(
      `Insufficient MATIC for gas: ${maticBalance.toFixed(4)} MATIC in wallet ${chainAdapter.address}. ` +
      `Minimum required: ${MATIC_ERROR} MATIC. Top up the wallet before starting.`,
    );
  }
  if (maticBalance < MATIC_WARN) {
    log.warn(
      { maticBalance: maticBalance.toFixed(6), wallet: chainAdapter.address, threshold: MATIC_WARN },
      "Low MATIC balance — consider topping up to avoid running out of gas mid-session",
    );
  } else {
    log.info({ maticBalance: maticBalance.toFixed(4) }, "MATIC balance OK");
  }

  // Log signing mode so it's clear from the logs whether orders will appear in the UI
  if (env.PROXY_WALLET_ADDRESS !== undefined) {
    log.info(
      { eoaAddress: chainAdapter.address, proxyAddress: env.PROXY_WALLET_ADDRESS },
      "Signing mode: POLY_PROXY — orders visible in Polymarket web UI",
    );
  } else {
    log.info(
      { eoaAddress: chainAdapter.address },
      "Signing mode: EOA — set PROXY_WALLET_ADDRESS in .env to enable web UI visibility",
    );
  }

  // ── pUSD balance / auto-wrap ──
  // v2 settles in pUSD. If the wallet's pUSD balance is below the configured
  // trading capital, top it up by wrapping USDC.e via the CollateralOnramp.
  // Runs BEFORE ensureUsdcApproved so the v2 Exchange approvals are sized
  // against the post-wrap balance. In proxy mode this just verifies the
  // balance and throws with operator instructions if short — the bot can't
  // sign on behalf of a Gnosis Safe.
  const wrapResult = await chainAdapter.ensurePusdBalance(config.orderSizing.totalCapital);
  if (wrapResult.wrappedAmount > 0) {
    log.info(
      {
        wrappedUsdce: wrapResult.wrappedAmount.toFixed(2),
        finalPusdBalance: wrapResult.finalPusdBalance.toFixed(2),
        targetCapital: config.orderSizing.totalCapital,
      },
      "Auto-wrapped USDC.e → pUSD to cover trading capital",
    );
  } else {
    log.info(
      {
        pusdBalance: wrapResult.finalPusdBalance.toFixed(2),
        targetCapital: config.orderSizing.totalCapital,
      },
      "pUSD balance covers trading capital — no wrap needed",
    );
  }

  // ── USDC approval ──
  // The CTF Exchange and NegRisk CTF Exchange must be approved to spend
  // USDC on our behalf. Check and auto-approve (once, with maxUint256) if needed.
  const { ctfApproved, negRiskApproved } = await chainAdapter.ensureUsdcApproved(
    config.orderSizing.totalCapital,
  );
  if (ctfApproved || negRiskApproved) {
    // EOA mode only — proxy mode never sends approval txs.
    log.info(
      { ctfApproved, negRiskApproved },
      "USDC approval sent — waiting for on-chain confirmation before proceeding",
    );
  } else {
    log.info(
      { proxyMode: env.PROXY_WALLET_ADDRESS !== undefined },
      "USDC approvals already in place",
    );
  }

  // ── 1c. Persist L2 credentials to DB ──────────────────────────────
  // The dashboard reads wallet address + API credentials from the DB so
  // the POLY_* environment variables don't need to be set there manually.
  await db.upsertWalletCredentials({
    address: chainAdapter.address,
    apiKey: clobAdapter.credentials.key,
    apiSecret: clobAdapter.credentials.secret,
    apiPassphrase: clobAdapter.credentials.passphrase,
    clobUrl: config.api.clobUrl,
    signatureType: chainAdapter.signatureType,
    ...(env.PROXY_WALLET_ADDRESS !== undefined ? { proxyAddress: env.PROXY_WALLET_ADDRESS } : {}),
  });
  log.info({ address: chainAdapter.address }, "Wallet credentials persisted to DB");

  // ── 1d. Notifier (Telegram, optional) — hoisted ───────────────────
  // Created BEFORE reconcile so the boot reconciler can fire a single
  // operator-facing alert if cancelOrders gets stuck retrying. The full
  // event-notifier wiring (bus → telegram for fills/dumps/unwinds) still
  // happens in step 4b once the bus + store exist; this just makes the
  // raw notify channel available earlier.
  const notifier = createNotifierFromEnv(log.child("notifier"));
  notifierRef = notifier;

  // ── 2. Reconcile State ─────────────────────────────────────────────
  // Note: on first run, marketConfigs will be empty — the reward scanner
  // will populate them after starting. Reconcile handles this gracefully.
  // For FILL_TRIPPED markets (positions carried across a restart) reconcile
  // also returns the persisted market_configs rows so the unwind engine can
  // resolve title / yesTokenId / tickSize / makerFeeRate / negRisk before
  // the next scanner run rebuilds the ACTIVE set.
  const reconciled = await reconcile({
    clob: clobAdapter,
    chain: chainAdapter,
    db,
    log: log.child("reconciler"),
    maxActiveMarkets: config.rewardScanner.maxActiveMarkets,
    notifier,
  });

  // ── 2b. Reconcile on-chain positions (data-api → openPositions) ───
  // Populates `openPositions` from whatever the wallet actually holds.
  // Any position carried over from a previous session (or acquired out
  // of band) becomes visible to the unwind engine immediately at boot.
  const dataApiAdapter = createHttpDataApiAdapter({
    apiConfig: config.api,
    log: log.child("data-api"),
  });
  const positionWallet = env.PROXY_WALLET_ADDRESS ?? chainAdapter.address;
  const openPositions = await reconcilePositions({
    dataApi: dataApiAdapter,
    clob: clobAdapter,
    log: log.child("position-reconciler"),
    walletAddress: positionWallet,
  });
  // openPositions comes from data-api (on-chain truth — authoritative for
  // what we actually hold). markets / marketConfigs come from the DB-side
  // reconciler — those rows carry the human-readable title plus the
  // yes/no tokenId mapping the unwind engine needs to label SELLs as YES vs
  // NO and to surface the market name in telegrams. Without this seed, the
  // unwind engine on a restart would emit "Unwind started" with the raw
  // marketId hex and default the side label to NO until the scanner's next
  // run rebuilt the configs (which never happens for FILL_TRIPPED markets).
  //
  // Edge case the regular reconciler misses: a position whose market is
  // DISABLED in the DB (e.g. the bot lost the WS trade event for the BUY,
  // never tripped the market to FILL_TRIPPED, but the wallet still holds
  // the inventory). `loadMarketConfigs()` filters DISABLED out, so the
  // unwind engine would see the orphan position with no config — same
  // failure modes the FILL_TRIPPED path was built to avoid (raw marketId
  // hex in the telegram, side label defaulting to "NO" because
  // `marketConfig?.yesTokenId === tokenId` is false when marketConfig is
  // undefined). Patch up by fetching the configs targeted by ID and
  // promoting their persisted status to FILL_TRIPPED so the next restart
  // is self-consistent.
  // Both blocks below are belt-and-suspenders fix-ups for orphan positions
  // (markets where the bot has on-chain inventory but no matching DB row).
  // Wrapped in try/catch because a failure here MUST NOT crash boot — the
  // unwind engine can already operate on `openPositions` directly using
  // the CLOB-enriched fields, and the regular reconcile() output is a
  // valid state. Worst case for a failure: telegrams render with the
  // short marketId fallback and the dashboard's Unwinding card is missing
  // — both annoying but recoverable on the next restart that succeeds.

  // Spread-clone into a mutable shape — the regular reconciler returns
  // a `Readonly<Record<...>>` that we can't index-assign on.
  let augmentedMarketConfigs: Record<string, import("./domain/config").LpMarketConfig> = {
    ...reconciled.state.marketConfigs,
  };
  let augmentedMarkets: Record<string, import("./domain/state").MarketState> = {
    ...reconciled.state.markets,
  };

  try {
    const orphanMarketIds = Array.from(
      new Set(
        Object.values(openPositions)
          .map((p) => p.marketId as string)
          .filter((m) => reconciled.state.marketConfigs[m] === undefined),
      ),
    );
    const orphanConfigs =
      orphanMarketIds.length > 0 ? await db.loadMarketConfigsByIds(orphanMarketIds) : [];
    for (const cfg of orphanConfigs) {
      const { status: _status, ...lpConfig } = cfg;
      augmentedMarketConfigs[lpConfig.marketId] = lpConfig;
      augmentedMarkets[lpConfig.marketId] = {
        ...initialMarketState(),
        phase: "FILL_TRIPPED",
        tickSize: lpConfig.tickSize,
      };
      // Promote the DB row so the regular reconciler picks it up next
      // boot (and so the dashboard's market list reflects reality).
      // .catch() swallows rejections so an unhandled promise rejection
      // can't take down the process via Node's unhandledRejection ->
      // process.exit(1) default.
      db.updateMarketConfigStatus(lpConfig.marketId, "FILL_TRIPPED").catch(
        (err: unknown) => {
          const errMsg = err instanceof Error ? err.message : String(err);
          log.warn(
            { marketId: lpConfig.marketId, err: errMsg },
            "Reconciler: failed to promote orphan market_config to FILL_TRIPPED — non-fatal",
          );
        },
      );
    }
    const orphanMissing = orphanMarketIds.filter(
      (m) => augmentedMarketConfigs[m as `0x${string}`] === undefined,
    );

    // Final fallback: Gamma fetch for marketIds that aren't in the DB at all.
    // Happens after a fresh DB or when the wallet holds inventory on a market
    // the scanner never indexed. Build a minimal LpMarketConfig from Gamma
    // metadata (title + yes/no tokens + tickSize + makerFeeRate + negRisk)
    // and persist as FILL_TRIPPED so the next restart finds a real DB row
    // and so the dashboard's cockpit API + Unwinding cards see the market.
    //
    // Fields that Gamma doesn't expose (rewards rate, depth, fillRisk, etc.)
    // default to 0. Those are runtime-derived and would be refreshed by the
    // scanner anyway — but a FILL_TRIPPED market is terminal, so they stay
    // at 0 forever. That's fine: they're informational only on the cockpit's
    // unwind card.
    const gammaHydrated: string[] = [];
    if (orphanMissing.length > 0) {
      try {
        const gammaResults = await gammaAdapter.fetchClobLike(orphanMissing);
        for (const marketId of orphanMissing) {
          const g = gammaResults.get(marketId);
          if (g === undefined) continue;
          if (g.yesTokenId === undefined || g.noTokenId === undefined) {
            log.warn(
              { marketId, title: g.title },
              "Reconciler: Gamma returned market without YES/NO token IDs — skipping orphan hydration",
            );
            continue;
          }
          const baseConfig = {
            title: g.title || marketId, // Gamma sometimes empty string — fallback to id
            marketId: marketId as `0x${string}`,
            yesTokenId: g.yesTokenId,
            noTokenId: g.noTokenId,
            tickSize: g.tickSize,
            minOrderSize: g.minOrderSize,
            clobMinOrderSize: g.minOrderSize,
            rewardsMaxSpread: 0,
            ratePerDay: 0,
            competitiveness: 1,
            rewardScore: 0,
            maxPosition: 100_000, // permissive; the position is already filled
            // Mirror the scanner's deadline resolution: prefer gameStartTime
            // (sports kickoff), fall back to endDateIso (political markets,
            // season-winner markets that resolve at a fixed date but don't
            // have a kickoff). Earlier this used `g.gameStartTime` directly
            // — fine for sports but produced `null` for non-sports markets
            // (e.g. California "Billionaire one-time wealth tax", endDate
            // Nov 3 2026, gameStartTime null). The unwind engine then fell
            // through to the 24h fallback timer instead of force-FAKing 4h
            // before the actual event, and the cockpit countdown surfaced
            // the wrong escalation moment. Calling `resolveMarketDeadline`
            // here keeps the orphan-recovery path consistent with the
            // primary scanner write path in http-rewards.ts.
            eventStartTime: resolveMarketDeadline(g.gameStartTime, g.endDateIso),
            eventSlug: g.eventSlug || null,
            outcomeYes: g.outcomeYes || null,
            outcomeNo: g.outcomeNo || null,
            makerFeeRate: g.makerFeeRate,
            volume24h: 0,
            bidVol24h: 0,
            askVol24h: 0,
            depthBidUsdc: 0,
            depthAskUsdc: 0,
            queueAheadUsdc: 0,
            noQueueAheadUsdc: 0,
            fillRisk: 0,
            marketShareFactor: 0,
            expectedDailyReward: 0,
            expectedFillsPerDay: 0,
            dumpCostPerDay: 0,
            feeCostPerDay: 0,
            compositeScore: 0,
            shieldUsdc: 0,
            shieldUsdcNo: 0,
            allocatedCapital: 0,
          };
          const synthetic = g.negRisk && g.negRiskMarketId !== null
            ? { ...baseConfig, negRisk: true as const, negRiskMarketID: g.negRiskMarketId }
            : { ...baseConfig, negRisk: false as const };
          augmentedMarketConfigs[marketId] = synthetic;
          augmentedMarkets[marketId] = {
            ...initialMarketState(),
            phase: "FILL_TRIPPED",
            tickSize: g.tickSize,
          };
          // Persist so the next restart's regular reconciler picks it up.
          db.upsertMarketConfig(synthetic, "FILL_TRIPPED", 0).catch((err: unknown) => {
            const errMsg = err instanceof Error ? err.message : String(err);
            log.warn(
              { marketId, err: errMsg },
              "Reconciler: failed to persist Gamma-hydrated orphan market_config — in-memory state still populated, will retry on next restart",
            );
          });
          gammaHydrated.push(marketId);
        }
      } catch (err: unknown) {
        const errMsg = err instanceof Error ? err.message : String(err);
        log.warn(
          { err: errMsg, markets: orphanMissing },
          "Reconciler: Gamma orphan-market hydration failed — telegrams will use short marketId fallback",
        );
      }
    }

    const stillMissing = orphanMarketIds.filter(
      (m) => augmentedMarketConfigs[m as `0x${string}`] === undefined,
    );

    if (orphanConfigs.length > 0 || gammaHydrated.length > 0) {
      log.info(
        {
          rehydratedFromDb: orphanConfigs.map((c) => c.marketId),
          rehydratedFromGamma: gammaHydrated,
          missing: stillMissing,
        },
        "Reconciler: hydrated orphan-position market_configs (DISABLED → FILL_TRIPPED)",
      );
    } else if (stillMissing.length > 0) {
      // Truly external positions — wallet holds tokens for a market neither
      // the bot's DB nor Gamma know about. Telegrams will fall back to short
      // marketId; the unwind engine still works because the position's
      // enrichment from the position-reconciler already set negRisk +
      // makerFeeRate + tickSize + minOrderSize from `clob.getMarket(marketId)`.
      log.warn(
        { markets: stillMissing },
        "Reconciler: open positions on markets unknown to the DB and Gamma — telegrams will use short marketId fallback",
      );
    }
  } catch (err: unknown) {
    const errMsg = err instanceof Error ? err.message : String(err);
    log.warn(
      { err: errMsg },
      "Reconciler: orphan-position market_config hydration failed — continuing with regular reconciler output",
    );
    // Reset to the regular reconciler's output so we don't ship a half-
    // populated augmented state to the store.
    augmentedMarketConfigs = { ...reconciled.state.marketConfigs };
    augmentedMarkets = { ...reconciled.state.markets };
  }

  // Backfill `position_opened_events` for any data-api position whose token
  // has no row in the events log yet. The bot's in-memory `openPositions`
  // is already populated above (and the unwind engine reads from there),
  // but the dashboard's cockpit API derives its `openPositionByToken` map
  // from `position_opened_events` directly. Without a row, a hydrated
  // orphan position is invisible to the Unwinding cards even though the
  // bot is actively draining it.
  //
  // Synthetic event semantics:
  //   - timestamp = boot time (data-api doesn't expose per-fill times)
  //   - size = full on-chain balance from data-api
  //   - price = data-api's reported avgPrice
  //   - tickSize / minOrderSize / makerFeeRate / negRisk = from
  //     position-reconciler's CLOB enrichment (so the reducer agrees with
  //     the unwind engine's signing parameters)
  //
  // Idempotent across restarts: we check loadKnownPositionOpenedTokenIds()
  // first and only insert tokens not already in the table.
  try {
    const knownPositionTokenIds = await db.loadKnownPositionOpenedTokenIds();
    const orphanPositions = Object.values(openPositions).filter(
      (p) => !knownPositionTokenIds.has(p.tokenId as string),
    );
    if (orphanPositions.length > 0) {
      const bootTs = new Date();
      for (const p of orphanPositions) {
        try {
          await db.insertPositionOpenedEvent({
            marketId: p.marketId,
            tokenId: p.tokenId,
            negRisk: p.negRisk,
            makerFeeRate: p.makerFeeRate,
            tickSize: p.tickSize,
            minOrderSize: p.minOrderSize,
            size: p.size,
            price: p.avgFillPrice,
            timestamp: bootTs,
          });
        } catch (err: unknown) {
          const errMsg = err instanceof Error ? err.message : String(err);
          log.warn(
            { tokenId: p.tokenId, marketId: p.marketId, err: errMsg },
            "Reconciler: failed to backfill orphan position_opened_event — dashboard will not show this position until next restart",
          );
        }
      }
      log.info(
        {
          backfilled: orphanPositions.map((p) => ({
            tokenId: p.tokenId,
            marketId: p.marketId,
            size: p.size,
            avgPrice: p.avgFillPrice,
          })),
        },
        "Reconciler: backfilled position_opened_events for orphan positions",
      );
    }
  } catch (err: unknown) {
    const errMsg = err instanceof Error ? err.message : String(err);
    log.warn(
      { err: errMsg },
      "Reconciler: position_opened_events backfill failed — dashboard's Unwinding cards may not show every position until next restart, but the unwind engine itself still has the in-memory state it needs",
    );
  }

  const seededState = {
    markets: augmentedMarkets,
    marketConfigs: augmentedMarketConfigs,
    openPositions,
  };

  // ── 3. Start Event Logger ──────────────────────────────────────────
  const eventLogger = createEventLogger({
    db,
    bus,
    log: log.child("event-logger"),
  });
  eventLoggerRef = eventLogger;

  // ── 4. Wire State Store ────────────────────────────────────────────
  const store = createStateStore(bus, config, seededState);
  storeRef = store;

  // ── 4b. Wire Event Notifier (Telegram, optional) ───────────────────
  // `notifier` was already created in step 1d (hoisted so the boot
  // reconciler could use it). Here we just hook it up to the bus for
  // fill/dump/unwind notifications.
  const eventNotifier = createEventNotifier({
    bus,
    store,
    notifier,
    log: log.child("event-notifier"),
    explorerTxBaseUrl: config.chain.explorerTxBaseUrl,
  });
  eventNotifierRef = eventNotifier;
  void notifier.notify("🚀 <b>Polymarket LP bot</b> started");

  // ── 5. Create WS Adapters ──────────────────────────────────────────
  const marketWs = createWsClobMarketAdapter({
    apiConfig: config.api,
    log: log.child("market-ws"),
  });
  const userWs = createWsClobUserAdapter({
    apiConfig: config.api,
    log: log.child("user-ws"),
  });

  // ── 6. Create & Start Engines ──────────────────────────────────────
  // Order matters:
  //   data-feed → fill-handler → snapshot →
  //   reward-scanner → event-schedule → lp-spread → order-manager →
  //   tick (last)
  //
  // reward-scanner is before event-schedule so markets are populated
  // before the scheduler checks their event times.
  //
  // lp-spread is before order-manager so spread events are emitted
  // before the manager tries to place orders.

  const userWsAuth = {
    credentials: clobAdapter.credentials,
    markets: Object.keys(store.getState().markets),
  };

  const dataFeedEngine = createDataFeedEngine({
    bus,
    store,
    wsAdapter: marketWs,
    log: log.child("data-feed"),
  });

  // Hoisted reference so the periodic orphan-order reconciler can ask
  // the unwind engine for its tracked passive ASKs (see step 6 below).
  // The engine is still wired into the engines[] array — capturing the
  // ref doesn't change its lifecycle.
  const unwindEngine = createUnwindEngine({
    bus,
    store,
    clobAdapter,
    chainAdapter,
    notifier,
    log: log.child("unwind"),
    intervalMs: config.unwind.intervalMs,
    stopLossThreshold: config.unwind.stopLossThreshold,
    maxDumpSlippage: config.unwind.maxDumpSlippage,
    // Independent of the scanner's skip-quoting window — see
    // UnwindConfig.preEventFakThresholdHours for the rationale.
    preEventFakBufferMs:
      config.unwind.preEventFakThresholdHours * 60 * 60 * 1_000,
    fallbackAbsoluteTimeoutMs: config.unwind.fallbackAbsoluteTimeoutMs,
  });

  // Quoting engines are the three responsible for "go quote a market":
  //   • reward-scanner discovers candidate markets
  //   • lp-spread emits target bid/ask prices
  //   • order-manager places + maintains the actual quotes
  //
  // In `operatingMode: "unwind_only"` they are NOT started. Anything else
  // (data feed, fill handler, unwind engine, snapshot, event schedule,
  // tick, periodic orphan reconciler) still runs — so existing positions
  // continue to drain via the unwind engine and any LP orders left on
  // CLOB at the moment of the flip get nuked by the boot reconciler
  // (which cancels every CLOB-open order unconditionally) and any that
  // re-appear later are caught by the periodic orphan sweep. The unwind
  // engine reads its books via HTTP `getOrderbook`, independent of the
  // user-WS subscription set, so unwind FAKs work on every position
  // regardless of the WS scope at boot.
  //
  // Each quoting engine is constructed (or set to null) here and
  // dropped from the engines array by the trailing `.filter`. Naming
  // them explicitly — rather than splicing two slices of a sub-array
  // into the engines list — keeps the engine ordering obvious and makes
  // future re-orderings (or additions of a 4th quoting engine) safe.
  const isUnwindOnly = config.operatingMode === "unwind_only";
  log.info(
    { operatingMode: config.operatingMode, quotingEnabled: !isUnwindOnly },
    "Operating mode resolved",
  );

  const rewardScannerEngine: Engine | null = isUnwindOnly ? null : createRewardScannerEngine({
    bus,
    store,
    config,
    rewardsAdapter,
    wsAdapter: userWs,
    db,
    log: log.child("reward-scanner"),
    getBook: (marketId) => dataFeedEngine.getBook(marketId),
  });
  const lpSpreadEngine: Engine | null = isUnwindOnly ? null : createLpSpreadEngine({
    bus,
    store,
    getBook: (marketId) => dataFeedEngine.getBook(marketId),
    log: log.child("lp-spread"),
  });
  const orderManagerEngine: Engine | null = isUnwindOnly ? null : createOrderManagerEngine({
    bus,
    store,
    config,
    clobAdapter,
    chainAdapter,
    getBook: (marketId) => dataFeedEngine.getBook(marketId),
    log: log.child("order-manager"),
  });

  // event-schedule is kept on in unwind-only mode because the unwind
  // engine consults schedule data for the pre-event FAK gate; ditto
  // snapshot (keeps the dashboard live) and tick (heartbeats).
  const engines: ReadonlyArray<Engine> = [
    dataFeedEngine,
    createFillHandlerEngine({
      bus,
      store,
      wsAdapter: userWs,
      auth: userWsAuth,
      clobAdapter,
      notifier,
      log: log.child("fill-handler"),
    }),
    unwindEngine,
    createSnapshotEngine({
      bus,
      store,
      db,
      log: log.child("snapshot"),
    }),
    rewardScannerEngine,
    createEventScheduleEngine({
      bus,
      store,
      log: log.child("event-schedule"),
    }),
    lpSpreadEngine,
    orderManagerEngine,
    createTickEngine({
      bus,
      store,
      config,
      db,
      log: log.child("tick"),
    }),
  ].filter((e): e is Engine => e !== null);
  enginesRef = engines;

  for (const engine of engines) {
    await engine.start();
  }

  // All engines are listening — run onReady hooks (e.g. spread startup sweep)
  for (const engine of engines) {
    engine.onReady?.();
  }

  // ── 6. Periodic orphan-order reconcile ────────────────────────────
  // Every 60 s, diff Polymarket's open-orders truth against the bot's
  // tracked-orderId union (LP active + unwind passive ASKs). Anything
  // live on Polymarket but untracked, older than the 60 s grace
  // window, gets cancelled. Catches the "cancel-said-success-but-still-
  // live" failure mode that bit us on Detroit Tigers.
  //
  // Ref to the interval is captured for shutdown so we don't leak the
  // timer when SIGINT/SIGTERM fire.
  const orphanReconcileInterval = setInterval(() => {
    void reconcileOrphanOrders({
      clob: clobAdapter,
      store,
      db,
      log: log.child("orphan-reconcile"),
      notifier,
      getUnwindPassiveAskIds: () => unwindEngine.getTrackedPassiveAskIds(),
    }).catch((err: unknown) => {
      log.error(
        { err: err instanceof Error ? err.message : String(err) },
        "Orphan reconcile: tick threw",
      );
    });
  }, 60_000);
  orphanReconcileIntervalRef = orphanReconcileInterval;

  log.info(
    {
      activeMarkets: Object.keys(store.getState().markets).length,
      maxMarkets: config.rewardScanner.maxActiveMarkets,
    },
    "LP Bot is running",
  );
}

main().catch((err: unknown) => {
  const msg = err instanceof Error ? err.message : String(err);
  console.error(`\n[FATAL] LP Bot failed to start: ${msg}\n`);
  process.exit(1);
});
