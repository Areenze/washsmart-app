/* GET /api/banks — Nigerian bank list (name + code) from Paystack,
 * for the partner application's Settlement step. The secret key stays
 * server-side; the list itself is public reference data. Cached for a
 * day — banks change rarely.
 *
 * Also issues the short-lived wizard token cookie (lib/bank-guard)
 * that /api/banks/resolve requires from anonymous wizard users (W-M2).
 */

import { NextResponse } from "next/server";
import { bankCookieHeader, issueBankToken  , paystackResolveSecret } from "@/lib/bank-guard";

export async function GET(request: Request) {
  const secret = paystackResolveSecret();
  if (!secret) {
    return Response.json(
      { ok: false, error: "Bank list is not configured yet." },
      { status: 500 }
    );
  }
  try {
    const res = await fetch(
      "https://api.paystack.co/bank?country=nigeria&perPage=100",
      {
        headers: { Authorization: `Bearer ${secret}` },
        next: { revalidate: 86400 },
      }
    );
    const json = await res.json();
    if (!res.ok || !json?.status) {
      return Response.json(
        { ok: false, error: "Could not load the bank list." },
        { status: 502 }
      );
    }
    const banks = ((json.data ?? []) as any[])
      .filter((b) => b.active !== false)
      .map((b) => ({ name: String(b.name), code: String(b.code) }))
      .sort((a, b) => a.name.localeCompare(b.name));
    const out = NextResponse.json({ ok: true, banks });
    const token = issueBankToken(request);
    if (token) out.headers.append("Set-Cookie", bankCookieHeader(token));
    return out;
  } catch {
    return Response.json(
      { ok: false, error: "Could not load the bank list." },
      { status: 502 }
    );
  }
}
