/* POST /api/auth/identity — identifier sign-in without email disclosure.
 *
 * G-M2: the pre-login lookup RPCs (partner/agent/subscriber
 * *_login_lookup_identity) return the account EMAIL to anyone holding
 * the public anon key, and Partner IDs / agent codes are sequential —
 * looping them harvested every login email. Resolution now happens
 * here, server-side: the email never leaves the server. Sign-in runs
 * the password grant against Supabase Auth and returns only the
 * session tokens + the partner/agent row id the client stores.
 * migration_053 revokes anon/authenticated EXECUTE on the lookup RPCs
 * (service role only) — deploy this code BEFORE running it.
 *
 * Actions:
 *  - { action: "signin", kind, identity, password }
 *      kind: "subscriber" | "partner" | "agent"
 *  - { action: "resend-confirmation", identity }   (subscriber phone path)
 *  - { action: "partner-reset", identity }         (partner forgot-password)
 *
 * Responses carry a MASKED email at most (for "link sent to a•••@x"
 * copy), never the address itself.
 */

import { createClient } from "@supabase/supabase-js";
import { adminClient } from "@/lib/supabase-admin";
import { rateLimited } from "@/lib/bank-guard";

type Kind = "subscriber" | "partner" | "agent";

const LOOKUP_RPC: Record<Kind, string> = {
  subscriber: "subscriber_login_lookup_identity",
  partner: "partner_login_lookup_identity",
  agent: "agent_login_lookup_identity",
};

function maskEmail(email: string): string {
  const [local, domain] = email.split("@");
  if (!local || !domain) return "your email";
  const head = local.slice(0, 1);
  return `${head}${"•".repeat(Math.max(2, Math.min(6, local.length - 1)))}@${domain}`;
}

async function resolveIdentity(
  kind: Kind,
  identity: string
): Promise<{ id: string; email: string } | null> {
  const admin = adminClient();
  if (!admin) return null;
  const { data, error } = await admin.rpc(LOOKUP_RPC[kind], {
    p_identity: identity,
  });
  if (error || !data || data.length === 0) return null;
  const row = data[0] as { id: string; email: string | null };
  if (!row.email) return null;
  return { id: row.id, email: row.email };
}

export async function POST(request: Request) {
  if (rateLimited(request, "auth-identity", 30, 10 * 60 * 1000)) {
    return Response.json(
      { ok: false, reason: "error", error: "Too many attempts. Wait a few minutes and try again." },
      { status: 429 }
    );
  }
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!url || !anonKey || !adminClient()) {
    return Response.json(
      { ok: false, reason: "error", error: "Sign-in service not configured." },
      { status: 500 }
    );
  }

  let body: {
    action?: string;
    kind?: string;
    identity?: string;
    password?: string;
  };
  try {
    body = await request.json();
  } catch {
    return Response.json({ ok: false, reason: "error", error: "Invalid request." }, { status: 400 });
  }
  const identity = (body.identity ?? "").trim();
  if (!identity) {
    return Response.json({ ok: false, reason: "unknown-identity" }, { status: 400 });
  }

  try {
    if (body.action === "signin") {
      const kind = body.kind as Kind;
      if (!LOOKUP_RPC[kind] || !body.password) {
        return Response.json({ ok: false, reason: "error", error: "Invalid request." }, { status: 400 });
      }
      const resolved = await resolveIdentity(kind, identity);
      if (!resolved) {
        // Uniform failure (audit 2026-12-27): distinguishing unknown
        // identity from wrong password was an enumeration oracle
        // over sequential Partner IDs / agent codes.
        return Response.json({ ok: false, reason: "wrong-credentials" });
      }
      const res = await fetch(`${url}/auth/v1/token?grant_type=password`, {
        method: "POST",
        headers: { apikey: anonKey, "Content-Type": "application/json" },
        body: JSON.stringify({ email: resolved.email, password: body.password }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json.access_token) {
        const code = String(json.error_code ?? json.error ?? "");
        const msg = String(json.msg ?? json.message ?? "").toLowerCase();
        if (code === "email_not_confirmed" || msg.includes("email not confirmed")) {
          return Response.json({
            ok: false,
            reason: "not-confirmed",
            maskedEmail: maskEmail(resolved.email),
          });
        }
        return Response.json({ ok: false, reason: "wrong-credentials" });
      }
      return Response.json({
        ok: true,
        id: resolved.id,
        session: {
          access_token: json.access_token,
          refresh_token: json.refresh_token,
        },
      });
    }

    if (body.action === "resend-confirmation") {
      const resolved = await resolveIdentity("subscriber", identity);
      // Generic success either way — existence is not disclosed.
      if (!resolved) return Response.json({ ok: true });
      const anon = createClient(url, anonKey, {
        auth: { persistSession: false, autoRefreshToken: false },
      });
      const { error } = await anon.auth.resend({
        type: "signup",
        email: resolved.email,
        options: {
          emailRedirectTo: "https://washsmart.ng/app/auth/callback?mode=signup",
        },
      });
      if (error) {
        const rate = /rate limit/i.test(error.message);
        return Response.json({
          ok: false,
          reason: "error",
          error: rate
            ? "Too many emails sent recently — please wait a little while and try again."
            : "Could not resend the verification email.",
        });
      }
      return Response.json({ ok: true, maskedEmail: maskEmail(resolved.email) });
    }

    if (body.action === "partner-reset") {
      const resolved = await resolveIdentity("partner", identity);
      if (!resolved) return Response.json({ ok: true });
      const anon = createClient(url, anonKey, {
        auth: { persistSession: false, autoRefreshToken: false },
      });
      // Canonical partner door (Supabase redirect allowlist lesson).
      const { error } = await anon.auth.resetPasswordForEmail(resolved.email, {
        redirectTo: "https://partner.washsmart.ng/partner/reset-password",
      });
      if (error) {
        return Response.json({
          ok: false,
          reason: "error",
          error: "Could not send the reset email. Try again.",
        });
      }
      return Response.json({ ok: true, maskedEmail: maskEmail(resolved.email) });
    }

    return Response.json({ ok: false, reason: "error", error: "Unknown action." }, { status: 400 });
  } catch (e) {
    console.error("auth/identity failed:", e);
    return Response.json(
      { ok: false, reason: "error", error: "Could not sign you in. Try again." },
      { status: 500 }
    );
  }
}
