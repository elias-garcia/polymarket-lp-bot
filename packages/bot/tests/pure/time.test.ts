import { describe, it, expect, vi } from "vitest";
import { parseWsTimestamp } from "../../src/pure/time";

// These tests encode the root-cause fix for the runtime error:
//
//   event-logger scope=event-logger  event=order:filled  error="Invalid time value"
//
// which stopped `fill_events` rows from ever being inserted in the DB. The
// cause: Polymarket's user-channel WS sends `timestamp` as a decimal-encoded
// unix-millis STRING (`"1713679622676"`). V8's `new Date("1713679622676")`
// returns Invalid Date, and when drizzle serialises an Invalid Date via
// `.toISOString()` it throws.
//
// `parseWsTimestamp` is the production fix. These tests cover the three
// shapes we expect on the wire plus the malformed-input fallback.

describe("parseWsTimestamp", () => {
  it("parses unix-millis numeric string (the actual Polymarket wire format)", () => {
    const d = parseWsTimestamp("1713679622676");
    expect(d.getTime()).toBe(1_713_679_622_676);
    expect(d.toISOString()).toBe("2024-04-21T06:07:02.676Z");
  });

  it("parses unix-seconds numeric string (legacy REST format)", () => {
    const d = parseWsTimestamp("1713679622");
    // < 1e12 → treated as seconds, scaled to ms
    expect(d.getTime()).toBe(1_713_679_622_000);
    expect(d.toISOString()).toBe("2024-04-21T06:07:02.000Z");
  });

  it("parses ISO-8601 string", () => {
    const iso = "2026-04-21T05:07:02.676Z";
    const d = parseWsTimestamp(iso);
    expect(d.toISOString()).toBe(iso);
  });

  it("accepts a raw number (millis)", () => {
    const d = parseWsTimestamp(1_713_679_622_676);
    expect(d.getTime()).toBe(1_713_679_622_676);
  });

  it("accepts a raw number (seconds)", () => {
    const d = parseWsTimestamp(1_713_679_622);
    expect(d.getTime()).toBe(1_713_679_622_000);
  });

  it("never returns an Invalid Date — the whole point is no more drizzle .toISOString() crashes", () => {
    const inputs = ["", "not-a-date", "foo", "NaN", null, undefined];
    for (const raw of inputs) {
      const d = parseWsTimestamp(raw);
      expect(Number.isNaN(d.getTime())).toBe(false);
      // The fallback MUST survive drizzle's downstream .toISOString() call.
      expect(() => d.toISOString()).not.toThrow();
    }
  });

  it("invokes onInvalid callback only for unparseable inputs", () => {
    const spy = vi.fn();
    parseWsTimestamp("1713679622676", spy);
    parseWsTimestamp("2026-04-21T05:07:02.676Z", spy);
    parseWsTimestamp(1_713_679_622_676, spy);
    expect(spy).not.toHaveBeenCalled();

    parseWsTimestamp("", spy);
    parseWsTimestamp("garbage", spy);
    parseWsTimestamp(null, spy);
    parseWsTimestamp(undefined, spy);
    expect(spy).toHaveBeenCalledTimes(4);
  });

  it("defaults to ~now() on invalid input (so the DB insert still succeeds)", () => {
    const before = Date.now();
    const d = parseWsTimestamp("garbage");
    const after = Date.now();
    expect(d.getTime()).toBeGreaterThanOrEqual(before);
    expect(d.getTime()).toBeLessThanOrEqual(after);
  });
});
