"use client";

import useSWR from "swr";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  Clock,
  TrendingUp,
  Zap,
  Activity,
  Wifi,
  WifiOff,
} from "lucide-react";
import { cn, fmtUsdc, fmtPct, fmtCents, fmtRelTime, fmtCountdown } from "@/lib/utils";

// ─── Types ────────────────────────────────────────────────────────

type SpreadEvent = {
  time: string;
  spreadRatio: number;
  bidPrice: number;
  askPrice: number;
};

type BookLevel = { price: number; size: number };
type LiveBook = { bids: BookLevel[]; asks: BookLevel[] } | null;

type OpenOrder = {
  id: string;
  tokenId: string;
  side: "BUY" | "SELL";
  price: number;
  sizeRemaining: number;
};

type MarketConfig = {
  marketId: string;
  title: string;
  status: string;
  ratePerDay: number;
  competitiveness: number;
  rewardScore: number;
  maxPosition: number;
  rewardsMaxSpread: number;
  eventStartTime: string | null;
  negRisk: boolean;
  minOrderSize: number;
  yesTokenId: string;
  noTokenId: string;
  volume24h: number;
  /**
   * Reward pool share (0–1). Preferred source: real-time computation from
   * actual open orders + live book (both YES bids and NO bids).
   * Falls back to the scanner's stale estimate when no orders are placed.
   */
  marketShareFactor: number;
  /** Scanner estimate (stale, bid-side only). 0 when no scan data. */
  scannerShareFactor: number;
};

type MarketState = {
  midpoint: number;
  yesBalance: number;
  noBalance: number;
  netExposure: number;
  positionUtilPct: number;
  realizedPnl: number;
  unrealizedPnl: number;
  tripped: boolean;
  hardTripped: boolean;
  reason: string | null;
  updatedAt: string;
} | null;

type MarketEarnings = {
  rewardsUsdc: string;
  ratePerDay: string;
  earningPercentage: string;
} | null;

type MarketTrade = {
  id: string;
  side: "BUY" | "SELL";
  price: number;
  size: number;
  timestamp: string;
};

type MarketRow = {
  config: MarketConfig;
  state: MarketState;
  earnings: MarketEarnings;
  spread: {
    bidPrice: number;
    askPrice: number;
    totalSpread: number;
    spreadRatio: number;
    trigger: string;
    timestamp: string;
  } | null;
  svRatio: number | null;
  spreadHistory: SpreadEvent[];
  liveBook: LiveBook;
  openOrders: OpenOrder[];
  book: { bestBid: number; bestAsk: number } | null;
  fillCount: number;
  dumpCount: number;
  totalDumpCost: number;
  recentTrades: MarketTrade[];
  shieldUsdc: number;
  fillRisk: number;
  recentFillRisk: number;
};

type CircuitTrip = {
  marketId: string;
  reason: string;
  details: string;
  timestamp: string;
};

type Totals = {
  totalRealized: number;
  totalUnrealized: number;
  totalPnl: number;
  dailyPnl: number;
  totalEpochRewards: number;
  totalFills: number;
  totalSpreadCost: number;
  activeMarkets: number;
};

type FillTrip = {
  marketId: string;
  title: string;
  trippedAt: string;
};

type CockpitData = {
  tradingMode: "paper" | "live";
  hasLiveData: boolean;
  liveApiErrors: string[];
  markets: MarketRow[];
  totals: Totals;
  circuitTrips: CircuitTrip[];
  recentFillTrips: FillTrip[];
};

// ─── Helpers ─────────────────────────────────────────────────────

function fetcher<T>(url: string): Promise<T> {
  return fetch(url).then((r) => r.json() as Promise<T>);
}

// ─── Stat Card ────────────────────────────────────────────────────

function StatCard({
  label,
  value,
  sub,
  positive,
  icon: Icon,
  accent,
}: {
  label: string;
  value: string;
  sub?: string;
  positive?: boolean | null;
  icon?: React.ComponentType<{ className?: string }>;
  /** "blue" renders the value in blue regardless of positive/negative. */
  accent?: "blue";
}): React.JSX.Element {
  return (
    <Card>
      <CardContent className="pt-5">
        <div className="flex items-start justify-between">
          <p className="text-sm font-medium text-muted-foreground">{label}</p>
          {Icon && <Icon className="h-4 w-4 text-muted-foreground" />}
        </div>
        <p
          className={cn(
            "mt-1 text-[26px] font-semibold tabular-nums",
            accent === "blue"   && "text-blue-600 dark:text-blue-400",
            accent === undefined && positive === true  && "text-emerald-600",
            accent === undefined && positive === false && "text-rose-600",
            accent === undefined && positive === null  && "text-foreground",
          )}
        >
          {value}
        </p>
        {sub !== undefined && (
          <p className="mt-0.5 text-sm text-muted-foreground">{sub}</p>
        )}
      </CardContent>
    </Card>
  );
}

// ─── Status Badge ─────────────────────────────────────────────────

function MarketStatusBadge({
  config,
  state,
}: {
  config: MarketConfig;
  state: MarketState;
}): React.JSX.Element {
  if (state?.hardTripped) return <Badge variant="danger">Hard Tripped</Badge>;
  if (state?.tripped) return <Badge variant="warning">Tripped</Badge>;
  if (config.status === "ACTIVE") return <Badge variant="success">Active</Badge>;
  if (config.status === "DISABLED") return <Badge variant="danger">Disabled</Badge>;
  if (config.status === "ELIGIBLE") return <Badge variant="secondary">Eligible</Badge>;
  return <Badge variant="secondary">{config.status}</Badge>;
}

// ─── Live Depth Ladder ────────────────────────────────────────────
//
// Polymarket-style cumulative depth book.
//
// Layout: asks above mid (reversed so best ask is closest), bids below.
// Bars represent CUMULATIVE liquidity — each step aggregates all levels
// between it and the mid. This gives the characteristic depth-chart
// staircase: bars grow as you move away from the mid price.
//
// Our orders are ALWAYS shown (injected if outside top-N) and get:
//   • A solid 3px left-border accent in emerald (bid) or rose (ask)
//   • A ◆ marker that sits above the depth bar via z-index
//   • An "ours X" badge showing our size at that level
//
// Bid bars: grow from left edge.   Ask bars: grow from right edge.

const MAX_LEVELS = 7; // book levels shown per side (our orders always added)

type LevelWithCum = BookLevel & { cumulative: number; cumulativeUsdc: number };

function DepthLadder({
  liveBook,
  openOrders,
  yesTokenId,
  noTokenId,
  midpoint,
  rewardsMaxSpread,
}: {
  liveBook: LiveBook;
  openOrders: OpenOrder[];
  yesTokenId: string;
  noTokenId: string;
  midpoint: number | null;
  rewardsMaxSpread: number;
}): React.JSX.Element {
  if (!liveBook) {
    return (
      <div className="flex items-center justify-center h-32 rounded-md bg-secondary/50 text-sm text-muted-foreground">
        Fetching live book…
      </div>
    );
  }

  // ── Index our orders by YES-equivalent price ───────────────────
  // YES BUY  → bid side at order.price
  // YES SELL → ask side at order.price
  // NO  BUY  → ask side at (1 − order.price)   [NO bid = YES ask equiv]
  // NO  SELL → bid side at (1 − order.price)   [NO ask = YES bid equiv]
  const ourBids = new Map<number, number>(); // YES-equiv price → our size
  const ourAsks = new Map<number, number>();
  for (const o of openOrders) {
    if (o.tokenId === yesTokenId) {
      if (o.side === "BUY") ourBids.set(o.price, (ourBids.get(o.price) ?? 0) + o.sizeRemaining);
      else                  ourAsks.set(o.price, (ourAsks.get(o.price) ?? 0) + o.sizeRemaining);
    } else if (o.tokenId === noTokenId) {
      const flipped = Math.round((1 - o.price) * 100) / 100;
      if (o.side === "BUY") ourAsks.set(flipped, (ourAsks.get(flipped) ?? 0) + o.sizeRemaining);
      else                  ourBids.set(flipped, (ourBids.get(flipped) ?? 0) + o.sizeRemaining);
    }
  }

  // ── Build display level sets ───────────────────────────────────
  // Start with the top-N book levels, then inject any of our order
  // prices not already in that slice. Guarantees our orders always show.
  function buildDisplayLevels(
    bookLevels: BookLevel[],
    ourPrices: Map<number, number>,
    sortDesc: boolean,
  ): BookLevel[] {
    const top = bookLevels.slice(0, MAX_LEVELS);
    const topPrices = new Set(top.map((l) => l.price));
    for (const price of ourPrices.keys()) {
      if (!topPrices.has(price)) {
        const bookLevel = bookLevels.find((l) => l.price === price);
        top.push(bookLevel ?? { price, size: ourPrices.get(price)! });
      }
    }
    return top.sort((a, b) => sortDesc ? b.price - a.price : a.price - b.price);
  }

  const bidsRaw = buildDisplayLevels(liveBook.bids, ourBids, true);  // desc: best bid first
  const asksRaw = buildDisplayLevels(liveBook.asks, ourAsks, false); // asc: best ask first

  // ── Cumulative depth ───────────────────────────────────────────
  // Cumulate from best-price outward (index 0 = closest to mid).
  // bids: 0.49, 0.48, 0.47 → cumulative[0] = size@0.49, [1] = size@0.49+0.48, …
  // asks: 0.51, 0.52, 0.53 → same direction
  // When asks are reversed for display, the bottom row (best ask) has the
  // smallest bar and bars grow upward — the classic depth chart staircase.
  function addCumulative(levels: BookLevel[]): LevelWithCum[] {
    let cum = 0;
    let cumUsdc = 0;
    return levels.map((l) => {
      cum += l.size;
      cumUsdc += l.size * l.price;
      return { ...l, cumulative: cum, cumulativeUsdc: cumUsdc };
    });
  }

  const bids = addCumulative(bidsRaw);
  const asks = addCumulative(asksRaw);

  // ── Shared scale ───────────────────────────────────────────────
  const maxCum = Math.max(
    bids[bids.length - 1]?.cumulative ?? 0,
    asks[asks.length - 1]?.cumulative ?? 0,
    1,
  );

  // ── Reward zone boundaries ─────────────────────────────────────
  const mid = midpoint ?? ((liveBook.bids[0]?.price ?? 0.5) + (liveBook.asks[0]?.price ?? 0.5)) / 2;
  const v = rewardsMaxSpread;
  const zoneLo = mid - v;
  const zoneHi = mid + v;

  // ── Size formatter ─────────────────────────────────────────────
  function fmtSize(n: number): string {
    if (n >= 1_000) {
      const k = n / 1000;
      return `${k % 1 === 0 ? k.toFixed(0) : k.toFixed(1)}k`;
    }
    return n.toFixed(0);
  }

  // ── USDC formatter (compact, no cents needed for book display) ──
  function fmtBookUsdc(n: number): string {
    if (n >= 1_000) {
      const k = n / 1000;
      return `$${k % 1 === 0 ? k.toFixed(0) : k.toFixed(1)}k`;
    }
    return `$${n.toFixed(0)}`;
  }

  // ── Row renderer ───────────────────────────────────────────────
  function LevelRow({ level, side }: { level: LevelWithCum; side: "bid" | "ask" }): React.JSX.Element {
    const isOurBid = side === "bid" && ourBids.has(level.price);
    const isOurAsk = side === "ask" && ourAsks.has(level.price);
    const isOurs   = isOurBid || isOurAsk;
    const ourSize  = isOurBid ? (ourBids.get(level.price) ?? 0)
                              : (ourAsks.get(level.price) ?? 0);
    const inZone   = level.price > zoneLo && level.price < zoneHi;
    // Bar width represents cumulative depth from mid to this price level
    const barPct   = Math.round((level.cumulative / maxCum) * 100);

    return (
      <div
        className={cn(
          "relative flex items-center gap-1.5 pl-3 pr-2 py-1 text-xs font-mono overflow-hidden",
          isOurBid && "bg-emerald-50 dark:bg-emerald-950/40",
          isOurAsk && "bg-rose-50 dark:bg-rose-950/40",
          !isOurs && "hover:bg-secondary/60",
        )}
      >
        {/* Cumulative depth bar — always grows from the LEFT edge (same side for bids and asks) */}
        <div
          className={cn(
            "absolute inset-y-0 left-0 opacity-[0.13]",
            side === "bid" ? "bg-emerald-500" : "bg-rose-500",
          )}
          style={{ width: `${barPct.toString()}%` }}
        />

        {/* Our-order left-border accent — always visible above the bar */}
        <div className={cn(
          "absolute left-0 inset-y-0 w-[3px]",
          isOurBid ? "bg-emerald-500" : isOurAsk ? "bg-rose-500" : "bg-transparent",
        )} />

        {/* Our-order dot marker — CSS circle so it always renders regardless of font */}
        <span className="relative z-10 shrink-0 w-3 flex items-center justify-center">
          <span className={cn(
            "w-[7px] h-[7px] rounded-full",
            isOurBid ? "bg-emerald-500 dark:bg-emerald-400" : isOurAsk ? "bg-rose-500 dark:bg-rose-400" : "invisible",
          )} />
        </span>

        {/* price */}
        <span className={cn(
          "relative z-10 w-14 shrink-0 text-sm",
          isOurBid && "text-emerald-600 dark:text-emerald-400 font-semibold",
          isOurAsk && "text-rose-600 dark:text-rose-400 font-semibold",
          !isOurs && (inZone ? "text-foreground font-medium" : "text-muted-foreground"),
        )}>
          {fmtCents(level.price)}
        </span>

        <div className="flex-1" />

        {/* "ours X" badge */}
        {isOurs && (
          <span className={cn(
            "relative z-10 shrink-0 text-xs font-semibold px-1.5 py-px rounded-sm",
            isOurBid
              ? "bg-emerald-100 text-emerald-700 dark:bg-emerald-500/20 dark:text-emerald-300"
              : "bg-rose-100 text-rose-700 dark:bg-rose-500/20 dark:text-rose-300",
          )}>
            ours&nbsp;{fmtSize(ourSize)}&nbsp;<span className="opacity-50 font-normal text-[10px]">·</span>&nbsp;<span className="opacity-75 font-normal">{fmtBookUsdc(ourSize * level.price)}</span>
          </span>
        )}

        {/* reward zone dot — shown whenever the price is in the reward zone,
            INCLUDING rows where we have an order, so you can confirm eligibility */}
        <span className="relative z-10 shrink-0 w-3 text-center text-xs text-amber-500">
          {inZone ? "●" : ""}
        </span>

        {/* cumulative size + USDC value */}
        <span className="relative z-10 shrink-0 text-sm text-right text-muted-foreground tabular-nums whitespace-nowrap">
          {fmtSize(level.cumulative)}
          <span className="opacity-40 mx-0.5">·</span>
          <span className="opacity-75">{fmtBookUsdc(level.cumulativeUsdc)}</span>
        </span>
      </div>
    );
  }

  return (
    <div className="rounded-md border border-border overflow-hidden text-sm">
      {/* Header */}
      <div className="flex items-center justify-between pl-6 pr-2 py-1 bg-secondary/70 text-xs text-muted-foreground font-medium">
        <span>PRICE</span>
        <span>CUM. SIZE / $</span>
      </div>

      {/* Asks — reversed so best ask (lowest) is closest to mid.
          Bars grow upward: bottom row has smallest bar (best ask only),
          top row has the largest (all ask levels summed). */}
      <div className="divide-y divide-border/50">
        {[...asks].reverse().map((level) => (
          <LevelRow key={`ask-${level.price.toString()}`} level={level} side="ask" />
        ))}
      </div>

      {/* Midpoint separator */}
      <div className="flex items-center gap-2 pl-6 pr-2 py-[3px] bg-secondary/50 border-y border-border">
        <span className="text-xs text-muted-foreground font-medium">mid</span>
        <span className="font-mono text-xs font-semibold">{fmtCents(mid)}</span>
        <span className="text-xs text-amber-500 ml-auto">zone ±{fmtPct(v)}</span>
      </div>

      {/* Bids — best bid at top, bars grow downward as liquidity accumulates */}
      <div className="divide-y divide-border/50">
        {bids.map((level) => (
          <LevelRow key={`bid-${level.price.toString()}`} level={level} side="bid" />
        ))}
      </div>

      {/* Legend */}
      <div className="flex items-center gap-3 pl-6 pr-2 py-1 bg-secondary/30 text-xs text-muted-foreground border-t border-border">
        <span className="flex items-center gap-1.5">
          <span className="w-[7px] h-[7px] rounded-full bg-emerald-400 inline-block" /> our bid
        </span>
        <span className="flex items-center gap-1.5">
          <span className="w-[7px] h-[7px] rounded-full bg-rose-400 inline-block" /> our ask
        </span>
        <span className="flex items-center gap-1">
          <span className="text-amber-500">●</span> reward zone
        </span>
        <span className="ml-auto italic">cumulative ↑</span>
      </div>
    </div>
  );
}



// ─── Activity Panel ───────────────────────────────────────────────

function ActivityPanel({
  trades,
  shieldUsdc,
}: {
  trades: MarketTrade[];
  shieldUsdc: number;
}): React.JSX.Element {
  const notionals = trades.map((t) => t.size * t.price);
  const scaleMax = shieldUsdc > 0 ? shieldUsdc : Math.max(...notionals, 1);
  const totalNotional = notionals.reduce((s, n) => s + n, 0);
  const buyCount = trades.filter((t) => t.side === "BUY").length;
  const sellCount = trades.length - buyCount;
  const maxNotional = notionals.length > 0 ? Math.max(...notionals) : 0;
  const maxPct = shieldUsdc > 0 ? (maxNotional / shieldUsdc) * 100 : 0;

  return (
    <div className="flex flex-col gap-2 min-h-0">
      <div className="flex items-center justify-between flex-wrap gap-x-2">
        <div className="flex items-center gap-2 text-muted-foreground">
          <span className="font-mono text-sm font-semibold text-foreground">
            {totalNotional < 1 ? `${(totalNotional * 100).toFixed(0)}¢` : fmtUsdc(totalNotional)}
          </span>
          <span className="text-border">·</span>
          <span className={cn("text-sm font-semibold", buyCount >= sellCount ? "text-emerald-500" : "text-muted-foreground")}>
            {buyCount} buys
          </span>
          <span className="text-xs text-border">/</span>
          <span className={cn("text-sm font-semibold", sellCount > buyCount ? "text-rose-500" : "text-muted-foreground")}>
            {sellCount} sells
          </span>
        </div>
        <div className={cn(
          "flex items-center gap-1 rounded px-2 py-1 text-sm font-semibold",
          maxPct >= 100 ? "bg-rose-100 dark:bg-rose-900/40 text-rose-600 dark:text-rose-400"
            : maxPct >= 50 ? "bg-amber-100 dark:bg-amber-900/40 text-amber-600 dark:text-amber-400"
            : "bg-emerald-100 dark:bg-emerald-900/40 text-emerald-600 dark:text-emerald-400",
        )}>
          <span>🛡</span>
          <span>{fmtUsdc(shieldUsdc)}</span>
        </div>
      </div>
      <div className="flex-1 overflow-y-auto divide-y divide-border/50 min-h-0">
        {trades.length === 0 ? (
          <p className="text-xs text-muted-foreground py-2">No recent trades</p>
        ) : (
          trades.map((t) => {
            const isBuy = t.side === "BUY";
            const notional = t.size * t.price;
            const barPct = Math.min(100, Math.round((notional / scaleMax) * 100));
            const exceedsShield = shieldUsdc > 0 && notional >= shieldUsdc;
            return (
              <div key={t.id} className="flex items-center gap-1.5 py-1 text-sm font-mono">
                <span className={cn("shrink-0 font-semibold w-8 text-center", isBuy ? "text-emerald-500" : "text-rose-500")}>
                  {isBuy ? "Buy" : "Sell"}
                </span>
                <span className="w-10 shrink-0">{fmtCents(t.price)}</span>
                <div className="flex-1 h-1.5 bg-secondary rounded-full overflow-hidden">
                  <div className={cn("h-full rounded-full", exceedsShield ? "bg-rose-500" : isBuy ? "bg-emerald-400" : "bg-rose-400")}
                    style={{ width: `${barPct.toString()}%` }} />
                </div>
                <span className={cn("w-14 text-right shrink-0", exceedsShield ? "text-rose-500 font-semibold" : "text-muted-foreground")}>
                  {notional < 1 ? `${(notional * 100).toFixed(0)}¢` : fmtUsdc(notional)}
                </span>
                <span className="text-muted-foreground shrink-0 w-16 text-right whitespace-nowrap">
                  {fmtRelTime(t.timestamp)}
                </span>
              </div>
            );
          })
        )}
      </div>
      {shieldUsdc > 0 && (
        <div className="flex items-center justify-between text-xs text-muted-foreground pt-0.5 border-t border-border/40">
          <span>bar width = % of shield</span>
          <span className="font-mono">{maxPct > 0 ? `peak ${maxPct.toFixed(0)}%` : "no trades"}</span>
        </div>
      )}
    </div>
  );
}

// ─── Rewards Hero ─────────────────────────────────────────────────
// Polymarket-style banner: shows today's earned rewards prominently,
// plus projected daily earnings from live pool-share estimates.

function RewardsHero({
  totals,
  markets,
}: {
  totals: Totals;
  markets: MarketRow[];
}): React.JSX.Element {
  // Project daily earnings: Σ ratePerDay × marketShareFactor across active markets.
  // marketShareFactor already uses the best available source (live → actual → scanner).
  const projectedDaily = markets.reduce(
    (sum, m) => sum + m.config.ratePerDay * m.config.marketShareFactor,
    0,
  );

  const today = new Date().toLocaleDateString("en-US", { month: "short", day: "numeric" });

  return (
    <div className="relative overflow-hidden rounded-xl border border-border bg-gradient-to-br from-slate-900 via-indigo-950/30 to-slate-900 px-6 py-5">
      {/* Decorative concentric rings — mirroring Polymarket's gauge motif */}
      <div className="pointer-events-none absolute right-5 top-1/2 -translate-y-1/2 opacity-20">
        <div className="w-28 h-28 rounded-full border-2 border-indigo-400 flex items-center justify-center">
          <div className="w-20 h-20 rounded-full border-2 border-indigo-400 flex items-center justify-center">
            <div className="w-12 h-12 rounded-full border-2 border-indigo-400 flex items-center justify-center">
              <Zap className="h-5 w-5 text-indigo-300" />
            </div>
          </div>
        </div>
      </div>

      <div className="relative z-10 flex items-center justify-between gap-4">
        {/* Left: big earned number */}
        <div>
          <div className="flex items-center gap-1.5 text-base text-muted-foreground">
            <Zap className="h-3.5 w-3.5 text-amber-400" />
            <span>Daily rewards</span>
          </div>
          <div className="mt-1 text-4xl font-bold tabular-nums tracking-tight">
            {fmtUsdc(totals.totalEpochRewards)}
          </div>
          <div className="mt-1.5 flex items-center gap-2 text-sm text-muted-foreground flex-wrap">
            <span>{today} · earned today</span>
            {projectedDaily > 0 && (
              <>
                <span className="text-border">·</span>
                <span className="text-emerald-400 font-medium">
                  ≈{fmtUsdc(projectedDaily)}/day projected
                </span>
              </>
            )}
          </div>
        </div>

        {/* Right: quick stats */}
        <div className="hidden sm:flex flex-col items-end gap-2 shrink-0">
          <div className="text-right">
            <div className="text-[26px] font-bold tabular-nums text-emerald-400">
              {totals.activeMarkets}
            </div>
            <div className="text-xs text-muted-foreground">active markets</div>
          </div>
          {totals.totalSpreadCost > 0 && (
            <div className="text-right">
              <div className="text-base font-semibold tabular-nums text-rose-400">
                −{fmtUsdc(totals.totalSpreadCost)}
              </div>
              <div className="text-xs text-muted-foreground">spread cost</div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

// ─── Market Card ──────────────────────────────────────────────────
// Full-width card: header with title + badges, then two columns below.
// Left: depth ladder + bot stats. Right: market activity feed.

function MarketCard({ row }: { row: MarketRow }): React.JSX.Element {
  const {
    config,
    state,
    earnings,
    spread,
    liveBook,
    openOrders,
    fillCount,
    dumpCount,
    totalDumpCost,
    recentTrades,
    shieldUsdc,
  } = row;

  const isTripped = state?.tripped || state?.hardTripped;
  const isInitializing = state === null && liveBook === null;
  const realizedPnl = state?.realizedPnl ?? 0;
  const unrealizedPnl = state?.unrealizedPnl ?? 0;
  const totalPnl = realizedPnl + unrealizedPnl;
  const epochEarnings = earnings ? Number(earnings.rewardsUsdc) : 0;

  // The server already picked the best available share factor with priority:
  //   1. real-time (live orders + book)  → "live"
  //   2. Polymarket earningPercentage    → "actual"
  //   3. scanner estimate (stale)        → "est"
  // Use it directly — don't re-derive from openOrders.length, which is 0
  // whenever the orders API fails even though we may have a valid estimate.
  const earningPct = earnings ? Number(earnings.earningPercentage) : 0;
  const displaySharePct = config.marketShareFactor > 0
    ? config.marketShareFactor * 100
    : null;

  // Infer source from available signals (same priority as server)
  const shareSource: "live" | "actual" | "est" | null =
    openOrders.length > 0 && config.marketShareFactor > 0 ? "live"   :
    earningPct > 0                                         ? "actual" :
    config.scannerShareFactor > 0                          ? "est"    : null;

  // Projected daily earnings = market rate × pool share
  const estDailyUsdc =
    displaySharePct !== null && config.ratePerDay > 0
      ? config.ratePerDay * (displaySharePct / 100)
      : null;

  // API-reported actual rate earned per day (from Polymarket rewards endpoint)
  const actualRatePerDay = earnings ? Number(earnings.ratePerDay) : 0;

  const [activityOpen, setActivityOpen] = useState(false);

  return (
    <Card className={cn("transition-all", isTripped && "border-rose-300 dark:border-rose-800")}>

      {/* ── Header ─────────────────────────────────────────── */}
      <CardHeader className="pb-3">
        <div className="flex items-start justify-between gap-2">
          <CardTitle className="text-base leading-tight">{config.title}</CardTitle>
          <div className="flex items-center gap-1.5 shrink-0">
            {config.negRisk && <Badge variant="violet">NegRisk</Badge>}
            <MarketStatusBadge config={config} state={state} />
          </div>
        </div>
        {state?.reason && (
          <p className="text-sm text-rose-600 mt-1 flex items-center gap-1">
            <AlertTriangle className="h-3 w-3" />
            {state.reason}
          </p>
        )}
        {isInitializing && (
          <div className="flex items-center gap-2 rounded-md bg-blue-50 dark:bg-blue-950/30 px-3 py-1.5 text-sm text-blue-700 dark:text-blue-400 mt-1">
            <Activity className="h-3 w-3 shrink-0 animate-pulse" />
            <span>Bot warming up — waiting for first tick data</span>
          </div>
        )}
      </CardHeader>

      {/* ── Body ───────────────────────────────────────────── */}
      <CardContent className="pt-0">
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4 items-start">

          {/* ── LEFT: order book + bot stats ──────────────────── */}
          <div className="space-y-3">
            <DepthLadder
              liveBook={liveBook}
              openOrders={openOrders}
              yesTokenId={config.yesTokenId}
              noTokenId={config.noTokenId}
              midpoint={state?.midpoint ?? null}
              rewardsMaxSpread={config.rewardsMaxSpread}
            />

            {spread !== null && (
              <div className="flex items-center justify-between text-xs text-muted-foreground">
                <span>Spread {fmtPct(spread.totalSpread)} · zone {fmtPct(config.rewardsMaxSpread)}</span>
                <span>{spread.trigger}</span>
              </div>
            )}

            {/* Bot P&L */}
            <div className="rounded-md bg-secondary/50 px-3 py-2 space-y-1">
              <div className="flex items-center justify-between text-sm">
                <span className="text-muted-foreground">Total P&L</span>
                <span className={cn(
                  "font-semibold font-mono tabular-nums",
                  totalPnl >= 0 ? "text-emerald-600" : "text-rose-600",
                )}>
                  {fmtUsdc(totalPnl, true)}
                </span>
              </div>
              {unrealizedPnl !== 0 && (
                <div className="flex items-center justify-between text-xs text-muted-foreground">
                  <span>realized {fmtUsdc(realizedPnl, true)}</span>
                  <span className={unrealizedPnl >= 0 ? "text-emerald-500" : "text-amber-500"}>
                    open {fmtUsdc(unrealizedPnl, true)}
                  </span>
                </div>
              )}
              <div className="flex items-center justify-between text-xs text-muted-foreground">
                <span>{fillCount} fills · {dumpCount} dumps</span>
                <span className={totalDumpCost > 0 ? "text-rose-500" : ""}>
                  {totalDumpCost > 0 ? `−${fmtUsdc(totalDumpCost)} cost` : "no dumps"}
                </span>
              </div>
            </div>

            {/* Rewards — pool share + epoch earnings */}
            <div className="rounded-md bg-secondary/50 px-3 py-2 space-y-1.5">
              {/* Header */}
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-1 text-sm text-muted-foreground">
                  <Zap className="h-3 w-3" />
                  <span className="font-medium">Rewards</span>
                </div>
                {/* Source badge */}
                {shareSource !== null && (
                  <span className={cn(
                    "text-xs font-semibold px-1.5 py-0.5 rounded",
                    shareSource === "live"
                      ? "bg-emerald-100 dark:bg-emerald-900/40 text-emerald-700 dark:text-emerald-400"
                      : shareSource === "actual"
                      ? "bg-blue-100 dark:bg-blue-900/40 text-blue-700 dark:text-blue-400"
                      : "bg-secondary text-muted-foreground",
                  )}>
                    {shareSource === "live" ? "live" : shareSource === "actual" ? "actual" : "est"}
                  </span>
                )}
              </div>


              {/* Pool share */}
              <div className="flex items-center justify-between text-sm">
                <span className="text-muted-foreground">Pool share</span>
                <div className="flex items-center gap-2">
                  {estDailyUsdc !== null && (
                    <span className="font-mono text-xs text-muted-foreground">
                      ≈{fmtUsdc(estDailyUsdc)}/day
                    </span>
                  )}
                  {displaySharePct !== null ? (
                    <span className={cn(
                      "font-mono font-semibold",
                      displaySharePct >= 5 ? "text-emerald-600"
                        : displaySharePct >= 1 ? "text-amber-600"
                        : "text-rose-500",
                    )}>
                      {displaySharePct >= 10
                        ? `${displaySharePct.toFixed(1)}%`
                        : displaySharePct < 0.01
                        ? "<0.01%"
                        : `${displaySharePct.toFixed(2)}%`}
                    </span>
                  ) : (
                    <span className="text-muted-foreground font-mono">—</span>
                  )}
                </div>
              </div>

              {/* Earned today */}
              <div className="flex items-center justify-between text-sm">
                <span className="text-muted-foreground">Earned today</span>
                <div className="flex items-center gap-2">
                  {actualRatePerDay > 0 && (
                    <span className="font-mono text-xs text-muted-foreground">
                      {fmtUsdc(actualRatePerDay)}/day
                    </span>
                  )}
                  <span className={cn(
                    "font-semibold font-mono tabular-nums",
                    epochEarnings > 0
                      ? "text-blue-600 dark:text-blue-400"
                      : "text-muted-foreground",
                  )}>
                    {fmtUsdc(epochEarnings)}
                  </span>
                </div>
              </div>
            </div>

            {config.eventStartTime !== null && (
              <div className="flex items-center gap-2 rounded-md bg-amber-50 dark:bg-amber-950/30 px-2 py-1.5 text-xs text-amber-700 dark:text-amber-400">
                <Clock className="h-3 w-3 shrink-0" />
                <span>Starts in <strong>{fmtCountdown(config.eventStartTime)}</strong></span>
              </div>
            )}

            {state !== null && (
              <p className="text-xs text-muted-foreground">
                Updated {fmtRelTime(state.updatedAt)}
              </p>
            )}
          </div>

          {/* ── RIGHT: market activity feed ───────────────────── */}
          <div className="space-y-1.5">
            {/* Mobile: tap-to-expand toggle */}
            <button
              type="button"
              onClick={() => setActivityOpen((o) => !o)}
              className="flex w-full items-center justify-between md:hidden py-1"
            >
              <p className="text-xs font-medium text-muted-foreground uppercase tracking-wide">
                Market activity
              </p>
              <ChevronDown
                className={cn(
                  "h-3.5 w-3.5 text-muted-foreground transition-transform duration-200",
                  activityOpen && "rotate-180",
                )}
              />
            </button>
            {/* Desktop: always-visible label */}
            <p className="hidden md:block text-xs font-medium text-muted-foreground uppercase tracking-wide">
              Market activity
            </p>
            {/* Panel: hidden on mobile until expanded, always shown on desktop */}
            <div className={cn(activityOpen ? "block" : "hidden", "md:block")}>
              <ActivityPanel trades={recentTrades} shieldUsdc={shieldUsdc} />
            </div>
          </div>

        </div>
      </CardContent>
    </Card>
  );
}

// ─── Cockpit View ─────────────────────────────────────────────────

export function CockpitView(): React.JSX.Element {
  const { data, isLoading } = useSWR<CockpitData>("/api/cockpit", fetcher, {
    // 30s is safe — earnings endpoint alone takes 5-10s so 5s caused overlapping requests.
    // Order books and P&L still refresh frequently enough for LP monitoring.
    refreshInterval: 30_000,
  });

  // Lightweight 24h stats sourced from the Polymarket activity endpoint.
  // Independent of the DB so values survive bot restarts / DB resets.
  const { data: activityStats } = useSWR<import("@/app/api/activity-stats/route").ActivityStats>(
    "/api/activity-stats",
    fetcher,
    { refreshInterval: 60_000 },
  );

  const totals = data?.totals;
  const markets = data?.markets ?? [];
  const circuitTrips = data?.circuitTrips ?? [];
  const recentTrips = circuitTrips.slice(0, 5);
  const recentFillTrips = data?.recentFillTrips ?? [];
  const hasLiveData = data?.hasLiveData ?? false;
  const liveApiErrors = data?.liveApiErrors ?? [];

  return (
    <div className="space-y-6">
      {/* ── Header ─────────────────────────────────────────── */}
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-xl font-semibold">Cockpit</h1>
          <p className="text-base text-muted-foreground">Live LP farming status</p>
        </div>
        <div className="flex items-center gap-2">
          <Badge variant={hasLiveData ? "success" : "warning"} className="gap-1">
            {hasLiveData ? (
              <><Wifi className="h-3 w-3" /> Live data</>
            ) : (
              <><WifiOff className="h-3 w-3" /> DB only</>
            )}
          </Badge>
          <Badge variant="success">
            <CheckCircle2 className="mr-1 h-3 w-3" />
            {totals?.activeMarkets ?? 0} active
          </Badge>
        </div>
      </div>

      {/* ── Live data notice ───────────────────────────────── */}
      {!hasLiveData && !isLoading && markets.length > 0 && (
        <div className="flex items-center gap-2 rounded-md bg-amber-50 dark:bg-amber-950/30 px-3 py-2 text-sm text-amber-700 dark:text-amber-400">
          <AlertTriangle className="h-3 w-3 shrink-0" />
          <span>
            Live order book and earnings data unavailable — start the bot once to automatically populate credentials.
          </span>
        </div>
      )}
      {/* ── Live API errors ────────────────────────────────── */}
      {liveApiErrors.length > 0 && (
        <div className="rounded-md bg-rose-50 dark:bg-rose-950/30 px-3 py-2 space-y-1">
          <div className="flex items-center gap-2 text-sm text-rose-700 dark:text-rose-400 font-medium">
            <AlertTriangle className="h-3 w-3 shrink-0" />
            <span>Polymarket API errors — orders and earnings data unavailable</span>
          </div>
          {liveApiErrors.map((err, i) => (
            <p key={i} className="text-xs text-rose-600 dark:text-rose-400 font-mono pl-5">
              {err}
            </p>
          ))}
        </div>
      )}

      {/* ── Top-level stats (24h, sourced from Polymarket activity API) ── */}
      {totals !== undefined && (
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
          <StatCard
            label="Today's Rewards"
            value={fmtUsdc(totals.totalEpochRewards)}
            sub="earned today"
            positive={totals.totalEpochRewards > 0 ? true : null}
            accent="blue"
          />
          <StatCard
            label="24h P&L"
            value={activityStats ? fmtUsdc(activityStats.h24.pnlUsdc, true) : "—"}
            sub="realized from trades"
            positive={
              activityStats
                ? activityStats.h24.pnlUsdc > 0 ? true : activityStats.h24.pnlUsdc < 0 ? false : null
                : null
            }
            icon={TrendingUp}
          />
          <StatCard
            label="24h Fills"
            value={activityStats ? activityStats.h24.fillCount.toString() : "—"}
            sub="buy orders filled"
            positive={null}
            icon={Activity}
          />
          <StatCard
            label="Active Markets"
            value={totals.activeMarkets.toString()}
            sub="markets"
            positive={totals.activeMarkets > 0 ? true : null}
          />
        </div>
      )}

      {/* ── Circuit breaker alerts ─────────────────────────── */}
      {recentTrips.length > 0 && (
        <Card className="border-rose-300 dark:border-rose-800">
          <CardHeader className="pb-2">
            <CardTitle className="text-base text-rose-600 flex items-center gap-1.5">
              <AlertTriangle className="h-4 w-4" />
              Recent Circuit Trips
            </CardTitle>
          </CardHeader>
          <CardContent>
            <div className="space-y-2">
              {recentTrips.map((trip, i) => (
                <div key={i} className="flex items-start justify-between text-sm gap-2">
                  <div>
                    <span className="font-medium">{trip.reason}</span>
                    <span className="text-muted-foreground ml-2">{trip.details}</span>
                  </div>
                  <span className="text-muted-foreground shrink-0">
                    {fmtRelTime(trip.timestamp)}
                  </span>
                </div>
              ))}
            </div>
          </CardContent>
        </Card>
      )}

      {/* ── Fill trip banner ───────────────────────────────── */}
      {recentFillTrips.length > 0 && (
        <div className="rounded-md border border-amber-300 dark:border-amber-700 bg-amber-50 dark:bg-amber-950/30 px-4 py-3 space-y-2">
          <div className="flex items-center gap-2 text-sm font-medium text-amber-700 dark:text-amber-400">
            <Zap className="h-4 w-4 shrink-0" />
            <span>
              {recentFillTrips.length === 1
                ? "1 market was fill-tripped in the last 24h"
                : `${recentFillTrips.length} markets were fill-tripped in the last 24h`}
            </span>
          </div>
          <div className="space-y-1">
            {recentFillTrips.map((trip) => (
              <div key={trip.marketId} className="flex items-center justify-between text-sm pl-6">
                <span className="text-amber-800 dark:text-amber-300 truncate">{trip.title}</span>
                <span className="text-amber-600 dark:text-amber-500 shrink-0 ml-4">
                  {fmtRelTime(trip.trippedAt)}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* ── Market sections ─────────────────────────────────── */}
      {isLoading && (
        <p className="text-base text-muted-foreground">Loading markets…</p>
      )}

      <div className="space-y-6">
        {markets.map((row) => (
          <MarketCard key={row.config.marketId} row={row} />
        ))}
      </div>

      {!isLoading && markets.length === 0 && (
        <Card>
          <CardContent className="pt-5 text-base text-muted-foreground">
            No active markets. The reward scanner will pick markets on the next poll cycle.
          </CardContent>
        </Card>
      )}
    </div>
  );
}
