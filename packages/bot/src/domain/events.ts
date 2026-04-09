import type { MarketId } from "./market";
import type { OrderId } from "./order";
import type { Side, TokenId } from "./market";
import type { LpMarketConfig } from "./config";
import type { MarketPhase } from "./state";

// ─── Market Feed Events (unchanged) ──────────────────────────────────

export type MidpointUpdatedEvent = Readonly<{
  marketId: MarketId;
  oldPrice: number;
  newPrice: number;
  bestBid: number;
  bestAsk: number;
  timestamp: Date;
}>;

export type TickSizeUpdatedEvent = Readonly<{
  marketId: MarketId;
  oldTickSize: number;
  newTickSize: number;
  timestamp: Date;
}>;

// ─── Order Lifecycle Events (unchanged) ──────────────────────────────

export type OrderFilledEvent = Readonly<{
  orderId: OrderId;
  marketId: MarketId;
  tokenId: TokenId;
  side: Side;
  price: number;
  filledSize: number;
  timestamp: Date;
}>;

export type OrderPlacedEvent = Readonly<{
  orderId: OrderId;
  marketId: MarketId;
  tokenId: TokenId;
  side: Side;
  price: number;
  size: number;
  layer: number;
  timestamp: Date;
}>;

export type OrderCancelledEvent = Readonly<{
  orderId: OrderId;
  marketId: MarketId;
  reason:
    | "stale"
    | "drift"          // midpoint drifted outside comfort band
    | "pre_game_exit"  // event about to start
    | "circuit_breaker"
    | "exchange"
    | "market_disabled";
  timestamp: Date;
}>;

// ─── LP Spread Event (replaces SpreadCalculatedEvent) ─────────────────
// Intentionally simpler than the A-S event — no diagnostics needed.

export type LpSpreadCalculatedEvent = Readonly<{
  marketId: MarketId;
  /** Bid price for YES token (midpoint - targetSpread). */
  bidPrice: number;
  /**
   * Ask price for YES token (midpoint + targetSpread).
   * Also equals the complement bid for the NO token.
   */
  askPrice: number;
  /** Total spread = askPrice - bidPrice. */
  totalSpread: number;
  /** Current s/v ratio at time of calculation. */
  spreadRatio: number;
  /** Trigger reason — for logging and debugging. */
  trigger: "drift" | "dump_reset" | "initial";
  timestamp: Date;
}>;

// ─── LP Dump & Reset ─────────────────────────────────────────────────
// After an unwanted fill, the bot dumps the acquired position at market price
// and re-posts symmetric orders. This is simpler and more reward-efficient
// than inventory skew — see design doc for rationale.

export type LpDumpRequestedEvent = Readonly<{
  marketId: MarketId;
  /** Side of the DUMP order (opposite of fill side: fill BUY → dump SELL). */
  dumpSide: Side;
  /** Token ID to dump. */
  tokenId: TokenId;
  /** Size to dump (= filledSize). */
  size: number;
  /** Price of the original fill (for P&L logging). */
  fillPrice: number;
  timestamp: Date;
}>;

export type LpDumpCompletedEvent = Readonly<{
  marketId: MarketId;
  /** Actual price achieved on the dump. */
  dumpPrice: number;
  /** Size dumped. */
  size: number;
  /** Spread cost = |fillPrice - dumpPrice| (always positive). */
  spreadCost: number;
  timestamp: Date;
}>;

export type LpDumpFailedEvent = Readonly<{
  marketId: MarketId;
  dumpSide: "BUY" | "SELL";
  size: number;
  /** Number of attempts made before giving up. */
  attempts: number;
  timestamp: Date;
}>;

// ─── Reward Scanner Events ────────────────────────────────────────────

export type RewardMarketsUpdatedEvent = Readonly<{
  /** Newly discovered markets (not previously active). */
  added: ReadonlyArray<LpMarketConfig>;
  /** Markets no longer in the reward program or below threshold. */
  removed: ReadonlyArray<MarketId>;
  /** Markets with updated reward params (rate changes, spread changes). */
  updated: ReadonlyArray<LpMarketConfig>;
  timestamp: Date;
}>;

/**
 * Emitted on every scanner run (including no-change runs).
 *
 * Records the full slot-accounting decision context so you can audit:
 *  - Why a market was added (its rewardScore vs the others)
 *  - Why a market was dropped (no longer in top-N)
 *  - How many slots were free at decision time
 *  - Whether the scan found anything worth acting on
 */
export type ScannerRunEvent = Readonly<{
  /** How many valid configs the rewards adapter returned (top-N candidates). */
  configsReturned: number;
  /** Live slots occupied before this scan ran. */
  liveSlotsBeforeRun: number;
  /** Slots available to fill after accounting for removals. */
  availableSlots: number;
  /** Markets added this run — includes full reward params for audit. */
  added: ReadonlyArray<{
    marketId: MarketId;
    title: string;
    rewardScore: number;
    ratePerDay: number;
    competitiveness: number;
    rewardsMaxSpread: number;
  }>;
  /** Markets removed this run (fell out of top-N). */
  removed: ReadonlyArray<MarketId>;
  /** Markets with updated reward params. */
  updated: ReadonlyArray<{
    marketId: MarketId;
    ratePerDay: number;
    competitiveness: number;
    rewardsMaxSpread: number;
  }>;
  /** True when no adds, removes, or updates occurred. */
  noChange: boolean;
  /**
   * Number of markets that passed pre-CLOB filters but were skipped
   * during CLOB enrichment (capital too low, starts too soon, etc.).
   */
  skippedCount: number;
  /**
   * Number of markets skipped specifically because per-market capital is too low
   * to meet their minOrderSize. Actionable: raise totalCapital or reduce maxActiveMarkets.
   */
  skippedDueToCapital: number;
  /**
   * Minimum per-market capital (USDC) needed to unlock the next-best market that
   * was skipped due to insufficient capital. Null when no markets were skipped
   * for this reason.
   */
  capitalToUnlockNext: number | null;
  timestamp: Date;
}>;

export type RewardEarningsFetchedEvent = Readonly<{
  marketId: MarketId;
  /** USDC earned since last fetch. */
  earnedUsdc: number;
  /** Cumulative USDC earned in this epoch. */
  totalEarnedEpoch: number;
  /** Reward efficiency = earnedUsdc / capitalDeployed. */
  efficiency: number;
  timestamp: Date;
}>;

// ─── Event Schedule Events ────────────────────────────────────────────

export type PreGameExitEvent = Readonly<{
  marketId: MarketId;
  /** Scheduled event start time. */
  eventStartTime: Date;
  /** Minutes remaining until event starts. */
  minutesRemaining: number;
  timestamp: Date;
}>;

export type EventStartedEvent = Readonly<{
  marketId: MarketId;
  /** Whether the bot will re-enter in live mode (wide spreads). */
  liveModeEnabled: boolean;
  timestamp: Date;
}>;

// ─── Market Lifecycle Events (adapted from MM bot) ────────────────────

export type MarketPhaseChangedEvent = Readonly<{
  marketId: MarketId;
  oldPhase: MarketPhase;
  newPhase: MarketPhase;
  reason: string;
  timestamp: Date;
}>;

export type MarketRemovedEvent = Readonly<{
  marketId: MarketId;
  reason: "reward_ended" | "below_threshold" | "disabled" | "hard_tripped";
  timestamp: Date;
}>;

// ─── Circuit Breaker Events (unchanged from MM bot) ──────────────────

export type CircuitTrippedEvent = Readonly<{
  marketId: MarketId;
  reason:
    | "daily_loss"
    | "anomaly"
    | "portfolio_drawdown"
    | "max_exposure";
  details: string;
  hard: boolean;
  timestamp: Date;
}>;

export type CircuitResetEvent = Readonly<{
  marketId: MarketId;
  timestamp: Date;
}>;

// ─── Snapshot & System Events (unchanged) ────────────────────────────

export type SnapshotMarketEvent = Readonly<{
  marketId: MarketId;
  trigger: "fill" | "dump" | "circuit_trip" | "circuit_reset" | "phase_change";
  timestamp: Date;
}>;

export type DailyResetEvent = Readonly<{
  previousDayPnl: number;
  newStartingPnl: number;
  timestamp: Date;
}>;

export type MarketsRefreshedEvent = Readonly<{
  markets: Record<string, LpMarketConfig>;
  timestamp: Date;
}>;

// ─── Tick Events (internal orchestration) ────────────────────────────

export type TickSpreadEvent = Readonly<{
  marketId: MarketId;
  tickCount: number;
  timestamp: Date;
}>;

export type TickRiskEvent = Readonly<{
  marketId: MarketId;
  tickCount: number;
  timestamp: Date;
}>;

export type TickPortfolioRiskEvent = Readonly<{
  tickCount: number;
  timestamp: Date;
}>;

// ─── Typed Event Map ─────────────────────────────────────────────────

export type BotEvents = {
  // Feed
  "midpoint:updated": [event: MidpointUpdatedEvent];
  "tick-size:updated": [event: TickSizeUpdatedEvent];
  // Orders
  "order:filled": [event: OrderFilledEvent];
  "order:placed": [event: OrderPlacedEvent];
  "order:cancelled": [event: OrderCancelledEvent];
  // LP spread (replaces spread:calculated)
  "lp:spread-calculated": [event: LpSpreadCalculatedEvent];
  "lp:dump-requested": [event: LpDumpRequestedEvent];
  "lp:dump-completed": [event: LpDumpCompletedEvent];
  "lp:dump-failed": [event: LpDumpFailedEvent];
  // Reward scanner
  "reward:markets-updated": [event: RewardMarketsUpdatedEvent];
  "reward:scan-run": [event: ScannerRunEvent];
  "reward:earnings-fetched": [event: RewardEarningsFetchedEvent];
  // Event schedule
  "schedule:pre-game-exit": [event: PreGameExitEvent];
  "schedule:event-started": [event: EventStartedEvent];
  // Market lifecycle
  "market:phase-changed": [event: MarketPhaseChangedEvent];
  "market:removed": [event: MarketRemovedEvent];
  // Circuit breaker
  "circuit:tripped": [event: CircuitTrippedEvent];
  "circuit:reset": [event: CircuitResetEvent];
  // System
  "snapshot:market": [event: SnapshotMarketEvent];
  "daily:reset": [event: DailyResetEvent];
  "markets:refreshed": [event: MarketsRefreshedEvent];
  // Ticks
  "tick:spread": [event: TickSpreadEvent];
  "tick:risk": [event: TickRiskEvent];
  "tick:portfolio-risk": [event: TickPortfolioRiskEvent];
};

export type BotEventName = keyof BotEvents;
