import type { Config } from "./domain/config";

export const config: Config = {
  tickIntervalMs: 1_000,

  // ─── LP Strategy ─────────────────────────────────────────────────
  lp: {
    // Depth shield scales with bid-consuming 24h notional: bidVol24h × multiplier.
    // Interpretation: multiplier ≈ target days-per-fill, so 0.5 ⇒ ~2 fills/day
    // of bid-side flow must arrive before our shield-sized depth is consumed.
    // Higher multiplier ⇒ thicker shield ⇒ fewer markets qualify, fewer fills.
    depthShieldMultiplier: 0.4,
    
    // Floor for quiet markets with near-zero volume.
    depthShieldMinUsdc: 5000,
    
    // Maximum slippage tolerated when dumping a filled position.
    // If the best bid is more than 2.5% below the fill price, the dump is aborted
    // and ASK-only quoting unwinds the position gradually instead.
    // Example: filled at 0.52 → abort dump if best bid < 0.50.
    maxDumpSlippage: 0.025,

    // Periodic cancel-and-repost. Every 30s per market, offset by a deterministic
    // per-market random number of seconds in [1, 29], so the fleet isn't synced
    // and no market fires at the :00 reward-snapshot second. Bounds FIFO queue
    // staleness (other LPs cancel ahead of us without WS notification), which
    // directly reduces unwanted-fill rate when combined with the depth shield.
    // Set intervalMs: 0 to disable.
    periodicRepost: {
      intervalMs: 30_000,
    },
  },

  // ─── Unwind engine ───────────────────────────────────────────────
  // Poll interval for the unwind loop. Every tick it tries to FAK-dump
  // every entry in state.openPositions. Shorter = faster exit, more API
  // traffic; longer = slower exit, more slippage exposure on adverse drift.
  unwind: {
    intervalMs: 5_000,
  },

  // ─── Order Sizing ────────────────────────────────────────────────
  orderSizing: {
    totalCapital: 25000,
    bypassMinOrderSizeCheck: false,
    // Allow up to 25% size drift before cancelling + replacing an order.
    // Absorbs allocatedCapital oscillations (active-set ±1 market ≈ 7% swing).
    orderSizingTolerancePct: 0.25,
  },

  // ─── Reward Scanner ──────────────────────────────────────────────
  rewardScanner: {
    pollIntervalMs: 15 * 60 * 1_000, // 15 min — full refresh
    fastScanIntervalMs: 2 * 60 * 1_000,     // 2 min — book-only re-evaluate of active set
    minRatePerDay: 50,              // skip micro-reward markets
    maxActiveMarkets: 10,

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
    skipMarketsStartingWithinHours: 8,

    // Tolerate up to 2 consecutive missed scans before removing an active market.
    // Prevents transient API blips from cancelling orders unnecessarily.
    absentScanTolerance: 3,

    // All genuine LP reward markets carry 0 bps maker fees.
    // Any non-zero value is an anomaly — skip it to avoid paying fees on fills.
    maxMakerFeeBps: 1000,

    // Challenger must beat incumbent by 15% of score to evict it.
    hysteresisMarginPct: 50,
  },

  // ─── Risk (global hard stops + anomaly cooldown) ─────────────────
  risk: {
    anomalyCooldownMs: 300_000,        // 5 min pause after anomaly trip
    anomalyThreshold: 0.15,            // pause market on 15%+ single-tick midpoint move
  },

  // ─── API ─────────────────────────────────────────────────────────
  api: {
    clobUrl: "https://clob.polymarket.com",
    wsUrl: "wss://ws-subscriptions-clob.polymarket.com/ws",
    gammaUrl: "https://gamma-api.polymarket.com",
    dataApiUrl: "https://data-api.polymarket.com",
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
    explorerTxBaseUrl: "https://polygonscan.com/tx/",
  },
};
