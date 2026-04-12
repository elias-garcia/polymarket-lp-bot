import { getDb } from "./db";
import * as schema from "@polymarket/shared/schema";

export function getEnv(): { DATABASE_URL: string } {
  const url = process.env["DATABASE_URL"];
  if (!url) throw new Error("DATABASE_URL environment variable is not set");
  return { DATABASE_URL: url };
}

export type PolyCredentials = {
  clobUrl: string;
  address: string;
  apiKey: string;
  apiSecret: string;
  apiPassphrase: string;
  /** 0 = EOA, 1 = Magic proxy, 2 = Gnosis Safe proxy. Written by bot on startup. */
  signatureType: number;
  /**
   * Gnosis Safe proxy address (signatureType=2 only).
   * Undefined for plain EOA wallets (signatureType=0).
   * The rewards endpoint requires this address in POLY_ADDRESS, not the EOA.
   */
  proxyAddress?: string;
};

/**
 * Load Polymarket CLOB credentials from the database.
 *
 * The bot writes these to the `wallet_credentials` table on every startup
 * (derived from PRIVATE_KEY). The dashboard reads them from there so no
 * POLY_* environment variables are needed in the dashboard's .env.
 *
 * Returns null if the bot has never been started (table is empty), in which
 * case the cockpit falls back to DB-only data with no live CLOB calls.
 */
export async function getPolyCredentials(): Promise<PolyCredentials | null> {
  const db = getDb();
  const row = await db.query.walletCredentials.findFirst();
  if (!row) return null;
  return {
    clobUrl: row.clobUrl,
    address: row.address,
    apiKey: row.apiKey,
    apiSecret: row.apiSecret,
    apiPassphrase: row.apiPassphrase,
    signatureType: row.signatureType,
    proxyAddress: row.proxyAddress ?? undefined,
  };
}
