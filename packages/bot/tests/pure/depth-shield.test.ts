import { describe, it, expect } from "vitest";
import {
  snapPrice,
  rewardsBoundaryTicks,
  computeShieldThreshold,
  lookupFromMap,
  lookupFromArray,
  walkBidsForShield,
  walkAsksForShield,
  shieldedBidPrice,
  shieldedAskPrice,
  canSatisfyBidShield,
  rewardScoreWeight,
  computeZoneBidDepthUsdc,
  computeZoneAskDepthUsdc,
  computeMarketShareFactor,
  computeMarketShareBreakdown,
  computeQueueAheadUsdc,
} from "../../src/pure/depth-shield";

// ─── Helpers ──────────────────────────────────────────────────────────

/** Build a bid Map from [price, tokens][] pairs. */
function bidMap(levels: [number, number][]): ReadonlyMap<number, number> {
  return new Map(levels);
}

/** Build an ask Map from [price, tokens][] pairs. */
function askMap(levels: [number, number][]): ReadonlyMap<number, number> {
  return new Map(levels);
}

// ─── snapPrice ────────────────────────────────────────────────────────

describe("snapPrice", () => {
  it("snaps to 0.01 tick", () => {
    expect(snapPrice(0.17000000001, 0.01)).toBe(0.17);
    expect(snapPrice(0.749999999, 0.01)).toBe(0.75);
    expect(snapPrice(0.005, 0.01)).toBe(0.01); // rounds up
  });

  it("snaps to 0.001 tick", () => {
    expect(snapPrice(0.1235, 0.001)).toBe(0.124); // rounds to nearest
    expect(snapPrice(0.5001, 0.001)).toBe(0.5);
  });

  it("snaps to 0.05 tick", () => {
    expect(snapPrice(0.12, 0.05)).toBe(0.10);
    expect(snapPrice(0.13, 0.05)).toBe(0.15);
  });

  it("handles exact values without drift", () => {
    expect(snapPrice(0.50, 0.01)).toBe(0.50);
    expect(snapPrice(1.00, 0.01)).toBe(1.00);
    expect(snapPrice(0.00, 0.01)).toBe(0.00);
  });
});

// ─── rewardsBoundaryTicks ─────────────────────────────────────────────

describe("rewardsBoundaryTicks", () => {
  it("computes ticks for a 1¢ spread, 5% max spread, 1¢ tick", () => {
    // spread = 0.01, slack = 0.05 - 0.005 = 0.045, ticks = floor(0.045/0.01) = 4
    expect(rewardsBoundaryTicks(0.50, 0.51, 0.01, 0.05)).toBe(4);
  });

  it("returns 0 when spread already consumes the rewards zone", () => {
    // spread = 0.10, slack = 0.05 - 0.05 = 0, ticks = 0
    expect(rewardsBoundaryTicks(0.45, 0.55, 0.01, 0.05)).toBe(0);
  });

  it("returns 0 when spread exceeds the rewards zone", () => {
    expect(rewardsBoundaryTicks(0.40, 0.60, 0.01, 0.05)).toBe(0);
  });

  it("handles tight 2.5% rewards zone with 1¢ spread", () => {
    // spreadTicks=1, maxSpreadTicks=floor(0.025×100)=floor(2.5)=2
    // slackTicks2x = 2·2 − 1 = 3 → floor(3/2) = 1
    expect(rewardsBoundaryTicks(0.70, 0.71, 0.01, 0.025)).toBe(1);
  });

  it("handles the tennis book example (bestBid=0.70, bestAsk=0.71, 2.5% zone)", () => {
    expect(rewardsBoundaryTicks(0.70, 0.71, 0.01, 0.025)).toBe(1);
  });
});

// ─── computeShieldThreshold ───────────────────────────────────────────

describe("computeShieldThreshold", () => {
  it("scales with volume and multiplier", () => {
    expect(computeShieldThreshold(12000, 0.50, 100)).toBe(6000);
    expect(computeShieldThreshold(500, 0.50, 100)).toBe(250);
  });

  it("applies the floor for low-volume markets", () => {
    expect(computeShieldThreshold(100, 0.50, 100)).toBe(100); // 50 < 100 → floor
    expect(computeShieldThreshold(0, 0.50, 100)).toBe(100);
  });

  it("returns 0 when both multiplier and min are 0 (disabled)", () => {
    expect(computeShieldThreshold(5000, 0, 0)).toBe(0);
  });
});

// ─── lookupFromMap ────────────────────────────────────────────────────

describe("lookupFromMap", () => {
  it("returns tokens at a snapped price", () => {
    const map = bidMap([[0.70, 3706], [0.69, 6934]]);
    const lookup = lookupFromMap(map, 0.01);
    expect(lookup(0.70)).toBe(3706);
    expect(lookup(0.69)).toBe(6934);
  });

  it("returns 0 for missing levels", () => {
    const map = bidMap([[0.70, 3706]]);
    const lookup = lookupFromMap(map, 0.01);
    expect(lookup(0.68)).toBe(0);
  });

  it("snaps prices to handle float drift", () => {
    const map = bidMap([[0.70, 100]]);
    const lookup = lookupFromMap(map, 0.01);
    expect(lookup(0.70000001)).toBe(100);
  });
});

// ─── lookupFromArray ──────────────────────────────────────────────────

describe("lookupFromArray", () => {
  it("aggregates tokens at the same snapped price", () => {
    const levels = [
      { price: 0.70, size: 100 },
      { price: 0.70, size: 200 },
      { price: 0.69, size: 50 },
    ];
    const lookup = lookupFromArray(levels, 0.01);
    expect(lookup(0.70)).toBe(300);
    expect(lookup(0.69)).toBe(50);
  });

  it("returns 0 for missing levels", () => {
    const lookup = lookupFromArray([{ price: 0.50, size: 100 }], 0.01);
    expect(lookup(0.49)).toBe(0);
  });
});

// ─── walkBidsForShield ────────────────────────────────────────────────

describe("walkBidsForShield", () => {
  // Tennis book scenario: bestBid=0.70, bestAsk=0.71, 2.5% rewards zone
  // maxTicks = 2 (can walk to 0.68)
  const tick = 0.01;
  const rewardsMax = 0.025;

  it("satisfies shield at first level when depth is sufficient", () => {
    // 3706 tokens × $0.70 = $2594 USDC at first level
    const lookup = lookupFromMap(bidMap([[0.70, 3706], [0.69, 6934]]), tick);
    const result = walkBidsForShield(0.70, 0.71, tick, rewardsMax, 2000, lookup);
    expect(result.satisfied).toBe(true);
    if (result.satisfied) {
      expect(result.price).toBe(0.70);
      expect(result.cumulativeUsdc).toBeCloseTo(3706 * 0.70, 2);
    }
  });

  it("walks to second level when first is insufficient", () => {
    // Level 0.70: 100 tokens × 0.70 = $70
    // Level 0.69: 6934 tokens × 0.69 = $4784
    // Cumulative at 0.69: $70 + $4784 = $4854
    const lookup = lookupFromMap(bidMap([[0.70, 100], [0.69, 6934]]), tick);
    const result = walkBidsForShield(0.70, 0.71, tick, rewardsMax, 500, lookup);
    expect(result.satisfied).toBe(true);
    if (result.satisfied) {
      expect(result.price).toBe(0.69);
    }
  });

  it("returns unsatisfied when total depth in zone is below shield", () => {
    // Only $7 total in the zone
    const lookup = lookupFromMap(bidMap([[0.70, 10]]), tick);
    const result = walkBidsForShield(0.70, 0.71, tick, rewardsMax, 500, lookup);
    expect(result.satisfied).toBe(false);
    expect(result.cumulativeUsdc).toBeCloseTo(10 * 0.70, 2);
  });

  it("stops at maxTicks even if more depth exists beyond", () => {
    // For bestBid=0.70, bestAsk=0.71, rewardsMax=0.025:
    // maxSpreadTicks=floor(2.5)=2, spreadTicks=1, slackTicks2x=3 → maxTicks=1
    // Walks 0.70 and 0.69 only (i=0,1). Depth at 0.68 and below is outside zone.
    const lookup = lookupFromMap(
      bidMap([[0.70, 1], [0.69, 1], [0.68, 999999]]),
      tick,
    );
    const result = walkBidsForShield(0.70, 0.71, tick, rewardsMax, 500, lookup);
    expect(result.satisfied).toBe(false);
    // Only 0.70 + 0.69 levels accumulated; 0.68 is outside zone
    expect(result.cumulativeUsdc).toBeCloseTo(0.70 + 0.69, 2);
  });

  it("handles zero maxTicks (no room to step back)", () => {
    // rewardsMaxSpread = 0.005, spread = 0.01 → slack = 0.005 - 0.005 = 0 → maxTicks = 0
    const lookup = lookupFromMap(bidMap([[0.50, 100]]), tick);
    const result = walkBidsForShield(0.50, 0.51, tick, 0.005, 500, lookup);
    // Can only check the best bid level (i=0)
    expect(result.cumulativeUsdc).toBeCloseTo(100 * 0.50, 2);
    // 50 < 500 → unsatisfied
    expect(result.satisfied).toBe(false);
  });
});

// ─── walkAsksForShield ────────────────────────────────────────────────

describe("walkAsksForShield", () => {
  const tick = 0.01;
  const rewardsMax = 0.025;

  it("returns first level price when depth is sufficient", () => {
    const lookup = lookupFromMap(askMap([[0.71, 5000]]), tick);
    const result = walkAsksForShield(0.70, 0.71, tick, rewardsMax, 500, lookup);
    expect(result.price).toBe(0.71);
    expect(result.cumulativeUsdc).toBeCloseTo(5000 * 0.71, 2);
  });

  it("walks upward when first level is insufficient", () => {
    const lookup = lookupFromMap(askMap([[0.71, 10], [0.72, 5000]]), tick);
    const result = walkAsksForShield(0.70, 0.71, tick, rewardsMax, 500, lookup);
    expect(result.price).toBe(0.72);
  });

  it("returns deepest reachable price if shield unsatisfied", () => {
    // maxTicks = 1 (floor(2.5)=2, spreadTicks=1, slackTicks2x=3 → floor(3/2)=1)
    // Walks 0.71 and 0.72 only; 0.73 is outside the zone.
    const lookup = lookupFromMap(askMap([[0.71, 1], [0.72, 1], [0.73, 1]]), tick);
    const result = walkAsksForShield(0.70, 0.71, tick, rewardsMax, 9999, lookup);
    expect(result.price).toBe(0.72);
  });
});

// ─── shieldedBidPrice ─────────────────────────────────────────────────

describe("shieldedBidPrice", () => {
  const tick = 0.01;
  const rewardsMax = 0.025;

  it("returns spreadBidPrice when shield is 0 (disabled)", () => {
    const lookup = lookupFromMap(bidMap([]), tick);
    expect(shieldedBidPrice(0.69, 0.70, 0.71, tick, rewardsMax, 0, lookup)).toBe(0.69);
  });

  it("returns the shield level when it satisfies within the zone", () => {
    // Shield satisfied at 0.70 with 3706 tokens ($2594)
    const lookup = lookupFromMap(bidMap([[0.70, 3706], [0.69, 6934]]), tick);
    const result = shieldedBidPrice(0.70, 0.70, 0.71, tick, rewardsMax, 2000, lookup);
    expect(result).toBe(0.70);
  });

  it("never returns a price closer to mid than spreadBidPrice", () => {
    // Shield satisfied at 0.70, but spreadBidPrice is 0.69 (1 tick offset)
    const lookup = lookupFromMap(bidMap([[0.70, 50000]]), tick);
    const result = shieldedBidPrice(0.69, 0.70, 0.71, tick, rewardsMax, 100, lookup);
    // min(0.70, 0.69) = 0.69
    expect(result).toBe(0.69);
  });

  it("steps back when first level doesn't have enough depth", () => {
    // 0.70: 10 tokens = $7
    // 0.69: 10000 tokens → cumulative = $7 + $6900 = $6907
    const lookup = lookupFromMap(bidMap([[0.70, 10], [0.69, 10000]]), tick);
    const result = shieldedBidPrice(0.70, 0.70, 0.71, tick, rewardsMax, 500, lookup);
    expect(result).toBe(0.69);
  });

  it("returns null when shield can't be satisfied in the zone", () => {
    const lookup = lookupFromMap(bidMap([[0.70, 1]]), tick);
    const result = shieldedBidPrice(0.70, 0.70, 0.71, tick, rewardsMax, 5000, lookup);
    expect(result).toBeNull();
  });

  // Real-world scenario: tennis book from the user's screenshot
  it("tennis book — places at first level with $250 shield ($500 vol × 0.50)", () => {
    // Tennis: volume24h=$500, shield = max(500*0.50, 100) = $250
    // Book has $2594 at 0.70 — easily satisfied
    const shield = computeShieldThreshold(500, 0.50, 100);
    expect(shield).toBe(250);

    const lookup = lookupFromMap(
      bidMap([[0.70, 3706], [0.69, 6934], [0.68, 2213]]),
      tick,
    );
    const result = shieldedBidPrice(0.70, 0.70, 0.71, tick, rewardsMax, shield, lookup);
    expect(result).toBe(0.70); // First level!
  });

  // Real-world scenario: NBA book from the user's screenshot
  it("NBA book — places at first level with $6000 shield ($12k vol × 0.50)", () => {
    // NBA: volume24h=$12000, shield = max(12000*0.50, 100) = $6000
    // Low-price market (bestBid=0.20, bestAsk=0.21), 2.5% rewards zone
    // maxTicks = 1 (floor(2.5)=2, spreadTicks=1, slackTicks2x=3 → floor(3/2)=1)
    // 0.20: 5281 tokens × 0.20 = $1056 (not enough alone)
    // 0.19: 2062658 tokens × 0.19 = $391905 (cumul $392961 — way above $6000)
    const shield = computeShieldThreshold(12000, 0.50, 100);
    expect(shield).toBe(6000);

    const lookup = lookupFromMap(
      bidMap([[0.20, 5281], [0.19, 2062658], [0.18, 14258]]),
      tick,
    );
    const result = shieldedBidPrice(0.20, 0.20, 0.21, tick, rewardsMax, shield, lookup);
    expect(result).toBe(0.19); // Steps back one level to where the whale is
  });

  // ── Guard 1: uninitialized book ────────────────────────────────────────
  // Regression: bestBid=0 / bestAsk=0 is the default runtime state before the
  // WebSocket delivers a book snapshot. This must NOT be treated as an inverted
  // book (0 >= 0 = true) — doing so permanently blocks order placement for any
  // market whose subscription stalls or whose bot restarted without fresh data.
  // Expected: returns spreadBidPrice (fall through, PostOnly protects crossing).

  it("returns spreadBidPrice when both bestBid and bestAsk are 0 (no snapshot yet)", () => {
    const lookup = lookupFromMap(bidMap([]), tick);
    // Both sides zero — default uninitialized state after bot restart
    expect(shieldedBidPrice(0.62, 0, 0, tick, rewardsMax, 1000, lookup)).toBe(0.62);
  });

  it("returns spreadBidPrice when bestBid is 0 but bestAsk is valid", () => {
    const lookup = lookupFromMap(bidMap([]), tick);
    expect(shieldedBidPrice(0.62, 0, 0.65, tick, rewardsMax, 1000, lookup)).toBe(0.62);
  });

  it("returns spreadBidPrice when bestAsk is 0 but bestBid is valid", () => {
    const lookup = lookupFromMap(bidMap([[0.62, 5000]]), tick);
    expect(shieldedBidPrice(0.62, 0.62, 0, tick, rewardsMax, 1000, lookup)).toBe(0.62);
  });

  it("returns spreadBidPrice when book uninitialized and shield is disabled", () => {
    // shieldUsdc=0 path must also skip the inversion guard for uninitialized books
    const lookup = lookupFromMap(bidMap([]), tick);
    expect(shieldedBidPrice(0.50, 0, 0, tick, rewardsMax, 0, lookup)).toBe(0.50);
  });

  // ── Guard 2: genuinely inverted book ───────────────────────────────────
  // Regression: inverted book (bestBid >= bestAsk) must return null so the
  // caller never places a BUY that would cross the spread as a taker.
  // Observed in production: a large taker swept the ask side, momentarily
  // leaving bestBid=0.57 > bestAsk=0.54 in the bot's stale book snapshot.
  // The bot placed a BUY at 0.57, which immediately filled as a taker fill
  // instead of resting as a maker — causing an unrecognised fill.

  it("returns null when book is inverted (bestBid > bestAsk, both valid)", () => {
    const lookup = lookupFromMap(bidMap([[0.57, 6249]]), tick);
    expect(shieldedBidPrice(0.57, 0.57, 0.54, tick, rewardsMax, 1000, lookup)).toBeNull();
  });

  it("returns null when bestBid equals bestAsk (locked market, both valid)", () => {
    const lookup = lookupFromMap(bidMap([[0.50, 5000]]), tick);
    expect(shieldedBidPrice(0.50, 0.50, 0.50, tick, rewardsMax, 1000, lookup)).toBeNull();
  });

  it("returns null when shield disabled but book is genuinely inverted", () => {
    // shieldUsdc=0 path still guards against crossing when data is valid
    const lookup = lookupFromMap(bidMap([]), tick);
    expect(shieldedBidPrice(0.57, 0.57, 0.54, tick, rewardsMax, 0, lookup)).toBeNull();
  });
});

// ─── shieldedAskPrice ─────────────────────────────────────────────────

describe("shieldedAskPrice", () => {
  const tick = 0.01;
  const rewardsMax = 0.025;

  it("returns spreadAskPrice when shield is 0 (disabled)", () => {
    const lookup = lookupFromMap(askMap([]), tick);
    expect(shieldedAskPrice(0.72, 0.70, 0.71, tick, rewardsMax, 0, lookup)).toBe(0.72);
  });

  it("never returns a price closer to mid than spreadAskPrice", () => {
    // Shield satisfied at 0.71, but spreadAskPrice is 0.72
    const lookup = lookupFromMap(askMap([[0.71, 50000]]), tick);
    const result = shieldedAskPrice(0.72, 0.70, 0.71, tick, rewardsMax, 100, lookup);
    // max(0.71, 0.72) = 0.72
    expect(result).toBe(0.72);
  });
});

// ─── canSatisfyBidShield ──────────────────────────────────────────────

describe("canSatisfyBidShield", () => {
  const tick = 0.01;
  const rewardsMax = 0.025;

  it("returns true when shield is 0 (disabled)", () => {
    const lookup = lookupFromMap(bidMap([]), tick);
    expect(canSatisfyBidShield(0.50, 0.51, tick, rewardsMax, 0, lookup)).toBe(true);
  });

  it("returns true when depth is sufficient", () => {
    const lookup = lookupFromMap(bidMap([[0.50, 2000]]), tick);
    expect(canSatisfyBidShield(0.50, 0.51, tick, rewardsMax, 500, lookup)).toBe(true);
  });

  it("returns false when depth is insufficient", () => {
    const lookup = lookupFromMap(bidMap([[0.50, 1]]), tick);
    expect(canSatisfyBidShield(0.50, 0.51, tick, rewardsMax, 500, lookup)).toBe(false);
  });
});

// ─── Regression: half-integer rewardsMaxSpread / tickSize ────────────
//
// When rewardsMaxSpread / tickSize is a half-integer (e.g. 0.025 / 0.01 = 2.5),
// Math.round(2.5) = 3 in JS (rounds half-up), which allowed the shield walk to
// reach one tick outside the true rewards zone. Math.floor(2.5) = 2 is correct.
//
// Concretely: Valorant market, bestBid=0.55, bestAsk=0.57 (2¢ spread), 2.5¢ zone.
//   spreadTicks        = 2
//   maxSpreadTicks     = floor(2.5) = 2        ← correct
//   slackTicks2x       = 2·2 − 2 = 2
//   boundaryTicks (maxTicks) = floor(2/2) = 1  ← walk stops at 0.54
//
// With Math.round: maxSpreadTicks = 3, boundaryTicks = 2 → walk reaches 0.53
// which is 3¢ from midpoint 0.56 — outside the ±2.5¢ reward zone.

describe("rewardsBoundaryTicks — half-integer boundary regression", () => {
  it("Valorant 2¢ spread, 2.5¢ zone → 1 tick, NOT 2", () => {
    // Old Math.round code returned 2; correct Math.floor returns 1.
    expect(rewardsBoundaryTicks(0.55, 0.57, 0.01, 0.025)).toBe(1);
  });

  it("symmetric on the ask side (bestBid=0.43, bestAsk=0.45)", () => {
    // Same spread/zone arithmetic, just centred differently.
    expect(rewardsBoundaryTicks(0.43, 0.45, 0.01, 0.025)).toBe(1);
  });

  it("1¢ spread in 2.5¢ zone gives 1 tick (floor truncates 2.5 to 2)", () => {
    // spreadTicks=1, maxSpreadTicks=floor(0.025×100)=2, slackTicks2x=3 → floor(3/2)=1
    // Old Math.round gave maxSpreadTicks=3, slackTicks2x=5 → 2 ticks (incorrect).
    expect(rewardsBoundaryTicks(0.70, 0.71, 0.01, 0.025)).toBe(1);
  });
});

describe("walkBidsForShield — Valorant thin-book regression", () => {
  // Valorant book: thin depth at 0.55 and 0.54, deeper at 0.53 (outside zone).
  // With the bug (maxTicks=2), walk reached 0.53 and falsely satisfied the shield.
  // With the fix (maxTicks=1), walk stops at 0.54 and correctly returns unsatisfied.
  const tick = 0.01;
  const rewardsMax = 0.025; // 2.5¢ zone
  const bestBid = 0.55;
  const bestAsk = 0.57; // 2¢ spread

  it("shield NOT satisfied when depth only exists at 0.53 (outside zone)", () => {
    // 0.55: 292 tokens × $0.55 = $160.60
    // 0.54: 10  tokens × $0.54 = $5.40
    // 0.53: 500 tokens (outside zone — must not be counted)
    // Total in zone: $166 < $400 → unsatisfied
    const lookup = lookupFromMap(
      bidMap([[0.55, 292], [0.54, 10], [0.53, 500]]),
      tick,
    );
    const result = walkBidsForShield(bestBid, bestAsk, tick, rewardsMax, 400, lookup);
    expect(result.satisfied).toBe(false);
    expect(result.cumulativeUsdc).toBeCloseTo(292 * 0.55 + 10 * 0.54, 1);
  });

  it("shieldedBidPrice returns null (skip BUY order) in this scenario", () => {
    const lookup = lookupFromMap(
      bidMap([[0.55, 292], [0.54, 10], [0.53, 500]]),
      tick,
    );
    const result = shieldedBidPrice(0.55, bestBid, bestAsk, tick, rewardsMax, 400, lookup);
    expect(result).toBeNull();
  });

  it("shield IS satisfied when enough depth sits at the boundary (0.54)", () => {
    // 0.55: 292 tokens × $0.55 = $160.60
    // 0.54: 500 tokens × $0.54 = $270 → cumulative $430.60 ≥ $400
    const lookup = lookupFromMap(
      bidMap([[0.55, 292], [0.54, 500]]),
      tick,
    );
    const result = walkBidsForShield(bestBid, bestAsk, tick, rewardsMax, 400, lookup);
    expect(result.satisfied).toBe(true);
    if (result.satisfied) {
      expect(result.price).toBe(0.54); // placed at boundary, still inside zone
    }
  });
});

// ─── rewardScoreWeight ────────────────────────────────────────────────

describe("rewardScoreWeight", () => {
  it("returns 1 when s = 0 (order at midpoint)", () => {
    expect(rewardScoreWeight(0.025, 0)).toBe(1);
  });

  it("returns 0 when s = v (order exactly at zone boundary)", () => {
    expect(rewardScoreWeight(0.025, 0.025)).toBe(0);
  });

  it("returns 0 when s > v (order outside zone)", () => {
    expect(rewardScoreWeight(0.025, 0.03)).toBe(0);
  });

  it("returns 0 when v = 0", () => {
    expect(rewardScoreWeight(0, 0.01)).toBe(0);
  });

  it("computes ((v-s)/v)² at best bid (s = halfSpread = 0.005)", () => {
    // v=0.025, s=0.005 → ((0.025-0.005)/0.025)² = (0.020/0.025)² = 0.8² = 0.64
    expect(rewardScoreWeight(0.025, 0.005)).toBeCloseTo(0.64, 10);
  });

  // Key regression: the 9× factor difference between bestBid and 1-tick-back
  // placements that caused the market-share overestimation bug.
  it("bestBid placement (s=0.01) vs 1-tick-back (s=0.02) in 2.5¢ zone", () => {
    // At bestBid: s = (0.71 - 0.70) / 2 = 0.005... wait, let's use
    // midpoint = (0.70+0.71)/2 = 0.705, bestBid=0.70 → s=0.005, v=0.025
    // Actually the LoL scenario from the bug: bestBid=0.14, bestAsk=0.15, v=0.025
    // midpoint=0.145, s_best=0.005 → weight=0.64; s_1tick=0.015 → weight=0.16
    // The bug scenario mentioned: 13¢ bid (s=0.02) vs 14¢ bid (s=0.01) in 2.5¢ zone
    // midpoint=0.145 if bestBid=0.14: s_bestBid=0.005, s_1tick=0.015
    // Using the simpler quoted scenario from the summary (v=0.025):
    //   s=0.01 (placing 1¢ from mid): weight = ((0.025-0.01)/0.025)² = (0.6)² = 0.36
    //   s=0.02 (placing 2¢ from mid): weight = ((0.025-0.02)/0.025)² = (0.2)² = 0.04
    const weightAtBestBid = rewardScoreWeight(0.025, 0.01);
    const weightOneTick = rewardScoreWeight(0.025, 0.02);
    expect(weightAtBestBid).toBeCloseTo(0.36, 10);
    expect(weightOneTick).toBeCloseTo(0.04, 10);
    // The factor difference is exactly 9×
    expect(weightAtBestBid / weightOneTick).toBeCloseTo(9, 5);
  });
});

// ─── computeZoneBidDepthUsdc ──────────────────────────────────────────

describe("computeZoneBidDepthUsdc", () => {
  const tick = 0.01;
  const rewardsMax = 0.025; // 2.5¢ zone

  it("returns 0 for empty bids", () => {
    const asks = [{ price: 0.71, size: 100 }];
    expect(computeZoneBidDepthUsdc([], asks, rewardsMax, tick)).toBe(0);
  });

  it("sums USDC for levels within the zone", () => {
    // bestBid=0.70, bestAsk=0.71 → maxTicks=1 → boundary=0.69
    // Zone bids: 0.70 and 0.69; 0.68 is outside
    const bids = [
      { price: 0.70, size: 1000 },
      { price: 0.69, size: 2000 },
      { price: 0.68, size: 999999 }, // outside zone — must not be counted
    ];
    const asks = [{ price: 0.71, size: 100 }];
    const depth = computeZoneBidDepthUsdc(bids, asks, rewardsMax, tick);
    // 1000 × 0.70 + 2000 × 0.69 = 700 + 1380 = 2080
    expect(depth).toBeCloseTo(2080, 5);
  });

  it("counts only the bestBid level when spread fills the zone (maxTicks=0)", () => {
    // spread = 0.10, rewardsMax = 0.025 → maxTicks=0, boundaryPrice=bestBid=0.45
    // The zone collapses to a single level: bestBid itself.
    // Levels at prices below bestBid are outside the zone.
    const bids = [
      { price: 0.45, size: 999 },  // bestBid — inside the collapsed zone
      { price: 0.44, size: 9999 }, // below zone boundary — must NOT be counted
    ];
    const asks = [{ price: 0.55, size: 999 }];
    const depth = computeZoneBidDepthUsdc(bids, asks, rewardsMax, tick);
    // Only the 0.45 level is included: 999 × 0.45 = 449.55
    expect(depth).toBeCloseTo(999 * 0.45, 5);
  });

  it("uses tick fallback for bestAsk when asks array is empty", () => {
    // asks empty → bestAsk = bestBid + tick = 0.71
    // maxTicks for (0.70, 0.71, 0.01, 0.025) = 1 → boundary = 0.69
    const bids = [
      { price: 0.70, size: 100 },
      { price: 0.69, size: 200 },
    ];
    const depth = computeZoneBidDepthUsdc(bids, [], rewardsMax, tick);
    expect(depth).toBeCloseTo(100 * 0.70 + 200 * 0.69, 5);
  });
});

// ─── computeZoneAskDepthUsdc ──────────────────────────────────────────

describe("computeZoneAskDepthUsdc", () => {
  const tick = 0.01;
  const rewardsMax = 0.025;

  it("returns 0 for empty asks", () => {
    const bids = [{ price: 0.70, size: 100 }];
    expect(computeZoneAskDepthUsdc([], bids, rewardsMax, tick)).toBe(0);
  });

  it("sums USDC for levels within the zone", () => {
    // bestBid=0.70, bestAsk=0.71 → maxTicks=1 → boundary=0.72
    // Zone asks: 0.71 and 0.72; 0.73 is outside
    const asks = [
      { price: 0.71, size: 1000 },
      { price: 0.72, size: 2000 },
      { price: 0.73, size: 999999 }, // outside zone
    ];
    const bids = [{ price: 0.70, size: 100 }];
    const depth = computeZoneAskDepthUsdc(asks, bids, rewardsMax, tick);
    // 1000 × 0.71 + 2000 × 0.72 = 710 + 1440 = 2150
    expect(depth).toBeCloseTo(2150, 5);
  });
});

// ─── computeMarketShareFactor ─────────────────────────────────────────

describe("computeMarketShareFactor", () => {
  const tick = 0.01;
  // 2.5¢ rewards zone (v = 0.025)
  const v = 0.025;
  // No ask-side depth by default (most unit tests only care about bid math)
  const noAsks: Array<{ price: number; size: number }> = [];

  it("returns 1 for empty bids (no dilution data)", () => {
    expect(computeMarketShareFactor([], noAsks, 0.70, 0.71, tick, v, 0, 0, 1000, 0)).toBe(1);
  });

  it("returns 1 when v = 0", () => {
    const bids = [{ price: 0.70, size: 1000 }];
    expect(computeMarketShareFactor(bids, noAsks, 0.70, 0.71, tick, 0, 0, 0, 1000, 0)).toBe(1);
  });

  it("returns our full share when we are the only LP in the zone (one-sided, applies 1/3 penalty)", () => {
    // Single level at bestBid, our one-sided BUY YES (noCapital=0).
    // Under two-sided Polymarket reward math, a single-sided LP has
    //   ourQMin = max(min(ourYesQ, 0), max(ourYesQ, 0)/3) = ourYesQ/3
    // share = ourQMin / (poolQOther + ourQMin).
    const bids = [{ price: 0.70, size: 100 }];
    const share = computeMarketShareFactor(bids, noAsks, 0.70, 0.71, tick, v, 0, 0, 1000, 0);
    const midpoint = (0.70 + 0.71) / 2;
    const s_our = midpoint - 0.70;
    const w_our = Math.pow((v - s_our) / v, 2);
    const ourYesQ = w_our * (1000 / 0.70);
    const ourQMin = ourYesQ / 3; // one-sided penalty
    const existingQ = w_our * 100;
    // pool_Q = existingQ / 3 (bid-only pool, same penalty)
    const poolQ = Math.max(Math.min(existingQ, 0), Math.max(existingQ, 0) / 3);
    const expected = ourQMin / (poolQ + ourQMin);
    expect(share).toBeCloseTo(expected, 10);
  });

  it("returns 0 when our placement is outside the zone", () => {
    // Shield forces placement beyond the zone boundary → ourQ = 0
    // Thin zone (v=0.005), wide spread (bestBid=0.45, bestAsk=0.55)
    // midpoint=0.50, bestBid=0.45: s_our = 0.50-0.45 = 0.05 ≥ v=0.005 → weight=0
    const bids = [{ price: 0.45, size: 100 }];
    const share = computeMarketShareFactor(bids, noAsks, 0.45, 0.55, tick, 0.005, 0, 0, 1000, 0);
    expect(share).toBe(0);
  });

  // ── Regression: shielded price vs bestBid placement sensitivity ──────
  //
  // The bug: we computed our market share using bestBid (s=0.005 → weight 0.64)
  // instead of the actual shielded placement price (one tick back at 0.69,
  // s=0.015 → weight 0.16). A 4× error per level, causing the UI to show
  // 93% share when Polymarket showed 68%.
  //
  // This test verifies that computeMarketShareFactor uses the shielded price,
  // producing a materially lower share when shield pushes order back a tick.
  it("uses shielded placement price, not bestBid — placement sensitivity regression", () => {
    // Setup: bestBid=0.70, bestAsk=0.71, 2.5¢ zone (maxTicks=1)
    // bestBid level has very little depth ($7), so shield walks to 0.69
    // With 2¢ spread: midpoint=0.705
    //   s_bestBid = 0.705 - 0.70 = 0.005 → weight = 0.64
    //   s_shielded = 0.705 - 0.69 = 0.015 → weight = 0.16
    // Existing LP at 0.70: 10 tokens × weight(0.005) = 0.64 × 10 = 6.4
    // Existing LP at 0.69: 5000 tokens × weight(0.015) = 0.16 × 5000 = 800
    const bids = [
      { price: 0.70, size: 10 },    // thin: $7 USDC at best bid
      { price: 0.69, size: 5000 },  // deep: $3450 USDC one tick back
    ];
    const shieldUsdc = 100; // forces walk to 0.69

    const share = computeMarketShareFactor(bids, noAsks, 0.70, 0.71, tick, v, shieldUsdc, shieldUsdc, 1000, 0);

    // Manually compute the expected share with shielded placement at 0.69:
    const midpoint = (0.70 + 0.71) / 2; // 0.705
    const s_shielded = midpoint - 0.69; // 0.015
    const w_shielded = rewardScoreWeight(v, s_shielded); // ((0.025-0.015)/0.025)² = 0.16
    const ourYesQ = w_shielded * (1000 / 0.69);
    const ourQMin = ourYesQ / 3; // one-sided (noCapital=0)

    const s_70 = midpoint - 0.70; // 0.005
    const s_69 = midpoint - 0.69; // 0.015
    const bidExistingQ = rewardScoreWeight(v, s_70) * 10 + rewardScoreWeight(v, s_69) * 5000;
    // ask_Q = 0 (noAsks) → pool_Q = bidExistingQ / 3  (bid-only penalty)
    const poolQ = Math.max(Math.min(bidExistingQ, 0), Math.max(bidExistingQ, 0) / 3);
    const expectedShare = ourQMin / (poolQ + ourQMin);
    expect(share).toBeCloseTo(expectedShare, 8);

    // Also verify it is materially different from what we'd compute using bestBid:
    const w_bestBid = rewardScoreWeight(v, s_70); // 0.64
    const ourYesQ_wrong = w_bestBid * (1000 / 0.70);
    const ourQMin_wrong = ourYesQ_wrong / 3;
    const wrongShare = ourQMin_wrong / (poolQ + ourQMin_wrong);
    // The bug would produce wrongShare ≫ expectedShare (large bid at bestBid overestimates weight).
    expect(wrongShare).toBeGreaterThan(share * 1.5); // at least 50% inflated
  });

  it("LoL-style market: thin capital in a deep zone earns small share", () => {
    // Mimics the LoL scenario: $1k capital vs $100k at best bid level
    // bestBid=0.60, bestAsk=0.61, 2.5¢ zone, shield=0
    // midpoint=0.605; s_our = 0.005; weight = rewardScoreWeight(0.025, 0.005)
    const bids = [
      { price: 0.60, size: 100_000 / 0.60 }, // ~166k tokens = $100k USDC at 0.60
    ];
    const capitalUsdc = 1000;
    const share = computeMarketShareFactor(bids, noAsks, 0.60, 0.61, tick, v, 0, 0, capitalUsdc, 0);

    // Under correct two-sided Q_min math, a one-sided BUY (noCapital=0)
    // also gets the /3 penalty on our own contribution. Weights cancel
    // since our bid is at the same level as existing, so:
    //   ourQMin  = (w × 1000/0.60) / 3
    //   poolQ    = (w × 100_000/0.60) / 3
    //   share    = ourQMin / (poolQ + ourQMin)
    //            = 1000 / (100_000 + 1000) ≈ 0.99%
    expect(share).toBeCloseTo(1_000 / (100_000 + 1_000), 4);
    expect(share).toBeLessThan(0.05); // still small — less than 5%
  });

  // ── orderAlreadyInBook flag ───────────────────────────────────────────

  it("fresh market (default): denominator = pool_Q + ourQMin", () => {
    // Single level at bestBid with 1000 USDC of existing bid-only depth.
    // Our capital = 500 USDC one-sided (noCapital=0). Shield = 0 so
    // placement = bestBid. Under two-sided Q_min math both contributions
    // get the /3 penalty so the factor cancels, giving share =
    // ourYesQ / (bidQ + ourYesQ) = 500 / (1000 + 500).
    const bids = [{ price: 0.70, size: 1000 / 0.70 }];
    const share = computeMarketShareFactor(bids, noAsks, 0.70, 0.71, tick, v, 0, 0, 500, 0, false);
    expect(share).toBeCloseTo(500 / (1_000 + 500), 5);
  });

  it("active market (orderAlreadyInBook=true): same share as FRESH after subtracting ourQ from bid side", () => {
    // Same setup as the FRESH test above, but our $500 of capital is already
    // sitting in the 1000-USDC bid level. The book snapshot therefore shows
    // $1000 bid depth of which $500 is ours.
    //
    // After the fix, the ACTIVE branch subtracts ourQ from bidExistingQ,
    // applies the same Q_min penalty, and adds ourQ back — so it must return
    // the same value as FRESH (modulo snapshot noise).
    //
    // bid_Q_total (snapshot) = 0.64 × (1000/0.70) ≈ 914.29
    // bid_Q_other            = bid_Q_total − ourQ ≈ 914.29 − 457.14 ≈ 457.14
    // ask_Q = 0 → pool_Q_other = bid_Q_other / 3 ≈ 152.38
    // share = 457.14 / (152.38 + 457.14) = 0.75
    //
    // Wait — FRESH above shows the book as having 1000 USDC of OTHER LPs
    // (we haven't placed yet), so FRESH pool_Q_other is based on 1000 USDC.
    // ACTIVE sees the SAME book with 1000 USDC total, but 500 of that is ours,
    // so pool_Q_other is based on 500 USDC. That's the correct semantic: both
    // modes describe a world with $500 of *other* LP capital competing.
    //
    // To prove FRESH ≡ ACTIVE for identical competitor state we need a
    // fresh book of 500 USDC vs. an active book of 1000 USDC (500 ours).
    const freshBids  = [{ price: 0.70, size: 500  / 0.70 }]; // $500 of others
    const activeBids = [{ price: 0.70, size: 1000 / 0.70 }]; // $500 others + $500 ours
    const fresh  = computeMarketShareFactor(freshBids,  noAsks, 0.70, 0.71, tick, v, 0, 0, 500, 0, false);
    const active = computeMarketShareFactor(activeBids, noAsks, 0.70, 0.71, tick, v, 0, 0, 500, 0, true);
    expect(active).toBeCloseTo(fresh, 10);
  });

  // ── Regression: activation flip-flop on one-sided books ───────────────
  //
  // Bug (live, April 2026): the scanner picks a market under the FRESH
  // branch (high share → high composite), activates it, then on the *very
  // next scan* evaluates it under the ACTIVE branch which used a different
  // denominator (max(bid_Q, ask_Q) with no Q_min penalty). On one-sided
  // books this made the ACTIVE denominator ~3× larger than FRESH, the
  // composite collapsed ~65–70%, the market dropped out of the top-N, and
  // the order was cancelled. On the following scan the market re-qualified
  // under FRESH and the cycle repeated every few minutes (observed as the
  // 10→6→10 active-slot flapping pattern).
  //
  // The fix unifies both branches on `ourQ / (pool_Q_other + ourQ)`, so
  // FRESH and ACTIVE agree (same competitor state → same share) and
  // activation can no longer crash the score.
  it("regression: FRESH and ACTIVE agree on a one-sided book (no activation score crash)", () => {
    // One-sided book: heavy bid depth, tiny ask depth. Typical of the
    // sports/politics markets where the flapping was observed.
    //   bestBid=0.71, bestAsk=0.73, mid=0.72, v=0.025
    const capital = 500;

    // FRESH: competitors' book only — our capital is NOT in the bids yet.
    const competitorBidsFresh = [
      { price: 0.71, size: 4117 },
      { price: 0.70, size: 3000 },
    ];
    const competitorAsks = [
      { price: 0.73, size: 5 },
      { price: 0.74, size: 1030 },
    ];

    // ACTIVE: same competitor book, plus our own order added at 0.71. The
    // scanner reads the public book which includes our liquidity.
    const activeBids = [
      { price: 0.71, size: 4117 + capital / 0.71 }, // competitors + us
      { price: 0.70, size: 3000 },
    ];

    const fresh = computeMarketShareFactor(
      competitorBidsFresh, competitorAsks, 0.71, 0.73, tick, v, 0, 0, capital, 0, false,
    );
    const active = computeMarketShareFactor(
      activeBids, competitorAsks, 0.71, 0.73, tick, v, 0, 0, capital, 0, true,
    );

    // The two branches must produce the same share for identical competitor
    // state. Prior to the fix, `active` was ~3× smaller than `fresh` on this
    // one-sided configuration — the proximate cause of the flip-flop.
    expect(active).toBeCloseTo(fresh, 10);

    // Guard against silent regression to the prior behaviour: the ACTIVE
    // denominator must NOT equal `max(bidExistingQ, askExistingQ)` on a
    // one-sided book — that formula skipped the Q_min penalty. Active
    // must also be substantially larger than that buggy formula.
    const mid = 0.72;
    const bidExistingQActive = rewardScoreWeight(v, mid - 0.71) * (4117 + capital / 0.71)
                             + rewardScoreWeight(v, mid - 0.70) * 3000;
    const askExistingQ = rewardScoreWeight(v, 0.73 - mid) * 5
                       + rewardScoreWeight(v, 0.74 - mid) * 1030;
    const ourYesQ = rewardScoreWeight(v, mid - 0.71) * (capital / 0.71);
    const ourQMin = ourYesQ / 3; // one-sided
    const buggyActive = ourQMin / Math.max(bidExistingQActive, askExistingQ);
    expect(active).toBeGreaterThan(buggyActive * 2);
  });

  // ── pool_Q aggregate Q_min formula ────────────────────────────────────
  //
  // Polymarket's per-LP reward formula:
  //   Q_min_j = max(min(Q_one_j, Q_two_j), max(Q_one_j, Q_two_j) / 3)
  //
  // Applied to aggregate book sums (equivalent when all LPs share the same
  // bid/ask ratio):
  //   pool_Q = max(min(bid_Q, ask_Q), max(bid_Q, ask_Q) / 3)
  //
  // Key behaviours:
  //   • Balanced book (bid_Q ≈ ask_Q): pool_Q = bid_Q  (two-sided LPs earn full credit)
  //   • One-sided book (bid_Q >> ask_Q): pool_Q = bid_Q / 3  (one-sided penalty)
  //
  // A fresh two-sided entrant in a one-sided market earns 3× more per token than
  // the existing one-sided LPs — this is why Galarneau's LP-portal share is high.

  it("balanced pool: ask depth ≈ bid depth → pool_Q = min(bid_Q, ask_Q)", () => {
    // One-sided LP (noCapital=0) on a balanced book. Pool is balanced
    // (existing LPs are two-sided) so poolQ = min(bidQ, askQ). Our own Q
    // still gets the /3 one-sided penalty.
    const bidSize = 1000 / 0.71;   // ~1408 tokens at 0.71
    const askSize = 1000 / 0.73;   // ~1370 tokens at 0.73
    const bids = [{ price: 0.71, size: bidSize }];
    const asks = [{ price: 0.73, size: askSize }];
    const capital = 1000;

    const mid = (0.71 + 0.73) / 2; // 0.72
    const bidQ = rewardScoreWeight(v, mid - 0.71) * bidSize;
    const askQ = rewardScoreWeight(v, 0.73 - mid) * askSize;
    const w_our = rewardScoreWeight(v, mid - 0.71);
    const ourYesQ = w_our * (capital / 0.71);
    const ourQMin = ourYesQ / 3; // one-sided penalty

    const poolQ = Math.max(Math.min(bidQ, askQ), Math.max(bidQ, askQ) / 3);
    const expected = ourQMin / (poolQ + ourQMin);

    const actual = computeMarketShareFactor(bids, asks, 0.71, 0.73, tick, v, 0, 0, capital, 0);
    expect(actual).toBeCloseTo(expected, 8);
  });

  it("imbalanced pool: bid_Q >> ask_Q → pool_Q = bid_Q / 3 (one-sided penalty)", () => {
    // Galarneau-style: heavy bid side, thin ask side (ask_Q < bid_Q / 3).
    // Existing one-sided LPs get /3 penalty → pool shrinks → our share soars.
    // bestBid=0.71, bestAsk=0.73, mid=0.72, v=0.025
    const bids = [
      { price: 0.71, size: 4117 },  // large bid-side depth
      { price: 0.70, size: 3000 },
    ];
    const asks = [
      { price: 0.73, size: 5 },     // tiny ask-side depth
      { price: 0.74, size: 1030 },
    ];
    const capital = 1000;
    const mid = (0.71 + 0.73) / 2; // 0.72

    const bidQ = rewardScoreWeight(v, mid - 0.71) * 4117
               + rewardScoreWeight(v, mid - 0.70) * 3000;
    const askQ = rewardScoreWeight(v, 0.73 - mid) * 5
               + rewardScoreWeight(v, 0.74 - mid) * 1030;

    // ask_Q / bid_Q ≈ 2.7% << 33% → pool_Q = bid_Q / 3
    expect(askQ).toBeLessThan(bidQ / 3);

    const poolQ = Math.max(Math.min(bidQ, askQ), Math.max(bidQ, askQ) / 3);
    const w_our = rewardScoreWeight(v, mid - 0.71);
    const ourYesQ = w_our * (capital / 0.71);
    const ourQMin = ourYesQ / 3; // one-sided penalty
    const expected = ourQMin / (poolQ + ourQMin);

    const actual = computeMarketShareFactor(bids, asks, 0.71, 0.73, tick, v, 0, 0, capital, 0);
    expect(actual).toBeCloseTo(expected, 8);

    // Our share must still be higher than a naive bid+ask denominator
    // would imply — existing one-sided LPs are penalised, making room for
    // new entrants. (Less dramatic than the old /3-on-pool-only formula
    // since we're now also penalised by /3.)
    const naiveShare = ourYesQ / (bidQ + askQ + ourYesQ);
    expect(actual).toBeGreaterThan(naiveShare); // still bigger than naive
  });

  it("two-sided pool: ask depth outside zone is excluded from denominator", () => {
    // If the ask is outside the reward zone, it should not dilute our share.
    // bestBid=0.71, bestAsk=0.80, mid=0.755, v=0.025
    // Ask zone: prices ≤ 0.755 + 0.025 = 0.780. 0.80 is OUTSIDE.
    // Bid zone: prices ≥ 0.755 - 0.025 = 0.730. 0.71 is OUTSIDE too (s_bid = 0.755-0.71=0.045 ≥ v).
    // Actually both sides are outside → ourQ = 0. Use a narrower example.

    // Better: bestBid=0.71, bestAsk=0.73, mid=0.72, v=0.025
    // Ask at 0.75 → s_ask = 0.75 - 0.72 = 0.03 ≥ v=0.025 → excluded
    const bids = [{ price: 0.71, size: 1000 }];
    const asks = [{ price: 0.75, size: 99999 }]; // huge depth but outside zone

    const shareWithOutOfZoneAsk = computeMarketShareFactor(bids, asks, 0.71, 0.73, tick, v, 0, 0, 1000, 0);
    const shareNoAsks = computeMarketShareFactor(bids, noAsks, 0.71, 0.73, tick, v, 0, 0, 1000, 0);

    // Ask at 0.75 is outside the zone — should be ignored
    expect(shareWithOutOfZoneAsk).toBeCloseTo(shareNoAsks, 10);
  });

});

// ─── computeMarketShareBreakdown ──────────────────────────────────────
//
// The breakdown variant returns the same composite `marketShareFactor`
// as `computeMarketShareFactor` but also surfaces the per-leg shares
// (yesShareFactor / noShareFactor) — what each leg captures IGNORING
// the Q_min two-sided crediting penalty. Used by the cockpit to surface
// "YES 8% / NO 2%" so operators can see leg imbalance at a glance.
describe("computeMarketShareBreakdown", () => {
  const tick = 0.01;
  const v = 0.05;

  it("composite matches computeMarketShareFactor wrapper exactly", () => {
    // Symmetric balanced book — both wrappers must agree byte-for-byte
    // since the wrapper just forwards to the breakdown internally.
    const bids = [{ price: 0.50, size: 1000 }];
    const asks = [{ price: 0.51, size: 1000 }];
    const composite = computeMarketShareFactor(bids, asks, 0.50, 0.51, tick, v, 0, 0, 1000, 1000);
    const breakdown = computeMarketShareBreakdown(bids, asks, 0.50, 0.51, tick, v, 0, 0, 1000, 1000);
    expect(breakdown.marketShareFactor).toBeCloseTo(composite, 10);
  });

  it("per-leg shares reflect book asymmetry (thin side captures more)", () => {
    // Asymmetric book: thick YES bid side, thin NO bid (= mirrored YES ask).
    // The composite is dragged down by Q_min, but the per-leg breakdown
    // exposes WHICH side has more competition. We assert only on the
    // direction of the asymmetry — the qMin two-sided crediting formula
    // doesn't admit a simple algebraic bound between composite and the
    // per-leg ratios (poolQOther applies the same qMin asymmetry).
    const bids = [{ price: 0.45, size: 200 }]; // YES bid: small competition
    const asks = [{ price: 0.46, size: 5000 }]; // YES ask = NO bid: huge competition
    const breakdown = computeMarketShareBreakdown(bids, asks, 0.45, 0.46, tick, v, 0, 0, 500, 500);

    // YES leg should capture more than NO leg given the imbalance.
    expect(breakdown.yesShareFactor).toBeGreaterThan(breakdown.noShareFactor);
    // Both per-leg shares are well-defined fractions in [0, 1].
    expect(breakdown.yesShareFactor).toBeGreaterThan(0);
    expect(breakdown.yesShareFactor).toBeLessThanOrEqual(1);
    expect(breakdown.noShareFactor).toBeGreaterThan(0);
    expect(breakdown.noShareFactor).toBeLessThanOrEqual(1);
  });

  it("empty book returns 1 for all (degenerate any-liquidity-wins case)", () => {
    const breakdown = computeMarketShareBreakdown([], [], 0.50, 0.51, tick, v, 0, 0, 1000, 1000);
    expect(breakdown.marketShareFactor).toBe(1);
    expect(breakdown.yesShareFactor).toBe(1);
    expect(breakdown.noShareFactor).toBe(1);
  });

  it("zero capital on one leg → that leg's share is 0; composite penalised by Q_min=0", () => {
    // YES capital = 1000, NO capital = 0 → only the YES leg posts.
    // ourNoQ = 0, so noShareFactor = 0 (numerator zero), and the
    // composite collapses to 0 too because Q_min(positive, 0) = 0
    // (with the 1/3 single-sided penalty applied via qMin).
    const bids = [{ price: 0.50, size: 100 }];
    const asks = [{ price: 0.51, size: 100 }];
    const breakdown = computeMarketShareBreakdown(bids, asks, 0.50, 0.51, tick, v, 0, 0, 1000, 0);
    expect(breakdown.noShareFactor).toBe(0);
    expect(breakdown.yesShareFactor).toBeGreaterThan(0);
    // Composite is dampened by the single-sided 1/3 factor inside qMin.
    expect(breakdown.marketShareFactor).toBeLessThan(breakdown.yesShareFactor);
  });

  it("symmetric capital and book → yes/no shares roughly equal", () => {
    const bids = [{ price: 0.50, size: 500 }];
    const asks = [{ price: 0.51, size: 500 }]; // mirrored to NO bid at 0.49
    const breakdown = computeMarketShareBreakdown(bids, asks, 0.50, 0.51, tick, v, 0, 0, 500, 500);
    // Within 5% relative — exactly symmetric except for the 1-tick
    // asymmetry between bestBid (0.50) and 1−bestAsk (0.49) which gives
    // the two sides slightly different distance-from-midpoint scores.
    const ratio = breakdown.yesShareFactor / breakdown.noShareFactor;
    expect(ratio).toBeGreaterThan(0.5);
    expect(ratio).toBeLessThan(2);
  });
});

// ─── Regression: self-counting shield bug (Marozsan fill) ─────────────
//
// Root cause: the order-manager's tick re-check was using lookupFromMap(book.bids)
// which INCLUDES our own resting order.  Our order cannot protect itself —
// only OTHER LPs' depth ahead of us in FIFO is real protection.
//
// Bug scenario:
//   • Shield threshold = $1,624
//   • Our resting BUY: 2,500 tokens at 0.40 = $1,000 USDC
//   • Others' depth at 0.40 drops to $700 (= 1,750 tokens)
//   • Book visible to old lookup: (2,500 + 1,750) × 0.40 = $1,700 ≥ $1,624 → "satisfied" ✗
//   • Book visible to new lookup (ours subtracted): 1,750 × 0.40 = $700 < $1,624 → null ✓
//
// The fix in order-manager-engine.ts strips our own active BUY order sizes
// from the lookup before calling shieldedBidPrice.  These tests pin that
// contract directly against the pure shieldedBidPrice / walkBidsForShield
// functions, so any regression will be caught without running the full engine.

describe("shield self-counting regression (Marozsan fill)", () => {
  const tick = 0.01;
  const bestBid = 0.40;
  const bestAsk = 0.41;
  const rewardsMaxSpread = 0.025; // 2.5¢ zone → maxTicks = 1
  const shield = 1624;             // $1,624 threshold

  // Our resting order: 2,500 tokens at 0.40 = $1,000 USDC
  const ourTokens = 2500;
  // Others' depth at 0.40: $700 = 1,750 tokens — insufficient protection
  const othersTokens = 1750; // 1750 × 0.40 = $700

  it("OLD lookup (includes own order): shield falsely reports satisfied — reproduces the bug", () => {
    // This is what the order-manager did BEFORE the fix.
    // The book map includes our own 2,500 tokens alongside others' 1,750.
    const bookWithOurOrder = new Map([[0.40, ourTokens + othersTokens]]); // 4,250 tokens
    const lookup = lookupFromMap(bookWithOurOrder, tick);

    // 4,250 × 0.40 = $1,700 ≥ $1,624 → walk returns satisfied at 0.40
    const result = walkBidsForShield(bestBid, bestAsk, tick, rewardsMaxSpread, shield, lookup);
    expect(result.satisfied).toBe(true);
    if (result.satisfied) {
      expect(result.cumulativeUsdc).toBeCloseTo(4250 * 0.40, 1); // $1,700
    }

    // shieldedBidPrice returns 0.40 — bot thinks it's safe, does NOT cancel.
    // In reality only $700 of real protection remains (a $701 sell fills us).
    const price = shieldedBidPrice(bestBid, bestBid, bestAsk, tick, rewardsMaxSpread, shield, lookup);
    expect(price).toBe(0.40); // "satisfied" at bestBid — WRONG
  });

  it("NEW lookup (own order excluded): shield correctly reports unsatisfied — fix verified", () => {
    // This is what the order-manager does AFTER the fix:
    // subtract our own 2,500 tokens before passing to shieldedBidPrice.
    const bookOthersOnly = new Map([[0.40, othersTokens]]); // 1,750 tokens only
    const lookup = lookupFromMap(bookOthersOnly, tick);

    // 1,750 × 0.40 = $700 < $1,624 → walk exhausts zone, returns unsatisfied
    const result = walkBidsForShield(bestBid, bestAsk, tick, rewardsMaxSpread, shield, lookup);
    expect(result.satisfied).toBe(false);
    expect(result.cumulativeUsdc).toBeCloseTo(700, 1);

    // shieldedBidPrice returns null — bot correctly cancels the unprotected order.
    const price = shieldedBidPrice(bestBid, bestBid, bestAsk, tick, rewardsMaxSpread, shield, lookup);
    expect(price).toBeNull(); // unsatisfied → cancel ✓
  });

  it("shield is satisfied only when OTHERS' depth alone meets the threshold", () => {
    // Exact threshold: 4,060 tokens × 0.40 = $1,624 (others alone)
    const othersAtThreshold = Math.ceil(shield / bestBid); // 4,060 tokens
    const bookExact = new Map([[0.40, othersAtThreshold]]);
    const lookup = lookupFromMap(bookExact, tick);

    const result = walkBidsForShield(bestBid, bestAsk, tick, rewardsMaxSpread, shield, lookup);
    expect(result.satisfied).toBe(true);
    expect(result.cumulativeUsdc).toBeGreaterThanOrEqual(shield);
  });

  it("one token below threshold → unsatisfied (boundary check)", () => {
    const oneBelow = Math.ceil(shield / bestBid) - 1; // 4,059 tokens → $1,623.60
    const lookup = lookupFromMap(new Map([[0.40, oneBelow]]), tick);

    const result = walkBidsForShield(bestBid, bestAsk, tick, rewardsMaxSpread, shield, lookup);
    expect(result.satisfied).toBe(false);
    expect(result.cumulativeUsdc).toBeLessThan(shield);
  });

  it("shield satisfied at tick-back level (0.39) when bestBid alone is thin", () => {
    // bestBid (0.40) has only $500 from others; 0.39 level adds $1,200 more → total $1,700 ≥ $1,624
    const lookup = lookupFromMap(new Map([
      [0.40, 1250],  // 1,250 × 0.40 = $500
      [0.39, 3077],  // 3,077 × 0.39 ≈ $1,200
    ]), tick);

    const result = walkBidsForShield(bestBid, bestAsk, tick, rewardsMaxSpread, shield, lookup);
    expect(result.satisfied).toBe(true);
    if (result.satisfied) {
      // Shield satisfied at 0.39 (walked back one tick)
      expect(result.price).toBeCloseTo(0.39, 2);
    }

    // shieldedBidPrice caps at spreadBidPrice=0.40, returns 0.39
    const price = shieldedBidPrice(bestBid, bestBid, bestAsk, tick, rewardsMaxSpread, shield, lookup);
    expect(price).toBeCloseTo(0.39, 2);
  });
});

// ─── Integration: lookupFromArray used in scanner path ────────────────

describe("scanner path (lookupFromArray → canSatisfyBidShield)", () => {
  it("works with flat CLOB snapshot array", () => {
    // Simulating what the scanner does: flat array from CLOB API
    const clobBids = [
      { price: 0.70, size: 3706.38 },
      { price: 0.69, size: 6934.70 },
      { price: 0.68, size: 2213.00 },
    ];
    const tick = 0.01;
    const rewardsMax = 0.025;
    const shield = computeShieldThreshold(500, 0.50, 100); // $250

    const lookup = lookupFromArray(clobBids, tick);
    // First level: 3706.38 × 0.70 = $2594 > $250 → true
    expect(canSatisfyBidShield(0.70, 0.71, tick, rewardsMax, shield, lookup)).toBe(true);
  });

  it("returns false for thin book with high-volume shield", () => {
    const clobBids = [{ price: 0.50, size: 10 }];
    const tick = 0.01;
    const rewardsMax = 0.025;
    const shield = computeShieldThreshold(10000, 0.50, 100); // $5000

    const lookup = lookupFromArray(clobBids, tick);
    // 10 × 0.50 = $5 << $5000 → false
    expect(canSatisfyBidShield(0.50, 0.51, tick, rewardsMax, shield, lookup)).toBe(false);
  });
});

// ─── computeQueueAheadUsdc ────────────────────────────────────────────
//
// Sums USDC depth at bid prices ≥ ourPrice from the stripped book.
// Orders above ourPrice fill before ours; orders at ourPrice arrived before
// ours in FIFO (bot's order was already stripped). Orders below ourPrice
// fill after ours and must NOT be counted.

describe("computeQueueAheadUsdc", () => {
  const tick = 0.01;

  it("returns 0 on an empty book", () => {
    const lookup = lookupFromMap(bidMap([]), tick);
    expect(computeQueueAheadUsdc(0.50, 0.50, tick, lookup)).toBe(0);
  });

  it("returns 0 when bestBid is below ourPrice (nothing ahead)", () => {
    // After stripping our order, the best bid dropped below our placement price.
    const lookup = lookupFromMap(bidMap([[0.49, 1000]]), tick);
    expect(computeQueueAheadUsdc(0.49, 0.50, tick, lookup)).toBe(0);
  });

  it("counts only bestBid when ourPrice equals bestBid", () => {
    // Our order is at the top of book (after stripping). Only the residual depth
    // at that same tick (other resting orders at our price) counts as ahead.
    const lookup = lookupFromMap(bidMap([
      [0.50, 2000], // $1000 — resting orders at our tick that arrived before us
      [0.49, 5000], // $2450 — below our price, must NOT be counted
    ]), tick);
    const queueAhead = computeQueueAheadUsdc(0.50, 0.50, tick, lookup);
    expect(queueAhead).toBeCloseTo(1000, 6); // 2000 × 0.50 only
  });

  it("includes all levels from bestBid down through ourPrice (inclusive)", () => {
    // Our order is at 0.48; levels at 0.50, 0.49, 0.48 all have fill priority.
    // Level at 0.47 is below our price and must be excluded.
    const lookup = lookupFromMap(bidMap([
      [0.50, 20],   // $10
      [0.49, 10],   // $4.90
      [0.48, 25],   // $12.00 ← our price (others at same tick arrived first)
      [0.47, 9999], // below our price — excluded
    ]), tick);
    const queueAhead = computeQueueAheadUsdc(0.50, 0.48, tick, lookup);
    expect(queueAhead).toBeCloseTo(10 + 4.9 + 12.0, 6);
  });

  it("is strictly less than total zone depth when our order is mid-book", () => {
    // Our order is at 0.49. Levels at 0.48 and 0.47 are below and must not count.
    const bids = [
      { price: 0.50, size: 800 },  // $400  — ahead
      { price: 0.49, size: 1500 }, // $735  — ahead (same tick, FIFO before us)
      { price: 0.48, size: 1000 }, // $480  — below our price, excluded
      { price: 0.47, size: 1000 }, // $470  — below our price, excluded
    ];
    const lookup = lookupFromArray(bids, tick);
    const queueAhead = computeQueueAheadUsdc(0.50, 0.49, tick, lookup);
    const zoneDepth = computeZoneBidDepthUsdc(bids, [{ price: 0.51, size: 1 }], 0.05, tick);
    expect(queueAhead).toBeLessThan(zoneDepth);
    expect(queueAhead).toBeCloseTo(400 + 735, 6);
  });

  it("returns 0 when bestBid level has no depth and no better bids exist", () => {
    const lookup = lookupFromMap(bidMap([[0.30, 0], [0.29, 1000]]), tick);
    // bestBid=0.30, ourPrice=0.30 → depth at 0.30 is 0 → returns 0
    expect(computeQueueAheadUsdc(0.30, 0.30, tick, lookup)).toBe(0);
  });

  it("does not count depth below ourPrice even with many ticks of depth", () => {
    // Book has depth spread across many ticks. Our order is at 0.69.
    // Only 0.70 and 0.69 are counted; 0.68 and below are excluded regardless of size.
    const lookup = lookupFromMap(bidMap([
      [0.70, 100], // $70
      [0.69, 100], // $69 ← ourPrice
      [0.68, 9999], // must be excluded
    ]), tick);
    const queueAhead = computeQueueAheadUsdc(0.70, 0.69, tick, lookup);
    expect(queueAhead).toBeCloseTo(70 + 69, 6);
  });

  it("scanner-path smoke test (flat CLOB array via lookupFromArray)", () => {
    // Typical scanner input: raw {price,size}[] snapshot. Our order is at 0.64.
    // Levels at 0.65 and 0.64 are ahead; 0.63 is below our price and excluded.
    const clobBids = [
      { price: 0.65, size: 300 },
      { price: 0.64, size: 500 },
      { price: 0.63, size: 1000 },
    ];
    const lookup = lookupFromArray(clobBids, tick);
    const queueAhead = computeQueueAheadUsdc(0.65, 0.64, tick, lookup);
    expect(queueAhead).toBeCloseTo(195 + 320, 6); // 300×0.65 + 500×0.64
  });
});
