import { describe, it, expect } from "vitest";
import {
  checkAnomaly,
  calcPortfolioExposure,
  checkPortfolioRisk,
  shouldResetAnomaly,
} from "../../src/pure/risk";
import { initialMarketState } from "../../src/domain/state";
import type { BotState, MarketState } from "../../src/domain/state";
import type { RiskConfig } from "../../src/domain/config";

// ─── Fixtures ────────────────────────────────────────────────────────────────

const BASE_RISK: RiskConfig = {
  maxPortfolioDrawdownPercent: 0.5,  // floor = −50% of capital
  maxDailyLossPercent: 0.4,          // daily floor = −40% of capital
  maxTotalExposurePercent: 2.0,      // cap = 200% of capital
  anomalyCooldownMs: 300_000,
  anomalyThreshold: 0.15,
};

const CAPITAL = 1_000; // deployed capital ($1,000)

/**
 * Build a minimal BotState for testing. Each market entry is spread on top of
 * initialMarketState() so tests only need to specify the fields they care about.
 */
function makeState(
  markets: Record<string, Partial<MarketState>>,
  dailyStartingPnl = 0,
): BotState {
  const resolved: Record<string, MarketState> = {};
  for (const [id, overrides] of Object.entries(markets)) {
    resolved[id] = { ...initialMarketState(), ...overrides };
  }
  return { markets: resolved, marketConfigs: {}, dailyStartingPnl };
}

// ─── checkAnomaly ─────────────────────────────────────────────────────────────

describe("checkAnomaly", () => {
  it("returns false on the first update when oldMidpoint is 0 (bootstrap)", () => {
    expect(checkAnomaly(0, 0.5, 0.15)).toBe(false);
  });

  it("returns false when delta is clearly below the threshold", () => {
    // |0.60 − 0.50| = 0.10 < 0.15
    expect(checkAnomaly(0.5, 0.60, 0.15)).toBe(false);
  });

  it("returns true when delta exceeds threshold upward", () => {
    expect(checkAnomaly(0.5, 0.651, 0.15)).toBe(true);
  });

  it("returns true when delta exceeds threshold downward", () => {
    // |0.349 − 0.5| = 0.151 > 0.15
    expect(checkAnomaly(0.5, 0.349, 0.15)).toBe(true);
  });

  it("returns false when delta is comfortably within threshold", () => {
    expect(checkAnomaly(0.5, 0.55, 0.15)).toBe(false);
  });
});

// ─── shouldResetAnomaly ───────────────────────────────────────────────────────

describe("shouldResetAnomaly", () => {
  it("returns false when trippedAt is undefined", () => {
    expect(shouldResetAnomaly(undefined, new Date(), 300_000)).toBe(false);
  });

  it("returns true when the full cooldown has elapsed", () => {
    const trippedAt = new Date(Date.now() - 300_000);
    expect(shouldResetAnomaly(trippedAt, new Date(), 300_000)).toBe(true);
  });

  it("returns false when the cooldown has not yet elapsed", () => {
    const trippedAt = new Date(Date.now() - 299_999);
    expect(shouldResetAnomaly(trippedAt, new Date(), 300_000)).toBe(false);
  });
});

// ─── calcPortfolioExposure ────────────────────────────────────────────────────

describe("calcPortfolioExposure", () => {
  it("returns zeros for an empty market set", () => {
    const result = calcPortfolioExposure(makeState({}));
    expect(result.totalExposureUsd).toBe(0);
    expect(result.totalPnl).toBe(0);
    expect(result.dailyPnl).toBe(0);
  });

  it("computes exposure as |netExposure| × midpoint", () => {
    // 100 YES tokens, mid=0.5 → |100| × 0.5 = 50
    const result = calcPortfolioExposure(makeState({ mkt1: { netExposure: 100, midpoint: 0.5 } }));
    expect(result.totalExposureUsd).toBeCloseTo(50);
  });

  it("uses absolute value — short positions also count as exposure", () => {
    const result = calcPortfolioExposure(makeState({ mkt1: { netExposure: -100, midpoint: 0.5 } }));
    expect(result.totalExposureUsd).toBeCloseTo(50);
  });

  it("sums exposure and P&L across multiple markets", () => {
    const state = makeState({
      mkt1: { netExposure: 100, midpoint: 0.5, realizedPnl: 10, unrealizedPnl: 5 },
      mkt2: { netExposure: 200, midpoint: 0.4, realizedPnl: -3, unrealizedPnl: 2 },
    });
    const result = calcPortfolioExposure(state);
    // exposure: |100|×0.5 + |200|×0.4 = 50 + 80 = 130
    expect(result.totalExposureUsd).toBeCloseTo(130);
    // pnl: (10+5) + (−3+2) = 15 + (−1) = 14
    expect(result.totalPnl).toBeCloseTo(14);
  });

  it("computes daily P&L relative to dailyStartingPnl", () => {
    // totalPnl=20, dailyStartingPnl=5 → dailyPnl=15
    const state = makeState({ mkt1: { realizedPnl: 20 } }, 5);
    expect(calcPortfolioExposure(state).dailyPnl).toBeCloseTo(15);
  });

  it("sorts market exposures descending by exposure amount", () => {
    const state = makeState({
      low:  { netExposure: 10,  midpoint: 0.5 }, // 5
      high: { netExposure: 100, midpoint: 0.5 }, // 50
      mid:  { netExposure: 50,  midpoint: 0.5 }, // 25
    });
    const ids = calcPortfolioExposure(state).marketExposures.map((m) => m.marketId);
    expect(ids).toEqual(["high", "mid", "low"]);
  });
});

// ─── checkPortfolioRisk ───────────────────────────────────────────────────────

describe("checkPortfolioRisk", () => {
  it("returns no breach when everything is within limits", () => {
    const result = checkPortfolioRisk(makeState({ mkt1: {} }), BASE_RISK, CAPITAL);
    expect(result.breached).toBe(false);
    expect(result.reason).toBeNull();
  });

  // ── Portfolio drawdown ──────────────────────────────────────────────────────

  it("hard-trips all markets when total P&L crosses the drawdown floor", () => {
    // floor = −(0.5 × 1000) = −500; totalPnl = −501 → breach
    const state = makeState({ mkt1: { realizedPnl: -501 }, mkt2: {} });
    const result = checkPortfolioRisk(state, BASE_RISK, CAPITAL);
    expect(result.breached).toBe(true);
    expect(result.reason).toBe("portfolio_drawdown");
    expect(result.hard).toBe(true);
    expect(result.marketsToTrip).toContain("mkt1");
    expect(result.marketsToTrip).toContain("mkt2");
  });

  it("does not breach on drawdown when total P&L is exactly at the floor", () => {
    // floor = −500; totalPnl = −500 — not strictly less (< is strict).
    // Set dailyStartingPnl = −200 so dailyPnl = −300, within the daily limit of −400,
    // ensuring only the drawdown check is exercised here.
    const state = makeState({ mkt1: { realizedPnl: -500 } }, -200);
    expect(checkPortfolioRisk(state, BASE_RISK, CAPITAL).breached).toBe(false);
  });

  it("drawdown check excludes already-tripped markets", () => {
    const state = makeState({
      mkt1: {
        realizedPnl: -501,
        circuitBreaker: { tripped: true, hardTripped: true },
      },
      mkt2: {},
    });
    const result = checkPortfolioRisk(state, BASE_RISK, CAPITAL);
    expect(result.marketsToTrip).not.toContain("mkt1");
    expect(result.marketsToTrip).toContain("mkt2");
  });

  // ── Daily loss ──────────────────────────────────────────────────────────────

  it("hard-trips all markets when daily P&L crosses the daily loss floor", () => {
    // maxDailyLoss = −(0.4 × 1000) = −400; dailyPnl = −401 → breach
    const state = makeState({ mkt1: { realizedPnl: -401 } }, 0);
    const result = checkPortfolioRisk(state, BASE_RISK, CAPITAL);
    expect(result.breached).toBe(true);
    expect(result.reason).toBe("daily_loss");
    expect(result.hard).toBe(true);
  });

  it("does not breach when daily P&L is exactly at the daily loss floor", () => {
    const state = makeState({ mkt1: { realizedPnl: -400 } }, 0);
    expect(checkPortfolioRisk(state, BASE_RISK, CAPITAL).breached).toBe(false);
  });

  it("daily loss uses P&L relative to dailyStartingPnl, not absolute", () => {
    // totalPnl = −401, dailyStartingPnl = −100 → dailyPnl = −301 (within −400 limit)
    const state = makeState({ mkt1: { realizedPnl: -401 } }, -100);
    expect(checkPortfolioRisk(state, BASE_RISK, CAPITAL).breached).toBe(false);
  });

  // ── Exposure cap ────────────────────────────────────────────────────────────

  it("soft-trips the minimum markets needed to bring exposure under the cap", () => {
    // cap = 2.0 × 1000 = 2000
    // mkt-high: |6000| × 0.5 = 3000; mkt-low: |200| × 0.5 = 100 → total = 3100 > 2000
    // trip mkt-high (3000) → projected = 100 ≤ 2000 → stop after 1 market
    const state = makeState({
      "mkt-high": { netExposure: 6000, midpoint: 0.5 },  // exposure = 3000
      "mkt-low":  { netExposure: 200,  midpoint: 0.5 },  // exposure = 100
    });
    const result = checkPortfolioRisk(state, BASE_RISK, CAPITAL);
    expect(result.breached).toBe(true);
    expect(result.reason).toBe("max_exposure");
    expect(result.hard).toBe(false);
    expect(result.marketsToTrip).toEqual(["mkt-high"]);
  });

  it("does not breach exposure when total is exactly at the cap", () => {
    // cap = 2000; total = 200 * 0.5 * 20 = 2000
    const state = makeState({ mkt1: { netExposure: 4000, midpoint: 0.5 } }); // 2000
    expect(checkPortfolioRisk(state, BASE_RISK, CAPITAL).breached).toBe(false);
  });

  it("exposure check skips already-tripped markets", () => {
    const state = makeState({
      mkt1: {
        netExposure: 3000,
        midpoint: 0.5,
        circuitBreaker: { tripped: true, hardTripped: false },
      },
      mkt2: { netExposure: 3000, midpoint: 0.5 },
    });
    const result = checkPortfolioRisk(state, BASE_RISK, CAPITAL);
    // mkt1 is already tripped — only mkt2 can be tripped
    expect(result.marketsToTrip).not.toContain("mkt1");
  });
});
