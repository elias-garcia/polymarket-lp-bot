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
 * Build a full Config by overlaying a DB row on top of the hardcoded defaults.
 *
 * @param defaults - The hardcoded config from src/config.ts (never mutated).
 * @param row      - The latest bot_config row from the DB, or null.
 * @returns        - A merged Config ready for use.
 */
export function mergeDbConfig(defaults: Config, row: BotConfigRow | null): Config {
  if (row === null) return defaults;

  const n = (s: string) => Number(s);

  // Parse the allowedTagSlugs JSON column.
  // null   → user never configured this field → fall back to default.
  // "[]"   → user explicitly cleared all tags → no tag filter (all categories).
  // "[...]" → user set a specific list → use it.
  // Malformed JSON → fall back to default silently (conservative).
  let allowedTagSlugs: string[] | null = null;
  if (row.allowedTagSlugs !== null) {
    try {
      const parsed = JSON.parse(row.allowedTagSlugs);
      if (Array.isArray(parsed)) allowedTagSlugs = parsed as string[];
    } catch {
      // Malformed JSON — fall back to default.
    }
  }

  return {
    tickIntervalMs: row.tickIntervalMs,

    lp: {
      depthShieldMultiplier: n(row.depthShieldMultiplier),
      depthShieldMinUsdc: n(row.depthShieldMinUsdc),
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
      // Not persisted in the DB — always use hardcoded defaults. Surface
      // them via the dashboard when/if they need tuning without a redeploy.
      maxDumpSlippage: defaults.unwind.maxDumpSlippage,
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
      allowedTagSlugs:              allowedTagSlugs                  ?? defaults.rewardScanner.allowedTagSlugs,
      skipMarketsStartingWithinHours: row.skipMarketsStartingWithinHours !== null
                                      ? n(row.skipMarketsStartingWithinHours)
                                      : defaults.rewardScanner.skipMarketsStartingWithinHours,
      absentScanTolerance:          row.absentScanTolerance          ?? defaults.rewardScanner.absentScanTolerance,
      hysteresisMarginPct:          row.hysteresisMarginPct !== null
                                      ? n(row.hysteresisMarginPct)
                                      : defaults.rewardScanner.hysteresisMarginPct,
    },

    // Infrastructure fields are never stored in the DB — always use hardcoded values.
    api: defaults.api,
    chain: defaults.chain,
  };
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
    stopLossThreshold:          s(config.unwind.stopLossThreshold),
    totalCapital:             s(config.orderSizing.totalCapital),
    bypassMinOrderSizeCheck:  config.orderSizing.bypassMinOrderSizeCheck,
    orderSizingTolerancePct:  s(config.orderSizing.orderSizingTolerancePct),
    pollIntervalMs:           config.rewardScanner.pollIntervalMs,
    fastScanIntervalMs:       config.rewardScanner.fastScanIntervalMs,
    minRatePerDay:            s(config.rewardScanner.minRatePerDay),
    maxActiveMarkets:         config.rewardScanner.maxActiveMarkets,
    // Store "[]" for an explicitly empty array so we can distinguish
    // "user wants no tag filter" from null ("no preference, use default").
    allowedTagSlugs:               JSON.stringify(config.rewardScanner.allowedTagSlugs),
    skipMarketsStartingWithinHours: s(config.rewardScanner.skipMarketsStartingWithinHours),
    absentScanTolerance:            config.rewardScanner.absentScanTolerance,
    hysteresisMarginPct:            s(config.rewardScanner.hysteresisMarginPct),
    tickIntervalMs:             config.tickIntervalMs,
    unwindIntervalMs:           config.unwind.intervalMs,
    periodicRepostIntervalMs:   config.lp.periodicRepost.intervalMs,
    preEventFakThresholdHours:  s(config.unwind.preEventFakThresholdHours),
  };
}
