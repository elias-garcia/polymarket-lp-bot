import type EventEmitter from "eventemitter3";
import type { BotEvents, RewardEarningsFetchedEvent } from "../domain/events";
import type { Config } from "../domain/config";
import type { StateStore } from "../core/state";
import type { HttpRewardsAdapter } from "../adapters/http-rewards";
import type { HttpClobAdapter } from "../adapters/http-clob";
import type { DbAdapter } from "../adapters/db";
import type { LogAdapter } from "../domain/log";
import type { Engine } from "./index";

/**
 * Reward Tracker Engine.
 *
 * Fetches daily earnings from the Polymarket Rewards API for each active market
 * and emits reward:earnings-fetched events. This data is used to:
 *
 *  1. Compute reward efficiency = daily_rewards / capital_deployed
 *  2. Track cumulative earnings vs fill costs for net P&L
 *  3. Inform capital allocation decisions (future: reallocate from low-yield markets)
 *
 * Runs once per day (configurable) since earnings are settled daily at midnight UTC.
 */

export type RewardTrackerEngineDeps = {
  bus: EventEmitter<BotEvents>;
  store: StateStore;
  config: Config;
  rewardsAdapter: HttpRewardsAdapter;
  clobAdapter: HttpClobAdapter;
  db: DbAdapter;
  log: LogAdapter;
};

// Track cumulative epoch earnings per market in memory
type MarketEarningsState = {
  totalEarnedEpoch: number;
  lastFetchedAt: number;
};

export function createRewardTrackerEngine({
  bus,
  store,
  config: _config,
  rewardsAdapter,
  clobAdapter,
  db,
  log,
}: RewardTrackerEngineDeps): Engine {
  const earningsState = new Map<string, MarketEarningsState>();
  let pollTimer: ReturnType<typeof setInterval> | null = null;

  // ─── Fetch Earnings ────────────────────────────────────────────────

  async function fetchAllEarnings(): Promise<void> {
    const state = store.getState();
    const marketIds = Object.keys(state.marketConfigs);

    if (marketIds.length === 0) return;

    log.info({ count: marketIds.length }, "Fetching per-wallet reward earnings");

    const todayUtc = new Date().toISOString().slice(0, 10); // "YYYY-MM-DD"

    // One authenticated call returns all markets for the wallet — much more
    // efficient than one call per market, and gives true per-wallet numbers
    // (earning_percentage × rate_per_day) rather than market-wide pool data.
    const walletEarnings = await clobAdapter.fetchUserEarnings(todayUtc);
    const earningsDate = todayUtc;

    if (walletEarnings.length === 0) {
      // The per-wallet endpoint returns settled data only. The Polymarket UI
      // shows a live running estimate — the API won't have data until the epoch
      // settles (typically UTC midnight). Fall back to market-wide pool estimate
      // so the dashboard shows something in the meantime.
      log.info({ date: todayUtc }, "No per-wallet earnings yet for today — using market-wide fallback");
      await fetchAllEarningsFallback(marketIds, todayUtc);
      return;
    }

    // Index by conditionId for O(1) lookup
    const earningsByMarket = new Map(walletEarnings.map((e) => [e.conditionId, e]));

    for (const conditionId of marketIds) {
      const walletEntry = earningsByMarket.get(conditionId);
      const market = state.markets[conditionId];
      const marketConfig = state.marketConfigs[conditionId];

      if (market === undefined || marketConfig === undefined) continue;

      // Rough capital deployed: active order value + net inventory value
      const activeOrderValue = Object.values(market.activeOrders).reduce((sum, order) => {
        const cost = order.side === "BUY" ? order.price * order.size : (1 - order.price) * order.size;
        return sum + cost;
      }, 0);
      const inventoryValue = Math.abs(market.netExposure * market.midpoint);
      const capitalDeployed = activeOrderValue + inventoryValue;

      const earningsUsdc = walletEntry?.earningsUsdc ?? 0;
      const earningPct = walletEntry?.earningPercentage ?? 0;
      const ratePerDay = walletEntry?.ratePerDay ?? marketConfig.ratePerDay;

      // Efficiency = actual USDC earned / capital deployed
      const efficiency = capitalDeployed > 0 ? earningsUsdc / capitalDeployed : 0;

      // Track cumulative
      const prev = earningsState.get(conditionId) ?? { totalEarnedEpoch: 0, lastFetchedAt: 0 };
      const newTotal = Math.max(prev.totalEarnedEpoch, earningsUsdc);
      earningsState.set(conditionId, { totalEarnedEpoch: newTotal, lastFetchedAt: Date.now() });

      log.info(
        {
          conditionId,
          earningsUsdc: earningsUsdc.toFixed(4),
          earningPct: earningPct.toFixed(2),
          ratePerDay: ratePerDay.toFixed(4),
          competitiveness: marketConfig.competitiveness.toFixed(3),
          capitalDeployed: capitalDeployed.toFixed(2),
          efficiency: efficiency.toFixed(4),
        },
        "Per-wallet reward earnings fetched",
      );

      await db.upsertRewardEarnings({
        marketId: conditionId,
        date: earningsDate,
        rewardsUsdc: earningsUsdc,
        ratePerDay,
        capitalDeployed,
        efficiency,
        earningPercentage: earningPct,
      }).catch((err: unknown) => {
        log.error({ error: err, conditionId }, "Failed to persist reward earnings to DB");
      });

      const event: RewardEarningsFetchedEvent = {
        marketId: conditionId,
        earnedUsdc: earningsUsdc,
        totalEarnedEpoch: newTotal,
        efficiency,
        timestamp: new Date(),
      };
      bus.emit("reward:earnings-fetched", event);
    }
  }

  /**
   * Fallback: fetch market-wide pool estimates when the per-wallet endpoint
   * returns no data (rewards not yet distributed for today).
   * These are labelled as estimates in the dashboard.
   */
  async function fetchAllEarningsFallback(
    marketIds: string[],
    date: string,
  ): Promise<void> {
    for (const conditionId of marketIds) {
      try {
        const earnings = await rewardsAdapter.fetchMarketEarnings(conditionId);
        if (earnings === undefined) continue;

        const state = store.getState();
        const market = state.markets[conditionId];
        const marketConfig = state.marketConfigs[conditionId];
        if (market === undefined || marketConfig === undefined) continue;

        const activeOrderValue = Object.values(market.activeOrders).reduce((sum, order) => {
          const cost = order.side === "BUY" ? order.price * order.size : (1 - order.price) * order.size;
          return sum + cost;
        }, 0);
        const inventoryValue = Math.abs(market.netExposure * market.midpoint);
        const capitalDeployed = activeOrderValue + inventoryValue;
        const efficiency = capitalDeployed > 0 ? earnings.ratePerDay / capitalDeployed : 0;

        log.debug(
          { conditionId, poolConsumedUsdc: earnings.epochEarningsUsdc.toFixed(4) },
          "Fallback: market-wide pool estimate (not wallet-specific)",
        );

        await db.upsertRewardEarnings({
          marketId: conditionId,
          date,
          rewardsUsdc: earnings.epochEarningsUsdc,
          ratePerDay: earnings.ratePerDay,
          capitalDeployed,
          efficiency,
        }).catch((err: unknown) => {
          log.error({ error: err, conditionId }, "Failed to persist fallback reward earnings to DB");
        });
      } catch (err: unknown) {
        log.error({ error: err, conditionId }, "Fallback reward earnings fetch failed");
      }
    }
  }

  // ─── Daily Fetch Interval ─────────────────────────────────────────
  // Fetch earnings once per day, shortly after midnight UTC
  // when Polymarket distributes rewards.
  const DAILY_MS = 24 * 60 * 60 * 1_000;

  function msUntilNextMidnightUtc(): number {
    const now = new Date();
    const nextMidnight = new Date(now);
    nextMidnight.setUTCHours(0, 30, 0, 0); // 00:30 UTC (give Polymarket time to distribute)
    if (nextMidnight.getTime() <= now.getTime()) {
      nextMidnight.setUTCDate(nextMidnight.getUTCDate() + 1);
    }
    return nextMidnight.getTime() - now.getTime();
  }

  return {
    async start(): Promise<void> {
      // Initial fetch after a short delay (let markets activate first)
      setTimeout(() => {
        void fetchAllEarnings();
      }, 30_000);

      // Schedule next fetch at 00:30 UTC, then every 24h
      const initialDelay = msUntilNextMidnightUtc();
      setTimeout(() => {
        void fetchAllEarnings();
        pollTimer = setInterval(() => {
          void fetchAllEarnings();
        }, DAILY_MS);
      }, initialDelay);

      log.info(
        { nextFetchInMs: initialDelay, nextFetchInHours: (initialDelay / 3_600_000).toFixed(1) },
        "Reward tracker engine started",
      );
    },

    stop(): Promise<void> {
      if (pollTimer !== null) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
      earningsState.clear();
      log.info({}, "Reward tracker engine stopped");
      return Promise.resolve();
    },
  };
}
