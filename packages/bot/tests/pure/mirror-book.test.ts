/**
 * Tests for `mirrorBook` / `mirrorBookMap` — the pure utility that converts
 * a merged YES-view order book into its NO-view mirror.
 *
 * Polymarket's matching engine exposes a single merged book; the YES and NO
 * "sides" are two labels for the same liquidity. A bid at YES 0.48 IS the
 * same order as an ask at NO 0.52. The bot fetches the YES view and derives
 * the NO view via this helper so we can run the same bid-side pure
 * functions on the NO side (for two-sided quoting).
 *
 * Invariants tested:
 *   • bids ↔ asks swap exactly.
 *   • Each price p maps to snap(1 − p) at the given tickSize.
 *   • Sizes are preserved per level.
 *   • Output is sorted: bids descending, asks ascending.
 *   • Mirroring twice returns the original book (idempotence on round-trip).
 *   • Empty book → empty book.
 *   • Snap handles tickSize < 1 cleanly (0.001, 0.01).
 */

import { describe, it, expect } from "vitest";
import { mirrorBook, mirrorBookMap, type Book, type BookMap } from "../../src/pure/depth-shield";

describe("mirrorBook (array form)", () => {
  it("swaps bids and asks and inverts prices (1 - p)", () => {
    const yes: Book = {
      bids: [
        { price: 0.48, size: 100 },
        { price: 0.47, size: 200 },
      ],
      asks: [
        { price: 0.50, size: 150 },
        { price: 0.51, size: 250 },
      ],
    };
    const no = mirrorBook(yes, 0.01);
    expect(no.bids).toEqual([
      { price: 0.50, size: 150 }, // was YES ask 0.50 → NO bid 1 - 0.50 = 0.50
      { price: 0.49, size: 250 }, // was YES ask 0.51 → NO bid 1 - 0.51 = 0.49
    ]);
    expect(no.asks).toEqual([
      { price: 0.52, size: 100 }, // was YES bid 0.48 → NO ask 1 - 0.48 = 0.52
      { price: 0.53, size: 200 }, // was YES bid 0.47 → NO ask 1 - 0.47 = 0.53
    ]);
  });

  it("sorts output bids descending and asks ascending even when input is unsorted", () => {
    const yes: Book = {
      bids: [
        { price: 0.42, size: 10 },
        { price: 0.48, size: 20 }, // out of order in YES bids
      ],
      asks: [
        { price: 0.55, size: 30 },
        { price: 0.50, size: 40 }, // out of order in YES asks
      ],
    };
    const no = mirrorBook(yes, 0.01);
    // NO bids come from YES asks — sorted desc
    expect(no.bids.map((l) => l.price)).toEqual([0.50, 0.45]);
    // NO asks come from YES bids — sorted asc
    expect(no.asks.map((l) => l.price)).toEqual([0.52, 0.58]);
  });

  it("preserves sizes per level", () => {
    const yes: Book = {
      bids: [{ price: 0.40, size: 999 }],
      asks: [{ price: 0.60, size: 123.45 }],
    };
    const no = mirrorBook(yes, 0.01);
    expect(no.bids[0]!.size).toBe(123.45);
    expect(no.asks[0]!.size).toBe(999);
  });

  it("is its own inverse (round-trip returns original)", () => {
    const yes: Book = {
      bids: [
        { price: 0.48, size: 100 },
        { price: 0.47, size: 200 },
        { price: 0.46, size: 300 },
      ],
      asks: [
        { price: 0.50, size: 150 },
        { price: 0.51, size: 250 },
      ],
    };
    const roundTrip = mirrorBook(mirrorBook(yes, 0.01), 0.01);
    expect(roundTrip).toEqual(yes);
  });

  it("handles empty book", () => {
    const empty: Book = { bids: [], asks: [] };
    expect(mirrorBook(empty, 0.01)).toEqual({ bids: [], asks: [] });
  });

  it("handles one-sided book (bids only)", () => {
    const yes: Book = {
      bids: [{ price: 0.30, size: 50 }],
      asks: [],
    };
    const no = mirrorBook(yes, 0.01);
    expect(no.bids).toEqual([]);
    expect(no.asks).toEqual([{ price: 0.70, size: 50 }]);
  });

  it("handles one-sided book (asks only)", () => {
    const yes: Book = {
      bids: [],
      asks: [{ price: 0.70, size: 50 }],
    };
    const no = mirrorBook(yes, 0.01);
    expect(no.bids).toEqual([{ price: 0.30, size: 50 }]);
    expect(no.asks).toEqual([]);
  });

  it("snaps prices at tickSize=0.001 without float drift", () => {
    // 1 - 0.483 in float is not exactly 0.517 — make sure snap cleans it up.
    const yes: Book = {
      bids: [{ price: 0.483, size: 10 }],
      asks: [{ price: 0.492, size: 20 }],
    };
    const no = mirrorBook(yes, 0.001);
    expect(no.bids[0]!.price).toBe(0.508); // 1 - 0.492
    expect(no.asks[0]!.price).toBe(0.517); // 1 - 0.483
  });

  it("preserves reward-score symmetry: mirrored price distance from new midpoint equals original", () => {
    // A level at YES 0.48 sits at distance 0.02 below the midpoint 0.50. Its
    // mirror NO level at 0.52 sits at distance 0.02 ABOVE the new midpoint 0.50.
    // The reward weight S(v, s) is symmetric in s, so mirror preserves score.
    const yes: Book = {
      bids: [{ price: 0.48, size: 100 }],
      asks: [{ price: 0.52, size: 100 }],
    };
    const no = mirrorBook(yes, 0.01);
    // YES bid at 0.48 ↔ NO ask at 0.52; YES ask at 0.52 ↔ NO bid at 0.48.
    expect(no.bids[0]!.price).toBe(0.48);
    expect(no.asks[0]!.price).toBe(0.52);
  });
});

describe("mirrorBookMap (WS Map form)", () => {
  it("swaps bids and asks, inverts prices, preserves sizes", () => {
    const yes: BookMap = {
      bids: new Map([[0.48, 100], [0.47, 200]]),
      asks: new Map([[0.50, 150], [0.51, 250]]),
    };
    const no = mirrorBookMap(yes, 0.01);
    expect([...no.bids.entries()].sort()).toEqual([
      [0.49, 250], // was YES ask 0.51
      [0.50, 150], // was YES ask 0.50
    ]);
    expect([...no.asks.entries()].sort()).toEqual([
      [0.52, 100], // was YES bid 0.48
      [0.53, 200], // was YES bid 0.47
    ]);
  });

  it("round-trips back to original", () => {
    const yes: BookMap = {
      bids: new Map([[0.40, 10], [0.39, 20]]),
      asks: new Map([[0.60, 30], [0.61, 40]]),
    };
    const roundTrip = mirrorBookMap(mirrorBookMap(yes, 0.01), 0.01);
    expect([...roundTrip.bids.entries()].sort()).toEqual([...yes.bids.entries()].sort());
    expect([...roundTrip.asks.entries()].sort()).toEqual([...yes.asks.entries()].sort());
  });

  it("handles empty maps", () => {
    const empty: BookMap = { bids: new Map(), asks: new Map() };
    const out = mirrorBookMap(empty, 0.01);
    expect(out.bids.size).toBe(0);
    expect(out.asks.size).toBe(0);
  });
});
