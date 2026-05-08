/**
 * Tests for the shared Telegram formatting helpers.
 *
 * The helpers are pure string-builders with no I/O — these tests just lock
 * in the contract that callers (event-notifier, unwind-engine,
 * fill-handler-engine) rely on so a refactor doesn't accidentally drop the
 * Polymarket link or stop escaping HTML.
 */

import { describe, it, expect } from "vitest";
import {
  escapeHtml,
  formatPriceForTick,
  marketLink,
  priceDecimalsForTick,
  shortMarketId,
} from "../../src/pure/telegram-format";

describe("escapeHtml", () => {
  it("escapes the three Telegram-meaningful characters", () => {
    expect(escapeHtml("A & B")).toBe("A &amp; B");
    expect(escapeHtml("A < B")).toBe("A &lt; B");
    expect(escapeHtml("A > B")).toBe("A &gt; B");
  });

  it("escapes ampersand first so existing entities don't get double-encoded", () => {
    // If we replaced `<` before `&`, the `&lt;` from step one would get
    // re-escaped to `&amp;lt;` in step two. Order matters.
    expect(escapeHtml("<&>")).toBe("&lt;&amp;&gt;");
  });

  it("leaves plain text alone", () => {
    expect(escapeHtml("Will Galatasaray win?")).toBe("Will Galatasaray win?");
  });
});

describe("marketLink", () => {
  it("wraps the title in an <a href> when an event slug is present", () => {
    expect(marketLink("Will A win?", "a-vs-b-2026")).toBe(
      `<a href="https://polymarket.com/event/a-vs-b-2026">Will A win?</a>`,
    );
  });

  it("returns plain escaped title when slug is null", () => {
    expect(marketLink("A < B?", null)).toBe("A &lt; B?");
  });

  it("returns plain escaped title when slug is undefined", () => {
    expect(marketLink("Title", undefined)).toBe("Title");
  });

  it("returns plain escaped title when slug is the empty string", () => {
    // Treat "" as missing slug — the persisted DB column can be empty for
    // markets created before eventSlug was tracked.
    expect(marketLink("Title", "")).toBe("Title");
  });

  it("URL-encodes the slug to neutralize unexpected characters", () => {
    expect(marketLink("Title", "path?with&query")).toBe(
      `<a href="https://polymarket.com/event/path%3Fwith%26query">Title</a>`,
    );
  });

  it("escapes HTML in the title even when wrapping in an anchor", () => {
    expect(marketLink("A & B < C", "slug")).toBe(
      `<a href="https://polymarket.com/event/slug">A &amp; B &lt; C</a>`,
    );
  });
});

describe("shortMarketId", () => {
  it("truncates a 0x-prefixed marketId to first 10 + ellipsis + last 4", () => {
    // 64-char condition id — head 0x + 8 hex, tail 4 hex
    expect(
      shortMarketId(
        "0x51afad36dadfed34d573d1cd05496efb0d6f75bfd49690957bd6d0789f1d57dc",
      ),
    ).toBe("0x51afad36…57dc");
  });

  it("returns the input unchanged for non-0x strings (defensive)", () => {
    expect(shortMarketId("plain-title")).toBe("plain-title");
  });

  it("returns the input unchanged for short 0x strings (no information loss)", () => {
    // length < 14 — truncating would actually be lossier than the full string.
    expect(shortMarketId("0xabc")).toBe("0xabc");
  });

  it("returns input unchanged at the boundary (length 13)", () => {
    expect(shortMarketId("0x1234567890a")).toBe("0x1234567890a");
  });

  it("truncates at the smallest length where truncation strictly shortens", () => {
    // 14 chars: '0x' + 12 hex. Truncates to '0x' + 8 + '…' + 4 = 15 chars.
    // (At length 14 truncation may produce a string the same length;
    // the helper still applies because the goal is consistent shape.)
    expect(shortMarketId("0x123456789abcde")).toBe("0x12345678…bcde");
  });
});

// ─── priceDecimalsForTick / formatPriceForTick ────────────────────────
//
// Telegram messages on the unwind path used to render every price as
// `.toFixed(2)`, which silently truncated the third decimal on tickSize
// 0.001 markets (e.g. Khamenei 2026 Iran: actual SELL price 0.651, the
// telegram showed "$0.65" and the operator couldn't tell whether the
// bot honoured a sub-cent safety floor). These tests lock in the
// tickSize → decimals contract so a future rounding refactor can't
// silently re-introduce that class of bug.

describe("priceDecimalsForTick", () => {
  it("returns the canonical decimals for each Polymarket grid", () => {
    expect(priceDecimalsForTick(0.01)).toBe(2);
    expect(priceDecimalsForTick(0.001)).toBe(3);
    expect(priceDecimalsForTick(0.0001)).toBe(4);
  });

  it("clamps to [2, 4] so an exotic tick never yields fewer-than-2 or more-than-4 decimals", () => {
    // 0.1 (single-digit price grid) — would compute 1 decimal pre-clamp.
    expect(priceDecimalsForTick(0.1)).toBe(2);
    // 0.00001 — would compute 5 decimals pre-clamp.
    expect(priceDecimalsForTick(0.00001)).toBe(4);
  });

  it("falls back to 2 (the most common grid) on non-finite or non-positive ticks", () => {
    // Defensive: marketConfig may be unloaded at boot or the field
    // may be missing on legacy rows. Falling back to the dominant grid
    // keeps the message readable in both cases.
    expect(priceDecimalsForTick(0)).toBe(2);
    expect(priceDecimalsForTick(-1)).toBe(2);
    expect(priceDecimalsForTick(NaN)).toBe(2);
    expect(priceDecimalsForTick(Infinity)).toBe(2);
  });
});

describe("formatPriceForTick", () => {
  // ── The Khamenei prod fixture — drives the whole feature. ────────
  it("Khamenei: 0.651 on tickSize 0.001 renders 0.651 (not 0.65)", () => {
    expect(formatPriceForTick(0.651, 0.001)).toBe("0.651");
  });

  it("standard 2-decimal market: 0.65 on tickSize 0.01 renders 0.65", () => {
    expect(formatPriceForTick(0.65, 0.01)).toBe("0.65");
  });

  it("4-decimal market: 0.6510 on tickSize 0.0001 renders 0.6510", () => {
    expect(formatPriceForTick(0.651, 0.0001)).toBe("0.6510");
  });

  it("pads short values up to the grid (0.6 on 0.001 grid → 0.600)", () => {
    // Consistency win: the operator scanning a Khamenei-style market
    // sees every price at 3dp, no mental gymnastics about whether
    // a "$0.6" was rounded or genuinely sub-tick.
    expect(formatPriceForTick(0.6, 0.001)).toBe("0.600");
  });

  it("rounds to the requested decimals when the input has more", () => {
    // The contract is just "show the right number of decimals" — exact
    // rounding direction is whatever .toFixed does (IEEE-754 + ECMA-262
    // half-to-even-ish). 0.6517 is unambiguously above 0.652 so it
    // doesn't sit on the half-tick boundary where representation noise
    // (e.g. literal 0.6515 actually stored as 0.65149…) would flip
    // the result and make the test flaky.
    expect(formatPriceForTick(0.6517, 0.001)).toBe("0.652");
    expect(formatPriceForTick(0.6512, 0.001)).toBe("0.651");
  });

  it("non-finite tickSize falls back to 2dp so a misconfigured market doesn't crash the notifier", () => {
    expect(formatPriceForTick(0.651, 0)).toBe("0.65");
    expect(formatPriceForTick(0.651, NaN)).toBe("0.65");
  });
});
