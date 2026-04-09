import type { Address, Hex } from "viem";

// ─── Chain & API ─────────────────────────────────────────────────────

export type ApiConfig = {
  clobUrl: string;
  wsUrl: string;
  gammaUrl: string;
  rateLimitPerMinute: number;
  placeBatchLimit: number;
  cancelBatchLimit: number;
};

export type CollateralConfig = {
  address: Address;
  decimals: number;
};

export type ContractAddresses = {
  ctf: Address;
  ctfExchange: Address;
  negRiskCtfExchange: Address;
  negRiskAdapter: Address;
};

export type ChainConfig = {
  chainId: number;
  collateral: CollateralConfig;
  contracts: ContractAddresses;
};

// ─── LP Strategy Config ──────────────────────────────────────────────

export type LpConfig = {
  /**
   * How many ticks behind the best bid/ask to place orders.
   *   0 = quote AT best bid/ask (maximum fill risk, best rewards score)
   *   1 = one tick behind (fewer fills, slightly wider spread captured)
   *   2 = two ticks behind (even fewer fills, further from best)
   * Acts as a floor: depth-shield logic may push further back, never closer.
   * Default: 0.
   */
  spreadTickOffset: number;
  /**
   * Minimum cumulative USDC value that must be queued ahead of our order.
   * The bot walks back from bestBid (for buys) / bestAsk (for sells) one tick
   * at a time, accumulating (tokens × price) at each level (including the
   * target level, since those tokens arrive before ours in FIFO order).
   * It stops as soon as the running total meets this threshold.
   *
   * Denominating in USDC makes the threshold price-independent: 400 USDC of
   * depth means the same protection whether the market is at 5¢ or 95¢.
   *
   * 0 = disabled (use spreadTickOffset only).
   * Suggested: 400 for sports markets. Adjust per market depth profile.
   */
  depthShieldUsdc: number;
};

// ─── Order Sizing ────────────────────────────────────────────────────

export type OrderSizingConfig = {
  /**
   * Total USDC budget for LP orders across all markets.
   * Dynamically divided by the number of active markets:
   *   capitalForMarket = totalCapital / activeMarketCount
   * When only 2 markets are active, each gets 5× more capital (and Q-score)
   * than when all 10 slots are full.
   */
  totalCapital: number;
  /**
   * When true, bypass the capital_too_low guard during market selection and
   * use minOrderSize as the order size floor instead of skipping the order.
   * Useful for low-capital testing where the budget is below the market's
   * minimum order size but you still want to participate.
   * Default: false.
   */
  bypassMinOrderSizeCheck?: boolean;
};

// ─── Reward Scanner ──────────────────────────────────────────────────

export type RewardScannerConfig = {
  /** How often to re-fetch the rewards API (ms). */
  pollIntervalMs: number;
  /** Minimum daily reward pool (USDC) to consider a market. */
  minRatePerDay: number;
  /** Max number of markets to run simultaneously. */
  maxActiveMarkets: number;
  /**
   * Optional tag slug whitelist for category filtering.
   * Values are passed as repeatable `tag_slug` query params to the rewards API.
   * Common slugs: "sports", "soccer", "basketball", "nfl", "nba", "baseball",
   *               "hockey", "esports", "politics", "crypto", "science".
   * When undefined, no tag filter is applied (all reward-eligible markets).
   * Example: ["sports", "esports"] — only sports and esports markets.
   */
  allowedTagSlugs?: string[];
  /**
   * Skip markets whose event starts within this many hours from now.
   * Prevents adding a market that would immediately transition to PRE_GAME_EXIT
   * without ever quoting, wasting a slot and burning a CLOB-enrich call.
   * Applies only to markets with a non-null `game_start_time`.
   * When undefined, only already-started markets are skipped.
   */
  skipMarketsStartingWithinHours?: number;
  /**
   * Minimum acceptable max-incentive-spread, in price units (0–1, post-÷100).
   * Markets with rewardsMaxSpread below this value are skipped because the
   * book-anchored spread would be too narrow to quote reliably without constant
   * order refresh churn.
   * Example: 0.02 → skip markets with a max spread below 2%.
   * When undefined, no viability check is applied.
   */
  minRewardsMaxSpread?: number;
  /**
   * Maximum expected s/v ratio for market viability under book-anchored pricing.
   * At selection time, the expected s/v is estimated from the market's spread
   * snapshot and tick size. Markets above this threshold are skipped because
   * the reward score would be negligible: score = (1 - s/v)^2.
   *
   * Default: 0.80 (score = 0.04 ≈ zero).
   * Set to 0.60 for more aggressive filtering (score < 0.16).
   */
  maxExpectedSvRatio?: number;
  /**
   * Minimum market_competitiveness value required to add a market.
   * Competitiveness represents how much qualifying LP volume exists relative
   * to what Polymarket expects. Values near the floor (0.01) mean essentially
   * no other LPs are quoting — which signals thin books and high adverse
   * selection risk (e.g. same-day sports markets), not opportunity.
   *
   * Example: 0.10 → skip markets where fewer than 10% of expected LP volume
   * is present. Filters out zero-competition markets that inflate rewardScore
   * via the floor clamp.
   * When undefined, no minimum is enforced.
   */
  minCompetitiveness?: number;
  /**
   * How many total candidates (valid + skipped) to fetch per scan for the
   * scanner debug page. Must be >= maxActiveMarkets.
   * The first maxActiveMarkets valid configs are eligible for activation;
   * the rest are shown in the debug table with outcome "slots_full".
   *
   * Default: 10.
   */
  scannerCandidateCount?: number;
};

// ─── Event Schedule ──────────────────────────────────────────────────

export type EventScheduleConfig = {
  /**
   * Cancel all orders this many minutes before the event starts.
   * Guards against adverse selection from live-event volatility.
   */
  preGameExitMinutes: number;
  /**
   * If true, re-enter with ultra-wide spreads after the event starts.
   * Only worthwhile if live reward pools are very large. Default: false.
   */
  enableLiveMode: boolean;
  /**
   * Spread ratio used during live mode (s/v). Must be > 0.70.
   * Only used when enableLiveMode = true.
   */
  liveSpreadRatio: number;
  /**
   * Number of ticks behind best bid/ask during live mode.
   * In live mode, orders are placed further from the book to reduce fill risk.
   * Default: 3.
   */
  liveTicksBehind?: number;
};

// ─── Risk Config ─────────────────────────────────────────────────────
// Global hard stops + anomaly cooldown.
// Per-market soft breakers removed — dump & reset keeps the bot flat,
// and pausing quoting forfeits reward-minutes unnecessarily.

export type RiskConfig = {
  /** Hard floor: total P&L below this → shut everything down. */
  maxPortfolioDrawdownPercent: number;
  /** Hard: daily P&L loss exceeds this → shut everything down. */
  maxDailyLossPercent: number;
  /** Soft: total position value exceeds this → trip most-exposed markets. */
  maxTotalExposurePercent: number;
  /** Cooldown (ms) before anomaly-tripped markets auto-resume. */
  anomalyCooldownMs: number;
  /** Max allowed single-tick midpoint move before the market is paused. */
  anomalyThreshold: number;
};

// ─── Per-Market Config ───────────────────────────────────────────────

type LpMarketConfigBase = {
  /** Human-readable label for logs. */
  title: string;
  /** Polymarket condition ID (hex). Used for signing orders via CTFExchange. */
  marketId: Hex;
  /** YES outcome token ID (from CLOB API). */
  yesTokenId: string;
  /** NO outcome token ID (from CLOB API). */
  noTokenId: string;
  /** Minimum order size in tokens (from rewards API rewards_min_size). */
  minOrderSize: number;
  /**
   * Maximum incentive spread in price units (0–1), from rewards API rewards_max_spread.
   * This is the v parameter in S(v,s) = ((v-s)/v)^2 × b.
   */
  rewardsMaxSpread: number;
  /** Daily USDC reward pool for this market (rate_per_day from rewards API). */
  ratePerDay: number;
  /**
   * Current LP competition level (market_competitiveness from rewards API).
   * Represents how much qualifying LP volume exists relative to what's needed
   * for full rewards. 1.0 = exactly subscribed; >1.0 = oversupplied (each LP
   * earns a smaller share). Refreshed every scanner poll cycle.
   */
  competitiveness: number;
  /**
   * Derived priority score: ratePerDay / competitiveness.
   * Higher = better reward-to-competition ratio.
   * Used by the reward scanner to rank and select markets.
   */
  rewardScore: number;
  /** Max position cap in tokens. Fills beyond this suppress the filling side. */
  maxPosition: number;
  /**
   * Scheduled event start time (ISO 8601). Orders are cancelled within
   * preGameExitMinutes of this. Null = no scheduled exit.
   */
  eventStartTime: string | null;
  /**
   * Maker fee rate in basis points for this market (from CLOB API `maker_base_fee`).
   * Must match the value embedded in the EIP-712 signed order struct, or the
   * exchange rejects the order with "invalid fee rate".
   * LP reward markets typically have 0.
   */
  makerFeeRate: number;
  /** 24-hour trading volume in USDC (from rewards API). Display-only — not used for trading decisions. */
  volume24h: number;
};

export type BinaryLpMarketConfig = LpMarketConfigBase & { negRisk: false };
export type NegRiskLpMarketConfig = LpMarketConfigBase & { negRisk: true; negRiskMarketID: string };
export type LpMarketConfig = BinaryLpMarketConfig | NegRiskLpMarketConfig;

// ─── Top-Level Config ────────────────────────────────────────────────

export type Config = {
  tickIntervalMs: number;
  lp: LpConfig;
  orderSizing: OrderSizingConfig;
  rewardScanner: RewardScannerConfig;
  eventSchedule: EventScheduleConfig;
  risk: RiskConfig;
  api: ApiConfig;
  chain: ChainConfig;
};
