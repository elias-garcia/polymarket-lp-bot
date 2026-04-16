export const dynamic = "force-dynamic";

import { getDb } from "@/lib/db";
import {
  orderPlacedEvents,
  orderCancelledEvents,
  fillEvents,
  lpDumpCompletedEvents,
  marketConfigs,
} from "@polymarket/bot/src/db/schema";
import { desc, gte } from "drizzle-orm";
import { NextResponse } from "next/server";
import { midnightUtcSeconds } from "@/lib/activity-pnl";

/**
 * GET /api/orders?limit=100
 *
 * Returns recent order activity — placed, cancelled, filled (bot's resting
 * BUY got matched), and dumped (unwind engine's FAK SELL matched on book) —
 * all merged into a single time-descending stream and enriched with market
 * titles. Each row type has its own `type` discriminator for the client.
 */
export async function GET(req: Request): Promise<Response> {
  const db = getDb();
  const { searchParams } = new URL(req.url);
  const limit = Math.min(Number(searchParams.get("limit") ?? "100"), 500);

  const twentyFourHoursAgo = new Date(midnightUtcSeconds() * 1000);

  const [placed, cancelled, filled, dumped, configs] = await Promise.all([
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
    db
      .select()
      .from(fillEvents)
      .where(gte(fillEvents.timestamp, twentyFourHoursAgo))
      .orderBy(desc(fillEvents.timestamp))
      .limit(limit),
    db
      .select()
      .from(lpDumpCompletedEvents)
      .where(gte(lpDumpCompletedEvents.timestamp, twentyFourHoursAgo))
      .orderBy(desc(lpDumpCompletedEvents.timestamp))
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

  const filledOrders = filled.map((f) => ({
    id: f.id,
    orderId: f.orderId,
    marketId: f.marketId,
    title: titleMap.get(f.marketId) ?? null,
    tokenId: f.tokenId,
    side: f.side,
    price: f.price,
    size: f.filledSize,
    timestamp: f.timestamp.toISOString(),
    type: "filled" as const,
  }));

  const dumpedOrders = dumped.map((d) => ({
    id: d.id,
    marketId: d.marketId,
    title: titleMap.get(d.marketId) ?? null,
    tokenId: d.tokenId,
    dumpPrice: d.dumpPrice,
    size: d.size,
    spreadCost: d.spreadCost,
    timestamp: d.timestamp.toISOString(),
    type: "dumped" as const,
  }));

  // Merge and sort by time descending.
  const allEvents = [...placedOrders, ...cancelledOrders, ...filledOrders, ...dumpedOrders].sort(
    (a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime(),
  );

  return NextResponse.json({
    placed: placedOrders,
    cancelled: cancelledOrders,
    filled: filledOrders,
    dumped: dumpedOrders,
    all: allEvents.slice(0, limit),
    stats: {
      placedCount: placed.length,
      cancelledCount: cancelled.length,
      filledCount: filled.length,
      dumpedCount: dumped.length,
    },
  });
}
