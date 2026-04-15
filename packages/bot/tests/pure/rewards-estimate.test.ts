import { describe, it, expect } from "vitest";
import {
  computeExpectedDailyReward,
  computeExpectedFillsPerDay,
  computeDumpCostPerDay,
  computeFeeCostPerDay,
  computeCompositeScore,
} from "../../src/pure/rewards-estimate";

// ── computeExpectedDailyReward ───────────────────────────────────────────────

describe("computeExpectedDailyReward", () => {
  it("multiplies rate by share", () => {
    expect(computeExpectedDailyReward(1_000, 0.10)).toBeCloseTo(100);
  });

  it("returns the full pool when we own 100%", () => {
    expect(computeExpectedDailyReward(500, 1.0)).toBeCloseTo(500);
  });

  it("returns 0 when share is 0", () => {
    expect(computeExpectedDailyReward(1_000, 0)).toBe(0);
  });

  it("returns 0 when rate is 0", () => {
    expect(computeExpectedDailyReward(0, 0.5)).toBe(0);
  });

  it("returns 0 for negative inputs (defensive)", () => {
    expect(computeExpectedDailyReward(-100, 0.5)).toBe(0);
    expect(computeExpectedDailyReward(100, -0.1)).toBe(0);
  });

  it("handles very small shares without underflow", () => {
    expect(computeExpectedDailyReward(10_000, 0.0001)).toBeCloseTo(1);
  });
});

// ── computeExpectedFillsPerDay ───────────────────────────────────────────────

describe("computeExpectedFillsPerDay", () => {
  it("scales shield-fulls/hour by 24", () => {
    expect(computeExpectedFillsPerDay(0.5)).toBeCloseTo(12);
    expect(computeExpectedFillsPerDay(1)).toBeCloseTo(24);
    expect(computeExpectedFillsPerDay(2)).toBeCloseTo(48);
  });

  it("returns 0 for zero rate", () => {
    expect(computeExpectedFillsPerDay(0)).toBe(0);
  });

  it("clamps negative input to 0 (defensive)", () => {
    expect(computeExpectedFillsPerDay(-1)).toBe(0);
  });
});

// ── computeDumpCostPerDay ────────────────────────────────────────────────────

describe("computeDumpCostPerDay", () => {
  it("multiplies fills × capital × slippage", () => {
    // 10 fills/day × $100 capital × 25% slippage = $250/day
    expect(computeDumpCostPerDay(10, 100, 0.25)).toBeCloseTo(250);
  });

  it("returns 0 when fills are 0", () => {
    expect(computeDumpCostPerDay(0, 100, 0.25)).toBe(0);
  });

  it("returns 0 when capital is 0", () => {
    expect(computeDumpCostPerDay(10, 0, 0.25)).toBe(0);
  });

  it("returns 0 when slippage is 0", () => {
    expect(computeDumpCostPerDay(10, 100, 0)).toBe(0);
  });

  it("returns 0 for negative inputs", () => {
    expect(computeDumpCostPerDay(-1, 100, 0.25)).toBe(0);
    expect(computeDumpCostPerDay(10, -1, 0.25)).toBe(0);
    expect(computeDumpCostPerDay(10, 100, -0.1)).toBe(0);
  });
});

// ── computeFeeCostPerDay ─────────────────────────────────────────────────────

describe("computeFeeCostPerDay", () => {
  it("converts bps to fraction and multiplies", () => {
    // 10 fills/day × $100 capital × 50bps (0.5%) = $5/day
    expect(computeFeeCostPerDay(10, 100, 50)).toBeCloseTo(5);
  });

  it("returns 0 when fee is 0 (typical reward market)", () => {
    expect(computeFeeCostPerDay(10, 100, 0)).toBe(0);
  });

  it("returns 0 when fills are 0", () => {
    expect(computeFeeCostPerDay(0, 100, 50)).toBe(0);
  });

  it("returns 0 when capital is 0", () => {
    expect(computeFeeCostPerDay(10, 0, 50)).toBe(0);
  });

  it("returns 0 for negative inputs", () => {
    expect(computeFeeCostPerDay(-1, 100, 50)).toBe(0);
    expect(computeFeeCostPerDay(10, 100, -1)).toBe(0);
  });
});

// ── computeCompositeScore ────────────────────────────────────────────────────

describe("computeCompositeScore", () => {
  it("equals expected reward when both costs are zero", () => {
    expect(computeCompositeScore(100, 0, 0)).toBeCloseTo(100);
  });

  it("subtracts dump cost from reward", () => {
    expect(computeCompositeScore(100, 30, 0)).toBeCloseTo(70);
  });

  it("subtracts fee cost from reward", () => {
    expect(computeCompositeScore(100, 0, 5)).toBeCloseTo(95);
  });

  it("subtracts both costs additively", () => {
    expect(computeCompositeScore(100, 30, 5)).toBeCloseTo(65);
  });

  it("can return a negative score for negative-EV markets", () => {
    // $50 reward, $80 dump cost, $10 fees → −$40/day
    expect(computeCompositeScore(50, 80, 10)).toBeCloseTo(-40);
  });

  it("does not clamp — negative inputs pass through (caller's responsibility)", () => {
    // Defensive math is in the upstream cost helpers; this is pure subtraction.
    expect(computeCompositeScore(100, -10, -10)).toBeCloseTo(120);
  });

  it("rank order: low-cost market outranks high-cost one with equal earnings", () => {
    const calm  = computeCompositeScore(100, 5, 1);   // 94
    const noisy = computeCompositeScore(100, 60, 5);  // 35
    expect(calm).toBeGreaterThan(noisy);
  });
});
