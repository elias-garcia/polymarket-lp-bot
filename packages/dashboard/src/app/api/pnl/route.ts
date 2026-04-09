export const dynamic = "force-dynamic";

import { getDb } from "@/lib/db";
import {
  fillEvents,
  lpDumpCompletedEvents,
  lpDumpRequestedEvents,
  marketRuntimeState,
  dailyResets,
  marketConfigs,
} from "@polymarket/shared/schema";
import { desc, gte, not, eq } from "drizzle-orm";
import { NextResponse } from "next/server";

/**
 * GET /api/pnl?range=7d|24h|all
 *
 * Returns P&L history for charting:
 * - Cumulative fill-based P&L timeline (realized)
 * - Dump spread costs (adverse selection cost estimate)
 * - Daily reset history
 * - Current realized + unrealized per market
 */
export async function GET(req: Request): Promise<Response> {
  const db = getDb();
  const { searchParams } = new URL(req.url);
  const range = searchParams.get("range") ?? "7d";

  const cutoff =
    range === "24h"
      ? new Date(Date.now() - 24 * 60 * 60 * 1_000)
      : range === "7d"
        ? new Date(Date.now() - 7 * 24 * 60 * 60 * 1_000)
        : new Date(0);

  const [fills, dumps, dumpRequests, states, configs, resets] = await Promise.all([
    db
      .select()
      .from(fillEvents)
      .where(gte(fillEvents.timestamp, cutoff))
      .orderBy(fillEvents.timestamp),
    db
      .select()
      .from(lpDumpCompletedEvents)
      .where(gte(lpDumpCompletedEvents.timestamp, cutoff))
      .orderBy(lpDumpCompletedEvents.timestamp),
    db
      .select()
      .from(lpDumpRequestedEvents)
      .where(gte(lpDumpRequestedEvents.timestamp, cutoff))
      .orderBy(desc(lpDumpRequestedEvents.timestamp))
      .limit(50),
    db.select().from(marketRuntimeState),
    db
      .select()
      .from(marketConfigs)
      .where(not(eq(marketConfigs.status, "disabled"))),
    db
      .select()
      .from(dailyResets)
      .where(gte(dailyResets.timestamp, cutoff))
      .orderBy(dailyResets.timestamp),
  ]);

  // ── Cumulative P&L timeline ────────────────────────────────────────
  // Build a unified timeline of fill events for charting.
  // Each fill: realized edge = |fill price - mid| approximated by
  // tracking running inventory cost. Here we just plot per-market realized.
  const pnlByMarket = new Map<string, number>();
  for (const s of states) {
    pnlByMarket.set(s.marketId, Number(s.realizedPnl));
  }

  // Timeline: every fill event contributes to a running sum.
  // We approximate by counting all fills in time buckets (hourly).
  const hourlyBuckets = new Map<string, { timestamp: string; fills: number; spreadCost: number }>();
  for (const fill of fills) {
    const hour = new Date(fill.timestamp);
    hour.setMinutes(0, 0, 0);
    const key = hour.toISOString();
    const bucket = hourlyBuckets.get(key) ?? { timestamp: key, fills: 0, spreadCost: 0 };
    bucket.fills += 1;
    hourlyBuckets.set(key, bucket);
  }
  for (const dump of dumps) {
    const hour = new Date(dump.timestamp);
    hour.setMinutes(0, 0, 0);
    const key = hour.toISOString();
    const bucket = hourlyBuckets.get(key) ?? { timestamp: key, fills: 0, spreadCost: 0 };
    bucket.spreadCost += Number(dump.spreadCost);
    hourlyBuckets.set(key, bucket);
  }

  // Aggregate current totals
  const totalRealized = states.reduce((sum, s) => sum + Number(s.realizedPnl), 0);
  const totalUnrealized = states.reduce((sum, s) => sum + Number(s.unrealizedPnl), 0);
  const totalSpreadCost = dumps.reduce((sum, d) => sum + Number(d.spreadCost), 0);

  // Last daily reset
  const latestReset = resets.at(-1);
  const dailyStartingPnl = latestReset ? Number(latestReset.newStartingPnl) : 0;

  // Per-market P&L breakdown
  const configMap = new Map(configs.map((c) => [c.marketId, c]));
  const perMarket = states.map((s) => ({
    marketId: s.marketId,
    title: configMap.get(s.marketId)?.title ?? s.marketId.slice(0, 10) + "…",
    realizedPnl: Number(s.realizedPnl),
    unrealizedPnl: Number(s.unrealizedPnl),
    totalPnl: Number(s.realizedPnl) + Number(s.unrealizedPnl),
  }));

  // Recent dump requests (fills that triggered inventory dump)
  const recentDumpRequests = dumpRequests.map((r) => ({
    marketId: r.marketId,
    dumpSide: r.dumpSide,
    size: Number(r.size),
    fillPrice: Number(r.fillPrice),
    timestamp: r.timestamp.toISOString(),
  }));

  // Dump events with spread cost
  const recentDumps = dumps.slice(-50).map((d) => ({
    marketId: d.marketId,
    dumpPrice: Number(d.dumpPrice),
    size: Number(d.size),
    spreadCost: Number(d.spreadCost),
    timestamp: d.timestamp.toISOString(),
  }));

  return NextResponse.json({
    summary: {
      totalRealized,
      totalUnrealized,
      totalPnl: totalRealized + totalUnrealized,
      dailyPnl: totalRealized + totalUnrealized - dailyStartingPnl,
      totalFills: fills.length,
      totalDumps: dumps.length,
      totalSpreadCost,
      // Spread cost as % of earned (adverse selection pressure)
      spreadCostPct: totalRealized > 0 ? totalSpreadCost / totalRealized : 0,
    },
    timeline: Array.from(hourlyBuckets.values()).sort(
      (a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime(),
    ),
    perMarket,
    dailyResets: resets.map((r) => ({
      previousDayPnl: Number(r.previousDayPnl),
      newStartingPnl: Number(r.newStartingPnl),
      timestamp: r.timestamp.toISOString(),
    })),
    recentDumpRequests,
    recentDumps,
  });
}
