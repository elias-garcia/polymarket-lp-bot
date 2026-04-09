export const dynamic = "force-dynamic";

import { getDb } from "@/lib/db";
import {
  marketConfigs,
  marketRuntimeState,
  dailyResets,
  lpSpreadEvents,
  midpointEvents,
  fillEvents,
  lpDumpCompletedEvents,
  schedulePreGameExitEvents,
  scheduleEventStartedEvents,
  circuitTrippedEvents,
} from "@polymarket/shared/schema";
import { desc, eq, not, gte, sql } from "drizzle-orm";
import { NextResponse } from "next/server";

/**
 * GET /api/cockpit
 *
 * Single endpoint for the cockpit page — merges what used to be two endpoints
 * (/api/cockpit + /api/markets) so the cockpit card shows everything:
 *   - Runtime state (midpoint, balances, realized P&L, circuit breaker)
 *   - Quoting info (order ladder, s/v ratio, 24h spread history)
 *   - Fill/dump accounting (fill count, total spread cost)
 *   - Reward earnings (epoch totals, efficiency)
 *   - Schedule info (pre-game exit countdown, live mode flag)
 *
 * Unrealized P&L is intentionally omitted — this bot dumps immediately
 * after fills and we only care about realized spread costs.
 */
export async function GET(): Promise<Response> {
  try {
  const db = getDb();

  const twentyFourHoursAgo = new Date(Date.now() - 24 * 60 * 60 * 1_000);

  const [
    configs,
    states,
    latestResets,
    recentSpreads,
    recentExits,
    recentStarts,
    recentTrips,
    latestMidpoints,
    earningsRows,
    fillCountRows,
    dumpCostRows,
    totalFillRow,
    totalSpreadCostRow,
  ] = await Promise.all([
    // Active + non-disabled market configs
    db
      .select()
      .from(marketConfigs)
      .where(not(eq(marketConfigs.status, "DISABLED")))
      .orderBy(desc(marketConfigs.rewardScore)),

    // All runtime state rows
    db.select().from(marketRuntimeState),

    // Latest daily reset (for daily P&L baseline)
    db
      .select()
      .from(dailyResets)
      .orderBy(desc(dailyResets.timestamp))
      .limit(1),

    // Last 24h LP spread events (order ladder + trend chart)
    db
      .select()
      .from(lpSpreadEvents)
      .where(gte(lpSpreadEvents.timestamp, twentyFourHoursAgo))
      .orderBy(lpSpreadEvents.timestamp),

    // Recent pre-game exits (countdown info)
    db
      .select()
      .from(schedulePreGameExitEvents)
      .where(gte(schedulePreGameExitEvents.timestamp, twentyFourHoursAgo))
      .orderBy(desc(schedulePreGameExitEvents.timestamp)),

    // Recent event starts (live mode status)
    db
      .select()
      .from(scheduleEventStartedEvents)
      .where(gte(scheduleEventStartedEvents.timestamp, twentyFourHoursAgo))
      .orderBy(desc(scheduleEventStartedEvents.timestamp)),

    // Recent circuit trips (alerts panel)
    db
      .select()
      .from(circuitTrippedEvents)
      .where(gte(circuitTrippedEvents.timestamp, twentyFourHoursAgo))
      .orderBy(desc(circuitTrippedEvents.timestamp))
      .limit(20),

    // Latest bestBid/bestAsk per market for the order ladder
    db.execute<{ market_id: string; best_bid: string; best_ask: string }>(sql`
      SELECT DISTINCT ON (market_id)
        market_id, best_bid, best_ask
      FROM midpoint_events
      WHERE best_bid != '0' AND best_ask != '0'
      ORDER BY market_id, timestamp DESC
    `),

    // Latest reward earnings per market (single query, most recent row per market)
    db.execute<{
      market_id: string;
      rewards_usdc: string;
      efficiency: string;
      rate_per_day: string;
    }>(sql`
      SELECT DISTINCT ON (market_id)
        market_id, rewards_usdc, efficiency, rate_per_day
      FROM reward_earnings
      ORDER BY market_id, fetched_at DESC
    `),

    // Fill count per market (total since bot started)
    db.execute<{ market_id: string; fill_count: string }>(sql`
      SELECT market_id, COUNT(*)::int AS fill_count
      FROM fill_events
      GROUP BY market_id
    `),

    // Dump cost per market (total spread cost across all dumps)
    db.execute<{ market_id: string; dump_count: string; total_dump_cost: string }>(sql`
      SELECT market_id,
             COUNT(*)::int                          AS dump_count,
             COALESCE(SUM(spread_cost::numeric), 0) AS total_dump_cost
      FROM lp_dump_completed_events
      GROUP BY market_id
    `),

    // Grand total fill count across all markets
    db.execute<{ total: string }>(sql`
      SELECT COUNT(*)::int AS total FROM fill_events
    `),

    // Grand total spread cost across all dumps
    db.execute<{ total: string }>(sql`
      SELECT COALESCE(SUM(spread_cost::numeric), 0) AS total FROM lp_dump_completed_events
    `),
  ]);

  // ── Build lookup maps ────────────────────────────────────────────

  const stateMap = new Map(states.map((s) => [s.marketId, s]));

  const earningsMap = new Map(
    earningsRows.map((r) => [
      r.market_id,
      { rewardsUsdc: r.rewards_usdc, efficiency: r.efficiency, ratePerDay: r.rate_per_day },
    ]),
  );

  const fillCountMap = new Map(
    fillCountRows.map((r) => [r.market_id, Number(r.fill_count)]),
  );

  const dumpMap = new Map(
    dumpCostRows.map((r) => [
      r.market_id,
      { dumpCount: Number(r.dump_count), totalDumpCost: Number(r.total_dump_cost) },
    ]),
  );

  // Best bid/ask per market
  const bookMap = new Map(
    latestMidpoints.map((r) => [
      r.market_id,
      { bestBid: Number(r.best_bid), bestAsk: Number(r.best_ask) },
    ]),
  );

  // Latest spread + history per market
  const latestSpreadMap = new Map<
    string,
    { bidPrice: number; askPrice: number; totalSpread: number; spreadRatio: number; trigger: string; timestamp: string }
  >();
  const spreadHistoryMap = new Map<
    string,
    Array<{ time: string; spreadRatio: number; bidPrice: number; askPrice: number }>
  >();
  for (const sp of recentSpreads) {
    latestSpreadMap.set(sp.marketId, {
      bidPrice: Number(sp.bidPrice),
      askPrice: Number(sp.askPrice),
      totalSpread: Number(sp.totalSpread),
      spreadRatio: Number(sp.spreadRatio),
      trigger: sp.trigger,
      timestamp: sp.timestamp.toISOString(),
    });
    const hist = spreadHistoryMap.get(sp.marketId) ?? [];
    hist.push({
      time: sp.timestamp.toISOString(),
      spreadRatio: Number(sp.spreadRatio),
      bidPrice: Number(sp.bidPrice),
      askPrice: Number(sp.askPrice),
    });
    spreadHistoryMap.set(sp.marketId, hist);
  }

  // Most recent pre-game exit per market
  const exitMap = new Map<string, { eventStartTime: string; minutesRemaining: number; timestamp: string }>();
  for (const ex of recentExits) {
    if (!exitMap.has(ex.marketId)) {
      exitMap.set(ex.marketId, {
        eventStartTime: ex.eventStartTime.toISOString(),
        minutesRemaining: Number(ex.minutesRemaining),
        timestamp: ex.timestamp.toISOString(),
      });
    }
  }

  // Live mode flag per market
  const liveModeMap = new Map<string, boolean>();
  for (const ev of recentStarts) {
    if (!liveModeMap.has(ev.marketId)) {
      liveModeMap.set(ev.marketId, ev.liveModeEnabled);
    }
  }

  // ── Phase priority sort ──────────────────────────────────────────

  const phasePriority: Record<string, number> = {
    ACTIVE: 0, LIVE: 1, ELIGIBLE: 2, PRE_GAME_EXIT: 3, DISABLED: 4,
  };

  // ── Build market rows ────────────────────────────────────────────

  const markets = configs.map((c) => {
    const s = stateMap.get(c.marketId) ?? null;
    const earnings = earningsMap.get(c.marketId) ?? null;
    const spread = latestSpreadMap.get(c.marketId) ?? null;
    const spreadHistory = spreadHistoryMap.get(c.marketId) ?? [];
    const book = bookMap.get(c.marketId) ?? null;
    const preGameExit = exitMap.get(c.marketId) ?? null;
    const liveMode = liveModeMap.get(c.marketId) ?? false;
    const fillCount = fillCountMap.get(c.marketId) ?? 0;
    const dump = dumpMap.get(c.marketId) ?? { dumpCount: 0, totalDumpCost: 0 };

    const yesBalance = s ? Number(s.yesBalance) : 0;
    const noBalance = s ? Number(s.noBalance) : 0;
    const netExposure = yesBalance - noBalance;
    const positionUtilPct = c.maxPosition > 0 ? Math.abs(netExposure) / c.maxPosition : 0;

    const svRatio =
      spread !== null && Number(c.rewardsMaxSpread) > 0
        ? (spread.totalSpread / 2) / Number(c.rewardsMaxSpread)
        : null;

    return {
      config: {
        marketId: c.marketId,
        title: c.title,
        status: c.status,
        ratePerDay: Number(c.ratePerDay),
        competitiveness: Number(c.competitiveness),
        rewardScore: Number(c.rewardScore),
        maxPosition: c.maxPosition,
        rewardsMaxSpread: Number(c.rewardsMaxSpread),
        eventStartTime: c.eventStartTime,
        negRisk: c.negRisk,
        minOrderSize: Number(c.minOrderSize),
      },
      state: s
        ? {
            midpoint: Number(s.midpoint),
            yesBalance,
            noBalance,
            netExposure,
            positionUtilPct,
            realizedPnl: Number(s.realizedPnl),
            tripped: s.tripped,
            hardTripped: s.hardTripped,
            reason: s.reason,
            updatedAt: s.updatedAt.toISOString(),
          }
        : null,
      earnings,
      spread,
      svRatio,
      spreadHistory,
      book,
      preGameExit,
      liveMode,
      fillCount,
      dumpCount: dump.dumpCount,
      totalDumpCost: dump.totalDumpCost,
    };
  });

  markets.sort((a, b) => {
    const pa = phasePriority[a.config.status ?? ""] ?? 5;
    const pb = phasePriority[b.config.status ?? ""] ?? 5;
    if (pa !== pb) return pa - pb;
    return (b.config.rewardScore ?? 0) - (a.config.rewardScore ?? 0);
  });

  // ── Totals ───────────────────────────────────────────────────────

  const totalRealized = states.reduce((sum, s) => sum + Number(s.realizedPnl), 0);
  const dailyStartingPnl =
    latestResets[0] !== undefined ? Number(latestResets[0].newStartingPnl) : 0;
  const totalEpochRewards = [...earningsMap.values()].reduce(
    (sum, e) => sum + Number(e.rewardsUsdc),
    0,
  );
  const totalFills = Number(totalFillRow[0]?.total ?? 0);
  const totalSpreadCost = Number(totalSpreadCostRow[0]?.total ?? 0);

  // Recent circuit trips for the alerts panel
  const circuitTrips = recentTrips.map((t) => ({
    marketId: t.marketId,
    reason: t.reason,
    details: t.details,
    timestamp: t.timestamp.toISOString(),
  }));

  return NextResponse.json({
    markets,
    totals: {
      totalRealized,
      dailyPnl: totalRealized - dailyStartingPnl,
      totalEpochRewards,
      totalFills,
      totalSpreadCost,
      activeMarkets: configs.length,
    },
    circuitTrips,
  });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    console.error("[/api/cockpit] Error:", message);
    return NextResponse.json(
      { error: message },
      { status: 500 },
    );
  }
}
