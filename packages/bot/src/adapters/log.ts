import path from "node:path";
import { fileURLToPath } from "node:url";
import pino from "pino";
import type { TransportTargetOptions } from "pino";
import type { LogAdapter, LogContext } from "../domain/log";
import type { LogLevel, NodeEnv } from "../domain/env";

// Absolute path to logs.ndjson — always in packages/bot/ regardless of the
// working directory the process was started from.
//
// import.meta.url points to different directories depending on how the bot runs:
//   tsx (dev):     packages/bot/src/adapters/log.ts  → need ../..
//   node (built):  packages/bot/dist/main.js          → need ..
// Detect which case we're in by checking the containing directory name.
const _fileDir = path.dirname(fileURLToPath(import.meta.url));
const _packageRoot = path.basename(_fileDir) === "dist"
  ? path.resolve(_fileDir, "..")          // compiled: dist/ → packages/bot/
  : path.resolve(_fileDir, "../..");      // dev:      src/adapters/ → packages/bot/
const LOG_FILE = path.join(_packageRoot, "logs.ndjson");

// ─── Dependencies ─────────────────────────────────────────────────

export type LogAdapterDeps = {
  level: LogLevel;
  nodeEnv: NodeEnv;
};

// ─── Factory ──────────────────────────────────────────────────────

const wrapPino = (instance: pino.Logger): LogAdapter => ({
  trace: (ctx: LogContext, msg: string) => { instance.trace(ctx, msg); },
  debug: (ctx: LogContext, msg: string) => { instance.debug(ctx, msg); },
  info:  (ctx: LogContext, msg: string) => { instance.info(ctx, msg); },
  warn:  (ctx: LogContext, msg: string) => { instance.warn(ctx, msg); },
  error: (ctx: LogContext, msg: string) => { instance.error(ctx, msg); },
  child: (scope: string) => wrapPino(instance.child({ scope })),
  flush: () => new Promise<void>((resolve, reject) => instance.flush((err) => { if (err) reject(err); else resolve(); })),
});

export const createLogAdapter = ({ level, nodeEnv }: LogAdapterDeps): LogAdapter => {
  if (nodeEnv === "development") {
    // Dev: stdout + single log file, truncated on each restart.
    //
    // Useful jq queries:
    //   jq 'select(.scope == "order-manager")' logs.ndjson
    //   jq 'select(.level >= 40)' logs.ndjson   # warn+
    const targets: TransportTargetOptions[] = [
      { target: "pino/file", level, options: { destination: 1 } },
      { target: "pino/file", level, options: { destination: LOG_FILE, append: false } },
    ];
    return wrapPino(pino({ level, transport: { targets } }));
  }

  // Prod: stdout only.
  return wrapPino(pino({ level, transport: { target: "pino/file", options: { destination: 1 } } }));
};
