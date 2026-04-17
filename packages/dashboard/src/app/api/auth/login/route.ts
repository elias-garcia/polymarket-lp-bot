import { NextResponse } from "next/server";
import {
  getAuthEnv,
  createToken,
  sessionCookieHeader,
} from "@/lib/auth";

/**
 * POST /api/auth/login
 *
 * Body: { username: string; password: string }
 * On success: sets HttpOnly session cookie and returns { ok: true }
 * On failure: 401 with { error: string }
 */
export async function POST(request: Request): Promise<Response> {
  let body: { username?: unknown; password?: unknown };
  try {
    body = (await request.json()) as { username?: unknown; password?: unknown };
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }

  let env: ReturnType<typeof getAuthEnv>;
  try {
    env = getAuthEnv();
  } catch {
    return NextResponse.json(
      { error: "Server is not configured for authentication" },
      { status: 500 },
    );
  }

  const { username, password, secret } = env;

  if (body.username !== username || body.password !== password) {
    // Small delay to resist brute-force
    await new Promise((r) => setTimeout(r, 300));
    return NextResponse.json(
      { error: "Invalid username or password" },
      { status: 401 },
    );
  }

  const token = await createToken(username, secret);

  const response = NextResponse.json({ ok: true });
  response.headers.set("Set-Cookie", sessionCookieHeader(token));
  return response;
}
