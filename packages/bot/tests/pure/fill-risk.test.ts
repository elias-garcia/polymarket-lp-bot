import { describe, it, expect } from "vitest";
import {
  filterBidConsumingTrades,
  sumBidConsumingNotional,
  effectiveWindowSec,
  computeFillRiskQueueEatsPerHour,
  filterAskConsumingTrades,
  sumAskConsumingNotional,
  computeFillRiskQueueEatsPerHourAsk,
  type RawFillRiskTrade,
  type BidConsumingTrade,
  type AskConsumingTrade,
} from "../../src/pure/fill-risk";

const YES = "yes-token-id";
const NO = "no-token-id";

function trade(
  overrides: Partial<RawFillRiskTrade> = {},
): RawFillRiskTrade {
  return {
    asset: YES,
    side: "SELL",
    size: 100,
    price: 0.40,
    timestampSec: 1_000_000,
    ...overrides,
  };
}

// ── filterBidConsumingTrades ─────────────────────────────────────────────────

describe("filterBidConsumingTrades", () => {
  it("keeps YES taker-SELL trades with price preserved", () => {
    const ts = [trade({ asset: YES, side: "SELL", size: 50, price: 0.42 })];
    const filtered = filterBidConsumingTrades(ts, YES, NO);
    expect(filtered).toEqual([
      { yesPrice: 0.42, size: 50, timestampSec: 1_000_000 },
    ]);
  });

  it("keeps NO taker-BUY trades and converts price to 1 − q", () => {
    const ts = [trade({ asset: NO, side: "BUY", size: 25, price: 0.30 })];
    const filtered = filterBidConsumingTrades(ts, YES, NO);
    expect(filtered).toHaveLength(1);
    expect(filtered[0]!.yesPrice).toBeCloseTo(0.70, 10);
    expect(filtered[0]!.size).toBe(25);
  });

  it("drops YES taker-BUY trades (hits ask, not our bid)", () => {
    const ts = [trade({ asset: YES, side: "BUY" })];
    expect(filterBidConsumingTrades(ts, YES, NO)).toHaveLength(0);
  });

  it("drops NO taker-SELL trades (hits NO bid, unrelated to YES bid)", () => {
    const ts = [trade({ asset: NO, side: "SELL" })];
    expect(filterBidConsumingTrades(ts, YES, NO)).toHaveLength(0);
  });

  it("drops trades on unrelated tokens", () => {
    const ts = [trade({ asset: "other-token", side: "SELL" })];
    expect(filterBidConsumingTrades(ts, YES, NO)).toHaveLength(0);
  });

  it("drops malformed trades (non-positive size, price, or NaN ts)", () => {
    const ts: RawFillRiskTrade[] = [
      trade({ size: 0 }),
      trade({ size: -5 }),
      trade({ price: 0 }),
      trade({ price: -0.10 }),
      trade({ timestampSec: NaN }),
    ];
    expect(filterBidConsumingTrades(ts, YES, NO)).toHaveLength(0);
  });

  it("drops degenerate NO BUYs at price 1 (yesPrice would be 0)", () => {
    const ts = [trade({ asset: NO, side: "BUY", price: 1.0 })];
    expect(filterBidConsumingTrades(ts, YES, NO)).toHaveLength(0);
  });

  it("preserves order of qualifying trades", () => {
    const ts: RawFillRiskTrade[] = [
      trade({ asset: YES, side: "SELL", price: 0.40, size: 10, timestampSec: 1 }),
      trade({ asset: YES, side: "BUY",  price: 0.41, size: 99, timestampSec: 2 }), // dropped
      trade({ asset: NO,  side: "BUY",  price: 0.55, size: 20, timestampSec: 3 }),
      trade({ asset: YES, side: "SELL", price: 0.39, size: 30, timestampSec: 4 }),
    ];
    const filtered = filterBidConsumingTrades(ts, YES, NO);
    expect(filtered.map((t) => t.timestampSec)).toEqual([1, 3, 4]);
  });

  it("handles empty input", () => {
    expect(filterBidConsumingTrades([], YES, NO)).toEqual([]);
  });
});

// ── sumBidConsumingNotional ──────────────────────────────────────────────────

describe("sumBidConsumingNotional", () => {
  const NOW = 1_700_000_000;
  const HOUR = 3600;
  const DAY = 86400;

  function bid(yesPrice: number, size: number, secondsAgo: number): BidConsumingTrade {
    return { yesPrice, size, timestampSec: NOW - secondsAgo };
  }

  it("sums (yesPrice × size) of trades inside the window", () => {
    const trades = [
      bid(0.40, 50, 60),    // $20
      bid(0.40, 25, 1800),  // $10
    ];
    expect(sumBidConsumingNotional(trades, HOUR, NOW)).toBeCloseTo(30, 10);
  });

  it("excludes trades older than the window", () => {
    const trades = [
      bid(0.50, 100, 30 * 60), // $50 inside
      bid(0.50, 200, 90 * 60), // outside 1h
    ];
    expect(sumBidConsumingNotional(trades, HOUR, NOW)).toBeCloseTo(50, 10);
  });

  it("includes the boundary timestamp (>= cutoff)", () => {
    const trades = [bid(1.0, 10, HOUR)];
    expect(sumBidConsumingNotional(trades, HOUR, NOW)).toBeCloseTo(10, 10);
  });

  it("supports a 24h window", () => {
    const trades = [
      bid(0.50, 100, 60),       // inside 24h, $50
      bid(0.30, 200, 12 * HOUR), // inside 24h, $60
      bid(0.40, 50, 25 * HOUR),  // outside
    ];
    expect(sumBidConsumingNotional(trades, DAY, NOW)).toBeCloseTo(110, 10);
  });

  it("returns 0 for non-positive window", () => {
    const trades = [bid(0.50, 100, 60)];
    expect(sumBidConsumingNotional(trades, 0, NOW)).toBe(0);
    expect(sumBidConsumingNotional(trades, -3600, NOW)).toBe(0);
  });

  it("returns 0 for empty trade list", () => {
    expect(sumBidConsumingNotional([], HOUR, NOW)).toBe(0);
  });
});

// ── effectiveWindowSec ───────────────────────────────────────────────────────

describe("effectiveWindowSec", () => {
  const NOW = 1_700_000_000;
  const HOUR = 3600;
  const DAY = 86400;

  it("returns the full window when oldest trade is at or before cutoff", () => {
    const trades = [{ timestampSec: NOW - DAY }];
    expect(effectiveWindowSec(trades, DAY, NOW)).toBe(DAY);
  });

  it("clips to actual coverage when oldest trade is younger than the window edge", () => {
    // Pagination capped: oldest trade in window is only 6h old → effective = 6h.
    const trades = [
      { timestampSec: NOW - 6 * HOUR },
      { timestampSec: NOW - 30 * 60 },
    ];
    expect(effectiveWindowSec(trades, DAY, NOW)).toBe(6 * HOUR);
  });

  it("ignores trades older than the window when picking oldest-in-window", () => {
    const trades = [
      { timestampSec: NOW - 25 * HOUR }, // outside 24h window
      { timestampSec: NOW - 6 * HOUR },  // oldest in window
      { timestampSec: NOW - 60 },
    ];
    expect(effectiveWindowSec(trades, DAY, NOW)).toBe(6 * HOUR);
  });

  it("returns full window for empty input (no clipping signal)", () => {
    expect(effectiveWindowSec([], DAY, NOW)).toBe(DAY);
  });

  it("returns 0 for non-positive window", () => {
    expect(effectiveWindowSec([{ timestampSec: NOW }], 0, NOW)).toBe(0);
    expect(effectiveWindowSec([{ timestampSec: NOW }], -1, NOW)).toBe(0);
  });

  it("falls back to full window on clock-skew (covered ≤ 0)", () => {
    // Trade timestamp in the future relative to nowSec.
    const trades = [{ timestampSec: NOW + 60 }];
    expect(effectiveWindowSec(trades, DAY, NOW)).toBe(DAY);
  });
});

// ── computeFillRiskQueueEatsPerHour ────────────────────────────────────────

describe("computeFillRiskQueueEatsPerHour", () => {
  const NOW = 1_700_000_000;
  const DAY = 86400;
  const HOUR = 3600;

  function bid(yesPrice: number, size: number, secondsAgo: number): BidConsumingTrade {
    return { yesPrice, size, timestampSec: NOW - secondsAgo };
  }

  it("computes notional/h ÷ shield over a full 24h window", () => {
    // $24,000 over 24h = $1000/h; shield $500 → 2 shield-fulls/h.
    // Use one big and one small trade summing to $24,000 with oldest at 24h ago.
    const trades = [
      bid(1.0, 12_000, DAY),  // $12,000, exactly 24h ago (boundary inclusive)
      bid(1.0, 12_000, 60),    // $12,000 just now
    ];
    expect(computeFillRiskQueueEatsPerHour(trades, DAY, 500, NOW)).toBeCloseTo(2, 6);
  });

  it("uses effective window for truncated pagination (no underestimation)", () => {
    // Hot market: 10k trades fit inside 6h. We requested 24h but coverage is 6h.
    // $6,000 over effective 6h = $1000/h; shield $500 → 2 shield-fulls/h.
    const trades = [
      bid(1.0, 3_000, 6 * HOUR),
      bid(1.0, 3_000, 60),
    ];
    expect(computeFillRiskQueueEatsPerHour(trades, DAY, 500, NOW)).toBeCloseTo(2, 6);
  });

  it("clamps shield to 1 to avoid division blow-up", () => {
    const trades = [bid(1.0, 50, 60)];
    // notional = $50 over (60s effective window) → very large rate.
    // shield 0 → treated as 1. Rate = $50/(60/3600) = 3000 USDC/h → 3000.
    expect(computeFillRiskQueueEatsPerHour(trades, HOUR, 0, NOW)).toBeCloseTo(3000, 3);
  });

  it("returns 0 for empty trades", () => {
    expect(computeFillRiskQueueEatsPerHour([], DAY, 500, NOW)).toBe(0);
  });

  it("returns 0 when all trades fall outside the window", () => {
    const trades = [bid(0.50, 100, 2 * DAY)];
    expect(computeFillRiskQueueEatsPerHour(trades, DAY, 500, NOW)).toBe(0);
  });

  it("returns 0 for non-positive window", () => {
    const trades = [bid(0.50, 100, 60)];
    expect(computeFillRiskQueueEatsPerHour(trades, 0, 500, NOW)).toBe(0);
    expect(computeFillRiskQueueEatsPerHour(trades, -1, 500, NOW)).toBe(0);
  });
});

// ─── Ask-side mirror tests ──────────────────────────────────────────────────
//
// Two-sided quoting means we have a NO BUY resting in parallel with the YES
// BUY. The ask-side trade filter, notional sum, and queue-eats calculation
// are exact mirrors of the bid-side ones — same shape, swapped asset/side
// rules, and prices in NO-USDC space (so the rate is comparable to the
// NO-side shield, which is also denominated in NO USDC).

describe("filterAskConsumingTrades", () => {
  it("keeps NO taker-SELL trades with price preserved", () => {
    const ts = [trade({ asset: NO, side: "SELL", size: 80, price: 0.13 })];
    const filtered = filterAskConsumingTrades(ts, YES, NO);
    expect(filtered).toEqual([
      { noPrice: 0.13, size: 80, timestampSec: 1_000_000 },
    ]);
  });

  it("keeps YES taker-BUY trades and converts price to 1 − p", () => {
    const ts = [trade({ asset: YES, side: "BUY", size: 50, price: 0.87 })];
    const filtered = filterAskConsumingTrades(ts, YES, NO);
    expect(filtered).toHaveLength(1);
    expect(filtered[0]!.noPrice).toBeCloseTo(0.13, 10);
    expect(filtered[0]!.size).toBe(50);
  });

  it("drops YES taker-SELL trades (those hit our YES bid, not NO bid)", () => {
    const ts = [trade({ asset: YES, side: "SELL" })];
    expect(filterAskConsumingTrades(ts, YES, NO)).toHaveLength(0);
  });

  it("drops NO taker-BUY trades (those hit YES bid via complementary, not NO bid)", () => {
    const ts = [trade({ asset: NO, side: "BUY" })];
    expect(filterAskConsumingTrades(ts, YES, NO)).toHaveLength(0);
  });

  it("drops trades on unrelated tokens", () => {
    const ts = [trade({ asset: "other-token", side: "BUY" })];
    expect(filterAskConsumingTrades(ts, YES, NO)).toHaveLength(0);
  });

  it("drops malformed trades (non-positive size, price, or NaN ts)", () => {
    const ts: RawFillRiskTrade[] = [
      trade({ asset: NO, side: "SELL", size: 0 }),
      trade({ asset: NO, side: "SELL", size: -5 }),
      trade({ asset: NO, side: "SELL", price: 0 }),
      trade({ asset: NO, side: "SELL", price: -0.10 }),
      trade({ asset: NO, side: "SELL", timestampSec: NaN }),
    ];
    expect(filterAskConsumingTrades(ts, YES, NO)).toHaveLength(0);
  });

  it("drops degenerate YES BUYs at price 1 (noPrice would be 0)", () => {
    const ts = [trade({ asset: YES, side: "BUY", price: 1.0 })];
    expect(filterAskConsumingTrades(ts, YES, NO)).toHaveLength(0);
  });

  it("preserves order of qualifying trades", () => {
    const ts: RawFillRiskTrade[] = [
      trade({ asset: NO,  side: "SELL", price: 0.13, size: 10, timestampSec: 1 }),
      trade({ asset: NO,  side: "BUY",  price: 0.41, size: 99, timestampSec: 2 }), // dropped
      trade({ asset: YES, side: "BUY",  price: 0.87, size: 20, timestampSec: 3 }),
      trade({ asset: NO,  side: "SELL", price: 0.14, size: 30, timestampSec: 4 }),
    ];
    const filtered = filterAskConsumingTrades(ts, YES, NO);
    expect(filtered.map((t) => t.timestampSec)).toEqual([1, 3, 4]);
  });

  it("partition completeness: bid + ask filters cover non-overlapping (asset, side) pairs", () => {
    // The four (asset, side) combinations that affect our two BUYs:
    //   (YES, SELL) → bid-consuming
    //   (NO,  BUY)  → bid-consuming (complementary)
    //   (NO,  SELL) → ask-consuming
    //   (YES, BUY)  → ask-consuming (complementary)
    // No trade should land in BOTH filters. Verifying this here means future
    // refactors can't accidentally double-count flow.
    const ts: RawFillRiskTrade[] = [
      trade({ asset: YES, side: "SELL", size: 10, price: 0.40, timestampSec: 1 }),
      trade({ asset: NO,  side: "BUY",  size: 10, price: 0.60, timestampSec: 2 }),
      trade({ asset: NO,  side: "SELL", size: 10, price: 0.40, timestampSec: 3 }),
      trade({ asset: YES, side: "BUY",  size: 10, price: 0.60, timestampSec: 4 }),
    ];
    const bidIds = filterBidConsumingTrades(ts, YES, NO).map((t) => t.timestampSec);
    const askIds = filterAskConsumingTrades(ts, YES, NO).map((t) => t.timestampSec);
    expect(bidIds.sort()).toEqual([1, 2]);
    expect(askIds.sort()).toEqual([3, 4]);
    // Empty intersection: no double counting.
    expect(bidIds.filter((id) => askIds.includes(id))).toEqual([]);
  });

  it("handles empty input", () => {
    expect(filterAskConsumingTrades([], YES, NO)).toEqual([]);
  });
});

describe("sumAskConsumingNotional", () => {
  const NOW = 1_700_000_000;
  const HOUR = 3600;
  const DAY = 86400;

  function ask(noPrice: number, size: number, secondsAgo: number): AskConsumingTrade {
    return { noPrice, size, timestampSec: NOW - secondsAgo };
  }

  it("sums (noPrice × size) of trades inside the window", () => {
    const trades = [
      ask(0.13, 50, 60),    // $6.50
      ask(0.13, 25, 1800),  // $3.25
    ];
    expect(sumAskConsumingNotional(trades, HOUR, NOW)).toBeCloseTo(9.75, 10);
  });

  it("excludes trades older than the window", () => {
    const trades = [
      ask(0.50, 100, 30 * 60), // $50 inside
      ask(0.50, 200, 90 * 60), // outside 1h
    ];
    expect(sumAskConsumingNotional(trades, HOUR, NOW)).toBeCloseTo(50, 10);
  });

  it("includes the boundary timestamp (>= cutoff)", () => {
    const trades = [ask(1.0, 10, HOUR)];
    expect(sumAskConsumingNotional(trades, HOUR, NOW)).toBeCloseTo(10, 10);
  });

  it("supports a 24h window", () => {
    const trades = [
      ask(0.20, 100, 60),       // $20
      ask(0.30, 200, 12 * HOUR), // $60
      ask(0.40, 50, 25 * HOUR),  // outside
    ];
    expect(sumAskConsumingNotional(trades, DAY, NOW)).toBeCloseTo(80, 10);
  });

  it("returns 0 for non-positive window", () => {
    const trades = [ask(0.50, 100, 60)];
    expect(sumAskConsumingNotional(trades, 0, NOW)).toBe(0);
    expect(sumAskConsumingNotional(trades, -3600, NOW)).toBe(0);
  });

  it("returns 0 for empty trade list", () => {
    expect(sumAskConsumingNotional([], HOUR, NOW)).toBe(0);
  });
});

describe("computeFillRiskQueueEatsPerHourAsk", () => {
  const NOW = 1_700_000_000;
  const DAY = 86400;
  const HOUR = 3600;

  function ask(noPrice: number, size: number, secondsAgo: number): AskConsumingTrade {
    return { noPrice, size, timestampSec: NOW - secondsAgo };
  }

  it("computes NO-side notional/h ÷ queueAhead over a full 24h window", () => {
    // $2,400 NO-USDC over 24h = $100/h; queueAhead $50 → 2 queue-eats/h.
    // The price multiplier is intentionally smaller than YES side because
    // NO prices are smaller — both rates are on equal footing because the
    // queue-ahead is also in NO-side USDC.
    const trades = [
      ask(0.10, 12_000, DAY),  // $1,200 NO-USDC, exactly 24h ago
      ask(0.10, 12_000, 60),    // $1,200 just now
    ];
    expect(computeFillRiskQueueEatsPerHourAsk(trades, DAY, 50, NOW)).toBeCloseTo(2, 6);
  });

  it("uses effective window for truncated pagination", () => {
    // Hot ask side: trades fit inside 6h. Effective window = 6h.
    // $600 over 6h = $100/h; queueAhead $50 → 2.
    const trades = [
      ask(0.10, 3_000, 6 * HOUR),
      ask(0.10, 3_000, 60),
    ];
    expect(computeFillRiskQueueEatsPerHourAsk(trades, DAY, 50, NOW)).toBeCloseTo(2, 6);
  });

  it("clamps queueAhead to 1 to avoid division blow-up", () => {
    const trades = [ask(1.0, 50, 60)];
    // 60s effective window, queueAhead=0 → treated as 1 → rate = $50/(60/3600) = 3000.
    expect(computeFillRiskQueueEatsPerHourAsk(trades, HOUR, 0, NOW)).toBeCloseTo(3000, 3);
  });

  it("returns 0 for empty trades", () => {
    expect(computeFillRiskQueueEatsPerHourAsk([], DAY, 50, NOW)).toBe(0);
  });

  it("returns 0 when all trades fall outside the window", () => {
    const trades = [ask(0.50, 100, 2 * DAY)];
    expect(computeFillRiskQueueEatsPerHourAsk(trades, DAY, 50, NOW)).toBe(0);
  });

  it("returns 0 for non-positive window", () => {
    const trades = [ask(0.50, 100, 60)];
    expect(computeFillRiskQueueEatsPerHourAsk(trades, 0, 50, NOW)).toBe(0);
    expect(computeFillRiskQueueEatsPerHourAsk(trades, -1, 50, NOW)).toBe(0);
  });

  it("matches bid-side math when fed identical NO-side values", () => {
    // The two functions are structurally identical — feeding the same numbers
    // in must produce the same answer. Pins the symmetric implementation
    // against future drift.
    const bidTrades: BidConsumingTrade[] = [
      { yesPrice: 0.13, size: 1_000, timestampSec: NOW - HOUR },
      { yesPrice: 0.13, size: 1_000, timestampSec: NOW - 60 },
    ];
    const askTrades: AskConsumingTrade[] = [
      { noPrice: 0.13, size: 1_000, timestampSec: NOW - HOUR },
      { noPrice: 0.13, size: 1_000, timestampSec: NOW - 60 },
    ];
    expect(computeFillRiskQueueEatsPerHourAsk(askTrades, HOUR, 100, NOW)).toBeCloseTo(
      computeFillRiskQueueEatsPerHour(bidTrades, HOUR, 100, NOW),
      10,
    );
  });
});
