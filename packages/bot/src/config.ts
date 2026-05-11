import type { Config } from "./domain/config";

export const config: Config = {
  tickIntervalMs: 1_000,

  // ─── Operating mode ──────────────────────────────────────────────
  // "normal" runs the full LP loop (scan → quote → unwind on fills).
  // "unwind_only" disables quoting entirely: the reward scanner, LP
  // spread, and order manager engines are not started. The unwind
  // engine + orphan reconciler still run, so existing positions drain
  // and leftover LP orders are cancelled by the periodic orphan sweep.
  // Operators flip this from the dashboard's "Operating mode" radio
  // group to wind the bot down without stopping the process.
  operatingMode: "normal",

  // ─── LP Strategy ─────────────────────────────────────────────────
  lp: {
    // Depth shield scales with bid-consuming 24h notional: bidVol24h × multiplier.
    // Interpretation: multiplier × (24h/24h) ≈ target days-per-fill, so 0.4 over a
    // 24h window ⇒ ~0.6 fills/day of bid-side flow before our shield is consumed.
    // Higher multiplier ⇒ thicker shield ⇒ fewer markets qualify, fewer fills.
    // Higher multiplier ⇒ thicker shield ⇒ fewer markets qualify, fewer fills.
    depthShieldMultiplier: 0.4,
    
    // Floor for quiet markets with near-zero volume.
    depthShieldMinUsdc: 1000,

    // Tolerance applied at gate/placement sites only — markets are admitted
    // and quotes placed when in-zone depth is ≥ (1 − tolerance) × shield.
    // Absorbs the in-zone depth wobble between the scanner's read and the
    // order-manager's re-check that used to leave markets in a zombie
    // "admitted but never quoted" state. 0.2 = relaxed by 20%. Persisted
    // shieldUsdc metric and dashboard tooltip remain strict.
    depthShieldTolerancePct: 0.2,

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
  // Passive-first unwind: post a GTC postOnly SELL at max(bestAsk − tick,
  // bestBid + tick) and re-quote as the book moves. Escalate to FAK on
  // pre-event buffer, stop-loss trigger, or market lifecycle events. Poll
  // interval doubles as the retry cadence.
  unwind: {
    intervalMs: 5_000,

    // Phase-2 stop-loss trigger: if bestBid < fillPrice × (1 − stopLossThreshold),
    // bail on the passive leg and FAK immediately. Taker fees are not folded in
    // — maker rebates net them out on our LP flow.
    // Also used by the scanner for expected-cost ranking and by the cockpit
    // card to display the FAK P&L scenario.
    stopLossThreshold: 0.075,

    // Slippage allowance below the stop-loss trigger. Drives the FAK limit
    // sent on every Phase-2 tick:
    //   FAK limit = fillPrice × (1 − stopLossThreshold − maxDumpSlippage)
    //
    // Combined with stopLossThreshold, this is the maximum acceptable loss
    // per token we'll sell on adverse moves: at the defaults of 0.075 +
    // 0.05 = 0.125, we'll never sell below 87.5% of fillPrice — the
    // matching engine enforces the limit and refuses any fill below it.
    //
    // Behaviour is "FAK and retry": every tick on a tripped position
    // sends a FAK at this limit. If the book has any qualifying bid
    // ≥ limit, the engine fills against the highest one (best price
    // first). If no qualifying bid exists, the FAK fills 0 — capital
    // stays on-position and the next tick takes another shot. The
    // earlier "refuse-and-post-passive-at-zone-edge" fallback was
    // removed: it caught fills at far worse prices than this floor
    // when spikes overshot, and the slippage knob alone bounds per-fill
    // loss cleanly.
    //
    // The same floor applies to ALL Phase-2 trigger paths — stop-loss
    // panic, pre-event timer, fallback timeout, and market-removed.
    // None of them bypass the floor; in deep adverse moves the position
    // simply waits across multiple retries until the book lifts back
    // above the floor.
    //
    // Tune larger when you want exits to clear deeper spikes; tune
    // smaller to hold the line tighter at the cost of capital pinned
    // for longer. Operator-tunable from the dashboard at runtime
    // (Settings → Unwind engine → FAK slippage); this hardcoded value
    // is just the boot-time default for fresh installs with no DB row.
    maxDumpSlippage: 0.05,

    // Independent pre-event FAK threshold for open positions. Defaults to
    // the same value as `rewardScanner.skipMarketsStartingWithinHours` so
    // legacy single-knob behaviour is preserved on first boot, but the
    // dashboard can tune this lower (e.g. 2–4) when stopLossThreshold is
    // doing the heavy lifting on adverse-move protection.
    preEventFakThresholdHours: 2,

    // Fallback cap for markets with no eventStartTime (should basically
    // never fire — LP reward markets all carry event times).
    fallbackAbsoluteTimeoutMs: 24 * 60 * 60 * 1_000,
  },

  // ─── Order Sizing ────────────────────────────────────────────────
  orderSizing: {
    totalCapital: 25000,
    bypassMinOrderSizeCheck: false,
    // Allow up to 25% size drift before cancelling + replacing an order.
    // Absorbs allocatedCapital oscillations (active-set ±1 market ≈ 7% swing).
    orderSizingTolerancePct: 0.1,
  },

  // ─── Reward Scanner ──────────────────────────────────────────────
  rewardScanner: {
    pollIntervalMs: 10 * 60 * 1_000,      // 10 min — full refresh
    fastScanIntervalMs: 2.5 * 60 * 1_000, // 2.5 min — book-only re-evaluate of active set
    minRatePerDay: 13,                    // skip micro-reward markets
    // Two-sided quoting (YES + NO) doubles capital deployed per market,
    // so we cap the active set tighter than the BUY-YES-only branch.
    maxActiveMarkets: 12,

    // Category filter: enumerate every individual sport sub-tag plus
    // esports. Polymarket's tag taxonomy is FLAT, not hierarchical —
    // the `sports` parent tag only overlaps with ~12% of markets
    // tagged under specific sub-tags. Each sport has its own slug
    // and most match markets are tagged with their specific sport
    // ONLY, not also with `sports`. Verified empirically 2026-04-30.
    //
    // One API call per slug, results dedup'd by conditionId in the
    // scanner. Adding a new sport (e.g. cycling, darts) means adding
    // the slug here.
    //
    // The list below was tuned by empirically counting unique markets
    // per slug and net-of-overlap with our existing set:
    //   • Original 13 sub-tags: soccer, tennis, nba, nfl, nhl, mlb,
    //     golf, cricket, mma, baseball, basketball, football, esports
    //   • Added (additional ~395 unique markets):
    //     - rugby (+177), ufc (+80, partial overlap with mma),
    //       formula1 (+56), ice-hockey (+24, distinct from nhl —
    //       international leagues), racing (+23), rodeo (+22),
    //       boxing (+13)
    //   • Skipped (no markets or too noisy):
    //     - "sports" parent (only 12% overlap, not hierarchical)
    //     - "olympics", "skiing", "track-and-field", "fighting"
    //       (returned non-sport markets — politics/celebrity)
    //     - "table-tennis", "wrestling" (1 unique market each, not
    //       worth the API call)
    //     - "valorant", "lol", "dota", etc. (covered by `esports`)
    //     - "f1" (subset of `formula1`)
    //
    // INTENTIONALLY HARDCODED — not exposed as a runtime knob. The
    // bot's strategy (LP'ing time-bounded events with a
    // game_start_time) only fits these categories; politics / crypto /
    // weather / pop culture markets typically lack a scheduled event
    // time and are filtered by `no_event_schedule` downstream anyway,
    // so allowing operators to add them via dashboard would just add
    // noise. To change the locked set, edit this constant.
    sportsTagSlugs: [
      "soccer", "tennis", "nba", "nfl", "nhl", "mlb",
      "golf", "cricket", "mma", "baseball", "basketball",
      "football", "esports",
      "rugby", "ufc", "formula1", "ice-hockey",
      "racing", "rodeo", "boxing",
    ],

    // Scanner category gate. "sports" applies the slug filter above (one API
    // call per slug, results dedup'd by conditionId). "all" skips the filter
    // and makes a single unfiltered call to /rewards/markets/multi, returning
    // every reward-eligible market regardless of category. Dashboard-tunable.
    // Default "sports" preserves the bot's original LP-time-bounded-event
    // strategy and matches operator expectation on first deploy.
    scannerMode: "sports",

    // Skip markets whose event starts within this many hours. 8h gives a
    // window to accumulate rewards while staying well clear of pre-game
    // volatility and fill risk that spikes as kick-off approaches.
    skipMarketsStartingWithinHours: 336,

    // Tolerate up to 2 consecutive missed scans before removing an active market.
    // Prevents transient API blips from cancelling orders unnecessarily.
    absentScanTolerance: 3,

    // Challenger must beat incumbent by 15% of score to evict it.
    hysteresisMarginPct: 50,
  },

  // ─── API ─────────────────────────────────────────────────────────
  // Production hosts. As of the April 28 2026 cutover these serve v2;
  // the staging hosts (`clob-v2.polymarket.com`, `ws-subscriptions-clob-v2…`)
  // were used only during the pre-cutover smoke test and are no longer
  // referenced. Gamma + data-api are unaffected by the v2 upgrade.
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
      // pUSD (Polymarket USD) — the v2 collateral token, replacing
      // USDC.e at the April 28 2026 cutover. pUSD is a standard ERC-20
      // on Polygon, 1:1 backed by USDC, with wrapping/unwrapping
      // enforced on-chain by the CollateralOnramp/Offramp contracts.
      //
      // `getUsdcBalance()` reads the bot's pUSD balance and
      // `ensureUsdcApproved()` grants pUSD-spending allowance to the
      // v2 Exchange contracts. The auto-wrap step (`ensurePusdBalance`)
      // tops up pUSD from USDC.e at startup when the wallet is short of
      // `orderSizing.totalCapital` — operator no longer needs to wrap
      // manually.
      address: "0xc011a7e12a19f7b1f670d46f03b03f3342e82dfb",
      decimals: 6,
    },
    usdce: {
      // USDC.e on Polygon — the legacy v1 collateral. Held by operators
      // who haven't yet wrapped to pUSD. Read at startup so the bot can
      // auto-wrap the deficit (USDC.e → pUSD) if the pUSD balance is
      // below `orderSizing.totalCapital`.
      address: "0x2791bca1f2de4661ed88a30c99a7a9449aa84174",
      decimals: 6,
    },
    contracts: {
      // CTF (Conditional Tokens) — unchanged across the v1 → v2
      // migration; outcome ERC-1155 tokens still mint here.
      ctf: "0x4d97dcd97ec945f40cf65f87097ace5ea0476045",
      // v2 Exchange addresses, effective for the April 28 2026 cutover.
      // EIP-712 signed orders use these as `verifyingContract`; bumping
      // the domain version to "2" without updating these would still
      // produce signatures the v2 contract rejects.
      // v1 addresses (for reference): ctfExchange 0x4bFb41d5...8982E,
      // negRiskCtfExchange 0xC5d563A3...0f80a — only valid pre-cutover.
      ctfExchange: "0xe111180000d2663c0091e4f400237545b87b996b",
      negRiskCtfExchange: "0xe2222d279d744050d28e00520010520000310f59",
      negRiskAdapter: "0xd91e80cf2e7be2e162c6513ced06f1dd0da35296",
      // CollateralOnramp — wraps USDC.e → pUSD via
      // `wrap(address asset, address to, uint256 amount)`.
      // Called from `ensurePusdBalance()` at startup whenever the
      // wallet's pUSD balance falls below `orderSizing.totalCapital`.
      collateralOnramp: "0x93070a847efef7f70739046a929d47a521f5b8ee",
    },
    explorerTxBaseUrl: "https://polygonscan.com/tx/",
  },
};
