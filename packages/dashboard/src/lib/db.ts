import * as schema from "@polymarket/bot/src/db/schema";
import { drizzle } from "drizzle-orm/postgres-js";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { getEnv } from "./env";

// Lazily initialized — deferred until first request so DATABASE_URL
// is not required at build time (next build has no env vars).
let _db: PostgresJsDatabase<typeof schema> | null = null;

export function getDb(): PostgresJsDatabase<typeof schema> {
  if (!_db) {
    const client = postgres(getEnv().DATABASE_URL, {
      max: 5,
      idle_timeout: 30,
      prepare: false,
    });
    _db = drizzle(client, { schema });
  }
  return _db;
}
