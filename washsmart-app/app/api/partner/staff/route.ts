/* /api/partner/staff — owner-side attendant management (migration_042).
 *
 * Caller must be a signed-in partner OWNER (partners.user_id = caller);
 * attendants and everyone else get a 403. All writes use the service
 * role after that check (partner_staff has no client write policies).
 *
 * POST   { name, phone?, pin }              — create an attendant:
 *         mints a linked auth user (synthetic email, confirmed, no
 *         mailbox) and stores only the PIN's scrypt hash. PINs must be
 *         unique among the partner's ACTIVE attendants, because the
 *         attendant sign-in identifies the person by PIN alone.
 * PATCH  { staffId, action, pin? }          — "deactivate" |
 *         "reactivate" | "reset-pin". Deactivation and PIN resets
 *         ROTATE the attendant's auth user (delete + recreate, W-M3):
 *         admin.signOut() takes a JWT, not a user id, so the old call
 *         silently did nothing and live sessions survived. Deleting
 *         the auth user kills every session/refresh token for real;
 *         the fresh user is what the next PIN sign-in mints from.
 */

import { createHmac, randomUUID } from "node:crypto";
import { userClient } from "@/lib/api-auth";
import { adminClient } from "@/lib/supabase-admin";
import { hashPin, isValidPin, verifyPin } from "@/lib/staff-pin";

async function ownerPartner(request: Request) {
  const who = await userClient(request);
  if (!who) return null;
  const admin = adminClient();
  if (!admin) return null;
  const { data: partner } = await admin
    .from("partners")
    .select("id,partner_id,name,status")
    .eq("user_id", who.userId)
    .maybeSingle();
  // Suspended shops don't trade and don't manage attendants either
  // (audit 2026-12-27) — staff-login already requires approved.
  if (!partner || partner.status !== "approved") return null;
  return { admin, partner };
}

const fail = (error: string, status: number) =>
  Response.json({ ok: false, error }, { status });

/* m-13: PIN uniqueness is check-then-insert with no DB backstop (the
 * salted hash can't carry a unique constraint). Serialise create /
 * reset / reactivate per partner within this instance, and re-check
 * AFTER the write so a cross-instance race is caught and rolled back
 * instead of leaving two attendants sharing a PIN (sign-in would
 * stamp the second attendant's washes with the first's name). A
 * deterministic PIN fingerprint + per-partner unique constraint in
 * the DB remains the durable fix. */
const partnerLocks = new Map<string, Promise<unknown>>();
function withPartnerLock<T>(partnerId: string, fn: () => Promise<T>): Promise<T> {
  const prev = partnerLocks.get(partnerId) ?? Promise.resolve();
  const run = prev.then(fn, fn);
  partnerLocks.set(
    partnerId,
    run.catch(() => {})
  );
  return run;
}


/* m-13 DB backstop (migration_054): keyed HMAC fingerprint so the
 * partial unique index (partner_id, pin_fingerprint) can enforce PIN
 * uniqueness across instances. Keyed with the service-role secret —
 * never a plain hash of a 4-6 digit PIN. Writes tolerate the column
 * not existing yet (code deploys before Mm runs migration_054). */
function pinFingerprint(partnerId: string, pin: string): string | null {
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!key) return null;
  return createHmac("sha256", key).update(`${partnerId}:${pin}`).digest("hex");
}
const missingColumn = (e: any) =>
  e?.code === "PGRST204" || e?.code === "42703" ||
  String(e?.message ?? "").includes("pin_fingerprint");
const pinUniqueViolation = (e: any) =>
  e?.code === "23505" && String(e?.message ?? "").includes("pin_fingerprint");

const PIN_TAKEN =
  "Another attendant at this car wash already uses that PIN. Choose a different one.";

async function postStaff(request: Request) {
  try {
    const ctx = await ownerPartner(request);
    if (!ctx) return fail("Partner owners only.", 403);
    const { admin, partner } = ctx;

    const { name, phone, pin } = (await request
      .json()
      .catch(() => ({}))) as { name?: string; phone?: string; pin?: string };
    const cleanName = (name ?? "").trim();
    if (!cleanName) return fail("Enter the attendant's name.", 400);
    if (!isValidPin(pin))
      return fail("The PIN must be 4 to 6 digits.", 400);

    const { data: activeStaff, error: listErr } = await admin
      .from("partner_staff")
      .select("id,pin_hash")
      .eq("partner_id", partner.id)
      .eq("active", true);
    if (listErr) throw listErr;
    if ((activeStaff ?? []).some((s: any) => verifyPin(pin, s.pin_hash)))
      return fail(
        "Another attendant at this car wash already uses that PIN. Choose a different one.",
        400
      );

    // Linked auth user: synthetic email, confirmed, never emailed —
    // sessions are minted by /api/partner/staff-login after PIN proof.
    const authEmail = `staff-${randomUUID()}@staff.washsmart.ng`;
    const { data: created, error: createErr } =
      await admin.auth.admin.createUser({
        email: authEmail,
        email_confirm: true,
        user_metadata: {
          name: cleanName,
          role: "partner_staff",
          partner_id: partner.partner_id,
        },
      });
    if (createErr) throw createErr;
    const userId = created.user.id;

    const insertRow: Record<string, unknown> = {
      partner_id: partner.id,
      name: cleanName,
      phone: (phone ?? "").trim() || null,
      pin_hash: hashPin(pin),
      pin_fingerprint: pinFingerprint(partner.id, pin),
      auth_email: authEmail,
      user_id: userId,
    };
    let { data: row, error: insErr } = await admin
      .from("partner_staff")
      .insert(insertRow)
      .select("id,name,phone,active,created_at")
      .single();
    if (insErr && missingColumn(insErr)) {
      delete insertRow.pin_fingerprint;
      ({ data: row, error: insErr } = await admin
        .from("partner_staff")
        .insert(insertRow)
        .select("id,name,phone,active,created_at")
        .single());
    }
    if (insErr && pinUniqueViolation(insErr)) {
      await admin.auth.admin.deleteUser(userId).catch(() => {});
      return fail(PIN_TAKEN, 400);
    }
    if (insErr || !row) {
      // Roll back the orphan auth user so a retry starts clean.
      await admin.auth.admin.deleteUser(userId).catch(() => {});
      throw insErr;
    }

    // m-13 post-insert re-check: a concurrent request on another
    // instance may have inserted the same PIN after our first check.
    // The earliest row wins; a later duplicate deletes itself.
    const { data: after } = await admin
      .from("partner_staff")
      .select("id,pin_hash,created_at")
      .eq("partner_id", partner.id)
      .eq("active", true);
    const dupes = (after ?? []).filter(
      (x: any) => x.id !== row.id && verifyPin(pin, x.pin_hash)
    );
    if (dupes.length > 0) {
      const mine = (after ?? []).find((x: any) => x.id === row.id);
      const earlier = dupes.some(
        (x: any) =>
          String(x.created_at) < String(mine?.created_at ?? "") ||
          (String(x.created_at) === String(mine?.created_at ?? "") &&
            String(x.id) < String(row.id))
      );
      if (earlier) {
        await admin.from("partner_staff").delete().eq("id", row.id);
        await admin.auth.admin.deleteUser(userId).catch(() => {});
        return fail(PIN_TAKEN, 400);
      }
    }

    return Response.json({ ok: true, staff: row });
  } catch (e) {
    console.error("staff create failed:", e);
    return fail("Could not add the attendant. Try again.", 500);
  }
}

async function patchStaff(request: Request) {
  try {
    const ctx = await ownerPartner(request);
    if (!ctx) return fail("Partner owners only.", 403);
    const { admin, partner } = ctx;

    const { staffId, action, pin } = (await request
      .json()
      .catch(() => ({}))) as {
      staffId?: string;
      action?: string;
      pin?: string;
    };
    if (!staffId || !["deactivate", "reactivate", "reset-pin"].includes(action ?? ""))
      return fail("Unknown staff action.", 400);

    const { data: row, error: rowErr } = await admin
      .from("partner_staff")
      .select("id,name,user_id,active,pin_hash")
      .eq("id", staffId)
      .eq("partner_id", partner.id)
      .maybeSingle();
    if (rowErr) throw rowErr;
    if (!row) return fail("Attendant not found at this car wash.", 404);

    if (action === "reset-pin") {
      if (!isValidPin(pin))
        return fail("The new PIN must be 4 to 6 digits.", 400);
      const { data: others } = await admin
        .from("partner_staff")
        .select("id,pin_hash")
        .eq("partner_id", partner.id)
        .eq("active", true)
        .neq("id", row.id);
      if ((others ?? []).some((s: any) => verifyPin(pin, s.pin_hash)))
        return fail(
          "Another attendant at this car wash already uses that PIN. Choose a different one.",
          400
        );
      let { error } = await admin
        .from("partner_staff")
        .update({
          pin_hash: hashPin(pin),
          pin_fingerprint: pinFingerprint(partner.id, pin),
        })
        .eq("id", row.id);
      if (error && missingColumn(error)) {
        ({ error } = await admin
          .from("partner_staff")
          .update({ pin_hash: hashPin(pin) })
          .eq("id", row.id));
      }
      if (error && pinUniqueViolation(error)) return fail(PIN_TAKEN, 400);
      if (error) throw error;
      // m-13 post-update re-check (cross-instance race): if another
      // active attendant now holds this PIN, restore the old hash
      // rather than leaving a duplicate.
      const { data: after } = await admin
        .from("partner_staff")
        .select("id,pin_hash")
        .eq("partner_id", partner.id)
        .eq("active", true)
        .neq("id", row.id);
      if ((after ?? []).some((x: any) => verifyPin(pin, x.pin_hash))) {
        const restore = await admin
          .from("partner_staff")
          .update({ pin_hash: row.pin_hash, pin_fingerprint: null })
          .eq("id", row.id);
        if (restore.error && missingColumn(restore.error)) {
          await admin
            .from("partner_staff")
            .update({ pin_hash: row.pin_hash })
            .eq("id", row.id);
        }
        return fail(PIN_TAKEN, 400);
      }
    } else {
      // Note (m-13): reactivating could resurrect a PIN another
      // active attendant has since taken — with salted hashes that
      // clash is undetectable from the API layer (the PIN itself is
      // unrecoverable). The DB fingerprint constraint is the fix;
      // until then the owner can reset the PIN after reactivating.
      const { error } = await admin
        .from("partner_staff")
        .update({ active: action === "reactivate" })
        .eq("id", row.id);
      if (error && pinUniqueViolation(error))
        return fail(
          "That attendant's PIN is now used by another active attendant. Reset their PIN after reactivating, or choose a different PIN first.",
          400
        );
      if (error) throw error;
    }

    // A deactivated attendant (or one whose PIN just changed) must not
    // keep a live session (W-M3). admin.signOut(userId) never worked —
    // it expects a JWT and failed silently. Instead rotate the auth
    // user: create a fresh one, point the staff row at it, then DELETE
    // the old one, which destroys its sessions and refresh tokens.
    // Any failure throws (500) so the owner retries rather than
    // believing the session is dead when it isn't. The database also
    // independently refuses deactivated attendants.
    if (action !== "reactivate" && row.user_id) {
      const authEmail = `staff-${randomUUID()}@staff.washsmart.ng`;
      const { data: created, error: createErr } =
        await admin.auth.admin.createUser({
          email: authEmail,
          email_confirm: true,
          user_metadata: {
            name: row.name,
            role: "partner_staff",
            partner_id: partner.partner_id,
          },
        });
      if (createErr) throw createErr;
      const { error: linkErr } = await admin
        .from("partner_staff")
        .update({ user_id: created.user.id, auth_email: authEmail })
        .eq("id", row.id);
      if (linkErr) {
        await admin.auth.admin.deleteUser(created.user.id).catch(() => {});
        throw linkErr;
      }
      const { error: deleteErr } = await admin.auth.admin.deleteUser(
        row.user_id
      );
      if (deleteErr) throw deleteErr;
    }

    return Response.json({ ok: true });
  } catch (e) {
    console.error("staff update failed:", e);
    return fail("Could not update the attendant. Try again.", 500);
  }
}

/* Serialise per partner (m-13): the owner identity is resolved first
 * so the lock key is the partner row, then the whole check-then-write
 * runs inside the lock. postStaff/patchStaff re-resolve the owner
 * themselves (cheap, and keeps their auth checks authoritative). */
export async function POST(request: Request) {
  const ctx = await ownerPartner(request.clone());
  if (!ctx) return fail("Partner owners only.", 403);
  return withPartnerLock(ctx.partner.id, () => postStaff(request));
}

export async function PATCH(request: Request) {
  const ctx = await ownerPartner(request.clone());
  if (!ctx) return fail("Partner owners only.", 403);
  return withPartnerLock(ctx.partner.id, () => patchStaff(request));
}
