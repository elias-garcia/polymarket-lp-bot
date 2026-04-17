import path from "node:path";
import pino from "pino";
import type { TransportTargetOptions } from "pino";
import type { LogAdapter, LogContext } from "../domain/log";
import type { LogLevel, NodeEnv } from "../domain/env";

// Absolute path to logs.ndjson — always in packages/bot/ regardless of the
// working directory the process was started from.
// __dirname is dist/adapters/ in compiled output — ../.. reaches packages/bot/.
const LOG_FILE = path.join(__dirname, "../..", "logs.ndjson");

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
    // NOTE: pino does not allow formatters.level with transport.targets (worker
    // thread restriction), so level is emitted as a number here:
    //   10=trace  20=debug  30=info  40=warn  50=error  60=fatal
    //
    // Useful jq queries:
    //   jq 'select(.scope == "order-manager")' logs.ndjson
    //   jq 'select(.level >= 40)' logs.ndjson          # warn / error / fatal
    //   jq 'select(.time >= "2025-04-17T10:00:00Z")' logs.ndjson
    const targets: TransportTargetOptions[] = [
      { target: "pino/file", level, options: { destination: 1 } },
      { target: "pino/file", level, options: { destination: LOG_FILE, append: false } },
    ];
    return wrapPino(pino({ level, timestamp: pino.stdTimeFunctions.isoTime, base: { pid: process.pid }, transport: { targets } }));
  }

  // Prod: stdout only.
  return wrapPino(pino({ level, timestamp: pino.stdTimeFunctions.isoTime, base: { pid: process.pid }, formatters: { level: (label) => ({ level: label }) }, transport: { target: "pino/file", options: { destination: 1 } } }));
};
