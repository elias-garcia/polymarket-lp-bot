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
 *   - order:filled       → "🔔 Fill — <title> BUY 11 @ $0.43 · <tx link>"
 *                          (only emitted on MINED, so always has a tx hash)
 *   - lp:dump-completed  (with tx hash) →
 *       "✅ Dump done — <title> SELL 11 @ $0.42 · cost $0.11 · <tx link>"
 *   - lp:dump-completed  (no tx hash yet) →
 *       "✅ Dump matched — <title> SELL 11 @ $0.42 · cost $0.11
 *        Awaiting on-chain confirmation"
 */
export function createEventNotifier({
  bus,
  store,
  notifier,
  log,
  explorerTxBaseUrl,
}: {
  bus: EventEmitter<BotEvents>;
  store: StateStore;
  notifier: NotifierAdapter;
  log: LogAdapter;
  /**
   * Block-explorer base URL for transaction hashes, with trailing slash.
   * Used to render clickable "tx" links in the Telegram dump-done message.
   * Example: "https://polygonscan.com/tx/".
   */
  explorerTxBaseUrl: string;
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
    // order:filled is only emitted on MINED, so transactionHash is always present.
    const txLink = e.transactionHash
      ? `\n<a href="${explorerTxBaseUrl}${e.transactionHash}">View on Polygonscan</a>`
      : "";
    const msg =
      `🔔 <b>Fill</b>\n` +
      `${esc(title)}\n` +
      `${e.side} ${e.filledSize} YES @ $${e.price.toFixed(2)} = $${total.toFixed(2)}` +
      txLink;
    send(msg);
  };

  const onDumpCompleted = (e: BotEvents["lp:dump-completed"][0]): void => {
    const title = titleFor(e.marketId);
    const total = e.size * e.dumpPrice;
    const baseLines =
      `${esc(title)}\n` +
      `SELL ${e.size} YES @ $${e.dumpPrice.toFixed(2)} = $${total.toFixed(2)}\n` +
      `Spread cost $${e.spreadCost.toFixed(2)}`;

    if (e.transactionHashes.length > 0) {
      // Matched AND on-chain: render each tx hash as a clickable explorer link.
      // Usually there is exactly one hash; render all to stay robust if the
      // exchange ever returns multiple (e.g. split-fill across levels).
      const txLinks = e.transactionHashes
        .map((h, i) => `<a href="${explorerTxBaseUrl}${h}">View on Polygonscan${e.transactionHashes.length > 1 ? ` (${(i + 1).toString()})` : ""}</a>`)
        .join("\n");
      send(`✅ <b>Dump done</b>\n${baseLines}\n${txLinks}`);
    } else {
      // Matched on the exchange but no tx hash yet — the exchange has
      // committed the match internally, chain submission is still pending.
      // We won't receive a follow-up event for the same dump, so this is
      // the only notification the operator gets for this outcome.
      send(
        `✅ <b>Dump matched</b>\n${baseLines}\nAwaiting on-chain confirmation`,
      );
    }
  };

  bus.on("order:filled", onFilled);
  bus.on("lp:dump-completed", onDumpCompleted);

  return {
    destroy(): void {
      bus.off("order:filled", onFilled);
      bus.off("lp:dump-completed", onDumpCompleted);
    },
  };
}
