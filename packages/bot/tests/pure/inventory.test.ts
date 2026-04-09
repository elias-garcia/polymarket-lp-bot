import { describe, it, expect } from "vitest";
import {
  calcVwap,
  calcUnrealizedPnl,
  calcRealizedPnl,
  calcTotalPnl,
} from "../../src/pure/inventory";

describe("calcVwap", () => {
  it("returns the fill price on first buy (no prior position)", () => {
    expect(calcVwap(0, 0, 0.5, 100)).toBe(0.5);
  });

  it("returns 0 when both old and new quantities are 0", () => {
    expect(calcVwap(0, 0, 0.5, 0)).toBe(0);
  });

  it("computes a simple average for equal quantities at different prices", () => {
    // (0.4 * 100 + 0.6 * 100) / 200 = 0.5
    expect(calcVwap(0.4, 100, 0.6, 100)).toBeCloseTo(0.5);
  });

  it("weights by quantity correctly — larger existing position dominates", () => {
    // (0.4 * 200 + 0.6 * 100) / 300 = 140 / 300 ≈ 0.4667
    expect(calcVwap(0.4, 200, 0.6, 100)).toBeCloseTo(0.4667, 4);
  });

  it("returns the same price when adding at the existing avg cost", () => {
    expect(calcVwap(0.5, 100, 0.5, 50)).toBeCloseTo(0.5);
  });
});

describe("calcUnrealizedPnl", () => {
  it("returns 0 for an empty position", () => {
    expect(
      calcUnrealizedPnl(
        { yesBalance: 0, noBalance: 0, avgYesCost: 0, avgNoCost: 0 },
        0.5,
      ),
    ).toBe(0);
  });

  it("computes YES-only P&L correctly", () => {
    // 100 YES tokens, cost 0.40, mid 0.50 → value=50, cost=40 → +10
    expect(
      calcUnrealizedPnl(
        { yesBalance: 100, noBalance: 0, avgYesCost: 0.4, avgNoCost: 0 },
        0.5,
      ),
    ).toBeCloseTo(10);
  });

  it("computes NO-only P&L correctly (NO token is worth 1 − midpoint)", () => {
    // 100 NO tokens, cost 0.40, mid 0.50 → value=100×0.50=50, cost=40 → +10
    expect(
      calcUnrealizedPnl(
        { yesBalance: 0, noBalance: 100, avgYesCost: 0, avgNoCost: 0.4 },
        0.5,
      ),
    ).toBeCloseTo(10);
  });

  it("computes a mixed YES+NO position correctly", () => {
    // 100 YES at 0.40, 50 NO at 0.60, mid=0.50
    // YES:  100×0.50 − 100×0.40 = +10
    // NO:    50×0.50 −  50×0.60 =  −5
    // Total: +5
    expect(
      calcUnrealizedPnl(
        { yesBalance: 100, noBalance: 50, avgYesCost: 0.4, avgNoCost: 0.6 },
        0.5,
      ),
    ).toBeCloseTo(5);
  });

  it("returns a loss when cost basis is above midpoint", () => {
    // 100 YES at 0.70, mid 0.50 → value=50, cost=70 → −20
    expect(
      calcUnrealizedPnl(
        { yesBalance: 100, noBalance: 0, avgYesCost: 0.7, avgNoCost: 0 },
        0.5,
      ),
    ).toBeCloseTo(-20);
  });
});

describe("calcRealizedPnl", () => {
  it("calculates a profit when selling above average cost", () => {
    // 100 tokens, fill 0.60, avg cost 0.40 → 100 × 0.20 = +20
    expect(calcRealizedPnl(0.4, 0.6, 100)).toBeCloseTo(20);
  });

  it("calculates a loss when selling below average cost", () => {
    // 100 tokens, fill 0.30, avg cost 0.40 → 100 × (−0.10) = −10
    expect(calcRealizedPnl(0.4, 0.3, 100)).toBeCloseTo(-10);
  });

  it("returns 0 for a zero-size fill", () => {
    expect(calcRealizedPnl(0.4, 0.6, 0)).toBe(0);
  });

  it("returns 0 when fill price equals average cost", () => {
    expect(calcRealizedPnl(0.5, 0.5, 100)).toBe(0);
  });
});

describe("calcTotalPnl", () => {
  it("sums realized, unrealized, and reward components", () => {
    expect(calcTotalPnl(10, 5, 3)).toBe(18);
  });

  it("handles negative realized P&L", () => {
    expect(calcTotalPnl(-20, 5, 2)).toBe(-13);
  });

  it("returns 0 when all components are zero", () => {
    expect(calcTotalPnl(0, 0, 0)).toBe(0);
  });
});
