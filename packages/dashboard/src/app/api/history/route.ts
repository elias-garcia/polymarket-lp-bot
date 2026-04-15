export const dynamic = "force-dynamic";

import { NextResponse } from "next/server";
import { getPolyCredentials } from "@/lib/env";
import {
  computeCashflowPnl,
  fetchAllActivity,
  tradesFromActivity,
} from "@/lib/activity-pnl";

// ─── Types ─────────────────────────────────────────────────────────

export type RewardActivity = {
  timestamp: number;
  type: "REWARD" | "MAKER_REBATE";
  usdcSize: number;
  transactionHash: string;
  conditionId: string;
};

export type HistoryStats = {
  rewardsUsdc: number;
  makerRebateUsdc: number;
  /**
   * Cashflow P&L: Σ SELL.usdcSize − Σ BUY.usdcSize across ALL time.
   * Matches the definition used by `/api/activity-stats` and the cockpit
   * per-market cards — there is one source of truth for P&L.
   */
  pnlUsdc: number;
  /** Per-market cashflow P&L keyed by conditionId — for drill-down/audit. */
  pnlByMarket: Record<string, number>;
  /** Number of unique markets filled all-time (conditionIds with at least one BUY trade). */
  fillCount: number;
};

export type HistoryResponse = {
  walletAddress: string;
  stats: HistoryStats;
  activities: RewardActivity[];
};

// ─── GET /api/history ──────────────────────────────────────────────

export async function GET(): Promise<NextResponse> {
  try {
    const creds = await getPolyCredentials();
    if (!creds) {
      return NextResponse.json({ error: "Bot credentials not found — start the bot first" }, { status: 503 });
    }

    const address = creds.proxyAddress ?? creds.address;
    const all = await fetchAllActivity(address);

    // Reward + rebate entries (for the table)
    const activities: RewardActivity[] = [];
    let rewardsUsdc = 0;
    let makerRebateUsdc = 0;
    // Count fills as unique markets (conditionIds) with at least one BUY trade.
    // A single LP order fill can produce multiple BUY activity entries (one
    // per partial match), but they all share the same conditionId — deduplicating
    // by conditionId gives one fill per market fill event.
    const filledMarkets = new Set<string>();

    for (const item of all) {
      if (item.type === "REWARD") {
        rewardsUsdc += item.usdcSize;
        activities.push({ timestamp: item.timestamp, type: "REWARD", usdcSize: item.usdcSize, transactionHash: item.transactionHash, conditionId: item.conditionId });
      } else if (item.type === "MAKER_REBATE") {
        makerRebateUsdc += item.usdcSize;
        activities.push({ timestamp: item.timestamp, type: "MAKER_REBATE", usdcSize: item.usdcSize, transactionHash: item.transactionHash, conditionId: item.conditionId });
      } else if (item.type === "TRADE" && item.side === "BUY") {
        filledMarkets.add(item.conditionId);
      }
    }
    const fillCount = filledMarkets.size;

    const { totalPnl, perMarket } = computeCashflowPnl(tradesFromActivity(all));

    // Sort newest first
    activities.sort((a, b) => b.timestamp - a.timestamp);

    const body: HistoryResponse = {
      walletAddress: address,
      stats: {
        rewardsUsdc,
        makerRebateUsdc,
        pnlUsdc: totalPnl,
        pnlByMarket: perMarket,
        fillCount,
      },
      activities,
    };

    return NextResponse.json(body);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}
