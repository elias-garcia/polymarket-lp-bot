/**
 * Auth helpers — HS256 JWT stored in an HttpOnly session cookie.
 *
 * The JWT is signed with HMAC-SHA256 using the Web Crypto API (edge-compatible).
 * It carries a standard `sub` + `exp` + `iat` payload so any JWT debugger can
 * inspect it, and it's future-proof if you ever want to share it with another
 * service.
 *
 * Env vars:
 *   AUTH_USERNAME   — the only allowed username
 *   AUTH_PASSWORD   — the only allowed password
 *   AUTH_SECRET     — random secret for HMAC signing (min 32 chars recommended;
 *                     generate with: openssl rand -hex 32)
 */

export const SESSION_COOKIE = "session";

/** 7 days */
const MAX_AGE_SECONDS = 60 * 60 * 24 * 7;

// ─── Env ──────────────────────────────────────────────────────────────────────

export function getAuthEnv(): {
  username: string;
  password: string;
  secret: string;
} {
  const username = process.env["AUTH_USERNAME"];
  const password = process.env["AUTH_PASSWORD"];
  const secret = process.env["AUTH_SECRET"];
  if (!username || !password || !secret) {
    throw new Error("AUTH_USERNAME, AUTH_PASSWORD and AUTH_SECRET must be set");
  }
  return { username, password, secret };
}

// ─── JWT primitives ───────────────────────────────────────────────────────────

function b64url(input: ArrayBuffer | string): string {
  const bytes =
    typeof input === "string"
      ? new TextEncoder().encode(input)
      : new Uint8Array(input);
  // btoa is available in both edge and Node ≥ 16
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

function decodeB64url(s: string): Uint8Array {
  const base64 = s.replace(/-/g, "+").replace(/_/g, "/");
  const padded = base64.padEnd(base64.length + ((4 - (base64.length % 4)) % 4), "=");
  const binary = atob(padded);
  return Uint8Array.from(binary, (c) => c.charCodeAt(0));
}

async function importKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
}

// ─── Token ────────────────────────────────────────────────────────────────────

const HEADER = b64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));

export type JwtPayload = {
  sub: string; // username
  iat: number; // issued-at  (unix seconds)
  exp: number; // expiry     (unix seconds)
};

/**
 * Create a signed HS256 JWT for `username`.
 */
export async function createToken(
  username: string,
  secret: string,
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const payload: JwtPayload = {
    sub: username,
    iat: now,
    exp: now + MAX_AGE_SECONDS,
  };
  const data = `${HEADER}.${b64url(JSON.stringify(payload))}`;
  const key = await importKey(secret);
  const sig = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(data),
  );
  return `${data}.${b64url(sig)}`;
}

/**
 * Verify a HS256 JWT. Returns the decoded payload if valid, null otherwise.
 */
export async function verifyToken(
  token: string,
  secret: string,
): Promise<JwtPayload | null> {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [header, payloadB64, sigB64] = parts as [string, string, string];

  // Verify signature
  const key = await importKey(secret);
  const data = new TextEncoder().encode(`${header}.${payloadB64}`);
  const sig = decodeB64url(sigB64);
  const valid = await crypto.subtle.verify("HMAC", key, sig.buffer as ArrayBuffer, data);
  if (!valid) return null;

  // Decode and check expiry
  let payload: JwtPayload;
  try {
    payload = JSON.parse(
      new TextDecoder().decode(decodeB64url(payloadB64)),
    ) as JwtPayload;
  } catch {
    return null;
  }

  const now = Math.floor(Date.now() / 1000);
  if (payload.exp < now || payload.iat > now + 60) return null; // expired or future-dated

  return payload;
}

// ─── Cookie helpers ───────────────────────────────────────────────────────────

/** Set-Cookie header value that installs the session JWT. */
export function sessionCookieHeader(token: string): string {
  return [
    `${SESSION_COOKIE}=${token}`,
    `Path=/`,
    `HttpOnly`,
    `SameSite=Lax`,
    `Max-Age=${MAX_AGE_SECONDS}`,
  ].join("; ");
}

/** Set-Cookie header value that clears the session cookie. */
export function clearCookieHeader(): string {
  return [
    `${SESSION_COOKIE}=`,
    `Path=/`,
    `HttpOnly`,
    `SameSite=Lax`,
    `Max-Age=0`,
  ].join("; ");
}
