/**
 * Tests for `mergeDbConfig`'s startup validator.
 *
 * Production hardens runtime-relevant config knobs at boot — a misconfigured
 * DB row should fail fast with a descriptive error rather than silently
 * degrading runtime behaviour later. The dashboard already validates input
 * (e.g. caps `depthShieldTolerancePct` at 0.5), but the column is plain
 * `numeric` with no DB CHECK constraint, so a hand-edited row or a
 * code-path that bypasses the dashboard could persist a bad value.
 *
 * Currently covered:
 *   • lp.depthShieldTolerancePct ∈ [0, 1)
 *
 * Add new cases here as `validateConfig` grows.
 */

import { describe, it, expect } from "vitest";
import { mergeDbConfig } from "../../src/core/config-loader";
import { config as defaults } from "../../src/config";
import type { BotConfigRow } from "../../src/adapters/db";

// Mirrors the shape of a real bot_config row — every column populated with
// values that pass the rest of the loader so the only thing under test is
// the depth-shield tolerance.
function validRow(overrides: Partial<BotConfigRow> = {}): BotConfigRow {
  return {
    id: 1,
    createdAt: new Date(),
    depthShieldMultiplier: "0.4",
    depthShieldMinUsdc: "1000",
    depthShieldTolerancePct: "0.2",
    stopLossThreshold: "0.075",
    totalCapital: "25000",
    bypassMinOrderSizeCheck: false,
    orderSizingTolerancePct: "0.10",
    pollIntervalMs: 600_000,
    fastScanIntervalMs: 150_000,
    minRatePerDay: "13",
    maxActiveMarkets: 12,
    allowedTagSlugs: null,
    scannerMode: "sports",
    skipMarketsStartingWithinHours: "336",
    absentScanTolerance: 3,
    hysteresisMarginPct: "50",
    tickIntervalMs: 1_000,
    unwindIntervalMs: 5_000,
    periodicRepostIntervalMs: 30_000,
    preEventFakThresholdHours: "2",
    maxDumpSlippage: "0.05",
    operatingMode: "normal",
    ...overrides,
  };
}

describe("mergeDbConfig validation: depthShieldTolerancePct", () => {
  it("accepts the production default (0.20)", () => {
    expect(() => mergeDbConfig(defaults, validRow({ depthShieldTolerancePct: "0.2" }))).not.toThrow();
  });

  it("accepts 0 (strict gate, tolerance disabled)", () => {
    expect(() => mergeDbConfig(defaults, validRow({ depthShieldTolerancePct: "0" }))).not.toThrow();
  });

  it("accepts the upper edge (0.5 — same cap as the dashboard)", () => {
    // Runtime cap intentionally matches dashboard cap so a value the
    // dashboard accepted will boot successfully and a value the dashboard
    // rejected gets caught at startup if it slipped in via direct DB write.
    expect(() => mergeDbConfig(defaults, validRow({ depthShieldTolerancePct: "0.5" }))).not.toThrow();
  });

  it("rejects values above the dashboard cap (e.g. 0.6)", () => {
    // Catches rows that bypass the dashboard validation (manual SQL,
    // migration scripts, etc.). A tolerance above 0.5 would push the gate
    // below 50% of the strict shield — too loose to be doing meaningful
    // work, and outside the operating envelope the dashboard documents.
    expect(() => mergeDbConfig(defaults, validRow({ depthShieldTolerancePct: "0.6" })))
      .toThrow(/depthShieldTolerancePct/);
    expect(() => mergeDbConfig(defaults, validRow({ depthShieldTolerancePct: "0.9" })))
      .toThrow(/depthShieldTolerancePct/);
  });

  it("accepts null in DB (falls back to hardcoded default)", () => {
    // Fallback path: row exists but column is null (e.g. legacy row from
    // before the column was added). Loader uses defaults.lp.depthShieldTolerancePct.
    expect(() => mergeDbConfig(defaults, validRow({ depthShieldTolerancePct: null }))).not.toThrow();
  });

  it("rejects negative tolerance", () => {
    expect(() => mergeDbConfig(defaults, validRow({ depthShieldTolerancePct: "-0.1" })))
      .toThrow(/depthShieldTolerancePct/);
  });

  it("rejects tolerance ≥ 1 (would zero the gate silently)", () => {
    expect(() => mergeDbConfig(defaults, validRow({ depthShieldTolerancePct: "1" })))
      .toThrow(/depthShieldTolerancePct/);
    expect(() => mergeDbConfig(defaults, validRow({ depthShieldTolerancePct: "1.5" })))
      .toThrow(/depthShieldTolerancePct/);
  });

  it("error message references the [0, 0.5] range", () => {
    let captured: Error | undefined;
    try {
      mergeDbConfig(defaults, validRow({ depthShieldTolerancePct: "0.7" }));
    } catch (err) {
      captured = err as Error;
    }
    expect(captured).toBeDefined();
    expect(captured!.message).toContain("0.5");
  });

  it("rejects non-numeric strings (NaN after Number())", () => {
    // A misformatted DB row (someone hand-edited "twenty percent" or similar)
    // would parse to NaN and silently break the gate. Catch it at boot.
    expect(() => mergeDbConfig(defaults, validRow({ depthShieldTolerancePct: "twenty percent" })))
      .toThrow(/depthShieldTolerancePct/);
  });

  it("error message mentions the offending value", () => {
    // Operators reading the boot log shouldn't have to consult the source
    // to figure out what went wrong.
    let captured: Error | undefined;
    try {
      mergeDbConfig(defaults, validRow({ depthShieldTolerancePct: "5" }));
    } catch (err) {
      captured = err as Error;
    }
    expect(captured).toBeDefined();
    expect(captured!.message).toContain("5");
  });

  it("validates the hardcoded defaults too (defends against bad commits)", () => {
    // Boot path when the DB has no rows yet (first run) skips the row merge
    // but still has to validate. A future commit that puts a bad default
    // into src/config.ts would otherwise silently ship.
    expect(() => mergeDbConfig(defaults, null)).not.toThrow();
  });
});

describe("mergeDbConfig validation: scannerMode", () => {
  it('accepts "sports" and resolves rewardScanner.scannerMode to it', () => {
    const cfg = mergeDbConfig(defaults, validRow({ scannerMode: "sports" }));
    expect(cfg.rewardScanner.scannerMode).toBe("sports");
  });

  it('accepts "all" and resolves rewardScanner.scannerMode to it', () => {
    const cfg = mergeDbConfig(defaults, validRow({ scannerMode: "all" }));
    expect(cfg.rewardScanner.scannerMode).toBe("all");
  });

  it("falls back to the hardcoded default when null", () => {
    // Legacy rows that pre-date the column read as null. The loader must
    // pick up the bot's hardcoded default rather than throwing or silently
    // selecting some other mode.
    const cfg = mergeDbConfig(defaults, validRow({ scannerMode: null }));
    expect(cfg.rewardScanner.scannerMode).toBe(defaults.rewardScanner.scannerMode);
  });

  it("rejects unknown mode strings", () => {
    // Plain text column with no DB CHECK constraint, so any string can land
    // here via direct SQL. validateConfig is the authoritative gate.
    expect(() => mergeDbConfig(defaults, validRow({ scannerMode: "politics" })))
      .toThrow(/scannerMode/);
    expect(() => mergeDbConfig(defaults, validRow({ scannerMode: "" })))
      .toThrow(/scannerMode/);
    expect(() => mergeDbConfig(defaults, validRow({ scannerMode: "All" }))) // case-sensitive
      .toThrow(/scannerMode/);
  });

  it("error message mentions both the offending value and the allowed set", () => {
    let captured: Error | undefined;
    try {
      mergeDbConfig(defaults, validRow({ scannerMode: "crypto" }));
    } catch (err) {
      captured = err as Error;
    }
    expect(captured).toBeDefined();
    expect(captured!.message).toContain("crypto");
    expect(captured!.message).toContain("sports");
    expect(captured!.message).toContain("all");
  });

  it("hardcoded default is a valid mode (defends against bad commits)", () => {
    // src/config.ts is supposed to ship "sports". A future commit that
    // typos the default would otherwise silently ship — the no-row boot
    // path runs validateConfig on defaults and would catch it.
    const cfg = mergeDbConfig(defaults, null);
    expect(["sports", "all"]).toContain(cfg.rewardScanner.scannerMode);
  });
});

describe("mergeDbConfig validation: operatingMode", () => {
  // Top-level mode flag that gates the reward-scanner / lp-spread / order-
  // manager engines in src/index.ts. Same protection rationale as
  // scannerMode: plain text column with no DB CHECK, so an unknown value
  // could land via direct SQL and silently put the bot in a state that
  // doesn't match any of the union members. The engine-array gating in
  // index.ts depends on this being one of the two allowed values.

  it('accepts "normal" and resolves Config.operatingMode to it', () => {
    const cfg = mergeDbConfig(defaults, validRow({ operatingMode: "normal" }));
    expect(cfg.operatingMode).toBe("normal");
  });

  it('accepts "unwind_only" and resolves Config.operatingMode to it', () => {
    const cfg = mergeDbConfig(defaults, validRow({ operatingMode: "unwind_only" }));
    expect(cfg.operatingMode).toBe("unwind_only");
  });

  it("falls back to the hardcoded default when null", () => {
    // Legacy rows from before the column existed (operating_mode added 2026-05)
    // read as null. The loader must pick up defaults.operatingMode ("normal")
    // rather than throwing or silently selecting the unwind branch.
    const cfg = mergeDbConfig(defaults, validRow({ operatingMode: null }));
    expect(cfg.operatingMode).toBe(defaults.operatingMode);
  });

  it("rejects unknown mode strings", () => {
    expect(() => mergeDbConfig(defaults, validRow({ operatingMode: "paused" })))
      .toThrow(/operatingMode/);
    expect(() => mergeDbConfig(defaults, validRow({ operatingMode: "" })))
      .toThrow(/operatingMode/);
    // Case-sensitive — "Normal" is not the same as "normal" (would catch
    // a copy-paste mistake from a different convention).
    expect(() => mergeDbConfig(defaults, validRow({ operatingMode: "Normal" })))
      .toThrow(/operatingMode/);
    expect(() => mergeDbConfig(defaults, validRow({ operatingMode: "unwind-only" }))) // hyphen, not underscore
      .toThrow(/operatingMode/);
  });

  it("error message mentions both the offending value and the allowed set", () => {
    let captured: Error | undefined;
    try {
      mergeDbConfig(defaults, validRow({ operatingMode: "shutdown" }));
    } catch (err) {
      captured = err as Error;
    }
    expect(captured).toBeDefined();
    expect(captured!.message).toContain("shutdown");
    expect(captured!.message).toContain("normal");
    expect(captured!.message).toContain("unwind_only");
  });

  it("hardcoded default is a valid mode (defends against bad commits)", () => {
    const cfg = mergeDbConfig(defaults, null);
    expect(["normal", "unwind_only"]).toContain(cfg.operatingMode);
  });
});

describe("mergeDbConfig validation: stopLossThreshold + maxDumpSlippage", () => {
  // Phase-2 FAK signs at fillPrice × (1 − stopLossThreshold − maxDumpSlippage).
  // If the sum approaches or exceeds 1 the floor goes to/below 0 and every FAK
  // would land at a non-positive limit price the matching engine rejects.
  // The validator caps the sum strictly below 0.5 so misconfigurations fail
  // at boot rather than silently turning every Phase-2 attempt into a refused
  // order.

  it("accepts the production defaults (0.075 + 0.05 = 0.125)", () => {
    expect(() => mergeDbConfig(defaults, validRow({ stopLossThreshold: "0.075" }))).not.toThrow();
  });

  it("accepts the upper edge (sum just below 0.5)", () => {
    // stopLossThreshold up to its own 0.5 cap is allowed AS LONG AS the
    // combined sum stays below 0.5. Pin maxDumpSlippage at default (0.05)
    // and pick stopLoss=0.44 → sum=0.49.
    expect(() => mergeDbConfig(defaults, validRow({ stopLossThreshold: "0.44" }))).not.toThrow();
  });

  it("rejects negative stopLossThreshold", () => {
    expect(() => mergeDbConfig(defaults, validRow({ stopLossThreshold: "-0.05" })))
      .toThrow(/stopLossThreshold/);
  });

  it("rejects stopLossThreshold above its own 0.5 cap", () => {
    expect(() => mergeDbConfig(defaults, validRow({ stopLossThreshold: "0.6" })))
      .toThrow(/stopLossThreshold/);
  });

  it("rejects non-numeric stopLossThreshold (NaN)", () => {
    expect(() => mergeDbConfig(defaults, validRow({ stopLossThreshold: "not a number" })))
      .toThrow(/stopLossThreshold/);
  });

  it("rejects when stopLoss + slippage ≥ 0.5 (combined floor too aggressive)", () => {
    // With defaults.unwind.maxDumpSlippage = 0.05, any stopLossThreshold ≥ 0.45
    // pushes the sum to-or-above the 0.5 cap. The error message must point
    // at the COMBINED value, not just one knob.
    let captured: Error | undefined;
    try {
      mergeDbConfig(defaults, validRow({ stopLossThreshold: "0.45" }));
    } catch (err) {
      captured = err as Error;
    }
    expect(captured).toBeDefined();
    expect(captured!.message).toMatch(/stopLossThreshold/);
    expect(captured!.message).toMatch(/maxDumpSlippage/);
    // 0.45 + 0.05 = 0.5 — sum reported in the message.
    expect(captured!.message).toContain("0.5");
  });

  it("validates the hardcoded defaults too (defends against bad commits)", () => {
    // No-row boot path validates defaults.unwind.{stopLossThreshold,maxDumpSlippage}
    // even with no DB row. A future commit that bumped slippage to 0.5
    // would otherwise silently ship.
    expect(() => mergeDbConfig(defaults, null)).not.toThrow();
  });
});
