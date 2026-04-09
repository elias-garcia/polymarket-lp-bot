import type { Config } from "./domain/config";

export const config: Config = {
  tickIntervalMs: 15_000,

  // ─── LP Strategy ─────────────────────────────────────────────────
  lp: {
    // 0 = quote AT best bid/ask. Set to 1 or 2 to reduce fill rate at the
    // cost of a slightly lower rewards score (further from best price).
    spreadTickOffset: 0,
    // 0 = place at best bid/ask with no depth shielding (testing mode).
    depthShieldUsdc: 0,
  },

  // ─── Order Sizing ────────────────────────────────────────────────
  orderSizing: {
    // Reduced to $50 for bug-fix validation testing (WS replay dedup fix).
    // Raise totalCapital and maxActiveMarkets together once fills/dumps
    // have been validated end-to-end in production.
    totalCapital: 10,
    // Allow market entry even when capitalPerMarket < minOrderSize threshold.
    // Orders are floored at minOrderSize (~100 tokens), so actual exposure per
    // fill is ~$50 at midpoint. Remove once capital is raised back to normal.
    bypassMinOrderSizeCheck: true,
  },

  // ─── Reward Scanner ──────────────────────────────────────────────
  rewardScanner: {
    pollIntervalMs: 10 * 60 * 1_000, // 10 min — more frequent to track rising competitiveness
    minRatePerDay: 10,                // skip micro-reward markets
    maxActiveMarkets: 2,              // expanded to 2 markets for broader testing

    // Category filter: one API call is made per slug (results are rate-sorted
    // per slug — combining them in a single request breaks the sort order).
    // Add any new sport slug here to opt into its reward pool.
    allowedTagSlugs: [
      "soccer", "tennis", "nba", "nfl", "nhl", "mlb",
      "golf", "cricket", "mma", "baseball", "basketball",
      "football", "esports",
    ],

    // Skip markets whose event starts within this many hours. Too short means the
    // market goes to PRE_GAME_EXIT before accumulating meaningful score. Too long
    // kills most sports markets since rewards activate ~24-48h before events.
    // 1h: with preGameExitMinutes=10 this gives ~50 min of quoting — worth it for
    // high-score markets (e.g. ATP Masters at 3000+ vs challenger at 239).
    skipMarketsStartingWithinHours: 2,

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

    // Fetch up to 10 candidates per scan for the scanner debug page.
    // The top maxActiveMarkets valid configs may be activated; the rest
    // are shown with outcome "slots_full".
    scannerCandidateCount: 10,
  },

  // ─── Event Schedule ──────────────────────────────────────────────
  eventSchedule: {
    preGameExitMinutes: 10,  // cancel orders 10 min before live kick-off
    enableLiveMode: false,   // pre-game only by default
    liveSpreadRatio: 0.75,   // only used when enableLiveMode = true
  },

  // ─── Risk (global hard stops + anomaly cooldown) ─────────────────
  risk: {
    // Tight limits for initial live run. Loosen once fills/dumps are
    // validated end-to-end. With $1,250 capital:
    //   maxDailyLoss = 2.5% = $31.25 max loss per day
    //   maxDrawdown  = 5%   = $62.50 max lifetime loss before hard stop
    maxPortfolioDrawdownPercent: 0.05, // hard stop: -5% total P&L
    maxDailyLossPercent: 0.025,        // hard stop: -2.5% daily P&L
    maxTotalExposurePercent: 2.0,      // soft trip: position > 2× capital
    anomalyCooldownMs: 300_000,        // 5 min pause after anomaly trip
    anomalyThreshold: 0.15,            // pause market on 15%+ single-tick midpoint move
  },

  // ─── API ─────────────────────────────────────────────────────────
  api: {
    clobUrl: "https://clob.polymarket.com",
    wsUrl: "wss://ws-subscriptions-clob.polymarket.com/ws",
    gammaUrl: "https://gamma-api.polymarket.com",
    // Self-imposed safety cap on order operations per minute (place + cancel each
    // consume one token). Polymarket's actual limits are far higher: batch place/cancel
    // allow 1,000 burst/10s and 15,000 sustained/10min. Raise this if you scale to
    // many markets with a fast tick interval and see "Rate limit hit" warnings.
    rateLimitPerMinute: 100,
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
