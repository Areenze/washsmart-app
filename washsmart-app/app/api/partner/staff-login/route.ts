/* POST /api/partner/staff-login — attendant sign-in (migration_042).
 *
 * Body: { partnerCode: string, pin: string } — the issued Partner ID
 * (WS-2026-XXXX) plus the attendant's 4–6 digit PIN.
 *
 * Attendants have no email/password: the PIN is verified here against
 * the scrypt hash in partner_staff (per-partner, so a PIN only has to
 * be unique inside one car wash). On a match we mint a magic-link
 * token for the attendant's linked auth user and return its hash; the
 * client exchanges it via supabase.auth.verifyOtp, which establishes
 * the real session. From then on the database enforces the attendant's
 * limits itself: the money tables key on partners.user_id (the owner),
 * which an attendant's auth user never satisfies, and the redeem RPCs
 * stamp every wash with the attendant who scanned it.
 *
 * Brute-force guard (m-35, tightened audit 2026-12-24 item 13):
 * 10 failures / 15 min per IP + partner AND 10 / 15 min per partner
 * overall (was 50 — 4,800 guesses/day against a 4-digit PIN space),
 * plus a progressive response delay on each failure so guessing is
 * slow even below the ceilings. Legitimate attendants type one PIN;
 * the delay only bites after repeated failures from one connection.
 * in-memory/per-instance (same pattern as lib/bank-guard); a durable
 * ip column on staff_login_attempts would make it exact. The error
 * is deliberately generic — it never says whether the partner or the
 * PIN was wrong.
 */

import { adminClient } from "@/lib/supabase-admin";
import { isValidPin, verifyPin } from "@/lib/staff-pin";

const MAX_ATTEMPTS_PER_IP = 10;
const MAX_ATTEMPTS_PER_PARTNER = 10;
const WINDOW_MINUTES = 15;

/* Per-IP failure log (m-35), keyed `${ip}|${partnerId}`. */
const ipFailures = new Map<string, number[]>();
function clientIp(request: Request): string {
  return (
    (request.headers.get("x-forwarded-for") ?? "").split(",")[0].trim() ||
    request.headers.get("x-real-ip")?.trim() ||
    "unknown"
  );
}
function ipFailureCount(key: string): number {
  const cutoff = Date.now() - WINDOW_MINUTES * 60_000;
  const kept = (ipFailures.get(key) ?? []).filter((t) => t >= cutoff);
  if (kept.length) ipFailures.set(key, kept);
  else ipFailures.delete(key);
  return kept.length;
}
function recordIpFailure(key: string) {
  const arr = ipFailures.get(key) ?? [];
  arr.push(Date.now());
  ipFailures.set(key, arr);
}

const genericFail = () =>
  Response.json(
    { ok: false, error: "Partner ID or PIN not recognised. Check both and try again." },
    { status: 401 }
  );

export async function POST(request: Request) {
  try {
    const { partnerCode, pin } = (await request.json().catch(() => ({}))) as {
      partnerCode?: string;
      pin?: string;
    };
    const code = (partnerCode ?? "").trim().toUpperCase();
    if (!code || !isValidPin(pin)) return genericFail();

    const admin = adminClient();
    if (!admin)
      return Response.json(
        { ok: false, error: "Sign-in service not configured." },
        { status: 500 }
      );

    const { data: partner, error: pErr } = await admin
      .from("partners")
      .select("id,partner_id,name,status")
      .eq("partner_id", code)
      .maybeSingle();
    if (pErr) throw pErr;
    if (!partner || partner.status !== "approved") return genericFail();

    // Lockout (m-35): this IP first, then the per-partner ceiling.
    const ipKey = `${clientIp(request)}|${partner.id}`;
    if (ipFailureCount(ipKey) >= MAX_ATTEMPTS_PER_IP)
      return Response.json(
        {
          ok: false,
          error:
            "Too many failed attempts from this connection. Attendant sign-in is paused for a few minutes — ask the owner to sign in.",
        },
        { status: 429 }
      );
    // Atomic attempt reservation (migration_063): count+insert in
    // one transaction under a per-partner advisory lock, so a
    // concurrent burst cannot all pass under the ceiling. Until
    // the migration runs the RPC is absent — fall back to
    // count-then-record (fail closed on log errors either way).
    let reserved: boolean | null = null;
    let reservedAttemptId: string | null = null;
    const { data: reserveData, error: reserveErr } = await admin.rpc(
      "reserve_staff_login_attempt",
      {
        p_partner_id: partner.id,
        p_max: MAX_ATTEMPTS_PER_PARTNER,
        p_window_minutes: WINDOW_MINUTES,
      }
    );
    if (!reserveErr) {
      reserved = typeof reserveData === "string" && reserveData.length > 0;
      reservedAttemptId = reserved ? (reserveData as string) : null;
    }
    if (reserved === null) {
      const since = new Date(
        Date.now() - WINDOW_MINUTES * 60_000
      ).toISOString();
      const { count, error: countErr } = await admin
        .from("staff_login_attempts")
        .select("id", { count: "exact", head: true })
        .eq("partner_id", partner.id)
        .gte("attempted_at", since);
      if (countErr) throw countErr;
      reserved = (count ?? 0) < MAX_ATTEMPTS_PER_PARTNER;
      // Record the attempt up front in fallback mode too, so the
      // ceiling counts guesses; deleted again on success below.
      if (reserved) {
        const { data: logged, error: logErr } = await admin
          .from("staff_login_attempts")
          .insert({ partner_id: partner.id })
          .select("id")
          .single();
        if (logErr) throw logErr;
        reservedAttemptId = logged ? String(logged.id) : null;
      }
    }
    if (!reserved)
      return Response.json(
        {
          ok: false,
          error:
            "Too many failed attempts for this car wash. Attendant sign-in is paused for a few minutes — ask the owner to sign in.",
        },
        { status: 429 }
      );

    const { data: staffRows, error: sErr } = await admin
      .from("partner_staff")
      .select("id,name,pin_hash,auth_email,user_id,active")
      .eq("partner_id", partner.id)
      .eq("active", true);
    if (sErr) throw sErr;

    const match = (staffRows ?? []).find((s: any) =>
      verifyPin(pin, s.pin_hash)
    );
    if (!match || !match.user_id) {
      recordIpFailure(ipKey);
      // Attempt already recorded by the reservation above.
      // Progressive delay (item 13): 200ms doubling per failure from
      // this connection, capped at 3s — invisible to a typo, costly
      // to a guessing loop.
      const failures = ipFailureCount(ipKey);
      const delayMs = Math.min(3000, 200 * 2 ** Math.min(failures - 1, 4));
      await new Promise((r) => setTimeout(r, delayMs));
      return genericFail();
    }
    ipFailures.delete(ipKey);
    // Success: the reserved attempt was not a failure — remove it
    // so legitimate sign-ins never trip the ceiling.
    if (reservedAttemptId) {
      await admin
        .from("staff_login_attempts")
        .delete()
        .eq("id", reservedAttemptId);
    }

    // Mint a one-time magic-link token for the attendant's auth user.
    const { data: linkData, error: linkErr } =
      await admin.auth.admin.generateLink({
        type: "magiclink",
        email: match.auth_email,
      });
    if (linkErr) throw linkErr;
    const tokenHash = linkData?.properties?.hashed_token;
    if (!tokenHash) throw new Error("Could not create the sign-in token.");

    return Response.json({
      ok: true,
      tokenHash,
      partner: { id: partner.id, partnerId: partner.partner_id, name: partner.name },
      staff: { id: match.id, name: match.name },
    });
  } catch (e) {
    console.error("staff-login failed:", e);
    return Response.json(
      { ok: false, error: "Could not sign in. Try again." },
      { status: 500 }
    );
  }
}
