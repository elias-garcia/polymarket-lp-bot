export const dynamic = "force-dynamic";

import { NextResponse } from "next/server";
import { getPolyCredentials } from "@/lib/env";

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
  pnlUsdc: number;
  /** Number of BUY trades — each BUY = one fill event (subsequent sells are the dump/exit) */
  fillCount: number;
};

export type HistoryResponse = {
  walletAddress: string;
  stats: HistoryStats;
  activities: RewardActivity[];
};

// ─── Fetch all pages from Polymarket data API ──────────────────────

const DATA_API = "https://data-api.polymarket.com";
const PAGE_SIZE = 100;

type RawActivity = {
  type: string;
  side: string;
  usdcSize: number;
  timestamp: number;
  transactionHash: string;
  conditionId: string;
};

async function fetchAllActivity(address: string): Promise<RawActivity[]> {
  const all: RawActivity[] = [];
  let offset = 0;

  while (true) {
    const url = `${DATA_API}/activity?user=${address}&limit=${PAGE_SIZE.toString()}&offset=${offset.toString()}`;
    const res = await fetch(url, { next: { revalidate: 0 } });
    if (!res.ok) throw new Error(`Activity API returned ${res.status.toString()}`);

    const page = await res.json() as unknown[];
    if (!Array.isArray(page) || page.length === 0) break;

    for (const item of page) {
      const row = item as Record<string, unknown>;
      all.push({
        type: String(row["type"] ?? ""),
        side: String(row["side"] ?? ""),
        usdcSize: Number(row["usdcSize"] ?? 0),
        timestamp: Number(row["timestamp"] ?? 0),
        transactionHash: String(row["transactionHash"] ?? ""),
        conditionId: String(row["conditionId"] ?? ""),
      });
    }

    if (page.length < PAGE_SIZE) break;
    offset += PAGE_SIZE;
  }

  return all;
}

// ─── GET /api/history ──────────────────────────────────────────────

export async function GET(): Promise<NextResponse> {
  try {
    const creds = await getPolyCredentials();
    if (!creds) {
      return NextResponse.json({ error: "Bot credentials not found — start the bot first" }, { status: 503 });
    }

    const address = creds.proxyAddress ?? creds.address;
    const all = await fetchAllActivity(address);

    // Separate reward/rebate entries (for the table) from trades (for P&L)
    const activities: RewardActivity[] = [];
    let rewardsUsdc = 0;
    let makerRebateUsdc = 0;
    let sellProceeds = 0;
    let buyCosts = 0;
    // A fill = one BUY event. The N subsequent sells are dumps/exits, not fills.
    let fillCount = 0;

    for (const item of all) {
      if (item.type === "REWARD") {
        rewardsUsdc += item.usdcSize;
        activities.push({ timestamp: item.timestamp, type: "REWARD", usdcSize: item.usdcSize, transactionHash: item.transactionHash, conditionId: item.conditionId });
      } else if (item.type === "MAKER_REBATE") {
        makerRebateUsdc += item.usdcSize;
        activities.push({ timestamp: item.timestamp, type: "MAKER_REBATE", usdcSize: item.usdcSize, transactionHash: item.transactionHash, conditionId: item.conditionId });
      } else if (item.type === "TRADE") {
        if (item.side === "SELL") sellProceeds += item.usdcSize;
        else if (item.side === "BUY") { buyCosts += item.usdcSize; fillCount++; }
      }
    }

    // Sort newest first
    activities.sort((a, b) => b.timestamp - a.timestamp);

    const body: HistoryResponse = {
      walletAddress: address,
      stats: {
        rewardsUsdc,
        makerRebateUsdc,
        pnlUsdc: sellProceeds - buyCosts,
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
