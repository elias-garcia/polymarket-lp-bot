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
 * Also surfaces `operatingMode` from `bot_config` so the markets page
 * can render a banner when the bot is in `unwind_only` mode (where it
 * intentionally stops running the scanner — without the banner, an empty
 * table after a mode flip looks like a scanner failure).
 *
 * Returns { scannedAt: null, candidates: [], operatingMode: "normal" }
 * when the table doesn't exist yet (migration pending) or when no scan
 * has run yet.
 */
export async function GET(): Promise<Response> {
  const db = getDb();

  // Operating-mode lookup is fail-soft: if the column / table is missing
  // we default to "normal" so the markets page renders without the banner
  // rather than 500-ing. Same fallback semantics as the bot's loader for
  // null DB values.
  async function loadOperatingMode(): Promise<"normal" | "unwind_only"> {
    try {
      const cfgRows = await db.execute<{ operating_mode: string | null }>(sql`
        SELECT operating_mode
        FROM bot_config
        ORDER BY created_at DESC
        LIMIT 1
      `);
      const raw = cfgRows[0]?.operating_mode ?? "normal";
      return raw === "unwind_only" ? "unwind_only" : "normal";
    } catch {
      return "normal";
    }
  }

  try {
    // Single query: grab the latest scanned_at, then return all rows for that batch.
    // Trade-derived metrics (bid_vol_24h, depth_*, queue_ahead_usdc, fill_risk,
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
      event_slug: string | null;
      min_order_size: number | null;
      volume_24h: string;
      bid_vol_24h: string | null;
      ask_vol_24h: string | null;
      depth_bid_usdc: string | null;
      depth_ask_usdc: string | null;
      queue_ahead_usdc: string | null;
      no_queue_ahead_usdc: string | null;
      fill_risk: string | null;
      market_share_factor: string | null;
      expected_daily_reward: string | null;
      expected_fills_per_day: string | null;
      dump_cost_per_day: string | null;
      fee_cost_per_day: string | null;
      composite_score: string | null;
      shield_usdc: string | null;
      shield_usdc_no: string | null;
      shield_failed_side: string | null;
      dump_book_failed_side: string | null;
    }>(sql`
      SELECT
        sc.scanned_at,
        sc.rank,
        sc.market_id,
        sc.title,
        sc.rate_per_day,
        sc.competitiveness,
        sc.reward_score,
        sc.rewards_max_spread,
        sc.outcome,
        sc.outcome_detail,
        sc.event_start_time,
        -- Read the slug directly from scanner_candidates. Earlier this was
        -- pulled from market_configs via LEFT JOIN, but market_configs only
        -- contains ACTIVE markets — every skipped candidate (most rows in
        -- "all" mode) lost its hyperlink to the Polymarket page. The
        -- scanner now persists event_slug on every candidate row so this
        -- works uniformly. COALESCE with the join keeps historical rows
        -- (that pre-date the column on scanner_candidates) populated for
        -- active markets.
        COALESCE(sc.event_slug, mc.event_slug) AS event_slug,
        sc.min_order_size,
        COALESCE(sc.volume_24h, 0) AS volume_24h,
        sc.bid_vol_24h,
        sc.ask_vol_24h,
        sc.depth_bid_usdc,
        sc.depth_ask_usdc,
        sc.queue_ahead_usdc,
        sc.no_queue_ahead_usdc,
        sc.fill_risk,
        sc.market_share_factor,
        sc.expected_daily_reward,
        sc.expected_fills_per_day,
        sc.dump_cost_per_day,
        sc.fee_cost_per_day,
        sc.composite_score,
        sc.shield_usdc,
        sc.shield_usdc_no,
        sc.shield_failed_side,
        sc.dump_book_failed_side
      FROM scanner_candidates sc
      LEFT JOIN market_configs mc ON mc.market_id = sc.market_id
      WHERE sc.scanned_at = (SELECT MAX(scanned_at) FROM scanner_candidates)
      ORDER BY sc.rank ASC
    `);

    // operatingMode is fetched in parallel with the candidate list — one
    // extra round-trip but the table is tiny (latest of ~10 rows).
    const operatingMode = await loadOperatingMode();

    if (rows.length === 0) {
      return NextResponse.json({ scannedAt: null, candidates: [], operatingMode });
    }

    const scannedAt = rows[0]!.scanned_at;

    const toNum = (v: string | null): number | null => (v === null ? null : Number(v));

    // Validate shield_failed_side / dump_book_failed_side against the known
    // union to avoid leaking unexpected text values into the UI. The bot
    // writes one of these four possibilities, but a manual DB edit (or a
    // future writer that doesn't share the constraint) shouldn't break the
    // dashboard. Anything else collapses to null — same as a row that
    // pre-dates the column.
    const toFailedSide = (v: string | null): "bid" | "ask" | "both" | null => {
      if (v === "bid" || v === "ask" || v === "both") return v;
      return null;
    };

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
      eventSlug: r.event_slug ?? null,
      minOrderSize: r.min_order_size ?? null,
      volume24h: Number(r.volume_24h),
      bidVol24h: toNum(r.bid_vol_24h),
      askVol24h: toNum(r.ask_vol_24h),
      depthBidUsdc: toNum(r.depth_bid_usdc),
      depthAskUsdc: toNum(r.depth_ask_usdc),
      queueAheadUsdc: toNum(r.queue_ahead_usdc),
      noQueueAheadUsdc: toNum(r.no_queue_ahead_usdc),
      fillRisk: toNum(r.fill_risk),
      marketShareFactor: toNum(r.market_share_factor),
      expectedDailyReward: toNum(r.expected_daily_reward),
      expectedFillsPerDay: toNum(r.expected_fills_per_day),
      dumpCostPerDay: toNum(r.dump_cost_per_day),
      feeCostPerDay: toNum(r.fee_cost_per_day),
      compositeScore: toNum(r.composite_score),
      shieldUsdc: toNum(r.shield_usdc),
      shieldUsdcNo: toNum(r.shield_usdc_no),
      shieldFailedSide: toFailedSide(r.shield_failed_side),
      dumpBookFailedSide: toFailedSide(r.dump_book_failed_side),
    }));

    return NextResponse.json({ scannedAt, candidates, operatingMode });
  } catch (err: unknown) {
    // Table doesn't exist yet (migration pending) or other DB error —
    // return empty state so the dashboard shows the "waiting for first scan" placeholder.
    const message = err instanceof Error ? err.message : String(err);
    console.error("[/api/markets] Error:", message);
    return NextResponse.json({ scannedAt: null, candidates: [], operatingMode: "normal" });
  }
}
