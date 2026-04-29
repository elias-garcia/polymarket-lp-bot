"use client";

import useSWR from "swr";
import { Card } from "@/components/ui/card";
import { cn } from "@/lib/utils";
import { Trophy, TrendingUp, Activity, ExternalLink, RefreshCw, AlertTriangle } from "lucide-react";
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
  accent?: "rewards";
};

function StatBox({ label, value, sub, positive, icon: Icon, accent }: StatBoxProps): React.JSX.Element {
  const isRewards = accent === "rewards";

  const valueColor = isRewards
    ? "text-indigo-950 dark:text-white"
    : positive === true
      ? "text-emerald-600 dark:text-emerald-400"
      : positive === false
        ? "text-rose-500 dark:text-rose-400"
        : "text-foreground";

  return (
    <div className={cn(
      "rounded-xl border px-5 py-4 flex items-start gap-4",
      isRewards
        ? "bg-gradient-to-br from-indigo-50 via-violet-50 to-indigo-50 dark:from-slate-900 dark:via-indigo-950/40 dark:to-slate-900 border-indigo-200 dark:border-indigo-900/40"
        : "bg-card border-border",
    )}>
      <div className={cn(
        "flex h-9 w-9 shrink-0 items-center justify-center rounded-lg",
        isRewards ? "bg-indigo-100 dark:bg-indigo-950/60" : "bg-muted",
      )}>
        <Icon className={cn("h-4 w-4", isRewards ? "text-amber-500 dark:text-amber-400" : "text-muted-foreground")} />
      </div>
      <div>
        <p className={cn("text-sm", isRewards ? "text-indigo-500 dark:text-white/60" : "text-muted-foreground")}>{label}</p>
        <p className={cn("text-2xl font-bold tabular-nums tracking-tight", valueColor)}>{value}</p>
        {sub && <p className={cn("text-xs mt-0.5", isRewards ? "text-indigo-400 dark:text-white/50" : "text-muted-foreground")}>{sub}</p>}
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
    <div className="flex flex-col gap-6">
      {/* Page header */}
      <div>
        <h1 className="text-xl font-semibold">History</h1>
        <p className="text-base text-muted-foreground mt-0.5">All-time performance from the Polymarket activity feed</p>
        {data?.walletAddress && (
          <p className="text-xs text-muted-foreground mt-1 font-mono">
            Wallet:{" "}
            <a
              href={`https://polymarket.com/profile/${data.walletAddress}`}
              target="_blank"
              rel="noopener noreferrer"
              className="hover:text-foreground transition-colors underline-offset-2 hover:underline"
            >
              {data.walletAddress}
            </a>
          </p>
        )}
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
          {/* ── Truncation warning ─────────────────────────────
              Pagination hit the safety cap before reaching the start of
              activity history — the headline P&L below is computed over
              only the most-recent slice that was fetched. Older trades
              still exist on Polymarket; the cap can be raised if this
              persists. */}
          {data.truncated && (
            <div className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-800 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-300 flex items-start gap-2">
              <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
              <div>
                <p className="font-medium">History truncated</p>
                <p className="text-xs mt-0.5 opacity-90">
                  Fetched {data.pagesFetched.toLocaleString()} pages
                  ({(data.pagesFetched * 100).toLocaleString()} rows) —
                  older activity exists beyond what was loaded. P&amp;L is
                  computed over the recent window only.
                </p>
              </div>
            </div>
          )}

          {/* ── Stat boxes ───────────────────────────────────── */}
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <StatBox
              label="Total Rewards"
              value={fmtUsdc(totalRewards)}
              sub={`${fmtUsdc(stats.rewardsUsdc)} LP · ${fmtUsdc(stats.makerRebateUsdc)} rebates`}
              positive={totalRewards > 0 ? true : null}
              icon={Trophy}
              accent="rewards"
            />
            <StatBox
              label="All-time P&L"
              value={fmtUsdc(stats.pnlUsdc, true)}
              sub={data.truncated ? "realized — recent window only" : "realized from trades"}
              positive={stats.pnlUsdc > 0 ? true : stats.pnlUsdc < 0 ? false : null}
              icon={TrendingUp}
            />
            <StatBox
              label="Total Fills"
              value={stats.fillCount.toLocaleString()}
              sub={`${data.rowCounts.trade.buy.toLocaleString()} BUY · ${data.rowCounts.trade.sell.toLocaleString()} SELL trade rows`}
              positive={null}
              icon={Activity}
            />
          </div>

          {/* ── Activity-type diagnostic strip ──────────────────────
              Mostly invisible in the steady state — only renders chips
              for non-trade activity types that actually have rows. Lets
              the operator cross-check the API response against
              Polymarket's portfolio numbers (REDEEMs are folded into
              P&L as synthetic SELLs; SPLIT/CONVERSION/DEPOSIT are
              shown as audit context but never affect P&L). */}
          {(data.rowCounts.redeem > 0 ||
            data.rowCounts.merge > 0 ||
            data.rowCounts.split > 0 ||
            data.rowCounts.conversion > 0 ||
            data.rowCounts.yield > 0 ||
            data.rowCounts.referralReward > 0 ||
            data.rowCounts.deposit > 0 ||
            data.rowCounts.withdrawal > 0 ||
            data.rowCounts.other > 0 ||
            data.rowCounts.trade.other > 0) && (
            <div className="flex flex-wrap gap-2 text-xs text-muted-foreground">
              {data.rowCounts.redeem > 0 && (
                <span className="rounded-md border border-border px-2 py-0.5">
                  {data.rowCounts.redeem} REDEEM (counted as SELL)
                </span>
              )}
              {data.rowCounts.merge > 0 && (
                <span className="rounded-md border border-border px-2 py-0.5">
                  {data.rowCounts.merge} MERGE (counted as SELL)
                </span>
              )}
              {data.rowCounts.split > 0 && (
                <span className="rounded-md border border-border px-2 py-0.5">
                  {data.rowCounts.split} SPLIT (audit only)
                </span>
              )}
              {data.rowCounts.conversion > 0 && (
                <span className="rounded-md border border-border px-2 py-0.5">
                  {data.rowCounts.conversion} CONVERSION (audit only)
                </span>
              )}
              {data.rowCounts.yield > 0 && (
                <span className="rounded-md border border-border px-2 py-0.5">
                  {data.rowCounts.yield} YIELD
                </span>
              )}
              {data.rowCounts.referralReward > 0 && (
                <span className="rounded-md border border-border px-2 py-0.5">
                  {data.rowCounts.referralReward} REFERRAL
                </span>
              )}
              {data.rowCounts.deposit > 0 && (
                <span className="rounded-md border border-border px-2 py-0.5">
                  {data.rowCounts.deposit} DEPOSIT
                </span>
              )}
              {data.rowCounts.withdrawal > 0 && (
                <span className="rounded-md border border-border px-2 py-0.5">
                  {data.rowCounts.withdrawal} WITHDRAWAL
                </span>
              )}
              {data.rowCounts.other > 0 && (
                <span className="rounded-md border border-amber-300 dark:border-amber-700 px-2 py-0.5 text-amber-700 dark:text-amber-300">
                  {data.rowCounts.other} unknown type
                </span>
              )}
              {data.rowCounts.trade.other > 0 && (
                <span className="rounded-md border border-amber-300 dark:border-amber-700 px-2 py-0.5 text-amber-700 dark:text-amber-300">
                  {data.rowCounts.trade.other} TRADE w/ non-BUY/SELL side
                </span>
              )}
            </div>
          )}

          {/* Reward transactions table */}
          <Card className="overflow-hidden">
            <div className="flex items-center justify-between px-4 py-3 border-b border-border">
              <p className="text-sm font-medium text-muted-foreground">
                Reward transactions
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
