import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";

/* Public-domain holding page + role doors.
 * washsmart.ng (and www) show "coming soon" while the app is still in
 * testing. All *.vercel.app hosts keep serving the full app.
 * Emailed auth-link landing pages stay exempt so those links keep working.
 * /partner and /agent stay reachable on the public domain (login-gated) so
 * partners and agents are never stuck behind the holding page, and
 * partner.washsmart.ng / agent.washsmart.ng are their own doors: each
 * serves its experience directly (short paths map into the segment) and
 * is never gated. */

/* GATE SWITCH — lifted by Mm on 2026-11-18 for a real test on the public
 * domain: washsmart.ng serves the full site while this is true. Set it
 * back to false (and redeploy) to restore the "coming soon" holding page
 * instantly. The gate logic below stays in place for that purpose. */
const GATE_LIFTED = false;

const PUBLIC_HOSTS = new Set(["washsmart.ng", "www.washsmart.ng"]);

// Role doors: each subdomain serves its segment directly (short paths map
// into the segment) and is never gated.
const ROLE_DOORS: Record<string, string> = {
  "partner.washsmart.ng": "/partner",
  "agent.washsmart.ng": "/agent",
};

// Full pages that must keep working on the public domain (auth links,
// plus the login-gated partner and agent experiences).
const EXEMPT_PAGES = [
  "/coming-soon",
  "/app/auth/callback",
  "/app/reset-password",
  "/agent/reset-password",
  "/partner/reset-password",
  "/partner",
  "/agent",
  // Partner application (Mm, 2026-12-19): printed flyers/shirt/signs
  // QR to washsmart.ng/join, so it must reach the application while
  // the subscriber gate is still down.
  "/join",
  // Legal pages must be readable during partner application and from
  // the holding page footer (audit 2026-12-24, item 7).
  "/terms",
  "/privacy",
  // Service-worker offline fallback (item 5): must resolve on the
  // gated apex and both role doors, never rewrite to a door segment.
  "/offline",
];

// Pages that must resolve as themselves on the role doors too
// (audit 2026-12-24, items 5-7): the partner application, legal
// pages and the offline fallback — never rewritten into the door
// segment (/partner/join 404'd). Deliberately NOT /partner or
// /agent: the doors stay separate.
const DOOR_EXEMPT_PAGES = ["/join", "/terms", "/privacy", "/offline"];

// Static asset prefixes the holding page (or auth pages) may need.
const EXEMPT_PREFIXES = ["/_next/", "/icons/", "/brand/", "/images/"];

const EXEMPT_EXACT = new Set([
  "/favicon.ico",
  "/manifest.webmanifest",
  "/manifest.json",
  "/manifest-partner.json",
  "/manifest-agent.json",
  "/sw.js",
  "/robots.txt",
  "/sitemap.xml",
]);

export function proxy(req: NextRequest) {
  // Normalise the host (B4): lower-case, strip the port AND any
  // trailing dot — "washsmart.ng." is the same host in FQDN form and
  // must not slip past the gate's exact-match sets.
  const host = (req.headers.get("host") || "")
    .split(":")[0]
    .toLowerCase()
    .replace(/\.$/, "");
  const { pathname, searchParams } = req.nextUrl;

  // Role doors: partner.washsmart.ng serves /partner/* directly,
  // agent.washsmart.ng serves /agent/* directly.
  const doorBase = ROLE_DOORS[host];
  if (doorBase) {
    if (
      EXEMPT_EXACT.has(pathname) ||
      EXEMPT_PREFIXES.some((p) => pathname.startsWith(p)) ||
      pathname.startsWith("/api/") ||
      DOOR_EXEMPT_PAGES.some(
        (p) => pathname === p || pathname.startsWith(p + "/")
      ) ||
      pathname === doorBase ||
      pathname.startsWith(doorBase + "/")
    )
      return NextResponse.next();
    const url = req.nextUrl.clone();
    url.pathname = pathname === "/" ? doorBase : `${doorBase}${pathname}`;
    return NextResponse.rewrite(url);
  }

  // Fail closed by host (B4): only KNOWN full-app hosts (Vercel
  // deployment hosts, localhost) bypass the gate. The public hosts —
  // and any other hostname ever attached to this project — are gated.
  const isFullAppHost =
    host === "localhost" || host.endsWith(".vercel.app");
  if (!PUBLIC_HOSTS.has(host) && isFullAppHost) return NextResponse.next();

  // Gate lifted (see GATE_LIFTED above): the public domain serves the
  // full site, exactly like the *.vercel.app hosts.
  if (GATE_LIFTED) return NextResponse.next();

  if (EXEMPT_EXACT.has(pathname)) return NextResponse.next();
  if (EXEMPT_PREFIXES.some((p) => pathname.startsWith(p)))
    return NextResponse.next();
  // API routes pass through on gated hosts too (G-M1): rewriting them
  // to the holding page broke the exempt /partner + /agent doors
  // (attendant PIN sign-in, staff management) and the Paystack
  // webhook on the apex. Every route does its own auth/signature
  // check; the gate protects pages, not APIs.
  if (pathname.startsWith("/api/")) return NextResponse.next();
  if (EXEMPT_PAGES.some((p) => pathname === p || pathname.startsWith(p + "/")))
    return NextResponse.next();
  // Supabase PKCE links land with ?code= — honour it only on plausible
  // auth landings (root + subscriber login/signup; the callback and
  // reset pages are already exempt above). A ?code= on any other path
  // must not bypass the holding page (audit 2026-11-17).
  if (
    searchParams.has("code") &&
    (pathname === "/" ||
      pathname === "/app/login" ||
      pathname === "/app/signup")
  )
    return NextResponse.next();

  const url = req.nextUrl.clone();
  url.pathname = "/coming-soon";
  url.search = "";
  return NextResponse.rewrite(url);
}

export const config = { matcher: ["/:path*"] };
