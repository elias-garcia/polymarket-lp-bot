import { describe, it, expect } from "vitest";
import {
  computeWeightedFillPrice,
  computeFillCost,
  computeSpreadCost,
  dumpSideFor,
} from "../../src/pure/fill-math";

// ─── computeWeightedFillPrice ─────────────────────────────────────────────────
//
// This function was introduced to fix Bug 1: the fill-handler was using
// msg.price (the top-level Polymarket WS trade price) as the fill price.
// In binary markets that price is the TAKER's price — when a BUY NO taker
// fills our YES bid at 0.40, msg.price = 0.60 (the NO complement).
//
// Regression: Marozsan fill — our YES bid at 0.40 → msg.price = 0.60 →
// implied fillPrice = 0.60 → spreadCost per-share = 0.21 (wrong) instead
// of using makerOrder.price = 0.40 → spread = 0.01 (correct YES price).

describe("computeWeightedFillPrice", () => {
  it("returns 0 for empty orders", () => {
    expect(computeWeightedFillPrice([])).toBe(0);
  });

  it("returns the price directly for a single fill", () => {
    expect(computeWeightedFillPrice([{ price: 0.40, size: 774.35 }])).toBeCloseTo(0.40, 10);
  });

  it("returns size-weighted average for two fills at different prices", () => {
    // 500 shares at 0.39, 300 shares at 0.41 → weighted avg = (195 + 123) / 800 = 0.3975
    const fills = [
      { price: 0.39, size: 500 },
      { price: 0.41, size: 300 },
    ];
    expect(computeWeightedFillPrice(fills)).toBeCloseTo(0.3975, 10);
  });

  it("is not the same as a simple average when sizes differ", () => {
    // Simple avg = (0.38 + 0.42) / 2 = 0.40
    // Weighted  = (0.38×900 + 0.42×100) / 1000 = 0.384
    const fills = [
      { price: 0.38, size: 900 },
      { price: 0.42, size: 100 },
    ];
    const weighted = computeWeightedFillPrice(fills);
    expect(weighted).toBeCloseTo(0.384, 10);
    expect(weighted).not.toBeCloseTo(0.40, 5); // NOT the naive average
  });

  // ── Regression: Marozsan fill (Bug 1) ─────────────────────────────────────
  // Before fix: msg.price = 0.60 (NO complement of 0.40 YES bid) was used.
  // After fix:  makerOrder.price = 0.40 is used → correct YES fill price.
  it("Marozsan regression — single YES bid at 0.40 gives 0.40, not 0.60 complement", () => {
    const fills = [{ price: 0.40, size: 774.35 }];
    const price = computeWeightedFillPrice(fills);
    expect(price).toBeCloseTo(0.40, 10);
    expect(price).not.toBeCloseTo(0.60, 5); // 0.60 = 1 - 0.40 (the wrong complement)
  });
});

// ─── computeFillCost ──────────────────────────────────────────────────────────
//
// Measures how adverse a fill was relative to the midpoint.
// Positive = adverse (we paid above mid for a BUY, or sold below mid).
// Negative = favourable (rare for LP makers).
// Zero     = fill exactly at mid.

describe("computeFillCost", () => {
  it("BUY fill above mid → positive (adverse)", () => {
    // Bought at 0.40, mid = 0.39 → paid 1¢ too much
    expect(computeFillCost("BUY", 0.40, 0.39)).toBeCloseTo(0.01, 10);
  });

  it("BUY fill at mid → zero (neutral)", () => {
    expect(computeFillCost("BUY", 0.40, 0.40)).toBeCloseTo(0, 10);
  });

  it("BUY fill below mid → negative (favourable)", () => {
    expect(computeFillCost("BUY", 0.38, 0.40)).toBeCloseTo(-0.02, 10);
  });

  it("SELL fill below mid → positive (adverse)", () => {
    // Sold at 0.60, mid = 0.61 → received 1¢ less than mid
    expect(computeFillCost("SELL", 0.60, 0.61)).toBeCloseTo(0.01, 10);
  });

  it("SELL fill at mid → zero (neutral)", () => {
    expect(computeFillCost("SELL", 0.61, 0.61)).toBeCloseTo(0, 10);
  });

  it("SELL fill above mid → negative (favourable)", () => {
    expect(computeFillCost("SELL", 0.62, 0.61)).toBeCloseTo(-0.01, 10);
  });
});

// ─── computeSpreadCost ────────────────────────────────────────────────────────
//
// This function was introduced to fix Bug 2: the fill-handler computed
//   spreadCost = |fillPrice − dumpPrice|
// — a per-share price delta, not a USDC dollar amount.  Without × size the
// realizedPnl showed ~$0 (or the per-share delta) instead of the real loss.
//
// Regression: Marozsan fill — 774.35 shares, ¢1 loss/share → real loss ≈ $7.74
// (at 0.39 dump) or $12.22 (at 0.384 actual avg dump from screenshot).
// Bug recorded: $0.21 (the per-share delta, missing the × 774.35 multiplier).

describe("computeSpreadCost", () => {
  it("returns 0 when fill and dump are at the same price", () => {
    expect(computeSpreadCost(0.40, 0.40, 500)).toBe(0);
  });

  it("is symmetric — SELL dump loss same regardless of which price is higher", () => {
    // fill at 0.40, dump at 0.39 (sold lower → loss)
    const lossA = computeSpreadCost(0.40, 0.39, 100);
    // fill at 0.39, dump at 0.40 (bought back higher → loss)
    const lossB = computeSpreadCost(0.39, 0.40, 100);
    expect(lossA).toBeCloseTo(lossB, 10);
  });

  it("scales linearly with size", () => {
    const cost100 = computeSpreadCost(0.40, 0.39, 100);
    const cost200 = computeSpreadCost(0.40, 0.39, 200);
    expect(cost200).toBeCloseTo(cost100 * 2, 10);
  });

  // ── Regression: Bug 2 — missing × size ────────────────────────────────────
  // Before fix: realizedPnl was debited by 0.01 (per-share delta) not $7.74.
  it("Marozsan regression — 1¢ spread × 774.35 shares = ~$7.74, not $0.01", () => {
    const cost = computeSpreadCost(0.40, 0.39, 774.35);
    expect(cost).toBeCloseTo(7.7435, 4);       // correct dollar amount
    expect(cost).not.toBeCloseTo(0.01, 2);     // not the raw per-share delta
  });

  // ── Combined Bug 1 + Bug 2 regression (the actual Marozsan numbers) ────────
  // Old code: fillPrice = 0.60 (complement), no × size
  //   spreadCost = |0.60 - 0.39| = 0.21  ← what the DB stored
  // New code: fillPrice = 0.40 (correct), × size
  //   spreadCost = |0.40 - 0.39| × 774.35 = $7.74  (at the signed dump price)
  //   spreadCost = |0.40 - 0.384| × 774.35 ≈ $12.24 (at the actual avg dump)
  it("old buggy computation (no size multiplier) gives ~$0.21 — confirming the bug", () => {
    // Reproduce the old bug: |0.60 - 0.39| with no × size
    const buggedCost = Math.abs(0.60 - 0.39); // missing size!
    expect(buggedCost).toBeCloseTo(0.21, 5);
  });

  it("correct computation (with size, correct fillPrice) gives ~$12.24", () => {
    const dumpPriceActual = 297.52 / 774.4; // avg from Polymarket screenshot ≈ 0.3842
    const cost = computeSpreadCost(0.40, dumpPriceActual, 774.4);
    expect(cost).toBeCloseTo(12.22, 1); // matches Polymarket's -$12.22 P&L
  });
});

// ─── dumpSideFor ─────────────────────────────────────────────────────────────

describe("dumpSideFor", () => {
  it("BUY fill → SELL dump (sell to go flat)", () => {
    expect(dumpSideFor("BUY")).toBe("SELL");
  });

  it("SELL fill → BUY dump (buy back to go flat)", () => {
    expect(dumpSideFor("SELL")).toBe("BUY");
  });
});
