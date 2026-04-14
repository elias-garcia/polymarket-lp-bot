import type { Config } from "./domain/config";

export const config: Config = {
  tickIntervalMs: 1_000,

  // ─── LP Strategy ─────────────────────────────────────────────────
  lp: {
    // Depth shield scales with market activity: volume24h × multiplier.
    // At 10% of volume: $1,120/day market → $112 threshold.
    // The rewards-zone boundary acts as a natural ceiling.
    depthShieldMultiplier: 0.75,
    // Floor for quiet markets with near-zero volume.
    depthShieldMinUsdc: 3000,
    // Maximum slippage tolerated when dumping a filled position.
    // If the best bid is more than 2.5% below the fill price, the dump is aborted
    // and ASK-only quoting unwinds the position gradually instead.
    // Example: filled at 0.52 → abort dump if best bid < 0.50.
    maxDumpSlippage: 0.025,
  },

  // ─── Order Sizing ────────────────────────────────────────────────
  orderSizing: {
    totalCapital: 22000,
    bypassMinOrderSizeCheck: false,
  },

  // ─── Reward Scanner ──────────────────────────────────────────────
  rewardScanner: {
    pollIntervalMs: 5 * 60 * 1_000, // 5 min
    minRatePerDay: 50,              // skip micro-reward markets
    maxActiveMarkets: 6,

    // Category filter: one API call is made per slug (results are rate-sorted
    // per slug — combining them in a single request breaks the sort order).
    // Add any new sport slug here to opt into its reward pool.
    allowedTagSlugs: [
      "soccer", "tennis", "nba", "nfl", "nhl", "mlb",
      "golf", "cricket", "mma", "baseball", "basketball",
      "football", "esports",
    ],

    // Skip markets whose event starts within this many hours. 12h gives a clean
    // window to accumulate rewards while staying well clear of pre-game volatility
    // and fill risk that spikes as kick-off approaches.
    skipMarketsStartingWithinHours: 6,

    // Minimum max-incentive-spread in price units (post-÷100 conversion).
    // Below 2% (0.02) our target spread of 35% × 0.02 = 0.7% is too thin to
    // provide real liquidity and any tick noise flips the comfort band constantly.
    minRewardsMaxSpread: 0.02,
    // Maximum expected s/v ratio under book-anchored pricing.
    // Markets where (marketSpread + 2×tick) / (2×v) exceeds this are skipped.
    // At 0.80, score = (1-0.80)^2 = 0.04 — effectively zero rewards.
    maxExpectedSvRatio: 0.60,

    // Minimum competitiveness to enter a market. Values near 0.01 (the API
    // floor) mean almost no other LPs are quoting — typically same-day sports
    // with high adverse selection risk. 0.10 = require at least 10% of expected
    // LP volume before we join.
    minCompetitiveness: 0.10,

    // Tolerate up to 2 consecutive missed scans before removing an active market.
    // Prevents transient API blips from cancelling orders unnecessarily.
    absentScanTolerance: 3,

    // All genuine LP reward markets carry 0 bps maker fees.
    // Any non-zero value is an anomaly — skip it to avoid paying fees on fills.
    maxMakerFeeBps: 1000,

    // Weight for current-activity fill risk in the composite score.
    // recentFillRisk = p90(last-50-trade notionals) / shieldUsdc
    // compositeScore = rewardScore / (1 + fillRisk + recentFillRiskWeight × recentFillRisk)
    // 1.0 = equal weight to historical fill risk; raise to 2.0 to be more
    // aggressive about penalising markets with large recent trades.
    recentFillRiskWeight: 2.0,

    // Force-evict an ACTIVE market that has had 0 resting orders for this long.
    // Handles markets stuck in depth-shield limbo with no automatic exit path.
    stuckMarketThresholdMs: 60_000, // 60 s

  },

  // ─── Risk (global hard stops + anomaly cooldown) ─────────────────
  risk: {
    // Hard stops scaled for $3,000 capital:
    //   maxDailyLoss =  1% =  $30/day before daily halt
    //   maxDrawdown  = 10% = $300 lifetime loss before emergency stop
    maxPortfolioDrawdownPercent: 0.10, // hard stop: -10% total P&L  ($300)
    maxDailyLossPercent: 0.01,         // hard stop:  -1% daily P&L   ($30)
    maxTotalExposurePercent: 2.0,      // soft trip: position > 2× capital
    anomalyCooldownMs: 300_000,        // 5 min pause after anomaly trip
    anomalyThreshold: 0.15,            // pause market on 15%+ single-tick midpoint move
  },

  // ─── API ─────────────────────────────────────────────────────────
  api: {
    clobUrl: "https://clob.polymarket.com",
    wsUrl: "wss://ws-subscriptions-clob.polymarket.com/ws",
    gammaUrl: "https://gamma-api.polymarket.com",
    placeBatchLimit: 15,
    cancelBatchLimit: 3_000,
  },

  // ─── Chain ───────────────────────────────────────────────────────
  chain: {
    chainId: 137,
    collateral: {
      address: "0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174",
      decimals: 6,
    },
    contracts: {
      ctf: "0x4D97DCd97eC945f40cF65F87097ACe5EA0476045",
      ctfExchange: "0x4bFb41d5B3570DeFd03C39a9A4D8dE6Bd8B8982E",
      negRiskCtfExchange: "0xC5d563A36AE78145C45a50134d48A1215220f80a",
      negRiskAdapter: "0xd91E80cF2E7be2e162c6513ceD06f1dD0dA35296",
    },
  },
};
