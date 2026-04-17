export const dynamic = "force-dynamic";

import { getDb } from "@/lib/db";
import { NextResponse } from "next/server";
import * as schema from "@polymarket/bot/src/db/schema";

/**
 * POST /api/control
 *
 * Write a pending command to the supervisor singleton row.
 * The supervisor polls this every few seconds and acts on it.
 *
 * Body: { command: "pause" | "resume" | "restart" }
 *
 * Returns: { ok: true }
 */
export async function POST(request: Request): Promise<Response> {
  const db = getDb();

  let body: { command?: unknown };
  try {
    body = (await request.json()) as { command?: unknown };
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const command = body.command;
  if (command !== "pause" && command !== "resume" && command !== "restart") {
    return NextResponse.json(
      { error: "command must be one of: pause, resume, restart" },
      { status: 400 },
    );
  }

  try {
    const now = new Date();
    await db
      .insert(schema.botControl)
      .values({
        id: "singleton",
        status: "running",      // will be overwritten by supervisor
        pendingCommand: command,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: schema.botControl.id,
        set: { pendingCommand: command, updatedAt: now },
      });

    return NextResponse.json({ ok: true });
  } catch (err) {
    console.error("POST /api/control error:", err);
    return NextResponse.json(
      { error: "Failed to write control command" },
      { status: 500 },
    );
  }
}
