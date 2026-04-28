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

// Dynamic import is required here: ./index and ./dry-run/index both call
// top-level side-effecting bootstrap code at import time (open WS sockets,
// connect to Postgres, etc.), so we must NOT statically import both. Using
// a dynamic import lets us load exactly one based on TRADING_MODE.
async function bootstrap(): Promise<void> {
  if (env.TRADING_MODE === "paper") {
    await import("./dry-run/index.js");
  } else {
    await import("./index.js");
  }
}

void bootstrap();
