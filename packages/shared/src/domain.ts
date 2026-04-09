/**
 * Re-exports domain types used by both the bot and the dashboard.
 */
export type { MarketId, TokenId } from "../../bot/src/domain/market";

export type {
  LpMarketConfig,
  BinaryLpMarketConfig,
  NegRiskLpMarketConfig,
} from "../../bot/src/domain/config";

export type {
  MarketState,
  BotState,
  CircuitBreakerState,
} from "../../bot/src/domain/state";

export type { TradingMode, Env } from "../../bot/src/domain/env";
