/* POST /api/applications/submit — partner application intake (server).
 *
 * Bug-sweep fixes W-M1 + A-M2 (2026-12-09):
 *  - W-M1: bank_verified is established HERE, never taken from the
 *    client. When a bank code + 10-digit account number are supplied,
 *    the account is re-resolved with Paystack server-side; the flag is
 *    set only when resolution succeeds on a LIVE key and the resolved
 *    name is what gets stored. Test-key (mock) resolutions store
 *    verified = false. Direct anon inserts can no longer assert the
 *    flag either (migration_052's sanitize trigger forces it false
 *    for every non-service-role insert).
 *  - A-M2: the agent code is normalised (trim, upper-case, spaces
 *    stripped) and must exist in `agents`; an unknown code is a loud
 *    400 the wizard surfaces, not a silently lost commission.
 *
 * The insert runs on the service role; the migration_035 sanitize
 * trigger still pins status='pending' for non-admin inserts.
 */

import { randomInt } from "crypto";
import { adminClient } from "@/lib/supabase-admin";
import { rateLimited } from "@/lib/bank-guard";

const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");
/* W-M4: GPS is only ever a real "lat, lng" pair in valid ranges.
 * Anything else (typed garbage, legacy synthetic values) stores null
 * rather than a location subscribers would be sent to. */
const gpsOrNull = (v: unknown): string | null => {
  const m = str(v).match(/^(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)$/);
  if (!m) return null;
  const lat = Number(m[1]);
  const lng = Number(m[2]);
  if (lat < -90 || lat > 90 || lng < -180 || lng > 180) return null;
  return `${lat}, ${lng}`;
};
const num = (v: unknown) => {
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : null;
};

export async function POST(request: Request) {
  if (rateLimited(request, "applications-submit", 15, 60 * 60 * 1000)) {
    return Response.json(
      { ok: false, error: "Too many applications from this connection. Try again later." },
      { status: 429 }
    );
  }
  const secret = process.env.PAYSTACK_SECRET_KEY;
  const admin = adminClient();
  if (!admin) {
    console.error("applications/submit: SUPABASE_SERVICE_ROLE_KEY not configured");
    return Response.json(
      { ok: false, error: "Applications are unavailable right now." },
      { status: 500 }
    );
  }

  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return Response.json({ ok: false, error: "Invalid request." }, { status: 400 });
  }

  const carWashName = str(body.car_wash_name);
  const ownerName = str(body.owner_name);
  const phone = str(body.phone);
  const email = str(body.email);
  const address = str(body.address);
  const area = str(body.area);
  if (!carWashName || !ownerName || !phone || !email || !address || !area) {
    return Response.json(
      { ok: false, error: "Some required business details are missing." },
      { status: 400 }
    );
  }

  // ---- agent code: normalise + must exist (A-M2) ----
  const agentCode =
    str(body.agent_code).toUpperCase().replace(/\s/g, "") || null;
  if (agentCode) {
    const { data: agent } = await admin
      .from("agents")
      .select("code")
      .eq("code", agentCode)
      .maybeSingle();
    if (!agent) {
      return Response.json(
        {
          ok: false,
          error:
            "That agent code isn't recognised. Check the code with your agent, or clear the field and continue without it.",
        },
        { status: 400 }
      );
    }
  }

  // ---- bank: re-resolve server-side, derive the flag (W-M1) ----
  const bankCode = str(body.bank_code) || null;
  const bankNameInput = str(body.bank_name);
  const accountNumber = str(body.bank_account_number).replace(/\D/g, "");
  let bankAccountName = str(body.bank_account_name);
  let bankVerified = false;
  if (secret && bankCode && accountNumber.length === 10) {
    try {
      const url = `https://api.paystack.co/bank/resolve?account_number=${accountNumber}&bank_code=${encodeURIComponent(bankCode)}`;
      const res = await fetch(url, {
        headers: { Authorization: `Bearer ${secret}` },
        signal: AbortSignal.timeout(8000),
      });
      const json = await res.json();
      if (res.ok && json?.status && json?.data?.account_name) {
        bankAccountName = String(json.data.account_name);
        // Test-mode resolutions are Paystack mocks — never "verified".
        bankVerified = !secret.startsWith("sk_test_");
      }
    } catch {
      /* resolution unavailable: keep the typed name, unverified */
    }
  }

  const row = {
    status: "pending",
    car_wash_name: carWashName,
    owner_name: ownerName,
    phone,
    whatsapp: str(body.whatsapp) || null,
    email,
    address,
    area,
    lga: str(body.lga),
    state: str(body.state) || "Lagos",
    gps: gpsOrNull(body.gps),
    opening_hours: str(body.opening_hours) || null,
    wash_bays: num(body.wash_bays),
    daily_capacity: num(body.daily_capacity),
    years_operating: num(body.years_operating),
    staff_count: num(body.staff_count),
    services: Array.isArray(body.services) ? body.services : [],
    other_service: str(body.other_service) || null,
    agent_code: agentCode,
    cac_type: str(body.cac_type) || null,
    cac_number: str(body.cac_number) || null,
    bank_code: bankCode,
    bank_name: bankNameInput || null,
    bank_account_number: accountNumber || null,
    bank_account_name: bankAccountName || null,
    bank_verified: bankVerified,
    business_photos: Array.isArray(body.business_photos) ? body.business_photos : [],
    location_photos: Array.isArray(body.location_photos) ? body.location_photos : [],
  };

  // Reference: WS-2026-XXXX with collision retries (server-side now).
  for (let attempt = 0; attempt < 5; attempt++) {
    const ref = `WS-2026-${1000 + randomInt(9000)}`;
    const { error } = await admin
      .from("partner_applications")
      .insert({ ref, ...row });
    if (!error) return Response.json({ ok: true, ref, bankVerified });
    if (!String(error.message).includes("duplicate")) {
      console.error("applications/submit: insert failed", error);
      return Response.json(
        { ok: false, error: "Could not submit your application. Please try again." },
        { status: 500 }
      );
    }
  }
  return Response.json(
    { ok: false, error: "Could not create application reference. Please try again." },
    { status: 500 }
  );
}
