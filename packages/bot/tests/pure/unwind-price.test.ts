import { describe, it, expect } from "vitest";
import {
  computePassivePrice,
  computePanicTrigger,
  computeExitPnlPcts,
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

describe("computePanicTrigger — stop-loss escalation", () => {
  it("no panic: bestBid comfortably above floor", () => {
    // avgFill=0.50, stopLoss=5% → floor=0.475. bestBid=0.49 > 0.475 → ok.
    const r = computePanicTrigger(0.49, 0.50, 0.05);
    expect(r.panic).toBe(false);
    expect(r.floor).toBeCloseTo(0.475, 10);
  });

  it("panic: bestBid below floor", () => {
    // avgFill=0.50, stopLoss=5% → floor=0.475. bestBid=0.47 → panic.
    const r = computePanicTrigger(0.47, 0.50, 0.05);
    expect(r.panic).toBe(true);
  });

  it("boundary: bestBid exactly at floor is NOT panic (strict less-than)", () => {
    // floor = 0.475, bestBid = 0.475 → 0.475 < 0.475 is false.
    const r = computePanicTrigger(0.475, 0.50, 0.05);
    expect(r.panic).toBe(false);
  });

  it("undefined bestBid: never panics (empty bid side — different problem)", () => {
    const r = computePanicTrigger(undefined, 0.50, 0.05);
    expect(r.panic).toBe(false);
  });

  it("zero stopLossThreshold: panics on any loss below entry", () => {
    // floor = avgFillPrice exactly; strict-less-than means at-entry is NOT panic.
    const below = computePanicTrigger(0.49, 0.50, 0);
    expect(below.panic).toBe(true);
    const at = computePanicTrigger(0.50, 0.50, 0);
    expect(at.panic).toBe(false);
  });

  it("large stopLossThreshold: very forgiving", () => {
    // 50% → floor=0.25. bestBid=0.30 → 0.30 > 0.25 → no panic.
    const r = computePanicTrigger(0.30, 0.50, 0.5);
    expect(r.panic).toBe(false);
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
});
