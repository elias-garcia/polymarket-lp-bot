import type EventEmitter from "eventemitter3";
import type {
  BotEvents,
  RewardMarketsUpdatedEvent,
  ScannerRunEvent,
  MarketPhaseChangedEvent,
} from "../domain/events";
import type { MarketId } from "../domain/market";
import type { Config, LpMarketConfig } from "../domain/config";
import type { MarketPhase } from "../domain/state";
import type { StateStore } from "../core/state";
import type { HttpRewardsAdapter, SkippedMarket } from "../adapters/http-rewards";
import type { DbAdapter } from "../adapters/db";
import type { LogAdapter } from "../domain/log";
import type { Engine } from "./index";

/**
 * Reward Scanner Engine.
 *
 * Single responsibility: keep the active market set equal to the top N
 * reward-eligible markets at all times.
 *
 * Algorithm (runs on startup + every pollIntervalMs):
 *  1. Fetch all reward markets → filter by config criteria → sort by rewardScore DESC
 *  2. Desired set = top maxActiveMarkets valid markets
 *  3. Diff against current active set → toRemove / toAdd / toUpdate
 *  4. Emit market:removed for removals (order manager cancels orders)
 *  5. Update state atomically via markets:refreshed
 *  6. Sync DB
 *
 * Immediate re-scan is also triggered when a market transitions to
 * DISABLED — a slot has freed and we want to fill it
 * without waiting up to pollIntervalMs.
 */

export type RewardScannerEngineDeps = {
  bus: EventEmitter<BotEvents>;
  store: StateStore;
  config: Config;
  rewardsAdapter: HttpRewardsAdapter;
  db: DbAdapter;
  log: LogAdapter;
};

// Phases that free a quoting slot and should trigger an immediate re-scan
const SLOT_FREEING_PHASES = new Set<MarketPhase>(["DISABLED"]);

export function createRewardScannerEngine({
  bus,
  store,
  config,
  rewardsAdapter,
  db,
  log,
}: RewardScannerEngineDeps): Engine {
  let pollTimer: ReturnType<typeof setInterval> | null = null;
  let isScanning = false;

  // Tracks how many consecutive scans each currently-active market has been
  // absent from the rewards API. Reset to 0 when the market reappears.
  // A market is only removed once this count reaches absentScanTolerance.
  const absentScanCounts = new Map<string, number>();

  // ─── Scanner Candidates Write ─────────────────────────────────────

  /**
   * Write the full ranked candidate list to DB for the debug/scanner page.
   * Every valid config gets an outcome label; skipped markets are appended.
   */
  async function writeScannerCandidates(
    allConfigs: LpMarketConfig[],
    skipped: SkippedMarket[],
    toAdd: LpMarketConfig[],
    toUpdate: LpMarketConfig[],
    currentIds: Set<string>,
    currentConfigs: Record<string, LpMarketConfig>,
    desiredIds: Set<string>,
    scannedAt: Date,
    tolerance: number,
  ): Promise<void> {
    const toAddSet = new Set(toAdd.map((m) => m.marketId));
    const toUpdateSet = new Set(toUpdate.map((m) => m.marketId));
    const candidateApiIds = new Set<string>(allConfigs.map((m) => m.marketId));

    type Row = {
      marketId: string;
      title: string;
      ratePerDay: number;
      competitiveness: number;
      rewardScore: number;
      rewardsMaxSpread: number;
      outcome: string;
      outcomeDetail: string | null;
      eventStartTime: string | null;
      minOrderSize: number | null;
      volume24h: number;
      depthBidUsdc: number;
      depthAskUsdc: number;
      fillRisk: number;
      compositeScore: number;
    };

    const rows: Row[] = [];

    for (const cfg of allConfigs) {
      let outcome: string;
      if (toAddSet.has(cfg.marketId)) {
        outcome = "activated";
      } else if (toUpdateSet.has(cfg.marketId)) {
        outcome = "updated";
      } else if (currentIds.has(cfg.marketId) && desiredIds.has(cfg.marketId)) {
        outcome = "already_active";
      } else {
        // Valid market but ranked below the top-N cutoff
        outcome = "not_selected";
      }
      rows.push({
        marketId: cfg.marketId,
        title: cfg.title,
        ratePerDay: cfg.ratePerDay,
        competitiveness: cfg.competitiveness,
        rewardScore: cfg.rewardScore,
        rewardsMaxSpread: cfg.rewardsMaxSpread,
        outcome,
        outcomeDetail: null,
        eventStartTime: cfg.eventStartTime ?? null,
        minOrderSize: cfg.minOrderSize,
        volume24h: cfg.volume24h,
        depthBidUsdc: cfg.depthBidUsdc,
        depthAskUsdc: cfg.depthAskUsdc,
        fillRisk: cfg.fillRisk,
        compositeScore: cfg.compositeScore,
      });
    }

    // Include currently-managed markets absent from the API this cycle
    // (e.g. game just started, transient API gap). Without this the debug
    // page would show nothing for them even though the bot is still quoting.
    for (const [id, cfg] of Object.entries(currentConfigs)) {
      if (!candidateApiIds.has(id)) {
        const absentCount = absentScanCounts.get(id) ?? 0;
        rows.push({
          marketId: id,
          title: cfg.title,
          ratePerDay: cfg.ratePerDay,
          competitiveness: cfg.competitiveness,
          rewardScore: cfg.rewardScore,
          rewardsMaxSpread: cfg.rewardsMaxSpread,
          outcome: "active_absent",
          outcomeDetail: `absent from rewards API (${absentCount.toString()}/${tolerance.toString()} scans)`,
          eventStartTime: cfg.eventStartTime ?? null,
          minOrderSize: cfg.minOrderSize,
          volume24h: cfg.volume24h,
          depthBidUsdc: cfg.depthBidUsdc,
          depthAskUsdc: cfg.depthAskUsdc,
          fillRisk: cfg.fillRisk,
          compositeScore: cfg.compositeScore,
        });
      }
    }

    for (const sk of skipped) {
      let outcomeDetail: string | null = null;
      if (sk.reason === "capital_too_low" && sk.minOrderSize !== undefined) {
        outcomeDetail = `min=$${sk.minOrderSize}${sk.capitalNeeded !== undefined ? ` need=$${sk.capitalNeeded}` : ""}`;
      } else if (sk.reason === "sv_too_high" && sk.svRatio !== undefined) {
        outcomeDetail = `s/v=${sk.svRatio.toFixed(2)}`;
      } else if (sk.reason === "no_depth_room" && sk.svRatio !== undefined) {
        outcomeDetail = `s/v=${sk.svRatio.toFixed(2)} maxTicks=0`;
      } else if (sk.reason === "spread_too_narrow" && sk.rewardsMaxSpread !== undefined) {
        outcomeDetail = `v=${(sk.rewardsMaxSpread * 100).toFixed(1)}%`;
      }
      rows.push({
        marketId: sk.conditionId,
        title: sk.title,
        ratePerDay: sk.ratePerDay,
        competitiveness: sk.competitiveness,
        rewardScore: sk.rewardScore,
        rewardsMaxSpread: 0,
        outcome: `skipped_${sk.reason}`,
        outcomeDetail,
        eventStartTime: sk.eventStartTime ?? null,
        minOrderSize: sk.minOrderSize ?? null,
        volume24h: sk.volume24h ?? 0,
        depthBidUsdc: sk.depthBidUsdc ?? 0,
        depthAskUsdc: sk.depthAskUsdc ?? 0,
        fillRisk: sk.fillRisk ?? 0,
        compositeScore: sk.compositeScore ?? 0,
      });
    }

    rows.sort((a, b) => b.compositeScore - a.compositeScore);
    const ranked = rows.map((r, i) => ({ ...r, rank: i + 1 }));

    await db.insertScannerCandidates(ranked, scannedAt).catch((err: unknown) => {
      log.error({ error: err }, "Failed to write scanner candidates");
    });
  }

  // ─── Helpers ──────────────────────────────────────────────────────

  function hasParamsChanged(
    fresh: LpMarketConfig,
    existing: LpMarketConfig | undefined,
  ): boolean {
    if (existing === undefined) return true;
    return (
      fresh.ratePerDay !== existing.ratePerDay ||
      fresh.rewardsMaxSpread !== existing.rewardsMaxSpread ||
      fresh.minOrderSize !== existing.minOrderSize ||
      fresh.competitiveness !== existing.competitiveness ||
      fresh.rewardScore !== existing.rewardScore
    );
  }

  // ─── Main Scan ────────────────────────────────────────────────────

  async function scan(): Promise<void> {
    if (isScanning) {
      log.debug({}, "Scan already in progress, skipping");
      return;
    }
    isScanning = true;

    try {
      const { rewardScanner } = config;

      log.info({}, "Reward scanner: fetching market configs");

      const { configs: allConfigs, skipped } =
        await rewardsAdapter.fetchMarketConfigs();

      // ── Capital warning ─────────────────────────────────────────
      const capitalSkipped = skipped.filter((s) => s.reason === "capital_too_low");
      const capitalToUnlockNext = capitalSkipped.length > 0
        ? Math.min(...capitalSkipped.map((s) => s.capitalNeeded ?? Infinity))
        : null;

      if (capitalSkipped.length > 0) {
        const top = capitalSkipped[0];
        log.warn(
          {
            skippedDueToCapital: capitalSkipped.length,
            topSkippedMarket: top?.title,
            topSkippedMinOrderSize: top?.minOrderSize,
            topSkippedCapitalNeeded: top?.capitalNeeded,
            capitalToUnlockNext,
          },
          `${capitalSkipped.length.toString()} market(s) skipped — capital too low`,
        );
      }

      // ── Desired set = top maxActiveMarkets valid markets ─────────
      // Sort by compositeScore (rewardScore adjusted for fill risk).
      // Markets with low volume and deep books rank higher.
      allConfigs.sort((a, b) => b.compositeScore - a.compositeScore);
      const desired = allConfigs.slice(0, rewardScanner.maxActiveMarkets);
      const desiredIds = new Set<string>(desired.map((m) => m.marketId));

      const state = store.getState();
      const currentConfigs = state.marketConfigs;
      const currentIds = new Set(Object.keys(currentConfigs));

      // ── Diff ─────────────────────────────────────────────────────
      // apiIds = every market the rewards API returned this scan, regardless of
      // whether it passed filters. An active market is only "absent" if the API
      // didn't return it at all — not just because it failed a depth/spread check.
      const apiIds = new Set<string>([
        ...allConfigs.map((m) => m.marketId),
        ...skipped.map((s) => s.conditionId),
      ]);
      const tolerance = rewardScanner.absentScanTolerance ?? 2;

      // Update absent-scan counters for currently-active markets.
      // Markets present in the API reset to 0; absent ones increment.
      for (const id of currentIds) {
        if (apiIds.has(id)) {
          absentScanCounts.delete(id);
        } else {
          absentScanCounts.set(id, (absentScanCounts.get(id) ?? 0) + 1);
          const absentCount = absentScanCounts.get(id)!;
          if (absentCount < tolerance) {
            log.info(
              { marketId: id, absentCount, tolerance, title: currentConfigs[id]?.title },
              "Active market absent from rewards API — applying grace period",
            );
          }
        }
      }

      const toRemove = [...currentIds].filter((id) => {
        if (desiredIds.has(id)) return false;          // still desired — keep it
        if (!apiIds.has(id)) {
          // Absent from API — only remove once tolerance is reached
          return (absentScanCounts.get(id) ?? 0) >= tolerance;
        }
        return true; // present in API but outranked — remove immediately
      }) as MarketId[];

      // Clean up counters for markets that are actually being removed
      for (const id of toRemove) {
        absentScanCounts.delete(id);
      }

      const toAdd = desired.filter((m) => !currentIds.has(m.marketId));
      const toUpdate = desired.filter(
        (m) => currentIds.has(m.marketId) && hasParamsChanged(m, currentConfigs[m.marketId]),
      );

      // ── Scan summary log ─────────────────────────────────────────
      // One structured line showing the full picture: who's active, who's
      // coming in, who's going out, and the top candidates considered.
      log.info(
        {
          active: desired.map((m) => ({
            title: m.title,
            score: parseFloat(m.compositeScore.toFixed(2)),
            reward: parseFloat(m.rewardScore.toFixed(2)),
            fillRisk: parseFloat(m.fillRisk.toFixed(1)),
            rate: m.ratePerDay,
            competitiveness: parseFloat(m.competitiveness.toFixed(3)),
            isNew: !currentIds.has(m.marketId),
          })),
          removing: toRemove.map((id) => ({
            title: currentConfigs[id]?.title ?? id,
            score: parseFloat((currentConfigs[id]?.compositeScore ?? 0).toFixed(2)),
          })),
          nextBest: allConfigs.slice(rewardScanner.maxActiveMarkets, rewardScanner.maxActiveMarkets + 3).map((m) => ({
            title: m.title,
            score: parseFloat(m.compositeScore.toFixed(2)),
            fillRisk: parseFloat(m.fillRisk.toFixed(1)),
          })),
          validTotal: allConfigs.length,
          skippedTotal: skipped.length,
        },
        "Reward scanner: scan complete",
      );

      const now = new Date();

      // ── Write debug candidates (always, even on no-change) ───────
      await writeScannerCandidates(
        allConfigs, skipped, toAdd, toUpdate,
        currentIds, currentConfigs, desiredIds, now, tolerance,
      );

      // ── Early exit if nothing changed ────────────────────────────
      if (toRemove.length === 0 && toAdd.length === 0 && toUpdate.length === 0) {
        bus.emit("reward:scan-run", {
          configsReturned: allConfigs.length,
          liveSlotsBeforeRun: currentIds.size,
          availableSlots: Math.max(0, rewardScanner.maxActiveMarkets - currentIds.size),
          added: [],
          removed: [],
          updated: [],
          noChange: true,
          skippedCount: skipped.length,
          skippedDueToCapital: capitalSkipped.length,
          capitalToUnlockNext,
          timestamp: now,
        } satisfies ScannerRunEvent);
        return;
      }

      // ── DB writes ────────────────────────────────────────────────
      for (const cfg of toAdd) {
        await db.upsertMarketConfig(cfg, "ELIGIBLE", cfg.rewardScore);
      }
      for (const cfg of toUpdate) {
        const currentPhase = state.markets[cfg.marketId]?.phase ?? "ACTIVE";
        await db.upsertMarketConfig(cfg, currentPhase, cfg.rewardScore);
      }
      for (const marketId of toRemove) {
        await db.updateMarketConfigStatus(marketId, "DISABLED");
      }

      // ── Build updated marketConfigs map ──────────────────────────
      const updatedById = new Map<string, LpMarketConfig>(toUpdate.map((c) => [c.marketId, c]));
      const toRemoveSet = new Set<string>(toRemove);
      const newMarketConfigs: Record<string, LpMarketConfig> = {};

      for (const [id, cfg] of Object.entries(currentConfigs)) {
        if (!toRemoveSet.has(id)) {
          newMarketConfigs[id] = updatedById.get(id) ?? cfg;
        }
      }
      for (const cfg of toAdd) {
        newMarketConfigs[cfg.marketId] = cfg;
      }

      // ── Emit events ──────────────────────────────────────────────

      // market:removed → order manager cancels orders for each removed market
      for (const marketId of toRemove) {
        bus.emit("market:removed", {
          marketId,
          reason: "reward_ended",
          timestamp: now,
        });
      }

      // markets:refreshed → state store updates in-memory market set atomically
      bus.emit("markets:refreshed", { markets: newMarketConfigs, timestamp: now });

      bus.emit("reward:scan-run", {
        configsReturned: allConfigs.length,
        liveSlotsBeforeRun: currentIds.size,
        availableSlots: Math.max(0, rewardScanner.maxActiveMarkets - currentIds.size),
        added: toAdd.map((m) => ({
          marketId: m.marketId,
          title: m.title,
          rewardScore: m.rewardScore,
          ratePerDay: m.ratePerDay,
          competitiveness: m.competitiveness,
          rewardsMaxSpread: m.rewardsMaxSpread,
        })),
        removed: toRemove,
        updated: toUpdate.map((m) => ({
          marketId: m.marketId,
          ratePerDay: m.ratePerDay,
          competitiveness: m.competitiveness,
          rewardsMaxSpread: m.rewardsMaxSpread,
        })),
        noChange: false,
        skippedCount: skipped.length,
        skippedDueToCapital: capitalSkipped.length,
        capitalToUnlockNext,
        timestamp: now,
      } satisfies ScannerRunEvent);

      const updatedEvent: RewardMarketsUpdatedEvent = {
        added: toAdd,
        removed: toRemove,
        updated: toUpdate,
        timestamp: now,
      };
      bus.emit("reward:markets-updated", updatedEvent);

    } catch (err: unknown) {
      log.error({ error: err }, "Reward scanner: scan failed");
    } finally {
      isScanning = false;
    }
  }

  // ─── Phase Change Handler ─────────────────────────────────────────

  function onMarketPhaseChanged(event: MarketPhaseChangedEvent): void {
    // Sync phase to DB on every transition
    void db.updateMarketConfigStatus(event.marketId, event.newPhase).catch((err: unknown) => {
      log.error(
        { error: err, marketId: event.marketId, phase: event.newPhase },
        "Failed to update market config status in DB",
      );
    });

    // Trigger an immediate scan when a slot is freed so we can fill it
    // right away rather than waiting up to pollIntervalMs.
    if (SLOT_FREEING_PHASES.has(event.newPhase)) {
      log.info(
        { marketId: event.marketId, phase: event.newPhase },
        "Market freed a slot — triggering immediate scan",
      );
      void scan();
    }
  }

  return {
    start(): Promise<void> {
      bus.on("market:phase-changed", onMarketPhaseChanged);
      log.info(
        { pollIntervalMs: config.rewardScanner.pollIntervalMs },
        "Reward scanner engine started",
      );
      return Promise.resolve();
    },

    onReady(): void {
      void scan();
      pollTimer = setInterval(() => {
        void scan();
      }, config.rewardScanner.pollIntervalMs);
    },

    async stop(): Promise<void> {
      bus.removeListener("market:phase-changed", onMarketPhaseChanged);
      if (pollTimer !== null) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
      log.info({}, "Reward scanner engine stopped");
    },
  };
}
