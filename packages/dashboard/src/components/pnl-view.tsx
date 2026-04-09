"use client";

import { useState } from "react";
import useSWR from "swr";
import {
  AreaChart,
  Area,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  ResponsiveContainer,
  BarChart,
  Bar,
  ReferenceLine,
} from "recharts";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { cn, fmtUsdc } from "@/lib/utils";

type PnlSummary = {
  totalRealized: number;
  totalUnrealized: number;
  totalPnl: number;
  dailyPnl: number;
  totalFills: number;
  totalDumps: number;
  totalSpreadCost: number;
  spreadCostPct: number;
};

type TimelineBucket = {
  timestamp: string;
  fills: number;
  spreadCost: number;
};

type PerMarket = {
  marketId: string;
  title: string;
  realizedPnl: number;
  unrealizedPnl: number;
  totalPnl: number;
};

type DailyReset = {
  previousDayPnl: number;
  newStartingPnl: number;
  timestamp: string;
};

type RecentDump = {
  marketId: string;
  dumpPrice: number;
  size: number;
  spreadCost: number;
  timestamp: string;
};

type PnlData = {
  summary: PnlSummary;
  timeline: TimelineBucket[];
  perMarket: PerMarket[];
  dailyResets: DailyReset[];
  recentDumps: RecentDump[];
};

type Range = "24h" | "7d" | "all";

function fetcher<T>(url: string): Promise<T> {
  return fetch(url).then((r) => r.json() as Promise<T>);
}

const RANGES: Range[] = ["24h", "7d", "all"];

function StatCard({
  label,
  value,
  sub,
  positive,
}: {
  label: string;
  value: string;
  sub?: string;
  positive?: boolean | null;
}): React.JSX.Element {
  return (
    <Card>
      <CardContent className="pt-5">
        <p className="text-xs font-medium text-muted-foreground">{label}</p>
        <p
          className={cn(
            "mt-1 text-2xl font-semibold tabular-nums",
            positive === true && "text-emerald-600",
            positive === false && "text-rose-600",
          )}
        >
          {value}
        </p>
        {sub !== undefined && <p className="mt-0.5 text-xs text-muted-foreground">{sub}</p>}
      </CardContent>
    </Card>
  );
}

export function PnlView(): React.JSX.Element {
  const [range, setRange] = useState<Range>("7d");

  const { data, isLoading } = useSWR<PnlData>(`/api/pnl?range=${range}`, fetcher, {
    refreshInterval: 15_000,
  });

  const summary = data?.summary;
  const timeline = data?.timeline ?? [];
  const perMarket = data?.perMarket ?? [];
  const dailyResets = data?.dailyResets ?? [];
  const recentDumps = data?.recentDumps?.slice(-20) ?? [];

  // Build cumulative P&L chart from fills over time (proxy via fill counts for now)
  // In a real system we'd track per-fill realized P&L — for now we show spread costs
  const spreadCostCumulative: Array<{ time: string; spreadCost: number; fills: number }> = [];
  let runningCost = 0;
  for (const bucket of timeline) {
    runningCost += bucket.spreadCost;
    spreadCostCumulative.push({
      time: new Date(bucket.timestamp).toLocaleString([], {
        month: "short",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      }),
      spreadCost: runningCost,
      fills: bucket.fills,
    });
  }

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-lg font-semibold">P&L</h1>
          <p className="text-sm text-muted-foreground">Realized and unrealized performance</p>
        </div>
        <div className="flex rounded-md border border-border overflow-hidden">
          {RANGES.map((r) => (
            <button
              key={r}
              onClick={() => setRange(r)}
              className={cn(
                "px-3 py-1 text-xs font-medium transition-colors",
                range === r
                  ? "bg-primary text-primary-foreground"
                  : "text-muted-foreground hover:bg-secondary",
              )}
            >
              {r}
            </button>
          ))}
        </div>
      </div>

      {/* Summary stats */}
      {summary !== undefined && (
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
          <StatCard
            label="Total P&L"
            value={fmtUsdc(summary.totalPnl, true)}
            sub={`${fmtUsdc(summary.totalRealized, true)} realized`}
            positive={summary.totalPnl > 0 ? true : summary.totalPnl < 0 ? false : null}
          />
          <StatCard
            label="Daily P&L"
            value={fmtUsdc(summary.dailyPnl, true)}
            sub="since last reset"
            positive={summary.dailyPnl > 0 ? true : summary.dailyPnl < 0 ? false : null}
          />
          <StatCard
            label="Total Fills"
            value={summary.totalFills.toString()}
            sub={`${summary.totalDumps.toString()} dumps executed`}
          />
          <StatCard
            label="Spread Cost"
            value={fmtUsdc(summary.totalSpreadCost)}
            sub={`${(summary.spreadCostPct * 100).toFixed(1)}% of realized`}
            positive={false}
          />
        </div>
      )}

      {/* Cumulative spread cost chart */}
      {spreadCostCumulative.length > 1 && (
        <Card>
          <CardHeader>
            <CardTitle className="text-sm">Cumulative Adverse Selection Cost (Dump Spread)</CardTitle>
          </CardHeader>
          <CardContent>
            <ResponsiveContainer width="100%" height={200}>
              <AreaChart data={spreadCostCumulative} margin={{ top: 4, right: 4, bottom: 0, left: 0 }}>
                <defs>
                  <linearGradient id="gradCost" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="5%" stopColor="#e11d48" stopOpacity={0.3} />
                    <stop offset="95%" stopColor="#e11d48" stopOpacity={0.05} />
                  </linearGradient>
                </defs>
                <CartesianGrid strokeDasharray="3 3" className="stroke-border" />
                <XAxis dataKey="time" tick={{ fontSize: 10 }} className="fill-muted-foreground" />
                <YAxis
                  tickFormatter={(v: number) => `$${v.toFixed(2)}`}
                  tick={{ fontSize: 11 }}
                  width={52}
                  className="fill-muted-foreground"
                />
                <Tooltip
                  formatter={(v) => [`$${Number(v).toFixed(4)}`, "Cumulative cost"]}
                  contentStyle={{ fontSize: 12 }}
                />
                <Area
                  type="monotone"
                  dataKey="spreadCost"
                  stroke="#e11d48"
                  fill="url(#gradCost)"
                  strokeWidth={2}
                />
              </AreaChart>
            </ResponsiveContainer>
          </CardContent>
        </Card>
      )}

      {/* Fill activity bar chart */}
      {spreadCostCumulative.length > 1 && (
        <Card>
          <CardHeader>
            <CardTitle className="text-sm">Fill Activity (per hour)</CardTitle>
          </CardHeader>
          <CardContent>
            <ResponsiveContainer width="100%" height={120}>
              <BarChart data={spreadCostCumulative} margin={{ top: 4, right: 4, bottom: 0, left: 0 }}>
                <CartesianGrid strokeDasharray="3 3" className="stroke-border" />
                <XAxis dataKey="time" tick={{ fontSize: 10 }} className="fill-muted-foreground" />
                <YAxis tick={{ fontSize: 11 }} width={24} className="fill-muted-foreground" />
                <Tooltip contentStyle={{ fontSize: 12 }} />
                <Bar dataKey="fills" fill="#2563eb" radius={[2, 2, 0, 0]} />
              </BarChart>
            </ResponsiveContainer>
          </CardContent>
        </Card>
      )}

      {/* Per-market breakdown */}
      {perMarket.length > 0 && (
        <Card>
          <CardHeader>
            <CardTitle className="text-sm">Per-Market P&L</CardTitle>
          </CardHeader>
          <CardContent>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Market</TableHead>
                  <TableHead className="text-right">Realized</TableHead>
                  <TableHead className="text-right">Unrealized</TableHead>
                  <TableHead className="text-right">Total</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {perMarket.map((m) => (
                  <TableRow key={m.marketId}>
                    <TableCell
                      className="max-w-[180px] truncate text-sm"
                      title={m.title}
                    >
                      {m.title.slice(0, 40)}{m.title.length > 40 ? "…" : ""}
                    </TableCell>
                    <TableCell
                      className={cn(
                        "text-right tabular-nums text-sm",
                        m.realizedPnl >= 0 ? "text-emerald-600" : "text-rose-600",
                      )}
                    >
                      {fmtUsdc(m.realizedPnl, true)}
                    </TableCell>
                    <TableCell
                      className={cn(
                        "text-right tabular-nums text-sm",
                        m.unrealizedPnl >= 0 ? "text-emerald-600" : "text-rose-600",
                      )}
                    >
                      {fmtUsdc(m.unrealizedPnl, true)}
                    </TableCell>
                    <TableCell
                      className={cn(
                        "text-right tabular-nums font-semibold text-sm",
                        m.totalPnl >= 0 ? "text-emerald-600" : "text-rose-600",
                      )}
                    >
                      {fmtUsdc(m.totalPnl, true)}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </CardContent>
        </Card>
      )}

      {/* Daily resets */}
      {dailyResets.length > 0 && (
        <Card>
          <CardHeader>
            <CardTitle className="text-sm">Daily P&L Resets</CardTitle>
          </CardHeader>
          <CardContent>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Date</TableHead>
                  <TableHead className="text-right">Day P&L</TableHead>
                  <TableHead className="text-right">New Baseline</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {dailyResets.slice().reverse().map((r, i) => (
                  <TableRow key={i}>
                    <TableCell className="text-xs text-muted-foreground">
                      {new Date(r.timestamp).toLocaleDateString()}
                    </TableCell>
                    <TableCell
                      className={cn(
                        "text-right tabular-nums text-sm",
                        r.previousDayPnl >= 0 ? "text-emerald-600" : "text-rose-600",
                      )}
                    >
                      {fmtUsdc(r.previousDayPnl, true)}
                    </TableCell>
                    <TableCell className="text-right tabular-nums text-sm text-muted-foreground">
                      {fmtUsdc(r.newStartingPnl)}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </CardContent>
        </Card>
      )}

      {/* Recent dumps table */}
      {recentDumps.length > 0 && (
        <Card>
          <CardHeader>
            <CardTitle className="text-sm">Recent Inventory Dumps</CardTitle>
          </CardHeader>
          <CardContent>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Time</TableHead>
                  <TableHead>Market</TableHead>
                  <TableHead className="text-right">Size</TableHead>
                  <TableHead className="text-right">Price</TableHead>
                  <TableHead className="text-right">Spread Cost</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {recentDumps.map((d, i) => (
                  <TableRow key={i}>
                    <TableCell className="text-xs text-muted-foreground">
                      {new Date(d.timestamp).toLocaleTimeString()}
                    </TableCell>
                    <TableCell className="text-xs max-w-[120px] truncate" title={d.marketId}>
                      {d.marketId.slice(0, 12)}…
                    </TableCell>
                    <TableCell className="text-right tabular-nums text-xs">
                      {d.size.toFixed(2)}
                    </TableCell>
                    <TableCell className="text-right tabular-nums text-xs font-mono">
                      {(d.dumpPrice * 100).toFixed(1)}¢
                    </TableCell>
                    <TableCell
                      className={cn(
                        "text-right tabular-nums text-xs",
                        d.spreadCost > 0.01 ? "text-rose-600" : "text-muted-foreground",
                      )}
                    >
                      {d.spreadCost > 0 ? fmtUsdc(d.spreadCost) : "—"}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </CardContent>
        </Card>
      )}

      {isLoading && <p className="text-sm text-muted-foreground">Loading P&L data…</p>}
    </div>
  );
}
