/* POST /api/banks/resolve — Paystack account-name resolution for the
 * partner application's Settlement step. The applicant picks their
 * bank and types the account number; Paystack returns the name on
 * the account so they can confirm it is theirs before submitting.
 * The secret key never leaves the server. */

export async function POST(request: Request) {
  const secret = process.env.PAYSTACK_SECRET_KEY;
  if (!secret) {
    return Response.json(
      { ok: false, error: "Account verification is not configured yet." },
      { status: 500 }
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
