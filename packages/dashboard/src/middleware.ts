/**
 * Next.js middleware — auth gate
 *
 * Runs on every request (edge runtime). Checks the `session` cookie.
 * - Public routes (login page, auth API) → always allowed.
 * - Everything else → must have a valid signed session token or redirect to /login.
 */

import { NextResponse, type NextRequest } from "next/server";
import { SESSION_COOKIE, verifyToken } from "@/lib/auth";

// Routes that don't require authentication
const PUBLIC_PATHS = ["/login", "/api/auth/login"];

export async function middleware(request: NextRequest): Promise<NextResponse> {
  const { pathname } = request.nextUrl;

  // Allow public routes
  if (PUBLIC_PATHS.some((p) => pathname === p || pathname.startsWith(p + "/"))) {
    return NextResponse.next();
  }

  // Allow Next.js internals
  if (pathname.startsWith("/_next") || pathname === "/favicon.ico") {
    return NextResponse.next();
  }

  const secret = process.env["AUTH_SECRET"];
  if (!secret) {
    // Misconfigured — redirect to login; the login page will show an error.
    return NextResponse.redirect(new URL("/login", request.url));
  }

  const token = request.cookies.get(SESSION_COOKIE)?.value ?? "";
  const payload = token ? await verifyToken(token, secret) : null;
  const valid = payload !== null;

  if (!valid) {
    const loginUrl = new URL("/login", request.url);
    // Preserve the original destination so we can redirect back after login
    loginUrl.searchParams.set("from", pathname);
    return NextResponse.redirect(loginUrl);
  }

  return NextResponse.next();
}

export const config = {
  // Match everything except static files
  matcher: ["/((?!_next/static|_next/image|favicon.ico|icon.svg).*)"],
};
