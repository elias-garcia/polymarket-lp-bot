import type { MarketId } from "./market";
import type { ActiveOrder, OrderId } from "./order";
import type { LpMarketConfig } from "./config";

// ─── Market Phase ─────────────────────────────────────────────────────
// Lifecycle driven by the reward scanner + event schedule engines.

export type MarketPhase =
  /** Reward params fetched, waiting to activate (not yet quoting). */
  | "ELIGIBLE"
  /** Actively quoting — orders are in the book accumulating score. */
  | "ACTIVE"
  /**
   * Pre-game exit triggered: all orders cancelled, waiting for event to start.
   * The market stays in this phase until re-entry logic (live mode) or until
   * the reward period ends and it's removed.
   */
  | "PRE_GAME_EXIT"
  /**
   * Event is live. Orders cancelled (pre-game-only mode).
   * If enableLiveMode = true, orders are re-posted at wide spreads instead.
   */
  | "LIVE"
  /** Hard-disabled: circuit breaker or reward period ended. */
  | "DISABLED";

// ─── Circuit Breaker State (simplified for dump & reset) ─────────────
// Only anomaly (soft) and portfolio-level (hard) trips remain.

export type CircuitBreakerState = Readonly<{
  tripped: boolean;
  reason?: string | undefined;
  trippedAt?: Date | undefined;
  hardTripped: boolean;
}>;

// ─── LP Fill Tracking ─────────────────────────────────────────────────
// Minimal fill tracking — we treat fills as costs to monitor, not P&L sources.

export type LpFillMetrics = Readonly<{
  /** Total fills today (reset on daily:reset). */
  dailyFillCount: number;
  /** Timestamp (ms) of the most recent fill. */
  lastFillAt: number;
  /**
   * Running estimate of adverse selection cost per fill (USDC).
   * Used by the reward tracker to compute net reward efficiency.
   * Positive = we lost value on the fill.
   */
  avgFillCost: number;

  // ─── Cumulative fill-rate tracking ──────────────────────────────
  /** Total orders placed (cumulative, not reset daily). */
  totalOrdersPlaced: number;
  /** Total orders that received at least one fill. */
  totalOrdersFilled: number;
  /** Total token size across all placed orders. */
  totalPlacedSize: number;
  /** Total token size across all fills. */
  totalFilledSize: number;
}>;

// ─── Market State ─────────────────────────────────────────────────────

export type MarketState = Readonly<{
  /** Current midpoint (0–1). Zero means no data yet. */
  midpoint: number;
  /** Market best bid from the latest book/BBA update. Zero means no data. */
  bestBid: number;
  /** Market best ask from the latest book/BBA update. Zero means no data. */
  bestAsk: number;
  /** Minimum price tick for this market. Updated from WS tick_size_change events. */
  tickSize: number;
  /** YES token balance (from fills). */
  yesBalance: number;
  /** NO token balance (from fills). */
  noBalance: number;
  /** Net exposure = yesBalance - noBalance. */
  netExposure: number;
  /** Average cost basis for YES tokens. */
  avgYesCost: number;
  /** Average cost basis for NO tokens. */
  avgNoCost: number;
  /** Unrealized P&L at current midpoint. */
  unrealizedPnl: number;
  /** Realized P&L from merged/settled positions. */
  realizedPnl: number;
  /** Currently resting orders on the book. */
  activeOrders: Record<OrderId, ActiveOrder>;
  /** Current phase in the LP lifecycle. */
  phase: MarketPhase;
  /** Circuit breaker state. */
  circuitBreaker: CircuitBreakerState;
  /** Minimal fill tracking. */
  fillMetrics: LpFillMetrics;
  /**
   * Current effective s/v ratio.
   * Updated every tick so we can detect drift outside the comfort band.
   */
  currentSpreadRatio: number;
}>;

// ─── Bot State ────────────────────────────────────────────────────────

export type BotState = Readonly<{
  markets: Record<MarketId, MarketState>;
  /** Active LP market configs — refreshed from reward scanner + DB hot-reload. */
  marketConfigs: Readonly<Record<string, LpMarketConfig>>;
  /** Snapshot of total PnL at UTC day start (for daily circuit breaker). */
  dailyStartingPnl: number;
}>;

// ─── Initial State Factories ─────────────────────────────────────────

export function initialCircuitBreakerState(): CircuitBreakerState {
  return {
    tripped: false,
    reason: undefined,
    trippedAt: undefined,
    hardTripped: false,
  };
}

export function initialFillMetrics(): LpFillMetrics {
  return {
    dailyFillCount: 0,
    lastFillAt: 0,
    avgFillCost: 0,
    totalOrdersPlaced: 0,
    totalOrdersFilled: 0,
    totalPlacedSize: 0,
    totalFilledSize: 0,
  };
}

export function initialMarketState(): MarketState {
  return {
    midpoint: 0,
    bestBid: 0,
    bestAsk: 0,
    tickSize: 0.01,
    yesBalance: 0,
    noBalance: 0,
    netExposure: 0,
    avgYesCost: 0,
    avgNoCost: 0,
    unrealizedPnl: 0,
    realizedPnl: 0,
    activeOrders: {},
    phase: "ELIGIBLE",
    circuitBreaker: initialCircuitBreakerState(),
    fillMetrics: initialFillMetrics(),
    currentSpreadRatio: 0,
  };
}
