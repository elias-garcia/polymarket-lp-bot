export const dynamic = "force-dynamic";

import { NextResponse } from "next/server";
import { getPolyCredentials } from "@/lib/env";
import {
  computeCashflowPnl,
  fetchAllActivityWithMeta,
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
  /**
   * True when the activity pagination hit the SAFETY_PAGES cap without
   * reaching the start of history. Means `pnlUsdc` and `fillCount` are
   * computed over the most-recent window only — older rows exist on
   * Polymarket but weren't fetched. UI surfaces this so the operator
   * knows the headline figures are a lower bound.
   */
  truncated: boolean;
  /** Diagnostic — number of pages we walked through the activity API. */
  pagesFetched: number;
  /**
   * Diagnostic — count of activity rows broken down by `(type, side)`.
   * Helps the operator sanity-check that BUY/SELL volumes look right.
   */
  rowCounts: {
    trade: { buy: number; sell: number; other: number };
    reward: number;
    makerRebate: number;
    other: number;
  };
};

// ─── GET /api/history ──────────────────────────────────────────────

export async function GET(): Promise<NextResponse> {
  try {
    const creds = await getPolyCredentials();
    if (!creds) {
      return NextResponse.json({ error: "Bot credentials not found — start the bot first" }, { status: 503 });
    }

    const address = creds.proxyAddress ?? creds.address;
    const { rows: all, truncated, pagesFetched } = await fetchAllActivityWithMeta(address);

    // Reward + rebate entries (for the table)
    const activities: RewardActivity[] = [];
    let rewardsUsdc = 0;
    let makerRebateUsdc = 0;
    // Count fills as unique markets (conditionIds) with at least one BUY trade.
    // A single LP order fill can produce multiple BUY activity entries (one
    // per partial match), but they all share the same conditionId — deduplicating
    // by conditionId gives one fill per market fill event.
    const filledMarkets = new Set<string>();
    // Diagnostic counters — mirror `rowCounts` in the response so the
    // operator can spot a wedge between expected and actual row volumes.
    let buyTrades = 0;
    let sellTrades = 0;
    let otherSideTrades = 0;
    let otherRows = 0;

    for (const item of all) {
      if (item.type === "REWARD") {
        rewardsUsdc += item.usdcSize;
        activities.push({ timestamp: item.timestamp, type: "REWARD", usdcSize: item.usdcSize, transactionHash: item.transactionHash, conditionId: item.conditionId });
      } else if (item.type === "MAKER_REBATE") {
        makerRebateUsdc += item.usdcSize;
        activities.push({ timestamp: item.timestamp, type: "MAKER_REBATE", usdcSize: item.usdcSize, transactionHash: item.transactionHash, conditionId: item.conditionId });
      } else if (item.type === "TRADE") {
        if (item.side === "BUY") {
          buyTrades++;
          filledMarkets.add(item.conditionId);
        } else if (item.side === "SELL") {
          sellTrades++;
        } else {
          // Defensive — data-api docs only document BUY/SELL but a future
          // schema change could surface a third side (MERGE, SPLIT, etc).
          // Surface the count so we don't silently miscalculate.
          otherSideTrades++;
        }
      } else {
        otherRows++;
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
      truncated,
      pagesFetched,
      rowCounts: {
        trade: { buy: buyTrades, sell: sellTrades, other: otherSideTrades },
        reward: activities.filter((a) => a.type === "REWARD").length,
        makerRebate: activities.filter((a) => a.type === "MAKER_REBATE").length,
        other: otherRows,
      },
    };

    return NextResponse.json(body);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}
