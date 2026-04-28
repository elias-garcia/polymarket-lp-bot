export const dynamic = "force-dynamic";

import { getDb } from "@/lib/db";
import {
  orderPlacedEvents,
  orderCancelledEvents,
  orderExecutions,
  lpDumpCompletedEvents,
  marketConfigs,
} from "@polymarket/db";
import { desc, gte, sql } from "drizzle-orm";
import { NextResponse } from "next/server";
import { midnightUtcSeconds } from "@/lib/activity-pnl";

/**
 * GET /api/orders
 *
 * Query params:
 *   page       — 1-based page number (default 1)
 *   pageSize   — rows per page, capped at 500 (default 50)
 *   reason     — filter cancel reason. "all" or omitted → no filter (all event
 *                types). Any specific reason → return only cancelled events
 *                whose reason matches.
 *
 * Returns today's (since UTC midnight) order activity — placed, cancelled,
 * filled (bot's resting BUY got matched), and dumped (unwind engine's FAK SELL
 * matched on book) — merged into a single time-descending stream, enriched
 * with market titles, then paginated. Stats reflect the full unfiltered set.
 */
export async function GET(req: Request): Promise<Response> {
  const db = getDb();
  const { searchParams } = new URL(req.url);

  const page = Math.max(1, Number(searchParams.get("page") ?? "1"));
  const pageSize = Math.min(
    Math.max(1, Number(searchParams.get("pageSize") ?? "50")),
    500,
  );
  const reasonParam = searchParams.get("reason");
  const reasonFilter =
    reasonParam && reasonParam !== "all" && reasonParam !== "" ? reasonParam : null;

  const twentyFourHoursAgo = new Date(midnightUtcSeconds() * 1000);

  // Per-type cap so a runaway event type can't starve the others in the merged
  // view. 2000 rows × 4 types is plenty for the live table window. The badges
  // above the table show TRUE counts (uncapped — see countRows below) so the
  // operator can tell at a glance when the table is showing only a recent
  // slice of a much larger underlying volume.
  const perTypeCap = 2000;

  // Cheap COUNT(*) scans for the badges. Each table is timestamp-indexed so
  // these resolve via index range scans (no row materialisation), unlike the
  // capped data-fetches below which actually load 2000 rows × 4 types.
  async function countRows(table: typeof orderPlacedEvents | typeof orderCancelledEvents | typeof orderExecutions | typeof lpDumpCompletedEvents): Promise<number> {
    const r = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(table)
      .where(gte(table.timestamp, twentyFourHoursAgo));
    return r[0]?.count ?? 0;
  }

  const [placed, cancelled, filled, dumped, configs, placedTotal, cancelledTotal, filledTotal, dumpedTotal] = await Promise.all([
    db
      .select()
      .from(orderPlacedEvents)
      .where(gte(orderPlacedEvents.timestamp, twentyFourHoursAgo))
      .orderBy(desc(orderPlacedEvents.timestamp))
      .limit(perTypeCap),
    db
      .select()
      .from(orderCancelledEvents)
      .where(gte(orderCancelledEvents.timestamp, twentyFourHoursAgo))
      .orderBy(desc(orderCancelledEvents.timestamp))
      .limit(perTypeCap),
    db
      .select()
      .from(orderExecutions)
      .where(gte(orderExecutions.timestamp, twentyFourHoursAgo))
      .orderBy(desc(orderExecutions.timestamp))
      .limit(perTypeCap),
    db
      .select()
      .from(lpDumpCompletedEvents)
      .where(gte(lpDumpCompletedEvents.timestamp, twentyFourHoursAgo))
      .orderBy(desc(lpDumpCompletedEvents.timestamp))
      .limit(perTypeCap),
    db
      .select({ marketId: marketConfigs.marketId, title: marketConfigs.title })
      .from(marketConfigs),
    countRows(orderPlacedEvents),
    countRows(orderCancelledEvents),
    countRows(orderExecutions),
    countRows(lpDumpCompletedEvents),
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

  // Collect every distinct cancel reason we actually saw, so the UI's filter
  // dropdown always reflects the live dataset (not a hardcoded enum that can
  // drift as new reasons are added to the bot).
  const reasonCounts = new Map<string, number>();
  for (const c of cancelledOrders) {
    reasonCounts.set(c.reason, (reasonCounts.get(c.reason) ?? 0) + 1);
  }
  const availableReasons = [...reasonCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([reason, count]) => ({ reason, count }));

  // Build the merged time-descending stream.
  let merged: Array<
    | (typeof placedOrders)[number]
    | (typeof cancelledOrders)[number]
    | (typeof filledOrders)[number]
    | (typeof dumpedOrders)[number]
  >;

  if (reasonFilter !== null) {
    // When filtering by reason, only cancelled events can match — everything
    // else is dropped. Keeps the filter's semantics unambiguous.
    merged = cancelledOrders.filter((o) => o.reason === reasonFilter);
  } else {
    merged = [
      ...placedOrders,
      ...cancelledOrders,
      ...filledOrders,
      ...dumpedOrders,
    ];
  }

  merged.sort(
    (a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime(),
  );

  const totalCount = merged.length;
  const totalPages = Math.max(1, Math.ceil(totalCount / pageSize));
  const safePage = Math.min(page, totalPages);
  const start = (safePage - 1) * pageSize;
  const items = merged.slice(start, start + pageSize);

  return NextResponse.json({
    items,
    page: safePage,
    pageSize,
    totalCount,
    totalPages,
    availableReasons,
    reasonFilter: reasonFilter ?? "all",
    // Uncapped per-type totals for the badges. The table itself only renders
    // the most recent `perTypeCap` rows of each type — when these totals
    // exceed the cap, `truncated: true` tells the UI to surface a hint.
    stats: {
      placedCount: placedTotal,
      cancelledCount: cancelledTotal,
      filledCount: filledTotal,
      dumpedCount: dumpedTotal,
    },
    truncated:
      placedTotal > perTypeCap ||
      cancelledTotal > perTypeCap ||
      filledTotal > perTypeCap ||
      dumpedTotal > perTypeCap,
    perTypeCap,
  });
}
