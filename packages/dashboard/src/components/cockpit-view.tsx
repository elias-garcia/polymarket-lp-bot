"use client";

import useSWR from "swr";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { DetailTooltip } from "@/components/detail-tooltip";
import { useEffect, useState } from "react";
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
  ExternalLink,
  Timer,
  PauseCircle,
} from "lucide-react";
import { cn, fmtUsdc, fmtPct, fmtCents, fmtRelTime, fmtCountdown, fmtTokenSize } from "@/lib/utils";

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
  /** Polymarket event slug — used to build https://polymarket.com/event/{slug}. */
  eventSlug: string | null;
  /**
   * Human-readable outcome names. 'Yes'/'No' for binary markets, player
   * or team names for negRisk match markets ('Antoine Ghibaudo' /
   * 'Andrej Nedic'). Persisted by the bot at scanner time. Null on
   * legacy rows that pre-date the column — the UI degrades to YES/NO.
   */
  outcomeYes: string | null;
  outcomeNo: string | null;
  negRisk: boolean;
  minOrderSize: number;
  yesTokenId: string;
  noTokenId: string;
  volume24h: number;
  bidVol24h: number;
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
  /**
   * Per-leg shields + queue-ahead. The shield value sized off
   * `bidVol24h × multiplier` (or floor) lives in YES USDC for the YES
   * BUY leg; the NO leg's shield is sized off `askVol24h` and lives
   * in NO USDC. We surface both so the cockpit can show the protection
   * each leg actually has, instead of collapsing them into one number.
   */
  shieldUsdc: number;
  shieldUsdcNo: number;
  queueAheadUsdc: number;
  noQueueAheadUsdc: number;
  /**
   * Whether the floor (`depthShieldMinUsdc`) is binding for each leg's
   * shield, vs. the vol-scaled term (`vol24h × multiplier`). true when
   * vol-scaled would be smaller than the floor — i.e. the market is
   * thin enough that minimum protection takes over. null when bot
   * config wasn't loaded.
   */
  shieldYesIsFloor: boolean | null;
  shieldNoIsFloor: boolean | null;
  fillRisk: number;
  expectedDailyReward: number;
  expectedFillsPerDay: number;
  dumpCostPerDay: number;
  feeCostPerDay: number;
  compositeScore: number;
};

type Totals = {
  totalPnl: number;
  dailyPnl: number;
  totalEpochRewards: number;
  totalFills: number;
  totalSpreadCost: number;
  activeMarkets: number;
};

/**
 * A market currently being unwound. Extends a regular MarketRow with the
 * unwind-specific payload (open position, our resting passive ASK, and
 * recent on-chain dump activity) surfaced by /api/cockpit when a market
 * is FILL_TRIPPED and the net position is still non-flat.
 */
type UnwindRow = MarketRow & {
  openPosition: {
    size: number;
    avgFillPrice: number;
    /** The native tokenId the position is held in — either yesTokenId or noTokenId. */
    tokenId: string;
    /** YES when the position sits on yesTokenId; NO when on noTokenId. */
    side: "YES" | "NO";
    /**
     * ISO timestamp of the FIRST position:opened event for this token.
     * The countdown to Phase-2 FAK is `now − firstFilledAt ≥ timeoutMs`
     * (matches the bot's own escalation clock). postedAt of the current
     * passive ASK resets on every repost and cannot be used here.
     */
    firstFilledAt: string;
  };
  /** Our resting passive ASK, if any. Null when no passive order is live. */
  passiveAsk: {
    orderId: string;
    price: number;
    size: number;
    /** ISO timestamp from order_placed_events — cosmetic "posted Xh ago". */
    postedAt: string | null;
  } | null;
  recentDumps: Array<{
    dumpPrice: number;
    size: number;
    spreadCost: number;
    transactionHashes: string[];
    timestamp: string;
  }>;
};

type CockpitData = {
  tradingMode: "paper" | "live";
  hasLiveData: boolean;
  liveApiErrors: string[];
  markets: MarketRow[];
  unwindingMarkets: UnwindRow[];
  /** Phase-2 (force-FAK) timeout budget from bot_config, in ms. */
  preEventFakBufferMs: number;
  /**
   * Fallback timeout used when a market has no `eventStartTime` to anchor
   * the pre-event buffer to. The bot's unwind engine fires Phase-2 FAK at
   * `firstFilledAt + fallbackAbsoluteTimeoutMs` in that branch (mirror of
   * `unwind.fallbackAbsoluteTimeoutMs` from packages/bot/src/config.ts —
   * 24h today). Surfaced separately because `preEventFakBufferMs` is
   * typically 2–4h and using it as the null-eventStart fallback was
   * displaying a 30-minute countdown for markets the bot wouldn't
   * actually FAK for another 22+ hours.
   */
  fallbackAbsoluteTimeoutMs: number;
  /**
   * Stop-loss threshold from bot_config (0–1). When the best bid drops below
   * avgFillPrice × (1 − threshold), the bot escalates passive → FAK. Surfaced
   * on the unwind card so operators see the trigger.
   */
  stopLossThreshold: number;
  /**
   * Top-level operating mode. "unwind_only" means the bot is intentionally
   * not quoting — the cockpit renders an info banner above the sections so
   * an empty Quoting list reads as "by design" instead of "something is
   * wrong". Always populated; legacy bot_config rows collapse to "normal"
   * on the API side.
   */
  operatingMode: "normal" | "unwind_only";
  totals: Totals;
};

// ─── Helpers ─────────────────────────────────────────────────────

function fetcher<T>(url: string): Promise<T> {
  return fetch(url).then((r) => r.json() as Promise<T>);
}

/**
 * Render a market title. When the market has a Polymarket `eventSlug`, the
 * title becomes a subtle anchor to https://polymarket.com/event/{slug};
 * otherwise it renders as plain text (no anchor, no hover state) so stale
 * rows from before this column existed don't show dead links.
 */
function MarketTitleLink({
  title,
  eventSlug,
  className,
}: {
  title: string;
  eventSlug: string | null;
  className?: string;
}): React.JSX.Element {
  // DetailTooltip surfaces the full title on hover (desktop) with a
  // styled, viewport-clamped bubble — useful when `line-clamp-2`
  // truncates the visible text. The native `title` attribute on the
  // inner element acts as the touch-device fallback (long-press
  // reveals it on iOS/Android Safari).
  if (eventSlug === null || eventSlug === "") {
    return (
      <DetailTooltip detail={title}>
        <span className={className} title={title}>
          {title}
        </span>
      </DetailTooltip>
    );
  }
  return (
    <DetailTooltip detail={title}>
      <a
        href={`https://polymarket.com/event/${eventSlug}`}
        target="_blank"
        rel="noopener noreferrer"
        className={cn("hover:underline decoration-dotted underline-offset-2", className)}
        title={`${title} — open on Polymarket`}
      >
        {title}
      </a>
    </DetailTooltip>
  );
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
  /** "blue" renders the value in blue. "rewards" applies the indigo gradient treatment. */
  accent?: "blue" | "rewards";
}): React.JSX.Element {
  const isRewards = accent === "rewards";
  return (
    <div className={cn(
      "rounded-xl border px-5 py-4",
      isRewards
        ? "bg-gradient-to-br from-indigo-50 via-violet-50 to-indigo-50 dark:from-slate-900 dark:via-indigo-950/40 dark:to-slate-900 border-indigo-200 dark:border-indigo-900/40"
        : "bg-card border-border",
    )}>
      <div className="flex items-start justify-between">
        <p className={cn("text-sm font-medium", isRewards ? "text-indigo-500 dark:text-white/60" : "text-muted-foreground")}>
          {label}
        </p>
        {Icon && <Icon className={cn("h-4 w-4", isRewards ? "text-amber-500 dark:text-amber-400" : "text-muted-foreground")} />}
      </div>
      <p
        className={cn(
          "mt-1 text-[26px] font-semibold tabular-nums",
          isRewards                                        && "text-indigo-950 dark:text-white",
          !isRewards && accent === "blue"                  && "text-blue-600 dark:text-blue-400",
          !isRewards && accent === undefined && positive === true  && "text-emerald-600",
          !isRewards && accent === undefined && positive === false && "text-rose-600",
          !isRewards && accent === undefined && positive === null  && "text-foreground",
        )}
      >
        {value}
      </p>
      {sub !== undefined && (
        <p className={cn("mt-0.5 text-sm", isRewards ? "text-indigo-400 dark:text-white/50" : "text-muted-foreground")}>
          {sub}
        </p>
      )}
    </div>
  );
}

// ─── Status Badge ─────────────────────────────────────────────────

function MarketStatusBadge({
  config,
  state: _state,
}: {
  config: MarketConfig;
  state: MarketState;
}): React.JSX.Element {
  if (config.status === "ACTIVE") return <Badge variant="success" className="text-xs">Active</Badge>;
  if (config.status === "DISABLED") return <Badge variant="danger" className="text-xs">Disabled</Badge>;
  if (config.status === "ELIGIBLE") return <Badge variant="secondary" className="text-xs">Eligible</Badge>;
  return <Badge variant="secondary" className="text-xs">{config.status}</Badge>;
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
  queueAheadUsdc,
  noQueueAheadUsdc,
  outcomeYes = null,
  outcomeNo = null,
}: {
  liveBook: LiveBook;
  openOrders: OpenOrder[];
  yesTokenId: string;
  noTokenId: string;
  midpoint: number | null;
  rewardsMaxSpread: number;
  queueAheadUsdc: number;
  /**
   * Human-readable outcome names — appended to the 'our bid' / 'our ask'
   * legend entries when present and non-binary so the operator can see
   * which player/team each leg represents (e.g. 'our bid · Ghibaudo').
   * Suppressed for binary YES/NO markets where the labels would be
   * redundant. Optional + null-default so the unwind card path doesn't
   * have to plumb them through.
   */
  outcomeYes?: string | null;
  outcomeNo?: string | null;
  /** USDC queued ahead of our BUY NO at its shielded placement tick, in NO USDC. */
  noQueueAheadUsdc: number;
}): React.JSX.Element {
  if (!liveBook) {
    return (
      <div className="flex items-center justify-center h-32 rounded-md bg-secondary/50 text-sm text-muted-foreground">
        Fetching live book…
      </div>
    );
  }

  // ── Index our orders by YES-equivalent price ───────────────────
  //
  // Under two-sided LP quoting we hold BUY YES orders AND BUY NO orders
  // on the same market. Polymarket's merged matching engine combines both
  // into a single book: a BUY NO at price p appears as a YES ASK at
  // (1 − p). We render the merged-YES view here, but preserve the native
  // token + price of each order so the UI can tell the user whether the
  // highlighted level is a YES BUY or a BUY NO shown in its complement.
  //
  //   YES BUY  → bid side at order.price             [token: YES]
  //   YES SELL → ask side at order.price             [token: YES] (unwind)
  //   NO  BUY  → ask side at (1 − order.price)       [token: NO]  (two-sided)
  //   NO  SELL → bid side at (1 − order.price)       [token: NO]  (unwind)
  type OurEntry = {
    size: number;
    /** Which token is the ORIGINAL order on (YES or NO). */
    nativeToken: "YES" | "NO";
    /** Price in the native token's own space (what we signed). */
    nativePrice: number;
  };
  const ourBids = new Map<number, OurEntry>();
  const ourAsks = new Map<number, OurEntry>();

  // Tick-size-aware snap so prices like 0.483 (tickSize 0.001) round
  // cleanly after the 1 − p flip. The book's tickSize is authoritative;
  // derive it from the first level's price or fall back to 0.01.
  const guessTick = (): number => {
    const sample =
      liveBook.bids[0]?.price ?? liveBook.asks[0]?.price ?? 0.5;
    // Most Polymarket markets use 0.01; a few use 0.001. Round-trip via
    // 1000 covers both; 0.01 prices still land on 0.01 grid.
    return sample.toString().split(".")[1]?.length === 3 ? 0.001 : 0.01;
  };
  const tickSize = guessTick();
  const snap = (p: number): number => {
    const inv = Math.round(1 / tickSize);
    return Math.round(p * inv) / inv;
  };

  const pushEntry = (
    map: Map<number, OurEntry>,
    displayPrice: number,
    size: number,
    nativeToken: "YES" | "NO",
    nativePrice: number,
  ): void => {
    const existing = map.get(displayPrice);
    if (existing === undefined) {
      map.set(displayPrice, { size, nativeToken, nativePrice });
    } else {
      // Merge sizes. If the two entries have different native tokens we
      // keep the first (YES takes priority for labeling since it's the
      // book's primary token). This shouldn't normally happen but guards
      // against stale-order overlap.
      map.set(displayPrice, {
        size: existing.size + size,
        nativeToken: existing.nativeToken,
        nativePrice: existing.nativePrice,
      });
    }
  };

  for (const o of openOrders) {
    if (o.tokenId === yesTokenId) {
      if (o.side === "BUY") pushEntry(ourBids, o.price, o.sizeRemaining, "YES", o.price);
      else                  pushEntry(ourAsks, o.price, o.sizeRemaining, "YES", o.price);
    } else if (o.tokenId === noTokenId) {
      const flipped = snap(1 - o.price);
      if (o.side === "BUY") pushEntry(ourAsks, flipped, o.sizeRemaining, "NO", o.price);
      else                  pushEntry(ourBids, flipped, o.sizeRemaining, "NO", o.price);
    }
  }

  // ── Build display level sets ───────────────────────────────────
  // Start with the top-N book levels, then inject any of our order
  // prices not already in that slice. Guarantees our orders always show.
  function buildDisplayLevels(
    bookLevels: BookLevel[],
    ourEntries: Map<number, OurEntry>,
    sortDesc: boolean,
  ): BookLevel[] {
    const top = bookLevels.slice(0, MAX_LEVELS);
    const topPrices = new Set(top.map((l) => l.price));
    for (const [price, entry] of ourEntries) {
      if (!topPrices.has(price)) {
        const bookLevel = bookLevels.find((l) => l.price === price);
        top.push(bookLevel ?? { price, size: entry.size });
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
  //
  // Prefer the live-book midpoint (computed from the WS feed every
  // book change) over the `midpoint` prop. The prop ultimately resolves
  // to `market_runtime_state.midpoint`, which the bot only persists
  // when SNAPSHOT_TRIGGERS fires — and `midpoint:updated` is NOT in
  // that trigger set. The DB value is therefore frozen at whatever
  // mid was during the last fill / dump / phase change for this
  // market, which on a slow-moving market can be hours stale and
  // mis-render the reward-zone bounds (e.g. drawing the zone around
  // a mid of 0.805 when the live book is sitting at 0.775).
  //
  // The live-book derived mid here is identical to what the bot uses
  // internally for shield-walk and placement decisions, so the
  // cockpit's zone visualisation now matches Polymarket's actual
  // reward zone tick-for-tick. The DB-derived `midpoint` only kicks
  // in as a last-ditch fallback (e.g. WS reconnecting and live book
  // momentarily empty).
  const liveMid =
    liveBook.bids.length > 0 && liveBook.asks.length > 0
      ? (liveBook.bids[0]!.price + liveBook.asks[0]!.price) / 2
      : null;
  const mid = liveMid ?? midpoint ?? 0.5;
  const v = rewardsMaxSpread;
  const zoneLo = mid - v;
  const zoneHi = mid + v;

  // ── USDC formatter (compact, no cents needed for book display) ──
  function fmtBookUsdc(n: number): string {
    if (n >= 1_000) {
      const k = n / 1000;
      return `$${k % 1 === 0 ? k.toFixed(0) : k.toFixed(1)}k`;
    }
    return `$${n.toFixed(0)}`;
  }

  // ── Row renderer ───────────────────────────────────────────────
  function LevelRow({
    level,
    side,
    isZoneEdge = false,
  }: {
    level: LevelWithCum;
    side: "bid" | "ask";
    /**
     * True when this row crosses the reward-zone boundary relative to the
     * previously-rendered level on the same side. Adds a thin amber accent
     * line so the operator can see at a glance where the reward zone ends —
     * cheaper than a separate boundary row and survives the divide-y
     * default. Computed in the parent ladder loop where row order is known.
     */
    isZoneEdge?: boolean;
  }): React.JSX.Element {
    const ourEntry = side === "bid" ? ourBids.get(level.price) : ourAsks.get(level.price);
    const isOurBid = side === "bid" && ourEntry !== undefined;
    const isOurAsk = side === "ask" && ourEntry !== undefined;
    const isOurs   = isOurBid || isOurAsk;
    const ourSize  = ourEntry?.size ?? 0;
    // Native token of our order at this level — "YES" for YES BUY/SELL
    // placed directly, "NO" for NO BUY/SELL shown here via the merged-book
    // complement. Surfacing it helps the operator recognise that e.g. "our
    // ask at 48¢" is really their BUY NO at 52¢.
    const nativeToken = ourEntry?.nativeToken;
    const nativePrice = ourEntry?.nativePrice;
    const inZone   = level.price > zoneLo && level.price < zoneHi;
    // Bar width represents cumulative depth from mid to this price level
    const barPct   = Math.round((level.cumulative / maxCum) * 100);

    return (
      <div
        className={cn(
          "relative flex items-center gap-1.5 pl-4 pr-4 py-1 text-xs font-mono overflow-hidden",
          isOurBid && "bg-emerald-50 dark:bg-emerald-950/40",
          isOurAsk && "bg-rose-50 dark:bg-rose-950/40",
          !isOurs && "hover:bg-secondary/60",
          // Zone-edge accent: the row that crosses the reward-zone boundary
          // gets a thin amber top-border. Subtle enough to not crowd the
          // book, distinct enough that the operator can spot the edge of
          // the rewards-eligible price band without counting orange dots.
          isZoneEdge && "border-t border-amber-400/70 dark:border-amber-500/60",
        )}
      >
        {/* Cumulative depth bar — starts after the 3px accent border */}
        <div
          className={cn(
            "absolute inset-y-0 left-[3px] opacity-[0.13]",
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

        {/* "ours X" badge — on mobile drop the $ value to save horizontal space.
            YES BUY and NO BUY render identically on the merged-book view;
            the hover tooltip exposes the native-token + native-price for
            NO orders so the operator can still map a displayed ask-side
            level back to the BUY NO they actually signed.
            $ value uses the order's NATIVE price (= real capital committed).
            For a NO BUY at NO $0.68 displayed as YES ask $0.32, the real
            capital deployed is 7 × $0.68 = $4.76 — but the cumulative
            depth shown for the same level uses the YES price (level.price ×
            tokens), so the two USDC values on this row are in DIFFERENT
            units. Labelling the order's value with 'cap' makes the unit
            mismatch visible: 'ours 7 · $5 cap' (real capital, native-leg
            USDC) next to '2.7k · $858' (level cumulative, YES USDC). */}
        {isOurs && (
          <span
            className={cn(
              "relative z-10 shrink-0 text-xs font-semibold px-1.5 py-px rounded-sm",
              isOurBid
                ? "bg-emerald-100 text-emerald-700 dark:bg-emerald-500/20 dark:text-emerald-300"
                : "bg-rose-100 text-rose-700 dark:bg-rose-500/20 dark:text-rose-300",
            )}
            title={
              nativeToken === "NO" && nativePrice !== undefined
                ? `Native order: BUY NO @ ${fmtCents(nativePrice)} (rendered here as YES ${side} via merged-book complement). $ shown is real capital committed (native-leg USDC).`
                : "Real capital committed (size × placement price)."
            }
          >
            ours&nbsp;{fmtTokenSize(ourSize)}
            <span className="hidden sm:inline">
              &nbsp;<span className="opacity-50 font-normal text-[10px]">·</span>&nbsp;
              <span className="opacity-75 font-normal">{fmtBookUsdc(ourSize * (nativePrice ?? level.price))}</span>
              <span className="opacity-50 font-normal text-[10px] ml-0.5">cap</span>
            </span>
          </span>
        )}

        {/* reward zone dot — shown whenever the price is in the reward zone,
            INCLUDING rows where we have an order, so you can confirm eligibility */}
        <span className="relative z-10 shrink-0 w-3 text-center text-xs text-amber-500">
          {inZone ? "●" : ""}
        </span>

        {/*
          Per-level size + cumulative-from-best USDC. Matches Polymarket's
          UI convention: the size on the left is THIS LEVEL only (what
          users instinctively read next to a price), the dollar value on
          the right is the running total walked from best to this level
          (the at-a-glance answer to 'how much queue protection do I have
          if an aggressor walks the book?'). Mobile drops the cumulative
          \$ to save horizontal space — per-level size alone gives the
          operator a sense of book shape without overflow.
          The bar behind the row still encodes cumulative depth, so the
          USDC label and the bar agree on what 'this far through the book'
          means even when the displayed size is per-level.
        */}
        <span className="relative z-10 shrink-0 text-sm text-right text-muted-foreground tabular-nums whitespace-nowrap">
          {fmtTokenSize(level.size)}
          <span className="hidden sm:inline">
            <span className="opacity-40 mx-0.5">·</span>
            <span
              className="opacity-75"
              title="Cumulative USDC walked from best price to this level — matches the bar width behind the row."
            >
              {fmtBookUsdc(level.cumulativeUsdc)}
            </span>
          </span>
        </span>
      </div>
    );
  }

  return (
    <div className="rounded-md border border-border overflow-hidden text-sm">
      {/* Header — pl-7 = pl-4 row padding + w-3 dot, aligns PRICE with price text below */}
      <div className="flex items-center justify-between pl-7 pr-4 py-1 bg-secondary/70 text-xs text-muted-foreground font-medium">
        <span>PRICE</span>
        <span>SIZE<span className="hidden sm:inline"> / $</span></span>
      </div>

      {/*
        Asks — reversed so best ask (lowest) is closest to mid.
        Bars grow upward: bottom row has smallest bar (best ask only),
        top row has the largest (all ask levels summed).

        Zone-edge detection: walking top-to-bottom (highest price → mid)
        the first row whose price crosses INTO the reward zone gets a
        thin amber top-border via isZoneEdge. That visually marks where
        ask-side rewards start — every level below it (toward mid) is
        rewards-eligible.
      */}
      <div className="divide-y divide-border/50">
        {(() => {
          const reversedAsks = [...asks].reverse();
          return reversedAsks.map((level, i) => {
            const inZone = level.price > zoneLo && level.price < zoneHi;
            const prev = i > 0 ? reversedAsks[i - 1] : undefined;
            const prevInZone = prev !== undefined && prev.price > zoneLo && prev.price < zoneHi;
            const isZoneEdge = i > 0 && inZone !== prevInZone;
            return (
              <LevelRow
                key={`ask-${level.price.toString()}`}
                level={level}
                side="ask"
                isZoneEdge={isZoneEdge}
              />
            );
          });
        })()}
      </div>

      {/*
        Midpoint separator — also surfaces per-leg queue-ahead so the
        operator can see at a glance how much FIFO protection each
        BUY leg actually has.
        - 'y $X' = USDC queued ahead of our YES BUY, in YES USDC (matches
          the level cumulative shown above on the bid side).
        - 'n $X' = USDC queued ahead of our NO BUY, in NO USDC (the
          unit the bot's NO-leg shield is measured in).
        Mobile: wrap is allowed so the per-leg pair drops to a second
        line on narrow screens; the 'zone ±' badge always sticks to the
        right via ml-auto.
      */}
      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 pl-7 pr-4 py-[3px] bg-secondary/50 border-y border-border">
        <span className="text-xs text-muted-foreground font-medium">mid</span>
        <span className="font-mono text-xs font-semibold">{fmtCents(mid)}</span>
        {(queueAheadUsdc > 0 || noQueueAheadUsdc > 0) && (
          <span
            className="text-xs font-mono text-cyan-600 dark:text-cyan-400 inline-flex items-baseline gap-0.5"
            title={
              "USDC queued ahead of each BUY leg at its shielded placement tick — " +
              "the actual FIFO protection. yes leg in YES USDC, no leg in NO USDC " +
              "(each compared against its own per-leg shield)."
            }
          >
            <span className="text-[10px] opacity-60">y</span>
            <span>{fmtBookUsdc(queueAheadUsdc)}</span>
            <span className="opacity-40">·</span>
            <span className="text-[10px] opacity-60">n</span>
            <span>{fmtBookUsdc(noQueueAheadUsdc)}</span>
            <span className="ml-0.5 opacity-75">ahead</span>
          </span>
        )}
        <span className="text-xs text-amber-500 ml-auto">zone ±{fmtPct(v)}</span>
      </div>

      {/*
        Bids — best bid at top, bars grow downward as liquidity accumulates.

        Zone-edge detection: walking top-to-bottom (mid → lowest price)
        the first row whose price crosses OUT of the reward zone gets a
        thin amber top-border. Every level above it is rewards-eligible.
      */}
      <div className="divide-y divide-border/50">
        {bids.map((level, i) => {
          const inZone = level.price > zoneLo && level.price < zoneHi;
          const prev = i > 0 ? bids[i - 1] : undefined;
          const prevInZone = prev !== undefined && prev.price > zoneLo && prev.price < zoneHi;
          const isZoneEdge = i > 0 && inZone !== prevInZone;
          return (
            <LevelRow
              key={`bid-${level.price.toString()}`}
              level={level}
              side="bid"
              isZoneEdge={isZoneEdge}
            />
          );
        })}
      </div>

      {/*
        Legend. The 'bid' and 'ask' entries get an outcome-name suffix
        when the market has non-binary outcomes (negRisk match markets
        with player/team names) — useful in match markets where a
        glance at 'our bid · Ghibaudo' / 'our ask · Nedic' answers
        'which side am I quoting on which player?' instantly. Hidden
        on mobile to save horizontal space and for binary markets where
        the suffix would just duplicate 'Yes'/'No'.
      */}
      <div className="flex items-center gap-2 pl-7 pr-4 py-1 bg-secondary/30 text-xs text-muted-foreground border-t border-border">
        <span className="flex items-center gap-1 shrink-0">
          <span className="w-[7px] h-[7px] rounded-full bg-emerald-400 inline-block" />
          <span className="hidden sm:inline">our </span>bid
          {outcomeYes !== null && outcomeYes.toLowerCase() !== "yes" && (
            <span className="hidden sm:inline opacity-75">· {outcomeYes}</span>
          )}
        </span>
        <span className="flex items-center gap-1 shrink-0">
          <span className="w-[7px] h-[7px] rounded-full bg-rose-400 inline-block" />
          <span className="hidden sm:inline">our </span>ask
          {outcomeNo !== null && outcomeNo.toLowerCase() !== "no" && (
            <span className="hidden sm:inline opacity-75">· {outcomeNo}</span>
          )}
        </span>
        <span className="flex items-center gap-1 shrink-0">
          <span className="text-amber-500">●</span>
          <span className="hidden sm:inline">reward </span>zone
        </span>
        {/*
          Right-side legend: clarifies which number is which on the data
          column. 'size · cum$' = per-level token size on the left,
          cumulative-from-best USDC on the right. Mobile drops the '·
          cum$' part since the cumulative \$ column is hidden on narrow
          screens (the per-level size is what actually shows there).
        */}
        <span className="ml-auto italic shrink-0">
          size<span className="hidden sm:inline"> · cum$</span>
        </span>
      </div>
    </div>
  );
}



// ─── Activity Panel ───────────────────────────────────────────────

function ActivityPanel({
  trades,
  shieldUsdc,
  queueAheadUsdc,
  bidVol24h,
}: {
  trades: MarketTrade[];
  shieldUsdc: number;
  queueAheadUsdc: number;
  bidVol24h: number;
}): React.JSX.Element {
  const notionals = trades.map((t) => t.size * t.price);
  // Scale bars against queue-ahead: what % of our actual FIFO protection does this trade eat?
  // Falls back to shieldUsdc (the threshold) when queueAheadUsdc is unavailable.
  const scaleMax = queueAheadUsdc > 0 ? queueAheadUsdc
    : shieldUsdc > 0 ? shieldUsdc
    : Math.max(...notionals, 1);
  const totalNotional = notionals.reduce((s, n) => s + n, 0);
  const buyCount = trades.filter((t) => t.side === "BUY").length;
  const sellCount = trades.length - buyCount;
  const maxNotional = notionals.length > 0 ? Math.max(...notionals) : 0;
  // maxPct: largest single trade as % of the queue ahead (= 1 fill-worth)
  const maxPct = scaleMax > 0 ? (maxNotional / scaleMax) * 100 : 0;

  function fmtNotional(n: number): string {
    return n < 1 ? `${(n * 100).toFixed(0)}¢` : fmtUsdc(n);
  }

  const fillRate = queueAheadUsdc > 0 ? bidVol24h / 12 / queueAheadUsdc : null;
  const fillRateStr = fillRate === null ? null
    : fillRate < 0.1 ? "<0.1"
    : fillRate < 10 ? fillRate.toFixed(1)
    : fillRate.toFixed(0);

  return (
    <div className="flex flex-col gap-2 min-h-0">
      {/* ── Header row: label · buys/sells ───────────────────────── */}
      {/* Hide "Market activity" label on mobile — the toggle button above already shows it */}
      <div className="flex items-center justify-between">
        <span className="hidden md:block text-xs font-medium text-muted-foreground uppercase tracking-wide shrink-0">
          Market activity
        </span>
        <div className="flex items-center gap-1.5 text-xs font-mono">
          <span className={cn("font-semibold", buyCount > 0 ? "text-emerald-500" : "text-muted-foreground")}>
            {buyCount} buys
          </span>
          <span className="text-border">·</span>
          <span className={cn("font-semibold", sellCount > 0 ? "text-rose-500" : "text-muted-foreground")}>
            {sellCount} sells
          </span>
        </div>
      </div>

      {/* ── Stats row: traded · bid/24h · fill rate ───────────────── */}
      <div className="flex items-center gap-1.5 text-xs font-mono text-muted-foreground">
        <span className="text-foreground font-semibold">{fmtNotional(totalNotional)}</span>
        <span>traded</span>
        <span className="text-border">·</span>
        <span className="text-foreground font-medium">${fmtTokenSize(bidVol24h)}</span>
        <span>bid/24h</span>
        {fillRateStr !== null && (
          <>
            <span className="text-border">·</span>
            <span
              className={cn(
                "font-semibold",
                fillRate! >= 2 ? "text-rose-500"
                  : fillRate! >= 0.5 ? "text-amber-500"
                  : "text-emerald-600 dark:text-emerald-400",
              )}
              title="Estimated queue-eats per hour: (bid vol / 24h) ÷ queue ahead"
            >
              {fillRateStr}×/hr
            </span>
          </>
        )}
      </div>

      {/* Trade list */}
      <div className="flex-1 overflow-y-auto divide-y divide-border/50 min-h-0">
        {trades.length === 0 ? (
          <p className="text-xs text-muted-foreground py-2">No recent trades</p>
        ) : (
          trades.map((t) => {
            const isBuy = t.side === "BUY";
            const notional = t.size * t.price;
            const barPct = Math.min(100, Math.round((notional / scaleMax) * 100));
            // Red bar: trade alone would eat our entire queue protection
            const dangerousTrade = scaleMax > 0 && notional >= scaleMax;
            return (
              <div key={t.id} className="flex items-center gap-1.5 py-1 text-sm font-mono">
                <span className={cn("shrink-0 font-semibold w-8 text-center", isBuy ? "text-emerald-500" : "text-rose-500")}>
                  {isBuy ? "Buy" : "Sell"}
                </span>
                <span className="w-10 shrink-0">{fmtCents(t.price)}</span>
                <div className="flex-1 h-1.5 bg-secondary rounded-full overflow-hidden">
                  <div
                    className={cn("h-full rounded-full", dangerousTrade ? "bg-rose-500" : isBuy ? "bg-emerald-400" : "bg-rose-400")}
                    style={{ width: `${barPct.toString()}%` }}
                  />
                </div>
                <span className={cn("w-14 text-right shrink-0", dangerousTrade ? "text-rose-500 font-semibold" : "text-muted-foreground")}>
                  {fmtNotional(notional)}
                </span>
                <span className="text-muted-foreground shrink-0 w-16 text-right whitespace-nowrap">
                  {fmtRelTime(t.timestamp)}
                </span>
              </div>
            );
          })
        )}
      </div>

      {/* Footer: scale reference */}
      <div className="flex items-center justify-between text-xs text-muted-foreground pt-0.5 border-t border-border/40">
        <span>bar width = % of {queueAheadUsdc > 0 ? "queue ahead" : "shield"}</span>
        <span className="font-mono">{maxPct > 0 ? `peak ${maxPct.toFixed(0)}%` : "no trades"}</span>
      </div>
    </div>
  );
}

// ─── Unwind Card ──────────────────────────────────────────────────
//
// Variant of MarketCard for markets in the FILL_TRIPPED → unwind state.
// Reuses the depth ladder from MarketCard (which already highlights our
// resting orders, so the passive ASK shows up there automatically) and
// swaps the rewards block for an unwind-status panel:
//
//   • Countdown to force-FAK (prominent, colour-shifts as it ticks down)
//   • Open position (size × avgFillPrice, unrealized P&L at mid)
//   • Passive ASK detail + distance to best ask
//   • Recent dumps w/ polygonscan tx links
//
// The countdown ticks client-side from eventStart − preEventFakBufferMs
// (matches the bot's escalation clock in unwind-engine.ts — `now −
// firstFilledAt ≥ timeoutMs`). postedAt is shown only as a cosmetic subtext
// because cancel+repost resets it but does NOT reset the bot's timer.

/**
 * Format an ms duration as "Nd Hh" / "Nh Mm" / "Mm Ss" / "Ss". Negative → "Now".
 *
 * Long-dated futures markets (e.g. season-winner condition_ids that resolve in
 * October from a May restart) put the force-FAK timer thousands of hours out
 * — "3800h 26m" is unreadable. Switch to days when ≥ 24h so the eye can pick
 * up the magnitude immediately. Sub-day countdowns keep the original
 * hour/minute/second precision since those readers care about the next
 * tick.
 */
function fmtDurationMs(ms: number): string {
  if (ms <= 0) return "Now";
  const secs = Math.floor(ms / 1_000);
  const mins = Math.floor(secs / 60);
  const hours = Math.floor(mins / 60);
  const days = Math.floor(hours / 24);
  if (days > 0) return `${days.toString()}d ${(hours % 24).toString()}h`;
  if (hours > 0) return `${hours.toString()}h ${(mins % 60).toString()}m`;
  if (mins > 0) return `${mins.toString()}m ${(secs % 60).toString()}s`;
  return `${secs.toString()}s`;
}

/** Hook that returns the current time in ms, ticking every `intervalMs`. */
function useNowMs(intervalMs = 1_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => { setNow(Date.now()); }, intervalMs);
    return () => { clearInterval(t); };
  }, [intervalMs]);
  return now;
}

/**
 * Walk the bid book top-down, accumulating (size × price) until the requested
 * token count is matched. Mirrors how a FAK SELL actually clears on Polymarket
 * — the best bid is consumed first, then the next-best, etc. Returns the
 * volume-weighted avg clearing price and whether the displayed book was deep
 * enough to fully absorb the position.
 *
 * Used on the unwinding card's "FAK now" scenario: the previous naïve
 * implementation used `bestBid × size`, which dramatically under-estimated
 * the cost whenever the top of the book was thinner than the position.
 */
function walkBidsForSize(
  bids: ReadonlyArray<{ price: number; size: number }>,
  size: number,
): { avgPrice: number; matchedSize: number; allFilled: boolean; worstPrice: number } {
  let remaining = size;
  let usdc = 0;
  let matched = 0;
  let worstPrice = bids[0]?.price ?? 0;
  for (const bid of bids) {
    if (remaining <= 0) break;
    const take = Math.min(bid.size, remaining);
    usdc += take * bid.price;
    matched += take;
    worstPrice = bid.price;
    remaining -= take;
  }
  if (matched === 0) {
    return { avgPrice: 0, matchedSize: 0, allFilled: false, worstPrice: 0 };
  }
  return {
    avgPrice: usdc / matched,
    matchedSize: matched,
    allFilled: matched >= size - 1e-9,
    worstPrice,
  };
}

/**
 * One row in the unwinding card's scenario table: a label on the left, a
 * "$X (±Y%)" pair on the right. Colour tracks the sign of the P&L.
 * Used for PnL @ Mid, Passive @ X, and FAK sweep.
 */
function ScenarioRow({
  label,
  pnlUsdc,
  pnlPct,
  sub,
  emptyText = "—",
}: {
  label: React.ReactNode;
  pnlUsdc: number | null;
  pnlPct?: number | null;
  sub?: string;
  emptyText?: string;
}): React.JSX.Element {
  const colour =
    pnlUsdc === null ? "text-muted-foreground"
    : pnlUsdc >= 0   ? "text-emerald-600 dark:text-emerald-400"
                     : "text-rose-600 dark:text-rose-400";
  // fmtUsdc(...) strips the sign via Math.abs, so we prefix manually to keep
  // negatives visible as "−$16.00 (−5.13%)" — colour alone isn't enough on
  // accessibility-first renderers and doesn't print well to PDF.
  const renderPair = (usdc: number, pct: number | null | undefined): string => {
    const s = usdc >= 0 ? "+" : "−";
    const dollars = `${s}${fmtUsdc(Math.abs(usdc))}`;
    if (pct === null || pct === undefined) return dollars;
    const pctStr = `${pct >= 0 ? "+" : "−"}${Math.abs(pct * 100).toFixed(2)}%`;
    return `${dollars} (${pctStr})`;
  };
  return (
    <div>
      <div className="flex items-center justify-between">
        <div className="text-muted-foreground">{label}</div>
        <div className={cn("font-semibold tabular-nums", colour)}>
          {pnlUsdc === null ? emptyText : renderPair(pnlUsdc, pnlPct)}
        </div>
      </div>
      {sub !== undefined && (
        <div className="text-[10px] text-muted-foreground pl-2">{sub}</div>
      )}
    </div>
  );
}

function UnwindCard({
  row,
  preEventFakBufferMs,
  fallbackAbsoluteTimeoutMs,
  stopLossThreshold,
}: {
  row: UnwindRow;
  preEventFakBufferMs: number;
  fallbackAbsoluteTimeoutMs: number;
  stopLossThreshold: number;
}): React.JSX.Element {
  const {
    config,
    state,
    liveBook,
    openOrders,
    openPosition,
    passiveAsk,
    recentDumps,
  } = row;

  const now = useNowMs(1_000);
  // Countdown target: earliest of (eventStart − buffer) and a fallback
  // absolute cap from firstFilledAt. Mirrors the bot's trigger logic — a
  // position opened already inside the pre-event window shows near-zero
  // remaining immediately; a long-dated position counts down to the buffer
  // boundary rather than a stale 90-minute budget.
  //
  // When the market has no eventStartTime we fall back to
  // `firstFilledAt + fallbackAbsoluteTimeoutMs` (24h default) — the SAME
  // cap the bot's unwind engine uses in that branch. Earlier this code
  // re-used `preEventFakBufferMs` (2–4h) here, which under-counted the
  // bot's actual escalation window by 20+ hours: a market filled an hour
  // ago with no eventStart would display "FAK in 30m" while the bot was
  // really waiting another 23h. The two values must mirror the bot, not
  // be reused interchangeably.
  const firstFilledMs = new Date(openPosition.firstFilledAt).getTime();
  const elapsedMs = now - firstFilledMs;
  const eventStartIso = config.eventStartTime;
  const eventStartMs =
    eventStartIso !== null && eventStartIso !== undefined
      ? new Date(eventStartIso).getTime()
      : null;
  const preEventTriggerMs =
    eventStartMs !== null && Number.isFinite(eventStartMs)
      ? eventStartMs - preEventFakBufferMs
      : firstFilledMs + fallbackAbsoluteTimeoutMs;
  const rawRemainingMs = preEventTriggerMs - now;
  // Clamp negative values to 0 for display — the bot fires on the next tick
  // regardless, so showing "−3m 14s" just confuses operators. The `tone`
  // and `stopLossTripped` warnings still reflect the imminent-FAK state.
  const remainingMs = Math.max(0, rawRemainingMs);

  // Progress: 0 when the position was first filled, 1 when trigger fires.
  const totalWindowMs = preEventTriggerMs - firstFilledMs;
  const progress =
    totalWindowMs > 0
      ? Math.min(1, Math.max(0, elapsedMs / totalWindowMs))
      : null;

  // Colour tone driven by time remaining ONLY. The earlier rule also
  // forced "imminent" when `passiveAsk === null`, on the (incorrect)
  // assumption that a missing ASK meant FAK would fire on the next tick.
  // It doesn't: the unwind engine escalates to Phase-2 only on
  // `panic || timedOut || escalatedByEvent || subMinimumForceFak` — a
  // transiently-missing ASK (just-filled position before the engine's
  // first tick, mid-repost cycle, post-error retry) just gets re-posted.
  // Painting hours-away countdowns red over that transient state was
  // misleading; the time-budget is the real signal.
  const tone: "ok" | "warn" | "urgent" | "imminent" =
    remainingMs < 5 * 60 * 1_000 ? "imminent"
    : remainingMs < 15 * 60 * 1_000 ? "urgent"
    : remainingMs < 30 * 60 * 1_000 ? "warn"
    : "ok";

  // Live book first, runtime state as a fallback. data-feed-engine stops
  // subscribing to FILL_TRIPPED markets, so state.midpoint is frozen from
  // just before the trip and "PnL @ mid" would otherwise be hours stale.
  const liveBestBid = liveBook?.bids[0]?.price ?? null;
  const liveBestAsk = liveBook?.asks[0]?.price ?? null;
  const liveMidpoint =
    liveBestBid !== null && liveBestAsk !== null
      ? (liveBestBid + liveBestAsk) / 2
      : null;
  const midpoint = liveMidpoint ?? state?.midpoint ?? null;
  const unrealizedPnlAtMid =
    midpoint !== null
      ? (midpoint - openPosition.avgFillPrice) * openPosition.size
      : null;
  const unrealizedPnlAtMidPct =
    midpoint !== null && openPosition.avgFillPrice > 0
      ? (midpoint - openPosition.avgFillPrice) / openPosition.avgFillPrice
      : null;

  // ── P&L scenarios ────────────────────────────────────────────────
  //
  // "Passive" — what we'd realize if the currently-resting ASK fills organically.
  // "FAK sweep" — what we'd realize if we FAK'd right now, walking the live bid
  //    book top-down until our full position is matched (or the book exhausts).
  //
  // Taker fees are not subtracted: the maker rebate program pays back
  // ~20–25% of maker notional, which on net dwarfs the 0.03–0.072% × p(1−p)
  // per-FAK taker cost.
  const passivePriceIfFilled = passiveAsk?.price ?? null;
  const passivePnlUsdc =
    passivePriceIfFilled !== null && openPosition.avgFillPrice > 0
      ? (passivePriceIfFilled - openPosition.avgFillPrice) * openPosition.size
      : null;
  const passivePnlPct =
    passivePriceIfFilled !== null && openPosition.avgFillPrice > 0
      ? (passivePriceIfFilled - openPosition.avgFillPrice) / openPosition.avgFillPrice
      : null;

  const fakWalk =
    liveBook !== null && liveBook.bids.length > 0
      ? walkBidsForSize(liveBook.bids, openPosition.size)
      : null;
  const fakAvgPrice = fakWalk !== null && fakWalk.matchedSize > 0 ? fakWalk.avgPrice : null;
  // Realized $ cost and % — use the matched portion only. If the book can't
  // fully absorb our size, the remainder stays open (next tick retries),
  // so computing cost on `matchedSize` reflects the actual realized leg.
  const fakPnlUsdc =
    fakWalk !== null && fakAvgPrice !== null
      ? (fakAvgPrice - openPosition.avgFillPrice) * fakWalk.matchedSize
      : null;
  const fakPnlPct =
    fakAvgPrice !== null && openPosition.avgFillPrice > 0
      ? (fakAvgPrice - openPosition.avgFillPrice) / openPosition.avgFillPrice
      : null;

  // Stop-loss trigger — mirrors the bot's `computePanicTrigger` logic so
  // the UI warning fires at exactly the same moment the engine will escalate.
  // Taker fees are intentionally NOT folded in (see the pure helper's docs):
  // maker rebates net them out on our LP flow, so both bot and UI compare
  // raw bestBid against the floor.
  const stopLossFloor = openPosition.avgFillPrice * (1 - stopLossThreshold);
  const stopLossTripped =
    liveBestBid !== null && liveBestBid < stopLossFloor;

  return (
    <Card className="transition-all border-2 border-amber-400/80 dark:border-amber-600/60">
      {/* ── Header ─────────────────────────────────────────── */}
      <CardHeader className="pb-3">
        <div className="flex items-start justify-between gap-2">
          <CardTitle className="text-base leading-tight line-clamp-2">
            <MarketTitleLink title={config.title} eventSlug={config.eventSlug} />
          </CardTitle>
          <div className="flex items-center gap-1.5 shrink-0">
            {config.eventStartTime !== null && (
              <span className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium bg-amber-100 text-amber-700 dark:bg-amber-500/20 dark:text-amber-400">
                <Clock className="h-3 w-3 shrink-0" />
                {fmtCountdown(config.eventStartTime)}
              </span>
            )}
            <Badge variant="warning" className="text-xs">Unwinding</Badge>
          </div>
        </div>
      </CardHeader>

      {/* ── Body ───────────────────────────────────────────── */}
      <CardContent className="pt-0 space-y-4">

        {/* ── Countdown + position row ────────────────────── */}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">

          {/* Countdown */}
          <div
            className={cn(
              "rounded-md border px-4 py-3",
              tone === "imminent" && "bg-rose-50 dark:bg-rose-950/30 border-rose-300 dark:border-rose-800",
              tone === "urgent"   && "bg-amber-50 dark:bg-amber-950/30 border-amber-300 dark:border-amber-800",
              tone === "warn"     && "bg-amber-50/60 dark:bg-amber-950/20 border-amber-200 dark:border-amber-900",
              tone === "ok"       && "bg-card border-border",
            )}
          >
            <div className="flex items-center gap-1.5 text-xs font-medium uppercase tracking-wide text-muted-foreground">
              <Timer className="h-3 w-3" />
              <span>Force-FAK in</span>
            </div>
            <div
              className={cn(
                "mt-1 text-3xl font-bold tabular-nums tracking-tight",
                tone === "imminent" && "text-rose-600 dark:text-rose-400",
                tone === "urgent"   && "text-amber-600 dark:text-amber-400",
                tone === "warn"     && "text-amber-700 dark:text-amber-500",
                // "ok" = ≥ 30m of runway. Use the same emerald the progress
                // bar fills to so the safe state reads as obviously safe at
                // a glance (instead of theme-default text which can look
                // alarming on a dark background sitting next to red labels).
                tone === "ok"       && "text-emerald-700 dark:text-emerald-400",
              )}
            >
              {fmtDurationMs(remainingMs)}
            </div>
            {/* Progress bar */}
            {progress !== null && (
              <div className="mt-2 h-1.5 rounded-full bg-muted overflow-hidden">
                <div
                  className={cn(
                    "h-full transition-all duration-500",
                    tone === "imminent" ? "bg-rose-500" :
                    tone === "urgent"   ? "bg-amber-500" :
                    tone === "warn"     ? "bg-amber-400" :
                                          "bg-emerald-500",
                  )}
                  style={{ width: `${(progress * 100).toFixed(1)}%` }}
                />
              </div>
            )}
            {/* Phase-2 status hints — only the stop-loss case earns a line.
                "no passive ASK live" was previously surfaced here too but
                the same fact is already obvious from the Passive row in
                the position panel (shows "—") and the empty depth ladder,
                so the redundant line just added noise. */}
            {stopLossTripped && (
              <div className="mt-2 text-xs text-rose-600 dark:text-rose-400">
                Stop-loss tripped — best bid{" "}
                <span className="font-mono">{fmtCents(liveBestBid ?? 0)}</span>{" "}
                &lt; floor{" "}
                <span className="font-mono">{fmtCents(stopLossFloor)}</span>{" "}
                ({(stopLossThreshold * 100).toFixed(1)}% threshold).{" "}
                {/* Bot retries a FAK every tick at the safety floor
                    (fillPrice × (1 − stopLossThreshold − maxDumpSlippage)).
                    If no bid clears the floor, the FAK fills 0 and we try
                    again next tick. The earlier "passive at zone edge"
                    fallback was retired because it could fill far below
                    the safety floor in flash crashes. */}
                FAK fires when book lifts above safety floor.
              </div>
            )}
            <div className="mt-1.5 text-xs text-muted-foreground">
              Filled {fmtRelTime(openPosition.firstFilledAt)}
              {passiveAsk?.postedAt && (
                <> · Re-posted {fmtRelTime(passiveAsk.postedAt)}</>
              )}
            </div>
          </div>

          {/* Position */}
          <div className="rounded-md border border-border bg-card px-4 py-3">
            <div className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
              Position
            </div>
            <div className="mt-1 text-2xl font-bold tabular-nums">
              {fmtTokenSize(openPosition.size)}
              <span className="ml-1 text-sm font-normal text-muted-foreground">
                {openPosition.side}
              </span>
            </div>
            <div className="mt-0.5 text-xs text-muted-foreground">
              Avg entry{" "}
              <span className="font-mono text-foreground">
                {fmtCents(openPosition.avgFillPrice)}
              </span>
              {" · "}
              {/* Cost basis — what we paid in USDC for the full position. */}
              <span className="font-mono text-foreground">
                {fmtUsdc(openPosition.avgFillPrice * openPosition.size)}
              </span>
            </div>

            {/* ── Unified scenario table ─────────────────────
              Three rows, each pairing a label (with the relevant price)
              with a $ + % cell. Rows are consistent in format so the
              operator's eye jumps between them cleanly.

                • PnL @ Mid — unrealized mark-to-market
                • Passive @ X¢ — what we'd realize if the resting ASK fills
                • FAK avg Y¢ — what we'd realize if we FAK'd right now,
                  walking the bid book for the full position size. The
                  "FAK avg" is the volume-weighted clearing price, NOT
                  just bestBid — thin top-of-book levels that can't absorb
                  the position drag the average down substantially.
            */}
            <div className="mt-3 border-t border-border pt-2 space-y-1 text-xs">
              <ScenarioRow
                label={
                  midpoint !== null
                    ? <>PnL @ Mid <span className="font-mono text-foreground">{fmtCents(midpoint)}</span></>
                    : "PnL @ Mid"
                }
                pnlUsdc={unrealizedPnlAtMid}
                pnlPct={unrealizedPnlAtMidPct}
              />
              <ScenarioRow
                label={
                  passiveAsk !== null
                    ? <>Passive @ <span className="font-mono text-foreground">{fmtCents(passiveAsk.price)}</span></>
                    : "Passive"
                }
                pnlUsdc={passivePnlUsdc}
                pnlPct={passivePnlPct}
                emptyText="—"
              />
              <ScenarioRow
                label={
                  fakAvgPrice !== null
                    ? <>FAK avg @ <span className="font-mono text-foreground">{fmtCents(fakAvgPrice)}</span></>
                    : "FAK"
                }
                pnlUsdc={fakPnlUsdc}
                pnlPct={fakPnlPct}
                sub={
                  fakWalk !== null && !fakWalk.allFilled
                    ? `matched ${fmtTokenSize(fakWalk.matchedSize)} of ${fmtTokenSize(openPosition.size)} — book too thin`
                    : undefined
                }
              />
            </div>
          </div>
        </div>

        {/* ── Book + passive ASK + recent dumps ────────────── */}
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4 items-start">

          {/* LEFT — Depth ladder (our passive ASK is highlighted by DepthLadder) */}
          <div className="space-y-2">
            <DepthLadder
              liveBook={liveBook}
              openOrders={openOrders}
              // Render in the position's NATIVE token book — for a YES
              // position this is the YES side as before; for a NO position
              // the API swapped `liveBook` to the NO book and `tokenId` to
              // noTokenId. Pass the position's token as `yesTokenId` so
              // the ladder highlights our SELL on the ask side, and leave
              // the other slot empty so no lingering-order logic fires
              // (FILL_TRIPPED markets have no active BUYs anyway).
              yesTokenId={openPosition.tokenId}
              noTokenId=""
              midpoint={midpoint}
              rewardsMaxSpread={config.rewardsMaxSpread}
              // Unwinding cards don't have a "queue ahead" concept — that
              // metric is about FIFO protection of a resting BUY, which
              // doesn't apply here. Pass 0 to hide the "$Xk ahead" chip.
              queueAheadUsdc={0}
              noQueueAheadUsdc={0}
            />
          </div>

          {/* RIGHT — Recent dumps */}
          <div className="space-y-1.5">
            <p className="text-xs font-medium text-muted-foreground uppercase tracking-wide">
              Recent dumps
            </p>
            {recentDumps.length === 0 ? (
              <p className="text-xs text-muted-foreground py-2">
                No dumps yet — position still at original size.
              </p>
            ) : (
              <ul className="space-y-1">
                {recentDumps.map((d) => {
                  const tx = d.transactionHashes[0];
                  return (
                    <li
                      key={`${d.timestamp}-${d.dumpPrice}-${d.size}`}
                      className="flex items-center gap-2 text-xs tabular-nums"
                    >
                      <span className="text-muted-foreground w-[52px] shrink-0">
                        {fmtRelTime(d.timestamp)}
                      </span>
                      <span className="flex-1 truncate">
                        {fmtTokenSize(d.size)} @{" "}
                        <span className="font-mono">{fmtCents(d.dumpPrice)}</span>
                      </span>
                      <span className="text-rose-600 dark:text-rose-400 shrink-0">
                        −{fmtUsdc(d.spreadCost)}
                      </span>
                      {tx !== undefined && tx !== "" && (
                        <a
                          href={`https://polygonscan.com/tx/${tx}`}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="shrink-0 text-muted-foreground hover:text-foreground"
                          title={tx}
                        >
                          <ExternalLink className="h-3 w-3" />
                        </a>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </div>
      </CardContent>
    </Card>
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
    recentTrades,
    shieldUsdc,
    shieldUsdcNo,
    queueAheadUsdc,
    noQueueAheadUsdc,
    shieldYesIsFloor,
    shieldNoIsFloor,
  } = row;


  const isInitializing = state === null && liveBook === null;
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
  const _actualRatePerDay = earnings ? Number(earnings.ratePerDay) : 0;

  const [activityOpen, setActivityOpen] = useState(false);

  // Shield badge colour: largest recent trade as % of queue protection
  const tradeNotionals = recentTrades.map((t) => t.size * t.price);
  const shieldScaleMax = queueAheadUsdc > 0 ? queueAheadUsdc : shieldUsdc > 0 ? shieldUsdc : Math.max(...tradeNotionals, 1);
  const maxTradeNotional = tradeNotionals.length > 0 ? Math.max(...tradeNotionals) : 0;
  const shieldMaxPct = shieldScaleMax > 0 ? (maxTradeNotional / shieldScaleMax) * 100 : 0;

  return (
    <Card className="transition-all">

      {/* ── Header ─────────────────────────────────────────── */}
      {/* Layout splits to two rows on narrow viewports (sm:flex-row vs default
          flex-col) so the market title gets the full width on mobile and the
          badges wrap below it. On desktop (≥640px) the original side-by-side
          layout is preserved. */}
      <CardHeader className="pb-3">
        <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
          <CardTitle className="text-base leading-tight line-clamp-2">
            <MarketTitleLink title={config.title} eventSlug={config.eventSlug} />
          </CardTitle>
          <div className="flex items-center flex-wrap gap-1.5 sm:shrink-0 sm:flex-nowrap">
            {(shieldUsdc > 0 || shieldUsdcNo > 0) && (
              <span
                className={cn(
                  "inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-semibold whitespace-nowrap",
                  shieldMaxPct >= 100 ? "bg-rose-100 dark:bg-rose-900/40 text-rose-600 dark:text-rose-400"
                    : shieldMaxPct >= 50 ? "bg-amber-100 dark:bg-amber-900/40 text-amber-600 dark:text-amber-400"
                    : "bg-secondary text-muted-foreground",
                )}
                title={
                  "Depth shield — minimum queue ahead required before placing each leg. " +
                  "yes = YES BUY in YES USDC; no = NO BUY in NO USDC. " +
                  "shield = max(vol_24h × multiplier, depthShieldMinUsdc); " +
                  "the dot after each value (˙) marks which leg is currently " +
                  "on the floor (vol-scaled term too small) vs vol-scaled."
                }
              >
                🛡
                <span className="text-[10px] opacity-60 ml-0.5">y</span>
                {fmtUsdc(shieldUsdc)}
                {shieldYesIsFloor === true && (
                  <span className="text-[9px] opacity-50" title="floor binding (vol × multiplier &lt; minUsdc)">˙</span>
                )}
                <span className="opacity-30 mx-0.5">·</span>
                <span className="text-[10px] opacity-60">n</span>
                {fmtUsdc(shieldUsdcNo)}
                {shieldNoIsFloor === true && (
                  <span className="text-[9px] opacity-50" title="floor binding (vol × multiplier &lt; minUsdc)">˙</span>
                )}
              </span>
            )}
            {config.eventStartTime !== null && (
              <span className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium bg-amber-100 text-amber-700 dark:bg-amber-500/20 dark:text-amber-400">
                <Clock className="h-3 w-3 shrink-0" />
                {fmtCountdown(config.eventStartTime)}
              </span>
            )}
            <MarketStatusBadge config={config} state={state} />
          </div>
        </div>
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
              queueAheadUsdc={queueAheadUsdc}
              noQueueAheadUsdc={noQueueAheadUsdc}
              outcomeYes={config.outcomeYes}
              outcomeNo={config.outcomeNo}
            />

            {/*
              Below-ladder summary line. Mirrors what Polymarket's UI shows
              under its book ('Last: 31¢ · Spread: 1¢') so the operator gets
              best-bid / best-ask / spread / zone at a glance without having
              to read the ladder rows. flex-wrap so on narrow screens the
              right-hand trigger+timestamp drops to a second line cleanly.
            */}
            <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
              <span className="tabular-nums">
                {spread !== null ? (
                  <>
                    <span className="text-emerald-600 dark:text-emerald-400">{fmtCents(spread.bidPrice)}</span>
                    <span className="opacity-40 mx-0.5">/</span>
                    <span className="text-rose-600 dark:text-rose-400">{fmtCents(spread.askPrice)}</span>
                    <span className="opacity-40 mx-1">·</span>
                    <span>sp {fmtPct(spread.totalSpread)}</span>
                    <span className="opacity-40 mx-1">·</span>
                    <span>zone {fmtPct(config.rewardsMaxSpread)}</span>
                  </>
                ) : (
                  <span>zone ±{fmtPct(config.rewardsMaxSpread)}</span>
                )}
              </span>
              <span className="tabular-nums">
                {spread !== null && (
                  <span className="mr-1.5">
                    {spread.trigger.replace(/_/g, " ").replace(/^\w/, (c) => c.toUpperCase())}
                  </span>
                )}
                {state !== null && <span className="opacity-60">{fmtRelTime(state.updatedAt)}</span>}
              </span>
            </div>


            {/* Rewards — pool share + epoch earnings */}
            <div className="rounded-md bg-gradient-to-br from-indigo-50 via-violet-50 to-indigo-50 dark:from-slate-900 dark:via-indigo-950/40 dark:to-slate-900 border border-indigo-200 dark:border-indigo-900/40 px-3 py-2.5 space-y-2">
              {/* Header: label + source badge */}
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-1.5">
                  <Zap className="h-3 w-3 text-amber-500 dark:text-amber-400" />
                  <span className="text-sm font-semibold text-indigo-950 dark:text-white/90">Rewards</span>
                </div>
                {shareSource !== null && (
                  <span className={cn(
                    "text-xs font-semibold px-1.5 py-0.5 rounded",
                    shareSource === "live"
                      ? "bg-emerald-500/20 text-emerald-700 dark:text-emerald-400"
                      : shareSource === "actual"
                      ? "bg-blue-500/20 text-blue-700 dark:text-blue-400"
                      : "bg-indigo-200/60 text-indigo-500 dark:bg-white/10 dark:text-white/50",
                  )}>
                    {shareSource === "live" ? "Live" : shareSource === "actual" ? "Actual" : "Est"}
                  </span>
                )}
              </div>

              {/* Earned today — hero value */}
              <div className="flex items-end justify-between gap-2">
                <div>
                  <div className="text-2xl font-bold tabular-nums tracking-tight text-indigo-950 dark:text-white">
                    {fmtUsdc(epochEarnings)}
                  </div>
                  <div className="text-xs text-indigo-400 dark:text-white/50 mt-0.5">earned today</div>
                </div>
                {estDailyUsdc !== null && (
                  <div className="text-right pb-0.5">
                    <div className="text-sm font-semibold tabular-nums text-emerald-600 dark:text-emerald-400">
                      ≈{fmtUsdc(estDailyUsdc)}/day
                    </div>
                    <div className="text-xs text-indigo-300 dark:text-white/40">projected</div>
                  </div>
                )}
              </div>

              {/* Divider */}
              <div className="border-t border-indigo-200 dark:border-white/10" />

              {/* Pool size */}
              {config.ratePerDay > 0 && (
                <div className="flex items-center justify-between text-xs">
                  <span className="text-indigo-400 dark:text-white/50">Pool size</span>
                  <span className="font-mono text-indigo-600 dark:text-white/70">
                    {fmtUsdc(config.ratePerDay)}/day
                  </span>
                </div>
              )}

              {/* Pool share */}
              <div className="flex items-center justify-between text-xs">
                <span className="text-indigo-400 dark:text-white/50">Pool share</span>
                {displaySharePct !== null ? (
                  <span className={cn(
                    "font-mono font-semibold",
                    displaySharePct >= 5 ? "text-emerald-600 dark:text-emerald-400"
                      : displaySharePct >= 1 ? "text-amber-600 dark:text-amber-400"
                      : "text-rose-600 dark:text-rose-400",
                  )}>
                    {displaySharePct >= 10
                      ? `${displaySharePct.toFixed(1)}%`
                      : displaySharePct < 0.01
                      ? "<0.01%"
                      : `${displaySharePct.toFixed(2)}%`}
                  </span>
                ) : (
                  <span className="text-indigo-300 dark:text-white/40 font-mono">0%</span>
                )}
              </div>
            </div>

          </div>

          {/* ── RIGHT: market activity feed ───────────────────── */}
          <div className="space-y-1.5">
            {/* Mobile: tap-to-expand toggle — label lives inside ActivityPanel header now */}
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
            {/* Panel: hidden on mobile until expanded, always shown on desktop */}
            <div className={cn(activityOpen ? "block" : "hidden", "md:block")}>
              <ActivityPanel
                trades={recentTrades}
                shieldUsdc={shieldUsdc}
                queueAheadUsdc={queueAheadUsdc}
                bidVol24h={config.bidVol24h}
              />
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
  const unwindingMarkets = data?.unwindingMarkets ?? [];
  const preEventFakBufferMs = data?.preEventFakBufferMs ?? 8 * 60 * 60 * 1_000;
  // Server is the source of truth here — these mirror packages/bot/src/config.ts
  // and the route hardcodes them. Local fallback only matters during the very
  // first SWR hydration tick (`data` undefined) and uses the same 24h figure
  // as the bot so the countdown is correct from the first render.
  const fallbackAbsoluteTimeoutMs = data?.fallbackAbsoluteTimeoutMs ?? 24 * 60 * 60 * 1_000;
  const stopLossThreshold = data?.stopLossThreshold ?? 0.03;

  // Unwinding section can be collapsed — cards are dense and operators often
  // only need to glance at the count. Open by default so the first render
  // shows everything; persists to localStorage across reloads.
  const [unwindOpen, setUnwindOpen] = useState<boolean>(true);
  useEffect(() => {
    const stored = window.localStorage.getItem("cockpit.unwindOpen");
    if (stored !== null) setUnwindOpen(stored === "true");
  }, []);
  useEffect(() => {
    window.localStorage.setItem("cockpit.unwindOpen", String(unwindOpen));
  }, [unwindOpen]);

  // Projected daily: Σ ratePerDay × marketShareFactor across all markets.
  // Uses the best available share source per market (live → actual → scanner).
  const projectedDaily = markets.reduce(
    (sum, m) => sum + m.config.ratePerDay * m.config.marketShareFactor,
    0,
  );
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

      {/* ── Unwind-only mode notice ──────────────────────────
          Rendered when bot_config.operating_mode = "unwind_only" so an
          empty Quoting section reads as "by design" instead of
          "something is broken". The bot intentionally skips the reward
          scanner / LP-spread / order-manager engines in this mode —
          existing positions still drain through the unwind engine. */}
      {data?.operatingMode === "unwind_only" && (
        <div className="flex items-start gap-2 rounded-md bg-blue-50 dark:bg-blue-950/30 px-3 py-2 text-sm text-blue-700 dark:text-blue-400">
          <PauseCircle className="h-4 w-4 mt-0.5 shrink-0" />
          <span>
            <strong>Unwind-only mode</strong> — quoting is off. Existing positions are still draining via the unwind engine. Switch to <strong>Normal</strong> in Settings → Operating mode to resume quoting.
          </span>
        </div>
      )}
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

      {/* ── Top stat strip ───────────────────────────────────── */}
      {totals !== undefined && (
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
          <StatCard
            label="Today's Rewards"
            value={fmtUsdc(totals.totalEpochRewards)}
            sub={projectedDaily > 0 ? `≈${fmtUsdc(projectedDaily)}/day est.` : "earned today"}
            positive={totals.totalEpochRewards > 0 ? true : null}
            accent="rewards"
            icon={Zap}
          />
          <StatCard
            label="Today's P&L"
            value={activityStats?.h24 ? fmtUsdc(activityStats.h24.pnlUsdc, true) : "—"}
            sub="realized from trades"
            positive={
              activityStats?.h24
                ? activityStats.h24.pnlUsdc > 0 ? true : activityStats.h24.pnlUsdc < 0 ? false : null
                : null
            }
            icon={TrendingUp}
          />
          <StatCard
            label="Today's Fills"
            value={activityStats?.h24 ? activityStats.h24.fillCount.toString() : "—"}
            sub="markets filled today"
            positive={null}
            icon={Activity}
          />
          <StatCard
            label="Active Markets"
            value={totals.activeMarkets.toString()}
            sub="earning rewards"
            positive={totals.activeMarkets > 0 ? true : null}
          />
        </div>
      )}

      {/* ── Market sections ─────────────────────────────────── */}
      {isLoading && (
        <p className="text-base text-muted-foreground">Loading markets…</p>
      )}

      {unwindingMarkets.length > 0 && (
        <section className="space-y-3">
          <button
            type="button"
            onClick={() => setUnwindOpen((v) => !v)}
            className="flex items-center gap-2 text-lg font-semibold select-none hover:text-muted-foreground transition-colors"
            aria-expanded={unwindOpen}
          >
            Unwinding ({unwindingMarkets.length})
            <ChevronDown
              className={cn(
                "h-4 w-4 text-muted-foreground transition-transform",
                !unwindOpen && "-rotate-90",
              )}
            />
          </button>
          {unwindOpen && (
            <div className="grid grid-cols-1 xl:grid-cols-2 gap-6">
              {unwindingMarkets.map((row) => (
                <UnwindCard
                  key={row.config.marketId}
                  row={row}
                  preEventFakBufferMs={preEventFakBufferMs}
                  fallbackAbsoluteTimeoutMs={fallbackAbsoluteTimeoutMs}
                  stopLossThreshold={stopLossThreshold}
                />
              ))}
            </div>
          )}
        </section>
      )}

      <section className="space-y-3">
        {unwindingMarkets.length > 0 && (
          <h2 className="text-lg font-semibold">Quoting ({markets.length})</h2>
        )}
        <div className="grid grid-cols-1 xl:grid-cols-2 gap-6">
          {markets.map((row) => (
            <MarketCard key={row.config.marketId} row={row} />
          ))}
        </div>
      </section>

      {!isLoading && markets.length === 0 && unwindingMarkets.length === 0 && (
        <Card>
          <CardContent className="pt-5 text-base text-muted-foreground">
            No active markets. The reward scanner will pick markets on the next poll cycle.
          </CardContent>
        </Card>
      )}
    </div>
  );
}
