import { NextResponse, type NextFetchEvent, type NextRequest } from "next/server";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { clerkMiddleware } from "@clerk/nextjs/server";
import { selectAuthMode } from "@/lib/auth/mode";
import { decideAccess, deniedResponse } from "@/lib/auth/gate";
import { canonicalRedirect, classifyPath, isApiPath, legacyHostRedirect, rewriteSluggedPath } from "@/lib/auth/paths";
import { accountUrl, authorizedParties, parseApps } from "@/lib/auth/account";
import { getPrincipal, getProjectTenant } from "@/services/access";
import { ACTOR_HEADER } from "@/lib/auth/actor";
import { randomBytes } from "node:crypto";
import { enforceCsp, scriptPolicy } from "@/lib/csp";

/**
 * The gate in front of every route (Next 16 renamed `middleware` to `proxy`).
 * Which gate runs is decided once per process by `selectAuthMode` (src/lib/auth/mode.ts):
 *
 * - clerk     — Clerk sessions from the shared Xark Accounts instance (src/lib/auth/account.ts).
 *               Every page and /api route needs a signed-in user except the machine routes,
 *               /sign-in, /sign-up and /api/health. Pages redirect (302) to account.xark.io/sign-in,
 *               API calls get a 401. A signed-in user without the `apps.creative` claim (and not
 *               `apps.account === "super_admin"`) is sent to account.xark.io/no-access (API: 403).
 *               Data is isolated per account
 *               (src/lib/auth/gate.ts): an owner (master admin) reaches everything; a member only
 *               reaches projects in workspaces they own and never the admin areas, and a blocked
 *               account is sent to /blocked. The proxy runs on the Node.js runtime (Next 16
 *               default), so the lookups read the DB via Prisma with short caches. The Cloudflare
 *               Access check is skipped entirely.
 * - cf-access — creative.xark.io behind Cloudflare Access. The same deployment is also reachable
 *               on its *.vercel.app aliases, which skip Access, so every request must carry a valid
 *               Access JWT whatever host it arrived on.
 * - none      — no gate (local dev).
 * - locked    — AUTH_PROVIDER names a provider that isn't configured: refuse rather than fail open.
 *
 * Machine routes (/api/worker, /api/cron, /api/local-files) are exempt in every mode: local
 * workers, Vercel Cron and Blob upload callbacks each check their own token.
 */
const AUTH = selectAuthMode(process.env);
if (AUTH.mode === "locked") console.error(`[auth] every non-machine route is locked: ${AUTH.reason}`);

/**
 * Strip a brand slug from /projects/<slug>-<cuid> (see src/lib/auth/paths.ts), and pass on who is
 * acting (ACTOR_HEADER = their AppUser.id) so a coworker's spend on a shared project is billed to
 * their own allowance (src/services/ops/actor.ts). A client-sent copy of that header is always
 * dropped first — only the proxy may set it.
 */
function continueRequest(request: NextRequest, actorId: string | null = null): NextResponse {
  const headers = new Headers(request.headers);
  headers.delete(ACTOR_HEADER);
  if (actorId) headers.set(ACTOR_HEADER, actorId);
  const target = rewriteSluggedPath(request.nextUrl.pathname);
  if (!target) return NextResponse.next({ request: { headers } });
  const url = request.nextUrl.clone();
  url.pathname = target;
  return NextResponse.rewrite(url, { request: { headers } });
}

// ── Clerk ────────────────────────────────────────────────────────────────────
const SIGN_IN_URL = `${accountUrl()}/sign-in`;
const SIGN_UP_URL = `${accountUrl()}/sign-up`;
// Production: creative.account.xark.io. Browsers on any other host are sent there (a production
// Clerk instance can't issue sessions on the *.vercel.app aliases); only it and the sibling apps on
// the shared instance (authorizedParties, src/lib/auth/account.ts) may present sessions.
// The old host, creative.xark.io, 301s there before any auth work (legacyHostRedirect).
const CANONICAL_HOST = process.env.AUTH_CANONICAL_HOST?.trim() || undefined;

const clerkGate =
  AUTH.mode === "clerk"
    ? clerkMiddleware(
        async (auth, request) => {
          if (classifyPath(request.nextUrl.pathname) === "protected") {
            const { userId, sessionClaims } = await auth();
            const decision = await decideAccess({
              pathname: request.nextUrl.pathname,
              method: request.method,
              search: request.nextUrl.search,
              userId,
              apps: parseApps(sessionClaims?.apps),
              principalOf: getPrincipal,
              projectTenant: getProjectTenant,
            });
            if (decision !== "allow") return deniedResponse(decision, request);
            // Allowed and signed in: the principal is cached from decideAccess, so this is free.
            const actor = userId ? await getPrincipal(userId).catch(() => null) : null;
            return continueRequest(request, actor?.appUserId ?? null);
          }
          return continueRequest(request);
        },
        {
          signInUrl: SIGN_IN_URL,
          signUpUrl: SIGN_UP_URL,
          ...(CANONICAL_HOST ? { authorizedParties: authorizedParties(CANONICAL_HOST) } : {}),
        },
      )
    : null;

// ── Cloudflare Access ────────────────────────────────────────────────────────
const ACCESS_TEAM_DOMAIN = process.env.CF_ACCESS_TEAM_DOMAIN?.replace(/\/+$/, "");
const ACCESS_AUD = process.env.CF_ACCESS_AUD;
// Canonical Access-protected host; browsers on any other host get sent here.
const ACCESS_HOST = process.env.CF_ACCESS_HOST;

const accessJwks =
  AUTH.mode === "cf-access" && ACCESS_TEAM_DOMAIN
    ? createRemoteJWKSet(new URL(`${ACCESS_TEAM_DOMAIN}/cdn-cgi/access/certs`))
    : null;

async function hasValidAccessJwt(request: NextRequest): Promise<boolean> {
  const token =
    request.headers.get("cf-access-jwt-assertion") ?? request.cookies.get("CF_Authorization")?.value;
  if (!token || !accessJwks) return false;
  try {
    await jwtVerify(token, accessJwks, { issuer: ACCESS_TEAM_DOMAIN, audience: ACCESS_AUD });
    return true;
  } catch {
    return false;
  }
}

function denyAccess(request: NextRequest): NextResponse {
  const { pathname, search } = request.nextUrl;
  if (isApiPath(pathname)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  // Redirect only off-host, or a stale token on the Access host would loop.
  if (ACCESS_HOST && request.nextUrl.hostname !== ACCESS_HOST) {
    return NextResponse.redirect(`https://${ACCESS_HOST}${pathname}${search}`);
  }
  return new NextResponse("Unauthorized", { status: 401 });
}

// ── Gate ─────────────────────────────────────────────────────────────────────
async function routeProxy(request: NextRequest, event: NextFetchEvent) {
  const { pathname, search } = request.nextUrl;
  const kind = classifyPath(pathname);
  // Lock machine routes too in an unconfigured preview: inherited production
  // worker/cron keys must not grant access to production data or AI providers.
  if (process.env.VERCEL_ENV === "preview" && AUTH.mode === "locked") {
    return new NextResponse("Preview is not configured", { status: 503 });
  }
  if (kind === "machine") return continueRequest(request);
  if (pathname === "/api/csp-report") return continueRequest(request);
  const legacy = legacyHostRedirect(request.nextUrl.hostname, pathname, search, CANONICAL_HOST);
  if (legacy) return NextResponse.redirect(legacy, 301);

  // Legal documents have a static, auth-free root layout; no Clerk cookies or
  // session lookup may turn these public pages into uncachable responses.
  if (/^\/(terms|privacy)\/?$/.test(pathname)) {
    const redirect = canonicalRedirect(request.nextUrl.hostname, pathname, search, CANONICAL_HOST);
    return redirect ? NextResponse.redirect(redirect, 308) : continueRequest(request);
  }

  switch (AUTH.mode) {
    case "clerk": {
      const redirect = canonicalRedirect(request.nextUrl.hostname, pathname, search, CANONICAL_HOST);
      if (redirect) return NextResponse.redirect(redirect, 308);
      return clerkGate!(request, event);
    }
    case "cf-access":
      if (!(await hasValidAccessJwt(request))) return denyAccess(request);
      return continueRequest(request);
    case "locked":
      return isApiPath(pathname)
        ? NextResponse.json({ error: "Authentication is misconfigured" }, { status: 503 })
        : new NextResponse("Authentication is misconfigured", { status: 503 });
    case "none":
      return continueRequest(request);
  }
}

export async function proxy(request: NextRequest, event: NextFetchEvent) {
  // Static legal pages keep their report-only policy. Dynamic application pages
  // get a request nonce, which Next extracts to authorize its inline scripts.
  if (!enforceCsp() || /^\/(terms|privacy)\/?$/.test(request.nextUrl.pathname) || isApiPath(request.nextUrl.pathname)) {
    return routeProxy(request, event);
  }
  const nonce = randomBytes(18).toString("base64");
  const policy = scriptPolicy(nonce);
  const headers = new Headers(request.headers);
  headers.set("x-nonce", nonce);
  headers.set("Content-Security-Policy", policy);
  const secured = new (await import("next/server")).NextRequest(request, { headers });
  const response = await routeProxy(secured, event);
  if (response) {
    response.headers.set("Content-Security-Policy", `${policy}; frame-ancestors 'none'`);
    response.headers.delete("Content-Security-Policy-Report-Only");
  }
  return response;
}

export const config = {
  // Everything except build assets, so the gate covers every route.
  matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"],
};
