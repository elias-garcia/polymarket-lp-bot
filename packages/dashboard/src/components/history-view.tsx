"use client";

import useSWR from "swr";
import { Card } from "@/components/ui/card";
import { cn } from "@/lib/utils";
import { Trophy, TrendingUp, Activity, ExternalLink, RefreshCw } from "lucide-react";
import type { HistoryResponse, RewardActivity } from "@/app/api/history/route";

// ─── Helpers ──────────────────────────────────────────────────────

function fetcher<T>(url: string): Promise<T> {
  return fetch(url).then((r) => r.json() as Promise<T>);
}

function fmtUsdc(n: number, signed = false): string {
  const abs = Math.abs(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  if (signed) return `${n >= 0 ? "+" : "−"}$${abs}`;
  return `$${abs}`;
}

function fmtDate(ts: number): string {
  return new Date(ts * 1000).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
}

function fmtTime(ts: number): string {
  return new Date(ts * 1000).toLocaleTimeString("en-US", { hour: "2-digit", minute: "2-digit" });
}

// ─── Stat Box ─────────────────────────────────────────────────────

type StatBoxProps = {
  label: string;
  value: string;
  sub?: string;
  positive?: boolean | null;
  icon: React.ElementType;
};

function StatBox({ label, value, sub, positive, icon: Icon }: StatBoxProps): React.JSX.Element {
  const valueColor =
    positive === true
      ? "text-emerald-600 dark:text-emerald-400"
      : positive === false
        ? "text-rose-500 dark:text-rose-400"
        : "text-foreground";

  return (
    <div className="rounded-xl border border-border bg-card px-5 py-4 flex items-start gap-4">
      <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-muted">
        <Icon className="h-4 w-4 text-muted-foreground" />
      </div>
      <div>
        <p className="text-sm text-muted-foreground">{label}</p>
        <p className={cn("text-2xl font-bold tabular-nums tracking-tight", valueColor)}>{value}</p>
        {sub && <p className="text-xs text-muted-foreground mt-0.5">{sub}</p>}
      </div>
    </div>
  );
}

// ─── Type Badge ───────────────────────────────────────────────────

function TypeBadge({ type }: { type: RewardActivity["type"] }): React.JSX.Element {
  if (type === "REWARD") {
    return (
      <span className="inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium bg-emerald-100 text-emerald-700 dark:bg-emerald-500/20 dark:text-emerald-300">
        Reward
      </span>
    );
  }
  return (
    <span className="inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium bg-blue-100 text-blue-700 dark:bg-blue-500/20 dark:text-blue-300">
      Rebate
    </span>
  );
}

// ─── Table ────────────────────────────────────────────────────────

function ActivityTable({ activities }: { activities: RewardActivity[] }): React.JSX.Element {
  if (activities.length === 0) {
    return (
      <div className="flex flex-col items-center justify-center py-16 text-muted-foreground gap-3">
        <Trophy className="h-10 w-10 opacity-20" />
        <p className="text-sm">No reward transactions found yet.</p>
        <p className="text-xs opacity-70">Rewards are distributed once per day for qualifying markets.</p>
      </div>
    );
  }

  return (
    <div className="overflow-auto">
      <table className="w-full text-sm">
        <thead>
          <tr className="sticky top-0 z-10 bg-muted/30 backdrop-blur-sm border-b border-border text-left text-xs text-muted-foreground">
            <th className="px-4 py-2.5 font-medium">Date</th>
            <th className="px-4 py-2.5 font-medium">Type</th>
            <th className="px-4 py-2.5 font-medium text-right">Amount</th>
            <th className="px-4 py-2.5 font-medium w-8" />
          </tr>
        </thead>
        <tbody className="divide-y divide-border">
          {activities.map((a) => (
            <tr key={a.transactionHash} className="hover:bg-muted/30 transition-colors">
              <td className="px-4 py-2.5 whitespace-nowrap">
                <span className="text-foreground font-medium">{fmtDate(a.timestamp)}</span>
                <span className="ml-2 text-xs text-muted-foreground">{fmtTime(a.timestamp)}</span>
              </td>
              <td className="px-4 py-2.5">
                <TypeBadge type={a.type} />
              </td>
              <td className="px-4 py-2.5 text-right font-mono font-semibold text-emerald-600 dark:text-emerald-400 whitespace-nowrap">
                +{fmtUsdc(a.usdcSize)}
              </td>
              <td className="px-4 py-2.5">
                {a.transactionHash && (
                  <a
                    href={`https://polygonscan.com/tx/${a.transactionHash}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-muted-foreground hover:text-foreground transition-colors"
                    title="View on Polygonscan"
                  >
                    <ExternalLink className="h-3.5 w-3.5" />
                  </a>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// ─── Main View ────────────────────────────────────────────────────

export function HistoryView(): React.JSX.Element {
  const { data, isLoading, error, mutate } = useSWR<HistoryResponse>(
    "/api/history",
    fetcher,
    { revalidateOnFocus: false },
  );

  const stats = data?.stats;
  const totalRewards = stats ? stats.rewardsUsdc + stats.makerRebateUsdc : 0;

  return (
    <div className="flex flex-col gap-6 p-6 pb-20 md:pb-6">
      {/* Page header */}
      <div>
        <h1 className="text-2xl font-bold tracking-tight">History</h1>
        <p className="text-sm text-muted-foreground mt-1">All-time performance sourced from the Polymarket activity feed</p>
      </div>

      {error && (
        <div className="rounded-lg border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-700 dark:border-rose-800 dark:bg-rose-950/40 dark:text-rose-400">
          Failed to load history: {String(error)}
        </div>
      )}

      {isLoading && (
        <div className="space-y-3">
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            {[0, 1, 2].map((i) => <div key={i} className="h-24 animate-pulse rounded-xl bg-muted" />)}
          </div>
          <div className="h-64 animate-pulse rounded-xl bg-muted" />
        </div>
      )}

      {data && stats && (
        <>
          {/* All-time stat boxes */}
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <StatBox
              label="Total Rewards"
              value={fmtUsdc(totalRewards)}
              sub={`${fmtUsdc(stats.rewardsUsdc)} LP · ${fmtUsdc(stats.makerRebateUsdc)} rebates`}
              positive={totalRewards > 0 ? true : null}
              icon={Trophy}
            />
            <StatBox
              label="All-time P&L"
              value={fmtUsdc(stats.pnlUsdc, true)}
              sub="realized from trades"
              positive={stats.pnlUsdc > 0 ? true : stats.pnlUsdc < 0 ? false : null}
              icon={TrendingUp}
            />
            <StatBox
              label="Total Fills"
              value={stats.fillCount.toLocaleString()}
              sub="buy orders filled all time"
              positive={null}
              icon={Activity}
            />
          </div>

          {/* Reward transactions table */}
          <Card className="overflow-hidden">
            <div className="flex items-center justify-between px-4 py-3 border-b border-border">
              <p className="text-sm font-medium text-muted-foreground">
                {data.activities.length.toString()} reward transaction{data.activities.length !== 1 ? "s" : ""}
              </p>
              <button
                onClick={() => void mutate()}
                className={cn(
                  "flex items-center gap-1.5 rounded-md px-2 py-1 text-xs text-muted-foreground",
                  "hover:bg-muted hover:text-foreground transition-colors",
                )}
              >
                <RefreshCw className="h-3 w-3" />
                Refresh
              </button>
            </div>
            <ActivityTable activities={data.activities} />
          </Card>
        </>
      )}
    </div>
  );
}
