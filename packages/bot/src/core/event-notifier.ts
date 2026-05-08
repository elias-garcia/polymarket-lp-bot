import type EventEmitter from "eventemitter3";
import type { BotEvents } from "../domain/events";
import type { NotifierAdapter } from "../adapters/notifier";
import type { StateStore } from "./state";
import type { LogAdapter } from "../domain/log";
import { formatPriceForTick, marketLink, shortMarketId } from "../pure/telegram-format";

/** Default tick when marketConfig is unavailable — matches initialMarketState. */
const DEFAULT_TICK_SIZE = 0.01;

export type EventNotifier = {
  /** Stop listening to bus events. */
  destroy(): void;
};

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
  /**
   * Build the market-title line — an HTML anchor to the Polymarket event
   * page when the config has a slug, plain escaped title otherwise. Falls
   * back to a truncated marketId hex when no config is loaded yet (first
   * scanner cycle or out-of-band fills).
   */
  function titleLine(marketId: string): string {
    const cfg = store.getState().marketConfigs[marketId];
    const title = cfg?.title ?? shortMarketId(marketId);
    return marketLink(title, cfg?.eventSlug);
  }

  function send(msg: string): void {
    notifier.notify(msg).catch((e: unknown) => {
      const error = e instanceof Error ? e.message : String(e);
      log.warn({ error }, "Notifier rejected");
    });
  }

  const onFilled = (e: BotEvents["order:filled"][0]): void => {
    // SELL fills are surfaced via the dedicated `✅ Dump done` / `✅ Dump
    // matched` telegrams below — sending both would duplicate the same
    // size+price+pnl line under two different headers. The fill-handler
    // still emits order:filled for SELLs so the audit log (fill_events)
    // captures every leg; we just skip the per-fill ping for them.
    if (e.side !== "BUY") return;
    const total = e.filledSize * e.price;
    // YES vs NO label — under two-sided quoting we BUY both sides so the
    // operator needs to know which leg filled. Derived from marketConfigs
    // by matching the fill's tokenId against yesTokenId.
    // Also pulls tickSize so prices display at the market's actual grid
    // precision (3dp on tickSize 0.001 markets, otherwise 2dp). Falls
    // back to the 0.01 default when the config isn't loaded — covers
    // boot-time orphan fills where marketConfigs is still being hydrated.
    const cfg = store.getState().marketConfigs[e.marketId];
    const sideLabel = cfg?.yesTokenId === e.tokenId ? "YES" : "NO";
    const tickSize = cfg?.tickSize ?? DEFAULT_TICK_SIZE;
    // order:filled is emitted on WS CONFIRMED, so transactionHash is always present.
    const txLink = e.transactionHash
      ? `\n<a href="${explorerTxBaseUrl}${e.transactionHash}">View on Polygonscan</a>`
      : "";
    const msg =
      `🔔 <b>Fill</b>\n` +
      `${titleLine(e.marketId)}\n` +
      `BUY ${e.filledSize} ${sideLabel} @ $${formatPriceForTick(e.price, tickSize)} = $${total.toFixed(2)}` +
      txLink;
    send(msg);
  };

  const onDumpCompleted = (e: BotEvents["lp:dump-completed"][0]): void => {
    const total = e.size * e.dumpPrice;
    // YES vs NO label — derived from marketConfigs so a NO-side dump (rare
    // but possible when two-sided quoting is enabled) reads correctly.
    const cfg = store.getState().marketConfigs[e.marketId];
    const sideLabel = cfg?.yesTokenId === e.tokenId ? "YES" : "NO";
    const tickSize = cfg?.tickSize ?? DEFAULT_TICK_SIZE;
    const baseLines =
      `${titleLine(e.marketId)}\n` +
      `SELL ${e.size} ${sideLabel} @ $${formatPriceForTick(e.dumpPrice, tickSize)} = $${total.toFixed(2)}\n` +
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
