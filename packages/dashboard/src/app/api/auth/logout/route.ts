import { NextResponse } from "next/server";
import { clearCookieHeader } from "@/lib/auth";

/**
 * POST /api/auth/logout
 *
 * Clears the session cookie and returns { ok: true }.
 */
export async function POST(): Promise<Response> {
  const response = NextResponse.json({ ok: true });
  response.headers.set("Set-Cookie", clearCookieHeader());
  return response;
}
