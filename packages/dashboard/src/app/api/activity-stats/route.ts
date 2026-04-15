export const dynamic = "force-dynamic";

import { NextResponse } from "next/server";
import { getPolyCredentials } from "@/lib/env";
import {
  computeCashflowPnl,
  fetchRecentActivity,
  tradesFromActivity,
} from "@/lib/activity-pnl";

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
    /** Number of unique markets filled today (conditionIds with a BUY trade since midnight). */
    fillCount: number;
  };
};

// ─── GET /api/activity-stats ───────────────────────────────────────

export async function GET(): Promise<NextResponse> {
  try {
    const creds = await getPolyCredentials();
    if (!creds) {
      return NextResponse.json({ error: "Bot credentials not found" }, { status: 503 });
    }

    const address = creds.proxyAddress ?? creds.address;
    const items = await fetchRecentActivity(address);

    let rewardsUsdc = 0;
    // Count fills as unique markets (conditionIds) that had at least one BUY
    // trade today. A single LP order fill can produce multiple BUY entries in
    // the activity feed (one per partial match), but they all share the same
    // conditionId — deduplicating by conditionId gives one fill per market.
    const filledMarkets = new Set<string>();

    for (const item of items) {
      if (item.type === "REWARD" || item.type === "MAKER_REBATE") {
        rewardsUsdc += item.usdcSize;
      } else if (item.type === "TRADE" && item.side === "BUY") {
        filledMarkets.add(item.conditionId);
      }
    }
    const fillCount = filledMarkets.size;

    const { totalPnl, perMarket } = computeCashflowPnl(tradesFromActivity(items));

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
