/**
 * Unified entry point for the Polymarket MM Bot.
 *
 * Reads TRADING_MODE from .env and delegates to the appropriate bootstrapper:
 *   - "paper" → dry-run mode (simulated fills, no real capital at risk)
 *   - "live"  → live trading (real orders on Polymarket CLOB)
 *
 * DB migrations are handled by the `prestart` npm hook (drizzle-kit migrate),
 * so this file stays focused on routing only.
 */

import { env } from "./env";

if (env.TRADING_MODE === "paper") {
  await import("./dry-run/index");
} else {
  await import("./index");
}
