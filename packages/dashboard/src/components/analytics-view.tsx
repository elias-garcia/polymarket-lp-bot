"use client";

import { useState } from "react";
import useSWR from "swr";
import {
  BarChart,
  Bar,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  ResponsiveContainer,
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
import { cn } from "@/lib/utils";

type PerMarketAnalytics = {
  marketId: string;
  title: string;
  ratePerDay: number;
  competitiveness: number;
  ordersPlaced: number;
  fillCount: number;
  fillRatePct: number | null;
  fillsPerHour: number;
  dumpCount: number;
  totalSpreadCost: number;
  avgSpreadRatioSV: number | null;
  spreadEventCount: number;
};

type HistogramBucket = {
  label: string;
  count: number;
};

type VolatilityEntry = {
  marketId: string;
  title: string;
  avgMove: number;
  stdDev: number;
  totalMoves: number;
};

type PhaseEvent = {
  marketId: string;
  title: string;
  oldPhase: string;
  newPhase: string;
  reason: string;
  timestamp: string;
};

type RemovalEvent = {
  marketId: string;
  title: string;
  reason: string;
  timestamp: string;
};

type AnalyticsSummary = {
  totalFills: number;
  totalOrdersPlaced: number;
  fillRatePct: number | null;
  fillRateSizePct: number | null;
  totalDumps: number;
  totalSpreadCost: number;
  fillsPerHour: number;
};

type AnalyticsData = {
  perMarket: PerMarketAnalytics[];
  costHistogram: HistogramBucket[];
  volatilityByMarket: VolatilityEntry[];
  phaseLog: PhaseEvent[];
  removals: RemovalEvent[];
  summary: AnalyticsSummary;
};

type Range = "24h" | "7d" | "all";

function fetcher<T>(url: string): Promise<T> {
  return fetch(url).then((r) => r.json() as Promise<T>);
}

const RANGES: Range[] = ["24h", "7d", "all"];

function phaseColor(phase: string): "success" | "warning" | "danger" | "secondary" | "violet" {
  switch (phase.toLowerCase()) {
    case "active": return "success";
    case "pre_game_exit": return "violet";
    case "live": return "warning";
    case "disabled": return "danger";
    default: return "secondary";
  }
}

export function AnalyticsView(): React.JSX.Element {
  const [range, setRange] = useState<Range>("7d");

  const { data, isLoading } = useSWR<AnalyticsData>(`/api/analytics?range=${range}`, fetcher, {
    refreshInterval: 30_000,
  });

  const perMarket = data?.perMarket ?? [];
  const costHistogram = data?.costHistogram ?? [];
  const volatility = data?.volatilityByMarket ?? [];
  const phaseLog = data?.phaseLog ?? [];
  const removals = data?.removals ?? [];
  const summary = data?.summary;

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-lg font-semibold">Analytics</h1>
          <p className="text-sm text-muted-foreground">Fill rates, adverse selection, and market volatility</p>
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
          {[
            { label: "Fill Rate", value: summary.fillRatePct !== null ? `${summary.fillRatePct.toFixed(1)}%` : "—" },
            { label: "Total Fills", value: `${summary.totalFills} / ${summary.totalOrdersPlaced}` },
            { label: "Fills / Hour", value: summary.fillsPerHour.toFixed(2) },
            { label: "Total Spread Cost", value: `$${summary.totalSpreadCost.toFixed(4)}` },
          ].map((stat) => (
            <Card key={stat.label}>
              <CardContent className="pt-5">
                <p className="text-xs text-muted-foreground">{stat.label}</p>
                <p className="mt-1 text-2xl font-semibold tabular-nums">{stat.value}</p>
              </CardContent>
            </Card>
          ))}
        </div>
      )}

      {/* Spread cost histogram */}
      {costHistogram.some((b) => b.count > 0) && (
        <Card>
          <CardHeader>
            <CardTitle className="text-sm">Dump Spread Cost Distribution</CardTitle>
          </CardHeader>
          <CardContent>
            <ResponsiveContainer width="100%" height={160}>
              <BarChart data={costHistogram} margin={{ top: 4, right: 4, bottom: 0, left: 0 }}>
                <CartesianGrid strokeDasharray="3 3" className="stroke-border" />
                <XAxis dataKey="label" tick={{ fontSize: 10 }} className="fill-muted-foreground" />
                <YAxis tick={{ fontSize: 11 }} width={24} className="fill-muted-foreground" />
                <Tooltip contentStyle={{ fontSize: 12 }} />
                <Bar dataKey="count" fill="#e11d48" radius={[2, 2, 0, 0]} />
              </BarChart>
            </ResponsiveContainer>
            <p className="mt-2 text-xs text-muted-foreground">
              Lower cost = tighter adverse selection. Most dumps should be in the 0–0.5¢ range.
            </p>
          </CardContent>
        </Card>
      )}

      {/* Per-market table */}
      {perMarket.length > 0 && (
        <Card>
          <CardHeader>
            <CardTitle className="text-sm">Per-Market Stats</CardTitle>
          </CardHeader>
          <CardContent>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Market</TableHead>
                  <TableHead className="text-right">Orders</TableHead>
                  <TableHead className="text-right">Fills</TableHead>
                  <TableHead className="text-right">Fill Rate</TableHead>
                  <TableHead className="text-right">Fills/hr</TableHead>
                  <TableHead className="text-right">Dumps</TableHead>
                  <TableHead className="text-right">Spread Cost</TableHead>
                  <TableHead className="text-right">Avg s/v</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {perMarket.map((m) => (
                  <TableRow key={m.marketId}>
                    <TableCell className="text-xs max-w-[160px] truncate" title={m.title}>
                      {m.title.slice(0, 35)}{m.title.length > 35 ? "…" : ""}
                    </TableCell>
                    <TableCell className="text-right tabular-nums text-xs">{m.ordersPlaced.toString()}</TableCell>
                    <TableCell className="text-right tabular-nums text-xs">{m.fillCount.toString()}</TableCell>
                    <TableCell className={cn(
                      "text-right tabular-nums text-xs font-mono",
                      m.fillRatePct !== null && m.fillRatePct > 10
                        ? "text-rose-600"
                        : m.fillRatePct !== null && m.fillRatePct > 2
                          ? "text-amber-600"
                          : "text-emerald-600",
                    )}>
                      {m.fillRatePct !== null ? `${m.fillRatePct.toFixed(1)}%` : "—"}
                    </TableCell>
                    <TableCell className="text-right tabular-nums text-xs">{m.fillsPerHour.toFixed(2)}</TableCell>
                    <TableCell className="text-right tabular-nums text-xs">{m.dumpCount.toString()}</TableCell>
                    <TableCell className="text-right tabular-nums text-xs">
                      ${m.totalSpreadCost.toFixed(4)}
                    </TableCell>
                    <TableCell className="text-right tabular-nums text-xs font-mono">
                      {m.avgSpreadRatioSV !== null ? `${(m.avgSpreadRatioSV * 100).toFixed(1)}%` : "—"}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </CardContent>
        </Card>
      )}

      {/* Midpoint volatility */}
      {volatility.length > 0 && (
        <Card>
          <CardHeader>
            <CardTitle className="text-sm">Midpoint Volatility</CardTitle>
          </CardHeader>
          <CardContent>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Market</TableHead>
                  <TableHead className="text-right">Avg Move</TableHead>
                  <TableHead className="text-right">Std Dev</TableHead>
                  <TableHead className="text-right">Total Ticks</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {volatility.map((v) => (
                  <TableRow key={v.marketId}>
                    <TableCell className="text-xs max-w-[180px] truncate" title={v.title}>
                      {v.title.slice(0, 40)}{v.title.length > 40 ? "…" : ""}
                    </TableCell>
                    <TableCell className={cn(
                      "text-right tabular-nums text-xs font-mono",
                      v.avgMove > 0.05 ? "text-rose-600" : v.avgMove > 0.02 ? "text-amber-600" : "text-emerald-600",
                    )}>
                      {(v.avgMove * 100).toFixed(2)}¢
                    </TableCell>
                    <TableCell className="text-right tabular-nums text-xs font-mono text-muted-foreground">
                      {(v.stdDev * 100).toFixed(2)}¢
                    </TableCell>
                    <TableCell className="text-right tabular-nums text-xs">{v.totalMoves.toString()}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </CardContent>
        </Card>
      )}

      {/* Phase log */}
      {phaseLog.length > 0 && (
        <Card>
          <CardHeader>
            <CardTitle className="text-sm">Phase Transitions</CardTitle>
          </CardHeader>
          <CardContent>
            <div className="space-y-2">
              {phaseLog.map((p, i) => (
                <div key={i} className="flex items-center gap-2 text-xs">
                  <span className="text-muted-foreground shrink-0">
                    {new Date(p.timestamp).toLocaleTimeString()}
                  </span>
                  <span className="font-medium truncate max-w-[120px]">{p.title.slice(0, 20)}</span>
                  <Badge variant={phaseColor(p.oldPhase)} className="text-[10px]">{p.oldPhase}</Badge>
                  <span className="text-muted-foreground">→</span>
                  <Badge variant={phaseColor(p.newPhase)} className="text-[10px]">{p.newPhase}</Badge>
                  <span className="text-muted-foreground truncate">{p.reason}</span>
                </div>
              ))}
            </div>
          </CardContent>
        </Card>
      )}

      {/* Market removals */}
      {removals.length > 0 && (
        <Card>
          <CardHeader>
            <CardTitle className="text-sm">Market Removals</CardTitle>
          </CardHeader>
          <CardContent>
            <div className="space-y-2">
              {removals.map((r, i) => (
                <div key={i} className="flex items-center gap-2 text-xs">
                  <span className="text-muted-foreground shrink-0">
                    {new Date(r.timestamp).toLocaleDateString()}
                  </span>
                  <span className="font-medium truncate max-w-[160px]">{r.title.slice(0, 30)}</span>
                  <Badge variant="danger" className="text-[10px]">{r.reason}</Badge>
                </div>
              ))}
            </div>
          </CardContent>
        </Card>
      )}

      {isLoading && <p className="text-sm text-muted-foreground">Loading analytics…</p>}
    </div>
  );
}
