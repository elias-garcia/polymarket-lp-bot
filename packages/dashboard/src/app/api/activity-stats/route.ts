export const dynamic = "force-dynamic";

import { NextResponse } from "next/server";
import { getPolyCredentials } from "@/lib/env";
import { computeCashflowPnl, type RawTradeActivity } from "@/lib/activity-pnl";

// ─── Types ─────────────────────────────────────────────────────────

export type ActivityStats = {
  h24: {
    /** REWARD + MAKER_REBATE usdcSize in the last 24h */
    rewardsUsdc: number;
    /**
     * Pure cashflow P&L: sum(SELL.usdcSize) − sum(BUY.usdcSize) across all
     * TRADEs in the last 24h, grouped per market (conditionId) then summed.
     *
     * NO mark-to-market on open inventory — open positions are counted at
     * −100% of cost until they're sold or resolved. This matches the actual
     * USDC that has moved in/out of the wallet and is the same definition
     * the user is reconciling against on Polymarket's UI.
     *
     * Previous formula `sells − buys + inventoryValue` inflated P&L by the
     * mark-to-market value of held tokens (the bug the dashboard had).
     */
    pnlUsdc: number;
    /** Per-market cashflow P&L for drill-down/audit. */
    pnlByMarket: Record<string, number>;
    /** Number of BUY trades in the last 24h — each BUY = one fill event (the subsequent sells are the dump/exit) */
    fillCount: number;
  };
};

// ─── Helpers ───────────────────────────────────────────────────────

const DATA_API = "https://data-api.polymarket.com";
const PAGE_SIZE = 100;
const WINDOW_MS = 24 * 60 * 60 * 1000;

type ActivityItem = RawTradeActivity & {
  type: string;
  timestamp: number;
};

/**
 * Fetch pages from the activity endpoint until all items in the last 24h
 * have been retrieved. Stops as soon as a page contains an item older than
 * the window — there is no need to paginate further.
 */
async function fetch24hActivity(address: string): Promise<ActivityItem[]> {
  const cutoff = (Date.now() - WINDOW_MS) / 1000; // seconds
  const items: ActivityItem[] = [];
  let offset = 0;

  while (true) {
    const url = `${DATA_API}/activity?user=${address}&limit=${PAGE_SIZE.toString()}&offset=${offset.toString()}`;
    const res = await fetch(url, { next: { revalidate: 0 } });
    if (!res.ok) break;

    const page = await res.json() as unknown[];
    if (!Array.isArray(page) || page.length === 0) break;

    let hitOldData = false;
    for (const item of page) {
      const row = item as Record<string, unknown>;
      const ts = Number(row["timestamp"] ?? 0);
      if (ts < cutoff) { hitOldData = true; continue; }
      items.push({
        type: String(row["type"] ?? ""),
        side: String(row["side"] ?? ""),
        usdcSize: Number(row["usdcSize"] ?? 0),
        conditionId: String(row["conditionId"] ?? ""),
        timestamp: ts,
      });
    }

    // If any item on this page was outside the window, the next pages will
    // only be older — stop paginating.
    if (hitOldData || page.length < PAGE_SIZE) break;
    offset += PAGE_SIZE;
  }

  return items;
}

// ─── GET /api/activity-stats ───────────────────────────────────────

export async function GET(): Promise<NextResponse> {
  try {
    const creds = await getPolyCredentials();
    if (!creds) {
      return NextResponse.json({ error: "Bot credentials not found" }, { status: 503 });
    }

    const address = creds.proxyAddress ?? creds.address;
    const items = await fetch24hActivity(address);

    let rewardsUsdc = 0;
    let fillCount = 0;
    const trades: RawTradeActivity[] = [];

    for (const item of items) {
      if (item.type === "REWARD" || item.type === "MAKER_REBATE") {
        rewardsUsdc += item.usdcSize;
      } else if (item.type === "TRADE") {
        trades.push({ side: item.side, usdcSize: item.usdcSize, conditionId: item.conditionId });
        // A fill = one BUY event (bot's resting bid got taken). The N
        // subsequent sells that unwind the position are dumps/exits, not
        // separate fills.
        if (item.side === "BUY") fillCount++;
      }
    }

    const { totalPnl, perMarket } = computeCashflowPnl(trades);

    const body: ActivityStats = {
      h24: {
        rewardsUsdc,
        pnlUsdc: totalPnl,
        pnlByMarket: perMarket,
        fillCount,
      },
    };

    return NextResponse.json(body);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}
