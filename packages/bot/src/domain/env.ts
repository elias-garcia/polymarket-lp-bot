import type { Hex } from "viem";

export type LogLevel = "trace" | "debug" | "info" | "warn" | "error" | "fatal";
export type NodeEnv = "development" | "production" | "test";
export type TradingMode = "paper" | "live";

export type Env = {
  TRADING_MODE: TradingMode;
  DATABASE_URL: string;
  PRIVATE_KEY: Hex;
  RPC_URL: string;
  LOG_LEVEL: LogLevel;
  NODE_ENV: NodeEnv;
  /**
   * Polymarket proxy wallet address (0x...).
   * Set this after completing the "Enable Trading" setup on polymarket.com.
   * When absent, orders use signatureType=0 (EOA) — functional but not visible in the UI.
   */
  PROXY_WALLET_ADDRESS?: Hex | undefined;

};
