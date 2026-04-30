/**
 * Fill-risk math — pure functions used by the rewards scanner to estimate
 * how aggressively the YES bid book is being consumed.
 *
 * The bot's resting LP order is a YES BUY just below mid. It is "filled"
 * when an aggressive seller hits that bid level. Two trade flows can
 * consume YES bid liquidity under Polymarket's merged book:
 *
 *   1. A taker SELL on the YES token at price p — direct hit on YES bid.
 *   2. A taker BUY  on the NO  token at price q — under merged-book
 *      matching, NO ask at q matches YES bid at (1 − q), so this consumes
 *      the same effective YES-bid price level.
 *
 * Both flows are converted into YES-USDC notional and aggregated into a
 * single "USDC/hour" rate, then expressed as a fraction of the depth
 * shield so the value is comparable across markets.
 *
 * Why one-sided notional from real trades (not the API's two-sided
 * `volume_24hr` field): only bid-consuming flow can fill our resting
 * BUY. Taker buys hit the ask side and don't threaten us. A two-sided
 * volume field over-counts by ~2× and would systematically over-penalise
 * markets with balanced two-sided activity.
 *
 * All functions are pure, deterministic, and unit-tested. Network IO
 * (paginating trades) is the caller's responsibility.
 */

// ── Trade types ──────────────────────────────────────────────────────

/**
 * Raw trade as returned by data-api.polymarket.com/trades, narrowed to the
 * fields we care about. Ignored fields (icon, slug, profile, …) are dropped
 * at the HTTP boundary.
 */
export type RawFillRiskTrade = {
  /** Token ID this trade was on (YES or NO). Decimal string from the API. */
  asset: string;
  /** Taker direction: BUY hits the ask, SELL hits the bid. */
  side: "BUY" | "SELL";
  /** Trade size in tokens of `asset`. */
  size: number;
  /** Trade price in USDC/token (0–1) for `asset`. */
  price: number;
  /** UNIX timestamp in seconds. */
  timestampSec: number;
};

/**
 * A trade after side/asset filtering, with its price normalized into
 * YES-equivalent units (so a NO BUY at 0.30 becomes YES-side 0.70).
 */
export type BidConsumingTrade = {
  /** Effective YES-side price of the bid level that was consumed. */
  yesPrice: number;
  /** Trade size in tokens. */
  size: number;
  /** UNIX timestamp in seconds. */
  timestampSec: number;
};

// ── Filtering ────────────────────────────────────────────────────────

/**
 * Keep only trades that consumed YES-bid-side liquidity.
 *
 *   • YES taker-SELL — directly hit the YES bid book.
 *   • NO  taker-BUY  — matches YES bid via merged book at price (1 − q).
 *
 * Trades on unrelated tokens, malformed prices/sizes, or in the wrong
 * direction are dropped. The price field on the returned trades is always
 * the YES-side price.
 */
export function filterBidConsumingTrades(
  trades: ReadonlyArray<RawFillRiskTrade>,
  yesTokenId: string,
  noTokenId: string,
): ReadonlyArray<BidConsumingTrade> {
  const out: BidConsumingTrade[] = [];
  for (const t of trades) {
    if (!(t.size > 0) || !(t.price > 0) || !isFinite(t.timestampSec)) continue;

    if (t.asset === yesTokenId && t.side === "SELL") {
      out.push({ yesPrice: t.price, size: t.size, timestampSec: t.timestampSec });
    } else if (t.asset === noTokenId && t.side === "BUY") {
      // Under merged-book matching: NO ask at q ≡ YES bid at (1 − q).
      // Skip degenerate prices (q = 1 ⇒ yesPrice = 0).
      const yesPrice = 1 - t.price;
      if (yesPrice > 0) {
        out.push({ yesPrice, size: t.size, timestampSec: t.timestampSec });
      }
    }
  }
  return out;
}

// ── Notional aggregation ────────────────────────────────────────────

/**
 * Sum (size × yesPrice) USDC notional of bid-consuming trades within the
 * last `windowSec` seconds.
 *
 * `nowSec` is injectable for deterministic tests. The window cutoff is
 * inclusive on the lower bound (≥ cutoff).
 *
 * Returns 0 when `windowSec ≤ 0` or when no qualifying trades fall inside
 * the window.
 */
export function sumBidConsumingNotional(
  trades: ReadonlyArray<BidConsumingTrade>,
  windowSec: number,
  nowSec: number = Date.now() / 1000,
): number {
  if (windowSec <= 0) return 0;
  const cutoff = nowSec - windowSec;
  let total = 0;
  for (const t of trades) {
    if (t.timestampSec >= cutoff) {
      total += t.yesPrice * t.size;
    }
  }
  return total;
}

/**
 * Estimate the "effective" window covered by a trade slice in seconds.
 *
 *   effectiveWindowSec = min(windowSec, nowSec − oldestTradeTimestampInWindow)
 *
 * Use case: pagination caps the trade fetch at 10,000 records. For ultra-hot
 * markets this can fit inside the requested 24h window — the apparent
 * "oldest" trade is then far younger than the window edge, so dividing by
 * the full `windowSec` would systematically *underestimate* the rate.
 *
 * By dividing by the *covered* window instead we report a correct rate even
 * with truncated data, while still using the full requested window when
 * coverage is complete.
 *
 * Returns `windowSec` when `trades` is empty (nothing to clip against — safer
 * to assume full coverage and report 0 rate than to divide by something tiny
 * and produce a synthetic spike).
 */
export function effectiveWindowSec(
  trades: ReadonlyArray<{ timestampSec: number }>,
  windowSec: number,
  nowSec: number = Date.now() / 1000,
): number {
  if (windowSec <= 0) return 0;
  if (trades.length === 0) return windowSec;
  const cutoff = nowSec - windowSec;
  let oldestInWindow = Infinity;
  for (const t of trades) {
    if (t.timestampSec >= cutoff && t.timestampSec < oldestInWindow) {
      oldestInWindow = t.timestampSec;
    }
  }
  if (!isFinite(oldestInWindow)) return windowSec;
  const covered = nowSec - oldestInWindow;
  // Clamp to (0, windowSec]. If covered ≤ 0 (clock skew), fall back to windowSec.
  if (covered <= 0) return windowSec;
  return Math.min(windowSec, covered);
}

// ── Queue-relative scoring ───────────────────────────────────────────

// ── Ask-side mirror (NO BUY / two-sided quoting) ────────────────────────────
//
// Two-sided quoting means we have a NO BUY resting at the same time as the
// YES BUY. Fills on the NO BUY come from the symmetric flow:
//
//   1. NO  taker-SELL — directly hits the NO bid at price q.
//   2. YES taker-BUY  — hits YES ask at price p, which under merged-book
//                       matching equals NO bid at (1 − p).
//
// Same math, mirrored asset/side combinations, native NO prices instead of
// YES. Notional is summed in NO USDC (price × tokens) so it's apples-to-
// apples with the NO-side shield (which is also denominated in NO USDC, see
// the asymmetric-market regression test at tests/pure/shield-side.test.ts).

/**
 * A trade after side/asset filtering that consumed NO-bid (= YES-ask)
 * liquidity, with its price normalised into NO-equivalent units (so a YES
 * BUY at 0.86 becomes NO-side 0.14).
 */
export type AskConsumingTrade = {
  /** Effective NO-side price of the level that was consumed. */
  noPrice: number;
  size: number;
  timestampSec: number;
};

/**
 * Keep only trades that consumed NO-bid-side (= YES-ask-side) liquidity.
 *
 *   • NO  taker-SELL — directly hit the NO bid book at price q.
 *   • YES taker-BUY  — hits YES ask at price p ≡ NO bid at (1 − p).
 *
 * Mirror of `filterBidConsumingTrades`. Same drop rules (malformed prices/
 * sizes, wrong direction, unrelated tokens, degenerate prices).
 */
export function filterAskConsumingTrades(
  trades: ReadonlyArray<RawFillRiskTrade>,
  yesTokenId: string,
  noTokenId: string,
): ReadonlyArray<AskConsumingTrade> {
  const out: AskConsumingTrade[] = [];
  for (const t of trades) {
    if (!(t.size > 0) || !(t.price > 0) || !isFinite(t.timestampSec)) continue;

    if (t.asset === noTokenId && t.side === "SELL") {
      out.push({ noPrice: t.price, size: t.size, timestampSec: t.timestampSec });
    } else if (t.asset === yesTokenId && t.side === "BUY") {
      // Merged book: YES ask at p ≡ NO bid at (1 − p).
      // Skip degenerate prices (p = 1 ⇒ noPrice = 0).
      const noPrice = 1 - t.price;
      if (noPrice > 0) {
        out.push({ noPrice, size: t.size, timestampSec: t.timestampSec });
      }
    }
  }
  return out;
}

/**
 * Sum (size × noPrice) NO-USDC notional of ask-consuming trades within the
 * last `windowSec` seconds. Mirror of `sumBidConsumingNotional`; the only
 * difference is that the price is summed in the consumed side's native
 * (NO) price space, which keeps the result comparable to the NO-side
 * shield value.
 */
export function sumAskConsumingNotional(
  trades: ReadonlyArray<AskConsumingTrade>,
  windowSec: number,
  nowSec: number = Date.now() / 1000,
): number {
  if (windowSec <= 0) return 0;
  const cutoff = nowSec - windowSec;
  let total = 0;
  for (const t of trades) {
    if (t.timestampSec >= cutoff) {
      total += t.noPrice * t.size;
    }
  }
  return total;
}

/**
 * Convert an ask-consuming trade slice into queue-eats per hour, denominated
 * in NO-side USDC. Mirror of `computeFillRiskQueueEatsPerHour` for the NO
 * BUY leg. `queueAheadUsdc` must be in NO-side USDC (computed from the
 * mirrored book) so the ratio is unitless / comparable to the bid-side rate.
 */
export function computeFillRiskQueueEatsPerHourAsk(
  trades: ReadonlyArray<AskConsumingTrade>,
  windowSec: number,
  queueAheadUsdc: number,
  nowSec: number = Date.now() / 1000,
): number {
  if (windowSec <= 0) return 0;
  const notional = sumAskConsumingNotional(trades, windowSec, nowSec);
  if (notional <= 0) return 0;
  const effective = effectiveWindowSec(trades, windowSec, nowSec);
  if (effective <= 0) return 0;
  const notionalPerHour = notional / (effective / 3600);
  return notionalPerHour / Math.max(1, queueAheadUsdc);
}

// ── Queue-relative scoring (bid side — kept first for backwards compat) ─────

/**
 * Convert a bid-consuming trade slice into queue-eats per hour over a given
 * window — a single number that captures fill pressure on our resting BUY
 * order.
 *
 *   notional        = Σ (yesPrice × size) for trades in window
 *   effectiveWindow = min(window, now − oldestTradeInWindow)   (handles truncated fetches)
 *   notionalPerHour = notional / (effectiveWindow / 3600)
 *   queueEatsHour   = max(notionalPerHour, 0) / max(queueAheadUsdc, 1)
 *
 * `queueAheadUsdc` is the USDC depth queued strictly ahead of our order in
 * FIFO — the protection that actually shields us from fills. Clamped to a
 * 1-USDC floor to prevent division blow-up in pathological cases. Returns 0
 * for non-positive window or empty trades.
 *
 * Interpretation: 1 queue-eat/hour ≈ 1 fill/hour — when 1 queue-ahead's worth
 * of bid-consuming flow has hit the book, every order in front of us is gone
 * and we're next.
 *
 * This replaces the earlier shield-based denominator (`computeFillRiskShieldFullsPerHour`)
 * which collapsed to a mathematical constant once the shield scaled linearly
 * with flow; `queueAheadUsdc` comes from current book state and is
 * independent of flow, so the ratio is informative across all markets.
 */
export function computeFillRiskQueueEatsPerHour(
  trades: ReadonlyArray<BidConsumingTrade>,
  windowSec: number,
  queueAheadUsdc: number,
  nowSec: number = Date.now() / 1000,
): number {
  if (windowSec <= 0) return 0;
  const notional = sumBidConsumingNotional(trades, windowSec, nowSec);
  if (notional <= 0) return 0;
  const effective = effectiveWindowSec(trades, windowSec, nowSec);
  if (effective <= 0) return 0;
  const notionalPerHour = notional / (effective / 3600);
  return notionalPerHour / Math.max(1, queueAheadUsdc);
}
