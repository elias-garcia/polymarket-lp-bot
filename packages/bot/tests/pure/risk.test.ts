import { describe, it, expect } from "vitest";
import {
  checkAnomaly,
  shouldResetAnomaly,
} from "../../src/pure/risk";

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
