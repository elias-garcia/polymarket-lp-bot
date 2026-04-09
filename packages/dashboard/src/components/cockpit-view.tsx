"use client";

import useSWR from "swr";
import {
  LineChart,
  Line,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  ResponsiveContainer,
  ReferenceLine,
} from "recharts";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Progress } from "@/components/ui/progress";
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  TrendingUp,
  Zap,
  Activity,
} from "lucide-react";
import { cn, fmtUsdc, fmtPct, fmtCents, fmtRelTime, fmtCountdown } from "@/lib/utils";

// ─── Types ────────────────────────────────────────────────────────

type SpreadEvent = {
  time: string;
  spreadRatio: number;
  bidPrice: number;
  askPrice: number;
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
};

type MarketState = {
  midpoint: number;
  yesBalance: number;
  noBalance: number;
  netExposure: number;
  positionUtilPct: number;
  realizedPnl: number;
  tripped: boolean;
  hardTripped: boolean;
  reason: string | null;
  updatedAt: string;
} | null;

type MarketEarnings = {
  rewardsUsdc: string;
  efficiency: string;
  ratePerDay: string;
} | null;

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
  book: { bestBid: number; bestAsk: number } | null;
  preGameExit: { eventStartTime: string; minutesRemaining: number; timestamp: string } | null;
  liveMode: boolean;
  fillCount: number;
  dumpCount: number;
  totalDumpCost: number;
};

type CircuitTrip = {
  marketId: string;
  reason: string;
  details: string;
  timestamp: string;
};

type Totals = {
  totalRealized: number;
  dailyPnl: number;
  totalEpochRewards: number;
  totalFills: number;
  totalSpreadCost: number;
  activeMarkets: number;
};

type CockpitData = {
  markets: MarketRow[];
  totals: Totals;
  circuitTrips: CircuitTrip[];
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
}: {
  label: string;
  value: string;
  sub?: string;
  positive?: boolean | null;
  icon?: React.ComponentType<{ className?: string }>;
}): React.JSX.Element {
  return (
    <Card>
      <CardContent className="pt-5">
        <div className="flex items-start justify-between">
          <p className="text-xs font-medium text-muted-foreground">{label}</p>
          {Icon && <Icon className="h-4 w-4 text-muted-foreground" />}
        </div>
        <p
          className={cn(
            "mt-1 text-2xl font-semibold tabular-nums",
            positive === true && "text-emerald-600",
            positive === false && "text-rose-600",
            positive === null && "text-foreground",
          )}
        >
          {value}
        </p>
        {sub !== undefined && (
          <p className="mt-0.5 text-xs text-muted-foreground">{sub}</p>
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
  if (config.status === "PRE_GAME_EXIT") return <Badge variant="violet">Pre-Game</Badge>;
  if (config.status === "LIVE") return <Badge variant="warning">Live</Badge>;
  if (config.status === "ACTIVE") return <Badge variant="success">Active</Badge>;
  if (config.status === "DISABLED") return <Badge variant="danger">Disabled</Badge>;
  if (config.status === "ELIGIBLE") return <Badge variant="secondary">Eligible</Badge>;
  return <Badge variant="secondary">{config.status}</Badge>;
}

// ─── S/V Ratio Badge ──────────────────────────────────────────────

function SVRatioBadge({ svRatio }: { svRatio: number | null }): React.JSX.Element {
  if (svRatio === null) return <Badge variant="secondary">No spread</Badge>;
  const color =
    svRatio >= 0.25 && svRatio <= 0.55
      ? "success"
      : svRatio < 0.25
        ? "violet"
        : svRatio <= 0.7
          ? "warning"
          : "danger";
  return <Badge variant={color}>s/v = {fmtPct(svRatio)}</Badge>;
}

// ─── Order Ladder ─────────────────────────────────────────────────

function OrderLadder({
  midpoint,
  ourBid,
  ourAsk,
  bestBid,
  bestAsk,
}: {
  midpoint: number;
  ourBid: number;
  ourAsk: number;
  bestBid: number;
  bestAsk: number;
}): React.JSX.Element {
  type LevelType = "our-ask" | "our-bid" | "mid" | "market-ask" | "market-bid";
  type Level = { label: string; price: number; type: LevelType };
  const levels: Level[] = ([
    { label: "Mkt Ask", price: bestAsk, type: "market-ask" as const },
    { label: "Our Ask", price: ourAsk, type: "our-ask" as const },
    { label: "Mid", price: midpoint, type: "mid" as const },
    { label: "Our Bid", price: ourBid, type: "our-bid" as const },
    { label: "Mkt Bid", price: bestBid, type: "market-bid" as const },
  ] satisfies Level[]).sort((a, b) => b.price - a.price);

  const allPrices = levels.map((l) => l.price);
  const minP = Math.min(...allPrices);
  const maxP = Math.max(...allPrices);
  const range = maxP - minP || 0.01;
  const pad = range * 0.15;
  const lo = minP - pad;
  const hi = maxP + pad;

  const pct = (price: number): number => ((hi - price) / (hi - lo)) * 100;

  const colorMap: Record<LevelType, string> = {
    "our-ask": "text-rose-500",
    "our-bid": "text-emerald-500",
    mid: "text-foreground",
    "market-ask": "text-muted-foreground",
    "market-bid": "text-muted-foreground",
  };
  const lineMap: Record<LevelType, string> = {
    "our-ask": "bg-rose-500",
    "our-bid": "bg-emerald-500",
    mid: "bg-foreground/40",
    "market-ask": "bg-muted-foreground/40",
    "market-bid": "bg-muted-foreground/40",
  };
  const dashTypes: LevelType[] = ["market-ask", "market-bid"];

  return (
    <div className="relative h-28 rounded-md bg-secondary/50 px-3 py-1">
      {levels.map((lvl) => (
        <div
          key={lvl.type}
          className="absolute left-0 right-0 flex items-center px-3"
          style={{ top: `${pct(lvl.price).toString()}%` }}
        >
          <span className={cn("text-[10px] w-12 shrink-0 font-medium", colorMap[lvl.type])}>
            {lvl.label}
          </span>
          <div className="flex-1 relative h-px mx-1">
            <div
              className={cn("absolute inset-0", lineMap[lvl.type])}
              style={
                dashTypes.includes(lvl.type)
                  ? {
                      backgroundImage: `repeating-linear-gradient(to right, currentColor 0, currentColor 4px, transparent 4px, transparent 8px)`,
                      backgroundColor: "transparent",
                      height: "1px",
                    }
                  : undefined
              }
            />
          </div>
          <span className={cn("text-[10px] w-12 text-right font-mono shrink-0", colorMap[lvl.type])}>
            {fmtCents(lvl.price)}
          </span>
        </div>
      ))}
    </div>
  );
}

// ─── Market Card ──────────────────────────────────────────────────

const COMFORT_LOW = 0.25;
const COMFORT_HIGH = 0.55;

function MarketCard({ row }: { row: MarketRow }): React.JSX.Element {
  const {
    config,
    state,
    earnings,
    spread,
    svRatio,
    spreadHistory,
    book,
    preGameExit,
    fillCount,
    dumpCount,
    totalDumpCost,
  } = row;

  const isTripped = state?.tripped || state?.hardTripped;
  const positionPct = state
    ? Math.min(state.positionUtilPct * 100, 100)
    : 0;
  const realizedPnl = state?.realizedPnl ?? 0;
  const epochEarnings = earnings ? Number(earnings.rewardsUsdc) : 0;
  const rewardsEfficiency = earnings ? Number(earnings.efficiency) : null;

  // Trim to last 50 points for chart performance
  const chartData = spreadHistory.slice(-50).map((s) => ({
    time: new Date(s.time).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }),
    spreadRatio: s.spreadRatio,
  }));

  const showLadder =
    spread !== null &&
    state !== null &&
    book !== null &&
    book.bestBid > 0 &&
    book.bestAsk > 0;

  return (
    <Card className={cn("transition-all", isTripped && "border-rose-300 dark:border-rose-800")}>
      <CardHeader className="pb-3">
        <div className="flex items-start justify-between gap-2">
          <CardTitle className="text-sm leading-tight line-clamp-2">{config.title}</CardTitle>
          <div className="flex items-center gap-1.5 shrink-0">
            {config.negRisk && <Badge variant="violet">NegRisk</Badge>}
            <MarketStatusBadge config={config} state={state} />
          </div>
        </div>
        {state?.reason && (
          <p className="text-xs text-rose-600 mt-1 flex items-center gap-1">
            <AlertTriangle className="h-3 w-3" />
            {state.reason}
          </p>
        )}
      </CardHeader>

      <CardContent className="space-y-4">

        {/* ── Order ladder ───────────────────────────────────── */}
        {showLadder ? (
          <div className="space-y-2">
            <OrderLadder
              midpoint={state!.midpoint}
              ourBid={spread!.bidPrice}
              ourAsk={spread!.askPrice}
              bestBid={book!.bestBid}
              bestAsk={book!.bestAsk}
            />
            <div className="flex items-center justify-between">
              <SVRatioBadge svRatio={svRatio} />
              <span className="text-[10px] text-muted-foreground">
                spread {fmtPct(spread!.totalSpread)} · v = {fmtPct(config.rewardsMaxSpread)} · {spread!.trigger}
              </span>
            </div>
          </div>
        ) : state !== null ? (
          /* Fallback when no book data yet — just show midpoint */
          <div className="flex items-center justify-between text-sm rounded-md bg-secondary/50 px-3 py-2">
            <span className="text-muted-foreground">Midpoint</span>
            <span className="font-mono font-medium">{fmtCents(state.midpoint)}</span>
          </div>
        ) : null}

        {/* ── S/V comfort band ───────────────────────────────── */}
        {svRatio !== null && (
          <div className="space-y-1">
            <div className="flex items-center justify-between text-xs text-muted-foreground">
              <span>s/v vs comfort band [{fmtPct(COMFORT_LOW)}–{fmtPct(COMFORT_HIGH)}]</span>
              <span className={cn(
                "font-mono font-medium",
                svRatio >= COMFORT_LOW && svRatio <= COMFORT_HIGH
                  ? "text-emerald-600"
                  : "text-amber-600",
              )}>
                {svRatio >= COMFORT_LOW && svRatio <= COMFORT_HIGH ? "in band" : "outside band"}
              </span>
            </div>
            <div className="relative h-2 bg-secondary rounded-full overflow-hidden">
              <div
                className="absolute inset-y-0 bg-emerald-100 dark:bg-emerald-900/40 rounded-full"
                style={{
                  left: `${(COMFORT_LOW * 100).toString()}%`,
                  right: `${(100 - COMFORT_HIGH * 100).toString()}%`,
                }}
              />
              <div
                className="absolute inset-y-0 w-0.5 bg-primary rounded-full"
                style={{ left: `${(Math.min(svRatio, 1) * 100).toString()}%` }}
              />
            </div>
          </div>
        )}

        {/* ── Realized P&L + fills ───────────────────────────── */}
        <div className="rounded-md bg-secondary/50 px-3 py-2 space-y-1.5">
          <div className="flex items-center justify-between text-xs">
            <span className="text-muted-foreground">Realized P&L</span>
            <span className={cn(
              "font-semibold tabular-nums font-mono",
              realizedPnl >= 0 ? "text-emerald-600" : "text-rose-600",
            )}>
              {fmtUsdc(realizedPnl, true)}
            </span>
          </div>
          <div className="flex items-center justify-between text-xs">
            <span className="text-muted-foreground">
              {fillCount.toString()} fill{fillCount !== 1 ? "s" : ""} · {dumpCount.toString()} dump{dumpCount !== 1 ? "s" : ""}
            </span>
            <span className={cn(
              "font-mono tabular-nums",
              totalDumpCost > 0 ? "text-rose-500" : "text-muted-foreground",
            )}>
              {totalDumpCost > 0 ? `−${fmtUsdc(totalDumpCost)}` : "—"} spread cost
            </span>
          </div>
        </div>

        {/* ── Position bar ───────────────────────────────────── */}
        {state !== null && (
          <div className="space-y-1">
            <div className="flex items-center justify-between text-xs">
              <span className="text-muted-foreground">
                {state.netExposure >= 0 ? "YES" : "NO"} {Math.abs(state.netExposure).toFixed(1)} tok
                &nbsp;({state.yesBalance.toFixed(1)} Y / {state.noBalance.toFixed(1)} N)
              </span>
              <span className="font-mono text-muted-foreground">
                {fmtPct(state.positionUtilPct)} of {config.maxPosition.toString()} cap
              </span>
            </div>
            <Progress
              value={positionPct}
              indicatorClassName={cn(
                positionPct > 80
                  ? "bg-rose-500"
                  : positionPct > 50
                    ? "bg-amber-500"
                    : "bg-emerald-500",
              )}
            />
          </div>
        )}

        {/* ── Spread ratio trend chart ────────────────────────── */}
        {chartData.length > 1 && (
          <div>
            <p className="text-xs text-muted-foreground mb-1">s/v ratio (last 24h)</p>
            <ResponsiveContainer width="100%" height={70}>
              <LineChart data={chartData} margin={{ top: 2, right: 4, bottom: 0, left: 0 }}>
                <CartesianGrid strokeDasharray="3 3" className="stroke-border" />
                <XAxis dataKey="time" hide />
                <YAxis domain={[0, 1]} tickCount={3} tick={{ fontSize: 9 }} width={24} />
                <Tooltip
                  formatter={(v) => [fmtPct(Number(v)), "s/v"]}
                  contentStyle={{ fontSize: 11 }}
                />
                <ReferenceLine y={COMFORT_LOW} stroke="#059669" strokeDasharray="3 3" />
                <ReferenceLine y={COMFORT_HIGH} stroke="#059669" strokeDasharray="3 3" />
                <Line
                  type="stepAfter"
                  dataKey="spreadRatio"
                  stroke="#2563eb"
                  strokeWidth={1.5}
                  dot={false}
                />
              </LineChart>
            </ResponsiveContainer>
          </div>
        )}

        {/* ── Epoch rewards ──────────────────────────────────── */}
        <div className="flex items-center justify-between text-xs border-t border-border pt-2">
          <div className="flex items-center gap-1 text-muted-foreground">
            <Zap className="h-3 w-3" />
            <span>Epoch earnings</span>
          </div>
          <span className="font-semibold text-emerald-600">{fmtUsdc(epochEarnings)}</span>
        </div>
        {rewardsEfficiency !== null && (
          <div className="flex items-center justify-between text-xs">
            <span className="text-muted-foreground">Efficiency (rewards/capital)</span>
            <span className={cn(
              "font-mono font-medium",
              rewardsEfficiency > 0.01 ? "text-emerald-600" : "text-amber-600",
            )}>
              {(rewardsEfficiency * 100).toFixed(3)}%
            </span>
          </div>
        )}

        {/* ── Rate / competition ─────────────────────────────── */}
        <div className="flex items-center justify-between text-xs">
          <span className="text-muted-foreground">Rate/day · Competition</span>
          <span className="font-mono text-foreground">
            ${config.ratePerDay.toFixed(2)} · {config.competitiveness.toFixed(2)}×
          </span>
        </div>

        {/* ── Pre-game countdown ─────────────────────────────── */}
        {config.eventStartTime !== null && (
          <div className="flex items-center gap-2 rounded-md bg-amber-50 dark:bg-amber-950/30 px-3 py-2 text-xs text-amber-700 dark:text-amber-400">
            <Clock className="h-3 w-3 shrink-0" />
            <span>
              Event starts in <strong>{fmtCountdown(config.eventStartTime)}</strong>
            </span>
          </div>
        )}

        {/* ── Last updated ───────────────────────────────────── */}
        {state !== null && (
          <p className="text-[10px] text-muted-foreground">
            Updated {fmtRelTime(state.updatedAt)}
          </p>
        )}
      </CardContent>
    </Card>
  );
}

// ─── Cockpit View ─────────────────────────────────────────────────

export function CockpitView(): React.JSX.Element {
  const { data, isLoading } = useSWR<CockpitData>("/api/cockpit", fetcher, {
    refreshInterval: 5_000,
  });

  const totals = data?.totals;
  const markets = data?.markets ?? [];
  const circuitTrips = data?.circuitTrips ?? [];
  const recentTrips = circuitTrips.slice(0, 5);

  return (
    <div className="space-y-6">
      {/* ── Header ─────────────────────────────────────────── */}
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-lg font-semibold">Cockpit</h1>
          <p className="text-sm text-muted-foreground">Live LP farming status</p>
        </div>
        <Badge variant="success">
          <CheckCircle2 className="mr-1 h-3 w-3" />
          {totals?.activeMarkets ?? 0} active
        </Badge>
      </div>

      {/* ── Top-level stats ────────────────────────────────── */}
      {totals !== undefined && (
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
          <StatCard
            label="Realized P&L"
            value={fmtUsdc(totals.totalRealized, true)}
            sub="all time"
            positive={totals.totalRealized > 0 ? true : totals.totalRealized < 0 ? false : null}
            icon={TrendingUp}
          />
          <StatCard
            label="Daily P&L"
            value={fmtUsdc(totals.dailyPnl, true)}
            sub="since last reset"
            positive={totals.dailyPnl > 0 ? true : totals.dailyPnl < 0 ? false : null}
          />
          <StatCard
            label="Epoch Rewards"
            value={fmtUsdc(totals.totalEpochRewards)}
            sub="USDC earned"
            positive={totals.totalEpochRewards > 0}
            icon={Zap}
          />
          <StatCard
            label="Total Fills"
            value={totals.totalFills.toString()}
            sub={totals.totalSpreadCost > 0 ? `−${fmtUsdc(totals.totalSpreadCost)} spread cost` : "no dumps yet"}
            positive={null}
            icon={Activity}
          />
        </div>
      )}

      {/* ── Circuit breaker alerts ─────────────────────────── */}
      {recentTrips.length > 0 && (
        <Card className="border-rose-300 dark:border-rose-800">
          <CardHeader className="pb-2">
            <CardTitle className="text-sm text-rose-600 flex items-center gap-1.5">
              <AlertTriangle className="h-4 w-4" />
              Recent Circuit Trips
            </CardTitle>
          </CardHeader>
          <CardContent>
            <div className="space-y-2">
              {recentTrips.map((trip, i) => (
                <div key={i} className="flex items-start justify-between text-xs gap-2">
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

      {/* ── Market grid ────────────────────────────────────── */}
      {isLoading && (
        <p className="text-sm text-muted-foreground">Loading markets…</p>
      )}

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        {markets.map((row) => (
          <MarketCard key={row.config.marketId} row={row} />
        ))}
      </div>

      {!isLoading && markets.length === 0 && (
        <Card>
          <CardContent className="pt-5 text-sm text-muted-foreground">
            No active markets. The reward scanner will pick markets on the next poll cycle.
          </CardContent>
        </Card>
      )}
    </div>
  );
}
