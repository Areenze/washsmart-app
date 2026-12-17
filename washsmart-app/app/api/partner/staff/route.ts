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

import { randomUUID } from "node:crypto";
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
    .select("id,partner_id,name")
    .eq("user_id", who.userId)
    .maybeSingle();
  if (!partner) return null;
  return { admin, partner };
}

const fail = (error: string, status: number) =>
  Response.json({ ok: false, error }, { status });

export async function POST(request: Request) {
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

    const { data: row, error: insErr } = await admin
      .from("partner_staff")
      .insert({
        partner_id: partner.id,
        name: cleanName,
        phone: (phone ?? "").trim() || null,
        pin_hash: hashPin(pin),
        auth_email: authEmail,
        user_id: userId,
      })
      .select("id,name,phone,active,created_at")
      .single();
    if (insErr) {
      // Roll back the orphan auth user so a retry starts clean.
      await admin.auth.admin.deleteUser(userId).catch(() => {});
      throw insErr;
    }

    return Response.json({ ok: true, staff: row });
  } catch (e) {
    console.error("staff create failed:", e);
    return fail("Could not add the attendant. Try again.", 500);
  }
}

export async function PATCH(request: Request) {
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
      .select("id,name,user_id,active")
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
      const { error } = await admin
        .from("partner_staff")
        .update({ pin_hash: hashPin(pin) })
        .eq("id", row.id);
      if (error) throw error;
    } else {
      const { error } = await admin
        .from("partner_staff")
        .update({ active: action === "reactivate" })
        .eq("id", row.id);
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
