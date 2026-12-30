/* POST /api/banks/resolve — Paystack account-name resolution.
 *
 * Used by the partner application's Settlement step (applicant picks
 * their bank, types the account number, Paystack returns the name on
 * the account) and by the admin partner-bank editor. The secret key
 * never leaves the server.
 *
 * W-M2: this endpoint is an account-name oracle on the company secret,
 * so it is no longer anonymous — callers need a signed-in session or
 * the wizard token cookie from GET /api/banks, and calls are rate
 * limited per IP.
 * W-M1: the response carries testMode — with a sk_test_ key Paystack
 * resolves to a MOCK name, and callers must not treat that as a real
 * verification.
 */

import { userClient } from "@/lib/api-auth";
import { hasValidBankToken, rateLimited  , paystackResolveSecret } from "@/lib/bank-guard";

export async function POST(request: Request) {
  const secret = paystackResolveSecret();
  if (!secret) {
    return Response.json(
      { ok: false, error: "Account verification is not configured yet." },
      { status: 500 }
    );
  }
  if (rateLimited(request, "banks-resolve", 20, 10 * 60 * 1000)) {
    return Response.json(
      { ok: false, error: "Too many verification attempts. Wait a few minutes and try again." },
      { status: 429 }
    );
  }
  const auth = await userClient(request);
  if (!auth && !hasValidBankToken(request)) {
    return Response.json(
      {
        ok: false,
        error: "Verification session expired. Reload the form and try again.",
      },
      { status: 401 }
    );
  }

  let body: { accountNumber?: string; bankCode?: string };
  try {
    body = await request.json();
  } catch {
    return Response.json(
      { ok: false, error: "Invalid request." },
      { status: 400 }
    );
  }
  const accountNumber = (body.accountNumber ?? "").replace(/\D/g, "");
  const bankCode = (body.bankCode ?? "").trim();
  if (accountNumber.length !== 10 || !bankCode) {
    return Response.json(
      {
        ok: false,
        error: "Enter the 10-digit account number and choose the bank.",
      },
      { status: 400 }
    );
  }
  const testMode = secret.startsWith("sk_test_");
  try {
    const url = `https://api.paystack.co/bank/resolve?account_number=${accountNumber}&bank_code=${encodeURIComponent(bankCode)}`;
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${secret}` },
    });
    const json = await res.json();
    if (!res.ok || !json?.status || !json?.data?.account_name) {
      return Response.json(
        {
          ok: false,
          error:
            json?.message ??
            "We could not verify that account. Check the number and bank, or enter the account name yourself.",
        },
        { status: 422 }
      );
    }
    return Response.json({
      ok: true,
      accountName: String(json.data.account_name),
      accountNumber: String(json.data.account_number ?? accountNumber),
      testMode,
    });
  } catch {
    return Response.json(
      {
        ok: false,
        error:
          "Account verification is unavailable right now. You can enter the account name yourself.",
      },
      { status: 502 }
    );
  }
}
