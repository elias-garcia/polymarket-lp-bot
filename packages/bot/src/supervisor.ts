/**
 * Bot Supervisor
 *
 * A thin process manager that sits on top of the bot's main process.
 * It is the single entry-point you run in production instead of the bot directly:
 *
 *   tsx supervisor.ts          (dev)
 *   node dist/supervisor.js    (prod, after tsc build)
 *
 * Responsibilities:
 *  - Spawn the bot as a child process and inherit its stdout/stderr.
 *  - Poll `bot_control.pending_command` every few seconds and act on it:
 *      pause   → SIGTERM the bot, do NOT restart, write status=paused
 *      resume  → start the bot again, write status=running
 *      restart → SIGTERM the bot, restart with fresh config, write status=running
 *  - Detect unexpected crashes (non-zero exit, no pending command) and write
 *      status=crashed + crash_reason so the dashboard can surface the error.
 *  - On SIGTERM/SIGINT to the supervisor itself: forward the signal to the bot
 *      and wait for it to exit cleanly before the supervisor exits.
 *
 * The dashboard ONLY writes `pending_command`. The supervisor is the ONLY
 * writer of `status`. This separation keeps the control flow simple and safe.
 */

import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import { config as loadEnv } from "dotenv";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { eq, desc } from "drizzle-orm";
import * as schema from "./db/schema";

// Load .env before anything reads process.env (mirrors what the bot's env.ts does).
loadEnv();

// ─── Config ──────────────────────────────────────────────────────────────

const POLL_INTERVAL_MS = 3_000;
const BOT_GRACEFUL_TIMEOUT_MS = 50_000; // wait up to 50 s for SIGTERM to be honoured

// The bot entry-point. supervisor.ts compiles to dist/supervisor.js,
// so dist/main.js is in the same directory (__dirname is available in CommonJS).
const BOT_ENTRY = path.join(__dirname, "main.js");

// ─── DB helpers ──────────────────────────────────────────────────────────

function createDb(databaseUrl: string) {
  const sql = postgres(databaseUrl);
  const db = drizzle(sql, { schema });
  return { db, sql };
}

type DbHandle = ReturnType<typeof createDb>;

async function readControlRow(
  db: DbHandle["db"],
): Promise<{ pendingCommand: string | null; activeConfigId: number | null; status: string | null }> {
  const rows = await db
    .select({
      pendingCommand: schema.botControl.pendingCommand,
      activeConfigId: schema.botControl.activeConfigId,
      status: schema.botControl.status,
    })
    .from(schema.botControl)
    .where(eq(schema.botControl.id, "singleton"))
    .limit(1);
  const row = rows[0];
  return {
    pendingCommand: row?.pendingCommand ?? null,
    activeConfigId: row?.activeConfigId ?? null,
    status: row?.status ?? null,
  };
}

async function setStatus(
  db: DbHandle["db"],
  patch: {
    status?: string;
    pendingCommand?: string | null;
    activeConfigId?: number | null;
    lastStartedAt?: Date | null;
    lastStoppedAt?: Date | null;
    crashReason?: string | null;
  },
): Promise<void> {
  const now = new Date();
  await db
    .insert(schema.botControl)
    .values({
      id: "singleton",
      status: patch.status ?? "stopped",
      pendingCommand: patch.pendingCommand ?? null,
      activeConfigId: patch.activeConfigId ?? null,
      lastStartedAt: patch.lastStartedAt ?? null,
      lastStoppedAt: patch.lastStoppedAt ?? null,
      crashReason: patch.crashReason ?? null,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: schema.botControl.id,
      set: {
        ...(patch.status !== undefined ? { status: patch.status } : {}),
        ...(patch.pendingCommand !== undefined ? { pendingCommand: patch.pendingCommand } : {}),
        ...(patch.activeConfigId !== undefined ? { activeConfigId: patch.activeConfigId } : {}),
        ...(patch.lastStartedAt !== undefined ? { lastStartedAt: patch.lastStartedAt } : {}),
        ...(patch.lastStoppedAt !== undefined ? { lastStoppedAt: patch.lastStoppedAt } : {}),
        ...(patch.crashReason !== undefined ? { crashReason: patch.crashReason } : {}),
        updatedAt: now,
      },
    });
}

async function getLatestConfigId(db: DbHandle["db"]): Promise<number | null> {
  const rows = await db
    .select({ id: schema.botConfig.id })
    .from(schema.botConfig)
    .orderBy(desc(schema.botConfig.id))
    .limit(1);
  return rows[0]?.id ?? null;
}

// ─── Process management ───────────────────────────────────────────────────

/**
 * Kill a child process gracefully: send SIGTERM and wait up to `timeoutMs`
 * for it to exit, then SIGKILL if it hasn't.
 */
function killGracefully(child: ChildProcess, timeoutMs: number): Promise<void> {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.killed) {
      resolve();
      return;
    }

    const timer = setTimeout(() => {
      console.error("[supervisor] Bot did not exit within timeout — sending SIGKILL");
      child.kill("SIGKILL");
    }, timeoutMs);

    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });

    child.kill("SIGTERM");
  });
}

/** Spawn the bot and return the child process handle. */
function spawnBot(): ChildProcess {
  console.log(`[supervisor] Spawning bot: node ${BOT_ENTRY}`);
  const child = spawn("node", [BOT_ENTRY], {
    stdio: "inherit",    // share stdout/stderr with supervisor
    env: process.env,    // inherit full environment
  });
  child.once("spawn", () => console.log(`[supervisor] Bot PID ${child.pid}`));
  return child;
}

// ─── Main loop ────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const databaseUrl = process.env["DATABASE_URL"];
  if (!databaseUrl) {
    console.error("[supervisor] DATABASE_URL env var is required");
    process.exit(1);
  }

  const { db, sql } = createDb(databaseUrl);

  let child: ChildProcess | null = null;
  let shuttingDown = false;
  let intentionalStop = false; // true when WE sent SIGTERM (pause/restart)

  /** Attach a one-shot crash handler to a freshly-spawned child process. */
  const attachCrashHandler = (proc: ChildProcess): void => {
    proc.once("exit", (code, signal) => {
      if (shuttingDown || intentionalStop) return;
      const reason = signal ? `killed by ${signal}` : `exited with code ${code ?? "?"}`;
      console.error(`[supervisor] Bot exited unexpectedly — ${reason}`);
      void setStatus(db, {
        status: "crashed",
        lastStoppedAt: new Date(),
        crashReason: reason,
      });
      child = null;
    });
  };

  // ── Graceful shutdown of the supervisor itself ───────────────────
  const shutdownSupervisor = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[supervisor] Received ${signal} — shutting down`);
    if (child && child.exitCode === null) {
      intentionalStop = true;
      await killGracefully(child, BOT_GRACEFUL_TIMEOUT_MS);
    }
    await setStatus(db, { status: "stopped", lastStoppedAt: new Date() });
    await sql.end();
    process.exit(0);
  };

  process.on("SIGTERM", () => void shutdownSupervisor("SIGTERM"));
  process.on("SIGINT", () => void shutdownSupervisor("SIGINT"));

  // ── Start the bot initially — honour persisted pause state ─────
  // If the supervisor process was killed while the bot was paused (e.g. a
  // Railway redeploy, OS reboot, or OOM kill), the DB still holds
  // status="paused". Re-spawning unconditionally would silently override that,
  // defeating the pause. We read the current status first and only start if it
  // was running/crashed/stopped — not if it was explicitly paused.
  const controlRow = await readControlRow(db);
  const wasPaused = controlRow.status === "paused";

  if (wasPaused) {
    console.log("[supervisor] Bot was paused before supervisor exited — staying paused. Send 'resume' to start.");
    // Leave status as "paused" and pendingCommand unchanged; the poll loop
    // will start the bot when it sees a "resume" command.
  } else {
    const configId = await getLatestConfigId(db);
    child = spawnBot();
    await setStatus(db, {
      status: "running",
      activeConfigId: configId,
      lastStartedAt: new Date(),
      crashReason: null,
      pendingCommand: null,
    });
    attachCrashHandler(child);
  }

  // ── Poll loop ────────────────────────────────────────────────────
  console.log(`[supervisor] Poll interval: ${POLL_INTERVAL_MS}ms`);

  const poll = async (): Promise<void> => {
    if (shuttingDown) return;

    try {
      const { pendingCommand } = await readControlRow(db);

      if (pendingCommand === "pause") {
        console.log("[supervisor] Command: pause — stopping bot");
        const wasRunning = child !== null && child.exitCode === null;
        if (wasRunning) {
          intentionalStop = true;
          await killGracefully(child!, BOT_GRACEFUL_TIMEOUT_MS);
          intentionalStop = false;
          child = null;
        }
        await setStatus(db, {
          status: "paused",
          pendingCommand: null,
          // Only reset lastStoppedAt and crashReason if the bot was actually running.
          // If it was already crashed/stopped, preserve the crash reason for the operator.
          ...(wasRunning ? { lastStoppedAt: new Date(), crashReason: null } : {}),
        });

      } else if (pendingCommand === "resume") {
        console.log("[supervisor] Command: resume — starting bot");
        if (child && child.exitCode === null) {
          // Already running — clear command and move on without re-spawning.
          await setStatus(db, { pendingCommand: null });
        } else {
          const newConfigId = await getLatestConfigId(db);
          child = spawnBot();
          attachCrashHandler(child);
          await setStatus(db, {
            status: "running",
            pendingCommand: null,
            activeConfigId: newConfigId,
            lastStartedAt: new Date(),
            crashReason: null,
          });
        }

      } else if (pendingCommand === "restart") {
        console.log("[supervisor] Command: restart — stopping then restarting bot");
        await setStatus(db, { status: "restarting", pendingCommand: null });
        if (child && child.exitCode === null) {
          intentionalStop = true;
          await killGracefully(child, BOT_GRACEFUL_TIMEOUT_MS);
          intentionalStop = false;
          child = null;
        }
        const newConfigId = await getLatestConfigId(db);
        child = spawnBot();
        attachCrashHandler(child);
        await setStatus(db, {
          status: "running",
          activeConfigId: newConfigId,
          lastStartedAt: new Date(),
          crashReason: null,
        });
      }
    } catch (err) {
      console.error("[supervisor] Poll error:", err);
    }

    setTimeout(() => void poll(), POLL_INTERVAL_MS);
  };

  setTimeout(() => void poll(), POLL_INTERVAL_MS);
}

main().catch((err) => {
  console.error("[supervisor] Fatal error:", err);
  process.exit(1);
});
