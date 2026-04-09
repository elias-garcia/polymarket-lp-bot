"use client";

import useSWR from "swr";
import {
  AreaChart,
  Area,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  ResponsiveContainer,
  Legend,
} from "recharts";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { cn, fmtUsdc, fmtPct } from "@/lib/utils";
import { Zap } from "lucide-react";

type MarketHistory = {
  date: string;
  rewardsUsdc: number;
  efficiency: number;
  ratePerDay: number;
  capitalDeployed: number;
};

type MarketReward = {
  marketId: string;
  title: string;
  status: string;
  ratePerDay: number;
  competitiveness: number;
  rewardScore: number;
  rewardsMaxSpread: number;
  latestEarnings: {
    date: string;
    rewardsUsdc: number;
    efficiency: number;
    ratePerDay: number;
    capitalDeployed: number;
  } | null;
  totalEpochEarnings: number;
  history: MarketHistory[];
};

type RewardsData = {
  markets: MarketReward[];
  summary: {
    totalEpochRewards: number;
    avgEfficiency: number;
    marketCount: number;
  };
};

function fetcher<T>(url: string): Promise<T> {
  return fetch(url).then((r) => r.json() as Promise<T>);
}

const MARKET_COLORS = ["#059669", "#2563eb", "#d97706", "#7c3aed", "#e11d48"];

function EfficiencyGauge({ efficiency }: { efficiency: number }): React.JSX.Element {
  // efficiency is rewardsUsdc / capitalDeployed
  // 0.5%+ = excellent, 0.1-0.5% = good, <0.1% = poor
  const pct = efficiency * 100;
  const color =
    pct >= 0.5 ? "text-emerald-600" : pct >= 0.1 ? "text-amber-600" : "text-rose-600";
  return (
    <span className={cn("font-mono font-semibold", color)}>
      {pct.toFixed(3)}%
    </span>
  );
}

function CompetitivenessBar({ value }: { value: number }): React.JSX.Element {
  // >1.5 = oversupplied (bad), ~1.0 = sweet spot, <0.8 = undersupplied (rare)
  const color =
    value <= 1.1
      ? "bg-emerald-500"
      : value <= 1.5
        ? "bg-amber-500"
        : "bg-rose-500";
  const width = Math.min(value * 50, 100); // 1.0 = 50% bar, 2.0 = 100%
  return (
    <div className="flex items-center gap-2">
      <div className="h-1.5 w-20 rounded-full bg-secondary overflow-hidden">
        <div className={cn("h-full rounded-full", color)} style={{ width: `${width.toString()}%` }} />
      </div>
      <span className="text-xs font-mono text-muted-foreground">{value.toFixed(2)}×</span>
    </div>
  );
}

export function RewardsView(): React.JSX.Element {
  const { data, isLoading } = useSWR<RewardsData>("/api/rewards", fetcher, {
    refreshInterval: 60_000, // rewards update daily; 1-min refresh is fine
  });

  const markets = data?.markets ?? [];
  const summary = data?.summary;

  // Build unified history chart data: one data point per date, value = sum across markets
  const allDates = new Set<string>();
  for (const m of markets) {
    for (const h of m.history) {
      allDates.add(h.date);
    }
  }
  const sortedDates = [...allDates].sort();

  const chartData = sortedDates.map((date) => {
    const point: Record<string, string | number> = { date };
    let total = 0;
    for (const m of markets) {
      const row = m.history.find((h) => h.date === date);
      const val = row?.rewardsUsdc ?? 0;
      point[m.title.slice(0, 20)] = val;
      total += val;
    }
    point["Total"] = total;
    return point;
  });

  return (
    <div className="space-y-6">
      {/* Header */}
      <div>
        <h1 className="text-lg font-semibold">Rewards</h1>
        <p className="text-sm text-muted-foreground">Daily LP reward earnings and efficiency</p>
      </div>

      {/* Summary stats */}
      {summary !== undefined && (
        <div className="grid grid-cols-3 gap-3">
          <Card>
            <CardContent className="pt-5">
              <p className="text-xs text-muted-foreground">Total Epoch Earnings</p>
              <p className="mt-1 text-2xl font-semibold text-emerald-600 tabular-nums">
                {fmtUsdc(summary.totalEpochRewards)}
              </p>
            </CardContent>
          </Card>
          <Card>
            <CardContent className="pt-5">
              <p className="text-xs text-muted-foreground">Avg Efficiency</p>
              <p className="mt-1 text-2xl font-semibold tabular-nums">
                <EfficiencyGauge efficiency={summary.avgEfficiency} />
              </p>
              <p className="mt-0.5 text-xs text-muted-foreground">rewards / capital</p>
            </CardContent>
          </Card>
          <Card>
            <CardContent className="pt-5">
              <p className="text-xs text-muted-foreground">Active Markets</p>
              <p className="mt-1 text-2xl font-semibold tabular-nums">
                {summary.marketCount}
              </p>
            </CardContent>
          </Card>
        </div>
      )}

      {/* Earnings chart */}
      {chartData.length > 0 && (
        <Card>
          <CardHeader>
            <CardTitle className="text-sm">Daily Earnings (USDC)</CardTitle>
          </CardHeader>
          <CardContent>
            <ResponsiveContainer width="100%" height={220}>
              <AreaChart data={chartData} margin={{ top: 4, right: 4, bottom: 0, left: 0 }}>
                <defs>
                  {markets.map((m, i) => (
                    <linearGradient key={m.marketId} id={`grad-${m.marketId}`} x1="0" y1="0" x2="0" y2="1">
                      <stop offset="5%" stopColor={MARKET_COLORS[i % MARKET_COLORS.length]} stopOpacity={0.3} />
                      <stop offset="95%" stopColor={MARKET_COLORS[i % MARKET_COLORS.length]} stopOpacity={0.05} />
                    </linearGradient>
                  ))}
                </defs>
                <CartesianGrid strokeDasharray="3 3" className="stroke-border" />
                <XAxis
                  dataKey="date"
                  tick={{ fontSize: 11 }}
                  tickFormatter={(v: string) => v.slice(5)} // MM-DD
                  className="fill-muted-foreground"
                />
                <YAxis
                  tick={{ fontSize: 11 }}
                  tickFormatter={(v: number) => `$${v.toFixed(2)}`}
                  className="fill-muted-foreground"
                  width={52}
                />
                <Tooltip
                  formatter={(v, name) => [`$${Number(v).toFixed(4)}`, name]}
                  contentStyle={{ fontSize: 12 }}
                />
                <Legend wrapperStyle={{ fontSize: 11 }} />
                {markets.map((m, i) => (
                  <Area
                    key={m.marketId}
                    type="monotone"
                    dataKey={m.title.slice(0, 20)}
                    stroke={MARKET_COLORS[i % MARKET_COLORS.length]}
                    fill={`url(#grad-${m.marketId})`}
                    strokeWidth={2}
                  />
                ))}
              </AreaChart>
            </ResponsiveContainer>
          </CardContent>
        </Card>
      )}

      {/* Per-market detail cards */}
      {isLoading && <p className="text-sm text-muted-foreground">Loading rewards data…</p>}

      <div className="space-y-3">
        {markets.map((m, i) => (
          <Card key={m.marketId}>
            <CardHeader className="pb-2">
              <div className="flex items-start justify-between gap-2">
                <CardTitle className="text-sm leading-tight line-clamp-2">{m.title}</CardTitle>
                <Badge
                  style={{ color: MARKET_COLORS[i % MARKET_COLORS.length] }}
                  variant="secondary"
                >
                  #{(i + 1).toString()}
                </Badge>
              </div>
            </CardHeader>
            <CardContent>
              <div className="grid grid-cols-2 gap-x-6 gap-y-2 text-sm lg:grid-cols-4">
                <div>
                  <p className="text-xs text-muted-foreground">Epoch Earnings</p>
                  <p className="font-semibold text-emerald-600">{fmtUsdc(m.totalEpochEarnings)}</p>
                </div>
                <div>
                  <p className="text-xs text-muted-foreground">Rate / Day</p>
                  <p className="font-semibold">{fmtUsdc(m.ratePerDay)}</p>
                </div>
                <div>
                  <p className="text-xs text-muted-foreground">Competitiveness</p>
                  <CompetitivenessBar value={m.competitiveness} />
                </div>
                <div>
                  <p className="text-xs text-muted-foreground">Reward Score</p>
                  <p className="font-mono font-semibold">{m.rewardScore.toFixed(3)}</p>
                </div>
                {m.latestEarnings !== null && (
                  <>
                    <div>
                      <p className="text-xs text-muted-foreground">Efficiency</p>
                      <EfficiencyGauge efficiency={m.latestEarnings.efficiency} />
                    </div>
                    <div>
                      <p className="text-xs text-muted-foreground">Capital Deployed</p>
                      <p className="font-semibold">{fmtUsdc(m.latestEarnings.capitalDeployed)}</p>
                    </div>
                    <div>
                      <p className="text-xs text-muted-foreground">Max Spread (v)</p>
                      <p className="font-mono">{fmtPct(m.rewardsMaxSpread)}</p>
                    </div>
                    <div>
                      <p className="text-xs text-muted-foreground">Last Updated</p>
                      <p className="text-xs text-muted-foreground">{m.latestEarnings.date}</p>
                    </div>
                  </>
                )}
              </div>
              {m.latestEarnings === null && (
                <div className="flex items-center gap-1 text-xs text-muted-foreground mt-2">
                  <Zap className="h-3 w-3" />
                  No earnings data yet — fetched once daily at 00:30 UTC
                </div>
              )}
            </CardContent>
          </Card>
        ))}
      </div>

      {!isLoading && markets.length === 0 && (
        <Card>
          <CardContent className="pt-5 text-sm text-muted-foreground">
            No reward data available yet.
          </CardContent>
        </Card>
      )}
    </div>
  );
}
