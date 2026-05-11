"use client";

import type * as React from "react";
import { useState } from "react";
import useSWR from "swr";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent } from "@/components/ui/card";
import { DetailTooltip } from "@/components/detail-tooltip";
import { cn, fmtRelTime, fmtCountdown } from "@/lib/utils";
import { ScanSearch, RefreshCw, ChevronUp, ChevronDown, ChevronsUpDown, PauseCircle } from "lucide-react";

// ─── Types ────────────────────────────────────────────────────────

// Trade-derived metrics are nullable: markets skipped before Phase 3 (CLOB
// enrichment + trade history fetch) never computed them, and we preserve that
// "unknown" distinction end-to-end so the UI can render `—` rather than a
// misleading 0. Reward params (ratePerDay, competitiveness, rewardsMaxSpread,
// rewardScore) come from the /rewards snapshot and are always defined.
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
  /** Polymarket event slug — used to build https://polymarket.com/event/{slug}. */
  eventSlug: string | null;
  minOrderSize: number | null;
  volume24h: number;
  bidVol24h: number | null;
  askVol24h: number | null;
  depthBidUsdc: number | null;
  depthAskUsdc: number | null;
  queueAheadUsdc: number | null;
  noQueueAheadUsdc: number | null;
  fillRisk: number | null;
  marketShareFactor: number | null;
  expectedDailyReward: number | null;
  expectedFillsPerDay: number | null;
  dumpCostPerDay: number | null;
  feeCostPerDay: number | null;
  compositeScore: number | null;
  shieldUsdc: number | null;
  shieldUsdcNo: number | null;
  shieldFailedSide: "bid" | "ask" | "both" | null;
  dumpBookFailedSide: "bid" | "ask" | "both" | null;
};

type ScanData = {
  scannedAt: string | null;
  candidates: Candidate[];
  /**
   * Top-level operating mode. "unwind_only" tells the markets page to
   * render an info banner above the table — the scanner isn't running
   * by design, so an empty candidate list should read as expected
   * rather than as a failure. Defaults to "normal" on legacy rows /
   * DB errors (matches the API's fail-soft fallback).
   */
  operatingMode?: "normal" | "unwind_only";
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
  // Was active this scan but outranked and rotated out
  rotated_out:             { label: "Rotated Out",   variant: "outline",     className: "text-amber-600 border-amber-400" },
  // Currently managed but absent from this scan's API response
  active_absent:           { label: "API Absent",    variant: "outline",     className: "text-amber-600 border-amber-400" },
  // Waiting for a slot
  slots_full:              { label: "Slots Full",    variant: "secondary",   className: "bg-amber-100 text-amber-800 border-amber-300 dark:bg-amber-900/30 dark:text-amber-300 dark:border-amber-700" },
  // Skipped reasons
  skipped_capital_too_low:         { label: "Capital Low",    variant: "outline",  className: "text-rose-600 border-rose-400" },
  skipped_starts_too_soon:         { label: "Starts Soon",    variant: "outline",  className: "text-orange-600 border-orange-400" },
  skipped_no_event_schedule:       { label: "No Schedule",    variant: "outline",  className: "text-slate-500 border-slate-400" },
  skipped_clob_failed:             { label: "CLOB Error",     variant: "outline",  className: "text-rose-600 border-rose-400" },
  skipped_token_ids:               { label: "Missing Tokens", variant: "outline",  className: "text-rose-600 border-rose-400" },
  skipped_shield_unsatisfiable:    { label: "Shield Unsatisfiable", variant: "outline",  className: "text-orange-600 border-orange-400" },
  skipped_zone_too_narrow:         { label: "Zone Too Narrow",  variant: "outline",  className: "bg-violet-50 text-violet-700 border-violet-300 dark:bg-violet-950/30 dark:text-violet-300 dark:border-violet-700" },
  // Synthetic outcome rendered client-side when an event has already started.
  event_started:                   { label: "Started",          variant: "outline",  className: "bg-slate-100 text-slate-600 border-slate-300 dark:bg-slate-800/40 dark:text-slate-400 dark:border-slate-600" },
  skipped_midpoint_out_of_range:   { label: "Mid Out of Range", variant: "outline", className: "text-slate-500 border-slate-400" },
  skipped_thin_dump_book:          { label: "Thin Dump Book",   variant: "outline", className: "text-orange-600 border-orange-400" },
  skipped_incomplete_volume_data:  { label: "Vol Data Incomplete", variant: "outline", className: "text-amber-600 border-amber-400" },
  skipped_below_shield_floor:      { label: "Below Shield Floor",  variant: "outline", className: "text-orange-600 border-orange-400" },
  skipped_multi_outcome:           { label: "Multi-outcome", variant: "outline", className: "text-slate-500 border-slate-400" },
  // Distinct from clob_failed (metadata) and shield_unsatisfiable (real
  // depth verdict). Red border to draw the eye — transient HTTP/network
  // issues are actionable, unlike depth-based rejections.
  skipped_book_fetch_failed:       { label: "Book Fetch Failed", variant: "outline", className: "text-rose-600 border-rose-400" },
};

function getOutcomeStyle(outcome: string): OutcomeStyle {
  return OUTCOME_STYLES[outcome] ?? { label: outcome, variant: "outline", className: "" };
}

// ─── Helpers ──────────────────────────────────────────────────────

// Formatters render "—" when the value is null (unknown — the market was
// skipped before Phase 3 so the metric was never measured). A literal 0 is a
// known zero and stays distinct from unknown.
function fmtRate(n: number): string {
  return `$${n.toLocaleString("en-US", { maximumFractionDigits: 0 })}`;
}

function fmtCompetitiveness(n: number): string {
  return `${(n * 100).toFixed(0)}%`;
}

function _fmtSpread(n: number): string {
  if (n === 0) return "—";
  return `${(n * 100).toFixed(1)}%`;
}

function fmtVolume(n: number | null): string {
  if (n === null) return "—";
  if (n === 0) return "$0";
  if (n >= 1_000_000) return `$${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `$${(n / 1_000).toFixed(1)}K`;
  return `$${n.toFixed(0)}`;
}

function fmtDepth(n: number | null): string {
  if (n === null) return "—";
  if (n >= 1_000) return `$${(n / 1_000).toFixed(1)}K`;
  return `$${n.toFixed(0)}`;
}

function fmtShare(n: number | null): string {
  if (n === null) return "—";
  if (n === 0) return "0%";
  if (n < 0.0001) return "<0.01%";
  if (n >= 0.10) return `${(n * 100).toFixed(1)}%`;
  return `${(n * 100).toFixed(2)}%`;
}

function fmtReward(n: number | null): string {
  if (n === null) return "—";
  return `$${n.toFixed(2)}`;
}

function _fmtEstEarnings(ratePerDay: number, marketShareFactor: number): string {
  const daily = ratePerDay * marketShareFactor;
  if (daily === 0) return "—";
  if (daily < 0.01) return "<$0.01";
  return `$${daily.toFixed(2)}`;
}

/**
 * Inline leg tag rendered before each value in a paired cell (Vol 24h,
 * Depth, Queue). Three columns all show "$X / $Y" for two legs of the
 * same market, but the operator's mental model is YES BUY vs NO BUY —
 * not bid vs ask. Prefix the value with a muted "Y" or "N" so the
 * column doesn't require a column-header tooltip to read.
 */
function LegTag({ leg }: { leg: "Y" | "N" }): React.ReactElement {
  return (
    <span className="text-muted-foreground/50 mr-0.5">{leg}</span>
  );
}

const fetcher = (url: string) => fetch(url).then((r) => r.json()) as Promise<ScanData>;

// ─── Sorting ──────────────────────────────────────────────────────

// rewardScore + fillRisk dropped from the table (folded into compositeScore
// via the reward / (1 + fills/day) formula) — sort options removed in
// lockstep so the type matches the visible columns.
type SortKey = "rank" | "ratePerDay" | "competitiveness" | "compositeScore" | "marketShareFactor" | "bidVol24h" | "depthBidUsdc" | "queueAheadUsdc";
type SortDir = "asc" | "desc";

function sortCandidates(candidates: Candidate[], key: SortKey, dir: SortDir): Candidate[] {
  // Nullable fields: rows with `null` values sort to the bottom regardless of
  // direction (unknown shouldn't win any ranking), so the active set — which
  // always has full metrics — stays at the top when sorting by Fill Risk,
  // Composite Score, etc.
  return [...candidates].sort((a, b) => {
    const av = a[key] as number | null;
    const bv = b[key] as number | null;
    if (av === null && bv === null) return 0;
    if (av === null) return 1;
    if (bv === null) return -1;
    return dir === "asc" ? av - bv : bv - av;
  });
}

function SortIcon({ col, sortKey, sortDir }: { col: SortKey; sortKey: SortKey; sortDir: SortDir }) {
  if (col !== sortKey) return <ChevronsUpDown className="h-3 w-3 shrink-0 opacity-30" />;
  return sortDir === "asc"
    ? <ChevronUp className="h-3 w-3 shrink-0" />
    : <ChevronDown className="h-3 w-3 shrink-0" />;
}

function Th({ col, label, align = "right", sortKey, sortDir, onSort, title }: {
  col: SortKey; label: string; align?: "left" | "right";
  sortKey: SortKey; sortDir: SortDir; onSort: (k: SortKey) => void;
  /** Native HTML tooltip surfaced on hover. Used to explain split columns
   *  (e.g. "Vol 24h" shows "bid / ask") without taking up header real estate. */
  title?: string;
}) {
  const isActive = col === sortKey;
  return (
    <th
      onClick={() => onSort(col)}
      title={title}
      className={cn(
        "px-4 py-2 text-sm font-medium cursor-pointer select-none whitespace-nowrap",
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

// ─── Component ────────────────────────────────────────────────────

export function MarketsView() {
  const [sortKey, setSortKey] = useState<SortKey>("compositeScore");
  const [sortDir, setSortDir] = useState<SortDir>("desc");

  function handleSort(key: SortKey) {
    if (key === sortKey) {
      setSortDir((d) => (d === "asc" ? "desc" : "asc"));
    } else {
      setSortKey(key);
      // Numeric cols default desc (highest first), rank defaults asc.
      // competitiveness is "lower is better" too (less LP competition).
      setSortDir(key === "rank" || key === "competitiveness" ? "asc" : "desc");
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
    // In unwind-only mode the scanner is intentionally not running, so
    // the "waiting for first scan" copy is wrong. Surface the actual
    // reason and a pointer to the switch.
    if (data.operatingMode === "unwind_only") {
      return (
        <div className="flex flex-col items-center justify-center py-20 gap-3 text-muted-foreground">
          <PauseCircle className="h-8 w-8 opacity-40" />
          <p className="text-base">Scanner is paused — bot is in unwind-only mode.</p>
          <p className="text-sm">Switch to <strong>Normal</strong> in Settings → Operating mode to resume scanning.</p>
        </div>
      );
    }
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

      {/* Unwind-only mode banner — surfaces above the (now stale) candidate
          list so operators don't mistake old scan rows for fresh ones. */}
      {data.operatingMode === "unwind_only" && (
        <div className="flex items-start gap-2 rounded-md bg-blue-50 dark:bg-blue-950/30 px-3 py-2 text-sm text-blue-700 dark:text-blue-400">
          <PauseCircle className="h-4 w-4 mt-0.5 shrink-0" />
          <span>
            <strong>Unwind-only mode</strong> — scanner is paused. The candidates below are from the last scan before the mode flip and aren't being refreshed. Switch to <strong>Normal</strong> in Settings → Operating mode to resume scanning.
          </span>
        </div>
      )}

      {/* Scan info bar */}
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1.5">
        <div className="flex items-center gap-2">
          <ScanSearch className="h-4 w-4 text-muted-foreground shrink-0" />
          <span className="text-base font-medium">Last scan</span>
          <span className="text-base text-muted-foreground">{fmtRelTime(scannedAt)}</span>
        </div>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-muted-foreground">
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
          <div className="overflow-x-auto md:overflow-auto md:max-h-[calc(100vh-10rem)]">
            {/* `min-w-max` lets the table extend beyond the viewport on
                mobile so the parent's `overflow-x-auto` actually scrolls;
                with the previous `w-full` the table was pinned to viewport
                width and individual cells without `whitespace-nowrap`
                wrapped vertically (active rows ended up much taller than
                skipped rows because they have populated metrics).
                Desktop unaffected — `min-w-max` only kicks in when the
                content is wider than the parent, which never happens at
                desktop breakpoints. */}
            <table className="min-w-max text-base">
              <thead className="sticky top-0 z-10">
                <tr className="border-b bg-muted/30 backdrop-blur-sm">
                  <Th col="rank"            label="#"        align="left"  sortKey={sortKey} sortDir={sortDir} onSort={handleSort} />
                  <th className="px-4 py-2 text-left text-sm font-medium text-muted-foreground">Market</th>
                  <Th col="ratePerDay"       label="Rate/Day"    sortKey={sortKey} sortDir={sortDir} onSort={handleSort} />
                  <Th col="competitiveness"  label="Poly Comp"   sortKey={sortKey} sortDir={sortDir} onSort={handleSort} />
                  <Th col="compositeScore"   label="Score $/d"   sortKey={sortKey} sortDir={sortDir} onSort={handleSort}
                      title="Final ranking score in $/day. Computed as expectedDailyReward / (1 + expectedFillsPerDay) — combines gross reward with fill-risk discount in a single actionable number." />
                  <Th col="marketShareFactor" label="Share · Reward $/d" sortKey={sortKey} sortDir={sortDir} onSort={handleSort} />
                  <Th col="bidVol24h"        label="Vol 24h"     sortKey={sortKey} sortDir={sortDir} onSort={handleSort}
                      title="24h consuming notional per leg, YES · NO. YES = threats to our BUY YES (YES SELL + NO BUY); NO = threats to our BUY NO (NO SELL + YES BUY). Sorts by YES." />
                  <Th col="depthBidUsdc"     label="Depth"       sortKey={sortKey} sortDir={sortDir} onSort={handleSort}
                      title="In-zone depth per leg, YES · NO. Each leg measured in its own USDC space (YES bids in YES USDC, NO bids in NO USDC). Sorts by YES." />
                  <Th col="queueAheadUsdc"   label="Queue"       sortKey={sortKey} sortDir={sortDir} onSort={handleSort}
                      title="USDC queued ahead of our BUY at the shielded placement tick, YES · NO. The FIFO protection on each leg. Sorts by YES." />
                  <th className="px-4 py-2 text-right text-sm font-medium text-muted-foreground w-28 whitespace-nowrap">Starts In</th>
                  <th className="px-4 py-2 text-left text-sm font-medium text-muted-foreground w-36 pl-6">Outcome</th>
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
                      <td className="px-4 py-2 tabular-nums text-muted-foreground text-sm font-mono">
                        {c.rank}
                      </td>

                      {/* Market title — clickable link to the Polymarket
                          event page when we have the slug. Falls back to
                          plain text for stale rows that predate the
                          event_slug column. */}
                      {/* max-w-md (28rem) — was max-w-xs (20rem). Wider lets
                          longer market names show on a single line; the
                          line-clamp-2 below still caps total height for
                          tournament-titles that overflow.
                          DetailTooltip surfaces the full title on hover
                          (desktop). The native `title` attribute on the
                          inner element handles long-press on touch devices. */}
                      <td className="px-4 py-2 max-w-md">
                        <DetailTooltip detail={c.title}>
                          {c.eventSlug !== null && c.eventSlug !== "" ? (
                            <a
                              href={`https://polymarket.com/event/${c.eventSlug}`}
                              target="_blank"
                              rel="noopener noreferrer"
                              className={cn(
                                "text-sm leading-tight line-clamp-2 hover:underline decoration-dotted underline-offset-2",
                                isActive ? "font-medium text-foreground" : "text-muted-foreground",
                              )}
                              title={`${c.title} — open on Polymarket`}
                            >
                              {c.title}
                            </a>
                          ) : (
                            <span
                              className={cn(
                                "text-sm leading-tight line-clamp-2",
                                isActive ? "font-medium text-foreground" : "text-muted-foreground",
                              )}
                              title={c.title}
                            >
                              {c.title}
                            </span>
                          )}
                        </DetailTooltip>
                      </td>

                      {/* Rate/day */}
                      <td className="px-4 py-2 text-right tabular-nums font-mono text-sm">
                        {fmtRate(c.ratePerDay)}
                      </td>

                      {/* Poly Comp — Polymarket's raw market_competitiveness value.
                          This is how crowded the LP pool is overall (total LP activity
                          vs the reward benchmark), NOT the bot's individual pool share.
                          LP-centric: green=under-served, amber=moderate, red=crowded.
                          comp > 1.0 means total LP activity exceeds the benchmark.
                          Example: 2240% means 22.4× the benchmark — the market is very
                          competitive but the bot's actual pool share is still whatever
                          fraction of that total the bot's orders represent (shown in
                          "Share · Reward $/d"). */}
                      <td
                        className={cn(
                          "px-4 py-2 text-right tabular-nums font-mono text-sm",
                          c.competitiveness > 1.00 ? "text-rose-500" :
                          c.competitiveness > 0.50 ? "text-amber-500" :
                          "text-emerald-600 dark:text-emerald-400",
                        )}
                        title={`Polymarket's market_competitiveness: total LP activity vs reward benchmark (NOT the bot's pool share — see Share column)`}
                      >
                        {fmtCompetitiveness(c.competitiveness)}
                      </td>

                      {/* Score $/d — final actionable ranking number.
                          Combines gross reward with fill-risk discount via
                          reward / (1 + fillsPerDay). The previous separate
                          R.Score and Fill Risk columns were redundant once
                          this formula folded both inputs into a single
                          number; dropped those for table clarity. */}
                      <td className={cn(
                        "px-4 py-2 text-right tabular-nums font-mono text-sm font-semibold",
                        c.compositeScore === null && "text-muted-foreground/40",
                      )}>
                        {fmtReward(c.compositeScore)}
                      </td>

                      {/* My Share · Reward $/day — combined cell.
                          Share = our estimated fraction of the reward pool.
                          Reward $/d = scanner-computed expected daily USDC earnings. */}
                      <td className="px-4 py-2 text-right tabular-nums font-mono text-sm whitespace-nowrap">
                        <span className={cn(
                          c.marketShareFactor === null ? "text-muted-foreground/40" :
                          c.marketShareFactor === 0    ? "text-muted-foreground/40" :
                          c.marketShareFactor >= 0.05  ? "text-emerald-600 dark:text-emerald-400" :
                          c.marketShareFactor >= 0.01  ? "text-amber-500" :
                          "text-rose-500",
                        )}>
                          {fmtShare(c.marketShareFactor)}
                        </span>
                        <span className="text-muted-foreground/60 mx-1">·</span>
                        <span className={cn(
                          c.expectedDailyReward === null || c.expectedDailyReward === 0
                            ? "text-muted-foreground/40"
                            : "text-foreground",
                        )}>
                          {fmtReward(c.expectedDailyReward)}
                        </span>
                      </td>

                      {/* 24h consuming notional, split YES (BUY YES threat) ·
                          NO (BUY NO threat). Each leg sizes its own shield;
                          we display them side-by-side so operators can spot
                          asymmetric markets at a glance.
                          whitespace-nowrap: on mobile the table's `w-full`
                          squeezes cells into the viewport, and without this
                          guard "Y $1.2k · N $5.3k" wraps onto 2-3 lines for
                          active markets (skipped rows show dashes and stay
                          compact, leaving active rows visually taller). */}
                      <td className="px-4 py-2 text-right tabular-nums font-mono text-sm whitespace-nowrap">
                        <LegTag leg="Y" />
                        <span className={cn(
                          c.bidVol24h === null ? "text-muted-foreground/40" :
                          c.bidVol24h === 0 ? "text-muted-foreground/40" :
                          c.bidVol24h < 500 ? "text-emerald-600 dark:text-emerald-400" :
                          c.bidVol24h < 5_000 ? "text-muted-foreground" :
                          "text-amber-500",
                        )}>
                          {fmtVolume(c.bidVol24h)}
                        </span>
                        <span className="text-muted-foreground/40 mx-1.5">·</span>
                        <LegTag leg="N" />
                        <span className={cn(
                          c.askVol24h === null ? "text-muted-foreground/40" :
                          c.askVol24h === 0 ? "text-muted-foreground/40" :
                          c.askVol24h < 500 ? "text-emerald-600 dark:text-emerald-400" :
                          c.askVol24h < 5_000 ? "text-muted-foreground" :
                          "text-amber-500",
                        )}>
                          {fmtVolume(c.askVol24h)}
                        </span>
                      </td>

                      {/* In-zone depth, split YES (USDC ahead of YES BUY) ·
                          NO (USDC ahead of NO BUY). Shows whether either
                          leg has thin protection. */}
                      <td className="px-4 py-2 text-right tabular-nums font-mono text-sm whitespace-nowrap">
                        <LegTag leg="Y" />
                        <span className={cn(
                          c.depthBidUsdc === null ? "text-muted-foreground/40" :
                          c.depthBidUsdc === 0 ? "text-muted-foreground" :
                          c.depthBidUsdc >= 300 ? "text-emerald-600 dark:text-emerald-400" :
                          "text-muted-foreground",
                        )}>
                          {fmtDepth(c.depthBidUsdc)}
                        </span>
                        <span className="text-muted-foreground/40 mx-1.5">·</span>
                        <LegTag leg="N" />
                        <span className={cn(
                          c.depthAskUsdc === null ? "text-muted-foreground/40" :
                          c.depthAskUsdc === 0 ? "text-muted-foreground" :
                          c.depthAskUsdc >= 300 ? "text-emerald-600 dark:text-emerald-400" :
                          "text-muted-foreground",
                        )}>
                          {fmtDepth(c.depthAskUsdc)}
                        </span>
                      </td>

                      {/* Queue ahead, split YES (USDC ahead of YES BUY) ·
                          NO (USDC ahead of NO BUY). The FIFO protection
                          on each leg and the denominator of each leg's
                          fill-risk component. */}
                      <td className="px-4 py-2 text-right tabular-nums font-mono text-sm whitespace-nowrap">
                        <LegTag leg="Y" />
                        <span className={cn(
                          c.queueAheadUsdc === null ? "text-muted-foreground/40" :
                          c.queueAheadUsdc === 0 ? "text-muted-foreground" :
                          c.queueAheadUsdc >= 300 ? "text-emerald-600 dark:text-emerald-400" :
                          "text-muted-foreground",
                        )}>
                          {fmtDepth(c.queueAheadUsdc)}
                        </span>
                        <span className="text-muted-foreground/40 mx-1.5">·</span>
                        <LegTag leg="N" />
                        <span className={cn(
                          c.noQueueAheadUsdc === null ? "text-muted-foreground/40" :
                          c.noQueueAheadUsdc === 0 ? "text-muted-foreground" :
                          c.noQueueAheadUsdc >= 300 ? "text-emerald-600 dark:text-emerald-400" :
                          "text-muted-foreground",
                        )}>
                          {fmtDepth(c.noQueueAheadUsdc)}
                        </span>
                      </td>

                      {/* Event start time — "—" once the event has already started
                          (we surface that state as a "Started" badge in the Outcome cell
                          instead, which reads more naturally).
                          whitespace-nowrap keeps "4d 2h" / "12h 6m" on one line; the
                          column header (line 343) uses w-28 (7rem) which is enough to
                          fit the longest countdown the formatter produces without wrap. */}
                      <td className="px-4 py-2 text-right tabular-nums font-mono text-sm whitespace-nowrap">
                        {c.eventStartTime
                          ? (() => {
                              const started = new Date(c.eventStartTime).getTime() <= Date.now();
                              return started
                                ? <span className="text-muted-foreground/40">—</span>
                                : <span className="text-muted-foreground">{fmtCountdown(c.eventStartTime)}</span>;
                            })()
                          : <span className="text-muted-foreground/40">—</span>
                        }
                      </td>

                      {/* Outcome badge — hover shows detail as a tooltip when present.
                          If the event has already started we swap in a dedicated
                          "Started" badge so the row reads naturally (the actual scanner
                          outcome is no longer meaningful once entry has closed). */}
                      <td className="px-4 py-2 pl-6">
                        {(() => {
                          const started = c.eventStartTime !== null && new Date(c.eventStartTime).getTime() <= Date.now();
                          if (started) {
                            const startedStyle = getOutcomeStyle("event_started");
                            return (
                              <Badge
                                variant={startedStyle.variant}
                                className={cn("text-sm whitespace-nowrap", startedStyle.className)}
                              >
                                {startedStyle.label}
                              </Badge>
                            );
                          }
                          const tooltipDetail =
                            c.outcomeDetail ??
                            (c.outcome === "skipped_starts_too_soon" && c.eventStartTime
                              ? fmtCountdown(c.eventStartTime)
                              : null);
                          // Refine per-leg-failure badge labels so the failing
                          // leg is visible at a glance — the tooltip still
                          // carries the full message. The DB stores the leg
                          // as "bid" / "ask" / "both" (orderbook-side
                          // terminology), but we render it as YES / NO /
                          // both because that matches the operator's mental
                          // model: the bot places BUY YES (bid leg) and
                          // BUY NO (ask leg via complement).
                          const legLabel = (s: "bid" | "ask" | "both"): string =>
                            s === "bid" ? "yes" : s === "ask" ? "no" : "both";
                          let badgeLabel = style.label;
                          if (c.outcome === "skipped_shield_unsatisfiable" && c.shieldFailedSide) {
                            badgeLabel = `Shield (${legLabel(c.shieldFailedSide)})`;
                          } else if (c.outcome === "skipped_thin_dump_book" && c.dumpBookFailedSide) {
                            badgeLabel = `Thin Dump (${legLabel(c.dumpBookFailedSide)})`;
                          }
                          return tooltipDetail !== null ? (
                            <DetailTooltip detail={tooltipDetail}>
                              <Badge
                                variant={style.variant}
                                className={cn("text-sm whitespace-nowrap cursor-default underline decoration-dotted decoration-current underline-offset-2", style.className)}
                              >
                                {badgeLabel}
                              </Badge>
                            </DetailTooltip>
                          ) : (
                            <Badge
                              variant={style.variant}
                              className={cn("text-sm whitespace-nowrap", style.className)}
                            >
                              {badgeLabel}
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
