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

/**
 * Emitted when a fill is confirmed on-chain (MINED status from the WS user feed).
 * The bot only emits this after seeing MINED — never on MATCHED — so every
 * `order:filled` event corresponds to a real on-chain token transfer.
 * Ghost fills (MATCHED but tx reverted/never submitted) are silently dropped.
 */
export type OrderFilledEvent = Readonly<{
  orderId: OrderId;
  marketId: MarketId;
  tokenId: TokenId;
  side: Side;
  price: number;
  filledSize: number;
  /** On-chain transaction hash from the MINED WS message. */
  transactionHash: string;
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
    | "stale"          // size changed (capital rebalance) or other non-price reason
    | "drift"          // spread target (best bid/ask) moved
    | "depth_change"   // liquidity at our placement tick changed — shield walk stepped back
    | "circuit_breaker"
    | "exchange"
    | "market_disabled"
    | "fill_tripped"   // market tripped due to a fill — cancelling all orders
    | "shutdown"       // bot shutting down — all open orders cancelled on exit
    | "periodic";      // periodic cancel-and-repost to bound FIFO queue staleness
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
  trigger: "drift" | "depth_change" | "initial";
  timestamp: Date;
}>;

// ─── LP Dump & Exit ───────────────────────────────────────────────────
// After an unwanted fill, the bot transitions the market to FILL_TRIPPED,
// dumps the acquired position at market price, and frees the slot for the
// scanner to replace with a safer market. The market is never re-quoted
// this session.

/**
 * Emitted by the unwind engine immediately after a FAK SELL order is matched
 * by the CLOB (HTTP POST response confirms `makingAmount > 0`). At this point
 * `position:dumped` has already fired to clear the position from state and
 * prevent double-dumping, but the on-chain settlement has NOT been confirmed.
 *
 * The fill handler subscribes to this event, stashes the dump details keyed
 * by `orderId`, and waits for the WS trade feed to deliver:
 *   - MINED  → emit `lp:dump-completed` (Telegram "Dump done" + DB write)
 *   - FAILED → emit `position:opened` to restore position + send Telegram alert
 *
 * This mirrors the two-phase approach used for BUY fills (MATCHED → stash,
 * MINED → act, FAILED → discard) so that `lp:dump-completed` is always
 * tied to a real on-chain event — never to a matched-but-reverted tx.
 */
export type DumpSubmittedEvent = Readonly<{
  orderId: string;
  tokenId: TokenId;
  marketId: MarketId;
  /** Matched size from the FAK response (makingAmount). */
  size: number;
  /**
   * Full position size at the time of the dump attempt — may be larger than
   * `size` when the FAK partially fills. Stored for position restoration on
   * FAILED: if `reducePositionDumped` deleted the entry because the un-filled
   * remainder was below `minOrderSize`, we must restore `originalSize` (not
   * just `size`) so the accounting is correct.
   */
  originalSize: number;
  /** Actual price achieved: takingAmount / makingAmount. */
  dumpPrice: number;
  /** Spread cost vs. original fill price: max(0, (avgFillPrice − dumpPrice) × size). */
  spreadCost: number;
  /** Weighted-avg fill price of the BUY position being dumped.
   *  Stored so the fill handler can restore the position on FAILED with the
   *  correct cost basis. */
  avgFillPrice: number;
  /** Position metadata needed for position:opened restoration on FAILED. */
  negRisk: boolean;
  makerFeeRate: number;
  tickSize: number;
  minOrderSize: number;
  /** Transaction hash(es) returned by the CLOB — present but NOT yet confirmed. */
  transactionHashes: ReadonlyArray<string>;
}>;

export type LpDumpCompletedEvent = Readonly<{
  marketId: MarketId;
  /** tokenId that was dumped (the YES token we held). */
  tokenId: TokenId;
  /** Actual price achieved on the dump. */
  dumpPrice: number;
  /** Size dumped on this FAK attempt. */
  size: number;
  /** Spread cost = |avgFillPrice - dumpPrice| × size (always ≥ 0). */
  spreadCost: number;
  /** On-chain settlement tx hash(es) returned by the exchange. */
  transactionHashes: ReadonlyArray<string>;
  timestamp: Date;
}>;

// ─── Position (inventory) Events ─────────────────────────────────────
// The LP bot is BUY-only — every fill opens or grows a long YES position.
// Positions live in `state.openPositions` and are drained by the unwind
// engine, decoupled from market lifecycle so a position survives even
// after its source market has been rotated out of `marketConfigs`.

export type PositionOpenedEvent = Readonly<{
  marketId: MarketId;
  tokenId: TokenId;
  /** Cached on the position so the unwind engine can sign without marketConfig. */
  negRisk: boolean;
  /** Cached on the position so the unwind engine can sign without marketConfig. */
  makerFeeRate: number;
  /** Cached on the position so the unwind engine can round to the market's price grid. */
  tickSize: number;
  /** Cached on the position so the dust floor matches the exchange's minOrderSize. */
  minOrderSize: number;
  /** Size added by this fill (added to any existing position on the same tokenId). */
  size: number;
  /** Fill price — used to update the weighted-avg cost basis. */
  price: number;
  timestamp: Date;
}>;

export type PositionDumpedEvent = Readonly<{
  tokenId: TokenId;
  /** Size actually matched by the FAK (may be less than attempted). */
  size: number;
  /** Actual matched price (takingAmount / makingAmount from HTTP response). */
  dumpPrice: number;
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

// ─── Market Lifecycle Events (adapted from MM bot) ────────────────────

export type MarketPhaseChangedEvent = Readonly<{
  marketId: MarketId;
  oldPhase: MarketPhase;
  newPhase: MarketPhase;
  reason: string;
  timestamp: Date;
}>;

/**
 * Reasons a market may be removed from the active set.
 *
 * Slow-scan rotations use the legacy "reward_ended" / "below_threshold" /
 * "disabled" reasons. The fast-scan tier surfaces dynamic safety conditions
 * (book got too thin, shield no longer satisfiable, etc.) using the same
 * vocabulary as `SkippedMarket.reason` so dashboards and audit logs can
 * distinguish a routine rotation from a forced safety eviction.
 */
export type MarketRemovedReason =
  // Slow-scan rotation reasons
  | "reward_ended"
  | "below_threshold"
  | "disabled"
  // Fast-scan safety eviction reasons (mirror SkippedMarket.reason).
  // Includes the static-metadata reasons (starts_too_soon, no_event_schedule,
  // token_ids) for full type-compatibility even though fast-scan only
  // re-evaluates dynamic conditions.
  | "shield_unsatisfiable"
  | "thin_dump_book"
  | "zone_too_narrow"
  | "midpoint_out_of_range"
  | "incomplete_volume_data"
  | "high_maker_fee"
  | "clob_failed"
  | "capital_too_low"
  | "starts_too_soon"
  | "no_event_schedule"
  | "token_ids";

export type MarketRemovedEvent = Readonly<{
  marketId: MarketId;
  reason: MarketRemovedReason;
  timestamp: Date;
}>;

/**
 * Emitted when an LP maker order is filled, permanently excluding the market
 * from quoting for the rest of this session. Triggers:
 *  - State: phase → FILL_TRIPPED, market removed from marketConfigs
 *  - Order manager: cancel all resting LP orders
 *  - Fill handler: execute dump FAK to go flat
 *  - Scanner: update DB status, trigger immediate rescan to fill the freed slot
 */
export type MarketFillTrippedEvent = Readonly<{
  marketId: MarketId;
  timestamp: Date;
}>;

// ─── Circuit Breaker Events ──────────────────────────────────────────
//
// Only per-market anomaly breaker remains. Portfolio-level hard stops
// (drawdown, daily loss, exposure cap) were removed — they relied on
// valuing stranded inventory in portfolio PnL, which caused spurious
// trips at boot. Per-market FILL_TRIPPED + capital allocator limits
// already cover the real failure modes.

export type CircuitTrippedEvent = Readonly<{
  marketId: MarketId;
  reason: "anomaly";
  details: string;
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
  "lp:dump-completed": [event: LpDumpCompletedEvent];
  "dump:submitted": [event: DumpSubmittedEvent];
  // Positions (inventory tracking, independent of market lifecycle)
  "position:opened": [event: PositionOpenedEvent];
  "position:dumped": [event: PositionDumpedEvent];
  // Reward scanner
  "reward:markets-updated": [event: RewardMarketsUpdatedEvent];
  "reward:scan-run": [event: ScannerRunEvent];
  "reward:earnings-fetched": [event: RewardEarningsFetchedEvent];
  // Market lifecycle
  "market:phase-changed": [event: MarketPhaseChangedEvent];
  "market:removed": [event: MarketRemovedEvent];
  "market:fill-tripped": [event: MarketFillTrippedEvent];
  // Circuit breaker
  "circuit:tripped": [event: CircuitTrippedEvent];
  "circuit:reset": [event: CircuitResetEvent];
  // System
  "snapshot:market": [event: SnapshotMarketEvent];
  "markets:refreshed": [event: MarketsRefreshedEvent];
  // Ticks
  "tick:spread": [event: TickSpreadEvent];
  "tick:risk": [event: TickRiskEvent];
};

export type BotEventName = keyof BotEvents;
