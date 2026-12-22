/* Client-side Paystack Inline helper for one-off charges that go
 * through the server payment-intent flow (/api/paystack/initiate →
 * popup → /api/paystack/verify). The plan checkout page has its own
 * richer flow; this covers the category top-up on Profile. The
 * amount is always the server-locked one returned by initiate. */

import { getSupabase } from "@/lib/db/supabase";

const PAYSTACK_KEY = process.env.NEXT_PUBLIC_PAYSTACK_PUBLIC_KEY ?? "";

declare global {
  interface Window {
    PaystackPop?: any;
  }
}

function loadPaystack(): Promise<void> {
  return new Promise((resolve, reject) => {
    if (typeof window === "undefined") return reject(new Error("No window."));
    if (window.PaystackPop) return resolve();
    const s = document.createElement("script");
    s.src = "https://js.paystack.co/v1/inline.js";
    s.async = true;
    s.onload = () => resolve();
    s.onerror = () =>
      reject(
        new Error(
          "Could not load the payment widget. Check your connection and try again."
        )
      );
    document.body.appendChild(s);
  });
}

async function authHeaders(): Promise<Record<string, string>> {
  const { data: sess } = await getSupabase().auth.getSession();
  const token = sess.session?.access_token;
  if (!token) throw new Error("Your session expired. Please log in again.");
  return {
    "Content-Type": "application/json",
    Authorization: `Bearer ${token}`,
  };
}

/**
 * Open an intent, charge it in the Paystack popup, verify on the
 * server. Resolves when activation is confirmed (or when initiate
 * reports a free activation). Rejects with a user-facing message.
 */
export async function payViaIntent(
  intentBody: Record<string, unknown>,
  email: string,
  name: string
): Promise<void> {
  if (!PAYSTACK_KEY) {
    throw new Error("Online payments are not configured yet.");
  }
  await loadPaystack();
  const headers = await authHeaders();
  const res = await fetch("/api/paystack/initiate", {
    method: "POST",
    headers,
    body: JSON.stringify(intentBody),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || !json.ok) {
    throw new Error(json.error ?? "Could not start the payment. Please try again.");
  }
  if (json.free) return; // activated server-side, nothing to charge
  const reference = json.reference as string;
  const amountKobo = json.amountKobo as number;

  await new Promise<void>((resolve, reject) => {
    let verifying = false;
    const handler = window.PaystackPop.setup({
      key: PAYSTACK_KEY,
      email,
      amount: amountKobo,
      currency: "NGN",
      ref: reference,
      metadata: { customer_name: name },
      callback: (r: { reference: string }) => {
        verifying = true;
        (async () => {
          try {
            const vHeaders = await authHeaders();
            const vRes = await fetch("/api/paystack/verify", {
              method: "POST",
              headers: vHeaders,
              body: JSON.stringify({ reference: r.reference }),
            });
            const vJson = await vRes.json().catch(() => ({}));
            if (!vRes.ok || !vJson.ok) {
              throw new Error(
                vJson.error ??
                  "Payment received but activation is pending — it will complete automatically."
              );
            }
            resolve();
          } catch (e) {
            reject(e instanceof Error ? e : new Error("Verification failed."));
          }
        })();
      },
      onClose: () => {
        if (verifying) return;
        reject(new Error("Payment window closed — no charge was made."));
      },
    });
    handler.openIframe();
  });
}
