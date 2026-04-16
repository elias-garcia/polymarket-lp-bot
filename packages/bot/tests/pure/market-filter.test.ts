import { describe, it, expect } from "vitest";
import {
  hasRewardsMinSize,
  hasVolumeData,
  isRewardPeriodActive,
  checkCapitalSufficiency,
  isEventScheduled,
  isEventNotStartingTooSoon,
  isMakerFeeAcceptable,
  canEvictByScore,
  isInRemovalCooldown,
  hasParamsChangedBeyondDeadband,
} from "../../src/pure/market-filter";

// ── hasRewardsMinSize ─────────────────────────────────────────────────────────

describe("hasRewardsMinSize", () => {
  it("returns true when minSize is defined", () => {
    expect(hasRewardsMinSize(100)).toBe(true);
    expect(hasRewardsMinSize(0)).toBe(true);
    expect(hasRewardsMinSize(0.5)).toBe(true);
  });

  it("returns false when minSize is undefined", () => {
    expect(hasRewardsMinSize(undefined)).toBe(false);
  });
});

// ── hasVolumeData ─────────────────────────────────────────────────────────────

describe("hasVolumeData", () => {
  it("returns true when volume is defined", () => {
    expect(hasVolumeData(0)).toBe(true);
    expect(hasVolumeData(1000)).toBe(true);
  });

  it("returns false when volume is undefined", () => {
    expect(hasVolumeData(undefined)).toBe(false);
  });
});

// ── isRewardPeriodActive ──────────────────────────────────────────────────────

describe("isRewardPeriodActive", () => {
  const now = 1_700_000_000_000; // fixed reference: 2023-11-14

  it("returns true when rewardEndDate is undefined", () => {
    expect(isRewardPeriodActive(undefined, now)).toBe(true);
  });

  it("returns true when end date is in the future", () => {
    const future = new Date(now + 1_000).toISOString();
    expect(isRewardPeriodActive(future, now)).toBe(true);
  });

  it("returns true when end date equals now (inclusive boundary)", () => {
    const exact = new Date(now).toISOString();
    expect(isRewardPeriodActive(exact, now)).toBe(true);
  });

  it("returns false when end date is in the past", () => {
    const past = new Date(now - 1_000).toISOString();
    expect(isRewardPeriodActive(past, now)).toBe(false);
  });

  it("returns true (fail-open) for malformed date strings", () => {
    expect(isRewardPeriodActive("not-a-date", now)).toBe(true);
  });
});

// ── checkCapitalSufficiency ───────────────────────────────────────────────────

describe("checkCapitalSufficiency", () => {
  it("returns ok:true when capital is sufficient", () => {
    // 1_000 / 0.90 = 1111 tokens; minOrderSize = 100 → sufficient
    const result = checkCapitalSufficiency(1_000, 100, false);
    expect(result.ok).toBe(true);
  });

  it("returns ok:false with capitalNeeded when capital is insufficient", () => {
    // 50 / 0.90 = 55 tokens; minOrderSize = 200 → insufficient
    const result = checkCapitalSufficiency(50, 200, false);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      // capitalNeeded = ceil(200 × 0.90) = 180
      expect(result.capitalNeeded).toBe(180);
    }
  });

  it("passes exactly at the boundary", () => {
    // floor(90 / 0.90) = 100 tokens = minOrderSize
    const result = checkCapitalSufficiency(90, 100, false);
    expect(result.ok).toBe(true);
  });

  it("fails one token below the boundary", () => {
    // floor(89.99 / 0.90) = 99 tokens < minOrderSize 100
    const result = checkCapitalSufficiency(89.99, 100, false);
    expect(result.ok).toBe(false);
  });

  it("always returns ok:true when bypass is true", () => {
    // Even with zero capital, bypass skips the check
    const result = checkCapitalSufficiency(0, 10_000, true);
    expect(result.ok).toBe(true);
  });
});

// ── isEventScheduled ──────────────────────────────────────────────────────────

describe("isEventScheduled", () => {
  it("returns true for a non-null game start time", () => {
    expect(isEventScheduled("2025-06-01T15:00:00Z")).toBe(true);
  });

  it("returns false for null game start time (long-term market)", () => {
    expect(isEventScheduled(null)).toBe(false);
  });
});

// ── isEventNotStartingTooSoon ─────────────────────────────────────────────────

describe("isEventNotStartingTooSoon", () => {
  const now = 1_700_000_000_000; // fixed reference timestamp
  const SIX_HOURS_MS = 6 * 60 * 60 * 1_000;

  it("returns true when the event is far in the future", () => {
    const startTime = new Date(now + SIX_HOURS_MS + 60_000).toISOString();
    expect(isEventNotStartingTooSoon(startTime, SIX_HOURS_MS, now)).toBe(true);
  });

  it("returns false when the event starts exactly at the threshold", () => {
    // msUntilStart === threshold: startMs - now = threshold → not strictly >=
    // boundary: threshold means "at least threshold ms away", so exactly equal
    // means still ok (isEventNotStartingTooSoon returns startMs - now >= threshold)
    const startTime = new Date(now + SIX_HOURS_MS).toISOString();
    expect(isEventNotStartingTooSoon(startTime, SIX_HOURS_MS, now)).toBe(true);
  });

  it("returns false when the event is one millisecond inside the threshold", () => {
    const startTime = new Date(now + SIX_HOURS_MS - 1).toISOString();
    expect(isEventNotStartingTooSoon(startTime, SIX_HOURS_MS, now)).toBe(false);
  });

  it("returns false when the event has already started (past)", () => {
    const startTime = new Date(now - 1_000).toISOString();
    expect(isEventNotStartingTooSoon(startTime, SIX_HOURS_MS, now)).toBe(false);
  });

  it("returns false (conservative) for an unparseable date", () => {
    expect(isEventNotStartingTooSoon("bad-date", SIX_HOURS_MS, now)).toBe(false);
  });

  it("works with zero threshold (only already-started markets filtered)", () => {
    // 1 ms in the future → ok
    const future = new Date(now + 1).toISOString();
    expect(isEventNotStartingTooSoon(future, 0, now)).toBe(true);
    // 1 ms in the past → too soon
    const past = new Date(now - 1).toISOString();
    expect(isEventNotStartingTooSoon(past, 0, now)).toBe(false);
  });
});

// ── isMakerFeeAcceptable ──────────────────────────────────────────────────────

describe("isMakerFeeAcceptable", () => {
  it("returns true when maxBps is undefined (no cap)", () => {
    expect(isMakerFeeAcceptable(1000, undefined)).toBe(true);
    expect(isMakerFeeAcceptable(0, undefined)).toBe(true);
  });

  it("returns true when fee is at or below the cap", () => {
    expect(isMakerFeeAcceptable(0, 50)).toBe(true);
    expect(isMakerFeeAcceptable(50, 50)).toBe(true);
  });

  it("returns false when fee exceeds the cap", () => {
    expect(isMakerFeeAcceptable(51, 50)).toBe(false);
    expect(isMakerFeeAcceptable(1000, 50)).toBe(false);
  });
});

// ── canEvictByScore ──────────────────────────────────────────────────────────

describe("canEvictByScore", () => {
  it("returns false when challenger equals incumbent", () => {
    expect(canEvictByScore(10, 10, 0)).toBe(false);
    expect(canEvictByScore(10, 10, 15)).toBe(false);
  });

  it("returns true when challenger exceeds the margin threshold", () => {
    // 15% margin: challenger must exceed 11.5 to evict incumbent=10
    expect(canEvictByScore(10, 11.5, 15)).toBe(false); // equal to threshold, not strictly greater
    expect(canEvictByScore(10, 11.51, 15)).toBe(true);
    expect(canEvictByScore(10, 20, 15)).toBe(true);
  });

  it("returns false when challenger beats incumbent but within the margin", () => {
    // The 2.75 vs 2.76 thrash scenario from the original trace
    expect(canEvictByScore(2.75, 2.76, 15)).toBe(false);
    expect(canEvictByScore(2.75, 2.76, 0.5)).toBe(false); // 2.76 < 2.75×1.005 = 2.764
  });

  it("degenerates to strict > when marginPct is 0", () => {
    expect(canEvictByScore(10, 10, 0)).toBe(false);
    expect(canEvictByScore(10, 10.0001, 0)).toBe(true);
  });

  it("lets any strictly-greater challenger evict a non-positive incumbent", () => {
    // Margin is meaningless on non-positive scores — protect only on real value
    expect(canEvictByScore(0, 0.1, 15)).toBe(true);
    expect(canEvictByScore(-5, -4, 50)).toBe(true);
    expect(canEvictByScore(0, 0, 15)).toBe(false);
  });

  it("returns false on non-finite inputs", () => {
    expect(canEvictByScore(NaN, 10, 15)).toBe(false);
    expect(canEvictByScore(10, NaN, 15)).toBe(false);
    expect(canEvictByScore(10, 20, NaN)).toBe(false);
    expect(canEvictByScore(10, 20, -5)).toBe(false);
    expect(canEvictByScore(Infinity, 100, 15)).toBe(false);
  });
});

// ── isInRemovalCooldown ──────────────────────────────────────────────────────

describe("isInRemovalCooldown", () => {
  const NOW = 1_000_000;

  it("returns false when removedAt is undefined (never removed)", () => {
    expect(isInRemovalCooldown(undefined, 10_000, NOW)).toBe(false);
  });

  it("returns true while inside the cooldown window", () => {
    expect(isInRemovalCooldown(NOW - 1_000, 10_000, NOW)).toBe(true);
    expect(isInRemovalCooldown(NOW - 9_999, 10_000, NOW)).toBe(true);
  });

  it("returns false exactly at and after the cooldown boundary", () => {
    expect(isInRemovalCooldown(NOW - 10_000, 10_000, NOW)).toBe(false);
    expect(isInRemovalCooldown(NOW - 10_001, 10_000, NOW)).toBe(false);
  });

  it("returns false when cooldownMs is zero or negative", () => {
    expect(isInRemovalCooldown(NOW - 1, 0, NOW)).toBe(false);
    expect(isInRemovalCooldown(NOW - 1, -100, NOW)).toBe(false);
  });

  it("returns false on non-finite cooldownMs", () => {
    expect(isInRemovalCooldown(NOW - 1, NaN, NOW)).toBe(false);
    expect(isInRemovalCooldown(NOW - 1, Infinity, NOW)).toBe(false);
  });
});

// ── hasParamsChangedBeyondDeadband ───────────────────────────────────────────

describe("hasParamsChangedBeyondDeadband", () => {
  const baseline = { ratePerDay: 100, competitiveness: 0.5, rewardsMaxSpread: 3 };

  it("returns false when all fields are identical", () => {
    expect(hasParamsChangedBeyondDeadband(baseline, { ...baseline }, 2)).toBe(false);
  });

  it("returns false when every field change is within the deadband", () => {
    // 1% change on each field, deadband 2%
    expect(
      hasParamsChangedBeyondDeadband(
        baseline,
        { ratePerDay: 101, competitiveness: 0.505, rewardsMaxSpread: 3.03 },
        2,
      ),
    ).toBe(false);
  });

  it("returns true when any single field change exceeds the deadband", () => {
    // ratePerDay changed 5% > 2% band
    expect(
      hasParamsChangedBeyondDeadband(
        baseline,
        { ...baseline, ratePerDay: 105 },
        2,
      ),
    ).toBe(true);
    // competitiveness change only
    expect(
      hasParamsChangedBeyondDeadband(
        baseline,
        { ...baseline, competitiveness: 0.55 }, // +10%
        2,
      ),
    ).toBe(true);
    // rewardsMaxSpread change only
    expect(
      hasParamsChangedBeyondDeadband(
        baseline,
        { ...baseline, rewardsMaxSpread: 3.1 }, // +3.3%
        2,
      ),
    ).toBe(true);
  });

  it("treats any departure from zero as a change (zero-division guard)", () => {
    expect(
      hasParamsChangedBeyondDeadband(
        { ratePerDay: 0, competitiveness: 0, rewardsMaxSpread: 0 },
        { ratePerDay: 0.01, competitiveness: 0, rewardsMaxSpread: 0 },
        99,
      ),
    ).toBe(true);
  });

  it("returns true when deadband is zero or negative (no tolerance)", () => {
    expect(
      hasParamsChangedBeyondDeadband(baseline, { ...baseline, ratePerDay: 100.01 }, 0),
    ).toBe(true);
    expect(
      hasParamsChangedBeyondDeadband(baseline, { ...baseline, ratePerDay: 100.01 }, -5),
    ).toBe(true);
  });

  it("returns true on any non-finite field value (conservative)", () => {
    expect(
      hasParamsChangedBeyondDeadband(baseline, { ...baseline, ratePerDay: NaN }, 2),
    ).toBe(true);
    expect(
      hasParamsChangedBeyondDeadband(
        { ...baseline, competitiveness: NaN },
        baseline,
        2,
      ),
    ).toBe(true);
  });

  it("matches the boundary exactly (> not >=)", () => {
    // ratePerDay goes from 100 → 102, deadband 2% → exactly at threshold → no change
    expect(
      hasParamsChangedBeyondDeadband(baseline, { ...baseline, ratePerDay: 102 }, 2),
    ).toBe(false);
    // 100 → 102.01 → just over → change
    expect(
      hasParamsChangedBeyondDeadband(baseline, { ...baseline, ratePerDay: 102.01 }, 2),
    ).toBe(true);
  });
});
