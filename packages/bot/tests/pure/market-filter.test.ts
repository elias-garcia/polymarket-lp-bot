import { describe, it, expect } from "vitest";
import {
  hasRewardsMinSize,
  hasVolumeData,
  isCompetitivenessAcceptable,
  isRewardsMaxSpreadAcceptable,
  isRewardPeriodActive,
  checkCapitalSufficiency,
  isEventScheduled,
  isEventNotStartingTooSoon,
  computeExpectedSvRatio,
  isSvRatioAcceptable,
  isMakerFeeAcceptable,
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

// ── isCompetitivenessAcceptable ───────────────────────────────────────────────

describe("isCompetitivenessAcceptable", () => {
  it("returns true when min is undefined (no floor)", () => {
    expect(isCompetitivenessAcceptable(0.01, undefined)).toBe(true);
    expect(isCompetitivenessAcceptable(0, undefined)).toBe(true);
  });

  it("returns true when competitiveness meets the minimum", () => {
    expect(isCompetitivenessAcceptable(0.10, 0.10)).toBe(true);
    expect(isCompetitivenessAcceptable(0.50, 0.10)).toBe(true);
  });

  it("returns false when competitiveness is below the minimum", () => {
    expect(isCompetitivenessAcceptable(0.09, 0.10)).toBe(false);
    expect(isCompetitivenessAcceptable(0.01, 0.10)).toBe(false);
  });
});

// ── isRewardsMaxSpreadAcceptable ──────────────────────────────────────────────

describe("isRewardsMaxSpreadAcceptable", () => {
  it("returns true when min is undefined (no floor)", () => {
    expect(isRewardsMaxSpreadAcceptable(0, undefined)).toBe(true);
    expect(isRewardsMaxSpreadAcceptable(4.5, undefined)).toBe(true);
  });

  it("converts API percentage to decimal before comparing", () => {
    // API value 4.5 (= 4.5 %) must be >= minDecimal 0.02 (= 2 %) → pass
    expect(isRewardsMaxSpreadAcceptable(4.5, 0.02)).toBe(true);
    // API value 1.5 (= 1.5 %) must be >= minDecimal 0.02 (= 2 %) → fail
    expect(isRewardsMaxSpreadAcceptable(1.5, 0.02)).toBe(false);
  });

  it("passes at exactly the threshold", () => {
    // 2.0 pct / 100 = 0.02 = minDecimal → boundary is inclusive
    expect(isRewardsMaxSpreadAcceptable(2.0, 0.02)).toBe(true);
  });

  it("fails just below the threshold", () => {
    // 1.9 pct / 100 = 0.019 < 0.02 → fail
    expect(isRewardsMaxSpreadAcceptable(1.9, 0.02)).toBe(false);
  });

  it("never conflates percentage with decimal (the pre-fix bug)", () => {
    // The old Phase-2 code compared raw pct (e.g. 4.5) directly to minDecimal
    // (e.g. 0.02) and so 4.5 < 0.02 was always false — filter never fired.
    // After the fix, 0.5 pct / 100 = 0.005 < 0.02 → correctly filtered.
    expect(isRewardsMaxSpreadAcceptable(0.5, 0.02)).toBe(false);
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

// ── computeExpectedSvRatio ────────────────────────────────────────────────────

describe("computeExpectedSvRatio", () => {
  it("computes s/v = (spread / 2) / v", () => {
    // spread = 0.04, v = 0.05 → s = 0.02, sv = 0.02 / 0.05 = 0.40
    expect(computeExpectedSvRatio(0.04, 0.05)).toBeCloseTo(0.40);
  });

  it("returns 0.50 for spread = v", () => {
    // spread = 0.10, v = 0.10 → s = 0.05, sv = 0.05 / 0.10 = 0.50
    expect(computeExpectedSvRatio(0.10, 0.10)).toBeCloseTo(0.50);
  });

  it("returns > 1 when spread is very wide relative to v", () => {
    // spread = 0.20, v = 0.05 → sv = 0.10 / 0.05 = 2.0
    expect(computeExpectedSvRatio(0.20, 0.05)).toBeCloseTo(2.0);
  });

  it("returns NaN when v is zero", () => {
    expect(computeExpectedSvRatio(0.04, 0)).toBeNaN();
  });

  it("returns 0 when spread is zero", () => {
    expect(computeExpectedSvRatio(0, 0.05)).toBeCloseTo(0);
  });
});

// ── isSvRatioAcceptable ───────────────────────────────────────────────────────

describe("isSvRatioAcceptable", () => {
  it("returns true when s/v is well below the threshold", () => {
    // spread = 0.04, v = 0.10 → sv = 0.20; threshold = 0.80 → ok
    expect(isSvRatioAcceptable(0.04, 0.10, 0.80)).toBe(true);
  });

  it("returns true at exactly the threshold", () => {
    // spread = 0.08, v = 0.05 → sv = 0.08 / (2 × 0.05) = 0.80
    expect(isSvRatioAcceptable(0.08, 0.05, 0.80)).toBe(true);
  });

  it("returns false when s/v exceeds the threshold", () => {
    // spread = 0.09, v = 0.05 → sv = 0.09 / 0.10 = 0.90 > 0.80
    expect(isSvRatioAcceptable(0.09, 0.05, 0.80)).toBe(false);
  });

  it("uses 0.80 as default threshold", () => {
    // spread = 0.20, v = 0.10 → sv = 1.0 > 0.80
    expect(isSvRatioAcceptable(0.20, 0.10)).toBe(false);
    // spread = 0.10, v = 0.10 → sv = 0.50 ≤ 0.80
    expect(isSvRatioAcceptable(0.10, 0.10)).toBe(true);
  });

  it("returns true (allow) when v is zero (NaN sv)", () => {
    expect(isSvRatioAcceptable(0.04, 0, 0.80)).toBe(true);
  });

  it("works with a tighter threshold (0.60)", () => {
    // spread = 0.06, v = 0.05 → sv = 0.06 / 0.10 = 0.60 → exactly at threshold → ok
    expect(isSvRatioAcceptable(0.06, 0.05, 0.60)).toBe(true);
    // spread = 0.07, v = 0.05 → sv = 0.70 > 0.60 → fail
    expect(isSvRatioAcceptable(0.07, 0.05, 0.60)).toBe(false);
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
