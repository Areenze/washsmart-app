/* POST /api/admin/partner-bank — set or change a partner's
 * settlement bank (admin only).
 *
 * Body: { partnerId, bankCode, bankName, accountNumber, accountName }
 * (partnerId is the WS- code, e.g. "WS-2026-0002".)
 *
 * This is the ONLY write path for partner bank details: the
 * migration_035/045 freeze trigger blocks partners from changing
 * their own bank via the API (a settlement must never be quietly
 * diverted), while service-role and admin writes pass. Used for
 * partners approved before the application's Settlement step
 * existed, and for admin-verified bank changes.
 *
 * A-M3: the update itself runs through the admin_set_partner_bank
 * RPC (migration_052), which writes the audit-log row in the SAME
 * transaction — a bank change can no longer succeed unaudited.
 */

import { createClient } from "@supabase/supabase-js";
import { adminClient } from "@/lib/supabase-admin";

export async function POST(request: Request) {
  try {
    const authHeader = request.headers.get("authorization") ?? "";
    const token = authHeader.replace(/^Bearer\s+/i, "").trim();
    if (!token)
      return Response.json(
        { ok: false, error: "Not signed in." },
        { status: 401 }
      );

    const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    if (!url || !anonKey)
      return Response.json(
        { ok: false, error: "Server not configured." },
        { status: 500 }
      );

    const sb = createClient(url, anonKey, {
      global: { headers: { Authorization: `Bearer ${token}` } },
      auth: { persistSession: false },
    });
    const {
      data: { user },
    } = await sb.auth.getUser();
    if (!user)
      return Response.json(
        { ok: false, error: "Not signed in." },
        { status: 401 }
      );
    const { data: isAdmin } = await sb.rpc("is_admin");
    if (isAdmin !== true)
      return Response.json(
        { ok: false, error: "Admins only." },
        { status: 403 }
      );

    const body = (await request.json().catch(() => ({}))) as {
      partnerId?: string;
      bankCode?: string;
      bankName?: string;
      accountNumber?: string;
      accountName?: string;
    };
    const partnerId = (body.partnerId ?? "").trim();
    const bankName = (body.bankName ?? "").trim();
    const accountNumber = (body.accountNumber ?? "").replace(/\D/g, "");
    const accountName = (body.accountName ?? "").trim();
    const bankCode = (body.bankCode ?? "").trim();
    if (!partnerId)
      return Response.json(
        { ok: false, error: "Missing partnerId." },
        { status: 400 }
      );
    if (!bankName || accountNumber.length !== 10 || !accountName)
      return Response.json(
        {
          ok: false,
          error:
            "Bank, the 10-digit account number and the account name are all required.",
        },
        { status: 400 }
      );

    const admin = adminClient();
    if (!admin)
      return Response.json(
        { ok: false, error: "Admin service not configured." },
        { status: 500 }
      );

    const { data: partner, error: pErr } = await admin
      .from("partners")
      .select("id,partner_id,name")
      .eq("partner_id", partnerId)
      .maybeSingle();
    if (pErr) throw pErr;
    if (!partner)
      return Response.json(
        { ok: false, error: "Partner not found." },
        { status: 404 }
      );

    // Mutation + audit row in one transaction (A-M3). Runs as the
    // signed-in admin (user-scoped client) so the audit row carries
    // their identity and the RPC's is_admin() check applies.
    const { error } = await sb.rpc("admin_set_partner_bank", {
      p_partner_code: partnerId,
      p_bank_code: bankCode,
      p_bank_name: bankName,
      p_account_number: accountNumber,
      p_account_name: accountName,
    });
    if (error) throw error;

    return Response.json({ ok: true });
  } catch (e) {
    console.error("partner-bank failed:", e);
    return Response.json(
      { ok: false, error: "Could not save the bank details. Try again." },
      { status: 500 }
    );
  }
}
