import type EventEmitter from "eventemitter3";
import type {
  BotEvents,
  RewardMarketsUpdatedEvent,
  ScannerRunEvent,
  MarketPhaseChangedEvent,
  MarketFillTrippedEvent,
} from "../domain/events";
import type { MarketId } from "../domain/market";
import type { Config, LpMarketConfig } from "../domain/config";
import type { MarketPhase } from "../domain/state";
import type { StateStore } from "../core/state";
import type { HttpRewardsAdapter, SkippedMarket } from "../adapters/http-rewards";
import type { WsClobUserAdapter } from "../adapters/ws-clob";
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
  /**
   * User WS adapter — used to subscribe to new markets BEFORE emitting
   * markets:refreshed, guaranteeing fills are never missed during the
   * window between market activation and order placement.
   */
  wsAdapter: WsClobUserAdapter;
  db: DbAdapter;
  log: LogAdapter;
};

// Phases that free a quoting slot and should trigger an immediate re-scan.
// FILL_TRIPPED: market is permanently discarded this session — fill the freed slot immediately.
// DISABLED: normal rotation or hard circuit-trip — fill freed slot immediately.
const SLOT_FREEING_PHASES = new Set<MarketPhase>(["DISABLED", "FILL_TRIPPED"]);

export function createRewardScannerEngine({
  bus,
  store,
  config,
  rewardsAdapter,
  wsAdapter,
  db,
  log,
}: RewardScannerEngineDeps): Engine {
  let pollTimer: ReturnType<typeof setInterval> | null = null;
  let stuckCheckTimer: ReturnType<typeof setInterval> | null = null;
  let isScanning = false;

  // Tracks how many consecutive scans each currently-active market has been
  // absent from the rewards API. Reset to 0 when the market reappears.
  // A market is only removed once this count reaches absentScanTolerance.
  const absentScanCounts = new Map<string, number>();

  // ─── Stuck-market watchdog state ─────────────────────────────────────
  // zeroOrderSince: timestamp (ms) when an ACTIVE market first showed 0 orders.
  //   Reset when orders appear or the market leaves ACTIVE phase.
  // forceEvictMarkets: markets to exclude from rankableConfigs on the next scan,
  //   causing them to be rotated out and replaced by the next-best candidate.
  //   Consumed (cleared) at the start of each scan run.
  const zeroOrderSince = new Map<MarketId, number>();
  const forceEvictMarkets = new Set<MarketId>();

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
      bidVol24h: number;
      depthBidUsdc: number;
      depthAskUsdc: number;
      queueAheadUsdc: number;
      fillRisk: number;
      marketShareFactor: number;
      expectedDailyReward: number;
      expectedFillsPerDay: number;
      dumpCostPerDay: number;
      feeCostPerDay: number;
      compositeScore: number;
      shieldUsdc: number;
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
        bidVol24h: cfg.bidVol24h,
        depthBidUsdc: cfg.depthBidUsdc,
        depthAskUsdc: cfg.depthAskUsdc,
        queueAheadUsdc: cfg.queueAheadUsdc,
        fillRisk: cfg.fillRisk,
        marketShareFactor: cfg.marketShareFactor,
        expectedDailyReward: cfg.expectedDailyReward,
        expectedFillsPerDay: cfg.expectedFillsPerDay,
        dumpCostPerDay: cfg.dumpCostPerDay,
        feeCostPerDay: cfg.feeCostPerDay,
        compositeScore: cfg.compositeScore,
        shieldUsdc: cfg.shieldUsdc,
      });
    }

    // Include currently-managed markets absent from the API this cycle
    // (e.g. game just started, transient API gap). Without this the debug
    // page would show nothing for them even though the bot is still quoting.
    // Exclude markets that appeared in the skipped list — those are deliberate
    // filter rejections, not transient absences, and will render under their
    // own skip-reason row to avoid duplicates.
    const skippedIds = new Set(skipped.map((s) => s.conditionId));
    for (const [id, cfg] of Object.entries(currentConfigs)) {
      if (!candidateApiIds.has(id) && !skippedIds.has(id)) {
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
        bidVol24h: cfg.bidVol24h,
          depthBidUsdc: cfg.depthBidUsdc,
          depthAskUsdc: cfg.depthAskUsdc,
          queueAheadUsdc: cfg.queueAheadUsdc,
          fillRisk: cfg.fillRisk,
          marketShareFactor: cfg.marketShareFactor,
          expectedDailyReward: cfg.expectedDailyReward,
          expectedFillsPerDay: cfg.expectedFillsPerDay,
          dumpCostPerDay: cfg.dumpCostPerDay,
          feeCostPerDay: cfg.feeCostPerDay,
          compositeScore: cfg.compositeScore,
          shieldUsdc: cfg.shieldUsdc,
        });
      }
    }

    for (const sk of skipped) {
      let outcomeDetail: string | null = null;
      if (sk.reason === "capital_too_low" && sk.minOrderSize !== undefined) {
        outcomeDetail = `min=$${sk.minOrderSize}${sk.capitalNeeded !== undefined ? ` need=$${sk.capitalNeeded}` : ""}`;
      } else if (sk.reason === "shield_unsatisfiable") {
        outcomeDetail = "insufficient in-zone bid depth";
      } else if (sk.reason === "zone_too_narrow") {
        outcomeDetail = "bid-ask spread exceeds 2× rewards max-spread";
      } else if (sk.reason === "high_maker_fee" && sk.makerFeeRate !== undefined) {
        outcomeDetail = `${sk.makerFeeRate} bps (${(sk.makerFeeRate / 100).toFixed(1)}%)`;
      } else if (sk.reason === "clob_failed" && sk.clobError !== undefined) {
        outcomeDetail = sk.clobError;
      } else if (sk.reason === "thin_dump_book") {
        outcomeDetail = "bid book too thin to dump safely after a fill";
      }
      rows.push({
        marketId: sk.conditionId,
        title: sk.title,
        ratePerDay: sk.ratePerDay,
        competitiveness: sk.competitiveness,
        rewardScore: sk.rewardScore,
        rewardsMaxSpread: sk.rewardsMaxSpread ?? 0,
        outcome: `skipped_${sk.reason}`,
        outcomeDetail,
        eventStartTime: sk.eventStartTime ?? null,
        minOrderSize: sk.minOrderSize ?? null,
        volume24h: sk.volume24h ?? 0,
        bidVol24h: sk.bidVol24h ?? 0,
        depthBidUsdc: sk.depthBidUsdc ?? 0,
        depthAskUsdc: sk.depthAskUsdc ?? 0,
        queueAheadUsdc: sk.queueAheadUsdc ?? 0,
        fillRisk: sk.fillRisk ?? 0,
        marketShareFactor: sk.marketShareFactor ?? 0,
        expectedDailyReward: sk.expectedDailyReward ?? 0,
        expectedFillsPerDay: sk.expectedFillsPerDay ?? 0,
        dumpCostPerDay: sk.dumpCostPerDay ?? 0,
        feeCostPerDay: sk.feeCostPerDay ?? 0,
        compositeScore: sk.compositeScore ?? 0,
        shieldUsdc: sk.shieldUsdc ?? 0,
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

  // ─── Stuck-market watchdog ────────────────────────────────────────
  //
  // Runs every 10 s. An ACTIVE market with 0 resting orders for longer than
  // stuckMarketThresholdMs is permanently stuck — typically because the depth
  // shield cannot be satisfied after the book thinned out, yet no normal signal
  // (phase change, fill trip, reward API removal) exists to rotate it out.
  //
  // Resolution: mark it for force-eviction and trigger an immediate scan, which
  // excludes it from rankableConfigs so the next-best candidate fills its slot.

  function checkStuckMarkets(): void {
    const state = store.getState();
    const now = Date.now();
    const threshold = config.rewardScanner.stuckMarketThresholdMs ?? 60_000;

    for (const [marketId, market] of Object.entries(state.markets)) {
      // Only watch ACTIVE markets — other phases handle their own cleanup.
      if (market.phase !== "ACTIVE") {
        zeroOrderSince.delete(marketId as MarketId);
        continue;
      }

      const hasOrders = Object.keys(market.activeOrders).length > 0;

      if (hasOrders) {
        // Market is healthy — reset the clock.
        zeroOrderSince.delete(marketId as MarketId);
        continue;
      }

      const first = zeroOrderSince.get(marketId as MarketId);
      if (first === undefined) {
        // First time we've seen 0 orders for this market — start the clock.
        zeroOrderSince.set(marketId as MarketId, now);
        continue;
      }

      const idleMs = now - first;
      if (idleMs < threshold) {
        // Within grace period — log at debug only to avoid noise.
        log.debug(
          { marketId, idleSecs: Math.round(idleMs / 1_000), thresholdSecs: Math.round(threshold / 1_000) },
          "Stuck-market watchdog: ACTIVE market has 0 orders (within grace period)",
        );
        continue;
      }

      // Threshold exceeded — force-evict this market on the next scan.
      const title = state.marketConfigs[marketId]?.title ?? marketId;
      log.warn(
        {
          marketId,
          title,
          idleSecs: Math.round(idleMs / 1_000),
          thresholdSecs: Math.round(threshold / 1_000),
        },
        "Stuck-market watchdog: ACTIVE market has had 0 orders too long — force-evicting and rescanning",
      );

      zeroOrderSince.delete(marketId as MarketId);
      forceEvictMarkets.add(marketId as MarketId);
      void scan();
    }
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

      // Read current state BEFORE fetching configs so we can tell the adapter
      // which markets already have an open order in the book. This prevents
      // double-counting in the share-factor formula: for active markets, our Q
      // is already inside existingQ — using ourQ / existingQ (not + ourQ).
      const state = store.getState();
      const currentConfigs = state.marketConfigs;
      const currentIds = new Set(Object.keys(currentConfigs));

      log.info({}, "Reward scanner: fetching market configs");

      const { configs: allConfigs, skipped } =
        await rewardsAdapter.fetchMarketConfigs(currentIds);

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

      // Filter out FILL_TRIPPED markets before ranking — they are permanently
      // blacklisted for the rest of this session and must never be re-added.
      // The state reducer (reduceMarketsRefreshed) provides a belt-and-suspenders
      // guard, but filtering here prevents them from polluting the desired set
      // and consuming a slot that should go to a safer market.
      const trippedIds = new Set(
        Object.entries(state.markets)
          .filter(([, m]) => m.phase === "FILL_TRIPPED")
          .map(([id]) => id),
      );

      // Consume the force-evict set atomically: snapshot it, clear immediately,
      // then exclude those markets from ranking so the next-best candidate fills
      // their slot in this scan run. This must happen BEFORE the desired slice
      // so that force-evicted markets are not counted toward maxActiveMarkets.
      const forceEvictSnapshot = new Set(forceEvictMarkets);
      forceEvictMarkets.clear();
      if (forceEvictSnapshot.size > 0) {
        for (const id of forceEvictSnapshot) {
          log.info(
            { marketId: id, title: currentConfigs[id]?.title },
            "Reward scanner: force-evicting stuck market from ranking candidates",
          );
        }
      }

      const rankableConfigs = (trippedIds.size > 0 || forceEvictSnapshot.size > 0)
        ? allConfigs.filter((m) => !trippedIds.has(m.marketId) && !forceEvictSnapshot.has(m.marketId))
        : allConfigs;

      rankableConfigs.sort((a, b) => b.compositeScore - a.compositeScore);
      // Positive-EV gate: compositeScore = expectedDailyReward − dumpCost − feeCost.
      // A negative score means expected fill costs exceed expected rewards —
      // entering such a market is strictly worse than leaving the slot empty
      // (idle USDC has zero opportunity cost here). So we filter before the
      // top-N slice rather than relying on the sort alone. Rare in practice,
      // but happens on hot markets where dump cost dominates.
      const positiveEvConfigs = rankableConfigs.filter((m) => m.compositeScore > 0);
      const negativeEvCount = rankableConfigs.length - positiveEvConfigs.length;
      if (negativeEvCount > 0) {
        log.info(
          {
            negativeEvCount,
            positiveEvCount: positiveEvConfigs.length,
            worstScore: rankableConfigs[rankableConfigs.length - 1]?.compositeScore,
          },
          "Reward scanner: excluded negative-EV markets from desired set",
        );
      }
      const desired = positiveEvConfigs.slice(0, rewardScanner.maxActiveMarkets);
      const desiredIds = new Set<string>(desired.map((m) => m.marketId));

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

      // ── Cap enforcement ───────────────────────────────────────────
      // The grace-period logic can let a market stay active beyond the cap:
      // if both desired slots are new, the grace-period market is kept AND
      // both new markets are added → active set grows to maxActiveMarkets+N.
      //
      // Example (maxActiveMarkets=2):
      //   current = {A (grace period), B}
      //   desired = {C (new), D (new)}
      //   toRemove = [B]   ← A survives because absent count < tolerance
      //   toAdd    = [C, D]
      //   projected = 2 - 1 + 2 = 3  ← exceeds cap!
      //
      // Fix: if projected size > cap, force-evict the weakest grace-period
      // markets (those absent from API but within tolerance) to make room.
      const projectedSize = currentIds.size - toRemove.length + toAdd.length;
      if (projectedSize > rewardScanner.maxActiveMarkets) {
        const overCount = projectedSize - rewardScanner.maxActiveMarkets;
        // Candidates: current markets not in desired and not already in toRemove
        // (i.e., markets that survived only because of the grace period)
        const graceHeld = [...currentIds]
          .filter((id) => !desiredIds.has(id) && !toRemove.includes(id as MarketId))
          .sort(
            (a, b) =>
              (currentConfigs[a]?.compositeScore ?? 0) - (currentConfigs[b]?.compositeScore ?? 0),
          ) as MarketId[];
        const forceEvict = graceHeld.slice(0, overCount);
        if (forceEvict.length > 0) {
          log.warn(
            {
              forceEvict: forceEvict.map((id) => currentConfigs[id]?.title ?? id),
              overCount,
              projectedSize,
              maxActiveMarkets: rewardScanner.maxActiveMarkets,
            },
            "Reward scanner: force-evicting grace-period markets to stay within cap",
          );
          toRemove.push(...forceEvict);
          for (const id of forceEvict) absentScanCounts.delete(id);
        }
      }

      // ── Scan summary log ─────────────────────────────────────────
      // One structured line showing the full picture: who's active, who's
      // coming in, who's going out, and the top candidates considered.
      log.info(
        {
          active: desired.map((m) => ({
            title: m.title,
            score: parseFloat(m.compositeScore.toFixed(2)),
            reward: parseFloat(m.rewardScore.toFixed(2)),
            fillRisk: parseFloat(m.fillRisk.toFixed(2)),
            expReward: parseFloat(m.expectedDailyReward.toFixed(2)),
            dumpCost: parseFloat(m.dumpCostPerDay.toFixed(2)),
            feeCost: parseFloat(m.feeCostPerDay.toFixed(2)),
            rate: m.ratePerDay,
            competitiveness: parseFloat(m.competitiveness.toFixed(3)),
            isNew: !currentIds.has(m.marketId),
          })),
          removing: toRemove.map((id) => ({
            title: currentConfigs[id]?.title ?? id,
            score: parseFloat((currentConfigs[id]?.compositeScore ?? 0).toFixed(2)),
          })),
          nextBest: rankableConfigs.slice(rewardScanner.maxActiveMarkets, rewardScanner.maxActiveMarkets + 3).map((m) => ({
            title: m.title,
            score: parseFloat(m.compositeScore.toFixed(2)),
            fillRisk: parseFloat(m.fillRisk.toFixed(2)),
            expReward: parseFloat(m.expectedDailyReward.toFixed(2)),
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
        // Skip FILL_TRIPPED markets — their DB status was already written to
        // "FILL_TRIPPED" by onMarketFillTripped. Writing "DISABLED" here would
        // overwrite that and make the market eligible for re-selection.
        if (store.getState().markets[marketId]?.phase === "FILL_TRIPPED") continue;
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

      // market:removed → order manager cancels orders for each removed market.
      // Skip FILL_TRIPPED markets: they are already handled by market:fill-tripped
      // and their orders are being cancelled by onMarketFillTripped. Emitting
      // market:removed for them would trigger a second cancelAllForMarket, which
      // could cancel the dump FAK placed by executeDump.
      for (const marketId of toRemove) {
        const currentMarket = store.getState().markets[marketId];
        if (currentMarket?.phase === "FILL_TRIPPED") continue;
        // Emit phase-changed first so market_phase_log captures the transition.
        if (currentMarket !== undefined && currentMarket.phase !== "DISABLED") {
          bus.emit("market:phase-changed", {
            marketId,
            oldPhase: currentMarket.phase,
            newPhase: "DISABLED",
            reason: "reward_ended",
            timestamp: now,
          });
        }
        bus.emit("market:removed", {
          marketId,
          reason: "reward_ended",
          timestamp: now,
        });
      }

      // Subscribe new markets on the user WS BEFORE emitting markets:refreshed.
      // This guarantees the fill handler is already listening for fills by the
      // time the order manager places orders for the new markets. Without this
      // await, addMarkets ran fire-and-forget and there was a window where
      // orders could be live but fills undetected.
      //
      // The 20 s timeout prevents a hung WS reconnect from holding isScanning
      // = true indefinitely and blocking all future scan cycles.
      if (toAdd.length > 0) {
        const newIds = toAdd.map((m) => m.marketId);
        const WS_SUBSCRIBE_TIMEOUT_MS = 20_000;
        await Promise.race([
          wsAdapter.addMarkets(newIds),
          new Promise<void>((_, reject) =>
            setTimeout(() => reject(new Error("addMarkets timed out after 20 s")), WS_SUBSCRIBE_TIMEOUT_MS),
          ),
        ]).catch((err: unknown) => {
          log.error({ err, newIds }, "Reward scanner: failed to update user WS subscriptions — proceeding anyway");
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

  // ─── Fill Tripped Handler ─────────────────────────────────────────

  function onMarketFillTripped(event: MarketFillTrippedEvent): void {
    // Sync FILL_TRIPPED phase to DB.
    // This market bypasses the normal scan → toRemove → DB path, so we write here.
    void db.updateMarketConfigStatus(event.marketId, "FILL_TRIPPED").catch((err: unknown) => {
      log.error(
        { error: err, marketId: event.marketId },
        "Failed to update market config status to FILL_TRIPPED in DB",
      );
    });

    // The slot is now permanently free — trigger an immediate scan to fill it
    // rather than waiting up to pollIntervalMs. The scan will never re-select
    // this market (filtered by trippedIds + reduceMarketsRefreshed guard).
    log.info({ marketId: event.marketId }, "Market fill-tripped — slot freed, triggering immediate scan");
    void scan();
  }

  return {
    start(): Promise<void> {
      bus.on("market:phase-changed", onMarketPhaseChanged);
      bus.on("market:fill-tripped", onMarketFillTripped);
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

      // Stuck-market watchdog: check every 10 s for ACTIVE markets with 0 orders.
      stuckCheckTimer = setInterval(() => {
        checkStuckMarkets();
      }, 10_000);
    },

    async stop(): Promise<void> {
      bus.removeListener("market:phase-changed", onMarketPhaseChanged);
      bus.removeListener("market:fill-tripped", onMarketFillTripped);
      if (pollTimer !== null) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
      if (stuckCheckTimer !== null) {
        clearInterval(stuckCheckTimer);
        stuckCheckTimer = null;
      }
      zeroOrderSince.clear();
      forceEvictMarkets.clear();
      log.info({}, "Reward scanner engine stopped");
    },
  };
}
