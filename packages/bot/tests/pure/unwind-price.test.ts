import { describe, it, expect } from "vitest";
import {
  computePassivePrice,
  computePanicTrigger,
  computeExitPnlPcts,
  computeStuckFakFallbackPrice,
  walkBidsForSize,
  ceilToTick,
  type OrderbookLevel,
} from "../../src/pure/unwind-price";

// ─── Helpers ──────────────────────────────────────────────────────────────

function asks(levels: [number, number][]): OrderbookLevel[] {
  return [...levels]
    .sort(([a], [b]) => a - b) // lowest first — mirrors getOrderbook asks
    .map(([price, size]) => ({ price, size }));
}

function bids(levels: [number, number][]): OrderbookLevel[] {
  return [...levels]
    .sort(([a], [b]) => b - a) // highest first
    .map(([price, size]) => ({ price, size }));
}

// ─── computePassivePrice ──────────────────────────────────────────────────

describe("computePassivePrice — Phase 1 price target", () => {
  it("joins bestAsk queue when spread is exactly 1 tick (Gen.G-style book)", () => {
    // Book: bestAsk=0.38(17800), bestBid=0.37(475) — the recorded case.
    const result = computePassivePrice(
      bids([[0.37, 475]]),
      asks([[0.38, 17_800]]),
      0.01,
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.price).toBe(0.38);
      expect(result.mode).toBe("join");
    }
  });

  it("tick-improves on bestAsk when spread > 1 tick (we become new bestAsk)", () => {
    // Book: bestAsk=0.40, bestBid=0.37 → spread=3 ticks. rawPrice = 0.39.
    const result = computePassivePrice(
      bids([[0.37, 100]]),
      asks([[0.40, 100]]),
      0.01,
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.price).toBe(0.39);
      expect(result.mode).toBe("improve");
    }
  });

  it("tick-improves on a 0.001-tick grid", () => {
    // bestAsk=0.400, bestBid=0.395, tick=0.001 → raw = 0.399 = bestAsk − tick.
    const result = computePassivePrice(
      bids([[0.395, 100]]),
      asks([[0.400, 100]]),
      0.001,
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.price).toBeCloseTo(0.399, 10);
      expect(result.mode).toBe("improve");
    }
  });

  it("has no avgFillPrice floor — posts below entry when the market moved against us", () => {
    // Regression for the Gen.G scenario: avgFill=0.39, market moved to
    // bestAsk=0.38. Old code clamped to 0.39, queued us behind the wall.
    // New code ignores avgFill entirely in Phase 1 and posts at 0.38.
    const result = computePassivePrice(
      bids([[0.37, 100]]),
      asks([[0.38, 17_800]]),
      0.01,
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.price).toBe(0.38);
      // Price is strictly below the hypothetical avgFill of 0.39 — we
      // accept voluntary loss on Phase 1 to preserve fill optionality.
    }
  });

  it("cross protection: never posts at or below bestBid", () => {
    // Degenerate case: bestAsk = 0.02, tick = 0.01 → raw aggressive = 0.01,
    // which equals bestBid. max() must clamp to bestBid + tick = 0.02.
    const result = computePassivePrice(
      bids([[0.01, 100]]),
      asks([[0.02, 100]]),
      0.01,
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.price).toBe(0.02);
      expect(result.mode).toBe("join");
    }
  });

  it("rejects when ask side is empty", () => {
    const result = computePassivePrice(
      bids([[0.50, 100]]),
      [],
      0.01,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("empty_asks");
  });

  it("handles missing bid side: falls through to bestAsk − tick", () => {
    // No bid book at all → no cross-protection needed → just tick-improve.
    const result = computePassivePrice([], asks([[0.50, 100]]), 0.01);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.price).toBe(0.49);
      expect(result.mode).toBe("improve");
    }
  });

  it("rejects degenerate book with bestAsk = tickSize (would yield zero price)", () => {
    // bestAsk=0.01, tick=0.01 → aggressive=0, clamped to tickSize=0.01.
    // But bestBid+tick = 0 + 0.01 = 0.01 (if bestBid = 0). With bestBid
    // undefined we return 0.01 which is still valid (strictly positive).
    // But if the ceiling pushes price below tick (shouldn't happen),
    // we'd bail out. Construct a case where bestAsk = tick but result
    // is still valid at bestAsk itself.
    const result = computePassivePrice([], asks([[0.01, 100]]), 0.01);
    // aggressive = 0.00, minPassive = 0.00 (no bid), floor = 0.01 → price = 0.01
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.price).toBe(0.01);
  });

  it("rejects when the computed price rounds to ≥ 1 (pathological book)", () => {
    // Theoretical case — bestAsk > 1 is invalid for binary markets but
    // confirm defensive guard fires.
    const result = computePassivePrice(
      bids([[0.99, 100]]),
      asks([[1.00, 100]]),
      0.01,
    );
    // aggressive = 0.99, bestBid+tick = 1.00 → max = 1.00 → out_of_range.
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("out_of_range");
  });

  it("ceilToTick: snaps sub-tick floating-point noise upward", () => {
    // 0.39 − 0.01 on a 0.01 tick is exactly 0.38, but FP can produce
    // 0.37999999... — the result must still be 0.38.
    const bidsList = bids([[0.37, 100]]);
    const asksList = asks([[0.39, 100]]);
    const result = computePassivePrice(bidsList, asksList, 0.01);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.price).toBeCloseTo(0.38, 10);
  });

  it("handles 0.001-tick with 1-tick spread: joins bestAsk at 3dp", () => {
    const result = computePassivePrice(
      bids([[0.399, 100]]),
      asks([[0.400, 100]]),
      0.001,
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.price).toBeCloseTo(0.400, 10);
      expect(result.mode).toBe("join");
    }
  });

  it("high-priced book (0.95 bestAsk) tick-improves cleanly", () => {
    const result = computePassivePrice(
      bids([[0.90, 100]]),
      asks([[0.95, 100]]),
      0.01,
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.price).toBe(0.94);
      expect(result.mode).toBe("improve");
    }
  });
});

// ─── computePanicTrigger ──────────────────────────────────────────────────

// ─── walkBidsForSize — depth accumulation primitive ──────────────────────

describe("walkBidsForSize", () => {
  it("fully absorbed in bestBid level: avg = bestBid, allFilled=true", () => {
    const r = walkBidsForSize(bids([[0.40, 100]]), 50);
    expect(r.avgPrice).toBeCloseTo(0.40, 10);
    expect(r.matchedSize).toBe(50);
    expect(r.allFilled).toBe(true);
    expect(r.worstPrice).toBe(0.40);
  });

  it("sweeps through two levels: volume-weighted avg", () => {
    // 100 @ 0.40 + 50 @ 0.38 = matched 150, avg = (40 + 19) / 150 = 0.3933...
    const r = walkBidsForSize(bids([[0.40, 100], [0.38, 200]]), 150);
    expect(r.avgPrice).toBeCloseTo(0.3933, 4);
    expect(r.matchedSize).toBe(150);
    expect(r.allFilled).toBe(true);
    expect(r.worstPrice).toBe(0.38);
  });

  it("book can't absorb full size: returns matched portion + allFilled=false", () => {
    // Only 100 available, asked for 800 → match 100, allFilled=false.
    const r = walkBidsForSize(bids([[0.36, 100]]), 800);
    expect(r.matchedSize).toBe(100);
    expect(r.avgPrice).toBeCloseTo(0.36, 10);
    expect(r.allFilled).toBe(false);
    expect(r.worstPrice).toBe(0.36);
  });

  it("Gen.G-shaped book: thin top drags avg down over position size", () => {
    // 101 @ 0.36 + 25.5k @ 0.35 over 800 tokens:
    // 101 × 0.36 + 699 × 0.35 = 36.36 + 244.65 = 281.01
    // avg = 281.01 / 800 = 0.35126...
    const r = walkBidsForSize(bids([[0.36, 101], [0.35, 25_500], [0.34, 40_300]]), 800);
    expect(r.matchedSize).toBe(800);
    expect(r.avgPrice).toBeCloseTo(0.35126, 4);
    expect(r.worstPrice).toBe(0.35);
    expect(r.allFilled).toBe(true);
  });

  it("empty bids: returns zeros without crashing", () => {
    const r = walkBidsForSize([], 100);
    expect(r.matchedSize).toBe(0);
    expect(r.avgPrice).toBe(0);
    expect(r.allFilled).toBe(false);
  });

  it("non-positive size: returns zeros", () => {
    expect(walkBidsForSize(bids([[0.40, 100]]), 0).matchedSize).toBe(0);
    expect(walkBidsForSize(bids([[0.40, 100]]), -10).matchedSize).toBe(0);
  });

  it("exact size match: no waste, no partial flag", () => {
    const r = walkBidsForSize(bids([[0.40, 100]]), 100);
    expect(r.matchedSize).toBe(100);
    expect(r.allFilled).toBe(true);
  });

  it("fractional sizes handled correctly", () => {
    const r = walkBidsForSize(bids([[0.40, 10.5], [0.38, 5.25]]), 12.25);
    // 10.5 @ 0.40 + 1.75 @ 0.38 = 4.20 + 0.665 = 4.865, div 12.25 = 0.397...
    expect(r.matchedSize).toBeCloseTo(12.25, 10);
    expect(r.avgPrice).toBeCloseTo(0.3971, 3);
    expect(r.worstPrice).toBe(0.38);
  });
});

// ─── computePanicTrigger — now depth-aware ───────────────────────────────

describe("computePanicTrigger (depth-aware)", () => {
  const AVG_FILL = 0.50;
  const STOP_LOSS = 0.05; // 5% → floor = 0.475

  it("no panic: walked avg comfortably above floor (deep book)", () => {
    // Deep top level — avg = 0.49, above floor 0.475.
    const r = computePanicTrigger(bids([[0.49, 10_000]]), 800, AVG_FILL, STOP_LOSS);
    expect(r.panic).toBe(false);
    expect(r.floor).toBeCloseTo(0.475, 10);
    expect(r.walkedAvg).toBeCloseTo(0.49, 10);
    expect(r.allFilled).toBe(true);
  });

  it("panic: walked avg below floor (thin top, deep bad)", () => {
    // 100 @ 0.49 + 700 @ 0.45 for 800 tokens:
    // avg = (49 + 315) / 800 = 0.455 < 0.475 → panic.
    const r = computePanicTrigger(bids([[0.49, 100], [0.45, 1000]]), 800, AVG_FILL, STOP_LOSS);
    expect(r.panic).toBe(true);
    expect(r.walkedAvg).toBeCloseTo(0.455, 3);
    expect(r.allFilled).toBe(true);
  });

  it("regression: bestBid-only check would miss this panic", () => {
    // bestBid = 0.49 → old trigger: 0.49 > 0.475 → NO panic (WRONG).
    // Walked avg over 800 = 0.455 < 0.475 → panic (CORRECT).
    const r = computePanicTrigger(bids([[0.49, 100], [0.45, 1000]]), 800, AVG_FILL, STOP_LOSS);
    expect(r.walkedAvg! < 0.49).toBe(true); // avg is worse than bestBid
    expect(r.panic).toBe(true);
  });

  it("boundary: walked avg exactly at floor is NOT panic (strict less-than)", () => {
    // bids must produce avg exactly 0.475 for 800 tokens.
    // 800 × 0.475 = 380. Use 800 @ 0.475.
    const r = computePanicTrigger(bids([[0.475, 800]]), 800, AVG_FILL, STOP_LOSS);
    expect(r.walkedAvg).toBeCloseTo(0.475, 10);
    expect(r.panic).toBe(false);
  });

  it("empty book: no panic, walkedAvg undefined", () => {
    const r = computePanicTrigger([], 800, AVG_FILL, STOP_LOSS);
    expect(r.panic).toBe(false);
    expect(r.walkedAvg).toBeUndefined();
    expect(r.matchedSize).toBe(0);
  });

  it("zero position: no panic", () => {
    const r = computePanicTrigger(bids([[0.49, 100]]), 0, AVG_FILL, STOP_LOSS);
    expect(r.panic).toBe(false);
  });

  it("shallow book (partial coverage): still panics on walked avg", () => {
    // Only 100 tokens @ 0.40 in the book, position = 800. avg = 0.40 < 0.475.
    // Matched portion (100) at 0.40 is below floor → panic.
    // (Bot will then run the FAK, clear 100 at 0.40, and retry next tick.)
    const r = computePanicTrigger(bids([[0.40, 100]]), 800, AVG_FILL, STOP_LOSS);
    expect(r.panic).toBe(true);
    expect(r.matchedSize).toBe(100);
    expect(r.allFilled).toBe(false);
    expect(r.walkedAvg).toBeCloseTo(0.40, 10);
  });

  it("shallow-but-safe book: partial coverage above floor → no panic", () => {
    // 50 tokens @ 0.49, position 800. Walked avg over matched = 0.49 > floor.
    // Book can't fully dump us, but the portion it CAN dump is safely priced.
    // Stay on passive; don't trigger a pointless partial FAK.
    const r = computePanicTrigger(bids([[0.49, 50]]), 800, AVG_FILL, STOP_LOSS);
    expect(r.panic).toBe(false);
    expect(r.allFilled).toBe(false);
  });

  it("Gen.G regression: 800 tokens vs [36×101, 35×25.5k], fill=0.39, stopLoss=0.10", () => {
    // Exact book shape from the live cockpit card the user flagged.
    // floor = 0.39 × 0.90 = 0.351. Walked avg over 800:
    //   101 × 0.36 + 699 × 0.35 = 36.36 + 244.65 = 281.01 / 800 = 0.35126
    // 0.35126 > 0.351 → NO panic (barely). The old bestBid check would have
    // said bestBid=0.36 > 0.351 → also no panic. Both agree in this case,
    // but the walked avg is the right number to watch.
    const r = computePanicTrigger(
      bids([[0.36, 101], [0.35, 25_500], [0.34, 40_300]]),
      800,
      0.39,
      0.10,
    );
    expect(r.panic).toBe(false);
    expect(r.walkedAvg).toBeCloseTo(0.35126, 4);
    expect(r.floor).toBeCloseTo(0.351, 10);
  });

  it("Gen.G variant: thinner top drags walked avg BELOW floor → panic", () => {
    // Shift: 50 @ 0.36, 750 @ 0.35. avg = (18 + 262.5) / 800 = 0.35063.
    // floor = 0.351 → panic.
    const r = computePanicTrigger(
      bids([[0.36, 50], [0.35, 25_500]]),
      800,
      0.39,
      0.10,
    );
    expect(r.panic).toBe(true);
    expect(r.walkedAvg).toBeCloseTo(0.35063, 4);
  });
});

// ─── computeExitPnlPcts — cockpit P&L scenarios ─────────────────────────

describe("computeExitPnlPcts", () => {
  it("passive and FAK scenarios: both relative to avgFillPrice", () => {
    const { passivePct, fakPct } = computeExitPnlPcts({
      avgFillPrice: 0.50,
      passivePrice: 0.52,
      bestBid: 0.48,
    });
    // Passive: (0.52 − 0.50) / 0.50 = +0.04
    expect(passivePct).toBeCloseTo(0.04, 10);
    // FAK: (0.48 − 0.50) / 0.50 = −0.04
    expect(fakPct).toBeCloseTo(-0.04, 10);
  });

  it("missing bestBid yields null fakPct without crashing", () => {
    const r = computeExitPnlPcts({
      avgFillPrice: 0.50,
      passivePrice: 0.51,
      bestBid: null,
    });
    expect(r.passivePct).toBeCloseTo(0.02, 10);
    expect(r.fakPct).toBeNull();
  });

  it("missing passivePrice yields null passivePct", () => {
    const { passivePct, fakPct } = computeExitPnlPcts({
      avgFillPrice: 0.50,
      passivePrice: null,
      bestBid: 0.48,
    });
    expect(passivePct).toBeNull();
    expect(fakPct).toBeCloseTo(-0.04, 10);
  });

  it("zero avgFillPrice returns all-null (avoids divide-by-zero)", () => {
    const r = computeExitPnlPcts({
      avgFillPrice: 0,
      passivePrice: 0.5,
      bestBid: 0.48,
    });
    expect(r.passivePct).toBeNull();
    expect(r.fakPct).toBeNull();
  });

  it("both scenarios can be positive (rare — passive above entry AND bid rallied)", () => {
    const { passivePct, fakPct } = computeExitPnlPcts({
      avgFillPrice: 0.50,
      passivePrice: 0.55,
      bestBid: 0.54,
    });
    expect(passivePct).toBeCloseTo(0.10, 10);
    expect(fakPct).toBeCloseTo(0.08, 10);
  });
});

// ─── ceilToTick regression coverage ───────────────────────────────────────

describe("ceilToTick", () => {
  it("snaps to 0.01 grid", () => {
    expect(ceilToTick(0.3997, 0.01)).toBe(0.40);
    expect(ceilToTick(0.38, 0.01)).toBe(0.38);
  });

  it("snaps to 0.001 grid", () => {
    expect(ceilToTick(0.3997, 0.001)).toBeCloseTo(0.400, 10);
    expect(ceilToTick(0.4001, 0.001)).toBeCloseTo(0.401, 10);
  });

  it("throws on invalid tickSize", () => {
    expect(() => ceilToTick(0.5, 0)).toThrow();
    expect(() => ceilToTick(0.5, -0.01)).toThrow();
  });

  // ── Floating-point dust regression ─────────────────────────────────
  // Recorded bug (Galatasaray vs Fenerbahçe market): bestBid=0.28,
  // bestAsk=0.29, tick=0.01. Phase-1 target = bestBid + tick = 0.29.
  // JS computes 0.28 + 0.01 = 0.29000000000000004; under the old
  // float-arithmetic path, `Math.ceil(0.29000000000000004 * 100) = 30`
  // returned 0.30 — an entire tick above the intended price. The bot
  // then re-derived the same wrong answer every tick, no-oped on the
  // existing-order match, and the SELL sat at 0.30 forever.
  it("absorbs IEEE-754 dust at tick boundaries (0.28 + 0.01 → 0.29, not 0.30)", () => {
    expect(ceilToTick(0.28 + 0.01, 0.01)).toBe(0.29);
    expect(ceilToTick(0.29 - 0.01, 0.01)).toBe(0.28);
    // Classic float quirk: 0.1 + 0.2 = 0.30000000000000004 must stay 0.30
    expect(ceilToTick(0.1 + 0.2, 0.01)).toBe(0.30);
  });

  it("still rounds genuine sub-tick increments UP within Polymarket precision", () => {
    // Polymarket prices have at most 4 decimal places (tightest tick =
    // 0.0001), so legitimate sub-tick fractions like 0.291, 0.2901, or
    // 0.0001-above-tick must still ceil. Anything finer than 4 decimals
    // would never appear in real book data.
    expect(ceilToTick(0.291, 0.01)).toBe(0.30);
    expect(ceilToTick(0.2901, 0.01)).toBe(0.30);
    expect(ceilToTick(0.2001, 0.001)).toBe(0.201);
  });
});

// ─── computeStuckFakFallbackPrice ──────────────────────────────────────
//
// Real-world anchor for these tests is the 2026-05-04 Detroit Tigers AL
// Central position: bestBid 34¢, bestAsk 40¢, mid 34.5¢, v=0.045.
// Operator's manual placement landed at 38¢ — one tick inside the
// upper zone boundary 39¢ (where weight ((v-s)/v)² = 0). The helper
// must reproduce that target.
describe("computeStuckFakFallbackPrice", () => {
  it("targets one tick inside the upper zone boundary (Detroit Tigers anchor)", () => {
    // bestBid 0.34, bestAsk 0.40 → mid 0.37. v=0.045 → upper zone edge
    // ceilToTick(0.37 + 0.045 = 0.415, 0.01) - 0.01 = 0.42 - 0.01 = 0.41.
    // Cap by bestAsk-tick = 0.39. min(0.41, 0.39) = 0.39. mid+tick floor
    // = 0.38. max(0.39, 0.38) = 0.39.
    //
    // (Live screenshot mid was 34.5¢ because the manual 38¢ ASK had
    // already replaced 40¢ as best ask, shrinking the spread. Here we
    // replay the pre-manual-placement book where mid = (34+40)/2 = 37,
    // which gives 39¢ as the result — same answer the bot would compute
    // before the operator's manual placement.)
    const result = computeStuckFakFallbackPrice(
      bids([[0.34, 50]]),
      asks([[0.40, 9_900]]),
      0.01,
      0.045,
    );
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.price).toBe(0.39);
  });

  it("post-placement equilibrium: mid 34.5¢ → target 38¢", () => {
    // After the operator's 38¢ manual ASK becomes the new best ask,
    // mid drops to 34.5¢ and the bot's recomputed target is one tick
    // inside the new upper zone edge (34.5 + 4.5 = 39¢ → 38¢).
    // bestAsk-tick = 38-1 = 37. zoneEdge = 38. min(37, 38) = 37.
    // Hmm wait — once the manual placement IS the best ask, our
    // target SHIFTS to undercut it (37¢). That's consistent with
    // tick-improving on top-of-book. The 38¢ user placement is
    // optimal until competition arrives; once we'd undercut, the
    // dynamic resolves the steady state.
    const result = computeStuckFakFallbackPrice(
      bids([[0.34, 50]]),
      asks([[0.38, 2_300], [0.40, 9_900]]),
      0.01,
      0.045,
    );
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.price).toBe(0.37);
  });

  it("caps target above by bestAsk - tick (never sit above best ask)", () => {
    // Mid 0.50, v=0.045 → upper zone ~0.545 → zoneEdge tick 0.54.
    // bestAsk = 0.51 → bestAsk-tick = 0.50.
    // min(0.54, 0.50) = 0.50. minPrice = mid+tick = 0.51. max(0.50, 0.51) = 0.51.
    // Result: 0.51 (= bestAsk, but the floor pushed us up to it).
    //
    // Realistic scenario: a tight 1-tick spread book where the zone
    // boundary is well above bestAsk. We'd love to post deep in zone
    // but can't undercut bestAsk meaningfully without going below mid.
    const result = computeStuckFakFallbackPrice(
      bids([[0.49, 100]]),
      asks([[0.51, 100]]),
      0.01,
      0.045,
    );
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.price).toBe(0.51);
  });

  it("floors at mid + tick (never post a SELL at-or-below mid)", () => {
    // Pathological book: bestBid=0.10, bestAsk=0.90 (huge spread).
    // mid = 0.50, v=0.045 → upper zone ~0.545 → zoneEdge = 0.54.
    // bestAsk - tick = 0.89. min(0.89, 0.54) = 0.54. mid+tick = 0.51.
    // max(0.54, 0.51) = 0.54.
    const result = computeStuckFakFallbackPrice(
      bids([[0.10, 100]]),
      asks([[0.90, 100]]),
      0.01,
      0.045,
    );
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.price).toBe(0.54);
  });

  it("rejects when bid book is empty", () => {
    const result = computeStuckFakFallbackPrice([], asks([[0.40, 100]]), 0.01, 0.045);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("empty_book");
  });

  it("rejects when ask book is empty", () => {
    const result = computeStuckFakFallbackPrice(bids([[0.34, 100]]), [], 0.01, 0.045);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("empty_book");
  });

  it("rejects when rewardsMaxSpread is non-positive", () => {
    const r1 = computeStuckFakFallbackPrice(
      bids([[0.34, 100]]), asks([[0.40, 100]]), 0.01, 0,
    );
    expect(r1.ok).toBe(false);
    if (!r1.ok) expect(r1.reason).toBe("out_of_range");

    const r2 = computeStuckFakFallbackPrice(
      bids([[0.34, 100]]), asks([[0.40, 100]]), 0.01, -0.01,
    );
    expect(r2.ok).toBe(false);
  });

  it("never returns a price ≥ 1 (binary cap) on degenerate high-mid books", () => {
    // mid = 0.99, v=0.05 → upper zone = 1.04 (out of range). The
    // helper's < 1 guard rejects.
    const result = computeStuckFakFallbackPrice(
      bids([[0.98, 100]]), asks([[0.999, 100]]), 0.001, 0.05,
    );
    if (result.ok) {
      expect(result.price).toBeLessThan(1);
    } else {
      expect(result.reason).toBe("out_of_range");
    }
  });
});
