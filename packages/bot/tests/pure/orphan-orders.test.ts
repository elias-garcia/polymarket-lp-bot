import { describe, it, expect } from "vitest";
import { findOrphanOrders } from "../../src/pure/orphan-orders";

const NOW_SEC = 1_730_000_000;
const GRACE_MS = 60_000;

function order(id: string, ageSec: number) {
  return { id, createdAt: NOW_SEC - ageSec };
}

describe("findOrphanOrders", () => {
  it("returns nothing when every open order is tracked", () => {
    const open = [order("a", 600), order("b", 600)];
    const tracked = new Set(["a", "b"]);
    expect(findOrphanOrders(open, tracked, GRACE_MS, NOW_SEC)).toEqual([]);
  });

  it("returns nothing when there are no open orders", () => {
    expect(findOrphanOrders([], new Set(["a"]), GRACE_MS, NOW_SEC)).toEqual([]);
  });

  it("flags an untracked order older than the grace window", () => {
    // 5 minutes old, not in tracked set → genuine orphan
    const orphan = order("orphan_1", 300);
    const out = findOrphanOrders([orphan], new Set(), GRACE_MS, NOW_SEC);
    expect(out).toHaveLength(1);
    expect(out[0]?.id).toBe("orphan_1");
  });

  it("suppresses an untracked order within the grace window", () => {
    // 30 seconds old — less than 60s grace. State update for this orderId
    // is plausibly still in flight; suppress so we don't cancel our own
    // freshly-placed order.
    const fresh = order("just_placed", 30);
    expect(findOrphanOrders([fresh], new Set(), GRACE_MS, NOW_SEC)).toEqual([]);
  });

  it("treats an order EXACTLY at the grace boundary as orphan (≥)", () => {
    // age == graceWindowSec → boundary exit. Spec uses strict <
    // suppression, so this fires.
    const boundary = order("at_boundary", 60);
    const out = findOrphanOrders([boundary], new Set(), GRACE_MS, NOW_SEC);
    expect(out).toHaveLength(1);
  });

  it("mixed batch: tracked, fresh, and old-untracked all handled correctly", () => {
    const open = [
      order("tracked_old", 600),     // tracked, old → keep
      order("tracked_fresh", 5),     // tracked, fresh → keep
      order("orphan_old", 600),      // untracked, old → ORPHAN
      order("orphan_fresh", 10),     // untracked, fresh → suppressed
      order("another_orphan", 1_800), // untracked, very old → ORPHAN
    ];
    const tracked = new Set(["tracked_old", "tracked_fresh"]);
    const out = findOrphanOrders(open, tracked, GRACE_MS, NOW_SEC);
    const ids = out.map((o) => o.id).sort();
    expect(ids).toEqual(["another_orphan", "orphan_old"]);
  });

  it("graceWindowMs=0 disables the grace window — every untracked is an orphan", () => {
    // Operationally we'd never set this to 0 (would catch in-flight POSTs)
    // but pinning the math down: 0ms grace means even a 1s-old order is
    // considered confirmed.
    const open = [order("just_placed", 1), order("ancient", 10_000)];
    const out = findOrphanOrders(open, new Set(), 0, NOW_SEC);
    expect(out.map((o) => o.id).sort()).toEqual(["ancient", "just_placed"]);
  });
});
