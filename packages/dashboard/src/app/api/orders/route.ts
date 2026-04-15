export const dynamic = "force-dynamic";

import { getDb } from "@/lib/db";
import { orderPlacedEvents, orderCancelledEvents, marketConfigs } from "@polymarket/shared/schema";
import { desc, gte } from "drizzle-orm";
import { NextResponse } from "next/server";
import { midnightUtcSeconds } from "@/lib/activity-pnl";

/**
 * GET /api/orders?limit=100
 *
 * Returns recent order placed and cancelled events, enriched with
 * market titles for display.
 */
export async function GET(req: Request): Promise<Response> {
  const db = getDb();
  const { searchParams } = new URL(req.url);
  const limit = Math.min(Number(searchParams.get("limit") ?? "100"), 500);

  const twentyFourHoursAgo = new Date(midnightUtcSeconds() * 1000);

  const [placed, cancelled, configs] = await Promise.all([
    db
      .select()
      .from(orderPlacedEvents)
      .where(gte(orderPlacedEvents.timestamp, twentyFourHoursAgo))
      .orderBy(desc(orderPlacedEvents.timestamp))
      .limit(limit),
    db
      .select()
      .from(orderCancelledEvents)
      .where(gte(orderCancelledEvents.timestamp, twentyFourHoursAgo))
      .orderBy(desc(orderCancelledEvents.timestamp))
      .limit(limit),
    db.select({ marketId: marketConfigs.marketId, title: marketConfigs.title }).from(marketConfigs),
  ]);

  const titleMap = new Map(configs.map((c) => [c.marketId, c.title]));

  const placedOrders = placed.map((o) => ({
    id: o.id,
    orderId: o.orderId,
    marketId: o.marketId,
    title: titleMap.get(o.marketId) ?? null,
    tokenId: o.tokenId,
    side: o.side,
    price: o.price,
    size: o.size,
    layer: o.layer,
    timestamp: o.timestamp.toISOString(),
    type: "placed" as const,
  }));

  const cancelledOrders = cancelled.map((o) => ({
    id: o.id,
    orderId: o.orderId,
    marketId: o.marketId,
    title: titleMap.get(o.marketId) ?? null,
    reason: o.reason,
    timestamp: o.timestamp.toISOString(),
    type: "cancelled" as const,
  }));

  // Merge and sort by time descending
  const allEvents = [...placedOrders, ...cancelledOrders].sort(
    (a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime(),
  );

  return NextResponse.json({
    placed: placedOrders,
    cancelled: cancelledOrders,
    all: allEvents.slice(0, limit),
    stats: {
      placedCount: placed.length,
      cancelledCount: cancelled.length,
    },
  });
}
