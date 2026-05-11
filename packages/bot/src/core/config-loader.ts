/**
 * Config Loader
 *
 * Merges the hardcoded default config with the latest row from `bot_config`.
 * Called once at bot startup, before engines are created.
 *
 * If the DB table is empty (first run, or before the dashboard has saved anything)
 * the hardcoded defaults from src/config.ts are used as-is. This means the bot
 * works out of the box with no DB config required.
 *
 * When a row exists, every field in the row overrides the corresponding default.
 * Fields that are nullable in the DB (optional scanner params) fall back to the
 * default when null.
 */

import type { Config } from "../domain/config";
import type { BotConfigRow, BotConfigInsert } from "../adapters/db";

/**
 * Validate a fully-merged Config and throw if any tunable knob is out of
 * its allowed domain. Called from `mergeDbConfig` after the merge so a
 * misconfigured DB row fails fast at startup with a clear error rather than
 * silently degrading runtime behaviour later.
 *
 * Currently checks:
 *   • lp.depthShieldTolerancePct ∈ [0, MAX_DEPTH_SHIELD_TOLERANCE]
 *
 * Add new knobs here as their domains are pinned down. Keep checks narrow
 * to the values the bot relies on for safety; over-validating cosmetic
 * fields just adds friction without buying anything.
 *
 * Why bother given dashboard-side validation? The column is plain `numeric`
 * with no DB CHECK constraint, so a manual `INSERT INTO bot_config(...
 * depth_shield_tolerance_pct) VALUES (..., 0.9)` (or NaN, or a negative
 * literal) would silently persist. Without this guard the bot would boot,
 * `applyShieldTolerance` would clamp at runtime, and operators would
 * scratch their heads about why the gate seems wrong. Failing the boot is
 * the cheaper failure mode.
 *
 * The runtime cap intentionally matches the dashboard's input cap (0.5) so
 * runtime and UI agree on the allowed range. A tolerance above 0.5 would
 * leave the gate at < 50% of the strict shield — too loose to be doing
 * meaningful work as a shield. Operators wanting to disable the gate
 * should set the multiplier and floor to 0 instead.
 */
const MAX_DEPTH_SHIELD_TOLERANCE = 0.5;

function validateConfig(config: Config): void {
  const t = config.lp.depthShieldTolerancePct;
  if (!Number.isFinite(t) || t < 0 || t > MAX_DEPTH_SHIELD_TOLERANCE) {
    throw new Error(
      `Invalid lp.depthShieldTolerancePct: ${String(t)} (must be a finite number ` +
      `in [0, ${MAX_DEPTH_SHIELD_TOLERANCE.toString()}]). If you intended to disable ` +
      `the shield entirely, set lp.depthShieldMultiplier and lp.depthShieldMinUsdc ` +
      `to 0 instead.`,
    );
  }
  // Scanner mode is stored as plain text (no DB enum) so unknown strings can
  // make it as far as runtime if a hand-edited row slips them in. Reject at
  // boot rather than silently coerce — adapter-wiring downstream depends on
  // this being one of the two allowed values.
  const m = config.rewardScanner.scannerMode;
  if (m !== "sports" && m !== "all") {
    throw new Error(
      `Invalid rewardScanner.scannerMode: ${String(m)} (must be "sports" or "all"). ` +
      `"sports" applies the hardcoded sportsTagSlugs filter; "all" passes no slug ` +
      `filter to the rewards API. Update the bot_config row or src/config.ts.`,
    );
  }
  // Operating mode is the top-level "normal" vs "unwind_only" toggle. Same
  // rationale as scannerMode: plain text column, no DB CHECK, so an unknown
  // value could slip through a manual SQL edit. Fail at boot rather than
  // silently fall back, because the gating in index.ts depends on the union.
  const om = config.operatingMode;
  if (om !== "normal" && om !== "unwind_only") {
    throw new Error(
      `Invalid operatingMode: ${String(om)} (must be "normal" or "unwind_only"). ` +
      `"normal" runs the full LP loop; "unwind_only" disables quoting (reward ` +
      `scanner, LP spread, and order manager engines are not started) while ` +
      `the unwind engine and orphan reconciler still drain existing positions.`,
    );
  }
  // Phase-2 FAK safety floor = `fillPrice × (1 − stopLossThreshold − maxDumpSlippage)`.
  // The sum of the two knobs must stay strictly below 1 — at sum = 1 the floor is
  // exactly 0; above 1 the floor is negative; either makes ceilToTick produce a
  // non-positive limit price the exchange immediately rejects. Cap at 0.5 (50%
  // tolerated loss per fill) to make outright misconfigurations fail at boot
  // rather than silently turning every Phase-2 attempt into a rejected order.
  const sl = config.unwind.stopLossThreshold;
  const ms = config.unwind.maxDumpSlippage;
  if (!Number.isFinite(sl) || sl < 0 || sl > 0.5) {
    throw new Error(
      `Invalid unwind.stopLossThreshold: ${String(sl)} (must be a finite number in [0, 0.5]).`,
    );
  }
  if (!Number.isFinite(ms) || ms < 0 || ms > 0.5) {
    throw new Error(
      `Invalid unwind.maxDumpSlippage: ${String(ms)} (must be a finite number in [0, 0.5]).`,
    );
  }
  if (sl + ms >= 0.5) {
    throw new Error(
      `Invalid unwind config: stopLossThreshold (${String(sl)}) + maxDumpSlippage (${String(ms)}) ` +
      `= ${String(sl + ms)} (must be < 0.5). Together these set the Phase-2 FAK safety floor at ` +
      `fillPrice × (1 − sl − ms); a sum at-or-above 0.5 produces a floor below half of entry, ` +
      `which is almost certainly a misconfiguration.`,
    );
  }
}

/**
 * Build a full Config by overlaying a DB row on top of the hardcoded defaults.
 *
 * @param defaults - The hardcoded config from src/config.ts (never mutated).
 * @param row      - The latest bot_config row from the DB, or null.
 * @returns        - A merged Config ready for use.
 *
 * Throws when the merged config fails `validateConfig` — typically because
 * a DB row was hand-edited or written by a code path that bypassed the
 * dashboard's validation. Boot fails fast with a descriptive message.
 */
export function mergeDbConfig(defaults: Config, row: BotConfigRow | null): Config {
  if (row === null) {
    validateConfig(defaults);
    return defaults;
  }

  // Hoisted: build the merged result, validate, then return. Earlier shape
  // had the object literal flow directly to `return`; splitting it lets us
  // run `validateConfig` on the *merged* values, not just the defaults.

  const n = (s: string) => Number(s);

  // `sportsTagSlugs` is INTENTIONALLY hardcoded to the constant in
  // `config.ts` — we always use the default and ignore the DB column
  // (`bot_config.allowed_tag_slugs`, kept for migration back-compat) even
  // if it's populated from a previous deployment. See the comment on
  // `defaults.rewardScanner.sportsTagSlugs`.

  const merged: Config = {
    tickIntervalMs: row.tickIntervalMs,

    // Operating mode: null in DB → fall back to hardcoded default ("normal").
    // Cast at the boundary; validateConfig below rejects any non-{normal,unwind_only}
    // value before it propagates to the engines-array gating in index.ts.
    operatingMode: (row.operatingMode ?? defaults.operatingMode) as Config["operatingMode"],

    lp: {
      depthShieldMultiplier: n(row.depthShieldMultiplier),
      depthShieldMinUsdc: n(row.depthShieldMinUsdc),
      // Nullable in the DB: null → use hardcoded default (preserves the
      // pre-tolerance strict behaviour for older rows where the column
      // didn't exist); a saved value (including 0) overrides.
      depthShieldTolerancePct: row.depthShieldTolerancePct !== null
                                  ? n(row.depthShieldTolerancePct)
                                  : defaults.lp.depthShieldTolerancePct,
      // Nullable in the DB: null → use hardcoded default; 0 → feature disabled;
      // >0 → interval in ms between scheduled reposts per market.
      periodicRepost: {
        intervalMs: row.periodicRepostIntervalMs ?? defaults.lp.periodicRepost.intervalMs,
      },
      // Not yet persisted to DB — always use the hardcoded default. When we
      // decide to expose this knob in the dashboard we'll add a nullable
      // column and fall back here the same way other optional fields do.
      askSideCapitalRatio: defaults.lp.askSideCapitalRatio,
    },

    unwind: {
      intervalMs: row.unwindIntervalMs,
      stopLossThreshold: n(row.stopLossThreshold),
      // Pre-event FAK threshold (hours). Independent of the scanner's
      // skip-quoting window so operators can hold positions closer to
      // event start when stopLossThreshold already covers the downside.
      // Null in DB → fall back to the hardcoded default.
      preEventFakThresholdHours: row.preEventFakThresholdHours !== null
                                  ? n(row.preEventFakThresholdHours)
                                  : defaults.unwind.preEventFakThresholdHours,
      // Slippage allowance below the stop-loss trigger. Drives the FAK
      // limit at fillPrice × (1 − stopLossThreshold − maxDumpSlippage).
      // Nullable in DB: null → hardcoded default; saved value (including 0)
      // overrides. validateConfig below caps the COMBINED sum below 0.5
      // so a misconfigured pair fails at boot.
      maxDumpSlippage: row.maxDumpSlippage !== null
                                  ? n(row.maxDumpSlippage)
                                  : defaults.unwind.maxDumpSlippage,
      // Infrastructure-only — never persisted, no operator reason to
      // tune (only fires for markets with no eventStartTime, which all
      // LP-reward markets carry).
      fallbackAbsoluteTimeoutMs: defaults.unwind.fallbackAbsoluteTimeoutMs,
    },

    orderSizing: {
      totalCapital: n(row.totalCapital),
      bypassMinOrderSizeCheck: row.bypassMinOrderSizeCheck,
      orderSizingTolerancePct: row.orderSizingTolerancePct !== null
                                  ? n(row.orderSizingTolerancePct)
                                  : defaults.orderSizing.orderSizingTolerancePct,
    },

    rewardScanner: {
      pollIntervalMs:               row.pollIntervalMs,
      fastScanIntervalMs:           row.fastScanIntervalMs           ?? defaults.rewardScanner.fastScanIntervalMs,
      minRatePerDay:                n(row.minRatePerDay),
      maxActiveMarkets:             row.maxActiveMarkets,
      // Hardcoded (see comment above on the deleted DB-read block).
      sportsTagSlugs:               defaults.rewardScanner.sportsTagSlugs,
      skipMarketsStartingWithinHours: row.skipMarketsStartingWithinHours !== null
                                      ? n(row.skipMarketsStartingWithinHours)
                                      : defaults.rewardScanner.skipMarketsStartingWithinHours,
      absentScanTolerance:          row.absentScanTolerance          ?? defaults.rewardScanner.absentScanTolerance,
      hysteresisMarginPct:          row.hysteresisMarginPct !== null
                                      ? n(row.hysteresisMarginPct)
                                      : defaults.rewardScanner.hysteresisMarginPct,
      // Scanner category gate: null in DB → use hardcoded default ("sports").
      // Cast at the boundary; validateConfig below catches any non-{sports,all}
      // value before it propagates further.
      scannerMode:                  (row.scannerMode ?? defaults.rewardScanner.scannerMode) as "sports" | "all",
    },

    // Infrastructure fields are never stored in the DB — always use hardcoded values.
    api: defaults.api,
    chain: defaults.chain,
  };

  validateConfig(merged);
  return merged;
}

/**
 * Serialize a Config into a `bot_config` insert payload.
 *
 * Used on first startup to persist the hardcoded defaults into the DB so the
 * dashboard always has a row to display (rather than showing an empty form).
 * Infrastructure fields (api, chain) are intentionally excluded — they're never
 * stored in the DB.
 */
export function configToDbInsert(config: Config): BotConfigInsert {
  const s = (n: number) => String(n);

  return {
    depthShieldMultiplier:    s(config.lp.depthShieldMultiplier),
    depthShieldMinUsdc:       s(config.lp.depthShieldMinUsdc),
    depthShieldTolerancePct:  s(config.lp.depthShieldTolerancePct),
    stopLossThreshold:          s(config.unwind.stopLossThreshold),
    totalCapital:             s(config.orderSizing.totalCapital),
    bypassMinOrderSizeCheck:  config.orderSizing.bypassMinOrderSizeCheck,
    orderSizingTolerancePct:  s(config.orderSizing.orderSizingTolerancePct),
    pollIntervalMs:           config.rewardScanner.pollIntervalMs,
    fastScanIntervalMs:       config.rewardScanner.fastScanIntervalMs,
    minRatePerDay:            s(config.rewardScanner.minRatePerDay),
    maxActiveMarkets:         config.rewardScanner.maxActiveMarkets,
    // The DB column `allowed_tag_slugs` is preserved only for migration
    // back-compat — the runtime list (`sportsTagSlugs` in defaults) is
    // hardcoded in config.ts and the loader never reads this column.
    // Always write null so new rows don't carry stale data.
    allowedTagSlugs:               null,
    scannerMode:                   config.rewardScanner.scannerMode,
    skipMarketsStartingWithinHours: s(config.rewardScanner.skipMarketsStartingWithinHours),
    absentScanTolerance:            config.rewardScanner.absentScanTolerance,
    hysteresisMarginPct:            s(config.rewardScanner.hysteresisMarginPct),
    tickIntervalMs:             config.tickIntervalMs,
    unwindIntervalMs:           config.unwind.intervalMs,
    periodicRepostIntervalMs:   config.lp.periodicRepost.intervalMs,
    preEventFakThresholdHours:  s(config.unwind.preEventFakThresholdHours),
    maxDumpSlippage:            s(config.unwind.maxDumpSlippage),
    operatingMode:              config.operatingMode,
  };
}
