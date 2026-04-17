/**
 * Re-export the shared Drizzle schema from @polymarket/db.
 *
 * The schema lives in packages/db so both the bot and the dashboard can import
 * it without the dashboard taking a dependency on the bot package.
 */
export * from "@polymarket/db";
