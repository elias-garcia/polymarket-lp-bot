import "dotenv/config";
import type { Hex } from "viem";
import { z } from "zod";
import type { Env } from "./domain/env";

const hexString = z
  .string()
  .startsWith("0x")
  .transform((s): Hex => s as Hex);

const envSchema = z.object({
  TRADING_MODE: z.enum(["paper", "live"]),
  DATABASE_URL: z.string().url(),
  PRIVATE_KEY: hexString,
  RPC_URL: z.string().url(),
  LOG_LEVEL: z.enum(["trace", "debug", "info", "warn", "error", "fatal"]).default("info"),
  NODE_ENV: z.enum(["development", "production", "test"]).default("production"),
  PROXY_WALLET_ADDRESS: hexString.optional(),
});

export const env: Env = envSchema.parse(process.env);
