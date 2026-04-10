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
    // spread = 1 tick, maxSpread = 2.5 ticks → slackTicks2x = 2*2.5 - 1 = 4 → floor(4/2) = 2
    expect(rewardsBoundaryTicks(0.70, 0.71, 0.01, 0.025)).toBe(2);
  });

  it("handles the tennis book example (bestBid=0.70, bestAsk=0.71, 2.5% zone)", () => {
    expect(rewardsBoundaryTicks(0.70, 0.71, 0.01, 0.025)).toBe(2);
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
    // maxTicks = 2 → walks 0.70, 0.69, 0.68 (3 levels: i=0,1,2)
    // Put huge depth at 0.67 (outside zone)
    const lookup = lookupFromMap(
      bidMap([[0.70, 1], [0.69, 1], [0.68, 1], [0.67, 999999]]),
      tick,
    );
    const result = walkBidsForShield(0.70, 0.71, tick, rewardsMax, 500, lookup);
    expect(result.satisfied).toBe(false);
    // Should only accumulate 0.70 + 0.69 + 0.68 = ~$2.07
    expect(result.cumulativeUsdc).toBeCloseTo(0.70 + 0.69 + 0.68, 2);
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
    // maxTicks = 2 → walks 0.71, 0.72, 0.73
    const lookup = lookupFromMap(askMap([[0.71, 1], [0.72, 1], [0.73, 1]]), tick);
    const result = walkAsksForShield(0.70, 0.71, tick, rewardsMax, 9999, lookup);
    expect(result.price).toBe(0.73);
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
    // But this is a low-price market (bestBid=0.20), 2.5% rewards zone
    // maxTicks = floor((0.025 - 0.005) / 0.01) = 2
    // 0.20: 5281 tokens × 0.20 = $1056 (not enough)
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
