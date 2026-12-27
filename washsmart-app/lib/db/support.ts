/* Support tickets — subscribers report problems; staff resolve them. */

import { getSupabase } from "./supabase";
import { logAdminAction } from "./admin";
import { notifyAdminsSoon, notifySoon } from "./notifications";

/** Subscriber concerns — shown on the subscriber report form. */
export const SUBSCRIBER_TICKET_CATEGORIES: { key: string; label: string }[] = [
  { key: "wash_quality", label: "Poor wash quality" },
  { key: "refused_redemption", label: "Partner refused redemption" },
  { key: "qr_problem", label: "QR / scan problem" },
  { key: "wrong_deduction", label: "Wrong credit deduction" },
  { key: "payment_issue", label: "Payment issue" },
  { key: "partner_unavailable", label: "Partner unavailable" },
  { key: "refund_request", label: "Refund request" },
  { key: "account_problem", label: "Account problem" },
  { key: "other", label: "Other" },
];

/** Partner problems — shown on the partner ticket form. A partner's
 *  world is settlements, scanning and subscribers, not wash quality. */
export const PARTNER_TICKET_CATEGORIES: { key: string; label: string }[] = [
  { key: "settlement_not_received", label: "Settlement / payout not received" },
  { key: "wash_not_credited", label: "Wash missing from my earnings" },
  { key: "scan_problem_partner", label: "Can't scan a subscriber's code" },
  { key: "subscriber_dispute", label: "Problem with a subscriber" },
  { key: "bank_change", label: "Change my settlement bank" },
  { key: "login_problem", label: "Can't sign in (owner or attendant PIN)" },
  { key: "app_problem", label: "App not working" },
  { key: "other", label: "Other" },
];

/** Field-agent problems — shown on the agent ticket form. An agent's
 *  world is recruiting partners and getting paid commission. */
export const AGENT_TICKET_CATEGORIES: { key: string; label: string }[] = [
  { key: "login_access", label: "Can't sign in / account access" },
  { key: "referral_missing", label: "A partner I recruited isn't showing" },
  { key: "application_question", label: "Question about a partner's application" },
  { key: "commission_payout", label: "Commission or payout question" },
  { key: "partner_escalation", label: "Help for a partner I recruited" },
  { key: "profile_update", label: "Update my phone, email or details" },
  { key: "app_problem", label: "App not working" },
  { key: "other", label: "Other" },
];

/** Union of all three lists — categoryLabel resolves any stored key. */
export const TICKET_CATEGORIES: { key: string; label: string }[] = [
  ...SUBSCRIBER_TICKET_CATEGORIES,
  ...PARTNER_TICKET_CATEGORIES.filter(
    (p) => !SUBSCRIBER_TICKET_CATEGORIES.some((s) => s.key === p.key)
  ),
  ...AGENT_TICKET_CATEGORIES.filter(
    (a) =>
      !SUBSCRIBER_TICKET_CATEGORIES.some((s) => s.key === a.key) &&
      !PARTNER_TICKET_CATEGORIES.some((p) => p.key === a.key)
  ),
];

export const TICKET_STATUSES = ["open", "investigating", "resolved", "closed"] as const;

export function categoryLabel(key: string) {
  return TICKET_CATEGORIES.find((c) => c.key === key)?.label ?? key;
}

export interface Ticket {
  id: string;
  subscriberId: string;
  subscriberName: string;
  partnerId: string | null;
  partnerName: string | null;
  washId: string | null;
  category: string;
  subject: string;
  description: string;
  status: string;
  priority: string;
  internalNotes: string;
  resolvedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

function mapTicket(r: any): Ticket {
  return {
    id: r.id,
    subscriberId: r.subscriber_id,
    subscriberName: r.subscriber?.name ?? "—",
    partnerId: r.partner_id,
    partnerName: r.partner?.name ?? null,
    washId: r.wash_id,
    category: r.category,
    subject: r.subject,
    description: r.description ?? "",
    status: r.status,
    priority: r.priority ?? "normal",
    internalNotes: r.internal_notes ?? "",
    resolvedAt: r.resolved_at,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

// Explicit columns, never internal_notes (audit 2026-12-27):
// reporter queries must not carry admin notes in the payload, and
// migration_063 revokes column SELECT on internal_notes from
// authenticated — admin reads it via admin_ticket_internal_notes().
const TICKET_SELECT =
  "id,subscriber_id,partner_id,wash_id,category,subject,description,status,priority,resolved_at,created_at,updated_at,subscriber:profiles(name),partner:partners(name)";

type Db = ReturnType<typeof getSupabase>;

/** Display label for a ticket's reporter in admin alerts: the
 *  partner's business name, an agent's "AGT-003 · Name", else the
 *  profile name. (ticket.partnerName is NOT this: on subscriber
 *  tickets it names the partner being reported.) */
async function reporterLabel(
  db: Db,
  userId: string,
  fallback: string
): Promise<string> {
  const { data: p } = await db
    .from("partners")
    .select("name")
    .eq("user_id", userId)
    .maybeSingle();
  if ((p as any)?.name) return (p as any).name;
  const { data: a } = await db
    .from("agents")
    .select("code,name")
    .eq("user_id", userId)
    .maybeSingle();
  if ((a as any)?.code) return `${(a as any).code} · ${(a as any).name}`;
  return fallback;
}

/** Where a reporter reads their tickets — partner door, agent door,
 *  or the subscriber app — and the notification audience to match. */
async function reporterDoor(
  db: Db,
  userId: string,
  ticketId: string
): Promise<{ link: string; audience?: "partner" }> {
  const { data: p } = await db
    .from("partners")
    .select("id")
    .eq("user_id", userId)
    .maybeSingle();
  if (p) return { link: `/partner/support/${ticketId}`, audience: "partner" };
  const { data: a } = await db
    .from("agents")
    .select("id")
    .eq("user_id", userId)
    .maybeSingle();
  if (a) return { link: `/agent/support/${ticketId}` };
  return { link: `/app/support/${ticketId}` };
}

export async function createTicket(input: {
  subscriberId: string;
  partnerId?: string | null;
  washId?: string | null;
  category: string;
  subject: string;
  description: string;
}): Promise<Ticket> {
  let priority =
    input.category === "payment_issue" ||
    input.category === "refund_request" ||
    input.category === "settlement_not_received" ||
    input.category === "login_access"
      ? "high"
      : "normal";
  // Priority-support perk (migration_037): Standard and Premium
  // subscribers' tickets are always high priority. Best-effort — the
  // plans column lands with the migration; until then this is a no-op.
  if (priority !== "high") {
    const { data } = await getSupabase()
      .from("subscriptions")
      .select("plan_id, plans:plans(priority_support)")
      .eq("owner_id", input.subscriberId)
      .eq("status", "active")
      .gt("renews_at", new Date().toISOString())
      .not("plan_id", "in", '("referral","gift")')
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    if ((data as any)?.plans?.priority_support) priority = "high";
  }
  const { data, error } = await getSupabase()
    .from("tickets")
    .insert({
      subscriber_id: input.subscriberId,
      partner_id: input.partnerId ?? null,
      wash_id: input.washId ?? null,
      category: input.category,
      subject: input.subject.trim(),
      description: input.description.trim(),
      priority,
    })
    .select(TICKET_SELECT)
    .single();
  if (error) throw error;
  const ticket = mapTicket(data);
  // Alert every admin (migration_046) — until now a new ticket only
  // surfaced when an admin happened to open the Support queue.
  const reporter = await reporterLabel(
    getSupabase(),
    input.subscriberId,
    ticket.subscriberName ?? "A user"
  );
  notifyAdminsSoon(
    "ticket_new",
    ticket.priority === "high"
      ? "New support ticket — high priority"
      : "New support ticket",
    `${reporter} · ${categoryLabel(ticket.category)} — “${ticket.subject}”`,
    `/admin/support/${ticket.id}`
  );
  return ticket;
}

export async function listMyTickets(subscriberId: string): Promise<Ticket[]> {
  const { data, error } = await getSupabase()
    .from("tickets")
    .select(TICKET_SELECT)
    .eq("subscriber_id", subscriberId)
    .order("created_at", { ascending: false });
  if (error) throw error;
  return ((data ?? []) as any[]).map(mapTicket);
}

export async function getTicket(id: string): Promise<Ticket | null> {
  const { data, error } = await getSupabase()
    .from("tickets")
    .select(TICKET_SELECT)
    .eq("id", id)
    .maybeSingle();
  if (error) throw error;
  if (!data) return null;
  const ticket = mapTicket(data);
  // Admin-only notes (migration_063). Pre-migration the RPC does not
  // exist yet — fall back to the direct column read, which the
  // migration then closes for everyone but this RPC.
  const { data: notes, error: notesError } = await getSupabase().rpc(
    "admin_ticket_internal_notes",
    { p_ticket_id: id }
  );
  if (!notesError && typeof notes === "string") {
    ticket.internalNotes = notes;
  } else if (notesError) {
    const { data: row } = await getSupabase()
      .from("tickets")
      .select("internal_notes")
      .eq("id", id)
      .maybeSingle();
    if (row) ticket.internalNotes = (row as any).internal_notes ?? "";
  }
  return ticket;
}

/* ---------------- conversation thread (migration_044) ---------------- */

export interface TicketMessage {
  id: string;
  ticketId: string;
  authorId: string;
  authorRole: "reporter" | "admin";
  body: string;
  createdAt: string;
}

export async function listTicketMessages(
  ticketId: string
): Promise<TicketMessage[]> {
  const { data, error } = await getSupabase()
    .from("ticket_messages")
    .select("*")
    .eq("ticket_id", ticketId)
    .order("created_at", { ascending: true });
  if (error) throw error;
  return ((data ?? []) as any[]).map((r) => ({
    id: r.id,
    ticketId: r.ticket_id,
    authorId: r.author_id,
    authorRole: r.author_role,
    body: r.body,
    createdAt: r.created_at,
  }));
}

/**
 * Add a message to a ticket's thread. RLS decides who may write: the
 * ticket's reporter (author_role 'reporter') or an admin ('admin').
 * An admin reply notifies the reporter (in-app) and is audit-logged;
 * a reporter reply notifies every admin (migration_046) so the
 * thread never moves silently.
 */
export async function addTicketMessage(input: {
  ticketId: string;
  body: string;
  asAdmin: boolean;
}): Promise<void> {
  const db = getSupabase();
  const {
    data: { user },
  } = await db.auth.getUser();
  if (!user) throw new Error("Not signed in.");
  const body = input.body.trim();
  if (!body) throw new Error("Write a message first.");
  // P-M9: closed tickets refuse reporter replies server-side too, not
  // just in the UI (RLS in migration_053 is the hard backstop).
  // Admins may still reply on a closed ticket.
  if (!input.asAdmin) {
    const { data: t } = await db
      .from("tickets")
      .select("status")
      .eq("id", input.ticketId)
      .maybeSingle();
    if ((t as any)?.status === "closed")
      throw new Error(
        "This report is closed. If you still need help, please open a new ticket."
      );
  }
  const { error } = await db.from("ticket_messages").insert({
    ticket_id: input.ticketId,
    author_id: user.id,
    author_role: input.asAdmin ? "admin" : "reporter",
    body,
  });
  if (error) throw error;

  if (input.asAdmin) {
    const { data: t } = await db
      .from("tickets")
      .select("subject,subscriber_id")
      .eq("id", input.ticketId)
      .maybeSingle();
    await logAdminAction(
      "ticket.reply",
      "ticket",
      input.ticketId,
      `"${(t as any)?.subject ?? input.ticketId}" — replied to reporter`
    ).catch(() => {});
    const reporterId = (t as any)?.subscriber_id as string | undefined;
    if (reporterId) {
      // Each reporter reads tickets on their own door: partner, agent,
      // or the subscriber app.
      const door = await reporterDoor(db, reporterId, input.ticketId);
      const excerpt = body.length > 140 ? `${body.slice(0, 140)}…` : body;
      notifySoon(
        reporterId,
        "ticket_update",
        "Support replied to your ticket",
        excerpt,
        door.link,
        door.audience
      );
    }
  } else {
    // Reporter replied — alert every admin (migration_046).
    const { data: t } = await db
      .from("tickets")
      .select("subject")
      .eq("id", input.ticketId)
      .maybeSingle();
    const { data: profile } = await db
      .from("profiles")
      .select("name")
      .eq("id", user.id)
      .maybeSingle();
    const reporter = await reporterLabel(
      db,
      user.id,
      (profile as any)?.name ?? "A user"
    );
    const excerpt = body.length > 140 ? `${body.slice(0, 140)}…` : body;
    notifyAdminsSoon(
      "ticket_reply",
      "New reply on a support ticket",
      `${reporter} on “${(t as any)?.subject ?? "a ticket"}” — ${excerpt}`,
      `/admin/support/${input.ticketId}`
    );
  }
}

/* ---------------- admin ---------------- */

export async function adminListTickets(status: string): Promise<Ticket[]> {
  let req = getSupabase()
    .from("tickets")
    .select(TICKET_SELECT)
    .order("created_at", { ascending: false })
    .limit(200);
  if (status !== "all") req = req.eq("status", status);
  const { data, error } = await req;
  if (error) throw error;
  return ((data ?? []) as any[]).map(mapTicket);
}

export async function adminUpdateTicket(
  id: string,
  patch: { status?: string; priority?: string; internalNotes?: string }
): Promise<void> {
  const db = getSupabase();
  const { data: before } = await db
    .from("tickets")
    .select("id,subject,status,subscriber_id")
    .eq("id", id)
    .maybeSingle();
  const cols: Record<string, unknown> = { updated_at: new Date().toISOString() };
  if (patch.status) {
    cols.status = patch.status;
    cols.resolved_at =
      patch.status === "resolved" || patch.status === "closed"
        ? new Date().toISOString()
        : null;
  }
  if (patch.priority) cols.priority = patch.priority;
  if (patch.internalNotes !== undefined) cols.internal_notes = patch.internalNotes;
  const { error } = await db.from("tickets").update(cols).eq("id", id);
  if (error) throw error;
  const changes = [
    patch.status ? `status → ${patch.status}` : null,
    patch.priority ? `priority → ${patch.priority}` : null,
    patch.internalNotes !== undefined ? "notes updated" : null,
  ]
    .filter(Boolean)
    .join(", ");
  await logAdminAction(
    "ticket.update",
    "ticket",
    id,
    `"${(before as any)?.subject ?? id}" — ${changes}`
  ).catch(() => {});

  // Tell the reporter their ticket moved (status changes only),
  // on whichever door they read tickets.
  if (patch.status && (before as any)?.subscriber_id) {
    const door = await reporterDoor(db, (before as any).subscriber_id, id);
    notifySoon(
      (before as any).subscriber_id,
      "ticket_update",
      `Your report was ${patch.status}`,
      `"${(before as any)?.subject ?? "Your report"}"`,
      door.link,
      door.audience
    );
  }
}
