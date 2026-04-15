import type EventEmitter from "eventemitter3";
import type { BotEvents } from "../domain/events";
import type { NotifierAdapter } from "../adapters/notifier";
import type { StateStore } from "./state";
import type { LogAdapter } from "../domain/log";

export type EventNotifier = {
  /** Stop listening to bus events. */
  destroy(): void;
};

/**
 * Escape HTML special chars so market titles like "A < B" render correctly
 * when Telegram parses the message with parse_mode: "HTML".
 */
function esc(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/**
 * Subscribes to fill / dump events and forwards concise human-readable
 * alerts to a Notifier (e.g. Telegram). Fire-and-forget — the notifier
 * itself never throws, but we still wrap in a try/catch defensively.
 *
 * Events covered:
 *   - order:filled       → "🔔 Fill — <title> BUY 11 @ $0.43"
 *   - lp:dump-completed  → "✅ Dump done — <title> SELL 11 @ $0.42 · cost $0.11"
 *   - lp:dump-failed     → "❌ Dump FAILED — <title> SELL 11 after 3 attempts"
 */
export function createEventNotifier({
  bus,
  store,
  notifier,
  log,
}: {
  bus: EventEmitter<BotEvents>;
  store: StateStore;
  notifier: NotifierAdapter;
  log: LogAdapter;
}): EventNotifier {
  function titleFor(marketId: string): string {
    const cfg = store.getState().marketConfigs[marketId];
    return cfg?.title ?? marketId.slice(0, 10) + "…";
  }

  function send(msg: string): void {
    notifier.notify(msg).catch((e: unknown) => {
      const error = e instanceof Error ? e.message : String(e);
      log.warn({ error }, "Notifier rejected");
    });
  }

  const onFilled = (e: BotEvents["order:filled"][0]): void => {
    const title = titleFor(e.marketId);
    const total = e.filledSize * e.price;
    const msg =
      `🔔 <b>Fill</b>\n` +
      `${esc(title)}\n` +
      `${e.side} ${e.filledSize} YES @ $${e.price.toFixed(2)} = $${total.toFixed(2)}`;
    send(msg);
  };

  const onDumpCompleted = (e: BotEvents["lp:dump-completed"][0]): void => {
    const title = titleFor(e.marketId);
    const total = e.size * e.dumpPrice;
    const msg =
      `✅ <b>Dump done</b>\n` +
      `${esc(title)}\n` +
      `SELL ${e.size} YES @ $${e.dumpPrice.toFixed(2)} = $${total.toFixed(2)}\n` +
      `Spread cost $${e.spreadCost.toFixed(2)}`;
    send(msg);
  };

  const onDumpFailed = (e: BotEvents["lp:dump-failed"][0]): void => {
    const title = titleFor(e.marketId);
    const msg =
      `❌ <b>Dump FAILED</b>\n` +
      `${esc(title)}\n` +
      `${e.dumpSide} ${e.size} YES · ${e.attempts} attempts — manual cleanup required`;
    send(msg);
  };

  bus.on("order:filled", onFilled);
  bus.on("lp:dump-completed", onDumpCompleted);
  bus.on("lp:dump-failed", onDumpFailed);

  return {
    destroy(): void {
      bus.off("order:filled", onFilled);
      bus.off("lp:dump-completed", onDumpCompleted);
      bus.off("lp:dump-failed", onDumpFailed);
    },
  };
}
