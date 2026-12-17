/* Field-agent data layer (Phase 2).
 *
 * Agents are created by admins in /admin/agents (code auto-issued AGT-001…).
 * The admin then creates the agent's auth user in the Supabase dashboard and
 * links it:
 *   update agents set user_id = '<auth-user-uuid>', email = '<email>'
 *   where code = 'AGT-001';
 * Agents sign in at /agent with agent code + password (mirrors the partner
 * login pattern: code -> email via agent_login_lookup, then signInWithPassword).
 */

import { getSupabase } from "./supabase";
import { identitySignIn, signOut } from "./store";
import { logAdminAction } from "./admin";
import type {
  Agent,
  AgentApplication,
  AgentOverviewRow,
  AgentReferral,
} from "./types";

/* ------------------------------------------------------------------ */
/* Compensation — LOCKED by Mm 2026-12-07 (offer letter same date).   */
/* Per recruited partner: ₦5,000 activation bonus split ₦2,500 at 60  */
/* paid verified washes within 90 days of activation + ₦2,500 at 120  */
/* within 9 months; ₦50/wash trail for the first 6 months from        */
/* activation; ₦30,000 lifetime cap. Activation = first paid wash.    */
/* The earnings maths lives in the RPCs (migration_051).              */
/* ------------------------------------------------------------------ */
export const AGENT_TRANCHE_NGN = 2500;
export const AGENT_TRANCHE_1_WASHES = 60;
export const AGENT_TRANCHE_1_DAYS = 90;
export const AGENT_TRANCHE_2_WASHES = 120;
export const AGENT_TRAIL_NGN = 50;
export const AGENT_TRAIL_MONTHS = 6;
export const AGENT_PARTNER_CAP_NGN = 30000;

export const AGENT_SESSION_KEY = "washsmart_agent_session";

const isBrowser = () => typeof window !== "undefined";

export type AgentLoginResult =
  | { ok: true; agent: Agent }
  | { ok: false; reason: "unknown-identity" | "wrong-password" | "no-password" };

function mapAgent(r: any): Agent {
  return {
    id: r.id,
    code: r.code,
    name: r.name,
    phone: r.phone,
    email: r.email ?? "",
    status: r.status,
    createdAt: r.created_at,
    // admin_agent_overview returns a boolean `linked`; raw agents rows
    // carry `user_id` instead. Accept either — reading only user_id made
    // every agent show "NO LOGIN" in /admin/agents even when linked.
    linked: r.linked ?? (r.user_id != null),
  };
}

/** Agent login. Identifier is the agent's email or phone number
 *  (the agent code is still accepted as well). */
export async function agentLogin(
  identifier: string,
  password: string
): Promise<AgentLoginResult> {
  // G-M2: server-side resolution — agent codes are sequential, so the
  // old anon RPC was an email-harvesting oracle.
  const res = await identitySignIn("agent", identifier, password);
  if (!res.ok) {
    return {
      ok: false,
      reason:
        res.reason === "unknown-identity" ? "unknown-identity" : "wrong-password",
    };
  }
  const id = res.id;
  if (isBrowser()) {
    try {
      window.localStorage.setItem(AGENT_SESSION_KEY, id);
    } catch {
      /* ignore */
    }
  }
  const agent = await getAgent(id);
  if (!agent) return { ok: false, reason: "unknown-identity" };
  return { ok: true, agent };
}

export async function agentLogout(): Promise<void> {
  await signOut();
  if (isBrowser()) {
    try {
      window.localStorage.removeItem(AGENT_SESSION_KEY);
    } catch {
      /* ignore */
    }
  }
}

export async function getAgent(id: string): Promise<Agent | undefined> {
  const { data, error } = await getSupabase()
    .from("agents")
    .select("*")
    .eq("id", id)
    .maybeSingle();
  if (error || !data) return undefined;
  return mapAgent(data);
}

/* Same rule as the partner session (audit 2026-11-17): the stored
 * agent id is a hint, not an identity. The session is real only when
 * the agent row's user_id is the signed-in user. */
async function agentSessionOwned(
  id: string,
  userId: string,
  strict: boolean
): Promise<boolean> {
  const { data, error } = await getSupabase()
    .from("agents")
    .select("user_id,status")
    .eq("id", id)
    .maybeSingle();
  if (error) {
    if (strict) throw error;
    return false;
  }
  // m-21: deactivation must end the live session too, not just block
  // new logins.
  return (
    !!data &&
    (data as any).user_id === userId &&
    (data as any).status === "active"
  );
}

export async function currentAgentSession(): Promise<Agent | undefined> {
  if (!isBrowser()) return undefined;
  try {
    const id = window.localStorage.getItem(AGENT_SESSION_KEY);
    if (!id) return undefined;
    const {
      data: { session },
    } = await getSupabase().auth.getSession();
    if (!session) {
      window.localStorage.removeItem(AGENT_SESSION_KEY);
      return undefined;
    }
    if (!(await agentSessionOwned(id, session.user.id, false))) {
      window.localStorage.removeItem(AGENT_SESSION_KEY);
      return undefined;
    }
    return getAgent(id);
  } catch {
    return undefined;
  }
}

/* Strict variant for shell gates: returns undefined only when there is
 * genuinely no session; THROWS on DB/network errors so a blip never
 * bounces a logged-in agent to the login page. */
export async function currentAgentSessionStrict(): Promise<Agent | undefined> {
  if (!isBrowser()) return undefined;
  const id = window.localStorage.getItem(AGENT_SESSION_KEY);
  if (!id) return undefined;
  const {
    data: { session },
  } = await getSupabase().auth.getSession();
  if (!session) {
    window.localStorage.removeItem(AGENT_SESSION_KEY);
    return undefined;
  }
  if (!(await agentSessionOwned(id, session.user.id, true))) {
    window.localStorage.removeItem(AGENT_SESSION_KEY);
    return undefined;
  }
  return getAgent(id);
}

/** Referred partners for the signed-in agent, with commission progress. */
export async function getAgentReferrals(): Promise<AgentReferral[]> {
  const { data, error } = await getSupabase().rpc("agent_referrals");
  if (error) throw error;
  return (data ?? []) as AgentReferral[];
}

/** Applications carrying the signed-in agent's code, any status
 *  (pending / approved / rejected) — the agent's pipeline view. */
export async function getAgentApplications(): Promise<AgentApplication[]> {
  const { data, error } = await getSupabase().rpc("agent_my_applications");
  if (error) throw error;
  return ((data ?? []) as any[]).map((r) => ({
    ref: r.ref,
    businessName: r.business_name,
    area: r.area ?? "",
    status: r.status,
    submittedAt: r.submitted_at,
  }));
}

/* ---------------- admin ---------------- */

/** All agents with referral stats. Admin only (enforced by the RPC). */
export async function listAgents(): Promise<AgentOverviewRow[]> {
  const { data, error } = await getSupabase().rpc("admin_agent_overview");
  if (error) throw error;
  return ((data ?? []) as any[]).map((r) => ({
    ...mapAgent(r),
    partners_referred: Number(r.partners_referred ?? 0),
    partners_active: Number(r.partners_active ?? 0),
    washes_total: Number(r.washes_total ?? 0),
    commission_earned: Number(r.commission_earned ?? 0),
  }));
}

/** Create an agent. The code (AGT-001…) is issued by the DB sequence. */
export async function createAgent(
  name: string,
  phone: string
): Promise<Agent> {
  const { data, error } = await getSupabase()
    .from("agents")
    .insert({ name: name.trim(), phone: phone.trim() })
    .select()
    .single();
  if (error) throw error;
  const agent = mapAgent(data);
  await logAdminAction(
    "agent.create",
    "agent",
    agent.id,
    `Created agent ${agent.code} (${agent.name})`
  );
  return agent;
}

/** Activate / deactivate an agent. Admin only (RLS). */
export async function setAgentStatus(
  id: string,
  status: "active" | "inactive"
): Promise<void> {
  const { data, error } = await getSupabase()
    .from("agents")
    .update({ status })
    .eq("id", id)
    .select("code,name")
    .maybeSingle();
  if (error) throw error;
  if (!data) throw new Error("Agent not found");
  await logAdminAction(
    status === "active" ? "agent.activate" : "agent.deactivate",
    "agent",
    id,
    `${status === "active" ? "Activated" : "Deactivated"} agent ${(data as any).code} (${(data as any).name})`
  );
}

/** Update an agent's name / phone. Admin only (RLS). */
export async function updateAgent(
  id: string,
  fields: { name: string; phone: string }
): Promise<void> {
  const { data, error } = await getSupabase()
    .from("agents")
    .update({ name: fields.name.trim(), phone: fields.phone.trim() })
    .eq("id", id)
    .select("code")
    .maybeSingle();
  if (error) throw error;
  if (!data) throw new Error("Agent not found");
  await logAdminAction(
    "agent.update",
    "agent",
    id,
    `Updated agent ${(data as any).code} details (name/phone)`
  );
}

/** Link an auth user to an agent (activates their login). Admin only (RLS). */
export async function linkAgentLogin(
  id: string,
  userId: string,
  email: string
): Promise<void> {
  const { data, error } = await getSupabase()
    .from("agents")
    .update({ user_id: userId.trim(), email: email.trim() })
    .eq("id", id)
    .select("code,name")
    .maybeSingle();
  if (error) throw error;
  if (!data) throw new Error("Agent not found");
  await logAdminAction(
    "agent.link_login",
    "agent",
    id,
    `Linked login ${email.trim()} to agent ${(data as any).code} (${(data as any).name})`
  );
}
