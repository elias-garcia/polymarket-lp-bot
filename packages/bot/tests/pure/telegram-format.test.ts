/**
 * Tests for the shared Telegram formatting helpers.
 *
 * The helpers are pure string-builders with no I/O — these tests just lock
 * in the contract that callers (event-notifier, unwind-engine,
 * fill-handler-engine) rely on so a refactor doesn't accidentally drop the
 * Polymarket link or stop escaping HTML.
 */

import { describe, it, expect } from "vitest";
import { escapeHtml, marketLink, shortMarketId } from "../../src/pure/telegram-format";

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
