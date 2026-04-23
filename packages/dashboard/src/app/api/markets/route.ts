export const dynamic = "force-dynamic";

import { getDb } from "@/lib/db";
import { sql } from "drizzle-orm";
import { NextResponse } from "next/server";

/**
 * GET /api/markets
 *
 * Returns the latest scanner candidate batch for the debug page.
 * Shows all markets considered in the most recent scan, ranked by
 * rewardScore, with outcome badges indicating what happened to each.
 *
 * Returns { scannedAt: null, candidates: [] } when the table doesn't
 * exist yet (migration pending) or when no scan has run yet.
 */
export async function GET(): Promise<Response> {
  const db = getDb();

  try {
    // Single query: grab the latest scanned_at, then return all rows for that batch.
    // Trade-derived metrics (bid_vol_12h, depth_*, queue_ahead_usdc, fill_risk,
    // market_share_factor, expected_*, *_cost_per_day, composite_score) are nullable
    // in the DB — skipped markets that never reached Phase 3 leave them null. We
    // preserve null here so the UI can render `—` rather than a misleading 0.
    const rows = await db.execute<{
      scanned_at: string;
      rank: number;
      market_id: string;
      title: string;
      rate_per_day: string;
      competitiveness: string;
      reward_score: string;
      rewards_max_spread: string;
      outcome: string;
      outcome_detail: string | null;
      event_start_time: string | null;
      min_order_size: number | null;
      volume_24h: string;
      bid_vol_12h: string | null;
      depth_bid_usdc: string | null;
      depth_ask_usdc: string | null;
      queue_ahead_usdc: string | null;
      fill_risk: string | null;
      market_share_factor: string | null;
      expected_daily_reward: string | null;
      expected_fills_per_day: string | null;
      dump_cost_per_day: string | null;
      fee_cost_per_day: string | null;
      composite_score: string | null;
    }>(sql`
      SELECT
        scanned_at,
        rank,
        market_id,
        title,
        rate_per_day,
        competitiveness,
        reward_score,
        rewards_max_spread,
        outcome,
        outcome_detail,
        event_start_time,
        min_order_size,
        COALESCE(volume_24h, 0) AS volume_24h,
        bid_vol_12h,
        depth_bid_usdc,
        depth_ask_usdc,
        queue_ahead_usdc,
        fill_risk,
        market_share_factor,
        expected_daily_reward,
        expected_fills_per_day,
        dump_cost_per_day,
        fee_cost_per_day,
        composite_score
      FROM scanner_candidates
      WHERE scanned_at = (SELECT MAX(scanned_at) FROM scanner_candidates)
      ORDER BY rank ASC
    `);

    if (rows.length === 0) {
      return NextResponse.json({ scannedAt: null, candidates: [] });
    }

    const scannedAt = rows[0]!.scanned_at;

    const toNum = (v: string | null): number | null => (v === null ? null : Number(v));

    const candidates = rows.map((r) => ({
      rank: r.rank,
      marketId: r.market_id,
      title: r.title,
      ratePerDay: Number(r.rate_per_day),
      competitiveness: Number(r.competitiveness),
      rewardScore: Number(r.reward_score),
      rewardsMaxSpread: Number(r.rewards_max_spread),
      outcome: r.outcome,
      outcomeDetail: r.outcome_detail ?? null,
      eventStartTime: r.event_start_time ?? null,
      minOrderSize: r.min_order_size ?? null,
      volume24h: Number(r.volume_24h),
      bidVol12h: toNum(r.bid_vol_12h),
      depthBidUsdc: toNum(r.depth_bid_usdc),
      depthAskUsdc: toNum(r.depth_ask_usdc),
      queueAheadUsdc: toNum(r.queue_ahead_usdc),
      fillRisk: toNum(r.fill_risk),
      marketShareFactor: toNum(r.market_share_factor),
      expectedDailyReward: toNum(r.expected_daily_reward),
      expectedFillsPerDay: toNum(r.expected_fills_per_day),
      dumpCostPerDay: toNum(r.dump_cost_per_day),
      feeCostPerDay: toNum(r.fee_cost_per_day),
      compositeScore: toNum(r.composite_score),
    }));

    return NextResponse.json({ scannedAt, candidates });
  } catch (err: unknown) {
    // Table doesn't exist yet (migration pending) or other DB error —
    // return empty state so the dashboard shows the "waiting for first scan" placeholder.
    const message = err instanceof Error ? err.message : String(err);
    console.error("[/api/markets] Error:", message);
    return NextResponse.json({ scannedAt: null, candidates: [] });
  }
}
