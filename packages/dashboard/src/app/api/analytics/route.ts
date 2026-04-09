export const dynamic = "force-dynamic";

import { getDb } from "@/lib/db";
import {
  fillEvents,
  orderPlacedEvents,
  lpDumpCompletedEvents,
  midpointEvents,
  marketConfigs,
  lpSpreadEvents,
  marketPhaseLog,
  marketRemovedEvents,
} from "@polymarket/shared/schema";
import { desc, gte, not, eq } from "drizzle-orm";
import { NextResponse } from "next/server";

/**
 * GET /api/analytics?range=7d|24h|all
 *
 * Returns analytics data:
 * - Fill rate per market (fills/hour)
 * - Spread cost distribution (adverse selection cost per fill)
 * - Midpoint volatility (tick-to-tick moves)
 * - Market phase history
 * - Market churn (how often scanner swaps markets)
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

  const [fills, ordersPlaced, dumps, midpoints, configs, spreads, phaseLog, removals] = await Promise.all([
    db
      .select()
      .from(fillEvents)
      .where(gte(fillEvents.timestamp, cutoff))
      .orderBy(fillEvents.timestamp),
    db
      .select()
      .from(orderPlacedEvents)
      .where(gte(orderPlacedEvents.timestamp, cutoff))
      .orderBy(orderPlacedEvents.timestamp),
    db
      .select()
      .from(lpDumpCompletedEvents)
      .where(gte(lpDumpCompletedEvents.timestamp, cutoff))
      .orderBy(lpDumpCompletedEvents.timestamp),
    db
      .select()
      .from(midpointEvents)
      .where(gte(midpointEvents.timestamp, cutoff))
      .orderBy(midpointEvents.timestamp),
    db
      .select()
      .from(marketConfigs)
      .where(not(eq(marketConfigs.status, "disabled"))),
    db
      .select()
      .from(lpSpreadEvents)
      .where(gte(lpSpreadEvents.timestamp, cutoff))
      .orderBy(desc(lpSpreadEvents.timestamp))
      .limit(500),
    db
      .select()
      .from(marketPhaseLog)
      .where(gte(marketPhaseLog.timestamp, cutoff))
      .orderBy(desc(marketPhaseLog.timestamp))
      .limit(50),
    db
      .select()
      .from(marketRemovedEvents)
      .where(gte(marketRemovedEvents.timestamp, cutoff))
      .orderBy(desc(marketRemovedEvents.timestamp))
      .limit(20),
  ]);

  const titleMap = new Map(configs.map((c) => [c.marketId, c.title]));
  const rangeHours =
    range === "24h" ? 24 : range === "7d" ? 168 : Math.ceil((Date.now() - cutoff.getTime()) / 3_600_000);

  // ── Fill rate per market ────────────────────────────────────────
  const fillsByMarket = new Map<string, number>();
  for (const f of fills) {
    fillsByMarket.set(f.marketId, (fillsByMarket.get(f.marketId) ?? 0) + 1);
  }

  const ordersPlacedByMarket = new Map<string, number>();
  let totalSizePlaced = 0;
  let totalSizeFilled = 0;
  for (const o of ordersPlaced) {
    ordersPlacedByMarket.set(o.marketId, (ordersPlacedByMarket.get(o.marketId) ?? 0) + 1);
    totalSizePlaced += Number(o.size);
  }
  for (const f of fills) {
    totalSizeFilled += Number(f.filledSize);
  }

  // ── Spread cost distribution ────────────────────────────────────
  // Bucket dump spread costs into ranges for a histogram
  const spreadCostBuckets = [0, 0.001, 0.005, 0.01, 0.02, 0.05, 0.1, Infinity];
  const costHistogram = spreadCostBuckets.slice(0, -1).map((low, i) => {
    const high = spreadCostBuckets[i + 1] ?? Infinity;
    const count = dumps.filter((d) => {
      const cost = Number(d.spreadCost);
      return cost >= low && cost < high;
    }).length;
    return {
      label: high === Infinity ? `>${(low * 100).toFixed(1)}¢` : `${(low * 100).toFixed(1)}–${(high * 100).toFixed(1)}¢`,
      count,
    };
  });

  // ── Midpoint volatility per market ─────────────────────────────
  const midpointMovesByMarket = new Map<string, number[]>();
  for (const ev of midpoints) {
    const move = Math.abs(Number(ev.newPrice) - Number(ev.oldPrice));
    const list = midpointMovesByMarket.get(ev.marketId) ?? [];
    list.push(move);
    midpointMovesByMarket.set(ev.marketId, list);
  }

  const volatilityByMarket = [...midpointMovesByMarket.entries()].map(([marketId, moves]) => {
    const mean = moves.reduce((s, m) => s + m, 0) / moves.length;
    const variance = moves.reduce((s, m) => s + (m - mean) ** 2, 0) / moves.length;
    return {
      marketId,
      title: titleMap.get(marketId) ?? marketId.slice(0, 10) + "…",
      avgMove: mean,
      stdDev: Math.sqrt(variance),
      totalMoves: moves.length,
    };
  });

  // ── Per-market analytics summary ────────────────────────────────
  const perMarket = configs.map((c) => {
    const mFills = fillsByMarket.get(c.marketId) ?? 0;
    const mDumps = dumps.filter((d) => d.marketId === c.marketId);
    const mSpreads = spreads.filter((s) => s.marketId === c.marketId);
    const totalSpreadCost = mDumps.reduce((sum, d) => sum + Number(d.spreadCost), 0);

    // Average spread ratio (s/v) over the window
    const avgSpreadRatio =
      mSpreads.length > 0
        ? mSpreads.reduce((sum, s) => sum + Number(s.spreadRatio), 0) / mSpreads.length
        : null;

    const mOrdersPlaced = ordersPlacedByMarket.get(c.marketId) ?? 0;
    const fillRatePct = mOrdersPlaced > 0 ? (mFills / mOrdersPlaced) * 100 : null;

    return {
      marketId: c.marketId,
      title: c.title,
      ratePerDay: Number(c.ratePerDay),
      competitiveness: Number(c.competitiveness),
      ordersPlaced: mOrdersPlaced,
      fillCount: mFills,
      fillRatePct,
      fillsPerHour: rangeHours > 0 ? mFills / rangeHours : 0,
      dumpCount: mDumps.length,
      totalSpreadCost,
      avgSpreadRatioSV: avgSpreadRatio,
      spreadEventCount: mSpreads.length,
    };
  });

  return NextResponse.json({
    perMarket,
    costHistogram,
    volatilityByMarket,
    phaseLog: phaseLog.map((p) => ({
      marketId: p.marketId,
      title: titleMap.get(p.marketId) ?? p.marketId.slice(0, 10) + "…",
      oldPhase: p.oldPhase,
      newPhase: p.newPhase,
      reason: p.reason,
      timestamp: p.timestamp.toISOString(),
    })),
    removals: removals.map((r) => ({
      marketId: r.marketId,
      title: titleMap.get(r.marketId) ?? r.marketId.slice(0, 10) + "…",
      reason: r.reason,
      timestamp: r.timestamp.toISOString(),
    })),
    summary: {
      totalFills: fills.length,
      totalOrdersPlaced: ordersPlaced.length,
      fillRatePct: ordersPlaced.length > 0 ? (fills.length / ordersPlaced.length) * 100 : null,
      fillRateSizePct: totalSizePlaced > 0 ? (totalSizeFilled / totalSizePlaced) * 100 : null,
      totalDumps: dumps.length,
      totalSpreadCost: dumps.reduce((sum, d) => sum + Number(d.spreadCost), 0),
      fillsPerHour: rangeHours > 0 ? fills.length / rangeHours : 0,
    },
  });
}
