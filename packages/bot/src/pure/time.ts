/**
 * Pure time helpers — no I/O, no side-effects.
 *
 * `parseWsTimestamp` exists because Polymarket's WS sends `timestamp` as a
 * STRING on every message (see ws-clob.ts schemas: `timestamp: z.string()`)
 * — and on the `TRADE` channel that string is the unix-millis number encoded
 * as a plain decimal string, e.g. `"1713679622676"`.
 *
 * `new Date("1713679622676")` is IMPLEMENTATION-DEFINED and on V8 (Node.js)
 * returns `Invalid Date`. Passing an Invalid Date to drizzle-orm triggers
 * `.toISOString()` under the hood, which throws `RangeError: Invalid time
 * value` and aborts the DB insert. This was the root cause of fill_events
 * rows silently going missing (observed via event-logger: "Failed to write
 * event to DB" / event=order:filled / error="Invalid time value").
 *
 * The helper below coerces the string deterministically:
 *   1. If it parses cleanly as a finite number, treat it as a unix epoch.
 *      Values below ~10^12 are interpreted as seconds (Polymarket's REST
 *      API historically returned seconds), everything else as millis.
 *   2. Otherwise fall through to `new Date(s)` for ISO-8601 strings.
 *   3. If neither path produces a valid Date, fall back to `new Date()`
 *      (= now) so the insert still succeeds, and invoke the optional
 *      `onInvalid` callback so the caller can log a warning.
 */

/** Anything below this is almost certainly seconds (year 2286 in ms = 10^13). */
const SECONDS_THRESHOLD = 1e12;

export function parseWsTimestamp(
  raw: string | number | null | undefined,
  onInvalid?: (raw: unknown) => void,
): Date {
  if (raw === null || raw === undefined || raw === "") {
    onInvalid?.(raw);
    return new Date();
  }

  // Numeric string or number — interpret as unix epoch.
  if (typeof raw === "number" || /^-?\d+(?:\.\d+)?$/.test(raw)) {
    const n = typeof raw === "number" ? raw : Number(raw);
    if (Number.isFinite(n)) {
      const ms = n < SECONDS_THRESHOLD ? n * 1000 : n;
      const d = new Date(ms);
      if (!Number.isNaN(d.getTime())) return d;
    }
  }

  // Fall through: try ISO-8601 or other string formats.
  if (typeof raw === "string") {
    const d = new Date(raw);
    if (!Number.isNaN(d.getTime())) return d;
  }

  onInvalid?.(raw);
  return new Date();
}
