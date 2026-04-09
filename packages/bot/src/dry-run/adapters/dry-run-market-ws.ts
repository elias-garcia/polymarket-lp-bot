import type { TokenId } from "../../domain/market";
import type {
  WsClobMarketAdapter,
  MarketMessageHandler,
  MarketMessage,
} from "../../adapters/ws-clob";

// ─── Trade tap callback ─────────────────────────────────────────

export type TradeTapHandler = (trade: {
  marketId: string;
  tokenId: string;
  price: number;
  size: number;
  takerSide: "BUY" | "SELL";
}) => void;

// ─── Dependencies ────────────────────────────────────────────────

export type DryRunMarketWsAdapterDeps = {
  real: WsClobMarketAdapter;
  onTrade: TradeTapHandler;
};

// ─── Factory ─────────────────────────────────────────────────────

/**
 * Wraps a real WsClobMarketAdapter for dry-run mode.
 *
 * Intercepts the `connect(onMessage)` call to tap trade-related messages
 * for the fill simulator. The original onMessage callback receives
 * messages unchanged — the DataFeedEngine works identically.
 */
export function createDryRunMarketWsAdapter({
  real,
  onTrade,
}: DryRunMarketWsAdapterDeps): WsClobMarketAdapter {
  function wrapHandler(originalHandler: MarketMessageHandler): MarketMessageHandler {
    return (msg: MarketMessage) => {
      // Forward to DataFeedEngine first (unchanged)
      originalHandler(msg);

      // Tap trade data for fill simulator
      switch (msg.event_type) {
        case "price_change":
          for (const change of msg.price_changes) {
            if (change.price > 0 && change.size > 0) {
              onTrade({
                marketId: msg.market,
                tokenId: change.asset_id,
                price: change.price,
                size: change.size,
                takerSide: change.side,
              });
            }
          }
          break;

        case "last_trade_price":
          if (msg.price > 0) {
            onTrade({
              marketId: msg.market,
              tokenId: msg.asset_id,
              price: msg.price,
              size: msg.size ?? 0,
              takerSide: msg.side,
            });
          }
          break;

        case "book":
        case "tick_size_change":
        case "best_bid_ask":
          // No trade data to tap for fill simulation
          break;
      }
    };
  }

  return {
    connect(
      initialTokenIds: ReadonlyArray<TokenId>,
      onMessage: MarketMessageHandler,
    ): Promise<void> {
      return real.connect(initialTokenIds, wrapHandler(onMessage));
    },
    disconnect: () => {
      real.disconnect();
    },
    subscribe: (tokenId: TokenId) => {
      real.subscribe(tokenId);
    },
    unsubscribe: (tokenId: TokenId) => {
      real.unsubscribe(tokenId);
    },
    isConnected: () => real.isConnected(),
    getSubscribedTokens: () => real.getSubscribedTokens(),
  };
}
