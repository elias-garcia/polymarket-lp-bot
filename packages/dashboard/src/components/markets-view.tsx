"use client";

import useSWR from "swr";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { cn, fmtRelTime, fmtCountdown } from "@/lib/utils";
import { ScanSearch, RefreshCw } from "lucide-react";

// ─── Types ────────────────────────────────────────────────────────

type Candidate = {
  rank: number;
  marketId: string;
  title: string;
  ratePerDay: number;
  competitiveness: number;
  rewardScore: number;
  rewardsMaxSpread: number;
  outcome: string;
  outcomeDetail: string | null;
  eventStartTime: string | null;
  minOrderSize: number | null;
  volume24h: number;
};

type ScanData = {
  scannedAt: string | null;
  candidates: Candidate[];
};

// ─── Outcome Styling ──────────────────────────────────────────────

type OutcomeStyle = {
  label: string;
  variant: "default" | "secondary" | "destructive" | "outline";
  className: string;
};

const OUTCOME_STYLES: Record<string, OutcomeStyle> = {
  activated:               { label: "Active",        variant: "default",     className: "bg-emerald-600 text-white border-0" },
  already_active:          { label: "Active",        variant: "default",     className: "bg-emerald-600 text-white border-0" },
  active_managed:          { label: "Active",        variant: "default",     className: "bg-emerald-600 text-white border-0" },
  updated:                 { label: "Active",        variant: "default",     className: "bg-emerald-600 text-white border-0" },
  slots_full:              { label: "Slots Full",    variant: "secondary",   className: "bg-amber-100 text-amber-800 border-amber-300 dark:bg-amber-900/30 dark:text-amber-300 dark:border-amber-700" },
  skipped_capital_too_low:         { label: "Capital Low",    variant: "outline",  className: "text-rose-600 border-rose-400" },
  skipped_starts_too_soon:         { label: "Starts Soon",    variant: "outline",  className: "text-orange-600 border-orange-400" },
  skipped_no_event_schedule:       { label: "No Schedule",    variant: "outline",  className: "text-slate-500 border-slate-400" },
  skipped_spread_too_narrow:       { label: "Narrow Spread",  variant: "outline",  className: "text-slate-500 border-slate-400" },
  skipped_sv_too_high:             { label: "S/V Too High",   variant: "outline",  className: "text-slate-500 border-slate-400" },
  skipped_no_depth_room:           { label: "No Depth Room",  variant: "outline",  className: "text-slate-500 border-slate-400" },
  skipped_low_competitiveness:     { label: "Low Comp",       variant: "outline",  className: "text-slate-500 border-slate-400" },
  skipped_clob_failed:             { label: "CLOB Failed",    variant: "outline",  className: "text-rose-600 border-rose-400" },
  skipped_token_ids:               { label: "Token IDs",      variant: "outline",  className: "text-rose-600 border-rose-400" },
};

function getOutcomeStyle(outcome: string): OutcomeStyle {
  return OUTCOME_STYLES[outcome] ?? { label: outcome, variant: "outline", className: "" };
}

// ─── Helpers ──────────────────────────────────────────────────────

function fmtRate(n: number): string {
  return `$${n.toLocaleString("en-US", { maximumFractionDigits: 0 })}`;
}

function fmtCompetitiveness(n: number): string {
  return `${(n * 100).toFixed(0)}%`;
}

function fmtScore(n: number): string {
  return n.toFixed(1);
}

function fmtSpread(n: number): string {
  if (n === 0) return "—";
  return `${(n * 100).toFixed(1)}%`;
}

function fmtVolume(n: number): string {
  if (n === 0) return "—";
  if (n >= 1_000_000) return `$${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `$${(n / 1_000).toFixed(1)}K`;
  return `$${n.toFixed(0)}`;
}

const fetcher = (url: string) => fetch(url).then((r) => r.json()) as Promise<ScanData>;

// ─── Component ────────────────────────────────────────────────────

export function MarketsView() {
  const { data, isLoading, error } = useSWR<ScanData>("/api/markets", fetcher, {
    refreshInterval: 60_000,
    revalidateOnFocus: true,
  });

  if (isLoading) {
    return (
      <div className="flex items-center justify-center py-20 text-muted-foreground text-sm gap-2">
        <RefreshCw className="h-4 w-4 animate-spin" />
        Loading scan data…
      </div>
    );
  }

  if (error || !data) {
    return (
      <div className="flex items-center justify-center py-20 text-destructive text-sm">
        Failed to load scanner data
      </div>
    );
  }

  if (data.scannedAt === null || data.candidates.length === 0) {
    return (
      <div className="flex flex-col items-center justify-center py-20 gap-3 text-muted-foreground">
        <ScanSearch className="h-8 w-8 opacity-40" />
        <p className="text-sm">No scan data yet — waiting for first scanner run.</p>
      </div>
    );
  }

  const { scannedAt, candidates } = data;

  // Summary counts
  const active = candidates.filter((c) => c.outcome === "activated" || c.outcome === "already_active" || c.outcome === "active_managed" || c.outcome === "updated").length;
  const skipped = candidates.filter((c) => c.outcome.startsWith("skipped_")).length;
  const slotsFull = candidates.filter((c) => c.outcome === "slots_full").length;

  return (
    <div className="space-y-4">
      {/* Header bar */}
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-3">
          <ScanSearch className="h-4 w-4 text-muted-foreground" />
          <span className="text-sm font-medium">Last scan</span>
          <span className="text-sm text-muted-foreground">{fmtRelTime(scannedAt)}</span>
        </div>
        <div className="flex items-center gap-3 text-xs text-muted-foreground">
          <span>
            <span className="font-semibold text-foreground">{active}</span> active
          </span>
          {slotsFull > 0 && (
            <span>
              <span className="font-semibold text-amber-600">{slotsFull}</span> queued
            </span>
          )}
          {skipped > 0 && (
            <span>
              <span className="font-semibold">{skipped}</span> skipped
            </span>
          )}
          <span className="text-muted-foreground/60">·</span>
          <span>{candidates.length} total</span>
        </div>
      </div>

      {/* Candidate table */}
      <Card>
        <CardContent className="p-0">
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b bg-muted/30">
                  <th className="px-4 py-3 text-left text-xs font-medium text-muted-foreground w-10">#</th>
                  <th className="px-4 py-3 text-left text-xs font-medium text-muted-foreground">Market</th>
                  <th className="px-4 py-3 text-right text-xs font-medium text-muted-foreground w-24">Rate/Day</th>
                  <th className="px-4 py-3 text-right text-xs font-medium text-muted-foreground w-20">Comp</th>
                  <th className="px-4 py-3 text-right text-xs font-medium text-muted-foreground w-20">Score</th>
                  <th className="px-4 py-3 text-right text-xs font-medium text-muted-foreground w-20">Max Sprd</th>
                  <th className="px-4 py-3 text-right text-xs font-medium text-muted-foreground w-24">Min Size</th>
                  <th className="px-4 py-3 text-right text-xs font-medium text-muted-foreground w-28">Starts In</th>
                  <th className="px-4 py-3 text-right text-xs font-medium text-muted-foreground w-24">Vol 24h</th>
                  <th className="px-4 py-3 text-left text-xs font-medium text-muted-foreground w-36 pl-6">Outcome</th>
                  <th className="px-4 py-3 text-left text-xs font-medium text-muted-foreground">Detail</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border/50">
                {candidates.map((c) => {
                  const style = getOutcomeStyle(c.outcome);
                  const isActive = c.outcome === "activated" || c.outcome === "already_active" || c.outcome === "active_managed" || c.outcome === "updated";
                  const isSkipped = c.outcome.startsWith("skipped_");

                  return (
                    <tr
                      key={c.marketId}
                      className={cn(
                        "transition-colors hover:bg-muted/20",
                        isActive && "bg-emerald-50/30 dark:bg-emerald-950/10",
                        isSkipped && "opacity-60",
                      )}
                    >
                      {/* Rank */}
                      <td className="px-4 py-3 tabular-nums text-muted-foreground text-xs font-mono">
                        {c.rank}
                      </td>

                      {/* Market title */}
                      <td className="px-4 py-3 max-w-xs">
                        <span
                          className={cn(
                            "text-sm leading-tight line-clamp-2",
                            isActive ? "font-medium text-foreground" : "text-muted-foreground",
                          )}
                          title={c.title}
                        >
                          {c.title}
                        </span>
                        <span className="block text-[10px] text-muted-foreground/60 font-mono mt-0.5">
                          {c.marketId.slice(0, 10)}…
                        </span>
                      </td>

                      {/* Rate/day */}
                      <td className="px-4 py-3 text-right tabular-nums font-mono text-xs">
                        {fmtRate(c.ratePerDay)}
                      </td>

                      {/* Competitiveness — LP-centric: green=under-served (you earn more),
                          amber=moderate, red=crowded (over-served, comp > 1.0 means
                          total LP activity exceeds the reward pool benchmark) */}
                      <td className={cn(
                        "px-4 py-3 text-right tabular-nums font-mono text-xs",
                        c.competitiveness > 1.00 ? "text-rose-500" :
                        c.competitiveness > 0.50 ? "text-amber-500" :
                        "text-emerald-600 dark:text-emerald-400",
                      )}>
                        {fmtCompetitiveness(c.competitiveness)}
                      </td>

                      {/* Reward score */}
                      <td className="px-4 py-3 text-right tabular-nums font-mono text-xs font-semibold">
                        {fmtScore(c.rewardScore)}
                      </td>

                      {/* rewardsMaxSpread */}
                      <td className="px-4 py-3 text-right tabular-nums font-mono text-xs text-muted-foreground">
                        {fmtSpread(c.rewardsMaxSpread)}
                      </td>

                      {/* Min order size */}
                      <td className="px-4 py-3 text-right tabular-nums font-mono text-xs text-muted-foreground">
                        {c.minOrderSize !== null ? c.minOrderSize.toLocaleString() : "—"}
                      </td>

                      {/* Event start time */}
                      <td className="px-4 py-3 text-right tabular-nums font-mono text-xs">
                        {c.eventStartTime
                          ? (() => {
                              const started = new Date(c.eventStartTime).getTime() <= Date.now();
                              return (
                                <span className={cn(started ? "text-rose-500" : "text-muted-foreground")}>
                                  {started ? "started" : fmtCountdown(c.eventStartTime)}
                                </span>
                              );
                            })()
                          : <span className="text-muted-foreground/40">—</span>
                        }
                      </td>

                      {/* 24h volume */}
                      <td className={cn(
                        "px-4 py-3 text-right tabular-nums font-mono text-xs",
                        c.volume24h === 0 ? "text-muted-foreground/40" :
                        c.volume24h < 1_000 ? "text-emerald-600 dark:text-emerald-400" :
                        c.volume24h < 10_000 ? "text-muted-foreground" :
                        "text-amber-500",
                      )}>
                        {fmtVolume(c.volume24h)}
                      </td>

                      {/* Outcome badge */}
                      <td className="px-4 py-3 pl-6">
                        <Badge
                          variant={style.variant}
                          className={cn("text-xs whitespace-nowrap", style.className)}
                        >
                          {style.label}
                        </Badge>
                      </td>

                      {/* Detail */}
                      <td className="px-4 py-3 text-xs text-muted-foreground font-mono">
                        {c.outcomeDetail ?? "—"}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
