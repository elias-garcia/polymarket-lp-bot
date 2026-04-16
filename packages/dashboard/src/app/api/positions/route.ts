export const dynamic = "force-dynamic";

import { getDb } from "@/lib/db";
import {
  positionOpenedEvents,
  positionDumpedEvents,
  marketConfigs,
} from "@polymarket/bot/src/db/schema";
import { desc, sql } from "drizzle-orm";
import { NextResponse } from "next/server";

/**
 * GET /api/positions?limit=100
 *
 * Returns:
 *   - open: positions currently held (sum_opened - sum_dumped > dust)
 *     with weighted-average fill price and first/last fill timestamps.
 *   - recentOpened: latest N open events (inventory audit trail).
 *   - recentDumped: latest N dump events.
 *
 * Notes:
 *   - Positions are not snapshotted; they're rebuilt from the event log here.
 *     The bot rehydrates live state on boot from the Polymarket data-api
 *     (reconcilePositions), so this view may briefly drift from the bot's
 *     in-memory state during that rehydration window.
 *   - Dust threshold matches the bot reducer: 0.01 tokens.
 */
const DUST = 0.01;

export async function GET(req: Request): Promise<Response> {
  const db = getDb();
  const { searchParams } = new URL(req.url);
  const limit = Math.min(Number(searchParams.get("limit") ?? "100"), 500);

  const [openedAgg, dumpedAgg, recentOpened, recentDumped, configs] =
    await Promise.all([
      // Weighted-avg fill price per tokenId, plus first/last fill timestamps.
      db.execute<{
        token_id: string;
        market_id: string;
        total_opened: string;
        weighted_notional: string;
        first_filled_at: Date;
        last_filled_at: Date;
        neg_risk: boolean;
      }>(sql`
        SELECT token_id,
               market_id,
               SUM(size::numeric)                  AS total_opened,
               SUM(size::numeric * price::numeric) AS weighted_notional,
               MIN(timestamp)                      AS first_filled_at,
               MAX(timestamp)                      AS last_filled_at,
               BOOL_OR(neg_risk)                   AS neg_risk
        FROM position_opened_events
        GROUP BY token_id, market_id
      `),
      // Total dumped size per tokenId.
      db.execute<{ token_id: string; total_dumped: string }>(sql`
        SELECT token_id, SUM(size::numeric) AS total_dumped
        FROM position_dumped_events
        GROUP BY token_id
      `),
      db
        .select()
        .from(positionOpenedEvents)
        .orderBy(desc(positionOpenedEvents.timestamp))
        .limit(limit),
      db
        .select()
        .from(positionDumpedEvents)
        .orderBy(desc(positionDumpedEvents.timestamp))
        .limit(limit),
      db.select({
        marketId: marketConfigs.marketId,
        title: marketConfigs.title,
      }).from(marketConfigs),
    ]);

  const titleMap = new Map(configs.map((c) => [c.marketId, c.title]));
  const dumpedMap = new Map<string, number>(
    dumpedAgg.map((r) => [r.token_id, Number(r.total_dumped)]),
  );

  const open = openedAgg
    .map((r) => {
      const totalOpened = Number(r.total_opened);
      const totalDumped = dumpedMap.get(r.token_id) ?? 0;
      const outstanding = totalOpened - totalDumped;
      const avgFillPrice =
        totalOpened > 0 ? Number(r.weighted_notional) / totalOpened : 0;
      return {
        tokenId: r.token_id,
        marketId: r.market_id,
        title: titleMap.get(r.market_id) ?? null,
        size: outstanding,
        totalOpened,
        totalDumped,
        avgFillPrice,
        negRisk: r.neg_risk,
        firstFilledAt: r.first_filled_at.toISOString(),
        lastFilledAt: r.last_filled_at.toISOString(),
      };
    })
    .filter((p) => p.size > DUST)
    .sort(
      (a, b) =>
        new Date(b.lastFilledAt).getTime() -
        new Date(a.lastFilledAt).getTime(),
    );

  return NextResponse.json({
    open,
    recentOpened: recentOpened.map((e) => ({
      id: e.id,
      marketId: e.marketId,
      title: titleMap.get(e.marketId) ?? null,
      tokenId: e.tokenId,
      size: Number(e.size),
      price: Number(e.price),
      negRisk: e.negRisk,
      timestamp: e.timestamp.toISOString(),
    })),
    recentDumped: recentDumped.map((e) => ({
      id: e.id,
      tokenId: e.tokenId,
      size: Number(e.size),
      dumpPrice: Number(e.dumpPrice),
      timestamp: e.timestamp.toISOString(),
    })),
    stats: {
      openCount: open.length,
      totalOutstandingSize: open.reduce((s, p) => s + p.size, 0),
      totalOutstandingNotional: open.reduce(
        (s, p) => s + p.size * p.avgFillPrice,
        0,
      ),
    },
  });
}
