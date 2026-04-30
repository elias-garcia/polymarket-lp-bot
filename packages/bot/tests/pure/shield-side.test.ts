/**
 * Tests for `walkSideForShield` and `canSatisfyShield` — the parameterized
 * shield-walk pure functions.
 *
 * Under two-sided LP quoting we run the same bid-side math on both sides
 * of the merged book. The `side` parameter is the only difference between
 * walking BID (for BUY YES) and walking ASK (for BUY NO via the mirrored
 * complement). This test pins:
 *
 *   1. BID walk produces identical results to the pre-refactor
 *      walkBidsForShield (back-compat).
 *   2. ASK walk on the same book is symmetric — steps upward from bestAsk
 *      rather than downward from bestBid.
 *   3. canSatisfyShield returns boolean consistent with the walk result.
 *   4. shieldUsdc <= 0 short-circuits to "satisfied" on either side.
 *   5. Running the bid walk on a mirrored book gives the same result as
 *      running the ask walk on the original — confirms mirror+bid ≡ ask.
 */

import { describe, it, expect } from "vitest";
import {
  walkSideForShield,
  canSatisfyShield,
  lookupFromArray,
  mirrorBook,
  type Book,
} from "../../src/pure/depth-shield";

const TICK = 0.01;
const V = 0.025; // rewards max spread

describe("walkSideForShield", () => {
  it("BID walk: accumulates depth downward from bestBid, returns satisfied when shield met", () => {
    // Tight spread: bestBid=0.48, bestAsk=0.49 → slackTicks = floor((2*2-1)/2) = 1
    // → walk visits price 0.48 (i=0) then 0.47 (i=1).
    const bids = [
      { price: 0.48, size: 500 },  // $240
      { price: 0.47, size: 2000 }, // $1180 cumulative
      { price: 0.46, size: 5000 }, // (outside zone — not visited)
    ];
    const lookup = lookupFromArray(bids, TICK);
    const res = walkSideForShield("bid", 0.48, 0.49, TICK, V, 1000, lookup);

    expect(res.satisfied).toBe(true);
    if (res.satisfied) {
      // Threshold ($1000) met at 0.47.
      expect(res.price).toBe(0.47);
      expect(res.cumulativeUsdc).toBeGreaterThanOrEqual(1000);
    }
  });

  it("BID walk: returns satisfied=false when shield exceeds in-zone depth", () => {
    const bids = [
      { price: 0.48, size: 50 },  // $24
      { price: 0.47, size: 50 },  // $47.5 cum
    ];
    const lookup = lookupFromArray(bids, TICK);
    const res = walkSideForShield("bid", 0.48, 0.49, TICK, V, 1_000_000, lookup);

    expect(res.satisfied).toBe(false);
  });

  it("ASK walk: accumulates depth upward from bestAsk (mirror of bid walk)", () => {
    // Same tight spread, asks visited: 0.49 (i=0), 0.50 (i=1).
    const asks = [
      { price: 0.49, size: 500 },
      { price: 0.50, size: 2000 },
      { price: 0.51, size: 5000 }, // (outside zone)
    ];
    const lookup = lookupFromArray(asks, TICK);
    const res = walkSideForShield("ask", 0.48, 0.49, TICK, V, 1000, lookup);

    expect(res.satisfied).toBe(true);
    if (res.satisfied) {
      expect(res.price).toBe(0.50);
      expect(res.cumulativeUsdc).toBeGreaterThanOrEqual(1000);
    }
  });

  it("BID walk on mirrored book ≡ ASK walk on original book (key invariant)", () => {
    const yesBook: Book = {
      bids: [
        { price: 0.48, size: 500 },
        { price: 0.47, size: 2000 },
      ],
      asks: [
        { price: 0.49, size: 700 },
        { price: 0.50, size: 3000 },
      ],
    };
    const yesAskLookup = lookupFromArray(yesBook.asks, TICK);

    // ASK walk on YES book
    const askOnYes = walkSideForShield(
      "ask", 0.48, 0.49, TICK, V, 1000, yesAskLookup,
    );

    // BID walk on mirrored book (NO view). bestBid of NO = 1 − 0.49 = 0.51,
    // bestAsk of NO = 1 − 0.48 = 0.52. The mirrored bids are the original
    // asks re-expressed: 1-0.49=0.51 (size 700), 1-0.50=0.50 (size 3000).
    const noBook = mirrorBook(yesBook, TICK);
    const noBidLookup = lookupFromArray(noBook.bids, TICK);
    const bidOnNo = walkSideForShield(
      "bid", 0.51, 0.52, TICK, V, 1000, noBidLookup,
    );

    // Satisfaction flag matches — both walks see the same underlying token
    // depth and hit the shield at the same corresponding level. Prices
    // mirror via p ↔ 1 − p.
    //
    // NOTE: cumulativeUsdc does NOT match between the two views — the same
    // tokens have different USDC value in YES-price vs NO-price space
    // (size × yes_price != size × no_price). This is intentional: the
    // shield threshold (denominated in USDC) is evaluated in each side's
    // own price space, because that's the price at which the tokens would
    // be consumed by taker flow hitting that side.
    expect(bidOnNo.satisfied).toBe(askOnYes.satisfied);
    if (bidOnNo.satisfied && askOnYes.satisfied) {
      expect(bidOnNo.price).toBeCloseTo(1 - askOnYes.price, 4);
    }
  });

  it("honours the rewards-zone boundary — never steps outside v ticks", () => {
    // Shallow book where satisfying the shield would require stepping
    // further than v allows. v=0.025 with tick=0.01 and spread=0.01 gives
    // slackTicks = floor((2*2 - 1)/2) = 1 tick of room past best bid.
    const bids = [
      { price: 0.50, size: 100 },   // $50
      { price: 0.49, size: 100 },   // $99
      { price: 0.48, size: 100_000 },  // $48,099 (enough, but maybe outside zone)
    ];
    const lookup = lookupFromArray(bids, TICK);
    // Shield 5000 — only 0.48 has the depth. Is 0.48 inside the zone?
    // bestBid=0.50, bestAsk=0.51, v=0.025 → slackTicks = floor((2*2-1)/2) = 1.
    // So we walk 0.50 (i=0) and 0.49 (i=1). 0.48 is OUT OF ZONE.
    const res = walkSideForShield("bid", 0.50, 0.51, TICK, V, 5000, lookup);

    expect(res.satisfied).toBe(false);
    // Cumulative stops at 0.49's level inclusive.
    expect(res.cumulativeUsdc).toBeLessThan(5000);
  });
});

describe("canSatisfyShield", () => {
  it("short-circuits to true when shieldUsdc <= 0 (either side)", () => {
    const empty = lookupFromArray([], TICK);
    expect(canSatisfyShield("bid", 0.5, 0.5, TICK, V, 0, empty)).toBe(true);
    expect(canSatisfyShield("ask", 0.5, 0.5, TICK, V, -1, empty)).toBe(true);
  });

  it("returns true iff the walk is satisfied", () => {
    const bids = [{ price: 0.48, size: 10_000 }]; // $4800, plenty at best bid alone
    const lookup = lookupFromArray(bids, TICK);
    expect(canSatisfyShield("bid", 0.48, 0.49, TICK, V, 1000, lookup)).toBe(true);
    expect(canSatisfyShield("bid", 0.48, 0.49, TICK, V, 10_000, lookup)).toBe(false);
  });
});

// ─── Kaufland scenario: scanner ↔ order-manager agreement ────────────────
//
// Repro of the bug observed in production on
// "LoL: Kaufland Hangry Knights vs ROSSMANN Centaurs": a heavily-skewed
// market (YES mid 86¢) where the *same physical book* gave very different
// USDC verdicts depending on which price space the shield was evaluated in.
//
// The scanner pre-fix called canSatisfyShield("ask", ...) on the YES book
// at YES prices — the YES asks at $0.87 multiplied by 3,100 tokens looked
// like $2,697 of depth, easily passing the $1,000 shield. The order-
// manager evaluated the same level as a NO bid at $0.13 = $403, which
// failed the shield. Result: scanner admits the market, order-manager
// refuses to quote NO, market sits in the cockpit forever quoting only
// YES. The principled fix in the scanner is to mirror the book and walk
// NO bids at NO prices, identical to the order-manager. This test pins
// that the shield-side primitive *itself* gives the right verdict when
// called the right way — the scanner's wrapper is responsible for
// passing the mirrored book.

describe("canSatisfyShield — asymmetric market (Kaufland repro)", () => {
  // Snapshot of the merged book at the moment the bug surfaced.
  const yesBids: ReadonlyArray<{ price: number; size: number }> = [
    { price: 0.85, size: 16 },
    { price: 0.84, size: 1_900 },
    { price: 0.83, size: 2_400 },
    { price: 0.80, size: 3_300 },
  ];
  const yesAsks: ReadonlyArray<{ price: number; size: number }> = [
    { price: 0.86, size: 98 },
    { price: 0.87, size: 3_100 },
    { price: 0.88, size: 3_400 },
    { price: 0.91, size: 4_300 },
  ];
  const SHIELD = 1_000;

  it("YES BUY shield: passes on the bid side (the side that's actually liquid)", () => {
    const yesBidLookup = lookupFromArray([...yesBids], TICK);
    // 0.85 × 16 = $13.60; 0.84 × 1900 = $1596 → cumulative $1609 ≥ shield.
    const ok = canSatisfyShield("bid", 0.85, 0.86, TICK, V, SHIELD, yesBidLookup);
    expect(ok).toBe(true);
  });

  it("PRE-FIX behaviour: walking YES asks at YES prices spuriously passes the shield", () => {
    // This is what the scanner did before the fix — passes the YES book
    // raw with side="ask". The walk multiplies tokens × YES price, which
    // for asks are HIGH (0.86, 0.87) and inflate the apparent depth.
    const yesAskLookup = lookupFromArray([...yesAsks], TICK);
    // 0.86 × 98 = $84.28; 0.87 × 3100 = $2697 → cumulative ≈ $2,781 ≫ shield.
    const ok = canSatisfyShield("ask", 0.85, 0.86, TICK, V, SHIELD, yesAskLookup);
    expect(ok).toBe(true); // ← inflated PASS — this is the bug we're fixing
  });

  it("POST-FIX behaviour: walking NO bids at NO prices correctly fails the shield", () => {
    // The principled fix mirrors the YES book to NO and walks NO bids
    // at NO prices, matching how the order-manager evaluates the NO
    // leg. NO prices are LOW (0.13, 0.14) so token-price multiplication
    // produces a much smaller USDC number on the same physical depth.
    const noMirrored = mirrorBook({ bids: yesBids, asks: yesAsks } as Book, TICK);
    const noBestBid = 1 - 0.86; // 0.14
    const noBestAsk = 1 - 0.85; // 0.15
    const noBidLookup = lookupFromArray(noMirrored.bids, TICK);
    // 0.14 × 98 = $13.72; 0.13 × 3100 = $403 → cumulative ≈ $417 < shield.
    const ok = canSatisfyShield("bid", noBestBid, noBestAsk, TICK, V, SHIELD, noBidLookup);
    expect(ok).toBe(false); // ← correct FAIL — order-manager would refuse NO
  });

  it("invariant: scanner agrees with order-manager when both use NO-price math", () => {
    // The same NO-price math the order-manager runs in
    // order-manager-engine.ts:244-266 must produce the same boolean as
    // the scanner's POST-FIX askOk check. If these ever diverge again, a
    // future bug will leak in: a market admitted but un-quotable on NO.
    const noMirrored = mirrorBook({ bids: yesBids, asks: yesAsks } as Book, TICK);
    const noBidLookup = lookupFromArray(noMirrored.bids, TICK);
    const scannerVerdict = canSatisfyShield("bid", 1 - 0.86, 1 - 0.85, TICK, V, SHIELD, noBidLookup);

    // Order-manager equivalent: walkSideForShield("bid", noBestBid, noBestAsk, ...)
    const orderManagerWalk = walkSideForShield(
      "bid", 1 - 0.86, 1 - 0.85, TICK, V, SHIELD, noBidLookup,
    );

    expect(scannerVerdict).toBe(orderManagerWalk.satisfied);
  });
});
