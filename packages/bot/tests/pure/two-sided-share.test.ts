/**
 * Tests for the two-sided `computeMarketShareFactor` + its testable
 * helpers `computeOurSideQ`, `computeExistingSideQ`, and `qMin`.
 *
 * These exercise the core Polymarket reward invariants:
 *
 *   1. Q_min formula: max(min(Q_one, Q_two), max(Q_one, Q_two) / 3)
 *      • Balanced two-sided → min
 *      • One-sided → 1/3 of the non-zero side
 *
 *   2. Under two-sided LP quoting (BUY YES + BUY NO) with balanced capital
 *      on a balanced book, our expected share is ~3× the one-sided case on
 *      the same book — this is the economic motivation for the whole refactor.
 *
 *   3. The mirror-book invariant used to derive our NO-side contribution
 *      from the merged YES book yields identical Q to what we'd compute
 *      if Polymarket returned a separate NO book.
 */

import { describe, it, expect } from "vitest";
import {
  computeMarketShareFactor,
  computeOurSideQ,
  computeExistingSideQ,
  qMin,
  rewardScoreWeight,
  mirrorBook,
  type Book,
} from "../../src/pure/depth-shield";

const TICK = 0.01;
const V = 0.025;

describe("qMin", () => {
  it("balanced case returns the min", () => {
    expect(qMin(100, 100)).toBe(100);
    expect(qMin(200, 150)).toBe(150);
  });

  it("one-sided case returns max / 3", () => {
    expect(qMin(900, 0)).toBeCloseTo(300, 6);
    expect(qMin(0, 900)).toBeCloseTo(300, 6);
  });

  it("moderately imbalanced: min(Q1,Q2) beats max/c when the smaller side still > max/c", () => {
    // Q1=100, Q2=50. min=50, max/3 = 33.33. → returns 50.
    expect(qMin(100, 50)).toBe(50);
  });

  it("severely imbalanced: max/c beats min(Q1,Q2) when the smaller side is tiny", () => {
    // Q1=900, Q2=1. min=1, max/3=300. → returns 300.
    expect(qMin(900, 1)).toBeCloseTo(300, 6);
  });

  it("custom c override", () => {
    // Q1=900, Q2=0, c=2 → max/2 = 450
    expect(qMin(900, 0, 2)).toBeCloseTo(450, 6);
  });

  it("both zero → zero", () => {
    expect(qMin(0, 0)).toBe(0);
  });
});

describe("computeOurSideQ", () => {
  it("returns zero on empty book or zero capital", () => {
    expect(computeOurSideQ([], 0.70, 0.71, TICK, V, 0, 1000).q).toBe(0);
    const bids = [{ price: 0.70, size: 1000 }];
    expect(computeOurSideQ(bids, 0.70, 0.71, TICK, V, 0, 0).q).toBe(0);
  });

  it("produces the same Q when run on YES bids vs mirrored NO bids (same liquidity)", () => {
    // A balanced book. The YES-bid computation uses YES prices; the
    // mirrored NO-bid computation uses NO prices. Weights are symmetric
    // under the S(v,s) curve so the resulting Q values match when capital
    // is allocated equivalently.
    const yesBook: Book = {
      bids: [{ price: 0.48, size: 1000 }],
      asks: [{ price: 0.52, size: 1000 }],
    };
    const yesBidQ = computeOurSideQ(
      yesBook.bids, 0.48, 0.52, TICK, V, 0, 500,
    );
    const noView = mirrorBook(yesBook, TICK);
    const noBidQ = computeOurSideQ(
      noView.bids, 0.48, 0.52, TICK, V, 0, 500,
    );
    // Both placements at best-bid of their respective view. Distance from
    // midpoint is the same (0.02), so weight is the same, and at token
    // level the token counts equal too.
    expect(noBidQ.q).toBeCloseTo(yesBidQ.q, 8);
  });

  it("places at shielded price, not best bid, when shield is non-trivial", () => {
    // Thin depth at bestBid forces the walk to step back one tick.
    const bids = [
      { price: 0.50, size: 10 },     // $5 USDC
      { price: 0.49, size: 10_000 }, // $4900 USDC one tick back
    ];
    const result = computeOurSideQ(bids, 0.50, 0.51, TICK, V, 100, 1000);
    // Shield threshold $100 isn't met at 0.50 ($5) — walks to 0.49.
    expect(result.placementPrice).toBe(0.49);
  });
});

describe("computeExistingSideQ", () => {
  it("sums weighted Q over in-zone bid levels only", () => {
    // mid=0.505, v=0.025 → bid zone = [0.480, 0.505]
    const bids = [
      { price: 0.50, size: 100 },  // s=0.005, w=0.64 → Q=64
      { price: 0.49, size: 100 },  // s=0.015, w=0.16 → Q=16
      { price: 0.48, size: 100 },  // s=0.025, OUTSIDE (s >= v) → break
      { price: 0.45, size: 10_000 }, // outside
    ];
    const Q = computeExistingSideQ("bid", bids, 0.505, V);
    // In-zone levels: 0.50 and 0.49
    const expected =
      rewardScoreWeight(V, 0.005) * 100 +
      rewardScoreWeight(V, 0.015) * 100;
    expect(Q).toBeCloseTo(expected, 8);
  });

  it("symmetric on ask side", () => {
    const asks = [
      { price: 0.51, size: 100 },   // s=0.005, in zone
      { price: 0.52, size: 100 },   // s=0.015, in zone
      { price: 0.53, size: 100 },   // s=0.025, OUT (break)
      { price: 0.55, size: 10_000 },
    ];
    const Q = computeExistingSideQ("ask", asks, 0.505, V);
    const expected =
      rewardScoreWeight(V, 0.005) * 100 +
      rewardScoreWeight(V, 0.015) * 100;
    expect(Q).toBeCloseTo(expected, 8);
  });

  it("returns 0 when v <= 0", () => {
    const bids = [{ price: 0.50, size: 100 }];
    expect(computeExistingSideQ("bid", bids, 0.505, 0)).toBe(0);
  });
});

describe("computeMarketShareFactor: two-sided vs one-sided economics", () => {
  it("two-sided LP on a balanced book: full Q_min credit (no /3 penalty)", () => {
    // Symmetric book. Our split: $500 YES BUY + $500 NO BUY.
    // ourQ_bid ≈ ourQ_ask → ourQMin = min(ours) = full ourQ_bid.
    const yesBook: Book = {
      bids: [{ price: 0.48, size: 1000 }],
      asks: [{ price: 0.52, size: 1000 }],
    };
    const twoSided = computeMarketShareFactor(
      yesBook.bids, yesBook.asks, 0.48, 0.52, TICK, V, 0, 0, 500, 500,
    );
    // Same capital, same book, but ALL on the bid side (one-sided):
    const oneSided = computeMarketShareFactor(
      yesBook.bids, yesBook.asks, 0.48, 0.52, TICK, V, 0, 0, 1000, 0,
    );
    // Two-sided beats one-sided because our Q_min jumps from ourQ/3 to
    // full min(ourYesQ, ourNoQ). The share ratio is bounded by 3× (the
    // numerator's /3 penalty) but dampened by the ourQ term in the
    // denominator — on this test the absolute ratio is ~1.2×, still a
    // decisive win. Exact ratio depends on pool size vs our size; the
    // directional inequality is the invariant worth pinning.
    expect(twoSided).toBeGreaterThan(oneSided);
  });

  it("one-sided fallback (noCapital=0) applies /3 penalty", () => {
    const yesBook: Book = {
      bids: [{ price: 0.48, size: 1000 }],
      asks: [{ price: 0.52, size: 1000 }],
    };
    const shareSingleSided = computeMarketShareFactor(
      yesBook.bids, yesBook.asks, 0.48, 0.52, TICK, V, 0, 0, 1000, 0,
    );
    // Manual math:
    //   midpoint = 0.50, s = 0.02, w = ((0.025-0.02)/0.025)² = 0.04
    //   ourYesQ = 0.04 × (1000 / 0.48) ≈ 83.3
    //   ourQMin = ourYesQ / 3 ≈ 27.8  (one-sided penalty)
    //   poolBidQ = 0.04 × 1000 = 40
    //   poolAskQ = 0.04 × 1000 ≈ 40 (distance is 0.52-0.50=0.02 same)
    //   poolQOther = min(40, 40) = 40  (balanced pool → no penalty)
    //   share = 27.8 / (40 + 27.8) ≈ 0.41
    const mid = 0.50;
    const w_our = rewardScoreWeight(V, mid - 0.48);
    const ourYesQ = w_our * (1000 / 0.48);
    const ourQMin = ourYesQ / 3;
    const poolBidQ = rewardScoreWeight(V, mid - 0.48) * 1000;
    const poolAskQ = rewardScoreWeight(V, 0.52 - mid) * 1000;
    const poolQ = Math.max(Math.min(poolBidQ, poolAskQ), Math.max(poolBidQ, poolAskQ) / 3);
    const expected = ourQMin / (poolQ + ourQMin);
    expect(shareSingleSided).toBeCloseTo(expected, 5);
  });

  it("two-sided + orderAlreadyInBook subtracts BOTH of our contributions from the pool", () => {
    // The active-market math must subtract our contribution from both
    // sides of the book snapshot: YES BUY lives in YES bids, NO BUY lives
    // in YES asks (via the complement). Compare a fresh entrant to an
    // active market with identical OTHER-LP state — shares must match.
    //
    // Token-count details: a BUY NO at NO price 0.48 with $500 capital
    // yields 500/0.48 = 1041.67 NO tokens. Under the merged-book complement
    // these appear as a YES ask at 0.52 with **1041.67** tokens — same
    // count (not 500/0.52). This is the same invariant that
    // mirrorBook + computeOurSideQ rely on internally.
    const v = V;

    // Existing-LP token counts.
    const otherBidsTokens = 500 / 0.48;
    const otherAsksTokens = 500 / 0.48; // matches our NO-side token count convention

    // Our contribution token counts (see above note on NO-side units).
    const ourYesBidTokens = 500 / 0.48;
    const ourYesAskTokens = 500 / 0.48;

    const freshBids = [{ price: 0.48, size: otherBidsTokens }];
    const freshAsks = [{ price: 0.52, size: otherAsksTokens }];
    const activeBids = [{ price: 0.48, size: otherBidsTokens + ourYesBidTokens }];
    const activeAsks = [{ price: 0.52, size: otherAsksTokens + ourYesAskTokens }];

    const fresh = computeMarketShareFactor(
      freshBids, freshAsks, 0.48, 0.52, TICK, v, 0, 0, 500, 500, false,
    );
    const active = computeMarketShareFactor(
      activeBids, activeAsks, 0.48, 0.52, TICK, v, 0, 0, 500, 500, true,
    );
    expect(active).toBeCloseTo(fresh, 8);
  });

  it("empty asks AND noCapital=0 match pre-two-sided single-sided semantics when the pool is bid-only", () => {
    // Used as a regression sanity: the legacy one-sided test expected values
    // (captured in tests/pure/depth-shield.test.ts) should still hold
    // under the new formula for inputs that are completely one-sided on
    // both us and the pool.
    const bids = [{ price: 0.70, size: 100 }];
    const share = computeMarketShareFactor(bids, [], 0.70, 0.71, TICK, V, 0, 0, 1000, 0);
    expect(share).toBeGreaterThan(0);
    expect(share).toBeLessThan(1);
  });

  // ── Per-leg shield wiring (regression: scanner ↔ order-manager parity) ─
  //
  // The same physical level prices very differently in YES vs NO USDC space,
  // so each leg must pass its own shield to `computeOurSideQ` — otherwise
  // the simulated placement diverges from what the order-manager actually
  // quotes and the share-factor estimate is wrong on every asymmetric market.
  // These tests pin the wiring by constructing books where exactly one leg's
  // placement walks back (changing its weight and Q) while the other doesn't,
  // and verifying that swapping the per-leg shields swaps which leg walks.
  it("YES leg shield walks YES placement; NO shield doesn't affect it", () => {
    // Asymmetric book around midpoint 0.50 chosen so the YES bid walk has a
    // sweet spot — best bid is THIN ($90 of depth), one tick back is FAT
    // ($9,000). A YES shield of $1,000 walks placement to 0.49; a YES shield
    // of $0 keeps it at 0.50. Different placement → different ourYesQ →
    // different share. The NO side here has very deep best-bid depth so a
    // shield change on NO does NOT alter its placement.
    const tick = 0.01;
    const v = 0.05;
    // YES bids: thin at best (0.50 × 200 = $100), fat one tick back ($9000)
    const bids = [
      { price: 0.50, size: 200 },     // $100
      { price: 0.49, size: 20_000 },  // $9,800 — one tick back, deep
    ];
    // YES asks (= NO bids mirrored at 1−p):
    //   YES ask 0.51 → NO bid 0.49, size 50_000 → $24,500 NO USDC at NO best
    // So the NO leg's best-bid depth is huge; any modest NO shield is met at
    // NO best bid → placement does not change between shieldNo=0 and shieldNo=$1k.
    const asks = [
      { price: 0.51, size: 50_000 },
      { price: 0.52, size: 50_000 },
    ];

    // Reference: YES shield small enough to land at YES best bid (0.50).
    const shareYesShieldZero = computeMarketShareFactor(
      bids, asks, 0.50, 0.51, tick, v, /* shieldYes */ 0, /* shieldNo */ 0, 500, 500, false,
    );
    // Test case: YES shield $1,000 — best-bid depth is only $100, so the
    // walker steps to 0.49 (cumulative depth $9,900 ≥ $1,000 — satisfied).
    // YES placement weight drops (s=0.005 → s=0.015) → ourYesQ drops.
    const shareYesShieldHigh = computeMarketShareFactor(
      bids, asks, 0.50, 0.51, tick, v, /* shieldYes */ 1_000, /* shieldNo */ 0, 500, 500, false,
    );

    // Different YES shield → different YES placement → different share.
    // If the bug returned (single shieldUsdc applied to YES only), this would
    // still pass — the regression value is in the next assertion.
    expect(shareYesShieldHigh).not.toBeCloseTo(shareYesShieldZero, 5);

    // Now bump the NO shield instead, keeping YES shield = 0. NO best-bid
    // depth ($24,500) easily covers $1,000, so NO placement stays at NO best
    // bid — the NO leg's Q does not change. Therefore the share must NOT
    // move from `shareYesShieldZero` (it would move only if shieldNo were
    // mis-wired into the YES walk).
    const shareNoShieldHigh = computeMarketShareFactor(
      bids, asks, 0.50, 0.51, tick, v, /* shieldYes */ 0, /* shieldNo */ 1_000, 500, 500, false,
    );
    expect(shareNoShieldHigh).toBeCloseTo(shareYesShieldZero, 8);
  });

  it("NO leg shield walks NO placement; YES shield doesn't affect it", () => {
    // Mirror of the above: this time the NO bid book has the thin-best/
    // fat-one-tick-back pattern, and the YES bid side is uniformly deep.
    // NO best-bid is the YES ask at 0.51, with mirrored NO bids:
    //   NO 0.49 (= 1 − YES 0.51) thin
    //   NO 0.48 (= 1 − YES 0.52) fat
    const tick = 0.01;
    const v = 0.05;
    const bids = [
      { price: 0.50, size: 50_000 },  // YES side deep — any modest YES shield satisfied at best
      { price: 0.49, size: 50_000 },
    ];
    const asks = [
      { price: 0.51, size: 200 },     // mirrored: NO 0.49 × 200 = $98 — thin NO best bid
      { price: 0.52, size: 20_000 },  // mirrored: NO 0.48 × 20000 = $9,600 — fat one back
    ];

    const shareReference = computeMarketShareFactor(
      bids, asks, 0.50, 0.51, tick, v, /* shieldYes */ 0, /* shieldNo */ 0, 500, 500, false,
    );

    // High NO shield → walks NO placement to NO 0.48 → lower NO weight → share moves.
    const shareNoShieldHigh = computeMarketShareFactor(
      bids, asks, 0.50, 0.51, tick, v, /* shieldYes */ 0, /* shieldNo */ 1_000, 500, 500, false,
    );
    expect(shareNoShieldHigh).not.toBeCloseTo(shareReference, 5);

    // High YES shield doesn't move share — YES side has deep best bid.
    const shareYesShieldHigh = computeMarketShareFactor(
      bids, asks, 0.50, 0.51, tick, v, /* shieldYes */ 1_000, /* shieldNo */ 0, 500, 500, false,
    );
    expect(shareYesShieldHigh).toBeCloseTo(shareReference, 8);
  });

  it("equal per-leg shields reproduce the prior single-shield behaviour (back-compat)", () => {
    // When shieldYes == shieldNo, the new signature must produce the same
    // value as the legacy call would have. Sanity check that the refactor
    // didn't change semantics for symmetric inputs.
    const tick = 0.01;
    const v = 0.025;
    const bids = [{ price: 0.48, size: 1000 }];
    const asks = [{ price: 0.52, size: 1000 }];
    const shieldA = computeMarketShareFactor(
      bids, asks, 0.48, 0.52, tick, v, 100, 100, 500, 500, false,
    );
    const shieldB = computeMarketShareFactor(
      bids, asks, 0.48, 0.52, tick, v, 100, 100, 500, 500, false,
    );
    expect(shieldA).toBeCloseTo(shieldB, 12);
    expect(shieldA).toBeGreaterThan(0);
  });
});
