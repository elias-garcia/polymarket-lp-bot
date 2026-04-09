export const dynamic = "force-dynamic";

import { getDb } from "@/lib/db";
import { marketConfigs, rewardEarnings, rewardEarningsFetchedEvents } from "@polymarket/shared/schema";
import { desc, gte, not, eq } from "drizzle-orm";
import { NextResponse } from "next/server";

/**
 * GET /api/rewards
 *
 * Returns reward earnings history for the last 30 days across all markets,
 * plus per-market efficiency and current rate data.
 */
export async function GET(): Promise<Response> {
  const db = getDb();

  const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1_000);

  const [configs, earnings, recentEvents] = await Promise.all([
    db
      .select()
      .from(marketConfigs)
      .where(not(eq(marketConfigs.status, "disabled")))
      .orderBy(desc(marketConfigs.rewardScore)),
    db
      .select()
      .from(rewardEarnings)
      .where(gte(rewardEarnings.fetchedAt, thirtyDaysAgo))
      .orderBy(rewardEarnings.date),
    db
      .select()
      .from(rewardEarningsFetchedEvents)
      .where(gte(rewardEarningsFetchedEvents.timestamp, thirtyDaysAgo))
      .orderBy(rewardEarningsFetchedEvents.timestamp),
  ]);

  // Group earnings history by market
  const earningsByMarket = new Map<
    string,
    Array<{ date: string; rewardsUsdc: number; efficiency: number; ratePerDay: number; capitalDeployed: number }>
  >();
  for (const row of earnings) {
    const list = earningsByMarket.get(row.marketId) ?? [];
    list.push({
      date: row.date,
      rewardsUsdc: Number(row.rewardsUsdc),
      efficiency: Number(row.efficiency),
      ratePerDay: Number(row.ratePerDay),
      capitalDeployed: Number(row.capitalDeployed),
    });
    earningsByMarket.set(row.marketId, list);
  }

  // Per-market latest efficiency events for sparkline data
  const eventsByMarket = new Map<
    string,
    Array<{ timestamp: string; earnedUsdc: number; efficiency: number }>
  >();
  for (const ev of recentEvents) {
    const list = eventsByMarket.get(ev.marketId) ?? [];
    list.push({
      timestamp: ev.timestamp.toISOString(),
      earnedUsdc: Number(ev.earnedUsdc),
      efficiency: Number(ev.efficiency),
    });
    eventsByMarket.set(ev.marketId, list);
  }

  const markets = configs.map((c) => {
    const history = earningsByMarket.get(c.marketId) ?? [];
    const events = eventsByMarket.get(c.marketId) ?? [];
    const latestHistory = history.at(-1);
    const totalEpochEarnings = history.reduce((sum, h) => sum + h.rewardsUsdc, 0);

    return {
      marketId: c.marketId,
      title: c.title,
      status: c.status,
      ratePerDay: Number(c.ratePerDay),
      competitiveness: Number(c.competitiveness),
      rewardScore: Number(c.rewardScore),
      rewardsMaxSpread: Number(c.rewardsMaxSpread),
      latestEarnings: latestHistory ?? null,
      totalEpochEarnings,
      history,
      efficiencyEvents: events,
    };
  });

  const grandTotalEpoch = markets.reduce((sum, m) => sum + m.totalEpochEarnings, 0);
  const avgEfficiency =
    markets.length > 0
      ? markets.reduce((sum, m) => sum + (m.latestEarnings?.efficiency ?? 0), 0) / markets.length
      : 0;

  return NextResponse.json({
    markets,
    summary: {
      totalEpochRewards: grandTotalEpoch,
      avgEfficiency,
      marketCount: markets.length,
    },
  });
}
