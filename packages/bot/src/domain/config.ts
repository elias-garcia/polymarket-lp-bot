import type { Address, Hex } from "viem";

// ─── Chain & API ─────────────────────────────────────────────────────

export type ApiConfig = {
  clobUrl: string;
  wsUrl: string;
  gammaUrl: string;
  /** Polymarket data-api base URL (no trailing slash). Source of truth for
   *  user positions on boot — the bot rebuilds openPositions from this. */
  dataApiUrl: string;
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
  /**
   * v2 Collateral Onramp — wraps USDC.e into pUSD (1:1, enforced
   * on-chain) via `wrap(address asset, address to, uint256 amount)`.
   * The bot calls this at startup from `ensurePusdBalance()` to top up
   * the wallet's pUSD when it falls below `orderSizing.totalCapital`,
   * so API-only operators no longer need to wrap manually before
   * pointing the bot at v2.
   */
  collateralOnramp: Address;
};

export type ChainConfig = {
  chainId: number;
  collateral: CollateralConfig;
  /**
   * USDC.e — the legacy v1 collateral, still held by operators who haven't
   * yet wrapped to pUSD. The bot reads this balance at startup and, if the
   * pUSD balance is below `orderSizing.totalCapital`, auto-wraps the
   * deficit via the CollateralOnramp.
   */
  usdce: CollateralConfig;
  contracts: ContractAddresses;
  /**
   * Block-explorer base URL for transaction hashes, with trailing slash.
   * Used by the Telegram notifier to render clickable links for on-chain
   * dump confirmations. Example: "https://polygonscan.com/tx/".
   */
  explorerTxBaseUrl: string;
};

// ─── LP Strategy Config ──────────────────────────────────────────────

export type LpConfig = {
  /**
   * Fraction of the market's 24h USDC volume that must be queued ahead of our
   * order as a depth shield. The bot walks back from bestBid (for buys) one
   * tick at a time, accumulating (tokens × price) at each level. It stops as
   * soon as the running total meets `volume24h × depthShieldMultiplier`.
   *
   * Scaling with volume: at 10% a $1,120/day market requires ~$112 of shield.
   * The rewards-zone boundary acts as a natural ceiling — if the shield can't
   * be satisfied within the zone, the order is skipped entirely.
   * Combined with `depthShieldMinUsdc` via max(), so both always apply.
   * Suggested: 0.10 (10% of 24h volume).
   */
  depthShieldMultiplier: number;
  /**
   * Minimum depth shield in USDC, applied when `volume24h × multiplier` would
   * be too small (e.g. new or very low-volume markets). Ensures every market
   * has at least baseline protection.
   *
   * Suggested: 100.
   */
  depthShieldMinUsdc: number;
  /**
   * Tolerance applied to the strict shield at every *gate* / *placement* site
   * (scanner admit check + order-manager placement walk). A value of 0.20 means
   * markets are admitted and quotes placed when in-zone depth is ≥ 80% of the
   * strict shield. Strict shield is still used for the persisted shield metric
   * and dashboard tooltip — this knob only relaxes the runtime gates.
   *
   * Why: between the scanner sampling depth and the order-manager re-checking
   * it on its own tick, in-zone depth wobbles a few percent. Without tolerance,
   * a market that passes scan at 1.01× shield can fail the order-manager at
   * 0.99× and produce a zombie active slot with no quote. 20% absorbs that
   * noise without materially weakening the shield's purpose (a 20% reduction
   * still requires the bulk of the shield depth to be present).
   *
   * Domain: [0, 1). 0 disables the tolerance (strict gate). Values ≥ 1 are
   * clamped — operators wanting to disable the shield entirely should set
   * `depthShieldMultiplier = 0` and `depthShieldMinUsdc = 0` instead.
   *
   * Suggested: 0.20.
   */
  depthShieldTolerancePct: number;
  /**
   * Periodic cancel-and-repost interval in milliseconds. Every `intervalMs` the
   * order manager cancels all resting LP orders for a market and lets the next
   * reconcile tick place fresh ones. This bounds how long our order can be
   * queue-stale (other LPs cancel ahead of us without WS notification, so our
   * FIFO position silently degrades over time).
   *
   * Each market's timer is offset by a deterministic per-market number of
   * seconds inside `[1, intervalSec - 1]`, so the fleet never re-posts in
   * lockstep AND never fires at `:00` where reward snapshots are more obvious.
   *
   * Set `intervalMs: 0` (or any non-positive value) to disable periodic repost
   * entirely — the bot will keep orders resting indefinitely (pre-2026 behaviour).
   *
   * Suggested: 30_000 (30s).
   */
  periodicRepost: {
    /** Base interval in ms between scheduled reposts per market. */
    intervalMs: number;
  };
  /**
   * Fraction of per-market `allocatedCapital` that goes to the NO BUY (ask
   * side in the merged-book view). Two-sided quoting is always on; this
   * knob lets us bias capital between sides if one side is systematically
   * thinner. Default 0.5 (equal 50/50 split — symmetric, maximises the
   * min(Q_one, Q_two) component of the reward formula).
   *
   * Domain: [0, 1]. A value of 0 disables NO BUYs (reverts to YES-only
   * quoting — useful only for regression testing). A value of 1 disables
   * YES BUYs. Both extremes return us to the 1/3 one-sided penalty regime.
   */
  askSideCapitalRatio: number;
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
   * place orders even if the computed size is below rewards_min_size.
   * Set to true only for low-capital testing. Default: false.
   */
  bypassMinOrderSizeCheck: boolean;
  /**
   * Maximum fractional size difference (0–1) between a desired order and a
   * resting order before the bot cancels and replaces. Prevents cancel+replace
   * storms caused by small `allocatedCapital` oscillations (e.g. active-set
   * growing/shrinking by one market changes capital per market by ~7%).
   *
   * Example: 0.10 means a resting order of 2,381 tokens is kept when the
   * desired size is anywhere in [2,143, 2,619] (±10%).
   *
   * Set to 0 to require exact size equality (original behaviour).
   * Default: 0.10 (10%).
   */
  orderSizingTolerancePct: number;
};

// ─── Reward Scanner ──────────────────────────────────────────────────

export type RewardScannerConfig = {
  /** How often to re-fetch the rewards API (ms). Slow tick. */
  pollIntervalMs: number;
  /**
   * Fast tick — how often to re-fetch the order book for currently-active
   * markets and re-evaluate them against the cached metadata snapshot.
   * Catches stuck-shield / thin-dump-book / spread-blowout conditions on
   * a shorter cadence instead of waiting up to `pollIntervalMs` for the
   * next slow refresh. Must be less than `pollIntervalMs`.
   * Suggested: 30_000.
   */
  fastScanIntervalMs: number;
  /** Minimum daily reward pool (USDC) to consider a market. */
  minRatePerDay: number;
  /** Max number of markets to run simultaneously. */
  maxActiveMarkets: number;
  /**
   * The set of sports/esports category slugs the bot is willing to quote
   * when running in `scannerMode === "sports"`. Values are passed as
   * repeatable `tag_slug` query params to the rewards API (one HTTP call
   * per slug, results dedup'd by conditionId).
   *
   * Common slugs: "soccer", "tennis", "nba", "nfl", "nhl", "mlb", "esports",
   *               "ufc", "rugby", "formula1", etc.
   *
   * The actual list passed to the adapter at runtime is determined by
   * `scannerMode`:
   *   • "sports" → these slugs
   *   • "all"    → empty array (one unfiltered call, every reward market)
   *
   * Hardcoded in src/config.ts and not dashboard-editable; operators flip
   * categories on/off via the mode toggle. Renamed from `allowedTagSlugs`
   * for clarity once the "all" mode made the old name misleading — the
   * list is no longer the "allowed" set in every mode, only the sports-mode
   * one.
   */
  sportsTagSlugs: string[];
  /**
   * Scanner category gate.
   *
   *   • "sports" — restrict the candidate pool to the categories listed in
   *                `sportsTagSlugs` (one rewards-API call per slug, dedup'd).
   *                Default. Matches the bot's original strategy of LP'ing
   *                time-bounded sports/esports markets where every market
   *                has a `game_start_time` and a clear unwind deadline.
   *   • "all"    — query the rewards API once with no `tag_slug` filter,
   *                returning every reward-eligible market regardless of
   *                category. Politics/crypto/weather markets typically lack
   *                `game_start_time` and are filtered downstream by
   *                `no_event_schedule`, but markets with an `endDateIso`
   *                (e.g. season-winner outright bets) survive and may be
   *                LP'd. Use this when you want maximum candidate breadth.
   *
   * The toggle drives the slug-vs-no-slug decision at adapter wire-up time.
   * The hardcoded slug list (`sportsTagSlugs` above) is consulted only when
   * mode is "sports".
   */
  scannerMode: "sports" | "all";
  /**
   * Skip markets whose event starts within this many hours from now.
   * Prevents adding a market that will be removed on the next scanner cycle
   * without ever quoting, wasting a slot and burning a CLOB-enrich call.
   * Applies only to markets with a non-null `game_start_time`.
   * Suggested: 8 (skip markets starting within the next 8 hours).
   */
  skipMarketsStartingWithinHours: number;
  /**
   * Number of consecutive scans a currently-active market must be absent from
   * the rewards API before it is removed. Protects against transient API blips
   * where a market temporarily disappears but reappears on the next poll.
   *
   * A value of 2 means the market survives 1 missed scan and is only removed
   * if it is still absent on the following scan (~10 min with a 5 min poll).
   * Set to 1 to remove immediately.
   */
  absentScanTolerance: number;
  /**
   * Hysteresis — a challenger must beat the incumbent by at least this
   * percent of the incumbent's composite score to evict it. Kills the
   * 2.75↔2.76 thrash where two markets swap slot every scan.
   * A value of 0 degenerates to strict top-N (any improvement evicts).
   * Suggested: 15.
   */
  hysteresisMarginPct: number;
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
  /**
   * Minimum price increment from the CLOB API (e.g. 0.01 or 0.001).
   * Used by the LP spread and order-manager engines to snap prices to the
   * correct grid. Must come from the CLOB API — the WS only emits
   * `tick_size_change` when it changes, so markets that have always had a
   * non-default tick never trigger that event and would stay at the 0.01
   * default if we didn't carry the correct value here.
   */
  tickSize: number;
  /** Minimum order size in tokens to qualify for rewards (from rewards API rewards_min_size). */
  minOrderSize: number;
  /**
   * Minimum order size in tokens accepted by the CLOB exchange
   * (from CLOB API `minimum_order_size`). Used as the floor for dump orders
   * in the unwind engine — below this the exchange rejects the FAK.
   * Distinct from `minOrderSize` which is the rewards qualification threshold
   * and can be much larger (e.g. 1000 vs 5).
   * Falls back to 5 when unknown (most common floor on Polymarket).
   */
  clobMinOrderSize: number;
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
   * Scheduled event start time (ISO 8601). Informational only — used for
   * display in the scanner debug page. Null = no known event start.
   */
  eventStartTime: string | null;
  /**
   * Polymarket event slug (from the rewards API's `event_slug`). Used by the
   * dashboard to link the market title to its polymarket.com page:
   *   https://polymarket.com/event/{eventSlug}
   * Null when the slug is missing from the upstream response (pre-existing
   * rows before this column was added, or the rare rewards-API market without
   * one). Persisted so links survive bot restarts.
   */
  eventSlug: string | null;
  /**
   * Human-readable outcome names for the YES and NO legs:
   *   - Binary YES/NO market: 'Yes' / 'No'.
   *   - negRisk match market: the player/team names (e.g. 'Antoine
   *     Ghibaudo' / 'Andrej Nedic'), so the cockpit can show
   *     'BUY (Ghibaudo)' alongside the generic YES label without
   *     looking up the sibling market at render time.
   * Null on legacy rows that pre-date this column — the UI degrades
   * to YES/NO when missing.
   */
  outcomeYes: string | null;
  outcomeNo: string | null;
  /**
   * Maker fee rate in basis points for this market (from CLOB API `maker_base_fee`).
   * Must match the value embedded in the EIP-712 signed order struct, or the
   * exchange rejects the order with "invalid fee rate".
   * LP reward markets typically have 0.
   */
  makerFeeRate: number;
  /** 24-hour trading volume in USDC (from rewards API). Two-sided, diagnostic only. */
  volume24h: number;
  /**
   * 24-hour bid-consuming notional in YES-side USDC, derived from public trades:
   *   Σ (yesPrice × size) over YES taker-SELL + NO taker-BUY (merged-book).
   * The base for the YES-side depth-shield and the flow metric that
   * threatens our resting YES BUY.  Falls back to `volume24h / 2` when
   * the /trades fetch is unavailable.
   */
  bidVol24h: number;
  /**
   * 24-hour ASK-consuming notional in NO-side USDC. Mirror of `bidVol24h`
   * for the NO BUY leg under two-sided quoting:
   *   Σ (noPrice × size) over NO taker-SELL + YES taker-BUY (merged-book).
   * Threatens our resting NO BUY. Notional is summed in NO prices so the
   * value is comparable to the NO-side shield (also denominated in NO USDC).
   * Falls back to `volume24h / 2` when /trades is unavailable.
   */
  askVol24h: number;
  /**
   * USDC depth at the best bid level (sum of tokens × price for all orders at best bid).
   * Measures how much capital shields our BUY order from being filled.
   */
  depthBidUsdc: number;
  /**
   * USDC depth at the best ask level (sum of tokens × price for all orders at best ask).
   * Measures how much capital shields our SELL order from being filled.
   */
  depthAskUsdc: number;
  /**
   * USDC liquidity queued strictly ahead of our order at the shielded
   * placement tick — the actual FIFO protection on our resting BUY.
   *
   *   queueAheadUsdc = Σ (size × price) from bestBid down to (and including)
   *                    the first tick where cumulative in-zone depth ≥ shieldUsdc
   *
   * Used as the denominator of `fillRisk`. Computed after stripping the bot's
   * own resting BUY (if any) so we never count ourselves as protection.
   * Falls back to 0 when the live book is unavailable; in that case fillRisk
   * is also 0 (the shield-unsatisfiable gate surfaces the market separately).
   */
  queueAheadUsdc: number;
  /**
   * Mirror of `queueAheadUsdc` for the NO BUY leg under two-sided quoting.
   * Computed on the mirrored book (NO bids = YES asks at 1−p) using the
   * NO-side shield (`shieldUsdcNo`), denominated in NO-side USDC so it's
   * directly comparable to the NO-side flow (`askVol24h`).
   *
   * Falls back to 0 when the live book is unavailable.
   */
  noQueueAheadUsdc: number;
  /**
   * Combined fill risk in queue-eats per hour across both legs of two-sided
   * quoting (YES BUY + NO BUY). Each leg is computed from the side-specific
   * trade flow and queue-ahead, then summed because either leg filling counts
   * as a fill in our dump-cost accounting:
   *
   *   bidLeg = (bidConsumingNotional / effectiveWindowH) / queueAheadUsdc
   *   askLeg = (askConsumingNotional / effectiveWindowH) / noQueueAheadUsdc
   *   fillRisk = bidLeg + askLeg
   *
   * Where bid-consuming notional is denominated in YES USDC and ask-consuming
   * notional in NO USDC, each divided by their own queue (also in their
   * native USDC), so the rates are unitless queue-eats/h and additive.
   *
   * 1 queue-eat/hour ≈ 1 fill/hour. Drives expectedFillsPerDay and the
   * downstream dump-cost in `compositeScore`. Falls back to 0 when trade or
   * book data is unavailable on either side.
   */
  fillRisk: number;
  /**
   * Estimated fraction of the reward pool our capital will capture, based on the
   * actual S(v,s) = ((v-s)/v)² × size scoring formula from the rewards spec.
   *
   * marketShareFactor = our_Q / (existing_Q + our_Q), where
   *   our_Q      = ((v - s_our) / v)² × (capitalPerMarket / bestBid)
   *   existing_Q = Σ_p [((v - s_p) / v)² × size_p]  for each bid level p in zone
   *   s_our      = liveSpread / 2  (we place at best bid)
   *   s_p        = midpoint − p    (distance of existing level from midpoint)
   *
   * 1.0 = we'd own the whole pool (empty zone). Near 0 = heavily diluted.
   * A market with high rewardScore but tiny marketShareFactor earns almost nothing
   * in practice — e.g. $1k of capital in a zone already holding $100k.
   */
  marketShareFactor: number;
  /**
   * Expected daily LP reward in USDC: ratePerDay × marketShareFactor.
   * Dollar-denominated reward estimate before subtracting fill costs.
   */
  expectedDailyReward: number;
  /**
   * Expected number of fills per day: 24 × fillRisk (shield-fulls per hour).
   * Conservative upper bound — actual fills ≤ this when other LPs refill the
   * queue between fills.
   */
  expectedFillsPerDay: number;
  /**
   * Expected daily USD cost of dump-slippage losses on fills:
   * expectedFillsPerDay × capitalPerMarket × stopLossThreshold.
   * Conservative upper bound (uses the abort threshold rather than the
   * average realised slippage).
   */
  dumpCostPerDay: number;
  /**
   * Expected daily USD cost of maker fees on fills:
   * expectedFillsPerDay × capitalPerMarket × (makerFeeRate / 10_000).
   * Zero for the typical 0-bps reward markets.
   */
  feeCostPerDay: number;
  /**
   * Net composite ranking score in USDC/day:
   *   compositeScore = expectedDailyReward − dumpCostPerDay − feeCostPerDay
   *
   * Dollar-denominated risk-adjusted EV — scanner sorts markets by this DESC
   * and enters the top N. Can be negative for negative-EV markets (expected
   * costs exceed expected rewards).
   */
  compositeScore: number;
  /**
   * YES-leg depth shield threshold in YES USDC —
   *   max(bidVol24h × depthShieldMultiplier, depthShieldMinUsdc).
   * Drives the YES BUY's `shieldedBidPrice` placement walk.
   */
  shieldUsdc: number;
  /**
   * NO-leg depth shield threshold in NO USDC —
   *   max(askVol24h × depthShieldMultiplier, depthShieldMinUsdc).
   * Mirror of `shieldUsdc` for the NO BUY leg. Must be a separate value
   * because the same physical level prices very differently in YES vs NO
   * USDC space (e.g. 3,100 tokens × $0.87 = $2,697 vs × $0.13 = $403),
   * so a single shield across both legs would diverge from the runtime
   * placement on every asymmetric market.
   */
  shieldUsdcNo: number;
  /**
   * USDC capital allocated to this market at the time the scanner last ran.
   * Computed as: totalCapital / activeMarketCount (at scan time).
   * Stored on the config so the order manager can size orders without
   * dynamically recomputing — eliminating the need to rebalance all markets
   * the instant activeCount changes. Capital adjusts on the scanner's natural
   * cadence (slow scan every pollIntervalMs, or sooner after evictions).
   */
  allocatedCapital: number;
};

export type BinaryLpMarketConfig = LpMarketConfigBase & { negRisk: false };
export type NegRiskLpMarketConfig = LpMarketConfigBase & { negRisk: true; negRiskMarketID: string };
export type LpMarketConfig = BinaryLpMarketConfig | NegRiskLpMarketConfig;

// ─── Top-Level Config ────────────────────────────────────────────────

/**
 * Unwind engine tuning.
 *
 * Two-phase unwind on every filled position:
 *
 *   Phase 1 — passive ASK (default): the bot posts a GTC postOnly SELL for the
 *   remaining position at `max(bestAsk − 1 tick, fillPrice)` and re-quotes as
 *   the book moves. Goal: exit at or above entry, capturing half the spread
 *   (or all of it) instead of paying it to a taker.
 *
 *   Phase 2 — FAK fallback: escalates to an aggressive FAK SELL at best bid
 *   when any of the following trips:
 *     • pre-event buffer: now ≥ eventStart − preEventFakBufferMs
 *     • best bid drops below `fillPrice × (1 − stopLossThreshold)` (panic)
 *     • market lifecycle event (pre-game cutoff, market removed, bot shutdown)
 *
 * The tick interval IS the retry — partial fills, slippage rejections, and
 * HTTP errors simply roll forward to the next tick.
 */
export type UnwindConfig = {
  /** Poll interval for the unwind loop (ms). */
  intervalMs: number;
  /**
   * Stop-loss threshold — max acceptable unrealized loss as a fraction of the
   * original fill price (0–1). When the best bid drops below
   * `fillPrice × (1 − stopLossThreshold)`, the engine abandons the passive
   * ASK and sweeps the bid book with a FAK. The FAK itself carries only a
   * `hardSafetyFloorPct` guard (coarse fat-finger protection); the real
   * downside limit lives here.
   *
   * Taker fees are NOT folded into this comparison: Polymarket's maker
   * rebate program (~20–25% of maker notional back as USDC) offsets the
   * 0.03–0.072% per-FAK taker fee by orders of magnitude on net, so
   * subtracting fees from the trigger bid would just push operators to
   * re-tune `stopLossThreshold` to compensate.
   *
   * Example: fillPrice = 0.52, stopLossThreshold = 0.05
   *   → floor = 0.494. A best bid < 0.494 triggers Phase 2 FAK.
   *
   * Also referenced by the scanner for expected-cost ranking and by the
   * cockpit card to display the FAK P&L scenario.
   * Suggested: 0.05 (5% acceptable loss).
   */
  stopLossThreshold: number;
  /**
   * Execution slippage tolerance BEYOND the stop-loss trigger, as a fraction
   * of fillPrice (0–1). When a stop-loss-triggered FAK would clear through
   * bids below `fillPrice × (1 − stopLossThreshold − maxDumpSlippage)`, the
   * FAK refuses this tick and waits for the book to recover. Forced-exit
   * paths (pre-event timeout, market removed, absolute fallback timeout)
   * skip this check entirely — those MUST exit regardless of book quality.
   *
   * Example: stopLossThreshold = 0.10, maxDumpSlippage = 0.05, fill = 0.39
   *   → trigger at bestBid < 0.351 (10% down)
   *   → FAK refuses at bestBid < 0.3315 (15% down)
   *   → 1.5¢ "slippage band" between trigger and refuse
   *
   * This is the classic bid-vs-expected execution gap. The stop-loss says
   * "I'm OK locking in a 10% loss"; this says "but not more than 15% total
   * if the book is a mess — wait instead."
   *
   * Suggested: 0.05 (5% slippage window past the trigger).
   */
  maxDumpSlippage: number;
  /**
   * Pre-event FAK threshold (hours). When `now ≥ eventStart − threshold`
   * for an open position, the unwind engine abandons the passive ASK leg
   * and sweeps the bid book with a FAK. Independent of the scanner's
   * `skipMarketsStartingWithinHours` knob (which controls when to *stop
   * entering* new markets) so each can be tuned separately:
   *
   *   - Higher value (closer to the scanner's threshold) → more
   *     conservative; force-exit positions earlier as the event approaches.
   *   - Lower value → more aggressive; with `stopLossThreshold` already
   *     guarding against adverse price moves, you can hold positions
   *     closer to the event and still capture passive-ASK upside.
   *
   * Set ≤ 0 to disable the pre-event gate entirely (Phase 2 fires only
   * on stop-loss / market-removed / shutdown). Suggested: 8 (matches the
   * scanner's default — no behavioural change vs the old single-knob
   * setup, but you can tune from the dashboard).
   */
  preEventFakThresholdHours: number;
  /**
   * Fallback absolute elapsed timeout (ms) for positions on markets that have
   * no scheduled event time (`eventStartTime === null`). Should be a
   * conservative upper bound on how long the bot ever wants to passively
   * hold a position. Suggested: 86_400_000 (24 hours).
   */
  fallbackAbsoluteTimeoutMs: number;
};

/**
 * Top-level operating mode.
 *
 *   • "normal"      — full LP behaviour. The reward scanner discovers
 *                     markets, the LP spread + order manager engines
 *                     quote them, and the unwind engine drains any
 *                     fills.
 *   • "unwind_only" — quoting is OFF. The reward scanner, LP spread, and
 *                     order manager engines are not started, so no new
 *                     orders are ever placed. The unwind engine still
 *                     runs (so existing positions drain to exit), and
 *                     the periodic orphan reconciler still runs (so
 *                     LP orders that were live at the time of the mode
 *                     flip get cancelled within a minute as orphans).
 *
 * Operators flip this from the dashboard to wind the bot down without
 * stopping the process — useful for end-of-week shutdowns, planned
 * maintenance windows, or "let me empty out before pausing".
 */
export type OperatingMode = "normal" | "unwind_only";

export type Config = {
  tickIntervalMs: number;
  /**
   * Operating mode — see `OperatingMode` for semantics. Dashboard-editable
   * via a radio button in Settings.
   */
  operatingMode: OperatingMode;
  lp: LpConfig;
  unwind: UnwindConfig;
  orderSizing: OrderSizingConfig;
  rewardScanner: RewardScannerConfig;
  api: ApiConfig;
  chain: ChainConfig;
};
