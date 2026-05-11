export const dynamic = "force-dynamic";

import { getDb } from "@/lib/db";
import { NextResponse } from "next/server";
import * as schema from "@polymarket/db";
import { desc, eq } from "drizzle-orm";

/**
 * GET /api/config
 *
 * Returns the current bot configuration and supervisor status.
 * Response shape:
 * {
 *   config: BotConfigRow | null,   // latest saved config (null = using hardcoded defaults)
 *   control: BotControlRow,         // supervisor singleton (status, pendingCommand, …)
 * }
 */
export async function GET(): Promise<Response> {
  const db = getDb();

  try {
    const [configRows, controlRows] = await Promise.all([
      db
        .select()
        .from(schema.botConfig)
        .orderBy(desc(schema.botConfig.id))
        .limit(1),
      db
        .select()
        .from(schema.botControl)
        .where(eq(schema.botControl.id, "singleton"))
        .limit(1),
    ]);

    const config = configRows[0] ?? null;
    const control = controlRows[0] ?? {
      id: "singleton",
      status: "stopped",
      pendingCommand: null,
      activeConfigId: null,
      lastStartedAt: null,
      lastStoppedAt: null,
      crashReason: null,
      updatedAt: new Date(),
    };

    return NextResponse.json({ config, control });
  } catch (err) {
    console.error("GET /api/config error:", err);
    return NextResponse.json(
      { error: "Failed to load bot config" },
      { status: 500 },
    );
  }
}

/**
 * POST /api/config
 *
 * Save a new bot-config version and queue a restart command so the supervisor
 * picks up the new values.
 *
 * Body: all tunable fields (see BotConfigRow minus id/createdAt).
 * Returns: { configId: number } — the id of the newly inserted row.
 */
export async function POST(request: Request): Promise<Response> {
  const db = getDb();

  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  // Basic presence validation — every required field must be present.
  const required = [
    "depthShieldMultiplier", "depthShieldMinUsdc", "stopLossThreshold",
    "totalCapital", "bypassMinOrderSizeCheck",
    "pollIntervalMs", "minRatePerDay", "maxActiveMarkets",
    "tickIntervalMs", "unwindIntervalMs",
  ] as const;

  for (const field of required) {
    if (body[field] === undefined || body[field] === null) {
      return NextResponse.json(
        { error: `Missing required field: ${field}` },
        { status: 400 },
      );
    }
  }

  try {
    // Insert new config row.
    const [inserted] = await db
      .insert(schema.botConfig)
      .values({
        createdAt: new Date(),
        depthShieldMultiplier: String(body.depthShieldMultiplier),
        depthShieldMinUsdc: String(body.depthShieldMinUsdc),
        // Nullable: null/empty → hardcoded default; 0 → strict gate;
        // (0, 0.5] → admit at (1 − tolerance) × shield. Bounds enforced
        // client-side; the column has no DB constraint so a bad value
        // would still persist — relying on settings-view validation.
        depthShieldTolerancePct:
          body.depthShieldTolerancePct != null && body.depthShieldTolerancePct !== ""
            ? String(body.depthShieldTolerancePct) : null,
        stopLossThreshold: String(body.stopLossThreshold),
        totalCapital: String(body.totalCapital),
        bypassMinOrderSizeCheck: Boolean(body.bypassMinOrderSizeCheck),
        pollIntervalMs: Number(body.pollIntervalMs),
        fastScanIntervalMs: body.fastScanIntervalMs != null
          ? Number(body.fastScanIntervalMs) : null,
        minRatePerDay: String(body.minRatePerDay),
        maxActiveMarkets: Number(body.maxActiveMarkets),
        // allowedTagSlugs is hardcoded in the bot's config.ts — write null
        // so the column stays empty for new rows. The bot's config-loader
        // ignores this column regardless of value.
        allowedTagSlugs: null,
        // Scanner mode toggle — null falls back to the bot's hardcoded
        // default ("sports") in the loader. Defensive normalisation rejects
        // bad strings here as well as in the bot, but the bot's
        // validateConfig is the authoritative gate.
        scannerMode:
          body.scannerMode === "sports" || body.scannerMode === "all"
            ? body.scannerMode
            : null,
        skipMarketsStartingWithinHours: body.skipMarketsStartingWithinHours != null
          ? String(body.skipMarketsStartingWithinHours) : null,
        absentScanTolerance: body.absentScanTolerance != null
          ? Number(body.absentScanTolerance) : null,
        hysteresisMarginPct: body.hysteresisMarginPct != null
          ? String(body.hysteresisMarginPct) : null,
        orderSizingTolerancePct: body.orderSizingTolerancePct != null
          ? String(body.orderSizingTolerancePct) : null,
        tickIntervalMs: Number(body.tickIntervalMs),
        unwindIntervalMs: Number(body.unwindIntervalMs),
        // Nullable: null → hardcoded default; 0 → feature disabled; >0 → repost interval.
        periodicRepostIntervalMs: body.periodicRepostIntervalMs != null
          ? Number(body.periodicRepostIntervalMs) : null,
        // Nullable: null/empty → hardcoded default (8h); 0 → gate disabled;
        // >0 → force-FAK when within N hours of event start.
        preEventFakThresholdHours:
          body.preEventFakThresholdHours != null && body.preEventFakThresholdHours !== ""
            ? String(body.preEventFakThresholdHours) : null,
        // Nullable: null/empty → hardcoded default (0.05); saved value
        // (including 0) overrides. The bot's validateConfig caps the
        // sum stopLossThreshold + maxDumpSlippage strictly below 0.5
        // so a misconfigured pair fails at boot.
        maxDumpSlippage:
          body.maxDumpSlippage != null && body.maxDumpSlippage !== ""
            ? String(body.maxDumpSlippage) : null,
        // Operating mode — null falls back to the bot's hardcoded default
        // ("normal") in the loader. Defensive normalisation rejects bad
        // strings here as well as in the bot's validateConfig (which is
        // the authoritative gate). In "unwind_only" the bot skips the
        // reward-scanner / LP-spread / order-manager engines so no new
        // quotes are placed; existing positions still drain.
        operatingMode:
          body.operatingMode === "normal" || body.operatingMode === "unwind_only"
            ? body.operatingMode
            : null,
      })
      .returning({ id: schema.botConfig.id });

    const configId = inserted!.id;

    // Queue restart so the supervisor applies the new config.
    const now = new Date();
    await db
      .insert(schema.botControl)
      .values({
        id: "singleton",
        status: "running",
        pendingCommand: "restart",
        activeConfigId: configId,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: schema.botControl.id,
        set: { pendingCommand: "restart", updatedAt: now },
      });

    return NextResponse.json({ configId });
  } catch (err) {
    console.error("POST /api/config error:", err);
    return NextResponse.json(
      { error: "Failed to save config" },
      { status: 500 },
    );
  }
}
