/**
 * Tests for the shared Telegram formatting helpers.
 *
 * The helpers are pure string-builders with no I/O — these tests just lock
 * in the contract that callers (event-notifier, unwind-engine,
 * fill-handler-engine) rely on so a refactor doesn't accidentally drop the
 * Polymarket link or stop escaping HTML.
 */

import { describe, it, expect } from "vitest";
import { escapeHtml, marketLink } from "../../src/pure/telegram-format";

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
