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

// ── Per-leg dump cost (two-sided regression) ────────────────────────────────
//
// Under two-sided quoting, each fill consumes only its leg's allocated
// capital — capitalYes for a YES BUY fill, capitalNo for a NO BUY fill.
// Multiplying combined fillRisk × capitalPerMarket double-counts exposure
// on every two-sided market (~2× at the default 50/50 split), biasing
// compositeScore against active markets. The fix in http-rewards/evaluate()
// computes per-leg dump cost and sums them. These tests pin that the math
// matches the principled formula and that the old single-call form
// over-counts when capitalYes + capitalNo == capitalPerMarket.
describe("two-sided dump cost: per-leg sum vs combined-fill misuse", () => {
  it("per-leg sum matches the principled formula", () => {
    // bidLeg = 0.5 fills/h, askLeg = 0.3 fills/h
    // capitalYes = $600, capitalNo = $400 (60/40 split, $1k total)
    // stopLoss = 5%
    //
    // True cost = bidLeg×24×capYes×stop + askLeg×24×capNo×stop
    //           = 0.5×24×600×0.05 + 0.3×24×400×0.05
    //           = $360 + $144 = $504/day
    const fillRiskBid = 0.5, fillRiskAsk = 0.3;
    const capYes = 600, capNo = 400, stop = 0.05;

    const perLegSum =
      computeDumpCostPerDay(computeExpectedFillsPerDay(fillRiskBid), capYes, stop) +
      computeDumpCostPerDay(computeExpectedFillsPerDay(fillRiskAsk), capNo, stop);

    // Closed-form principled value:
    const principled =
      fillRiskBid * 24 * capYes * stop + fillRiskAsk * 24 * capNo * stop;

    expect(perLegSum).toBeCloseTo(principled, 8);
  });

  it("regression: combined-fill × full capital over-counts by 2× at 50/50 split", () => {
    // The previous (buggy) formula:
    //   dumpCost = (bidLeg + askLeg) × 24 × capitalPerMarket × stopLoss
    // Demonstrably wrong: at 50/50 split the principled formula is half.
    const fillRiskBid = 0.4, fillRiskAsk = 0.4;
    const capYes = 500, capNo = 500, capTotal = capYes + capNo, stop = 0.05;

    const principled =
      fillRiskBid * 24 * capYes * stop + fillRiskAsk * 24 * capNo * stop;
    const buggyOldFormula =
      (fillRiskBid + fillRiskAsk) * 24 * capTotal * stop;

    expect(buggyOldFormula).toBeCloseTo(principled * 2, 8);

    // The fix produces the principled value exactly.
    const fixed =
      computeDumpCostPerDay(computeExpectedFillsPerDay(fillRiskBid), capYes, stop) +
      computeDumpCostPerDay(computeExpectedFillsPerDay(fillRiskAsk), capNo, stop);
    expect(fixed).toBeCloseTo(principled, 8);
    expect(fixed).toBeLessThan(buggyOldFormula);
  });

  it("single-sided (askRatio=0) reduces to the original single-side cost", () => {
    // Sanity: when askLeg = 0 and capNo = 0, the per-leg sum collapses to
    // the single-leg cost — no behavioural change for legacy single-sided
    // configurations.
    const fillRiskBid = 0.4;
    const capYes = 1000, capNo = 0, stop = 0.05;
    const perLegSum =
      computeDumpCostPerDay(computeExpectedFillsPerDay(fillRiskBid), capYes, stop) +
      computeDumpCostPerDay(0, capNo, stop);
    const expected = fillRiskBid * 24 * capYes * stop;
    expect(perLegSum).toBeCloseTo(expected, 10);
  });

  it("matches the same logic for fee cost", () => {
    // The fee-cost formula has the same shape, so the fix applies identically.
    // 100 bps maker fee on each leg — verify per-leg sum vs combined.
    const fillRiskBid = 0.5, fillRiskAsk = 0.5;
    const capYes = 500, capNo = 500, makerBps = 100;

    const perLegSum =
      computeFeeCostPerDay(computeExpectedFillsPerDay(fillRiskBid), capYes, makerBps) +
      computeFeeCostPerDay(computeExpectedFillsPerDay(fillRiskAsk), capNo, makerBps);
    const principled =
      fillRiskBid * 24 * capYes * (makerBps / 10_000) +
      fillRiskAsk * 24 * capNo * (makerBps / 10_000);
    expect(perLegSum).toBeCloseTo(principled, 8);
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
