"use client";

import { useState, useCallback } from "react";
import useSWR from "swr";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { cn, fmtRelTime, fmtCountdown } from "@/lib/utils";
import { ScanSearch, RefreshCw, ChevronUp, ChevronDown, ChevronsUpDown } from "lucide-react";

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
  depthBidUsdc: number;
  depthAskUsdc: number;
  fillRisk: number;
  marketShareFactor: number;
  compositeScore: number;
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
  // Active states
  activated:               { label: "Activated",     variant: "default",     className: "bg-emerald-600 text-white border-0" },
  already_active:          { label: "Active",        variant: "default",     className: "bg-emerald-600 text-white border-0" },
  updated:                 { label: "Updated",       variant: "default",     className: "bg-emerald-600 text-white border-0" },
  // Valid but not selected (ranked below the top-N cutoff)
  not_selected:            { label: "Not Selected",  variant: "secondary",   className: "text-muted-foreground" },
  // Currently managed but absent from this scan's API response
  active_absent:           { label: "API Absent",    variant: "outline",     className: "text-amber-600 border-amber-400" },
  // Waiting for a slot
  slots_full:              { label: "Slots Full",    variant: "secondary",   className: "bg-amber-100 text-amber-800 border-amber-300 dark:bg-amber-900/30 dark:text-amber-300 dark:border-amber-700" },
  // Skipped reasons
  skipped_capital_too_low:         { label: "Capital Low",    variant: "outline",  className: "text-rose-600 border-rose-400" },
  skipped_starts_too_soon:         { label: "Starts Soon",    variant: "outline",  className: "text-orange-600 border-orange-400" },
  skipped_no_event_schedule:       { label: "No Schedule",    variant: "outline",  className: "text-slate-500 border-slate-400" },
  skipped_spread_too_narrow:       { label: "Narrow Spread",  variant: "outline",  className: "text-slate-500 border-slate-400" },
  skipped_sv_too_high:             { label: "S/V Too High",   variant: "outline",  className: "text-slate-500 border-slate-400" },
  skipped_no_depth_room:           { label: "No Depth Room",  variant: "outline",  className: "text-slate-500 border-slate-400" },
  skipped_low_competitiveness:     { label: "Low Comp",       variant: "outline",  className: "text-slate-500 border-slate-400" },
  skipped_clob_failed:             { label: "CLOB Error",     variant: "outline",  className: "text-rose-600 border-rose-400" },
  skipped_token_ids:               { label: "Missing Tokens", variant: "outline",  className: "text-rose-600 border-rose-400" },
  skipped_insufficient_bid_depth:  { label: "Low Bid Depth",  variant: "outline",  className: "text-orange-600 border-orange-400" },
  skipped_midpoint_out_of_range:   { label: "Mid Out of Range", variant: "outline", className: "text-slate-500 border-slate-400" },
  skipped_high_maker_fee:          { label: "High Maker Fee",   variant: "outline", className: "text-rose-600 border-rose-400" },
  skipped_thin_dump_book:          { label: "Thin Dump Book",   variant: "outline", className: "text-orange-600 border-orange-400" },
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
  if (n === 0) return "$0";
  if (n >= 1_000_000) return `$${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `$${(n / 1_000).toFixed(1)}K`;
  return `$${n.toFixed(0)}`;
}

function fmtDepth(n: number): string {
  if (n === 0) return "—";
  if (n >= 1_000) return `$${(n / 1_000).toFixed(1)}K`;
  return `$${n.toFixed(0)}`;
}

function fmtFillRisk(n: number): string {
  return n.toFixed(1);
}

function fmtShare(n: number): string {
  if (n === 0) return "—";
  if (n < 0.0001) return "<0.01%";
  if (n >= 0.10) return `${(n * 100).toFixed(1)}%`;
  return `${(n * 100).toFixed(2)}%`;
}

function fmtEstEarnings(ratePerDay: number, marketShareFactor: number): string {
  const daily = ratePerDay * marketShareFactor;
  if (daily === 0) return "—";
  if (daily < 0.01) return "<$0.01";
  return `$${daily.toFixed(2)}`;
}

const fetcher = (url: string) => fetch(url).then((r) => r.json()) as Promise<ScanData>;

// ─── Sorting ──────────────────────────────────────────────────────

type SortKey = "rank" | "ratePerDay" | "competitiveness" | "compositeScore" | "rewardScore" | "rewardsMaxSpread" | "depthBidUsdc" | "fillRisk" | "marketShareFactor" | "minOrderSize" | "volume24h";
type SortDir = "asc" | "desc";

function sortCandidates(candidates: Candidate[], key: SortKey, dir: SortDir): Candidate[] {
  return [...candidates].sort((a, b) => {
    let av: number, bv: number;
    if (key === "minOrderSize") {
      av = a.minOrderSize ?? 0;
      bv = b.minOrderSize ?? 0;
    } else {
      av = a[key] as number;
      bv = b[key] as number;
    }
    return dir === "asc" ? av - bv : bv - av;
  });
}

function SortIcon({ col, sortKey, sortDir }: { col: SortKey; sortKey: SortKey; sortDir: SortDir }) {
  if (col !== sortKey) return <ChevronsUpDown className="h-3 w-3 shrink-0 opacity-30" />;
  return sortDir === "asc"
    ? <ChevronUp className="h-3 w-3 shrink-0" />
    : <ChevronDown className="h-3 w-3 shrink-0" />;
}

function Th({ col, label, align = "right", sortKey, sortDir, onSort }: {
  col: SortKey; label: string; align?: "left" | "right";
  sortKey: SortKey; sortDir: SortDir; onSort: (k: SortKey) => void;
}) {
  const isActive = col === sortKey;
  return (
    <th
      onClick={() => onSort(col)}
      className={cn(
        "px-4 py-3 text-sm font-medium cursor-pointer select-none whitespace-nowrap",
        "text-muted-foreground hover:text-foreground",
        isActive && "text-foreground",
      )}
    >
      <span className={cn("flex items-center gap-1", align === "right" && "justify-end")}>
        {label}
        <SortIcon col={col} sortKey={sortKey} sortDir={sortDir} />
      </span>
    </th>
  );
}

// ─── Detail Tooltip ───────────────────────────────────────────────
//
// Renders a fixed-position tooltip above the trigger element.
// Fixed positioning is required because the outcome badge sits inside an
// overflow:auto table container — an absolutely-positioned tooltip would be
// clipped at the container boundary.

type TooltipPos = { x: number; y: number };

function DetailTooltip({ detail, children }: { detail: string; children: React.ReactNode }) {
  const [pos, setPos] = useState<TooltipPos | null>(null);

  const handleEnter = useCallback((e: React.MouseEvent<HTMLDivElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    setPos({ x: rect.left + rect.width / 2, y: rect.top });
  }, []);

  const handleLeave = useCallback(() => setPos(null), []);

  return (
    <div className="inline-block" onMouseEnter={handleEnter} onMouseLeave={handleLeave}>
      {children}
      {pos !== null && (
        <div
          className="fixed z-[200] pointer-events-none"
          style={{
            left: pos.x,
            top: pos.y,
            transform: "translate(-50%, calc(-100% - 6px))",
          }}
        >
          <div className="bg-card text-card-foreground border border-border rounded-md px-2.5 py-1.5 text-xs font-mono shadow-lg whitespace-nowrap">
            {detail}
          </div>
          <div className="absolute top-full left-1/2 -translate-x-1/2 w-0 h-0 border-x-4 border-x-transparent border-t-4 border-t-border" />
        </div>
      )}
    </div>
  );
}

// ─── Component ────────────────────────────────────────────────────

export function MarketsView() {
  const [sortKey, setSortKey] = useState<SortKey>("rank");
  const [sortDir, setSortDir] = useState<SortDir>("asc");

  function handleSort(key: SortKey) {
    if (key === sortKey) {
      setSortDir((d) => (d === "asc" ? "desc" : "asc"));
    } else {
      setSortKey(key);
      // Numeric cols default desc (highest first), rank defaults asc
      setSortDir(key === "rank" || key === "competitiveness" || key === "fillRisk" ? "asc" : "desc");
    }
  }

  const { data, isLoading, error } = useSWR<ScanData>("/api/markets", fetcher, {
    refreshInterval: 60_000,
    revalidateOnFocus: true,
  });

  if (isLoading) {
    return (
      <div className="flex items-center justify-center py-20 text-muted-foreground text-base gap-2">
        <RefreshCw className="h-4 w-4 animate-spin" />
        Loading scan data…
      </div>
    );
  }

  if (error || !data) {
    return (
      <div className="flex items-center justify-center py-20 text-destructive text-base">
        Failed to load scanner data
      </div>
    );
  }

  if (data.scannedAt === null || data.candidates.length === 0) {
    return (
      <div className="flex flex-col items-center justify-center py-20 gap-3 text-muted-foreground">
        <ScanSearch className="h-8 w-8 opacity-40" />
        <p className="text-base">No scan data yet — waiting for first scanner run.</p>
      </div>
    );
  }

  const { scannedAt, candidates } = data;

  const sorted = sortCandidates(candidates, sortKey, sortDir);

  // Summary counts
  const active = candidates.filter((c) => c.outcome === "activated" || c.outcome === "already_active" || c.outcome === "updated").length;
  const skipped = candidates.filter((c) => c.outcome.startsWith("skipped_")).length;
  const slotsFull = candidates.filter((c) => c.outcome === "slots_full").length;

  return (
    <div className="space-y-4">
      {/* Page title */}
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-xl font-semibold">Markets</h1>
          <p className="text-base text-muted-foreground">Reward scanner candidates</p>
        </div>
      </div>

      {/* Scan info bar */}
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-3">
          <ScanSearch className="h-4 w-4 text-muted-foreground" />
          <span className="text-base font-medium">Last scan</span>
          <span className="text-base text-muted-foreground">{fmtRelTime(scannedAt)}</span>
        </div>
        <div className="flex items-center gap-3 text-sm text-muted-foreground">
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
      <Card className="overflow-hidden">
        <CardContent className="p-0">
          <div className="overflow-auto max-h-[calc(100vh-10rem)]">
            <table className="w-full text-base">
              <thead className="sticky top-0 z-10">
                <tr className="border-b bg-muted/30 backdrop-blur-sm">
                  <Th col="rank"            label="#"        align="left"  sortKey={sortKey} sortDir={sortDir} onSort={handleSort} />
                  <th className="px-4 py-3 text-left text-sm font-medium text-muted-foreground">Market</th>
                  <Th col="ratePerDay"      label="Rate/Day"             sortKey={sortKey} sortDir={sortDir} onSort={handleSort} />
                  <Th col="competitiveness" label="Comp"                 sortKey={sortKey} sortDir={sortDir} onSort={handleSort} />
                  <Th col="compositeScore"  label="C.Score"              sortKey={sortKey} sortDir={sortDir} onSort={handleSort} />
                  <Th col="rewardScore"     label="R.Score"              sortKey={sortKey} sortDir={sortDir} onSort={handleSort} />
                  <Th col="rewardsMaxSpread" label="Max Sprd"            sortKey={sortKey} sortDir={sortDir} onSort={handleSort} />
                  <Th col="depthBidUsdc"      label="Bid Depth"          sortKey={sortKey} sortDir={sortDir} onSort={handleSort} />
                  <Th col="fillRisk"          label="Fill Risk"          sortKey={sortKey} sortDir={sortDir} onSort={handleSort} />
                  <Th col="marketShareFactor" label="My Share"           sortKey={sortKey} sortDir={sortDir} onSort={handleSort} />
                  <th className="px-4 py-3 text-right text-sm font-medium text-muted-foreground">Est. $/day</th>
                  <Th col="minOrderSize"      label="Min Size"           sortKey={sortKey} sortDir={sortDir} onSort={handleSort} />
                  <th className="px-4 py-3 text-right text-sm font-medium text-muted-foreground w-28">Starts In</th>
                  <Th col="volume24h"       label="Vol 24h"              sortKey={sortKey} sortDir={sortDir} onSort={handleSort} />
                  <th className="px-4 py-3 text-left text-sm font-medium text-muted-foreground w-36 pl-6">Outcome</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border/50">
                {sorted.map((c) => {
                  const style = getOutcomeStyle(c.outcome);
                  const isActive = c.outcome === "activated" || c.outcome === "already_active" || c.outcome === "updated";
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
                      <td className="px-4 py-3 tabular-nums text-muted-foreground text-sm font-mono">
                        {c.rank}
                      </td>

                      {/* Market title */}
                      <td className="px-4 py-3 max-w-xs">
                        <span
                          className={cn(
                            "text-base leading-tight line-clamp-2",
                            isActive ? "font-medium text-foreground" : "text-muted-foreground",
                          )}
                          title={c.title}
                        >
                          {c.title}
                        </span>
                        <span className="block text-sm text-muted-foreground/60 font-mono mt-0.5">
                          {c.marketId.slice(0, 10)}…
                        </span>
                      </td>

                      {/* Rate/day */}
                      <td className="px-4 py-3 text-right tabular-nums font-mono text-sm">
                        {fmtRate(c.ratePerDay)}
                      </td>

                      {/* Competitiveness — LP-centric: green=under-served (you earn more),
                          amber=moderate, red=crowded (over-served, comp > 1.0 means
                          total LP activity exceeds the reward pool benchmark) */}
                      <td className={cn(
                        "px-4 py-3 text-right tabular-nums font-mono text-sm",
                        c.competitiveness > 1.00 ? "text-rose-500" :
                        c.competitiveness > 0.50 ? "text-amber-500" :
                        "text-emerald-600 dark:text-emerald-400",
                      )}>
                        {fmtCompetitiveness(c.competitiveness)}
                      </td>

                      {/* Composite score */}
                      <td className="px-4 py-3 text-right tabular-nums font-mono text-sm font-semibold">
                        {fmtScore(c.compositeScore)}
                      </td>

                      {/* Reward score */}
                      <td className="px-4 py-3 text-right tabular-nums font-mono text-sm text-muted-foreground">
                        {fmtScore(c.rewardScore)}
                      </td>

                      {/* rewardsMaxSpread */}
                      <td className="px-4 py-3 text-right tabular-nums font-mono text-sm text-muted-foreground">
                        {fmtSpread(c.rewardsMaxSpread)}
                      </td>

                      {/* Bid Depth (BUY-side only — where we place LP orders) */}
                      <td className={cn(
                        "px-4 py-3 text-right tabular-nums font-mono text-sm",
                        c.depthBidUsdc === 0 ? "text-muted-foreground/40" :
                        c.depthBidUsdc >= 300 ? "text-emerald-600 dark:text-emerald-400" :
                        "text-muted-foreground",
                      )}>
                        {fmtDepth(c.depthBidUsdc)}
                      </td>

                      {/* Fill Risk */}
                      <td className={cn(
                        "px-4 py-3 text-right tabular-nums font-mono text-sm",
                        c.fillRisk === 0 ? "text-emerald-600 dark:text-emerald-400" :
                        c.fillRisk < 10 ? "text-muted-foreground" :
                        c.fillRisk < 50 ? "text-amber-500" :
                        "text-rose-500",
                      )}>
                        {fmtFillRisk(c.fillRisk)}
                      </td>

                      {/* My Share — our estimated fraction of the reward pool.
                          Green = meaningful (>5%), amber = thin (1–5%), red = diluted (<1%). */}
                      <td className={cn(
                        "px-4 py-3 text-right tabular-nums font-mono text-sm",
                        c.marketShareFactor === 0    ? "text-muted-foreground/40" :
                        c.marketShareFactor >= 0.05  ? "text-emerald-600 dark:text-emerald-400" :
                        c.marketShareFactor >= 0.01  ? "text-amber-500" :
                        "text-rose-500",
                      )}>
                        {fmtShare(c.marketShareFactor)}
                      </td>

                      {/* Estimated daily earnings = ratePerDay × marketShareFactor */}
                      <td className={cn(
                        "px-4 py-3 text-right tabular-nums font-mono text-sm",
                        c.marketShareFactor === 0 ? "text-muted-foreground/40" : "text-foreground",
                      )}>
                        {fmtEstEarnings(c.ratePerDay, c.marketShareFactor)}
                      </td>

                      {/* Min order size */}
                      <td className="px-4 py-3 text-right tabular-nums font-mono text-sm text-muted-foreground">
                        {c.minOrderSize !== null ? c.minOrderSize.toLocaleString() : "—"}
                      </td>

                      {/* Event start time */}
                      <td className="px-4 py-3 text-right tabular-nums font-mono text-sm">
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
                        "px-4 py-3 text-right tabular-nums font-mono text-sm",
                        c.volume24h === 0 ? "text-muted-foreground/40" :
                        c.volume24h < 1_000 ? "text-emerald-600 dark:text-emerald-400" :
                        c.volume24h < 10_000 ? "text-muted-foreground" :
                        "text-amber-500",
                      )}>
                        {fmtVolume(c.volume24h)}
                      </td>

                      {/* Outcome badge — hover shows detail as a tooltip when present.
                          For starts_too_soon the detail is computed client-side from
                          eventStartTime so it stays live without a DB round-trip. */}
                      <td className="px-4 py-3 pl-6">
                        {(() => {
                          const tooltipDetail =
                            c.outcomeDetail ??
                            (c.outcome === "skipped_starts_too_soon" && c.eventStartTime
                              ? fmtCountdown(c.eventStartTime)
                              : null);
                          return tooltipDetail !== null ? (
                            <DetailTooltip detail={tooltipDetail}>
                              <Badge
                                variant={style.variant}
                                className={cn("text-sm whitespace-nowrap cursor-default underline decoration-dotted decoration-current underline-offset-2", style.className)}
                              >
                                {style.label}
                              </Badge>
                            </DetailTooltip>
                          ) : (
                            <Badge
                              variant={style.variant}
                              className={cn("text-sm whitespace-nowrap", style.className)}
                            >
                              {style.label}
                            </Badge>
                          );
                        })()}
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
