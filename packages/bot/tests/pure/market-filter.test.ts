import { describe, it, expect } from "vitest";
import {
  hasRewardsMinSize,
  hasVolumeData,
  isRewardPeriodActive,
  checkCapitalSufficiency,
  isEventScheduled,
  isEventNotStartingTooSoon,
  resolveMarketDeadline,
  canEvictByScore,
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
  it("returns true for a non-null deadline", () => {
    expect(isEventScheduled("2025-06-01T15:00:00Z")).toBe(true);
  });

  it("returns false for null deadline (long-term market with neither field)", () => {
    expect(isEventScheduled(null)).toBe(false);
  });
});

// ── resolveMarketDeadline ─────────────────────────────────────────────────────
//
// Match markets carry only `gameStartTime` (kickoff). Tournament/season-winner
// markets carry only `endDateIso` (resolution date). Some markets carry both —
// in that case we use whichever is sooner because the bot needs to time-box
// exposure to the EARLIEST exit signal where adverse-information risk peaks.
describe("resolveMarketDeadline", () => {
  const earlier = "2026-05-01T15:00:00Z";
  const later = "2026-09-30T00:00:00Z";

  it("returns gameStartTime when only it is set (match market)", () => {
    expect(resolveMarketDeadline(earlier, null)).toBe(earlier);
  });

  it("returns endDateIso when only it is set (tournament/season-winner market)", () => {
    expect(resolveMarketDeadline(null, later)).toBe(later);
  });

  it("returns whichever is sooner when both are set", () => {
    expect(resolveMarketDeadline(earlier, later)).toBe(earlier);
    expect(resolveMarketDeadline(later, earlier)).toBe(earlier);
  });

  it("returns null when neither field is set (long-term futures, no formal deadline)", () => {
    expect(resolveMarketDeadline(null, null)).toBeNull();
  });

  it("falls back to the valid one when the other is unparseable", () => {
    expect(resolveMarketDeadline("bad-date", later)).toBe(later);
    expect(resolveMarketDeadline(earlier, "bad-date")).toBe(earlier);
  });

  it("returns null when both inputs are unparseable", () => {
    expect(resolveMarketDeadline("bad-date", "also-bad")).toBeNull();
  });

  it("real-world: 'Will Mariners win 2026 AL West' (only endDateIso)", () => {
    // Season-winner market: no game_start_time, end_date_iso = end of season.
    // Without resolveMarketDeadline these markets get rejected by
    // no_event_schedule. With it, they pass and the unwind engine uses
    // the season-end as its hard FAK trigger.
    const deadline = resolveMarketDeadline(null, "2026-09-30T00:00:00Z");
    expect(deadline).toBe("2026-09-30T00:00:00Z");
    expect(isEventScheduled(deadline)).toBe(true);
  });

  it("real-world: 'NBA game today at 7pm' (only gameStartTime)", () => {
    // Match market: has game_start_time, end_date_iso may also be set
    // (formal resolution shortly after the game). Should pick gameStartTime
    // because kickoff is the earlier and operationally relevant signal.
    const deadline = resolveMarketDeadline(
      "2026-05-15T19:00:00Z",
      "2026-05-15T23:00:00Z",
    );
    expect(deadline).toBe("2026-05-15T19:00:00Z");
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

