/* POST /api/verify-phone/confirm — check the user-typed code with Termii.
 *
 * Body: { pin }. Uses the caller's most recent pending verification. On
 * success marks profiles.phone_verified and clears pending rows. If the
 * caller is a linked partner, their partner record is marked verified
 * too (migration_032) — best-effort, so the subscriber flow can never
 * break on it.
 */

import { userClient } from "@/lib/api-auth";
import { adminClient } from "@/lib/supabase-admin";
import { verifyOtp } from "@/lib/termii";

export async function POST(request: Request) {
  const auth = await userClient(request);
  if (!auth) {
    return Response.json({ ok: false, error: "Please log in again." }, { status: 401 });
  }
  const { userId } = auth;
  // Service-role only (audit 2026-12-27, see send route): pending
  // rows are never readable/writable by the caller's own client.
  const writer = adminClient();
  if (!writer) {
    console.error("verify-phone/confirm: SUPABASE_SERVICE_ROLE_KEY not configured");
    return Response.json(
      { ok: false, error: "Could not save verification." },
      { status: 500 }
    );
  }

  let body: { pin?: string };
  try {
    body = await request.json();
  } catch {
    return Response.json({ ok: false, error: "Invalid request." }, { status: 400 });
  }
  const pin = (body.pin ?? "").replace(/\D/g, "");
  if (pin.length !== 6) {
    return Response.json({ ok: false, error: "Enter the 6-digit code." }, { status: 400 });
  }

  const { data: pending } = await writer
    .from("phone_verifications")
    .select("id, phone, pin_id, expires_at, attempts")
    .eq("user_id", userId)
    .gt("expires_at", new Date().toISOString())
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (!pending) {
    return Response.json(
      { ok: false, error: "No active code. Please request a new one." },
      { status: 400 }
    );
  }

  // Local attempt ceiling (Termii also caps guesses per PIN): burn the
  // pending code rather than letting it be ground down.
  if (pending.attempts >= 5) {
    await writer.from("phone_verifications").delete().eq("user_id", userId);
    return Response.json(
      { ok: false, error: "Too many attempts. Please request a new code." },
      { status: 400 }
    );
  }

  // Atomic attempt increment with the ceiling in the predicate, so
  // parallel confirms can't all pass under the cap.
  const { data: bumped } = await writer
    .from("phone_verifications")
    .update({ attempts: pending.attempts + 1 })
    .eq("id", pending.id)
    .eq("attempts", pending.attempts)
    .select("id");
  if (!bumped || bumped.length === 0) {
    return Response.json(
      { ok: false, error: "Too many attempts. Please request a new code." },
      { status: 400 }
    );
  }

  let verified = false;
  try {
    verified = await verifyOtp(pending.pin_id, pin);
  } catch {
    verified = false;
  }
  if (!verified) {
    return Response.json({ ok: false, error: "Wrong code. Check the SMS and try again." }, { status: 400 });
  }

  // The verified flags are written with the service role: migration_035
  // freezes phone_verified against self-grant, and this route is the
  // one place that may grant it — after Termii has confirmed the code.
  const { error } = await writer
    .from("profiles")
    .update({
      phone: pending.phone,
      phone_verified: true,
      phone_verified_at: new Date().toISOString(),
    })
    .eq("id", userId);
  if (error) {
    return Response.json({ ok: false, error: "Could not save verification." }, { status: 500 });
  }
  // Partner extension (migration_032): if this auth user is a linked
  // partner, the same OTP proves their business number too — mark the
  // partner record verified and adopt the verified number, mirroring
  // the profile semantics above. Best-effort: a partner-side failure
  // (no partner row, RLS, column not migrated yet) never fails this.
  try {
    await writer
      .from("partners")
      .update({
        phone: pending.phone,
        phone_verified: true,
        phone_verified_at: new Date().toISOString(),
      })
      .eq("user_id", userId);
  } catch {
    /* best-effort */
  }
  await writer.from("phone_verifications").delete().eq("user_id", userId);
  return Response.json({ ok: true, phone: pending.phone });
}
