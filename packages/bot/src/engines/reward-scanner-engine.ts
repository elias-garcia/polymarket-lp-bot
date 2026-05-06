import type EventEmitter from "eventemitter3";
import type {
  BotEvents,
  RewardMarketsUpdatedEvent,
  ScannerRunEvent,
  MarketPhaseChangedEvent,
  MarketFillTrippedEvent,
  MarketRemovedReason,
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
import { canEvictByScore } from "../pure/market-filter";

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
  /**
   * Live WS book accessor from the data-feed engine.
   * Passed to refreshActiveSnapshots so the fast scan evaluates the same
   * book the order-manager sees, eliminating HTTP-vs-WS discrepancies that
   * could keep a zone_too_narrow market active indefinitely.
   * Optional for backwards compatibility (tests, dry-run stubs).
   */
  getBook?: (marketId: MarketId) => { bids: ReadonlyMap<number, number>; asks: ReadonlyMap<number, number> } | undefined;
};

// Phases that free a quoting slot and should trigger an immediate re-scan.
// FILL_TRIPPED: market is permanently discarded this session — fill the freed slot immediately.
// DISABLED: normal rotation or midpoint-out-of-range — fill freed slot immediately.
const SLOT_FREEING_PHASES = new Set<MarketPhase>(["DISABLED", "FILL_TRIPPED"]);

export function createRewardScannerEngine({
  bus,
  store,
  config,
  rewardsAdapter,
  wsAdapter,
  db,
  log,
  getBook,
}: RewardScannerEngineDeps): Engine {
  let pollTimer: ReturnType<typeof setInterval> | null = null;
  let fastTimer: ReturnType<typeof setInterval> | null = null;
  let isScanning = false;
  let isFastScanning = false;

  // Tracks how many consecutive scans each currently-active market has been
  // absent from the rewards API. Reset to 0 when the market reappears.
  // A market is only removed once this count reaches absentScanTolerance.
  const absentScanCounts = new Map<string, number>();

  // ─── Deferred WS unsubscribes (fast-scan → slow-scan handoff) ──────
  // Fast-scan evictions skip the WS close/reopen and instead stash the
  // dropped IDs here. The follow-up slow scan drains this set and folds
  // the drops into its single syncMarkets reconnect, so a fast-evict →
  // slow-refill sequence pays only one reconnect window instead of two.
  //
  // Safety: while an id is pending here, the bot is still subscribed to
  // its fills on the user WS. The fill handler already ignores fills on
  // markets that aren't in marketConfigs, so this is pure bandwidth
  // hygiene — never a correctness issue.
  const pendingWsRemovals = new Set<MarketId>();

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
    toRemove: MarketId[],
    currentIds: Set<string>,
    currentConfigs: Record<string, LpMarketConfig>,
    desiredIds: Set<string>,
    scannedAt: Date,
    tolerance: number,
  ): Promise<void> {
    const toAddSet = new Set(toAdd.map((m) => m.marketId));
    const toUpdateSet = new Set(toUpdate.map((m) => m.marketId));
    const toRemoveSet = new Set<string>(toRemove);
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
      eventSlug: string | null;
      minOrderSize: number | null;
      volume24h: number;
      // Trade-derived metrics: null when the market was rejected by preFilter
      // before fetchTrades24h, so we never computed them.
      bidVol24h: number | null;
      askVol24h: number | null;
      depthBidUsdc: number | null;
      depthAskUsdc: number | null;
      queueAheadUsdc: number | null;
      noQueueAheadUsdc: number | null;
      fillRisk: number | null;
      marketShareFactor: number | null;
      expectedDailyReward: number | null;
      expectedFillsPerDay: number | null;
      dumpCostPerDay: number | null;
      feeCostPerDay: number | null;
      compositeScore: number | null;
      shieldUsdc: number | null;
      shieldUsdcNo: number | null;
      shieldFailedSide: "bid" | "ask" | "both" | null;
      dumpBookFailedSide: "bid" | "ask" | "both" | null;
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
      } else if (toRemoveSet.has(cfg.marketId)) {
        // Was active this scan but is being rotated out (outranked). Safety
        // evictions (shield/dump/zone) land in `skipped`, not `allConfigs`,
        // so any market in toRemove here is a pure below-threshold rotation.
        outcome = "rotated_out";
      } else {
        // Valid market but ranked below the top-N cutoff (never was active
        // in this scan cycle)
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
        eventSlug: cfg.eventSlug ?? null,
        minOrderSize: cfg.minOrderSize,
        volume24h: cfg.volume24h,
        bidVol24h: cfg.bidVol24h,
        askVol24h: cfg.askVol24h,
        depthBidUsdc: cfg.depthBidUsdc,
        depthAskUsdc: cfg.depthAskUsdc,
        queueAheadUsdc: cfg.queueAheadUsdc,
        noQueueAheadUsdc: cfg.noQueueAheadUsdc,
        fillRisk: cfg.fillRisk,
        marketShareFactor: cfg.marketShareFactor,
        expectedDailyReward: cfg.expectedDailyReward,
        expectedFillsPerDay: cfg.expectedFillsPerDay,
        dumpCostPerDay: cfg.dumpCostPerDay,
        feeCostPerDay: cfg.feeCostPerDay,
        compositeScore: cfg.compositeScore,
        shieldUsdc: cfg.shieldUsdc,
        shieldUsdcNo: cfg.shieldUsdcNo,
        shieldFailedSide: null, // active configs passed shield by definition
        dumpBookFailedSide: null, // and they passed the dump-book check too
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
          eventSlug: cfg.eventSlug ?? null,
          minOrderSize: cfg.minOrderSize,
          volume24h: cfg.volume24h,
          bidVol24h: cfg.bidVol24h,
          askVol24h: cfg.askVol24h,
          depthBidUsdc: cfg.depthBidUsdc,
          depthAskUsdc: cfg.depthAskUsdc,
          queueAheadUsdc: cfg.queueAheadUsdc,
          noQueueAheadUsdc: cfg.noQueueAheadUsdc,
          fillRisk: cfg.fillRisk,
          marketShareFactor: cfg.marketShareFactor,
          expectedDailyReward: cfg.expectedDailyReward,
          expectedFillsPerDay: cfg.expectedFillsPerDay,
          dumpCostPerDay: cfg.dumpCostPerDay,
          feeCostPerDay: cfg.feeCostPerDay,
          compositeScore: cfg.compositeScore,
          shieldUsdc: cfg.shieldUsdc,
          shieldUsdcNo: cfg.shieldUsdcNo,
          shieldFailedSide: null,
          dumpBookFailedSide: null,
        });
      }
    }

    for (const sk of skipped) {
      let outcomeDetail: string | null = null;
      if (sk.reason === "capital_too_low" && sk.minOrderSize !== undefined) {
        outcomeDetail = `min=$${sk.minOrderSize}${sk.capitalNeeded !== undefined ? ` need=$${sk.capitalNeeded}` : ""}`;
      } else if (sk.reason === "shield_unsatisfiable") {
        // Surface the specific leg(s) that failed so operators can tell at a
        // glance which side is the problem. Falls back to the generic message
        // when the side is unknown (older skip records pre-dating the field).
        if (sk.shieldFailedSide === "bid") {
          outcomeDetail = "YES BUY shield — insufficient in-zone bid depth";
        } else if (sk.shieldFailedSide === "ask") {
          outcomeDetail = "NO BUY shield — insufficient in-zone ask depth";
        } else if (sk.shieldFailedSide === "both") {
          outcomeDetail = "both legs — insufficient in-zone depth";
        } else {
          outcomeDetail = "insufficient in-zone depth";
        }
      } else if (sk.reason === "zone_too_narrow") {
        outcomeDetail = "bid-ask spread exceeds 2× rewards max-spread";
      } else if (sk.reason === "clob_failed" && sk.clobError !== undefined) {
        outcomeDetail = sk.clobError;
      } else if (sk.reason === "thin_dump_book") {
        // Surface which leg's dump book is the bottleneck so the operator
        // can see "YES BUY can't be safely unwound" vs "NO BUY can't" vs
        // "both" without consulting bot logs. Mirrors the per-leg detail
        // we already emit for shield_unsatisfiable.
        if (sk.dumpBookFailedSide === "bid") {
          outcomeDetail = "YES leg — bid book too thin to dump safely after a fill";
        } else if (sk.dumpBookFailedSide === "ask") {
          outcomeDetail = "NO leg — bid book too thin to dump safely after a fill";
        } else if (sk.dumpBookFailedSide === "both") {
          outcomeDetail = "both legs — bid book too thin to dump safely after a fill";
        } else {
          outcomeDetail = "bid book too thin to dump safely after a fill";
        }
      } else if (sk.reason === "incomplete_volume_data") {
        outcomeDetail = "24h trade history truncated — cannot size shield safely";
      } else if (sk.reason === "book_fetch_failed") {
        // Surface the underlying error message so operators can tell HTTP
        // 429 from a network timeout from a schema parse failure without
        // grepping logs. Falls back to a generic message when the cause
        // wasn't captured (older skip records pre-dating the field).
        outcomeDetail = sk.bookFetchError !== undefined
          ? `book fetch failed: ${sk.bookFetchError}`
          : "book fetch failed (cause unrecorded)";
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
        eventSlug: sk.eventSlug ?? null,
        minOrderSize: sk.minOrderSize ?? null,
        volume24h: sk.volume24h ?? 0,
        // sk.bidVol24h is populated when the skip ran through evaluate() (shield,
        // thin_dump_book, incomplete_volume_data — which carries a best-effort
        // estimate). preFilter skips never ran /trades, so every trade-derived
        // metric stays `null` to signal "not measured" (distinct from zero).
        bidVol24h: sk.bidVol24h ?? null,
        askVol24h: sk.askVol24h ?? null,
        depthBidUsdc: sk.depthBidUsdc ?? null,
        depthAskUsdc: sk.depthAskUsdc ?? null,
        queueAheadUsdc: sk.queueAheadUsdc ?? null,
        noQueueAheadUsdc: sk.noQueueAheadUsdc ?? null,
        fillRisk: sk.fillRisk ?? null,
        marketShareFactor: sk.marketShareFactor ?? null,
        expectedDailyReward: sk.expectedDailyReward ?? null,
        expectedFillsPerDay: sk.expectedFillsPerDay ?? null,
        dumpCostPerDay: sk.dumpCostPerDay ?? null,
        feeCostPerDay: sk.feeCostPerDay ?? null,
        compositeScore: sk.compositeScore ?? null,
        shieldUsdc: sk.shieldUsdc ?? null,
        shieldUsdcNo: sk.shieldUsdcNo ?? null,
        shieldFailedSide: sk.shieldFailedSide ?? null,
        dumpBookFailedSide: sk.dumpBookFailedSide ?? null,
      });
    }

    // Sort by compositeScore DESC; rows with null compositeScore (preFilter
    // skips — no score computed) sink to the bottom so they don't pollute the
    // top of the table.
    rows.sort((a, b) => (b.compositeScore ?? -Infinity) - (a.compositeScore ?? -Infinity));
    const ranked = rows.map((r, i) => ({ ...r, rank: i + 1 }));

    await db.insertScannerCandidates(ranked, scannedAt).catch((err: unknown) => {
      log.error({ error: err }, "Failed to write scanner candidates");
    });
  }

  // ─── Helpers ──────────────────────────────────────────────────────

  /**
   * Returns true when a fresh market config differs from the existing one in
   * any tracked reward parameter. Any change triggers a toUpdate event so the
   * order manager can adjust its spread and size.
   *
   * `allocatedCapital` is intentionally excluded: capital is stamped on every
   * config in newMarketConfigs at the end of each scan (totalCapital / desired.length),
   * so the order manager picks it up organically on its next tick without
   * needing an explicit toUpdate signal — and without triggering unnecessary
   * cancel+replace storms on markets whose reward params haven't changed.
   */
  function hasParamsChanged(
    fresh: LpMarketConfig,
    existing: LpMarketConfig | undefined,
  ): boolean {
    if (existing === undefined) return true;
    return (
      fresh.minOrderSize !== existing.minOrderSize ||
      fresh.ratePerDay !== existing.ratePerDay ||
      fresh.competitiveness !== existing.competitiveness ||
      fresh.rewardsMaxSpread !== existing.rewardsMaxSpread
    );
  }

  // ─── Main Scan ────────────────────────────────────────────────────

  async function scan(): Promise<void> {
    if (isScanning) {
      log.debug({}, "Scan already in progress, skipping");
      return;
    }
    if (isFastScanning) {
      // A fast tick is mid-flight — they share the snapshotCache,
      // removedAt/absentScanCounts maps, and the state store. Bail
      // and let the fast tick's finally block re-trigger us so the
      // freed slot still gets filled promptly.
      log.debug({}, "Fast scan in progress, deferring slow scan");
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
      // Slot accounting: FILL_TRIPPED markets are terminal for the session and
      // do not occupy a slot. Excluding them here makes `currentIds.size` the
      // true live-slot count, and keeps tripped IDs out of API calls, the
      // hysteresis swap loop, and the eviction set.
      const currentIds = new Set(
        Object.keys(currentConfigs).filter(
          (id) => state.markets[id]?.phase !== "FILL_TRIPPED",
        ),
      );

      // Scoring estimate: per-market capital passed to fetchMarketConfigs.
      // Used only for marketShareFactor and checkCapitalSufficiency scoring —
      // NOT for order sizing (see finalCapitalPerMarket below for that).
      //
      // We add 1 to currentIds.size as a conservative bias: we're about to
      // potentially add a market, so each existing market will have slightly
      // less capital. Falls back to maxActiveMarkets baseline on first run.
      //
      // Known divergence: if the desired set ends up smaller than
      // currentIds.size + 1 (e.g. many markets fail safety checks this scan),
      // finalCapitalPerMarket > capitalPerMarket. In that case, a market
      // whose minOrderSize falls between the two values is wrongly excluded
      // by checkCapitalSufficiency. This is accepted as a minor conservative
      // bias — it never admits a market that would be under-capitalised.
      const { totalCapital } = config.orderSizing;
      const { maxActiveMarkets } = rewardScanner;
      const capitalPerMarket = currentIds.size > 0
        ? totalCapital / Math.min(currentIds.size + 1, maxActiveMarkets)
        : totalCapital / maxActiveMarkets;

      log.info(
        { currentActiveCount: currentIds.size, capitalPerMarket: Math.round(capitalPerMarket) },
        "Reward scanner: fetching market configs",
      );

      const { configs: allConfigs, skipped } =
        await rewardsAdapter.fetchMarketConfigs(capitalPerMarket, currentIds);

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

      const marginPct = rewardScanner.hysteresisMarginPct;

      // Drop FILL_TRIPPED markets before ranking.
      const rankableConfigs = trippedIds.size > 0
        ? allConfigs.filter((m) => !trippedIds.has(m.marketId))
        : allConfigs;

      rankableConfigs.sort((a, b) => b.compositeScore - a.compositeScore);
      // Positive-score gate: compositeScore = expectedDailyReward / (1 + expectedFillsPerDay).
      // A score of 0 means expected reward is zero (zero share factor) —
      // entering such a market is strictly worse than leaving the slot empty.
      // Filter before the top-N slice. Under the new formula compositeScore
      // is always ≥ 0, so this gate only ever excludes the genuine zero-reward
      // markets (typically those with stale/missing book data).
      const positiveEvConfigs = rankableConfigs.filter((m) => m.compositeScore > 0);
      const negativeEvCount = rankableConfigs.length - positiveEvConfigs.length;
      if (negativeEvCount > 0) {
        log.info(
          {
            zeroScoreCount: negativeEvCount,
            positiveScoreCount: positiveEvConfigs.length,
            worstScore: rankableConfigs[rankableConfigs.length - 1]?.compositeScore,
          },
          "Reward scanner: excluded zero-reward markets from desired set",
        );
      }

      // How many active markets are being force-ejected by safety checks this
      // scan (thin_dump_book, shield_unsatisfiable, etc.)? Those free real slots.
      const skippedCurrentIds = new Set(
        skipped.map((s) => s.conditionId).filter((id) => currentIds.has(id)),
      );
      const safeActiveCount = currentIds.size - skippedCurrentIds.size;
      const openSlots = rewardScanner.maxActiveMarkets - safeActiveCount;

      // When there is free capacity, preserve every safe incumbent regardless
      // of where it ranks against new candidates, and only fill open slots from
      // the top of the list. This prevents churning a lower-ranked active market
      // out of a slot just because a new market scores higher — when the slot was
      // free anyway, the correct action is to ADD the new market, not replace.
      //
      // When all slots are occupied, fall back to normal top-N selection so the
      // hysteresis loop below can guard against noisy score churn.
      const desired: LpMarketConfig[] = openSlots > 0
        ? [
            ...positiveEvConfigs.filter((m) => currentIds.has(m.marketId)),
            ...positiveEvConfigs.filter((m) => !currentIds.has(m.marketId)).slice(0, openSlots),
          ]
        : positiveEvConfigs.slice(0, rewardScanner.maxActiveMarkets);
      const desiredIds = new Set<string>(desired.map((m) => m.marketId));

      // ── Score-margin hysteresis ─────────────────────────────────
      // Protect incumbents that fell just below the top-N cutoff but
      // weren't beaten by enough to justify the round-trip.
      // `canEvictByScore`: challenger must exceed incumbent by
      // hysteresisMarginPct % of the incumbent's score. Kills the
      // 2.75↔2.76 thrash. Safety evictions (FILL_TRIPPED, fast-tick
      // shield/dump checks) are not score-based and bypass this loop
      // entirely — they happen on a different code path.
      //
      // Algorithm: iteratively pick the strongest orphaned incumbent
      // and the weakest non-incumbent in desired. If the challenger
      // can legitimately evict the strongest orphan, all weaker
      // orphans are even more easily evicted (lower threshold), so
      // we can stop. Otherwise we protect: swap incumbent in,
      // challenger out, and try again. Bounded by maxActiveMarkets.
      if (currentIds.size > 0) {
        const freshById = new Map<string, LpMarketConfig>(
          rankableConfigs.map((c) => [c.marketId, c]),
        );
        const MAX_SWAPS = rewardScanner.maxActiveMarkets;
        const protectedIds: string[] = [];
        for (let swaps = 0; swaps < MAX_SWAPS; swaps++) {
          // Strongest orphaned incumbent that still has fresh API data
          // this scan. (Absent incumbents are handled by the grace-
          // period path, not this loop.)
          let bestIncumbent: LpMarketConfig | undefined;
          for (const id of currentIds) {
            if (desiredIds.has(id)) continue;
            const fresh = freshById.get(id);
            if (fresh === undefined) continue;
            if (bestIncumbent === undefined || fresh.compositeScore > bestIncumbent.compositeScore) {
              bestIncumbent = fresh;
            }
          }
          if (bestIncumbent === undefined) break;

          // Weakest non-incumbent currently in desired.
          let weakestIdx = -1;
          let weakestScore = Infinity;
          for (let i = 0; i < desired.length; i++) {
            const d = desired[i]!;
            if (currentIds.has(d.marketId)) continue;
            if (d.compositeScore < weakestScore) {
              weakestScore = d.compositeScore;
              weakestIdx = i;
            }
          }
          if (weakestIdx === -1) break;
          const challenger = desired[weakestIdx]!;

          if (canEvictByScore(bestIncumbent.compositeScore, challenger.compositeScore, marginPct)) {
            // Legitimate rotation. Lower-scored orphans face a smaller
            // threshold so they're also evictable — done.
            break;
          }

          // Protect: swap incumbent in, challenger out.
          desired[weakestIdx] = bestIncumbent;
          desiredIds.delete(challenger.marketId);
          desiredIds.add(bestIncumbent.marketId);
          protectedIds.push(bestIncumbent.marketId);
        }
        if (protectedIds.length > 0) {
          log.info(
            {
              protectedCount: protectedIds.length,
              protected: protectedIds.map((id) => currentConfigs[id]?.title ?? id),
              marginPct,
            },
            "Hysteresis: protected incumbents from score-margin churn",
          );
        }
      }

      // ── Diff ─────────────────────────────────────────────────────
      // apiIds = every market the rewards API returned this scan, regardless of
      // whether it passed filters. An active market is only "absent" if the API
      // didn't return it at all — not just because it failed a depth/spread check.
      const apiIds = new Set<string>([
        ...allConfigs.map((m) => m.marketId),
        ...skipped.map((s) => s.conditionId),
      ]);
      const tolerance = rewardScanner.absentScanTolerance;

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

      // Classify each removal so the emitted market:removed event carries
      // an accurate reason (vs. the previous blanket "reward_ended"):
      //   • SkippedMarket.reason — propagated when an active market landed
      //                            in the skipped list (post-CLOB safety
      //                            check failed: shield_unsatisfiable,
      //                            thin_dump_book, zone_too_narrow, …).
      //                            Symmetric to fast-scan's reason-passthrough.
      //   • "reward_ended"       — market dropped off the rewards API entirely
      //                            and survived its grace period
      //   • "below_threshold"    — still in the API (as a valid config) but
      //                            outranked by others
      //   • "disabled"           — force-evicted by the cap-enforcement loop
      //                            below to keep the active set within
      //                            maxActiveMarkets despite grace-held actives
      const skippedReasons = new Map<string, MarketRemovedReason>();
      for (const sk of skipped) {
        skippedReasons.set(sk.conditionId, sk.reason);
      }
      const removalReasons = new Map<MarketId, MarketRemovedReason>();
      const toRemove: MarketId[] = [];
      for (const id of currentIds) {
        const mid = id as MarketId;
        if (desiredIds.has(id)) continue;              // still desired — keep it
        if (!apiIds.has(id)) {
          // Absent from API — only remove once tolerance is reached
          if ((absentScanCounts.get(id) ?? 0) >= tolerance) {
            toRemove.push(mid);
            removalReasons.set(mid, "reward_ended");
          }
        } else if (skippedReasons.has(id)) {
          // Present in API but failed a post-CLOB safety/filter check this
          // scan — propagate the real reason instead of labelling it as a
          // routine rotation. Matches fast-scan semantics.
          toRemove.push(mid);
          removalReasons.set(mid, skippedReasons.get(id)!);
        } else {
          // Present in API as a valid config but outranked — routine rotation.
          toRemove.push(mid);
          removalReasons.set(mid, "below_threshold");
        }
      }

      // Clean up absent-scan counters for markets that are actually being removed.
      for (const id of toRemove) {
        absentScanCounts.delete(id);
      }

      const toAdd = desired.filter((m) => !currentIds.has(m.marketId));
      const toUpdate = desired.filter(
        (m) =>
          currentIds.has(m.marketId) &&
          hasParamsChanged(m, currentConfigs[m.marketId]),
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
          for (const id of forceEvict) {
            absentScanCounts.delete(id);
            removalReasons.set(id, "disabled");
          }
        }
      }

      // ── Exclude FILL_TRIPPED from toRemove ───────────────────────
      // FILL_TRIPPED markets are handled by the dedicated onMarketFillTripped
      // path: DB status already set to "FILL_TRIPPED", market:fill-tripped
      // already emitted, WS drop already queued in pendingWsRemovals. Removing
      // them here would mis-label their removal reason (as reward_ended /
      // below_threshold / disabled), overwrite their FILL_TRIPPED DB status
      // back to DISABLED, and emit a redundant market:removed that triggers a
      // second cancelAllForMarket. Filter after grace-period enforcement so
      // force-evicts can't sneak one back in.
      {
        const stateNow = store.getState();
        for (let i = toRemove.length - 1; i >= 0; i--) {
          const id = toRemove[i];
          if (id !== undefined && stateNow.markets[id]?.phase === "FILL_TRIPPED") {
            toRemove.splice(i, 1);
            removalReasons.delete(id);
          }
        }
      }

      // ── Final capital allocation ──────────────────────────────────
      // Computed after `desired` is fully resolved (post cap-enforcement and
      // FILL_TRIPPED filter) so the denominator is the exact post-scan active
      // count. This is what actually drives order sizing — the `capitalPerMarket`
      // above was a conservative estimate used only for scoring/share-factor.
      // Stamped on every config in newMarketConfigs so the order manager always
      // reads the correct value without dynamic recomputation.
      const finalCapitalPerMarket = totalCapital / Math.max(desired.length, 1);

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
          finalCapitalPerMarket: Math.round(finalCapitalPerMarket),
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
        allConfigs, skipped, toAdd, toUpdate, toRemove,
        currentIds, currentConfigs, desiredIds, now, tolerance,
      );

      // ── Early exit if nothing changed ────────────────────────────
      // Before early-exiting, flush any pendingWsRemovals queued by a
      // prior fast-scan eviction. Without this, a fast-evict that lands
      // on a "no other changes" slow scan would leave the bot WS-
      // subscribed to evicted markets until a future scan finds real
      // diffs (up to pollIntervalMs). The drain is a deferred side-
      // effect of the fast scan, not a scan result, so we keep
      // noChange=true to reflect the real rewards API diff.
      //
      // SAFETY: only drain IDs that are genuinely absent from
      // state.marketConfigs. A fastScan that populated pendingWsRemovals
      // but threw before emitting markets:refreshed would leave the
      // market in state but queued for WS drop — dropping it would
      // orphan a still-live market (order manager keeps quoting, but
      // we'd miss fills). Skip those and they naturally clear on a
      // later scan once state is consistent.
      if (toRemove.length === 0 && toAdd.length === 0 && toUpdate.length === 0) {
        if (pendingWsRemovals.size > 0) {
          const stateNow = store.getState();
          const drained = [...pendingWsRemovals].filter((id) => {
            const cfg = stateNow.marketConfigs[id];
            const phase = stateNow.markets[id]?.phase;
            // Drain if: config gone (truly evicted) OR phase is FILL_TRIPPED
            // (dump is HTTP-resolved, no WS needed post-trip).
            // Keep (don't drain) if: config still present AND phase is not
            // FILL_TRIPPED — self-heals a fastScan partial failure that
            // orphaned a still-live marketId into pendingWsRemovals.
            return cfg === undefined || phase === "FILL_TRIPPED";
          });
          pendingWsRemovals.clear();
          if (drained.length > 0) {
            const WS_TIMEOUT_MS = 20_000;
            await Promise.race([
              wsAdapter.syncMarkets({ remove: drained }),
              new Promise<void>((_, reject) =>
                setTimeout(
                  () => reject(new Error("syncMarkets (drain-only) timed out after 20 s")),
                  WS_TIMEOUT_MS,
                ),
              ),
            ]).catch((err: unknown) => {
              // Restore on failure so the next slow scan retries.
              for (const id of drained) pendingWsRemovals.add(id);
              log.error(
                { err, drained },
                "Reward scanner: failed to drain pending WS removals — will retry",
              );
            });
          }
        }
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
        // toRemove is pre-filtered to exclude FILL_TRIPPED markets, so every
        // entry here is a routine eviction that should be disabled in the DB.
        await db.updateMarketConfigStatus(marketId, "DISABLED");
      }

      // ── Build updated marketConfigs map ──────────────────────────
      // Every surviving and newly-added config gets allocatedCapital stamped to
      // finalCapitalPerMarket (totalCapital / desired.length). This guarantees:
      //   • total deployed capital == totalCapital exactly after each scan
      //   • the order manager reads the correct size on its next tick without
      //     needing an explicit toUpdate signal for capital-only changes
      const updatedById = new Map<string, LpMarketConfig>(toUpdate.map((c) => [c.marketId, c]));
      const toRemoveSet = new Set<string>(toRemove);
      const newMarketConfigs: Record<string, LpMarketConfig> = {};

      for (const [id, cfg] of Object.entries(currentConfigs)) {
        if (!toRemoveSet.has(id)) {
          const base = updatedById.get(id) ?? cfg;
          newMarketConfigs[id] = { ...base, allocatedCapital: finalCapitalPerMarket };
        }
      }
      for (const cfg of toAdd) {
        newMarketConfigs[cfg.marketId] = { ...cfg, allocatedCapital: finalCapitalPerMarket };
      }

      // ── Emit events ──────────────────────────────────────────────

      // market:removed → order manager cancels orders for each removed market.
      // toRemove is pre-filtered to exclude FILL_TRIPPED markets (those go
      // through market:fill-tripped instead).
      for (const marketId of toRemove) {
        const currentMarket = store.getState().markets[marketId];
        const reason: MarketRemovedReason = removalReasons.get(marketId) ?? "reward_ended";
        // Emit phase-changed first so market_phase_log captures the transition.
        if (currentMarket !== undefined && currentMarket.phase !== "DISABLED") {
          bus.emit("market:phase-changed", {
            marketId,
            oldPhase: currentMarket.phase,
            newPhase: "DISABLED",
            reason,
            timestamp: now,
          });
        }
        bus.emit("market:removed", {
          marketId,
          reason,
          timestamp: now,
        });
      }

      // Sync user WS subscriptions in a single reconnect BEFORE emitting
      // markets:refreshed. This guarantees the fill handler is already
      // listening for fills on newly-added markets by the time the order
      // manager places orders. Combining add + remove halves the reconnect
      // window (one close/reopen instead of two) — important because every
      // reconnect is a small gap in which fills on already-subscribed
      // markets could be missed.
      //
      // `pendingWsRemovals` drains any IDs that fast-scan evicted without
      // touching the WS, AND any FILL_TRIPPED markets queued by
      // onMarketFillTripped. That lets a fast-evict → slow-refill or a
      // fill-trip → slow-refill sequence share a single reconnect.
      //
      // The 20 s timeout prevents a hung WS reconnect from holding
      // isScanning = true indefinitely.
      const WS_TIMEOUT_MS = 20_000;
      const addIds: MarketId[] = toAdd.map((m) => m.marketId as MarketId);
      // Drain pending WS removals. Sources:
      //   • fast-scan evictions (queued without touching WS so reconnects
      //     fold into the next slow scan).
      //   • onMarketFillTripped (FILL_TRIPPED markets no longer need their
      //     WS subscription; dump resolves via HTTP POST response).
      //
      // Self-heal guard: if a marketId is queued but is still ACTIVE in
      // state (fastScan threw between `pendingWsRemovals.add` and
      // `markets:refreshed`), leave it subscribed. Dropping WS for a live
      // market would orphan fills. A later scan cleans up once state is
      // consistent.
      const stateBeforeSync = store.getState();
      const drainedFromPending = [...pendingWsRemovals].filter((id) => {
        const cfg = stateBeforeSync.marketConfigs[id];
        const phase = stateBeforeSync.markets[id]?.phase;
        return cfg === undefined || phase === "FILL_TRIPPED";
      });
      pendingWsRemovals.clear();
      // toRemove is pre-filtered to exclude FILL_TRIPPED markets — their WS
      // drop is handled via drainedFromPending (queued by onMarketFillTripped).
      const rawDropIds: MarketId[] = [...toRemove, ...drainedFromPending];
      // Dedup drops (a fast-evicted market may also appear in toRemove
      // if it was still in currentIds at the top of this scan).
      const dropIds: MarketId[] = [...new Set(rawDropIds)];

      if (addIds.length > 0 || dropIds.length > 0) {
        await Promise.race([
          wsAdapter.syncMarkets({ add: addIds, remove: dropIds }),
          new Promise<void>((_, reject) =>
            setTimeout(
              () => reject(new Error("syncMarkets timed out after 20 s")),
              WS_TIMEOUT_MS,
            ),
          ),
        ]).catch((err: unknown) => {
          // On failure, re-queue ALL drops (fast-scan drains + slow-scan
          // removals) to pendingWsRemovals so the next slow scan retries
          // the unsubscribe. Without this, toRemove-derived drops would be
          // permanently orphaned on the WS: markets:refreshed below drops
          // them from state so future scans never rebuild them into
          // toRemove, and the adapter's internal rollback keeps them in
          // subscribedMarkets. The scanner would have no way to reissue
          // the drop. Fill handler still ignores fills on removed markets,
          // so the interim is safe — just wasteful bandwidth.
          //
          // Added IDs (addIds) on failure are a different story: those
          // markets are about to go live (markets:refreshed fires next,
          // order manager places orders), so we MUST reconnect to receive
          // their fills. We surface the error by logging; operators should
          // treat repeated failures as a WS outage. A future improvement
          // could push addIds into a pendingWsAdds set for the next scan
          // to retry.
          for (const id of dropIds) pendingWsRemovals.add(id);
          log.error(
            { err, addIds, dropIds },
            "Reward scanner: failed to sync user WS subscriptions — re-queued drops for retry",
          );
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

  // ─── Fast scan (30-sec book-only re-evaluate) ─────────────────────

  /**
   * Fast tick: refresh order books for the active set and re-evaluate
   * against the cached metadata snapshots. Catches stuck-shield / thin
   * dump / spread blowout conditions on a 30-sec cadence.
   *
   * Strictly an *eviction* path — never adds, never re-ranks. Eviction
   * here is a SAFETY signal and bypasses score-margin / min-tenure
   * hysteresis: those guards exist to suppress noisy rotation, not to
   * keep an unsafe market active.
   *
   * Mutex semantics:
   *   • If a slow scan is mid-flight, the fast tick is skipped — they
   *     would race on the snapshot cache and the engine state store.
   *   • Two fast ticks cannot overlap (isFastScanning).
   *   • A freed slot from a fast eviction triggers a slow scan via the
   *     normal market:phase-changed → onMarketPhaseChanged path, so a
   *     replacement market can fill the gap promptly.
   */
  async function fastScan(): Promise<void> {
    if (isScanning || isFastScanning) return;
    isFastScanning = true;
    // Set inside the try block when at least one market is evicted.
    // Read after the finally clears isFastScanning, so we can fire a
    // follow-up slow scan to refresh the candidates view and fill the
    // freed slot. The phase-changed handler's scan() trigger fired
    // synchronously during eviction emits is intentionally a no-op
    // because isFastScanning was still true at that moment.
    let didEvict = false;
    try {
      const state = store.getState();
      const currentConfigs = state.marketConfigs;
      // See slow-scan equivalent: FILL_TRIPPED markets are not live slots and
      // must not flow into refreshActiveSnapshots, toRemove, or bookkeeping.
      const currentIds = new Set(
        Object.keys(currentConfigs).filter(
          (id) => state.markets[id]?.phase !== "FILL_TRIPPED",
        ),
      );
      if (currentIds.size === 0) return;

      // Fast scan evaluates only active markets, so use the exact per-market
      // allocation (totalCapital / currentActiveCount).
      const fastCapitalPerMarket = config.orderSizing.totalCapital / currentIds.size;

      const { skipped: evictions } = await rewardsAdapter.refreshActiveSnapshots(fastCapitalPerMarket, currentIds, getBook);
      if (evictions.length === 0) return;

      const now = new Date();
      const toRemove: MarketId[] = [];
      for (const sk of evictions) {
        // Sanity: only evict markets actually currently active. The
        // adapter is keyed by the same id set we passed in, but defending
        // against a future bug where it leaks a non-active id.
        if (!currentIds.has(sk.conditionId)) continue;
        toRemove.push(sk.conditionId as MarketId);
      }
      // ── Exclude FILL_TRIPPED from toRemove ───────────────────────
      // FILL_TRIPPED markets are managed by their own dedicated path
      // (fill-handler-engine). Never double-evict them here.
      {
        const stateNow = store.getState();
        for (let i = toRemove.length - 1; i >= 0; i--) {
          const id = toRemove[i];
          if (id !== undefined && stateNow.markets[id]?.phase === "FILL_TRIPPED") {
            toRemove.splice(i, 1);
          }
        }
      }
      if (toRemove.length === 0) return;
      didEvict = true;

      // Bookkeeping — clear absent scan counts for removed markets.
      for (const id of toRemove) {
        absentScanCounts.delete(id);
      }

      // DB writes — mirror slow scan removal path.
      for (const marketId of toRemove) {
        await db.updateMarketConfigStatus(marketId, "DISABLED");
      }

      // WS unsubscribe.
      //
      // We DEFER the actual close/reopen to the follow-up slow scan
      // (triggered below via `void scan()` when `didEvict` is true).
      // The slow scan drains `pendingWsRemovals` and folds them into its
      // single syncMarkets reconnect, so a fast-evict → slow-refill
      // sequence shares one reconnect window instead of paying two.
      //
      // Interim safety: the bot remains subscribed to the evicted IDs
      // until the slow scan's syncMarkets runs (order of seconds). That
      // is harmless — the fill handler already ignores fills on markets
      // that aren't in marketConfigs, and marketConfigs was updated
      // below via markets:refreshed.
      for (const id of toRemove) {
        pendingWsRemovals.add(id);
      }

      // Build the reduced marketConfigs map.
      // Recompute allocatedCapital for every survivor so the order manager
      // picks up the correct size on its next tick — without waiting for the
      // follow-up slow scan (which may early-exit if no other params changed).
      // Invariant: survivingCount × newAllocatedCapital == totalCapital exactly.
      const toRemoveSet = new Set<string>(toRemove);
      const survivingCount = currentIds.size - toRemove.length;
      const newAllocatedCapital =
        config.orderSizing.totalCapital / Math.max(survivingCount, 1);
      const newMarketConfigs: Record<string, LpMarketConfig> = {};
      for (const [id, cfg] of Object.entries(currentConfigs)) {
        if (!toRemoveSet.has(id)) {
          newMarketConfigs[id] = { ...cfg, allocatedCapital: newAllocatedCapital };
        }
      }

      // Per-eviction events. FILL_TRIPPED markets were filtered out of
      // toRemove above so we never double-emit cancels for them.
      // Pass the actual SkippedMarket.reason through so dashboards can
      // distinguish a routine slow-scan rotation ("reward_ended") from a
      // forced safety eviction ("shield_unsatisfiable", "thin_dump_book", …).
      for (const sk of evictions) {
        const marketId = sk.conditionId as MarketId;
        if (!toRemoveSet.has(marketId)) continue;
        const currentMarket = store.getState().markets[marketId];
        if (currentMarket !== undefined && currentMarket.phase !== "DISABLED") {
          bus.emit("market:phase-changed", {
            marketId,
            oldPhase: currentMarket.phase,
            newPhase: "DISABLED",
            reason: sk.reason,
            timestamp: now,
          });
        }
        bus.emit("market:removed", {
          marketId,
          reason: sk.reason,
          timestamp: now,
        });
      }

      bus.emit("markets:refreshed", { markets: newMarketConfigs, timestamp: now });

      // The dashboard's scanner_candidates view will refresh as part of
      // the follow-up slow scan triggered after this fast tick releases
      // the mutex (see the post-finally `void scan()` below). Writing a
      // candidates snapshot here from fast-scan data alone would be a
      // regression — it'd lose the broader `not_selected` / skipped
      // landscape that only the slow scan has visibility into.

      log.info(
        {
          evicted: evictions.map((sk) => ({
            title: sk.title,
            reason: sk.reason,
          })),
          remainingActive: Object.keys(newMarketConfigs).length,
        },
        "Fast scan: evicted active markets that became unsafe",
      );
    } catch (err: unknown) {
      log.error({ error: err }, "Fast scan: failed");
    } finally {
      isFastScanning = false;
    }

    // Trigger an immediate slow scan if we evicted anything. The
    // phase-changed handler's `void scan()` fired synchronously inside
    // the eviction loop above and was correctly skipped (isFastScanning
    // was still true), so this is the canonical post-eviction trigger:
    //   • refreshes the scanner_candidates dashboard view
    //   • lets a replacement market fill the freed slot promptly
    //     instead of waiting up to pollIntervalMs
    if (didEvict) {
      void scan();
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

    // KEEP the user WS subscribed for FILL_TRIPPED markets.
    //
    // Earlier code queued an unsubscribe here, on the assumption that the
    // dump completes synchronously via the FAK's HTTP POST response and
    // therefore no further WS events are needed. That assumption broke
    // when we moved to passive-first unwind: now the bot rests SELL orders
    // that take takers over time, and every partial fill arrives as a WS
    // trade event. Dropping the subscription silently swallows those
    // fills, leaves `state.openPositions[token].size` stuck at its
    // original value, and causes the force-FAK to sign the *full* original
    // size when the buffer eventually trips — even after the book has
    // already chipped away most of the position.
    //
    // Cleanup of the subscription happens later, when the position is
    // fully drained — see `onPositionDumped` below.

    // The slot is now permanently free — trigger an immediate scan to fill it
    // rather than waiting up to pollIntervalMs. The scan will never re-select
    // this market (filtered by trippedIds + reduceMarketsRefreshed guard).
    log.info(
      { marketId: event.marketId },
      "Market fill-tripped — slot freed (WS kept alive for unwind fill detection), triggering immediate scan",
    );
    void scan();
  }

  // ─── Position Fully Drained Handler ───────────────────────────────
  //
  // Listens to `position:dumped` and, after the state reducer has run,
  // checks whether the position's openPositions entry is gone (size below
  // dust → reducer dropped it). When that happens, queue the WS unsubscribe
  // — at that point we no longer need to listen for fills on the market.
  //
  // EventEmitter3 fires listeners in registration order; the state store
  // registers its reducers before engines start, so by the time this runs
  // the openPositions map already reflects the post-fill state.
  function onPositionDumped(event: { tokenId: string }): void {
    const state = store.getState();
    if (state.openPositions[event.tokenId] !== undefined) return; // still draining
    // PositionDumpedEvent doesn't carry marketId — derive it by scanning
    // marketConfigs for whichever side this token belongs to. Cheap (handful
    // of entries; runs only on full-drain, which is rare).
    let marketId: string | undefined;
    for (const [mid, cfg] of Object.entries(state.marketConfigs)) {
      if (cfg.yesTokenId === event.tokenId || cfg.noTokenId === event.tokenId) {
        marketId = mid;
        break;
      }
    }
    if (marketId === undefined) return; // config evicted before we got here
    const phase = state.markets[marketId]?.phase;
    if (phase !== "FILL_TRIPPED") return;
    log.info(
      { marketId, tokenId: event.tokenId },
      "Position fully drained — queueing WS unsubscribe for market",
    );
    pendingWsRemovals.add(marketId);
    void scan();
  }

  return {
    start(): Promise<void> {
      bus.on("market:phase-changed", onMarketPhaseChanged);
      bus.on("market:fill-tripped", onMarketFillTripped);
      bus.on("position:dumped", onPositionDumped);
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
      const fastIntervalMs = config.rewardScanner.fastScanIntervalMs;
      fastTimer = setInterval(() => {
        void fastScan();
      }, fastIntervalMs);
      log.info({ fastIntervalMs }, "Fast scan tick enabled");
    },

    async stop(): Promise<void> {
      bus.removeListener("market:phase-changed", onMarketPhaseChanged);
      bus.removeListener("market:fill-tripped", onMarketFillTripped);
      bus.removeListener("position:dumped", onPositionDumped);
      if (pollTimer !== null) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
      if (fastTimer !== null) {
        clearInterval(fastTimer);
        fastTimer = null;
      }
      log.info({}, "Reward scanner engine stopped");
    },
  };
}
