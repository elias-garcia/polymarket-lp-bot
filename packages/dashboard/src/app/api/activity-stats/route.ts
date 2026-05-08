export const dynamic = "force-dynamic";

import { NextResponse } from "next/server";
import { getPolyCredentials } from "@/lib/env";
import { fetchRecentActivity } from "@/lib/activity-pnl";
import { fetchUserPnl } from "@/lib/user-pnl";

// ─── Types ─────────────────────────────────────────────────────────

export type ActivityStats = {
  h24: {
    /** REWARD + MAKER_REBATE usdcSize in the last 24h */
    rewardsUsdc: number;
    /**
     * 24-hour wallet PnL from Polymarket's user-pnl endpoint
     * (`interval=1d&fidelity=1h`). Cumulative series; we report
     * `last − first` (delta over the window) so a flat day reads ~$0
     * instead of the wallet's all-time figure.
     *
     * Includes mark-to-market on open positions, so partial-fill
     * residuals (e.g. Khamenei: 0.018719 unsellable tokens) don't
     * suppress the realised proceeds the way the old in-house
     * cashflow ledger did.
     */
    pnlUsdc: number;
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
    // Two parallel fetches: data-api `/activity` for rewards + fillCount,
    // user-pnl-api for the 24h PnL delta.
    const [items, pnlResult] = await Promise.all([
      fetchRecentActivity(address),
      // 1d window, hourly fidelity → 24 cumulative points; the helper
      // returns `last − first` so this is "today's PnL change".
      fetchUserPnl(address, "1d", "1h"),
    ]);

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

    const body: ActivityStats = {
      h24: {
        rewardsUsdc,
        pnlUsdc: pnlResult.pnlUsdc,
        fillCount,
      },
    };

    return NextResponse.json(body);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}
