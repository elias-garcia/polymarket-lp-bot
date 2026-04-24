import { describe, it, expect } from "vitest";
import { selectDumpPrice, hasSufficientDumpLiquidity, stripBotBuyOrder, ceilToCent, ceilToTick, floorDumpSize, maxSellSizeDecimals, type OrderbookLevel } from "../../src/pure/dump";

// ─── Test helper ─────────────────────────────────────────────────────────────

/**
 * Build a bids array the way getOrderbook() returns it: sorted highest → lowest.
 * Accepts [price, size] pairs in any order; sorts them automatically so tests
 * can list levels in a readable order without caring about insertion order.
 */
function bids(levels: [number, number][]): OrderbookLevel[] {
  return [...levels]
    .sort(([a], [b]) => b - a)           // highest first — mirrors getOrderbook sort
    .map(([price, size]) => ({ price, size }));
}

// ─── Regression: Shymanovich market dump incident ────────────────────────────
//
// Date   : 2025 (exact date in git history)
// Market : Shymanovich fight outcome (YES token)
// Fill   : BUY 5,673 YES @ 0.52 USDC
// Book after fill:
//   bids = [{ price: 0.10, size: 5673 }]   ← only remaining bid was a 10¢ stub
//
// Pre-scan behaviour (the primary fix):
//   hasSufficientDumpLiquidity: only one price level → returns false → market
//   skipped at scan time. The bot never enters the market in the first place,
//   so the catastrophic-dump scenario never materializes.
//
// If we DID end up in this position (e.g. the book evaporated post-entry),
// stop-loss semantics mean we dump anyway — the alternative is holding
// worthless inventory. The hard safety floor (fillPrice × 0.5 = 0.26) stops
// the dump from clearing through the 10¢ stub, capping the realized loss at
// the floor price rather than the stub price.

describe("regression: Shymanovich market dump incident", () => {
  // Exact book state when executeDump ran: bot's own 0.52 BUY was consumed by the
  // fill, leaving only the lone 10¢ stub.
  const incidentBook: OrderbookLevel[] = [{ price: 0.10, size: 5673 }];
  const FILL_PRICE           = 0.52;
  const MAX_SLIPPAGE         = 0.25;  // scan-time dump-liquidity check only
  const HARD_SAFETY_FLOOR    = 0.5;   // FAK-time hard floor (50% of entry)
  const HARD_FLOOR_PRICE     = FILL_PRICE * (1 - HARD_SAFETY_FLOOR); // 0.26

  it("hasSufficientDumpLiquidity rejects — only one price level, market should be skipped at scan time", () => {
    expect(hasSufficientDumpLiquidity(incidentBook, MAX_SLIPPAGE)).toBe(false);
  });

  it("selectDumpPrice clamps dump to hard safety floor — the 10¢ stub is NOT swept", () => {
    // Stop-loss semantics: we PROCEED, but the hard floor protects us from
    // the catastrophic 10¢ clearing price. dumpPrice = max(0.10, 0.26) = 0.26.
    const result = selectDumpPrice(incidentBook, FILL_PRICE, HARD_SAFETY_FLOOR);
    expect(result.proceed).toBe(true);
    if (result.proceed) {
      expect(result.bestPrice).toBe(0.10);
      expect(result.worstPrice).toBe(0.10);
      expect(result.dumpPrice).toBeCloseTo(0.26, 10);
      expect(result.hardFloorHit).toBe(true);
    }
  });

  it("old minAcceptable value reflects the scan-time tolerance (still 0.39 on 25%)", () => {
    const oldMin = FILL_PRICE * (1 - MAX_SLIPPAGE);
    expect(oldMin).toBeCloseTo(0.39, 10);
    // The scan-time check is what prevents entry. At runtime the hard floor
    // is much more permissive (0.26) — intentionally, because stop-loss
    // runtime behavior prioritises liquidation over loss-minimisation once
    // the trigger has fired.
    expect(HARD_FLOOR_PRICE).toBeCloseTo(0.26, 10);
    expect(HARD_FLOOR_PRICE).toBeLessThan(oldMin);
  });
});

// ─── hasSufficientDumpLiquidity ──────────────────────────────────────────────

describe("hasSufficientDumpLiquidity", () => {

  it("returns false for an empty book", () => {
    expect(hasSufficientDumpLiquidity([], 0.25)).toBe(false);
  });

  it("returns false when only one price level exists (Shymanovich scenario — lone 10¢ stub)", () => {
    // After the fill consumes the best bid, there are no remaining bids at all.
    const book = bids([[0.10, 5673]]);
    expect(hasSufficientDumpLiquidity(book, 0.25)).toBe(false);
  });

  it("returns false when only one price level exists even with large depth at bestBid", () => {
    // Many orders at 0.52, but nothing below → dump would find empty book after fill.
    const book = bids([[0.52, 10_000]]);
    expect(hasSufficientDumpLiquidity(book, 0.25)).toBe(false);
  });

  it("returns false when next level below bestBid is a catastrophic stub (Shymanovich pattern)", () => {
    // bestBid=0.52, minDumpPrice=0.39. Next level = 0.10 < 0.39 → insufficient.
    const book = bids([[0.52, 200], [0.10, 50]]);
    expect(hasSufficientDumpLiquidity(book, 0.25)).toBe(false);
  });

  it("returns false with multiple stacked orders at bestBid — only the next distinct level matters", () => {
    // Many orders at 0.52 (same price), then a stub at 0.10.
    // All 0.52 orders are on the same price level and would be consumed together.
    // find(b => b.price < 0.52) skips them all and finds 0.10.
    const book: OrderbookLevel[] = [
      { price: 0.52, size: 200 },
      { price: 0.52, size: 300 },  // same level, stacked
      { price: 0.52, size: 100 },  // same level, stacked
      { price: 0.10, size: 50 },   // next distinct level — catastrophic gap
    ];
    expect(hasSufficientDumpLiquidity(book, 0.25)).toBe(false);
  });

  it("returns true when next level below bestBid is within slippage tolerance", () => {
    // bestBid=0.52, minDumpPrice=0.39. Next level = 0.49 >= 0.39 → sufficient.
    const book = bids([[0.52, 200], [0.49, 150], [0.45, 100]]);
    expect(hasSufficientDumpLiquidity(book, 0.25)).toBe(true);
  });

  it("returns true when next level is exactly at the slippage boundary", () => {
    // bestBid=0.52, minDumpPrice=0.52*0.75=0.39. Next level = 0.39 → exactly at boundary → sufficient.
    const book = bids([[0.52, 200], [0.39, 100]]);
    expect(hasSufficientDumpLiquidity(book, 0.25)).toBe(true);
  });

  it("returns false when next level is one tick below the boundary", () => {
    // bestBid=0.52, minDumpPrice=0.39. Next level = 0.38 < 0.39 → insufficient.
    const book = bids([[0.52, 200], [0.38, 100]]);
    expect(hasSufficientDumpLiquidity(book, 0.25)).toBe(false);
  });

  it("returns true with a deep book of many tightly-packed levels", () => {
    // Healthy order book: many levels, none with a big gap.
    const book = bids([[0.52, 100], [0.51, 100], [0.50, 100], [0.49, 100], [0.48, 100]]);
    expect(hasSufficientDumpLiquidity(book, 0.25)).toBe(true);
  });

  it("without minRequiredSize: price levels determine the outcome, not size", () => {
    // When minRequiredSize is omitted the size guard is disabled.
    // Outcome is determined solely by whether the next level's PRICE is in range.
    const tinyButClose = bids([[0.52, 1000], [0.45, 1]]);    // 0.45 >= 0.39 → pass
    const hugeButFar   = bids([[0.52, 1000], [0.10, 9999]]); // 0.10 < 0.39  → fail
    expect(hasSufficientDumpLiquidity(tinyButClose, 0.25)).toBe(true);
    expect(hasSufficientDumpLiquidity(hugeButFar,   0.25)).toBe(false);
  });

  it("with minRequiredSize: rejects when depth above floor is insufficient", () => {
    // Price check passes (0.50 >= 0.52*0.75=0.39), but only 200 tokens available;
    // need 1000 → size guard rejects.
    const shallowBook = bids([[0.52, 150], [0.50, 50]]);  // 150+50 = 200 total
    expect(hasSufficientDumpLiquidity(shallowBook, 0.25, 1000)).toBe(false);
  });

  it("with minRequiredSize: passes when depth above floor is sufficient", () => {
    // Price check passes (0.50 >= 0.39) and 1200 tokens available ≥ required 1000.
    const deepBook = bids([[0.52, 800], [0.50, 400]]);  // 800+400 = 1200 total
    expect(hasSufficientDumpLiquidity(deepBook, 0.25, 1000)).toBe(true);
  });

  it("with minRequiredSize: only counts bids at or above the floor, not stubs below", () => {
    // bestBid=0.52, minDumpPrice=0.39. Levels:
    //   0.52 → 800 tokens (counts)
    //   0.45 → 100 tokens (counts, 0.45 >= 0.39)
    //   0.10 → 9999 tokens (does NOT count, 0.10 < 0.39)
    // Total above floor: 900 < required 1000 → fail.
    const bookWithStub = bids([[0.52, 800], [0.45, 100], [0.10, 9999]]);
    expect(hasSufficientDumpLiquidity(bookWithStub, 0.25, 1000)).toBe(false);
  });

  it("tighter slippage (10%) rejects books that 25% would accept", () => {
    // Next level = 0.49. minDumpPrice at 25% = 0.39 → pass. At 10% = 0.468 → 0.49 >= 0.468 → pass.
    // Next level = 0.42. minDumpPrice at 25% = 0.39 → pass. At 10% = 0.468 → 0.42 < 0.468 → fail.
    const book = bids([[0.52, 200], [0.42, 100]]);
    expect(hasSufficientDumpLiquidity(book, 0.25)).toBe(true);  // 0.42 >= 0.39 ✓
    expect(hasSufficientDumpLiquidity(book, 0.10)).toBe(false); // 0.42 < 0.468 ✗
  });

  it("low fill price market (10¢) — checks second bid relative to its own bestBid", () => {
    // bestBid=0.10, minDumpPrice=0.10*0.75=0.075. Next level = 0.08 >= 0.075 → pass.
    const pass = bids([[0.10, 100], [0.08, 50]]);
    expect(hasSufficientDumpLiquidity(pass, 0.25)).toBe(true);

    // Next level = 0.07 < 0.075 → fail.
    const fail = bids([[0.10, 100], [0.07, 50]]);
    expect(hasSufficientDumpLiquidity(fail, 0.25)).toBe(false);
  });
});

// ─── Orderbook sort-direction contract ───────────────────────────────────────
// Verifies that our helper mirrors the getOrderbook() contract and that
// selectDumpPrice reads bids[0] as the best (highest) bid.

describe("orderbook sort direction (mirrors getOrderbook contract)", () => {
  it("bids[0] is the highest bid (best for a SELL dump)", () => {
    const book = bids([[0.49, 100], [0.52, 200], [0.10, 50]]);
    expect(book[0]!.price).toBe(0.52);
    expect(book[book.length - 1]!.price).toBe(0.10);
  });

  it("single-level book: best and worst are the same entry", () => {
    const book = bids([[0.10, 261]]);
    expect(book[0]!.price).toBe(0.10);
    expect(book[book.length - 1]!.price).toBe(0.10);
  });
});

// ─── selectDumpPrice (stop-loss semantics) ──────────────────────────────────
//
// Post-task-80 behavior: the function no longer refuses dumps based on
// slippage vs. fillPrice (that deadlocked the panic trigger with the refuse
// path). It ALWAYS proceeds if there is any bid. The `hardSafetyFloorPct`
// argument is a coarse fat-finger cap — suggested 0.5 (50% of entry).

describe("selectDumpPrice — stop-loss semantics", () => {

  // ── Empty book ─────────────────────────────────────────────────────────────

  it("aborts ONLY when the bid book is empty", () => {
    const result = selectDumpPrice([], 0.52, 0.5);
    expect(result.proceed).toBe(false);
    if (!result.proceed) {
      expect(result.reason).toBe("empty_book");
      expect(result.bestPrice).toBeUndefined();
    }
  });

  // ── Previously-refused cases now proceed ──────────────────────────────────

  it("proceeds with a lone 10¢ stub (Shymanovich): clamps to hard floor at 0.26", () => {
    // fillPrice=0.52, hardFloor=0.5 → floor price=0.26. worstBid=0.10 < 0.26 →
    // dumpPrice clamped to 0.26, hardFloorHit=true.
    const result = selectDumpPrice(bids([[0.10, 5673]]), 0.52, 0.5);
    expect(result.proceed).toBe(true);
    if (result.proceed) {
      expect(result.dumpPrice).toBeCloseTo(0.26, 10);
      expect(result.bestPrice).toBe(0.10);
      expect(result.hardFloorHit).toBe(true);
    }
  });

  it("proceeds with bestBid one tick below the old slippage boundary (no deadlock)", () => {
    // Old bug: 25% slippage = abort at bestBid=0.38. New: we proceed, dump at
    // worstBid=0.10 clamped by hard floor (0.26).
    const result = selectDumpPrice(bids([[0.38, 100], [0.10, 50]]), 0.52, 0.5);
    expect(result.proceed).toBe(true);
    if (result.proceed) {
      expect(result.bestPrice).toBe(0.38);
      expect(result.worstPrice).toBe(0.10);
      // worstBid=0.10 < hardFloor=0.26 → clamped
      expect(result.dumpPrice).toBeCloseTo(0.26, 10);
      expect(result.hardFloorHit).toBe(true);
    }
  });

  // ── Normal deep books: worstBid is the clearing price ─────────────────────

  it("uses worstBid when all levels are above the hard floor", () => {
    // Book: 0.49, 0.45, 0.42 — all above floor=0.26
    const result = selectDumpPrice(bids([[0.49, 200], [0.45, 150], [0.42, 100]]), 0.52, 0.5);
    expect(result.proceed).toBe(true);
    if (result.proceed) {
      expect(result.bestPrice).toBe(0.49);
      expect(result.worstPrice).toBe(0.42);
      expect(result.dumpPrice).toBe(0.42);
      expect(result.hardFloorHit).toBe(false);
    }
  });

  it("clamps to hard floor only when worstBid is catastrophically deep", () => {
    // Book: 0.49 (best), 0.10 (deep stub). hardFloor=0.26. worstBid=0.10 < 0.26
    // → dumpPrice clamped to 0.26 (stub NOT swept). This is the exact
    // protection the old `minAcceptable` slippage refusal provided, moved
    // from a deadlocking refusal to a clamp.
    const result = selectDumpPrice(bids([[0.49, 200], [0.10, 50]]), 0.52, 0.5);
    expect(result.proceed).toBe(true);
    if (result.proceed) {
      expect(result.bestPrice).toBe(0.49);
      expect(result.worstPrice).toBe(0.10);
      expect(result.dumpPrice).toBeCloseTo(0.26, 10);
      expect(result.hardFloorHit).toBe(true);
    }
  });

  it("single-level book: dumpPrice equals that price (no clamp needed)", () => {
    const result = selectDumpPrice(bids([[0.45, 500]]), 0.52, 0.5);
    expect(result.proceed).toBe(true);
    if (result.proceed) {
      expect(result.dumpPrice).toBe(0.45);
      expect(result.bestPrice).toBe(0.45);
      expect(result.worstPrice).toBe(0.45);
      expect(result.hardFloorHit).toBe(false);
    }
  });

  // ── hardFloorHit diagnostic flag ───────────────────────────────────────────

  it("hardFloorHit=false when worstBid equals hard floor exactly", () => {
    // fillPrice=1.00, hardFloor=0.5 → floor price=0.50. worstBid=0.50 → NOT below.
    const result = selectDumpPrice(bids([[0.50, 100]]), 1.0, 0.5);
    expect(result.proceed).toBe(true);
    if (result.proceed) expect(result.hardFloorHit).toBe(false);
  });

  it("hardFloorHit=true when worstBid is one tick below hard floor", () => {
    // fillPrice=1.00, hardFloor=0.5 → floor=0.50. worstBid=0.49 → below.
    const result = selectDumpPrice(bids([[0.49, 100]]), 1.0, 0.5);
    expect(result.proceed).toBe(true);
    if (result.proceed) {
      expect(result.hardFloorHit).toBe(true);
      expect(result.dumpPrice).toBeCloseTo(0.5, 10);
    }
  });

  // ── Sort direction correctness ─────────────────────────────────────────────

  it("correctly sorted bids[0]=highest: bestPrice reflects the actual best bid", () => {
    const correctSort = bids([[0.49, 200], [0.10, 50]]);
    expect(correctSort[0]!.price).toBe(0.49);
    const result = selectDumpPrice(correctSort, 0.52, 0.5);
    expect(result.proceed).toBe(true);
    if (result.proceed) {
      expect(result.bestPrice).toBe(0.49);
      expect(result.worstPrice).toBe(0.10);
    }
  });

  // ── Edge cases ─────────────────────────────────────────────────────────────

  it("hardSafetyFloorPct=0: refuses any loss — clamps to fillPrice exactly", () => {
    // With hardFloor=0 the floor equals fillPrice, so the clamp pins dumpPrice
    // at fillPrice. In practice this would make the FAK fail to match anything
    // below fillPrice — effectively disabling Phase 2. Use with caution.
    const result = selectDumpPrice(bids([[0.49, 200], [0.10, 50]]), 0.52, 0);
    expect(result.proceed).toBe(true);
    if (result.proceed) {
      expect(result.dumpPrice).toBe(0.52);
      expect(result.hardFloorHit).toBe(true);
    }
  });

  it("hardSafetyFloorPct=1: no floor at all — sweeps the full book", () => {
    // floor = fillPrice × (1 − 1) = 0. Any non-negative bid is above.
    const result = selectDumpPrice(bids([[0.49, 200], [0.01, 100]]), 0.52, 1);
    expect(result.proceed).toBe(true);
    if (result.proceed) {
      expect(result.dumpPrice).toBe(0.01);
      expect(result.hardFloorHit).toBe(false);
    }
  });

  it("low fill price market (10¢) — hard floor scales down", () => {
    // fillPrice=0.10, hardFloor=0.5 → floor=0.05.
    const result = selectDumpPrice(bids([[0.09, 100], [0.04, 50]]), 0.10, 0.5);
    expect(result.proceed).toBe(true);
    if (result.proceed) {
      // worstBid=0.04 < 0.05 → clamp to 0.05
      expect(result.dumpPrice).toBeCloseTo(0.05, 10);
      expect(result.hardFloorHit).toBe(true);
    }
  });
});

// ─── stripBotBuyOrder ─────────────────────────────────────────────────────────
//
// Before the scan-time hasSufficientDumpLiquidity check the scanner strips the
// bot's own resting BUY order from the book snapshot. The bot's order is consumed
// by the fill and must not be counted as available dump liquidity.
//
// The key scenario this prevents:
//   Book: [0.53(others,200), 0.52(bot,1000), 0.10(stub,50)]
//   Raw check: bestBid=0.53, nextLevel=0.52(bot) → passes (0.52>=0.39)
//   After strip: [0.53(others,200), 0.10(stub,50)]
//   Corrected check: bestBid=0.53, nextLevel=0.10 → 0.10<0.39 → FAILS ✓

describe("stripBotBuyOrder", () => {

  it("returns the book unchanged when the bot's price is not present", () => {
    const book = bids([[0.52, 500], [0.45, 300]]);
    const result = stripBotBuyOrder(book, 0.40, 200);
    expect(result).toEqual(book);
  });

  it("subtracts bot size from the matching level — level survives with remaining third-party size", () => {
    // Book: 0.52 total 1500 (500 others + 1000 bot). After strip: 0.52 size=500.
    const book = bids([[0.52, 1500], [0.45, 300]]);
    const result = stripBotBuyOrder(book, 0.52, 1000);
    expect(result).toHaveLength(2);
    expect(result[0]).toEqual({ price: 0.52, size: 500 }); // 1500 - 1000
    expect(result[1]).toEqual({ price: 0.45, size: 300 }); // unchanged
  });

  it("removes the level entirely when bot was the sole maker at that price", () => {
    // Book: 0.52 size=1000 (bot only). After strip: level gone.
    const book = bids([[0.52, 1000], [0.45, 300]]);
    const result = stripBotBuyOrder(book, 0.52, 1000);
    expect(result).toHaveLength(1);
    expect(result[0]!.price).toBe(0.45);
  });

  it("removes the level when bot size equals book size exactly (boundary)", () => {
    const book: OrderbookLevel[] = [{ price: 0.52, size: 500 }];
    const result = stripBotBuyOrder(book, 0.52, 500);
    expect(result).toHaveLength(0);
  });

  it("removes the level when bot's recorded size slightly exceeds book (partial fill race)", () => {
    // Bot order was 1000 but a partial fill reduced book level to 800 before snapshot.
    const book: OrderbookLevel[] = [{ price: 0.52, size: 800 }];
    const result = stripBotBuyOrder(book, 0.52, 1000); // 800 - 1000 = -200 → filtered
    expect(result).toHaveLength(0);
  });

  it("does not touch levels at other prices", () => {
    const book = bids([[0.55, 100], [0.52, 1000], [0.45, 300]]);
    const result = stripBotBuyOrder(book, 0.52, 1000);
    expect(result).toHaveLength(2);
    expect(result[0]!.price).toBe(0.55); // untouched
    expect(result[1]!.price).toBe(0.45); // untouched
  });

  it("handles an empty book gracefully", () => {
    expect(stripBotBuyOrder([], 0.52, 1000)).toEqual([]);
  });

  // ── Integration: stripBotBuyOrder → hasSufficientDumpLiquidity ────────────
  //
  // These tests verify the exact scenario described above: the bot's order
  // appears as "nextLevel" in the raw book, making the check pass falsely.
  // After stripping, the check correctly fails.

  it("overbid scenario: bot at 0.52 appears as nextLevel in raw book → false positive without strip", () => {
    // Raw book: [0.53(others,200), 0.52(bot,1000), 0.10(stub,50)]
    // Without strip: bestBid=0.53, nextLevel=0.52(bot) → 0.52>=0.39 → passes (WRONG)
    const rawBook = bids([[0.53, 200], [0.52, 1000], [0.10, 50]]);
    expect(hasSufficientDumpLiquidity(rawBook, 0.25)).toBe(true); // false positive

    // After stripping bot's 0.52 order: [0.53(others,200), 0.10(stub,50)]
    // nextLevel=0.10 → 0.10 < 0.53*0.75=0.3975 → correctly fails
    const correctedBook = stripBotBuyOrder(rawBook, 0.52, 1000);
    expect(hasSufficientDumpLiquidity(correctedBook, 0.25)).toBe(false); // correct ✓
  });

  it("bot at bestBid (normal case): stripping correctly exposes next level", () => {
    // Normal LP case: bot IS at the best bid. Strip removes it, exposing what the
    // dump would actually see after the fill.
    // Book: [0.52(bot,1000), 0.48(others,500)]
    // After strip: [0.48(others,500)] — check whether 0.48 is the only level
    const rawBook = bids([[0.52, 1000], [0.48, 500]]);
    const correctedBook = stripBotBuyOrder(rawBook, 0.52, 1000);

    // correctedBook = [{price:0.48, size:500}] — single level → hasSufficient = false
    // (no nextLevel below 0.48 after strip)
    expect(hasSufficientDumpLiquidity(correctedBook, 0.25)).toBe(false);
  });

  it("bot at bestBid with deep book: strip + check passes when next two levels are fine", () => {
    // Book: [0.52(bot,1000), 0.50(others,300), 0.47(others,200)]
    // After strip: [0.50, 0.47] — bestBid=0.50, nextLevel=0.47 >= 0.50*0.75=0.375 → passes
    const rawBook = bids([[0.52, 1000], [0.50, 300], [0.47, 200]]);
    const correctedBook = stripBotBuyOrder(rawBook, 0.52, 1000);
    expect(hasSufficientDumpLiquidity(correctedBook, 0.25)).toBe(true);
  });

  it("third-party orders remain at bot's price level after strip — level survives and dump is fine", () => {
    // Book: [0.52(total:1500, 500 others + 1000 bot), 0.10(stub,50)]
    // After strip: [0.52(others:500), 0.10(stub,50)]
    // bestBid=0.52, nextLevel=0.10 → 0.10 < 0.39 → fails (correctly: stub is still a problem)
    const rawBook = bids([[0.52, 1500], [0.10, 50]]);
    const correctedBook = stripBotBuyOrder(rawBook, 0.52, 1000);
    expect(correctedBook[0]).toEqual({ price: 0.52, size: 500 }); // others remain
    expect(hasSufficientDumpLiquidity(correctedBook, 0.25)).toBe(false); // stub still kills it
  });
});

// ─── Regression: Alycia Parks — size guard false-positive ────────────────────
//
// Date   : 2026-04-13
// Market : Porsche Tennis Grand Prix: Alycia Parks vs Noma Noha Akugue
//
// Observed orderbook (after stripping bot's 3,300-token order at 0.61):
//   0.61¢ → 2,100 tokens (other makers)
//   0.60¢ →   100 tokens
//   ...stub bids below...
//
// Old behaviour (the bug):
//   hasSufficientDumpLiquidity checked only PRICE: next level (0.60) ≥ minDumpPrice
//   (0.61 × 0.975 = 0.59475) → returned true → bot entered the market.
//   On fill of 3,300 tokens, FAK could absorb only 2,200 (2,100 + 100) → 1,100 stranded.
//
// Fix:
//   Size guard sums bids at price ≥ minDumpPrice after stripping the bot's order.
//   2,200 < 3,300 → correctly returns false → market skipped.

describe("regression: Alycia Parks — size guard false-positive", () => {
  // Simplified representation of the book after stripping the bot's 3,300-token order.
  const stripedBook = bids([
    [0.61, 2100], // other makers at the bot's price level
    [0.60,  100], // thin next level
    [0.10,  500], // deep stub — below floor, must not count
  ]);

  const MAX_SLIPPAGE = 0.025;
  const BOT_ORDER_SIZE = 3300;

  it("price guard alone passes (old false-positive)", () => {
    // 0.60 ≥ 0.61 × 0.975 = 0.59475 → price check passes → old code returned true.
    expect(hasSufficientDumpLiquidity(stripedBook, MAX_SLIPPAGE)).toBe(true);
  });

  it("size guard correctly rejects: 2,200 available < 3,300 required", () => {
    // With minRequiredSize provided, total depth at ≥ 0.59475 = 2,100 + 100 = 2,200.
    // 2,200 < 3,300 → false.
    expect(hasSufficientDumpLiquidity(stripedBook, MAX_SLIPPAGE, BOT_ORDER_SIZE)).toBe(false);
  });

  it("passes when depth is exactly sufficient", () => {
    const exactBook = bids([[0.61, 2100], [0.60, 1200]]); // 2,100+1,200=3,300 = required
    expect(hasSufficientDumpLiquidity(exactBook, MAX_SLIPPAGE, BOT_ORDER_SIZE)).toBe(true);
  });

  it("passes when depth exceeds required size", () => {
    const deepBook = bids([[0.61, 2100], [0.60, 1500]]); // 3,600 > 3,300
    expect(hasSufficientDumpLiquidity(deepBook, MAX_SLIPPAGE, BOT_ORDER_SIZE)).toBe(true);
  });

  it("stub bids below the floor do not count toward available size", () => {
    // Even 10k tokens at 0.10¢ cannot rescue a book with only 200 above the floor.
    const stubHeavy = bids([[0.61, 100], [0.60, 100], [0.10, 10_000]]);
    expect(hasSufficientDumpLiquidity(stubHeavy, MAX_SLIPPAGE, BOT_ORDER_SIZE)).toBe(false);
  });
});

// ─── Regression: Jarry/Moeller dump rejected — taker_amount precision ────────
//
// Date   : 2026-04-13 14:43:40 UTC
// Market : Oeiras 3: Elmer Moeller vs Nicolas Jarry
// Fill   : BUY 7.68 YES @ 0.41 USDC
//
// Old behaviour (the bug):
//   minAcceptable = 0.41 × (1 − 0.025) = 0.39975
//   Floating-point: 0.39975 → 0.39974999... → raw dumpPrice = ~0.3997
//   FAK signed with price=0.3997, size=7.68
//   taker_amount = 7.68 × 0.3997 = 3.069696 → 6 decimal places
//   Exchange rejected: "taker amount max accuracy 4 decimals"
//
// New behaviour (the fix):
//   ceilToCent(0.3997) = 0.40
//   taker_amount = 7.68 × 0.40 = 3.072 → 3 decimal places → accepted ✓

describe("regression: Jarry/Moeller dump rejected — taker_amount precision", () => {
  const FILL_PRICE = 0.41;
  const MAX_SLIPPAGE = 0.025;
  const FILL_SIZE = 7.68;

  it("floating-point minAcceptable is a sub-cent price (root cause)", () => {
    const rawMin = FILL_PRICE * (1 - MAX_SLIPPAGE); // 0.39975 in exact arithmetic
    // Due to IEEE 754, this is slightly less than 0.39975
    expect(rawMin).toBeLessThan(0.39975 + 1e-10);
    // .toFixed(4) rounds it down to "0.3997" — the problematic sub-cent price
    expect(rawMin.toFixed(4)).toBe("0.3997");
  });

  it("ceilToCent rounds 0.3997 up to 0.40", () => {
    const rawDumpPrice = FILL_PRICE * (1 - MAX_SLIPPAGE); // ~0.3997...
    const safe = ceilToCent(rawDumpPrice);
    expect(safe).toBe(0.40);
  });

  it("taker_amount after ceilToCent has ≤ 4 decimal places", () => {
    const safeDumpPrice = ceilToCent(FILL_PRICE * (1 - MAX_SLIPPAGE));
    const takerAmount = FILL_SIZE * safeDumpPrice; // 7.68 × 0.40 = 3.072
    // Round-trip through string to count actual decimal places
    const decimalPlaces = (takerAmount.toString().split(".")[1] ?? "").replace(/0+$/, "").length;
    expect(decimalPlaces).toBeLessThanOrEqual(4);
    expect(takerAmount).toBeCloseTo(3.072, 10);
  });

  it("ceilToCent is a no-op for prices already at a whole cent", () => {
    expect(ceilToCent(0.40)).toBe(0.40);
    expect(ceilToCent(0.39)).toBe(0.39);
    expect(ceilToCent(0.41)).toBe(0.41);
  });

  it("ceilToTick respects per-market tickSize (0.01)", () => {
    expect(ceilToTick(0.3997, 0.01)).toBe(0.40);
    expect(ceilToTick(0.40, 0.01)).toBe(0.40);
  });

  it("ceilToTick respects per-market tickSize (0.001) — previously rejected by exchange", () => {
    // Market with 0.001 tickSize: 0.3997 must stay at 0.400 (not 0.40); 0.4001 snaps to 0.401.
    expect(ceilToTick(0.3997, 0.001)).toBeCloseTo(0.400, 10);
    expect(ceilToTick(0.4001, 0.001)).toBeCloseTo(0.401, 10);
    expect(ceilToTick(0.4000001, 0.001)).toBeCloseTo(0.401, 10);
  });

  it("ceilToTick throws on non-positive tickSize", () => {
    expect(() => ceilToTick(0.5, 0)).toThrow();
    expect(() => ceilToTick(0.5, -0.01)).toThrow();
  });

  it("selectDumpPrice proceeds — bestBid(0.41) > minAcceptable(~0.3997)", () => {
    const book = bids([[0.41, 4.32], [0.40, 2131.09], [0.39, 3891.06]]);
    const result = selectDumpPrice(book, FILL_PRICE, MAX_SLIPPAGE);
    expect(result.proceed).toBe(true);
    if (result.proceed) {
      // Raw dumpPrice is a sub-cent float; after ceilToCent it becomes 0.40
      expect(ceilToCent(result.dumpPrice)).toBe(0.40);
      // taker_amount is now valid
      const takerAmount = FILL_SIZE * ceilToCent(result.dumpPrice);
      expect(Number(takerAmount.toFixed(4))).toBe(takerAmount); // max 4dp
    }
  });
});

// ─── Regression: Houkes/Kolar — shield bypass via bot's own order ─────────────
//
// Date    : April 2026
// Market  : Oeiras 3: Max Houkes vs Zdenek Kolar (YES token)
// Incident:
//   At 01:35:44 the scanner snapshot showed:
//     bids: [49¢×505.09, 48¢×7401.00, ...]
//   The bot placed an order of 7,638 tokens at 48¢.
//   The shield depth check measured 7,401 tokens × $0.48 = ~$3,552
//   which passed the $3,000 minimum — but this was nearly all the
//   bot's OWN resting order counting itself as depth.
//   Actual external depth after stripping: 49¢×505.09 = ~$247, which
//   would have failed the shield and prevented market entry.
//
// Bug  : canSatisfyBidShield did not strip the bot's resting order.
// Fix  : Strip botOrder before the depth walk (same as the dump check).
//
// These tests validate that stripBotBuyOrder correctly exposes the true
// external depth — they serve as the regression guard for the fix applied
// in http-rewards.ts::canSatisfyBidShield.

describe("regression: Houkes/Kolar — stripBotBuyOrder exposes true external shield depth", () => {
  // Exact book snapshot captured just before the bot's order was placed.
  // Bot subsequently placed 7638 tokens at 48¢ (fills the 48¢ level minus existing).
  const incidentBookRaw = bids([
    [0.49, 505.09],
    [0.48, 7401.00],
    [0.47, 1200.00],  // illustrative lower levels
  ]);
  const BOT_ORDER_PRICE = 0.48;
  const BOT_ORDER_SIZE  = 7638;

  it("raw book without strip shows inflated 48¢ depth", () => {
    const level48 = incidentBookRaw.find((b) => b.price === 0.48);
    expect(level48?.size).toBe(7401);
    // USDC value at 48¢: 7401 × 0.48 = $3,552.48 — appears to satisfy $3k shield
    expect((level48!.size * 0.48)).toBeGreaterThan(3000);
  });

  it("after stripping bot order the 48¢ level disappears (external depth = 0)", () => {
    const stripped = stripBotBuyOrder(incidentBookRaw, BOT_ORDER_PRICE, BOT_ORDER_SIZE);
    const level48 = stripped.find((b) => b.price === 0.48);
    // The bot's order (7638) > existing external (7401) → level collapses to 0
    expect(level48).toBeUndefined();
  });

  it("stripped book best bid is 49¢ with only ~$247 USDC — fails a $3k shield", () => {
    const stripped = stripBotBuyOrder(incidentBookRaw, BOT_ORDER_PRICE, BOT_ORDER_SIZE);
    expect(stripped[0]?.price).toBe(0.49);
    const topLevelUsdc = stripped[0]!.size * stripped[0]!.price;
    // 505.09 × 0.49 = ~$247.49 — well below $3k
    expect(topLevelUsdc).toBeLessThan(300);
  });

  it("hasSufficientDumpLiquidity also catches this: stripped book still passes (47¢ level present)", () => {
    // The dump check cares about price continuity within slippage tolerance,
    // not the dollar shield threshold. With levels at 49¢, 47¢ and maxSlippage=0.25,
    // fill at 48¢ → minDumpPrice = 48 × 0.75 = 36¢, so 47¢ passes slippage.
    const stripped = stripBotBuyOrder(incidentBookRaw, BOT_ORDER_PRICE, BOT_ORDER_SIZE);
    // After strip: [49¢×505.09, 47¢×1200] — two distinct levels, slippage is fine
    expect(hasSufficientDumpLiquidity(stripped, 0.25)).toBe(true);
  });

  it("without strip, raw bot-inflated book passes hasSufficientDumpLiquidity too — strip is critical only for the SHIELD check", () => {
    // Both raw and stripped pass dump check because slippage is fine either way.
    // This confirms the shield check is the ONLY place where stripping makes
    // a difference for market admission — the dump guard is robust regardless.
    expect(hasSufficientDumpLiquidity(incidentBookRaw, 0.25)).toBe(true);
    const stripped = stripBotBuyOrder(incidentBookRaw, BOT_ORDER_PRICE, BOT_ORDER_SIZE);
    expect(hasSufficientDumpLiquidity(stripped, 0.25)).toBe(true);
  });
});

// ─── floorDumpSize / maxSellSizeDecimals ──────────────────────────────
//
// Regression for the HTTP 400 seen live on market 0x33dc4acd... (April 2026):
//   "invalid amounts, the sell orders maker amount supports a max accuracy of
//    2 decimals, taker amount a max of 4 decimals"
//
// `position.size` accumulates sub-cent FP noise across partial fills and
// weighted-average updates. Signing that raw value yields a SELL order whose
// maker (= size) has > 2 decimals and/or taker (= price × size) has > 4
// decimals, which the CLOB rejects outright. `floorDumpSize` snaps the value
// DOWN to a grid consistent with both constraints given the market's tick.

describe("maxSellSizeDecimals", () => {
  it("tickSize 0.01 → 2 decimals (maker constraint is binding)", () => {
    expect(maxSellSizeDecimals(0.01)).toBe(2);
  });

  it("tickSize 0.001 → 1 decimal (taker constraint is binding)", () => {
    expect(maxSellSizeDecimals(0.001)).toBe(1);
  });

  it("tickSize 0.0001 → 0 decimals (whole tokens only)", () => {
    expect(maxSellSizeDecimals(0.0001)).toBe(0);
  });

  it("rejects invalid tickSize", () => {
    expect(() => maxSellSizeDecimals(0)).toThrow();
    expect(() => maxSellSizeDecimals(-0.01)).toThrow();
  });
});

describe("floorDumpSize", () => {
  it("regression: 1338.6437 tokens on a 0.01 tick rounds to 1338.64", () => {
    // Exact live-incident value: position.size accumulated to 1338.6437…
    // while tickSize was 0.01. Direct submission → HTTP 400. After flooring
    // size has exactly 2 decimals and price × size (2dp × 2dp = 4dp) is
    // valid regardless of tick.
    expect(floorDumpSize(1338.6437, 0.01)).toBeCloseTo(1338.64, 10);
    expect(floorDumpSize(1338.649999, 0.01)).toBeCloseTo(1338.64, 10); // floor, not round
    expect(floorDumpSize(1338.64, 0.01)).toBeCloseTo(1338.64, 10);
  });

  it("regression: price × size stays at ≤ 4 decimals after flooring", () => {
    // The taker-amount constraint is the one the exchange ultimately checks.
    // Walk a range of raw sizes / tick combinations and verify the floored
    // size satisfies BOTH maker (≤ 2 dp) and taker (price × size ≤ 4 dp).
    const cases = [
      { price: 0.77,  rawSize: 1338.6437,  tick: 0.01 },
      { price: 0.43,  rawSize: 812.8712,   tick: 0.01 },
      { price: 0.123, rawSize: 500.456,    tick: 0.001 },
      { price: 0.1234,rawSize: 17.89,      tick: 0.0001 },
    ];
    for (const { price, rawSize, tick } of cases) {
      const s = floorDumpSize(rawSize, tick);
      // Scale size by 10^2 → must be integer (max 2 decimals).
      expect(Math.abs(Math.round(s * 100) - s * 100)).toBeLessThan(1e-6);
      // Scale (price × s) by 10^4 → must be integer (max 4 decimals).
      const taker = price * s * 10_000;
      expect(Math.abs(Math.round(taker) - taker)).toBeLessThan(1e-4);
      // Floor, never ceiling — must not exceed raw holdings.
      expect(s).toBeLessThanOrEqual(rawSize);
    }
  });

  it("floors to 1 decimal on 0.001-tick markets (taker constraint binds)", () => {
    // size 17.87 on a 0.001-tick market: 0.123 × 17.87 = 2.19801 (5 dp) —
    // still over the taker limit. Flooring to 17.8 gives 0.123 × 17.8 =
    // 2.1894 (4 dp), exactly on the boundary.
    expect(floorDumpSize(17.87, 0.001)).toBeCloseTo(17.8, 10);
    expect(floorDumpSize(17.8999, 0.001)).toBeCloseTo(17.8, 10);
  });

  it("floors to whole tokens on 0.0001-tick markets", () => {
    // 0.1234 × 17.5 = 2.1595 (4dp) is OK, but 0.1234 × 17.567 = 2.168… (6dp)
    // fails. Only integer sizes cleanly multiply with 4-dp prices.
    expect(floorDumpSize(17.567, 0.0001)).toBe(17);
    expect(floorDumpSize(17.0,   0.0001)).toBe(17);
  });

  it("returns 0 for non-positive or non-finite inputs", () => {
    expect(floorDumpSize(0, 0.01)).toBe(0);
    expect(floorDumpSize(-5, 0.01)).toBe(0);
    expect(floorDumpSize(NaN, 0.01)).toBe(0);
    expect(floorDumpSize(Infinity, 0.01)).toBe(0);
  });

  it("is numerically stable around FP landmines like 1338.64 * 100", () => {
    // In Node: 1338.64 * 100 === 133863.99999999997
    // A naive `Math.floor(size * 100) / 100` would therefore return 1338.63
    // for an input already aligned at 1338.64, silently shaving a cent off
    // every dump. `floorDumpSize` must preserve aligned values exactly.
    const aligned = [0.01, 0.1, 1.23, 99.99, 1338.64, 12345.67];
    for (const v of aligned) {
      expect(floorDumpSize(v, 0.01)).toBeCloseTo(v, 10);
    }
  });
});
