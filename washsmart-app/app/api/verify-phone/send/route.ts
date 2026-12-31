/* POST /api/verify-phone/send — send a Termii OTP to the caller's number.
 *
 * Body: { phone }. The phone is normalized to E.164 server-side; Termii gets
 * it without the leading +. Rate-limited: max 5 sends per user per hour
 * AND max 3 sends per destination number per hour across all accounts
 * (m-36 — accounts are free, so a per-account cap alone lets anyone
 * text arbitrary numbers at WashSMART's Termii expense). The
 * per-number count reads phone_verifications via the service role
 * (RLS only lets a user see their own rows).
 * The Termii pin_id is stored server-side — the browser never sees it.
 */

import { userClient } from "@/lib/api-auth";
import { adminClient } from "@/lib/supabase-admin";
import { normalizePhone } from "@/lib/phone";
import { sendOtp } from "@/lib/termii";

const MAX_SENDS_PER_HOUR = 5;
const MAX_SENDS_PER_NUMBER_PER_HOUR = 3;
/* Global ceiling (Mm, 2026-12-31, SMS-drain reel check): per-user and
 * per-number caps still let many free accounts texting many distinct
 * numbers drain the Termii balance 3-at-a-time. This caps total OTP
 * sends across the whole platform per rolling hour. 100/hr is far
 * above real volume at launch; raise as subscribers grow. */
const MAX_SENDS_GLOBAL_PER_HOUR = 100;

export async function POST(request: Request) {
  const auth = await userClient(request);
  if (!auth) {
    return Response.json({ ok: false, error: "Please log in again." }, { status: 401 });
  }
  const { userId } = auth;

  let body: { phone?: string };
  try {
    body = await request.json();
  } catch {
    return Response.json({ ok: false, error: "Invalid request." }, { status: 400 });
  }
  const e164 = normalizePhone(body.phone ?? "");
  if (!e164) {
    return Response.json(
      { ok: false, error: "Enter a valid Nigerian mobile number (e.g. 0803 123 4567)." },
      { status: 400 }
    );
  }

  // All phone_verifications access is service-role (audit
  // 2026-12-27): the table's old own-row FOR ALL policy let users
  // read pin_id, erase send caps and rebind the pending row to any
  // number. migration_063 drops that policy; this code works either
  // way. Fail closed if the service key is missing.
  const admin = adminClient();
  if (!admin) {
    console.error("verify-phone/send: SUPABASE_SERVICE_ROLE_KEY not configured");
    return Response.json(
      { ok: false, error: "Could not send the code. Please try again." },
      { status: 500 }
    );
  }
  // Rate limit: 5 sends per user per rolling hour.
  const hourAgo = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  const { count, error: countError } = await admin
    .from("phone_verifications")
    .select("id", { count: "exact", head: true })
    .eq("user_id", userId)
    .gte("created_at", hourAgo);
  if (countError) {
    console.error("verify-phone/send: per-user count failed", countError);
    return Response.json(
      { ok: false, error: "Could not send the code. Please try again." },
      { status: 500 }
    );
  }
  if ((count ?? 0) >= MAX_SENDS_PER_HOUR) {
    return Response.json(
      { ok: false, error: "Too many codes sent. Please wait a while and try again." },
      { status: 429 }
    );
  }

  // m-36: per-destination cap across ALL accounts.
  const { count: numberCount, error: numberCountError } = await admin
    .from("phone_verifications")
    .select("id", { count: "exact", head: true })
    .eq("phone", e164)
    .gte("created_at", hourAgo);
  if (numberCountError) {
    console.error("verify-phone/send: per-number count failed", numberCountError);
    return Response.json(
      { ok: false, error: "Could not send the code. Please try again." },
      { status: 500 }
    );
  }
  if ((numberCount ?? 0) >= MAX_SENDS_PER_NUMBER_PER_HOUR) {
    return Response.json(
      {
        ok: false,
        error:
          "Too many codes have been sent to that number. Please wait a while and try again.",
      },
      { status: 429 }
    );
  }

  // Global cap across all accounts and numbers.
  const { count: globalCount, error: globalCountError } = await admin
    .from("phone_verifications")
    .select("id", { count: "exact", head: true })
    .gte("created_at", hourAgo);
  if (globalCountError) {
    console.error("verify-phone/send: global count failed", globalCountError);
    return Response.json(
      { ok: false, error: "Could not send the code. Please try again." },
      { status: 500 }
    );
  }
  if ((globalCount ?? 0) >= MAX_SENDS_GLOBAL_PER_HOUR) {
    console.error("verify-phone/send: GLOBAL OTP CAP HIT — possible SMS-drain attack");
    return Response.json(
      {
        ok: false,
        error:
          "Verification is temporarily unavailable. Please try again later.",
      },
      { status: 429 }
    );
  }

  let pinId: string;
  try {
    ({ pinId } = await sendOtp(e164.replace(/^\+/, "")));
  } catch {
    // Never surface the provider's raw error text to the client.
    return Response.json(
      { ok: false, error: "Could not send the code. Please try again." },
      { status: 502 }
    );
  }

  const { error } = await admin.from("phone_verifications").insert({
    user_id: userId,
    phone: e164,
    pin_id: pinId,
    expires_at: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
  });
  if (error) {
    return Response.json({ ok: false, error: "Could not start verification." }, { status: 500 });
  }
  return Response.json({ ok: true, phone: e164 });
}
