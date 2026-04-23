/**
 * Tests for the periodic-repost pure helpers.
 *
 * Root cause addressed:
 *   When the order-manager cancels + reposts on a fixed interval, we want:
 *     1. Deterministic per-market offset (same marketId → same offset across runs)
 *     2. No market fires at the `:00` second of the minute (reward snapshots)
 *     3. Fleet-level desync (offsets spread across the interval, not clustered)
 */

import { describe, it, expect } from "vitest";
import {
  fnv1a32,
  computePeriodicOffsetSec,
  computeInitialDelayMs,
} from "../../src/pure/periodic-repost";

describe("fnv1a32", () => {
  it("returns an unsigned 32-bit integer", () => {
    const h = fnv1a32("hello");
    expect(h).toBeGreaterThanOrEqual(0);
    expect(h).toBeLessThanOrEqual(0xffffffff);
    expect(Number.isInteger(h)).toBe(true);
  });

  it("is deterministic — same input always produces the same hash", () => {
    const a = fnv1a32("0xabc123");
    const b = fnv1a32("0xabc123");
    expect(a).toBe(b);
  });

  it("produces different hashes for different inputs", () => {
    // Avalanche sanity — FNV isn't perfect but two distinct marketIds
    // must not collide on a 32-bit space for any realistic fleet size.
    const a = fnv1a32("0x000000000000000000000000000000000000000000000000000000000000000a");
    const b = fnv1a32("0x000000000000000000000000000000000000000000000000000000000000000b");
    expect(a).not.toBe(b);
  });

  it("matches the FNV-1a empty-string offset basis", () => {
    // Spec: FNV offset basis for 32-bit is 0x811c9dc5.
    expect(fnv1a32("")).toBe(0x811c9dc5);
  });
});

describe("computePeriodicOffsetSec", () => {
  it("returns a value in [1, intervalSec - 1] for a 30s interval", () => {
    // Sample a bunch of realistic-looking marketIds and confirm all land in range.
    const ids = Array.from({ length: 200 }, (_, i) =>
      `0x${String(i).padStart(64, "0")}`,
    );
    for (const id of ids) {
      const off = computePeriodicOffsetSec(id, 30);
      expect(off).toBeGreaterThanOrEqual(1);
      expect(off).toBeLessThanOrEqual(29);
    }
  });

  it("never returns 0 — no market fires at :00", () => {
    // With 60-second interval (where :00 would be the minute boundary),
    // offset must still be ≥ 1.
    for (let i = 0; i < 500; i++) {
      const id = `0x${i.toString(16).padStart(64, "0")}`;
      expect(computePeriodicOffsetSec(id, 60)).toBeGreaterThanOrEqual(1);
      expect(computePeriodicOffsetSec(id, 30)).toBeGreaterThanOrEqual(1);
    }
  });

  it("is deterministic — same marketId yields same offset", () => {
    const id = "0xdeadbeefcafebabe";
    const a = computePeriodicOffsetSec(id, 30);
    const b = computePeriodicOffsetSec(id, 30);
    expect(a).toBe(b);
  });

  it("spreads offsets across the interval (fleet desync)", () => {
    // With 30-second interval we have 29 possible buckets [1..29]. Sampling
    // 200 distinct marketIds should hit most of them — certainly > 15 —
    // demonstrating the fleet isn't synchronized.
    const ids = Array.from({ length: 200 }, (_, i) =>
      `0x${String(i * 7919).padStart(64, "0")}`, // prime-ish spacing
    );
    const buckets = new Set<number>();
    for (const id of ids) buckets.add(computePeriodicOffsetSec(id, 30));
    expect(buckets.size).toBeGreaterThanOrEqual(15);
  });

  it("returns 0 for degenerate intervalSec < 2 (safety net)", () => {
    // Interval = 1s has no valid slot other than :00, so the helper bails.
    expect(computePeriodicOffsetSec("0xany", 1)).toBe(0);
    expect(computePeriodicOffsetSec("0xany", 0)).toBe(0);
  });
});

describe("computeInitialDelayMs", () => {
  it("returns a delay in (0, intervalMs]", () => {
    const intervalMs = 30_000;
    for (let t = 0; t < 60_000; t += 137) {
      const d = computeInitialDelayMs(t, intervalMs, 7);
      expect(d).toBeGreaterThan(0);
      expect(d).toBeLessThanOrEqual(intervalMs);
    }
  });

  it("aligns firing to wall-clock seconds offset by offsetSec", () => {
    // With intervalMs=30_000 and offsetSec=7, the timer should fire at
    // wall-clock seconds 7, 37, 67, … (i.e. t % 30_000 === 7_000).
    const intervalMs = 30_000;
    const offsetSec = 7;

    // At t=0 (second :00) the next fire is 7s away.
    expect(computeInitialDelayMs(0, intervalMs, offsetSec)).toBe(7_000);

    // At t=7_000 (exactly on the slot) the next fire is a full interval away.
    // (We never return 0 — the timer has just fired, schedule the NEXT one.)
    expect(computeInitialDelayMs(7_000, intervalMs, offsetSec)).toBe(intervalMs);

    // At t=10_000 the next slot is at 37_000 → 27s away.
    expect(computeInitialDelayMs(10_000, intervalMs, offsetSec)).toBe(27_000);
  });

  it("handles offsetSec = 0 gracefully (no alignment)", () => {
    // With offsetSec=0 the slots land on [0, intervalMs, 2*intervalMs, …].
    // At t=1000 with intervalMs=30_000 the next slot is 29_000ms away.
    expect(computeInitialDelayMs(1000, 30_000, 0)).toBe(29_000);
  });
});
