/* Guards for the bank account-name resolution endpoint (bug W-M2).
 *
 * /api/banks/resolve spends the company's Paystack secret to reveal
 * the legal name on any Nigerian bank account — an oracle that must
 * not be open to the whole internet. Callers must present EITHER a
 * signed-in session (admin partner page) OR the short-lived wizard
 * token cookie issued by GET /api/banks (the application wizard loads
 * the bank list first, in the same browser). Plus a per-IP rate
 * limit. The limiter is in-memory and therefore per-instance — it
 * blunts casual abuse; it is not a distributed quota.
 */

import { createHmac, timingSafeEqual } from "crypto";

const COOKIE = "ws_bank_ctx";
const TTL_MS = 30 * 60 * 1000; // 30 minutes

/* Bank-name resolution may run on the LIVE secret while subscriber
 * payments stay on test keys (Mm, 2026-12-30): test mode caps account
 * verification at 3/day, which throttles partner onboarding. Resolve
 * is a free read-only lookup — no money moves. Set
 * PAYSTACK_RESOLVE_SECRET_KEY (sk_live_…) in Vercel to enable; until
 * then resolution falls back to PAYSTACK_SECRET_KEY as before. At
 * full launch swap PAYSTACK_SECRET_KEY to live and this override
 * becomes redundant. */
export function paystackResolveSecret(): string | null {
  return (
    process.env.PAYSTACK_RESOLVE_SECRET_KEY ??
    process.env.PAYSTACK_SECRET_KEY ??
    null
  );
}

function hmacKey(): string | null {
  return process.env.PAYSTACK_SECRET_KEY ?? null;
}

function clientIp(request: Request): string {
  return (
    (request.headers.get("x-forwarded-for") ?? "").split(",")[0].trim() ||
    "unknown"
  );
}

export function issueBankToken(request: Request): string | null {
  const key = hmacKey();
  if (!key) return null;
  const exp = Date.now() + TTL_MS;
  // Bound to the issuing IP (audit 2026-12-27): a harvested cookie
  // is useless from another address.
  const sig = createHmac("sha256", key)
    .update(`${exp}.${clientIp(request)}`)
    .digest("hex");
  return `${exp}.${sig}`;
}

export function bankCookieHeader(token: string): string {
  const secure = process.env.NODE_ENV === "production" ? "; Secure" : "";
  return `${COOKIE}=${token}; Path=/api/banks; HttpOnly; SameSite=Lax; Max-Age=${TTL_MS / 1000}${secure}`;
}

export function hasValidBankToken(request: Request): boolean {
  const key = hmacKey();
  if (!key) return false;
  const cookie = request.headers.get("cookie") ?? "";
  const match = cookie.match(new RegExp(`(?:^|;\\s*)${COOKIE}=([^;]+)`));
  if (!match) return false;
  const [expStr, sig] = decodeURIComponent(match[1]).split(".");
  const exp = Number(expStr);
  if (!exp || !sig || exp < Date.now()) return false;
  const expected = createHmac("sha256", key)
    .update(`${exp}.${clientIp(request)}`)
    .digest("hex");
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/* ---- per-IP rate limit (in-memory, per instance) ---- */
const buckets = new Map<string, { count: number; resetAt: number }>();

export function rateLimited(
  request: Request,
  bucket: string,
  limit: number,
  windowMs: number
): boolean {
  const k = `${bucket}:${clientIp(request)}`;
  const now = Date.now();
  // Evict expired buckets so IP rotation can't grow the map forever.
  if (buckets.size > 5000) {
    for (const [key, v] of buckets) if (v.resetAt < now) buckets.delete(key);
  }
  const cur = buckets.get(k);
  if (!cur || cur.resetAt < now) {
    buckets.set(k, { count: 1, resetAt: now + windowMs });
    return false;
  }
  cur.count += 1;
  return cur.count > limit;
}

