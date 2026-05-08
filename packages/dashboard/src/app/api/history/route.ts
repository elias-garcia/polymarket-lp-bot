export const dynamic = "force-dynamic";

import { NextResponse } from "next/server";
import { getPolyCredentials } from "@/lib/env";
import { fetchAllActivityWithMeta } from "@/lib/activity-pnl";
import { fetchUserPnl } from "@/lib/user-pnl";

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
   * All-time wallet PnL from Polymarket's user-pnl endpoint
   * (`interval=all&fidelity=1d`). Cumulative figure that includes both
   * realised cashflow on closed positions and mark-to-market on open
   * inventory — the same number Polymarket shows on its own dashboard.
   *
   * Was previously a hand-rolled `computeCashflowPnl` over data-api
   * activity rows; that approach permanently excluded any (conditionId,
   * asset) bucket whose BUY size didn't match SELL size within an
   * epsilon, so structurally-unsellable dust (Khamenei 2026 Iran:
   * residual 0.018719 tokens after the bot drained 1173 across 8 FAK
   * fills, each pre-floored to the 0.001-tick grid) suppressed $762 of
   * realised proceeds forever. Using upstream PnL sidesteps the
   * "is this position closed?" question entirely.
   */
  pnlUsdc: number;
  /** Number of unique markets filled all-time (conditionIds with at least one BUY trade). */
  fillCount: number;
};

export type HistoryResponse = {
  walletAddress: string;
  stats: HistoryStats;
  activities: RewardActivity[];
  /**
   * True when the activity pagination hit the SAFETY_PAGES cap without
   * reaching the start of history. The PnL number itself is unaffected
   * (the upstream user-pnl endpoint computes server-side over the full
   * wallet history) — but `fillCount`, `rewardsUsdc`, `makerRebateUsdc`
   * and the rewards/rebate listing in `activities` are all derived from
   * the paginated activity feed and therefore lower-bound when the cap
   * is hit. UI surfaces this so the operator knows.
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
    // Two parallel fetches — independent endpoints, same wallet.
    const [activityResult, pnlResult] = await Promise.all([
      fetchAllActivityWithMeta(address),
      // `interval=all&fidelity=1d` — daily samples spanning the full
      // wallet history. Last point's `p` is the all-time cumulative PnL
      // we want for the headline tile.
      fetchUserPnl(address, "all", "1d"),
    ]);
    const { rows: all, truncated, pagesFetched } = activityResult;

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

    // Sort newest first
    activities.sort((a, b) => b.timestamp - a.timestamp);

    const body: HistoryResponse = {
      walletAddress: address,
      stats: {
        rewardsUsdc,
        makerRebateUsdc,
        pnlUsdc: pnlResult.pnlUsdc,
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
