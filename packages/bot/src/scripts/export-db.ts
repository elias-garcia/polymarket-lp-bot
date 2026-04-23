/**
 * export-db.ts — Export all event data from Postgres to a single JSON file.
 *
 * Usage (after npm run build):
 *   node dist/scripts/export-db.js --db-url <url>
 *   node dist/scripts/export-db.js --db-url <url> --out out.json
 */

import { createWriteStream } from "node:fs";
import type { WriteStream } from "node:fs";
import { resolve } from "node:path";
import postgres from "postgres";

// ─── CLI args ────────────────────────────────────────────────────

const args = process.argv.slice(2);
function getArg(name: string): string | undefined {
  const idx = args.indexOf(name);
  return idx !== -1 ? args[idx + 1] : undefined;
}

const outPath = resolve(
  __dirname,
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
  // ── Bot config / control ──────────────────────────────────────
  { name: "bot_config", orderBy: "id" },
  { name: "bot_control", orderBy: "id" },

  // ── State snapshots ───────────────────────────────────────────
  { name: "market_configs", orderBy: "market_id" },
  { name: "market_runtime_state", orderBy: "market_id" },

  // ── Market lifecycle ──────────────────────────────────────────
  { name: "market_phase_log", orderBy: "id" },
  { name: "market_removed_events", orderBy: "id" },

  // ── Reward scanner ────────────────────────────────────────────
  { name: "scanner_run_events", orderBy: "id" },
  { name: "scanner_candidates", orderBy: "id" },
  { name: "reward_earnings", orderBy: "id" },
  { name: "reward_earnings_fetched_events", orderBy: "id" },

  // ── LP quoting & position management ─────────────────────────
  { name: "lp_spread_events", orderBy: "id" },
  { name: "lp_dump_completed_events", orderBy: "id" },
  { name: "position_opened_events", orderBy: "id" },
  { name: "position_dumped_events", orderBy: "id" },

  // ── Core trading events ───────────────────────────────────────
  { name: "fill_events", orderBy: "id" },
  { name: "order_placed_events", orderBy: "id" },
  { name: "order_cancelled_events", orderBy: "id" },

  // ── Risk / circuit breaker ────────────────────────────────────
  { name: "circuit_tripped_events", orderBy: "id" },
  { name: "circuit_reset_events", orderBy: "id" },

  // ── Schedule / timing ─────────────────────────────────────────
  { name: "schedule_event_started_events", orderBy: "id" },
  { name: "schedule_pre_game_exit_events", orderBy: "id" },

  // ── Market data ───────────────────────────────────────────────
  { name: "midpoint_events", orderBy: "id" },

  // ── Tick events (can be large — included for completeness) ────
  // { name: "tick_spread_events", orderBy: "id" },
  // { name: "tick_risk_events", orderBy: "id" },

  // NOTE: wallet_credentials is intentionally excluded — it contains
  // raw API keys and credentials that must never be exported to a file.
] as const;

// ─── Helpers ─────────────────────────────────────────────────────

/**
 * Write a chunk to the stream and wait for it to be consumed.
 * Uses the callback form of write() rather than the boolean+drain pattern —
 * no race where 'drain' fires before the listener is attached.
 */
function writeChunk(stream: WriteStream, chunk: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    stream.write(chunk, (err) => (err ? reject(err) : resolve()));
  });
}

// ─── Export ──────────────────────────────────────────────────────

async function main(): Promise<void> {
  console.log("Exporting LP bot data...\n");

  const out = createWriteStream(outPath, { encoding: "utf-8" });
  await writeChunk(out, "{\n");

  const counts: Record<string, number> = {};
  let first = true;

  for (const table of tables) {
    let rows: unknown[] = [];
    try {
      rows = (await sql_client.unsafe(
        `SELECT * FROM ${table.name} ORDER BY ${table.orderBy} ASC`,
      )) as unknown[];
      counts[table.name] = rows.length;
      console.log(`  ${table.name}: ${String(rows.length)} rows`);
    } catch {
      console.log(`  ${table.name}: SKIPPED (table may not exist yet)`);
      counts[table.name] = 0;
    }

    // Write this table as its own JSON key-value. Each table gets its own
    // JSON.stringify call, so no single string exceeds the V8 ~512 MB limit.
    const key = `${first ? "" : ",\n"}  ${JSON.stringify(table.name)}: `;
    await writeChunk(out, key + JSON.stringify(rows));
    first = false;

    // Let the row array be garbage-collected before the next table — otherwise
    // peak RSS grows by every table's size summed together.
    rows = [];
  }

  await writeChunk(out, "\n}\n");
  await new Promise<void>((resolve, reject) => {
    out.end((err?: Error | null) => (err ? reject(err) : resolve()));
  });

  // ── Summary stats ────────────────────────────────────────────
  const get = (k: string): number => counts[k] ?? 0;
  console.log("\n── Summary ──");
  console.log(`  Midpoint updates:     ${String(get("midpoint_events"))}`);
  console.log(`  LP spreads calc'd:    ${String(get("lp_spread_events"))}`);
  console.log(`  Orders placed:        ${String(get("order_placed_events"))}`);
  console.log(`  Orders filled:        ${String(get("fill_events"))}`);
  console.log(`  Orders cancelled:     ${String(get("order_cancelled_events"))}`);
  console.log(`  Positions opened:     ${String(get("position_opened_events"))}`);
  console.log(`  Positions dumped:     ${String(get("position_dumped_events"))}`);
  console.log(`  Circuit trips:        ${String(get("circuit_tripped_events"))}`);
  console.log(`  Scanner runs:         ${String(get("scanner_run_events"))}`);
  console.log(`  Phase transitions:    ${String(get("market_phase_log"))}`);
  console.log(`  Reward fetches:       ${String(get("reward_earnings_fetched_events"))}`);
  console.log(`  Schedule starts:      ${String(get("schedule_event_started_events"))}`);
  console.log(`  Pre-game exits:       ${String(get("schedule_pre_game_exit_events"))}`);

  console.log(`\nWrote ${outPath}`);

  // Bounded disconnect — in postgres.js v3, sql.end() without a timeout can
  // wait for idle connections; `{ timeout: 5 }` force-closes after 5s.
  await sql_client.end({ timeout: 5 });
}

main().catch(async (err: unknown) => {
  console.error("Export failed:", err);
  try {
    await sql_client.end({ timeout: 5 });
  } catch {
    // ignore
  }
  process.exit(1);
});
