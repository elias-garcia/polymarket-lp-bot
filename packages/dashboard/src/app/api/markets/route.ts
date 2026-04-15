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
    // Single query: grab the latest scanned_at, then return all rows for that batch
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
      bid_vol_24h: string;
      depth_bid_usdc: string;
      depth_ask_usdc: string;
      queue_ahead_usdc: string;
      fill_risk: string;
      market_share_factor: string;
      expected_daily_reward: string;
      expected_fills_per_day: string;
      dump_cost_per_day: string;
      fee_cost_per_day: string;
      composite_score: string;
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
        COALESCE(bid_vol_24h, 0) AS bid_vol_24h,
        COALESCE(depth_bid_usdc, 0) AS depth_bid_usdc,
        COALESCE(depth_ask_usdc, 0) AS depth_ask_usdc,
        COALESCE(queue_ahead_usdc, 0) AS queue_ahead_usdc,
        COALESCE(fill_risk, 0) AS fill_risk,
        COALESCE(market_share_factor, 0) AS market_share_factor,
        COALESCE(expected_daily_reward, 0) AS expected_daily_reward,
        COALESCE(expected_fills_per_day, 0) AS expected_fills_per_day,
        COALESCE(dump_cost_per_day, 0) AS dump_cost_per_day,
        COALESCE(fee_cost_per_day, 0) AS fee_cost_per_day,
        COALESCE(composite_score, 0) AS composite_score
      FROM scanner_candidates
      WHERE scanned_at = (SELECT MAX(scanned_at) FROM scanner_candidates)
      ORDER BY rank ASC
    `);

    if (rows.length === 0) {
      return NextResponse.json({ scannedAt: null, candidates: [] });
    }

    const scannedAt = rows[0]!.scanned_at;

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
      bidVol24h: Number(r.bid_vol_24h),
      depthBidUsdc: Number(r.depth_bid_usdc),
      depthAskUsdc: Number(r.depth_ask_usdc),
      queueAheadUsdc: Number(r.queue_ahead_usdc),
      fillRisk: Number(r.fill_risk),
      marketShareFactor: Number(r.market_share_factor),
      expectedDailyReward: Number(r.expected_daily_reward),
      expectedFillsPerDay: Number(r.expected_fills_per_day),
      dumpCostPerDay: Number(r.dump_cost_per_day),
      feeCostPerDay: Number(r.fee_cost_per_day),
      compositeScore: Number(r.composite_score),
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
