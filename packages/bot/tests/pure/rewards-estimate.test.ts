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

// ── Spread-based dump cost (Option C, 2026-04-30) ──────────────────────────
//
// Previously the third arg to computeDumpCostPerDay was the operator's
// configured `stopLossThreshold` — a worst-case-loss CEILING the unwind
// engine uses to decide when to FAK. Using it as the EXPECTED loss
// per fill was wildly pessimistic because the unwind engine resolves
// most fills passively at near-zero cost.
//
// At the call site in `http-rewards.ts` we now derive the fraction
// from the live book:
//
//   lossPerFillFraction = (bestAsk - bestBid) / mid
//
// — the market spread normalised to mid, which is the maker's
// theoretical round-trip transaction cost (Glosten-Milgrom). It
// self-adjusts per market: tight markets → low cost, wide markets →
// high cost. No new config knob.
//
// These tests show the formula's pure mechanics with realistic
// spread-derived inputs, and demonstrate the shrinkage relative to
// the old stopLoss-based estimate.
describe("dump cost with spread-based loss fraction", () => {
  const fillsPerDay = 0.4;     // typical for a medium-flow market
  const capital = 1200;        // per-leg capital cap
  const stopLossOld = 0.05;    // old "5%" worst-case ceiling

  it("typical 1¢ spread on a 50¢ market shrinks dump cost by ~60%", () => {
    // Mid 0.50, spread 0.01 → lossFraction = 0.02 (2%)
    // vs old stopLossThreshold = 0.05 (5%)
    const spread = 0.01;
    const mid = 0.50;
    const lossFraction = spread / mid;
    expect(lossFraction).toBeCloseTo(0.02);

    const newCost = computeDumpCostPerDay(fillsPerDay, capital, lossFraction);
    const oldCost = computeDumpCostPerDay(fillsPerDay, capital, stopLossOld);

    // 0.4 × 1200 × 0.02 = $9.60/day (new) vs $24/day (old).
    expect(newCost).toBeCloseTo(9.6);
    expect(oldCost).toBeCloseTo(24);
    // Sanity: the new value is exactly 40% of the old at this ratio.
    expect(newCost / oldCost).toBeCloseTo(0.4);
  });

  it("extreme-priced markets see proportionally smaller savings", () => {
    // At mid 0.30, the same 1¢ spread normalises to 0.033 (3.3%).
    // Closer to old 5% ceiling — savings are smaller for low-priced
    // markets where the book is structurally tighter relative to mid.
    const spread = 0.01;
    const mid = 0.30;
    const lossFraction = spread / mid;
    expect(lossFraction).toBeCloseTo(0.0333, 4);

    const newCost = computeDumpCostPerDay(fillsPerDay, capital, lossFraction);
    const oldCost = computeDumpCostPerDay(fillsPerDay, capital, stopLossOld);

    // Savings still meaningful but smaller.
    expect(newCost / oldCost).toBeGreaterThan(0.5);
    expect(newCost / oldCost).toBeLessThan(0.7);
  });

  it("wide-spread markets get penalised harder than tight ones", () => {
    // 2¢ spread on 50¢ mid → 4% loss fraction. Higher dump cost than
    // the 1¢ comparable, correctly reflecting that the bot has more to
    // lose on a forced exit.
    const tightSpread = 0.01;
    const wideSpread = 0.02;
    const mid = 0.50;

    const tightCost = computeDumpCostPerDay(fillsPerDay, capital, tightSpread / mid);
    const wideCost = computeDumpCostPerDay(fillsPerDay, capital, wideSpread / mid);

    expect(wideCost).toBeCloseTo(tightCost * 2);
  });

  it("zero spread (tight book at the same tick) collapses dump cost to zero", () => {
    // Edge case: bestBid == bestAsk (spread = 0). No transaction cost
    // for an instant exit. Dump cost should be zero regardless of
    // expected fills or capital.
    const lossFraction = 0;
    expect(computeDumpCostPerDay(fillsPerDay, capital, lossFraction)).toBe(0);
  });

  it("dump cost is now a diagnostic only — no longer feeds compositeScore", () => {
    // computeDumpCostPerDay still exists and is still computed at the call
    // site, but it's persisted as a display field, not a ranking input. The
    // ranking formula compositeScore = reward / (1 + fills) does not take
    // dumpCost as an argument anymore. This test pins the structural
    // change: even if dumpCost is large, compositeScore is unaffected.
    const reward = 28.13;
    const lossFraction = 0.01 / 0.50;
    const dumpCost = computeDumpCostPerDay(fillsPerDay, capital, lossFraction);
    expect(dumpCost).toBeGreaterThan(0); // dump cost is computed
    // compositeScore depends only on reward and fillsPerDay:
    expect(computeCompositeScore(reward, fillsPerDay)).toBeCloseTo(reward / (1 + fillsPerDay));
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

// Ranking formula:  compositeScore = expectedDailyReward / (1 + expectedFillsPerDay)
//
// Two ingredients only — both observable, no assumed dollar costs:
//   • numerator: rewards we'd earn while quoted
//   • denominator: 1 + expected fill events (regularised by 1 to avoid
//     divide-by-zero and anchor the "no-fill" case at full reward)
//
// What's deliberately NOT here: any subtraction of a dollar-amount loss
// per fill (stopLossThreshold × capital, spread × capital, or a flat
// "$X/fill"). The unwind engine handles realised exit cost; the four
// safety belts cap downside per market and per fill. dumpCostPerDay and
// feeCostPerDay are still computed elsewhere as display diagnostics, but
// they no longer feed ranking.
describe("computeCompositeScore", () => {
  it("zero fills/day: score equals full reward", () => {
    expect(computeCompositeScore(100, 0)).toBeCloseTo(100);
  });

  it("1 fill/day: score is half the reward", () => {
    expect(computeCompositeScore(100, 1)).toBeCloseTo(50);
  });

  it("0.5 fills/day: score is two-thirds of reward", () => {
    // 100 / (1 + 0.5) = 100 / 1.5 ≈ 66.67
    expect(computeCompositeScore(100, 0.5)).toBeCloseTo(100 / 1.5);
  });

  it("high fills decays smoothly without zeroing", () => {
    // 5 fills: 100 / 6 ≈ 16.67
    expect(computeCompositeScore(100, 5)).toBeCloseTo(100 / 6);
    // 20 fills: 100 / 21 ≈ 4.76 — still positive
    expect(computeCompositeScore(100, 20)).toBeCloseTo(100 / 21);
  });

  it("non-positive reward returns 0 (markets with no share shouldn't rank)", () => {
    expect(computeCompositeScore(0, 0.5)).toBe(0);
    expect(computeCompositeScore(-10, 0.5)).toBe(0);
  });

  it("rank order: low-fill market outranks high-fill at equal reward", () => {
    const calm = computeCompositeScore(100, 0.5);   // 66.67
    const noisy = computeCompositeScore(100, 5);    // 16.67
    expect(calm).toBeGreaterThan(noisy);
  });

  it("rank order: high reward CAN compensate for higher fill rate", () => {
    // SF Giants-like: $10.80 reward, 0.5 fills/day → 10.80 / 1.5 = 7.20
    // Hypothetical: $50 reward, 5 fills/day → 50 / 6 ≈ 8.33
    // High-flow market wins because reward is large enough to compensate.
    const lowFlow = computeCompositeScore(10.80, 0.5);
    const highReward = computeCompositeScore(50, 5);
    expect(highReward).toBeGreaterThan(lowFlow);
  });

  it("rank order: low reward + low fills loses to high reward + low fills", () => {
    // Boston Red Sox (no flow): $3.08, 0 fills → 3.08
    // Cavaliers (some flow): $28.13, 1 fill → 14.07
    // Cavaliers wins despite fillRisk because gross reward is much higher.
    const boston = computeCompositeScore(3.08, 0);
    const cavaliers = computeCompositeScore(28.13, 1);
    expect(cavaliers).toBeGreaterThan(boston);
  });

  // ── Property tests ────────────────────────────────────────────────────

  it("strictly monotonic in reward (holding fills constant)", () => {
    // For any fixed fillRisk, more reward → higher score. Linear, so
    // the ratio should match the reward ratio exactly.
    const fills = 0.7;
    const a = computeCompositeScore(10, fills);
    const b = computeCompositeScore(20, fills);
    const c = computeCompositeScore(100, fills);
    expect(b).toBeGreaterThan(a);
    expect(c).toBeGreaterThan(b);
    expect(b / a).toBeCloseTo(2);
    expect(c / a).toBeCloseTo(10);
  });

  it("strictly monotonic decreasing in fills (holding reward constant)", () => {
    // For any fixed reward, more fills → lower score. Each successive
    // fill brings less marginal penalty (1/(1+f) is convex from above).
    const reward = 50;
    const a = computeCompositeScore(reward, 0);
    const b = computeCompositeScore(reward, 1);
    const c = computeCompositeScore(reward, 5);
    const d = computeCompositeScore(reward, 100);
    expect(a).toBeGreaterThan(b);
    expect(b).toBeGreaterThan(c);
    expect(c).toBeGreaterThan(d);
  });

  it("asymptotic: very high fillRisk drives score toward 0 but never reaches it", () => {
    // 1000 fills/day: 100 / 1001 ≈ 0.0999 — small but positive.
    // The formula never returns exactly 0 for positive reward,
    // matching the "all candidate markets are theoretically rankable"
    // contract that the scanner's positive-EV gate relies on.
    const score = computeCompositeScore(100, 1000);
    expect(score).toBeGreaterThan(0);
    expect(score).toBeCloseTo(100 / 1001, 6);
  });

  it("homogeneous of degree 1 in reward (scale-invariance)", () => {
    // Doubling reward doubles score. Doubling fillRisk does NOT halve
    // the score (the +1 regularisation breaks that symmetry on purpose:
    // 0 fills = baseline always-quoting state).
    const fills = 0.4;
    const base = computeCompositeScore(10, fills);
    expect(computeCompositeScore(20, fills)).toBeCloseTo(2 * base);
    expect(computeCompositeScore(50, fills)).toBeCloseTo(5 * base);
    // Scaling fills: NOT homogeneous, by design.
    expect(computeCompositeScore(10, 2 * fills)).not.toBeCloseTo(base / 2);
  });

  it("transitivity of rank: if A > B and B > C then A > C", () => {
    // Quick sanity that the scoring induces a total order. (If this ever
    // failed, our rank-based selection in reward-scanner-engine would
    // pick the wrong markets.)
    const a = computeCompositeScore(50, 0.2);   // 41.67
    const b = computeCompositeScore(20, 0.5);   // 13.33
    const c = computeCompositeScore(8, 1);      // 4.00
    expect(a).toBeGreaterThan(b);
    expect(b).toBeGreaterThan(c);
    expect(a).toBeGreaterThan(c); // transitively
  });

  // ── Screenshot regression suite ──────────────────────────────────────
  //
  // Pin down the rank order for the rejected markets in the operator's
  // 2026-04-30 screenshot so a future change to the formula can't silently
  // re-introduce the bug we just fixed (markets like SF Giants and
  // Cavaliers being incorrectly rejected by negative C.Score).
  describe("regression — screenshot 2026-04-30 (markets that should be picked)", () => {
    // [reward $/d, est fills/day, expected to be picked?]
    const screenshotRows: ReadonlyArray<readonly [string, number, number, boolean]> = [
      ["Cavaliers vs Raptors",     28.13, 1.0,  true],
      ["SF Giants vs Tampa",       10.80, 0.54, true],
      ["Texas Rangers vs Detroit", 10.07, 0.5,  true],
      ["Atlanta Braves vs Rockies", 8.24, 0.6,  true],
      ["Cincinnati Reds vs Pgh",    5.84, 0.7,  true],
      ["Sabres vs Bruins",          5.50, 0.4,  true],
      ["Lightning vs Canadiens",    4.06, 0.3,  true],
      ["Madrid Open Andreeva",      3.97, 0.3,  true],
      ["Boston Red Sox (no flow)",  3.08, 0.0,  true],
    ];

    for (const [label, reward, fills, expectPicked] of screenshotRows) {
      it(`${label} scores positive under new formula`, () => {
        const score = computeCompositeScore(reward, fills);
        if (expectPicked) {
          expect(score).toBeGreaterThan(0);
          expect(score).toBeCloseTo(reward / (1 + fills), 4);
        }
      });
    }

    it("Cavaliers ranks above SF Giants (high reward dominates moderate fills)", () => {
      const cavaliers = computeCompositeScore(28.13, 1.0);  // 14.07
      const sfGiants = computeCompositeScore(10.80, 0.54);  // 7.01
      expect(cavaliers).toBeGreaterThan(sfGiants);
    });

    it("SF Giants ranks above Boston Red Sox (real reward beats zero-flow trickle)", () => {
      // Boston had been ranking #1 in the old formula because zero
      // fillRisk → zero dump cost → composite = full reward.
      // Under the new formula it still doesn't get penalized for being
      // safe (denominator is 1), but its modest gross reward keeps it
      // out of the top tier.
      const sfGiants = computeCompositeScore(10.80, 0.54);
      const boston = computeCompositeScore(3.08, 0);
      expect(sfGiants).toBeGreaterThan(boston);
    });
  });

  // ── Numerical edge cases ────────────────────────────────────────────

  it("handles very large rewards without overflow", () => {
    // Sanity at the magnitudes Polymarket can reach (large pools).
    expect(computeCompositeScore(1_000_000, 0.5)).toBeCloseTo(1_000_000 / 1.5);
  });

  it("handles fractional fills (the typical case)", () => {
    // Real fillRisk values are usually 0.001–0.05 fills/h × 24h =
    // 0.02–1.2 fills/day. Make sure small denominators don't lose
    // precision.
    expect(computeCompositeScore(50, 0.024)).toBeCloseTo(50 / 1.024, 6);
  });

  it("returns 0 when reward is exactly 0 (boundary, not -ε)", () => {
    // Zero-reward markets shouldn't rank — no upside to taking the slot.
    expect(computeCompositeScore(0, 5)).toBe(0);
    // Behavior at the boundary is a clean 0, not a NaN / Infinity.
    expect(Number.isFinite(computeCompositeScore(0, 0))).toBe(true);
  });

  it("never returns NaN or Infinity for valid finite inputs", () => {
    const inputs: ReadonlyArray<readonly [number, number]> = [
      [1, 0], [1e-9, 0], [1, 1e-9], [1e9, 0.5], [10, 1e9],
    ];
    for (const [reward, fills] of inputs) {
      const score = computeCompositeScore(reward, fills);
      expect(Number.isFinite(score)).toBe(true);
      expect(Number.isNaN(score)).toBe(false);
    }
  });
});
