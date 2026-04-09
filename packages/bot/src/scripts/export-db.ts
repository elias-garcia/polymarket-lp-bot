/**
 * export-db.ts — Export all event data from Postgres to a single JSON file.
 *
 * Usage:
 *   npx tsx src/scripts/export-db.ts --db-url <url>
 *   npx tsx src/scripts/export-db.ts --db-url <url> --out out.json
 */

import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import postgres from "postgres";

// ─── CLI args ────────────────────────────────────────────────────

const args = process.argv.slice(2);
function getArg(name: string): string | undefined {
  const idx = args.indexOf(name);
  return idx !== -1 ? args[idx + 1] : undefined;
}

const outPath = resolve(
  import.meta.dirname,
  "..",
  "..",
  getArg("--out") ?? "db-export.json",
);

// ─── DB connection ───────────────────────────────────────────────

const DATABASE_URL = getArg("--db-url");
if (!DATABASE_URL) {
  console.error(
    [
      "Error: --db-url is required.",
      "",
      "Usage:",
      "  npm run export-db -w packages/bot -- --db-url <url>",
      "  npm run export-db -w packages/bot -- --db-url <url> --out out.json",
      "",
      "Options:",
      "  --db-url <url>   Postgres connection URL  (required)",
      "  --out <path>     Output JSON file path    (default: db-export.json)",
    ].join("\n"),
  );
  process.exit(1);
}

const sql_client = postgres(DATABASE_URL);

// ─── Tables to export ────────────────────────────────────────────
// Ordered from most useful for analysis to least.

const tables = [
  // ── State snapshots ──────────────────────────────────────────
  { name: "market_configs", orderBy: "market_id" },
  { name: "market_runtime_state", orderBy: "market_id" },

  // ── Market lifecycle ─────────────────────────────────────────
  { name: "market_phase_log", orderBy: "id" },
  { name: "market_removed_events", orderBy: "id" },

  // ── Reward scanner ───────────────────────────────────────────
  { name: "scanner_run_events", orderBy: "id" },
  { name: "scanner_candidates", orderBy: "id" },
  { name: "reward_earnings", orderBy: "id" },
  { name: "reward_earnings_fetched_events", orderBy: "id" },

  // ── LP quoting ───────────────────────────────────────────────
  { name: "lp_spread_events", orderBy: "id" },
  { name: "lp_dump_requested_events", orderBy: "id" },
  { name: "lp_dump_completed_events", orderBy: "id" },

  // ── Core trading events ──────────────────────────────────────
  { name: "fill_events", orderBy: "id" },
  { name: "order_placed_events", orderBy: "id" },
  { name: "order_cancelled_events", orderBy: "id" },

  // ── Risk / circuit breaker ───────────────────────────────────
  { name: "circuit_tripped_events", orderBy: "id" },
  { name: "circuit_reset_events", orderBy: "id" },

  // ── Event schedule ───────────────────────────────────────────
  { name: "schedule_pre_game_exit_events", orderBy: "id" },
  { name: "schedule_event_started_events", orderBy: "id" },

  // ── Market data ──────────────────────────────────────────────
  { name: "midpoint_events", orderBy: "id" },

  // ── Daily tracking ───────────────────────────────────────────
  { name: "daily_resets", orderBy: "id" },

  // ── Tick events (can be large — included for completeness) ───
  { name: "tick_spread_events", orderBy: "id" },
  { name: "tick_risk_events", orderBy: "id" },
] as const;

// ─── Export ──────────────────────────────────────────────────────

async function main(): Promise<void> {
  console.log("Exporting LP bot data...\n");

  const result: Record<string, unknown[]> = {};

  for (const table of tables) {
    try {
      const rows = await sql_client.unsafe(
        `SELECT * FROM ${table.name} ORDER BY ${table.orderBy} ASC`,
      );
      result[table.name] = rows;
      console.log(`  ${table.name}: ${String(rows.length)} rows`);
    } catch {
      console.log(`  ${table.name}: SKIPPED (table may not exist yet)`);
      result[table.name] = [];
    }
  }

  // ── Summary stats ────────────────────────────────────────────
  const fills = result["fill_events"] ?? [];
  const placed = result["order_placed_events"] ?? [];
  const cancelled = result["order_cancelled_events"] ?? [];
  const circuits = result["circuit_tripped_events"] ?? [];
  const lpSpreads = result["lp_spread_events"] ?? [];
  const midpoints = result["midpoint_events"] ?? [];
  const scannerRuns = result["scanner_run_events"] ?? [];
  const dumps = result["lp_dump_completed_events"] ?? [];
  const phaseChanges = result["market_phase_log"] ?? [];
  const rewardFetches = result["reward_earnings_fetched_events"] ?? [];
  const preGameExits = result["schedule_pre_game_exit_events"] ?? [];

  console.log("\n── Summary ──");
  console.log(`  Midpoint updates:     ${String(midpoints.length)}`);
  console.log(`  LP spreads calc'd:    ${String(lpSpreads.length)}`);
  console.log(`  Orders placed:        ${String(placed.length)}`);
  console.log(`  Orders filled:        ${String(fills.length)}`);
  console.log(`  Orders cancelled:     ${String(cancelled.length)}`);
  console.log(`  Inventory dumps:      ${String(dumps.length)}`);
  console.log(`  Circuit trips:        ${String(circuits.length)}`);
  console.log(`  Scanner runs:         ${String(scannerRuns.length)}`);
  console.log(`  Phase transitions:    ${String(phaseChanges.length)}`);
  console.log(`  Reward fetches:       ${String(rewardFetches.length)}`);
  console.log(`  Pre-game exits:       ${String(preGameExits.length)}`);

  // ── Write JSON ───────────────────────────────────────────────

  writeFileSync(outPath, JSON.stringify(result, null, 2) + "\n", "utf-8");
  console.log(`\nWrote ${outPath}`);

  await sql_client.end();
}

main().catch((err: unknown) => {
  console.error("Export failed:", err);
  process.exit(1);
});
