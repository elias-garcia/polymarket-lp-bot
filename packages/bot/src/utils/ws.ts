import WebSocket from "ws";
import type { LogAdapter } from "../domain/log";

// ─── Constants ──────────────────────────────────────────────────

const PING_INTERVAL_MS = 10_000;
const PONG_TIMEOUT_MS = 5_000;

/** Reconnect backoff: 1s → 2s → 4s → 8s → … → 30s cap. */
const RECONNECT_BASE_MS = 1_000;
const RECONNECT_MAX_MS = 30_000;
/** Stop reconnecting after this many consecutive failures. */
const MAX_RECONNECT_ATTEMPTS = 20;

// ─── Managed Connection ─────────────────────────────────────────

export type ManagedConnectionOpts = Readonly<{
  url: string;
  label: string;
  log: LogAdapter;
  onMessage: (data: unknown) => void;
  /** Called after a successful reconnect so the caller can re-subscribe. */
  onReconnect?: () => void;
}>;

export type ManagedConnection = {
  readonly open: () => Promise<void>;
  readonly close: () => void;
  readonly send: (payload: Record<string, unknown>) => void;
  readonly isOpen: () => boolean;
};

/**
 * Redact sensitive fields (API keys, secrets, passphrases) from a payload
 * before logging. Shallow clone — only redacts top-level `auth` object.
 */
function redactPayload(payload: Record<string, unknown>): Record<string, unknown> {
  if (typeof payload["auth"] !== "object" || payload["auth"] === null) {
    return payload;
  }
  return { ...payload, auth: "[REDACTED]" };
}

export const createManagedConnection = (
  opts: ManagedConnectionOpts,
): ManagedConnection => {
  let ws: WebSocket | null = null;
  let pingTimer: NodeJS.Timeout | null = null;
  let pongTimer: NodeJS.Timeout | null = null;
  let reconnectTimer: NodeJS.Timeout | null = null;
  let isCloseIntentional = false;
  let reconnectAttempt = 0;

  // ── timer management ──

  const clearTimers = (): void => {
    if (pingTimer !== null) {
      clearInterval(pingTimer);
      pingTimer = null;
    }
    if (pongTimer !== null) {
      clearTimeout(pongTimer);
      pongTimer = null;
    }
  };

  const clearPongTimer = (): void => {
    if (pongTimer !== null) {
      clearTimeout(pongTimer);
      pongTimer = null;
    }
  };

  // ── heartbeat ──

  const startHeartbeat = (socket: WebSocket): void => {
    pingTimer = setInterval(() => {
      if (socket.readyState !== WebSocket.OPEN) {
        return;
      }

      opts.log.trace({ channel: opts.label }, "Sending ping");
      socket.ping();

      pongTimer = setTimeout(() => {
        opts.log.warn({ channel: opts.label }, "Pong timeout — terminating socket");
        clearTimers();
        socket.terminate();
        // terminate triggers the "close" event → scheduleReconnect
      }, PONG_TIMEOUT_MS);
    }, PING_INTERVAL_MS);
  };

  // ── reconnect ──

  const scheduleReconnect = (): void => {
    if (isCloseIntentional) {
      return;
    }

    if (reconnectAttempt >= MAX_RECONNECT_ATTEMPTS) {
      opts.log.error(
        { channel: opts.label, attempts: reconnectAttempt },
        "Max reconnect attempts reached — triggering graceful shutdown.",
      );
      // Set isCloseIntentional so any pending doConnect().catch() callbacks
      // that call scheduleReconnect() again bail out immediately, preventing
      // the uncaughtException from firing multiple times.
      isCloseIntentional = true;
      // Throw via nextTick so the process uncaughtException handler fires,
      // triggering the graceful shutdown path (cancel all orders, stop engines).
      // A bot that can't receive fill events must not keep running silently.
      process.nextTick(() => {
        throw new Error(
          `WebSocket channel "${opts.label}" failed to reconnect after ${MAX_RECONNECT_ATTEMPTS} attempts — shutting down`,
        );
      });
      return;
    }

    const delayMs = Math.min(
      RECONNECT_BASE_MS * Math.pow(2, reconnectAttempt),
      RECONNECT_MAX_MS,
    );
    reconnectAttempt++;

    opts.log.info(
      {
        channel: opts.label,
        attempt: reconnectAttempt,
        maxAttempts: MAX_RECONNECT_ATTEMPTS,
        delayMs,
      },
      "Scheduling reconnect",
    );

    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      void doConnect()
        .then(() => {
          reconnectAttempt = 0;
          opts.log.info({ channel: opts.label }, "Reconnected successfully");
          opts.onReconnect?.();
        })
        .catch((err: unknown) => {
          opts.log.warn({ channel: opts.label, err }, "Reconnect attempt failed");
          scheduleReconnect();
        });
    }, delayMs);
  };

  // ── connect ──

  const doConnect = (): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      const socket = new WebSocket(opts.url);
      ws = socket;

      socket.on("open", () => {
        opts.log.info({ channel: opts.label }, "Connected");
        startHeartbeat(socket);
        resolve();
      });

      socket.on("pong", clearPongTimer);

      socket.on("message", (data) => {
         
        const raw = data.toString("utf8");
        try {
          const parsed = JSON.parse(raw) as Record<string, unknown>;
          opts.log.debug(
            { channel: opts.label, raw: redactPayload(parsed) },
            "WS ← recv",
          );
          opts.onMessage(parsed);
        } catch {
          opts.log.warn({ channel: opts.label, raw }, "WS ← recv (non-JSON)");
        }
      });

      socket.on("close", (code, reason) => {
        opts.log.info({ channel: opts.label, code, reason: reason.toString() }, "Closed");
        clearTimers();
        ws = null;
        scheduleReconnect();
      });

      socket.on("error", (err) => {
        opts.log.error({ err, channel: opts.label }, "Socket error");
        // Terminate immediately to release TLS/SecureContext memory.
        // Without this, failed connection attempts leak ~4KB each,
        // which compounds into GB over thousands of retries.
        socket.terminate();
        ws = null;
        reject(err);
      });
    });

  // ── public API ──

  return {
    open: () => {
      isCloseIntentional = false;
      reconnectAttempt = 0;
      return doConnect();
    },

    close: () => {
      isCloseIntentional = true;
      clearTimers();
      if (reconnectTimer !== null) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      if (ws !== null) {
        ws.close();
        ws = null;
      }
    },

    send: (payload) => {
      if (ws && ws.readyState === WebSocket.OPEN) {
        opts.log.debug(
          { channel: opts.label, payload: redactPayload(payload) },
          "WS → send",
        );
        ws.send(JSON.stringify(payload));
      } else {
        opts.log.warn(
          { channel: opts.label, payload: redactPayload(payload), readyState: ws?.readyState },
          "WS → send skipped (not open)",
        );
      }
    },

    isOpen: () => ws?.readyState === WebSocket.OPEN,
  };
};
