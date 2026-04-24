import type { Config } from "./domain/config";

export const config: Config = {
  tickIntervalMs: 1_000,

  // ─── LP Strategy ─────────────────────────────────────────────────
  lp: {
    // Depth shield scales with bid-consuming 12h notional: bidVol12h × multiplier.
    // Interpretation: multiplier × (12h/24h) ≈ target days-per-fill, so 0.4 over a
    // 12h window ⇒ ~1.25 fills/day of bid-side flow before our shield is consumed.
    // Higher multiplier ⇒ thicker shield ⇒ fewer markets qualify, fewer fills.
    // Higher multiplier ⇒ thicker shield ⇒ fewer markets qualify, fewer fills.
    depthShieldMultiplier: 0.4,
    
    // Floor for quiet markets with near-zero volume.
    depthShieldMinUsdc: 1000,

    // Periodic cancel-and-repost. Every 30s per market, offset by a deterministic
    // per-market random number of seconds in [1, 29], so the fleet isn't synced
    // and no market fires at the :00 reward-snapshot second. Bounds FIFO queue
    // staleness (other LPs cancel ahead of us without WS notification), which
    // directly reduces unwanted-fill rate when combined with the depth shield.
    // Set intervalMs: 0 to disable. BUY-side only — unwind SELLs are immune.
    periodicRepost: {
      intervalMs: 30_000,
    },

    // Two-sided quoting: fraction of per-market capital allocated to the NO
    // BUY (ask-side of the merged book). 0.5 = symmetric 50/50 split between
    // YES BUY and NO BUY. Tune only if one side is systematically thinner.
    askSideCapitalRatio: 0.5,
  },

  // ─── Unwind engine ───────────────────────────────────────────────
  // Passive-first unwind: post a GTC postOnly SELL at max(bestAsk − 1¢, fillPrice)
  // and re-quote as the book moves. Escalate to FAK on timeout, panic slippage,
  // or market lifecycle events. Poll interval doubles as the retry cadence.
  unwind: {
    intervalMs: 5_000,

    // Phase-2 panic trigger: if bestBid < fillPrice × (1 − maxDumpSlippage),
    // bail on the passive leg and FAK immediately. Also used by the scanner
    // for expected-cost ranking.
    maxDumpSlippage: 0.05,

    // Phase-1 time budget (90 min). If the passive ASK hasn't fully filled by
    // then, escalate to FAK regardless of slippage. Sized for the 24h–8h
    // quoting window where adverse selection is minimal.
    passiveUnwindTimeoutMs: 90 * 60 * 1_000,
  },

  // ─── Order Sizing ────────────────────────────────────────────────
  orderSizing: {
    totalCapital: 20,
    bypassMinOrderSizeCheck: true,
    // Allow up to 25% size drift before cancelling + replacing an order.
    // Absorbs allocatedCapital oscillations (active-set ±1 market ≈ 7% swing).
    orderSizingTolerancePct: 0.15,
  },

  // ─── Reward Scanner ──────────────────────────────────────────────
  rewardScanner: {
    pollIntervalMs: 15 * 60 * 1_000, // 15 min — full refresh
    fastScanIntervalMs: 2 * 60 * 1_000,     // 2 min — book-only re-evaluate of active set
    minRatePerDay: 50,              // skip micro-reward markets
    maxActiveMarkets: 2,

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
