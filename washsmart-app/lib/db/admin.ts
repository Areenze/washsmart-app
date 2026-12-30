/* Admin data layer — the WashSMART network control system.
 * Every function here requires an admin session (enforced by RLS via
 * public.is_admin()). Sensitive mutations write to admin_audit_log. */

import { getSupabase } from "./supabase";
import { notifySoon } from "./notifications";
import {
  categoryBreakdown,
  fetchAllRows,
  settlementWindowFor,
  type SettlementWindow,
} from "./store";
import type { CategoryBreakdownRow } from "./types";
import { effectivePackStatus, isLivePack } from "./types";

export const ngn = (n: number) => `₦${Math.round(n).toLocaleString("en-NG")}`;

async function adminId(): Promise<string | null> {
  const { data } = await getSupabase().auth.getUser();
  return data.user?.id ?? null;
}

export async function logAdminAction(
  action: string,
  entity: string,
  entity_id: string,
  detail: string
): Promise<void> {
  const { error } = await getSupabase().from("admin_audit_log").insert({
    admin_id: await adminId(),
    action,
    entity,
    entity_id,
    detail,
  });
  if (error) throw error;
}

/* ---------------- dashboard ---------------- */

export interface DashboardStats {
  totalSubscribers: number;
  activeSubscriptions: number;
  creditsIssued: number;
  creditsRedeemed: number;
  creditsRemaining: number;
  totalWashes: number;
  totalRevenue: number;
  pendingPayouts: number;
  activePartners: number;
  pendingApplications: number;
  newSubscribers7d: number;
}

/* Accounts that must NOT be counted or listed as subscribers: profiles
 * whose login belongs to a partner or an agent, plus staff (admin)
 * accounts. Every login gets a profile (handle_new_user), so without
 * this filter the Subscribers list and counts fill up with partners,
 * agents and staff — Mm's rule (2026-11-18): subscribers show
 * subscribers, partners show partners, agents show agents. */
async function nonSubscriberIds(
  db: ReturnType<typeof getSupabase>
): Promise<Set<string>> {
  const [partners, agents, staff, attendants] = await Promise.all([
    db.from("partners").select("user_id").not("user_id", "is", null),
    db.from("agents").select("user_id").not("user_id", "is", null),
    db.from("profiles").select("id").eq("is_admin", true),
    // Partner attendants (migration_042) hold auth accounts too — they
    // are partner staff, never subscribers.
    db.from("partner_staff").select("user_id").not("user_id", "is", null),
  ]);
  const ids = new Set<string>();
  for (const r of (partners.data ?? []) as any[])
    if (r.user_id) ids.add(r.user_id as string);
  for (const r of (agents.data ?? []) as any[])
    if (r.user_id) ids.add(r.user_id as string);
  for (const r of (staff.data ?? []) as any[]) ids.add(r.id as string);
  for (const r of (attendants.data ?? []) as any[])
    if (r.user_id) ids.add(r.user_id as string);
  return ids;
}

/* Real-era boundary (Mm, 2026-12-30): partner onboarding started
 * 30 Dec 2026; everything before it is test data (test subscribers,
 * test-mode payments, test washes). Dashboard totals and the activity
 * feed exclude pre-boundary records so the board reads true. Records
 * are NOT deleted — they stay archived in their tables and admin
 * list pages. Pending payouts additionally require an approved
 * partner, so suspended test partners never show as money owed. */
export const REAL_ERA_START = "2026-12-30T00:00:00+01:00";

export async function adminDashboardStats(): Promise<DashboardStats> {
  const db = getSupabase();
  const [
    profiles,
    subs,
    washes,
    payments,
    ledger,
    approvedPartners,
    apps,
    excluded,
  ] = await Promise.all([
    db.from("profiles").select("id,created_at", { count: "exact" }).gte("created_at", REAL_ERA_START),
    db.from("subscriptions").select("status,washes_total,washes_remaining,renews_at").gte("created_at", REAL_ERA_START),
    db.from("wash_transactions").select("id", { count: "exact", head: true }).gte("redeemed_at", REAL_ERA_START),
    db.from("payments").select("amount").gte("paid_at", REAL_ERA_START),
    db
      .from("ledger_entries")
      .select("amount,status,partner:partners(status)")
      .eq("kind", "wash_earning")
      .gte("created_at", REAL_ERA_START),
    db
      .from("partners")
      .select("id", { count: "exact", head: true })
      .eq("status", "approved"),
    db
      .from("partner_applications")
      .select("ref", { count: "exact", head: true })
      .eq("status", "pending"),
    nonSubscriberIds(db),
  ]);

  const subRows = subs.data ?? [];
  const active = subRows.filter((s) => isLivePack(s.status, s.renews_at));
  const subscriberRows = (profiles.data ?? []).filter(
    (p) => !excluded.has(p.id)
  );
  const weekAgo = Date.now() - 7 * 864e5;
  const new7d = subscriberRows.filter(
    (p) => new Date(p.created_at).getTime() > weekAgo
  ).length;

  return {
    totalSubscribers: subscriberRows.length,
    activeSubscriptions: active.length,
    creditsIssued: subRows.reduce((s, r) => s + (r.washes_total ?? 0), 0),
    creditsRedeemed:
      subRows.reduce((s, r) => s + (r.washes_total ?? 0), 0) -
      subRows.reduce((s, r) => s + (r.washes_remaining ?? 0), 0),
    creditsRemaining: active.reduce(
      (s, r) => s + (r.washes_remaining ?? 0),
      0
    ),
    totalWashes: washes.count ?? 0,
    totalRevenue: (payments.data ?? []).reduce(
      (s, p) => s + (p.amount ?? 0),
      0
    ),
    pendingPayouts: (ledger.data ?? [])
      .filter(
        (l) =>
          l.status === "pending_settlement" &&
          (l as any).partner?.status === "approved"
      )
      .reduce((s, l) => s + (l.amount ?? 0), 0),
    activePartners: approvedPartners.count ?? 0,
    pendingApplications: apps.count ?? 0,
    newSubscribers7d: new7d,
  };
}

export interface ActivityItem {
  kind: "payment" | "wash" | "application" | "subscription" | "settlement";
  text: string;
  at: string;
  href: string;
}

export async function adminActivity(limit = 12): Promise<ActivityItem[]> {
  const db = getSupabase();
  const [pays, wash, apps, subs] = await Promise.all([
    db
      .from("payments")
      .select("amount,plan_name,paid_at,owner:profiles(name)")
      .gte("paid_at", REAL_ERA_START)
      .order("paid_at", { ascending: false })
      .limit(5),
    db
      .from("wash_transactions")
      .select("redeemed_at,subscriber:profiles(name),partner:partners(name)")
      .gte("redeemed_at", REAL_ERA_START)
      .order("redeemed_at", { ascending: false })
      .limit(5),
    db
      .from("partner_applications")
      .select("ref,created_at,payload")
      .gte("created_at", REAL_ERA_START)
      .order("created_at", { ascending: false })
      .limit(4),
    db
      .from("subscriptions")
      .select("plan_name,amount,created_at,owner:profiles(name)")
      .gte("created_at", REAL_ERA_START)
      .order("created_at", { ascending: false })
      .limit(4),
  ]);

  const items: ActivityItem[] = [];
  for (const p of pays.data ?? []) {
    const name = (p.owner as any)?.name ?? "Someone";
    items.push({
      kind: "payment",
      text: `${name} paid ${ngn(p.amount)} — ${p.plan_name}`,
      at: p.paid_at,
      href: "/admin/payments",
    });
  }
  for (const w of wash.data ?? []) {
    const s = (w.subscriber as any)?.name ?? "A subscriber";
    const pt = (w.partner as any)?.name ?? "a partner";
    items.push({
      kind: "wash",
      text: `${s} redeemed 1 credit at ${pt}`,
      at: w.redeemed_at,
      href: "/admin/washes",
    });
  }
  for (const a of apps.data ?? []) {
    const biz =
      (a.payload as any)?.business?.carWashName ??
      (a.payload as any)?.carWashName ??
      "A partner";
    items.push({
      kind: "application",
      text: `New partner application — ${biz}`,
      at: a.created_at,
      href: `/admin/applications/${a.ref}`,
    });
  }
  for (const s of subs.data ?? []) {
    const name = (s.owner as any)?.name ?? "Someone";
    items.push({
      kind: "subscription",
      text: `${name} subscribed — ${s.plan_name} (${ngn(s.amount)})`,
      at: s.created_at,
      href: "/admin/subscriptions",
    });
  }
  return items
    .sort((a, b) => new Date(b.at).getTime() - new Date(a.at).getTime())
    .slice(0, limit);
}

/* ---------------- subscribers ---------------- */

export interface AdminSubscriberRow {
  id: string;
  name: string;
  email: string;
  phone: string;
  area: string | null;
  createdAt: string;
  isAdmin: boolean;
  planName: string | null;
  planStatus: string | null;
  washesRemaining: number;
  washesTotal: number;
  renewsAt: string | null;
  totalWashes: number;
  totalPaid: number;
  vehicleCount: number;
  /** Priced category of the current pack (migration_055). */
  pricedCategory: string | null;
}

export async function adminListSubscribers(
  q: string
): Promise<AdminSubscriberRow[]> {
  const db = getSupabase();
  const query = q.trim().toLowerCase();
  let req = db
    .from("profiles")
    .select("id,name,email,phone,area,created_at,is_admin")
    .order("created_at", { ascending: false })
    .limit(200);
  if (query) {
    req = req.or(
      `name.ilike.%${query}%,email.ilike.%${query}%,phone.ilike.%${query}%`
    );
  }
  const { data: profiles, error } = await req;
  if (error) throw error;
  const excluded = await nonSubscriberIds(db);
  const visible = (profiles ?? []).filter((p) => !excluded.has(p.id));
  const ids = visible.map((p) => p.id);
  if (ids.length === 0) return [];

  const [subs, wash, pays, vehs] = await Promise.all([
    db.from("subscriptions").select("*").in("owner_id", ids),
    db.from("wash_transactions").select("subscriber_id").in("subscriber_id", ids),
    db.from("payments").select("owner_id,amount").in("owner_id", ids),
    db.from("vehicles").select("owner_id").in("owner_id", ids),
  ]);

  const byOwner = <T,>(rows: T[] | null, key: (r: T) => string) => {
    const m = new Map<string, T[]>();
    for (const r of rows ?? []) {
      const k = key(r);
      if (!m.has(k)) m.set(k, []);
      m.get(k)!.push(r);
    }
    return m;
  };
  const subMap = byOwner(subs.data, (s: any) => s.owner_id);
  const washMap = byOwner(wash.data, (w: any) => w.subscriber_id);
  const payMap = byOwner(pays.data, (p: any) => p.owner_id);
  const vehMap = byOwner(vehs.data, (v: any) => v.owner_id);

  return visible.map((p) => {
    const ss = (subMap.get(p.id) ?? []).sort(
      (a: any, b: any) =>
        new Date(b.created_at ?? 0).getTime() - new Date(a.created_at ?? 0).getTime()
    );
    const cur =
      ss.find((s: any) => isLivePack(s.status, s.renews_at)) ?? ss[0];
    return {
      id: p.id,
      name: p.name,
      email: p.email,
      phone: p.phone,
      area: p.area ?? null,
      createdAt: p.created_at,
      isAdmin: !!p.is_admin,
      planName: cur?.plan_name ?? null,
      planStatus: cur
        ? effectivePackStatus(cur.status, cur.renews_at)
        : null,
      washesRemaining:
        cur && isLivePack(cur.status, cur.renews_at)
          ? (cur.washes_remaining ?? 0)
          : 0,
      washesTotal: cur?.washes_total ?? 0,
      renewsAt: cur?.renews_at ?? null,
      totalWashes: (washMap.get(p.id) ?? []).length,
      totalPaid: (payMap.get(p.id) ?? []).reduce(
        (s: number, x: any) => s + (x.amount ?? 0),
        0
      ),
      vehicleCount: (vehMap.get(p.id) ?? []).length,
      pricedCategory: cur?.priced_category ?? null,
    };
  });
}

export interface AdminSubscriberDetail {
  profile: {
    id: string;
    name: string;
    email: string;
    phone: string;
    area: string | null;
    createdAt: string;
    isAdmin: boolean;
  };
  vehicles: {
    id: string;
    label: string;
    plate: string | null;
    color: string | null;
    bodyClass: string | null;
    pendingActivation: boolean;
  }[];
  subscriptions: {
    id: string;
    planName: string;
    amount: number;
    status: string;
    washesTotal: number;
    washesRemaining: number;
    startedAt: string;
    renewsAt: string;
    pricedCategory: string | null;
  }[];
  washes: {
    id: string;
    at: string;
    partnerName: string;
    partnerId: string;
    type: string;
    payout: number;
  }[];
  payments: {
    id: string;
    amount: number;
    planName: string;
    method: string;
    reference: string;
    paidAt: string;
  }[];
  reviews: { id: string; partnerName: string; rating: number; body: string; at: string }[];
}

export async function adminSubscriberDetail(
  id: string
): Promise<AdminSubscriberDetail | null> {
  const db = getSupabase();
  const { data: p, error } = await db
    .from("profiles")
    .select("id,name,email,phone,area,created_at,is_admin")
    .eq("id", id)
    .maybeSingle();
  if (error) throw error;
  if (!p) return null;

  const [vehs, subs, wash, pays, revs] = await Promise.all([
    db.from("vehicles").select("*").eq("owner_id", id),
    db
      .from("subscriptions")
      .select("*")
      .eq("owner_id", id)
      .order("created_at", { ascending: false }),
    db
      .from("wash_transactions")
      .select("id,redeemed_at,type,payout,partner_id,partner:partners(name)")
      .eq("subscriber_id", id)
      .order("redeemed_at", { ascending: false })
      .limit(50),
    db
      .from("payments")
      .select("id,amount,plan_name,method,reference,paid_at")
      .eq("owner_id", id)
      .order("paid_at", { ascending: false }),
    db
      .from("reviews")
      .select("id,rating,body,created_at,partner:partners(name)")
      .eq("subscriber_id", id)
      .order("created_at", { ascending: false }),
  ]);

  return {
    profile: {
      id: p.id,
      name: p.name,
      email: p.email,
      phone: p.phone,
      area: p.area ?? null,
      createdAt: p.created_at,
      isAdmin: !!p.is_admin,
    },
    vehicles: (vehs.data ?? []).map((v: any) => ({
      id: v.id,
      label: v.label,
      plate: v.plate,
      color: v.color,
      bodyClass: v.body_class ?? null,
      pendingActivation: !!v.pending_activation,
    })),
    subscriptions: (subs.data ?? []).map((s: any) => ({
      id: s.id,
      planName: s.plan_name,
      amount: s.amount,
      status: effectivePackStatus(s.status, s.renews_at),
      washesTotal: s.washes_total,
      washesRemaining: s.washes_remaining,
      startedAt: s.started_at,
      renewsAt: s.renews_at,
      pricedCategory: s.priced_category ?? null,
    })),
    washes: (wash.data ?? []).map((w: any) => ({
      id: w.id,
      at: w.redeemed_at,
      partnerName: w.partner?.name ?? w.partner_id,
      partnerId: w.partner_id,
      type: w.type,
      payout: w.payout,
    })),
    payments: (pays.data ?? []).map((x: any) => ({
      id: x.id,
      amount: x.amount,
      planName: x.plan_name,
      method: x.method,
      reference: x.reference,
      paidAt: x.paid_at,
    })),
    reviews: (revs.data ?? []).map((r: any) => ({
      id: r.id,
      partnerName: r.partner?.name ?? "—",
      rating: r.rating,
      body: r.body,
      at: r.created_at,
    })),
  };
}

export async function adminCancelSubscription(
  subscriptionId: string,
  reason: string
): Promise<void> {
  const db = getSupabase();
  const { data: sub } = await db
    .from("subscriptions")
    .select("id,plan_name,owner_id")
    .eq("id", subscriptionId)
    .maybeSingle();
  const { error } = await db
    .from("subscriptions")
    .update({ status: "cancelled" })
    .eq("id", subscriptionId);
  if (error) throw error;
  await logAdminAction(
    "subscription.cancel",
    "subscription",
    subscriptionId,
    `Cancelled ${sub?.plan_name ?? "subscription"} (${subscriptionId}). Reason: ${reason}`
  );
}

/**
 * Remove a car from a subscriber's account (sold car / transfer,
 * wrong plate, duplicate). Frees the plate immediately under the
 * one-plate-one-account rule (migration_050). Always audit-logged —
 * admin changes to a subscriber's account are never silent. Past
 * washes keep their vehicle snapshots.
 */
export async function adminRemoveVehicle(
  subscriberId: string,
  vehicleId: string,
  reason: string
): Promise<void> {
  const db = getSupabase();
  const { data: veh } = await db
    .from("vehicles")
    .select("id,label,plate")
    .eq("id", vehicleId)
    .eq("owner_id", subscriberId)
    .maybeSingle();
  if (!veh) throw new Error("That vehicle was not found on this subscriber.");
  const { error } = await db
    .from("vehicles")
    .delete()
    .eq("id", vehicleId)
    .eq("owner_id", subscriberId);
  if (error) throw error;
  await logAdminAction(
    "vehicle.remove",
    "subscriber",
    subscriberId,
    `Removed ${(veh as any).label} · ${(veh as any).plate ?? "no plate"} (${vehicleId}). Reason: ${reason}`
  );
}

/* ---------------- partners ---------------- */

export interface AdminPartnerRow {
  id: string;
  name: string;
  area: string;
  status: string;
  phone: string;
  rating: number;
  reviewCount: number;
  washes: number;
  earnings: number;
  settlementRate: number;
}

export async function adminListPartners(
  q: string,
  status: string
): Promise<AdminPartnerRow[]> {
  const db = getSupabase();
  const query = q.trim().toLowerCase();
  let req = db
    .from("partners")
    .select("id,name,area,status,phone,rating,reviews,settlement_rate")
    .order("name")
    .limit(200);
  if (status !== "all") req = req.eq("status", status);
  if (query) req = req.or(`name.ilike.%${query}%,area.ilike.%${query}%`);
  const { data, error } = await req;
  if (error) throw error;
  const ids = (data ?? []).map((p: any) => p.id);
  const wash =
    ids.length > 0
      ? await db.from("wash_transactions").select("partner_id,payout").in("partner_id", ids)
      : { data: [] as any[] };

  const agg = new Map<string, { n: number; earn: number }>();
  for (const w of (wash as any).data ?? []) {
    const a = agg.get(w.partner_id) ?? { n: 0, earn: 0 };
    a.n += 1;
    a.earn += w.payout ?? 0;
    agg.set(w.partner_id, a);
  }
  return (data ?? []).map((p: any) => ({
    id: p.id,
    name: p.name,
    area: p.area ?? "—",
    status: p.status,
    phone: p.phone ?? "—",
    rating: Number(p.rating ?? 5),
    reviewCount: p.reviews ?? 0,
    washes: agg.get(p.id)?.n ?? 0,
    earnings: agg.get(p.id)?.earn ?? 0,
    settlementRate: p.settlement_rate ?? 0,
  }));
}

export interface AdminPartnerDetail {
  partner: any;
  washes: { id: string; at: string; subscriberName: string; type: string; payout: number }[];
  reviews: { id: string; subscriberName: string; rating: number; body: string; at: string }[];
  settlements: any[];
  stats: { totalWashes: number; totalEarnings: number; thisMonthWashes: number; avgRating: number };
}

export async function adminPartnerDetail(
  id: string
): Promise<AdminPartnerDetail | null> {
  const db = getSupabase();
  const { data: p, error } = await db
    .from("partners")
    .select("*")
    .eq("id", id)
    .maybeSingle();
  if (error) throw error;
  if (!p) return null;

  const [wash, revs, settles] = await Promise.all([
    db
      .from("wash_transactions")
      .select("id,redeemed_at,type,payout,subscriber:profiles(name)")
      .eq("partner_id", id)
      .order("redeemed_at", { ascending: false })
      .limit(100),
    db
      .from("reviews")
      .select("id,rating,body,created_at,subscriber:profiles(name)")
      .eq("partner_id", id)
      .order("created_at", { ascending: false })
      .limit(50),
    db
      .from("settlements")
      .select("*")
      .eq("partner_id", id)
      .order("created_at", { ascending: false })
      .limit(12),
  ]);

  const wRows = (wash.data ?? []) as any[];
  const monthStart = new Date();
  monthStart.setDate(1);
  monthStart.setHours(0, 0, 0, 0);
  return {
    partner: p,
    washes: wRows.map((w) => ({
      id: w.id,
      at: w.redeemed_at,
      subscriberName: w.subscriber?.name ?? "—",
      type: w.type,
      payout: w.payout,
    })),
    reviews: ((revs.data ?? []) as any[]).map((r) => ({
      id: r.id,
      subscriberName: r.subscriber?.name ?? "—",
      rating: r.rating,
      body: r.body,
      at: r.created_at,
    })),
    settlements: settles.data ?? [],
    stats: {
      totalWashes: wRows.length,
      totalEarnings: wRows.reduce((s, w) => s + (w.payout ?? 0), 0),
      thisMonthWashes: wRows.filter(
        (w) => new Date(w.redeemed_at) >= monthStart
      ).length,
      avgRating: Number(p.rating ?? 5),
    },
  };
}

/* ---------------- washes / payments / credits ---------------- */

export interface AdminWashRow {
  id: string;
  at: string;
  subscriberName: string;
  subscriberId: string;
  partnerName: string;
  partnerId: string;
  type: string;
  payout: number;
}

export async function adminListWashes(
  q: string,
  limit = 100
): Promise<AdminWashRow[]> {
  const db = getSupabase();
  const { data, error } = await db
    .from("wash_transactions")
    .select(
      "id,redeemed_at,type,payout,partner_id,subscriber_id,subscriber:profiles(name),partner:partners(name)"
    )
    .order("redeemed_at", { ascending: false })
    .limit(limit);
  if (error) throw error;
  const query = q.trim().toLowerCase();
  const rows = ((data ?? []) as any[]).map((w) => ({
    id: w.id,
    at: w.redeemed_at,
    subscriberName: w.subscriber?.name ?? "—",
    subscriberId: w.subscriber_id,
    partnerName: w.partner?.name ?? w.partner_id,
    partnerId: w.partner_id,
    type: w.type,
    payout: w.payout,
  }));
  if (!query) return rows;
  return rows.filter(
    (r) =>
      r.subscriberName.toLowerCase().includes(query) ||
      r.partnerName.toLowerCase().includes(query) ||
      r.id.toLowerCase().includes(query)
  );
}

export interface AdminPaymentRow {
  id: string;
  amount: number;
  planName: string;
  method: string;
  reference: string;
  paidAt: string;
  subscriberName: string;
  subscriberId: string;
}

export interface AdminPaymentFlagRow {
  id: string;
  reference: string;
  kind: string;
  amount: number | null;
  reason: string;
  status: string;
  createdAt: string;
}

/** Open payment issue flags (migration_062): refund-due, refunds,
 * disputes. Fail-soft to [] before the migration runs. */
export async function adminListPaymentFlags(): Promise<
  AdminPaymentFlagRow[]
> {
  const db = getSupabase();
  const { data, error } = await db
    .from("payment_flags")
    .select("id,reference,kind,amount,reason,status,created_at")
    .eq("status", "open")
    .order("created_at", { ascending: false })
    .limit(100);
  if (error) return [];
  return ((data ?? []) as any[]).map((x) => ({
    id: x.id,
    reference: x.reference,
    kind: x.kind,
    amount: x.amount,
    reason: x.reason,
    status: x.status,
    createdAt: x.created_at,
  }));
}

export async function adminListPayments(
  q: string,
  limit = 100
): Promise<AdminPaymentRow[]> {
  const db = getSupabase();
  const { data, error } = await db
    .from("payments")
    .select("id,amount,plan_name,method,reference,paid_at,owner_id,owner:profiles(name)")
    .order("paid_at", { ascending: false })
    .limit(limit);
  if (error) throw error;
  const query = q.trim().toLowerCase();
  const rows = ((data ?? []) as any[]).map((x) => ({
    id: x.id,
    amount: x.amount,
    planName: x.plan_name,
    method: x.method,
    reference: x.reference,
    paidAt: x.paid_at,
    subscriberName: x.owner?.name ?? "—",
    subscriberId: x.owner_id,
  }));
  if (!query) return rows;
  return rows.filter(
    (r) =>
      r.subscriberName.toLowerCase().includes(query) ||
      r.reference.toLowerCase().includes(query) ||
      r.planName.toLowerCase().includes(query)
  );
}

export interface CreditOverview {
  issued: number;
  redeemed: number;
  remaining: number;
  expired: number;
  rows: {
    subscriberName: string;
    subscriberId: string;
    planName: string;
    status: string;
    issued: number;
    redeemed: number;
    remaining: number;
    renewsAt: string;
  }[];
}

export async function adminCreditOverview(): Promise<CreditOverview> {
  const db = getSupabase();
  const { data: subs, error } = await db
    .from("subscriptions")
    .select("owner_id,plan_name,status,washes_total,washes_remaining,renews_at,owner:profiles(name)")
    .order("created_at", { ascending: false })
    .limit(500);
  if (error) throw error;
  const rows = ((subs ?? []) as any[]).map((s) => ({
    subscriberName: s.owner?.name ?? "—",
    subscriberId: s.owner_id,
    planName: s.plan_name,
    status: effectivePackStatus(s.status, s.renews_at),
    issued: s.washes_total ?? 0,
    redeemed: (s.washes_total ?? 0) - (s.washes_remaining ?? 0),
    remaining: isLivePack(s.status, s.renews_at)
      ? (s.washes_remaining ?? 0)
      : 0,
    renewsAt: s.renews_at,
  }));
  return {
    issued: rows.reduce((s, r) => s + r.issued, 0),
    redeemed: rows.reduce((s, r) => s + r.redeemed, 0),
    remaining: rows.reduce((s, r) => s + r.remaining, 0),
    expired: rows
      .filter((r) => r.status === "expired")
      .reduce((s, r) => s + (r.issued - r.redeemed), 0),
    rows,
  };
}

/* ---------------- subscriptions ---------------- */

export interface AdminSubscriptionRow {
  id: string;
  subscriberName: string;
  subscriberId: string;
  planName: string;
  amount: number;
  status: string;
  washesTotal: number;
  washesRemaining: number;
  startedAt: string;
  renewsAt: string;
}

export async function adminListSubscriptions(
  status: string
): Promise<AdminSubscriptionRow[]> {
  const db = getSupabase();
  let req = db
    .from("subscriptions")
    .select(
      "id,plan_name,amount,status,washes_total,washes_remaining,started_at,renews_at,owner_id,owner:profiles(name)"
    )
    .order("created_at", { ascending: false })
    .limit(300);
  // 'active'/'expired' are derived from the expiry date (stale rows keep
  // status 'active' past renews_at), so those filters run client-side.
  if (status !== "all" && status !== "active" && status !== "expired") {
    req = req.eq("status", status);
  }
  const { data, error } = await req;
  if (error) throw error;
  return ((data ?? []) as any[])
    .map((s) => ({ ...s, effStatus: effectivePackStatus(s.status, s.renews_at) }))
    .filter((s) => status === "all" || s.effStatus === status)
    .map((s) => ({
    id: s.id,
    subscriberName: s.owner?.name ?? "—",
    subscriberId: s.owner_id,
    planName: s.plan_name,
    amount: s.amount,
    status: s.effStatus,
    washesTotal: s.washes_total,
    washesRemaining: s.washes_remaining,
    startedAt: s.started_at,
    renewsAt: s.renews_at,
  }));
}

/* ---------------- settlements ---------------- */

export interface AdminSettlementRow {
  id: string;
  partnerId: string;
  partnerName: string;
  period: string;
  washes: number;
  payable: number;
  status: string;
  settlementDate: string;
  paidAt: string | null;
}

export interface PendingAccrual {
  partnerId: string;
  partnerName: string;
  washes: number;
  gross: number;
  fee: number;
  payable: number;
  /** The settlement window these entries belong to (S-M1). */
  windowStart: string; // ISO, inclusive
  windowEnd: string; // ISO, exclusive
  payDate: string; // ISO — 20th (1–15 window) or 5th next month (16–end)
  windowLabel: string; // e.g. "December 2026 (1–15)"
  /** Washes + gross by vehicle category (migration_055). */
  byCategory?: CategoryBreakdownRow[];
}

/** Partners with wash earnings accrued but not yet in any settlement,
 *  grouped per partner AND per twice-monthly window (S-M1), paged
 *  past the 1,000-row PostgREST cap (S-M4). */
export async function adminPendingAccruals(): Promise<PendingAccrual[]> {
  const db = getSupabase();
  const data = await fetchAllRows<any>((from, to) =>
    db
      .from("ledger_entries")
      .select("partner_id,amount,created_at,ref,label,partner:partners(name)")
      .eq("kind", "wash_earning")
      .eq("status", "pending_settlement")
      .order("created_at", { ascending: true })
      .range(from, to)
  );
  const m = new Map<string, PendingAccrual>();
  const refsByKey = new Map<string, string[]>();
  const extrasByKey = new Map<string, { count: number; gross: number }>();
  for (const l of data) {
    const w: SettlementWindow = settlementWindowFor(new Date(l.created_at));
    const key = `${l.partner_id}|${w.start.toISOString()}`;
    const a = m.get(key) ?? {
      partnerId: l.partner_id,
      partnerName: l.partner?.name ?? l.partner_id,
      washes: 0,
      gross: 0,
      fee: 0,
      payable: 0,
      windowStart: w.start.toISOString(),
      windowEnd: w.end.toISOString(),
      payDate: w.payDate.toISOString(),
      windowLabel: w.label,
    };
    if (String(l.label ?? "").startsWith("Extras session")) {
      const ex = extrasByKey.get(key) ?? { count: 0, gross: 0 };
      ex.count += 1;
      ex.gross += l.amount ?? 0;
      extrasByKey.set(key, ex);
    } else {
      a.washes += 1;
    }
    a.gross += l.amount ?? 0;
    m.set(key, a);
    if (l.ref) {
      const refs = refsByKey.get(key) ?? [];
      refs.push(l.ref);
      refsByKey.set(key, refs);
    }
  }
  // Category breakdown per accrual (display-only, fail-soft).
  try {
    const allRefs = [...refsByKey.values()].flat();
    if (allRefs.length > 0) {
      const { data: washes } = await db
        .from("wash_transactions")
        .select("id,vehicle_class,payout")
        .in("id", allRefs);
      const byId = new Map(
        ((washes ?? []) as any[]).map((w) => [w.id, w])
      );
      for (const [key, refs] of refsByKey) {
        const a = m.get(key);
        if (!a) continue;
        a.byCategory = categoryBreakdown(
          refs
            .map((r) => byId.get(r))
            .filter(Boolean)
            .map((w: any) => ({
              vehicleClass: w.vehicle_class,
              payout: w.payout,
            }))
        );
      }
    }
  } catch {
    /* breakdown never blocks settlement generation */
  }
  for (const [key, ex] of extrasByKey) {
    const a = m.get(key);
    if (a) {
      a.byCategory = [
        ...(a.byCategory ?? []),
        { category: "Extras session", washes: ex.count, gross: ex.gross },
      ];
    }
  }
  return [...m.values()].map((a) => {
    const fee = 0; // no WashSMART fee: rates net to partner (Mm, 2026-12-22)
    return { ...a, fee, payable: a.gross - fee };
  });
}

/**
 * Generate one partner's settlement for ONE window. All the money
 * movement happens inside the generate_settlement RPC (migration_052)
 * in a single transaction: advisory lock per partner, the window's
 * pending entries claimed FOR UPDATE, settlement inserted with a
 * sequence ID, entries stamped with settlement_id, audit row written
 * — no partial states, no double generation (S-M1/S-M2).
 */
export async function adminGenerateSettlement(
  accrual: PendingAccrual
): Promise<string> {
  const db = getSupabase();
  const { data, error } = await db.rpc("generate_settlement", {
    p_partner_id: accrual.partnerId,
    p_start: accrual.windowStart,
    p_end: accrual.windowEnd,
    p_settle_date: accrual.payDate,
    p_period_label: accrual.windowLabel,
  });
  if (error) throw error;
  return data as string;
}

export async function adminListSettlements(
  status: string
): Promise<AdminSettlementRow[]> {
  const db = getSupabase();
  let req = db
    .from("settlements")
    .select("id,partner_id,period,washes,payable,status,settlement_date,paid_at,partner:partners(name)")
    .order("created_at", { ascending: false })
    .limit(200);
  if (status !== "all") req = req.eq("status", status);
  const { data, error } = await req;
  if (error) throw error;
  return ((data ?? []) as any[]).map((s) => ({
    id: s.id,
    partnerId: s.partner_id,
    partnerName: s.partner?.name ?? s.partner_id,
    period: s.period,
    washes: s.washes,
    payable: s.payable,
    status: s.status,
    settlementDate: s.settlement_date,
    paidAt: s.paid_at,
  }));
}

export async function adminApproveSettlement(id: string): Promise<void> {
  const db = getSupabase();
  const { data: s } = await db
    .from("settlements")
    .select("id,partner_id,payable,period,status,partner:partners(name,user_id)")
    .eq("id", id)
    .maybeSingle();
  if (!s) throw new Error("Settlement not found");
  if ((s as any).status !== "pending") throw new Error("Only pending settlements can be approved");
  // m-24: status guard on the UPDATE itself — a racing mark-paid
  // must never be reverted to "approved" by a stale tab.
  const { data: updated, error } = await db
    .from("settlements")
    .update({ status: "approved" })
    .eq("id", id)
    .eq("status", "pending")
    .select("id");
  if (error) throw error;
  if (!updated || updated.length === 0)
    throw new Error("Settlement status changed — refresh and try again.");
  // Ledger entries were moved pending_settlement → settled at generation time.
  await logAdminAction(
    "settlement.approve",
    "settlement",
    id,
    `Approved ${(s as any).partner?.name ?? s.partner_id} ${s.period} — ${ngn(s.payable)} payable`
  );
  const partnerUserId = (s as any).partner?.user_id as string | null;
  if (partnerUserId) {
    notifySoon(
      partnerUserId,
      "settlement_approved",
      "Settlement approved",
      `Your ${s.period} settlement of ${ngn(s.payable)} was approved and is being processed.`,
      `/partner/earnings`,
      "partner"
    );
  }
}

export async function adminMarkSettlementPaid(
  id: string,
  reference: string
): Promise<void> {
  const db = getSupabase();
  const { data: s } = await db
    .from("settlements")
    .select("id,partner_id,payable,period,status,period_start,period_end,partner:partners(name,user_id)")
    .eq("id", id)
    .maybeSingle();
  if (!s) throw new Error("Settlement not found");
  if ((s as any).status !== "approved")
    throw new Error("Only approved settlements can be marked paid");
  // m-24: status guard on the UPDATE itself (see approve above).
  // The ledger close-out below already checks its error.
  const { data: updated, error } = await db
    .from("settlements")
    .update({ status: "paid", paid_at: new Date().toISOString(), note: reference })
    .eq("id", id)
    .eq("status", "approved")
    .select("id");
  if (error) throw error;
  if (!updated || updated.length === 0)
    throw new Error("Settlement status changed — refresh and try again.");
  // Close out exactly this settlement's entries — by settlement_id,
  // never by overlapping date window (S-M1: window-based closing
  // cross-contaminated settlements generated in the same month).
  const { error: ledgerError } = await db
    .from("ledger_entries")
    .update({ status: "paid" })
    .eq("settlement_id", id)
    .eq("status", "settled");
  if (ledgerError) throw ledgerError;
  await logAdminAction(
    "settlement.paid",
    "settlement",
    id,
    `Paid ${(s as any).partner?.name ?? s.partner_id} ${s.period} — ${ngn(s.payable)}. Ref: ${reference}`
  );
  const partnerUserId = (s as any).partner?.user_id as string | null;
  if (partnerUserId) {
    notifySoon(
      partnerUserId,
      "settlement_paid",
      "Settlement paid 💸",
      `Your ${s.period} settlement of ${ngn(s.payable)} has been paid. Ref: ${reference}`,
      `/partner/earnings`,
      "partner"
    );
  }
}

/* ---------------- inspections ---------------- */

export const INSPECTION_ITEMS: { key: string; label: string }[] = [
  { key: "washing_area", label: "Washing area" },
  { key: "water", label: "Water availability" },
  { key: "drainage", label: "Drainage" },
  { key: "waiting_area", label: "Customer waiting area" },
  { key: "safety", label: "Safety" },
  { key: "cleanliness", label: "Cleanliness" },
  { key: "equipment", label: "Equipment" },
  { key: "service_quality", label: "Service quality" },
  { key: "hours", label: "Operating hours" },
  { key: "location", label: "Location verified" },
];

export interface ChecklistEntry {
  pass: boolean | null;
  note: string;
}

export interface Inspection {
  id: string;
  applicationRef: string;
  partnerId: string | null;
  checklist: Record<string, ChecklistEntry>;
  score: number;
  inspectorName: string;
  notes: string;
  status: "in_progress" | "passed" | "failed";
  inspectedAt: string | null;
  updatedAt: string;
}

export function emptyChecklist(): Record<string, ChecklistEntry> {
  const c: Record<string, ChecklistEntry> = {};
  for (const item of INSPECTION_ITEMS) c[item.key] = { pass: null, note: "" };
  return c;
}

export function inspectionScore(
  checklist: Record<string, ChecklistEntry>
): number {
  const answered = INSPECTION_ITEMS.filter(
    (i) => checklist[i.key]?.pass !== null && checklist[i.key]?.pass !== undefined
  );
  if (answered.length === 0) return 0;
  const passed = answered.filter((i) => checklist[i.key]?.pass === true).length;
  return Math.round((passed / INSPECTION_ITEMS.length) * 100);
}

function mapInspection(r: any): Inspection {
  return {
    id: r.id,
    applicationRef: r.application_ref,
    partnerId: r.partner_id,
    checklist: { ...emptyChecklist(), ...(r.checklist ?? {}) },
    score: r.score ?? 0,
    inspectorName: r.inspector_name ?? "",
    notes: r.notes ?? "",
    status: r.status,
    inspectedAt: r.inspected_at,
    updatedAt: r.updated_at,
  };
}

export async function getInspection(
  applicationRef: string
): Promise<Inspection | null> {
  const { data, error } = await getSupabase()
    .from("inspections")
    .select("*")
    .eq("application_ref", applicationRef)
    .maybeSingle();
  if (error) throw error;
  return data ? mapInspection(data) : null;
}

export async function saveInspection(input: {
  applicationRef: string;
  checklist: Record<string, ChecklistEntry>;
  inspectorName: string;
  notes: string;
  status: "in_progress" | "passed" | "failed";
}): Promise<Inspection> {
  const db = getSupabase();
  // m-27: enforce the inspection lock here, not only in the page UI —
  // a rejected application must never gain an inspection record.
  const { data: app, error: appError } = await db
    .from("partner_applications")
    .select("status")
    .eq("ref", input.applicationRef)
    .maybeSingle();
  if (appError) throw appError;
  if (!app) throw new Error("Application not found");
  if ((app as any).status === "rejected")
    throw new Error("Cannot save an inspection for a rejected application.");
  const score = inspectionScore(input.checklist);
  const payload = {
    application_ref: input.applicationRef,
    checklist: input.checklist,
    score,
    inspector_name: input.inspectorName.trim(),
    notes: input.notes.trim(),
    status: input.status,
    inspected_at:
      input.status === "in_progress" ? null : new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };
  const { data, error } = await db
    .from("inspections")
    .upsert(payload, { onConflict: "application_ref" })
    .select()
    .single();
  if (error) throw error;
  await logAdminAction(
    "inspection.save",
    "inspection",
    input.applicationRef,
    `Inspection ${input.status} — score ${score}% — by ${input.inspectorName.trim() || "staff"}`
  );
  return mapInspection(data);
}

export interface InspectionListRow {
  id: string;
  applicationRef: string;
  businessName: string;
  area: string;
  status: "in_progress" | "passed" | "failed";
  score: number;
  inspectorName: string;
  updatedAt: string;
}

export async function listInspections(): Promise<InspectionListRow[]> {
  const { data, error } = await getSupabase()
    .from("inspections")
    .select("id,application_ref,status,score,inspector_name,updated_at")
    .order("updated_at", { ascending: false })
    .limit(200);
  if (error) throw error;
  const rows = (data ?? []) as any[];
  if (rows.length === 0) return [];
  const refs = rows.map((r) => r.application_ref);
  const { data: apps } = await getSupabase()
    .from("partner_applications")
    .select("ref,payload")
    .in("ref", refs);
  const nameByRef = new Map<string, { name: string; area: string }>();
  for (const a of (apps ?? []) as any[]) {
    const p = a.payload ?? {};
    nameByRef.set(a.ref, {
      name: p.business?.carWashName ?? p.carWashName ?? a.ref,
      area: p.location?.area ?? "",
    });
  }
  return rows.map((r) => ({
    id: r.id,
    applicationRef: r.application_ref,
    businessName: nameByRef.get(r.application_ref)?.name ?? r.application_ref,
    area: nameByRef.get(r.application_ref)?.area ?? "",
    status: r.status,
    score: r.score ?? 0,
    inspectorName: r.inspector_name ?? "",
    updatedAt: r.updated_at,
  }));
}

/* ---------------- fraud & risk ---------------- */

export interface FraudFlag {
  rule: string;
  ruleLabel: string;
  entityId: string;
  entityName: string;
  entityKind: "partner" | "subscriber";
  severity: "high" | "medium";
  description: string;
  href: string;
  at: string;
}

/**
 * Rule-based anomaly detection over recent wash redemptions.
 * Flags are stateless (recomputed); dismissals persist in fraud_dismissals.
 */
export async function adminFraudFlags(): Promise<FraudFlag[]> {
  const db = getSupabase();
  const since = new Date(Date.now() - 30 * 864e5).toISOString();
  const { data, error } = await db
    .from("wash_transactions")
    .select(
      "id,redeemed_at,partner_id,subscriber_id,partner:partners(name),subscriber:profiles(name,created_at)"
    )
    .gte("redeemed_at", since)
    .order("redeemed_at", { ascending: true })
    .limit(2000);
  if (error) throw error;
  const rows = (data ?? []) as any[];
  const flags: FraudFlag[] = [];

  // Rule 1: partner velocity burst — ≥8 washes in any rolling 2h window.
  const byPartner = new Map<string, any[]>();
  for (const w of rows) {
    if (!byPartner.has(w.partner_id)) byPartner.set(w.partner_id, []);
    byPartner.get(w.partner_id)!.push(w);
  }
  for (const [pid, ws] of byPartner) {
    const times = ws.map((w) => new Date(w.redeemed_at).getTime()).sort((a, b) => a - b);
    let burst = 0;
    for (let i = 0; i < times.length; i++) {
      let j = i;
      while (j < times.length && times[j] - times[i] <= 2 * 3600e3) j++;
      burst = Math.max(burst, j - i);
    }
    if (burst >= 8) {
      flags.push({
        rule: "partner_burst",
        ruleLabel: "Redemption burst",
        entityId: pid,
        entityName: ws[0].partner?.name ?? pid,
        entityKind: "partner",
        severity: "high",
        description: `${burst} washes within 2 hours — far above a normal pace. Possible QR sharing or batch scanning.`,
        href: `/admin/partners/${pid}`,
        at: ws[ws.length - 1].redeemed_at,
      });
    }
  }

  // Rule 2: subscriber rapid repeat — 2+ washes within 30 minutes.
  const bySub = new Map<string, any[]>();
  for (const w of rows) {
    if (!bySub.has(w.subscriber_id)) bySub.set(w.subscriber_id, []);
    bySub.get(w.subscriber_id)!.push(w);
  }
  for (const [sid, ws] of bySub) {
    const times = ws.map((w) => new Date(w.redeemed_at).getTime()).sort((a, b) => a - b);
    let rapid = false;
    for (let i = 1; i < times.length; i++) {
      if (times[i] - times[i - 1] <= 30 * 60e3) {
        rapid = true;
        break;
      }
    }
    if (rapid) {
      flags.push({
        rule: "rapid_repeat",
        ruleLabel: "Rapid repeat wash",
        entityId: sid,
        entityName: ws[0].subscriber?.name ?? sid.slice(0, 8),
        entityKind: "subscriber",
        severity: "medium",
        description: `${ws.length} washes in 30 days with at least two less than 30 minutes apart. Two cars back-to-back is plausible — worth a glance.`,
        href: `/admin/subscribers/${sid}`,
        at: ws[ws.length - 1].redeemed_at,
      });
    }
  }

  // Rule 3: single-partner concentration — ≥5 washes, all at one partner.
  for (const [sid, ws] of bySub) {
    if (ws.length >= 5) {
      const partners = new Set(ws.map((w) => w.partner_id));
      if (partners.size === 1) {
        const pid = [...partners][0];
        flags.push({
          rule: "single_partner",
          ruleLabel: "Single-partner concentration",
          entityId: sid,
          entityName: ws[0].subscriber?.name ?? sid.slice(0, 8),
          entityKind: "subscriber",
          severity: "medium",
          description: `All ${ws.length} washes at one partner (${ws[0].partner?.name ?? pid}). Could be loyalty — or a collusion pattern.`,
          href: `/admin/subscribers/${sid}`,
          at: ws[ws.length - 1].redeemed_at,
        });
      }
    }
  }

  // Rule 4: new-account burst — account < 7 days old with ≥3 washes.
  const weekAgo = Date.now() - 7 * 864e5;
  for (const [sid, ws] of bySub) {
    const created = ws[0].subscriber?.created_at
      ? new Date(ws[0].subscriber.created_at).getTime()
      : 0;
    if (created > weekAgo && ws.length >= 3) {
      flags.push({
        rule: "new_account_burst",
        ruleLabel: "New-account burst",
        entityId: sid,
        entityName: ws[0].subscriber?.name ?? sid.slice(0, 8),
        entityKind: "subscriber",
        severity: "medium",
        description: `Account created within the last 7 days with ${ws.length} washes already.`,
        href: `/admin/subscribers/${sid}`,
        at: ws[ws.length - 1].redeemed_at,
      });
    }
  }

  // Hide dismissed.
  const { data: dismissed } = await db
    .from("fraud_dismissals")
    .select("rule,entity_id");
  const dismissedSet = new Set(
    ((dismissed ?? []) as any[]).map((d) => `${d.rule}:${d.entity_id}`)
  );
  return flags
    .filter((f) => !dismissedSet.has(`${f.rule}:${f.entityId}`))
    .sort((a, b) => new Date(b.at).getTime() - new Date(a.at).getTime());
}

export async function adminDismissFraudFlag(
  rule: string,
  entityId: string,
  reason: string
): Promise<void> {
  const { error } = await getSupabase()
    .from("fraud_dismissals")
    .upsert({ rule, entity_id: entityId, reason }, { onConflict: "rule,entity_id" });
  if (error) throw error;
  await logAdminAction(
    "fraud.dismiss",
    "fraud_flag",
    `${rule}:${entityId}`,
    `Dismissed ${rule} flag. Reason: ${reason}`
  ).catch(() => {});
}

/* ---------------- reports ---------------- */

export interface MonthlyPoint {
  month: string; // "Oct 2026"
  key: string; // "2026-10"
  value: number;
}

function last6Months(): { key: string; label: string }[] {
  const out: { key: string; label: string }[] = [];
  const d = new Date();
  d.setDate(1);
  for (let i = 5; i >= 0; i--) {
    const t = new Date(d.getFullYear(), d.getMonth() - i, 1);
    out.push({
      key: `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, "0")}`,
      label: t.toLocaleDateString("en-NG", { month: "short", year: "numeric" }),
    });
  }
  return out;
}

function monthKey(iso: string): string {
  const d = new Date(iso);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

export interface ReportData {
  revenueByMonth: MonthlyPoint[];
  washesByMonth: MonthlyPoint[];
  subsByMonth: MonthlyPoint[];
  planMix: { plan: string; subs: number; revenue: number }[];
  topPartners: { id: string; name: string; washes: number; gross: number }[];
  credits: {
    issued: number;
    redeemed: number;
    expiredUnused: number;
    activeRemaining: number;
  };
  totals: {
    revenue: number;
    washes: number;
    subscribers: number;
    avgWashesPerSub: number;
  };
}

export async function adminReportData(): Promise<ReportData> {
  const db = getSupabase();
  const months = last6Months();
  const since = `${months[0].key}-01T00:00:00.000Z`;

  const [payRes, washRes, subRes] = await Promise.all([
    db.from("payments").select("amount,plan_name,paid_at").gte("paid_at", since).limit(5000),
    db
      .from("wash_transactions")
      .select("id,redeemed_at,partner_id,payout,partner:partners(name)")
      .gte("redeemed_at", since)
      .limit(5000),
    db.from("subscriptions").select("id,plan_id,plan_name,washes_total,washes_remaining,status,created_at,owner_id,renews_at"),
  ]);
  if (payRes.error) throw payRes.error;
  if (washRes.error) throw washRes.error;
  if (subRes.error) throw subRes.error;

  const payments = (payRes.data ?? []) as any[];
  const washes = (washRes.data ?? []) as any[];
  const subs = (subRes.data ?? []) as any[];

  const revenueByMonth = months.map((m) => ({
    month: m.label,
    key: m.key,
    value: payments
      .filter((p) => monthKey(p.paid_at) === m.key)
      .reduce((s, p) => s + Number(p.amount ?? 0), 0),
  }));
  const washesByMonth = months.map((m) => ({
    month: m.label,
    key: m.key,
    value: washes.filter((w) => monthKey(w.redeemed_at) === m.key).length,
  }));
  const subsByMonth = months.map((m) => ({
    month: m.label,
    key: m.key,
    value: new Set(
      subs.filter((s) => monthKey(s.created_at) === m.key).map((s) => s.owner_id)
    ).size,
  }));

  const planMap = new Map<string, { subs: number; revenue: number }>();
  for (const s of subs) {
    const name = s.plan_name ?? s.plan_id ?? "Unknown";
    if (!planMap.has(name)) planMap.set(name, { subs: 0, revenue: 0 });
    planMap.get(name)!.subs++;
  }
  for (const p of payments) {
    const name = p.plan_name ?? "Unknown";
    if (!planMap.has(name)) planMap.set(name, { subs: 0, revenue: 0 });
    planMap.get(name)!.revenue += Number(p.amount ?? 0);
  }
  const planMix = [...planMap.entries()]
    .map(([plan, v]) => ({ plan, ...v }))
    .sort((a, b) => b.revenue - a.revenue);

  const partnerMap = new Map<string, { name: string; washes: number; gross: number }>();
  for (const w of washes) {
    const id = w.partner_id as string;
    if (!partnerMap.has(id))
      partnerMap.set(id, { name: w.partner?.name ?? id, washes: 0, gross: 0 });
    const e = partnerMap.get(id)!;
    e.washes++;
    e.gross += Number(w.payout ?? 0);
  }
  const topPartners = [...partnerMap.entries()]
    .map(([id, v]) => ({ id, ...v }))
    .sort((a, b) => b.washes - a.washes)
    .slice(0, 8);

  const issued = subs.reduce((s, x) => s + Number(x.washes_total ?? 0), 0);
  const redeemed = washes.length;
  const expiredUnused = subs
    .filter((x) => effectivePackStatus(x.status, x.renews_at) === "expired")
    .reduce((s, x) => s + Number(x.washes_remaining ?? 0), 0);
  const activeRemaining = subs
    .filter((x) => isLivePack(x.status, x.renews_at))
    .reduce((s, x) => s + Number(x.washes_remaining ?? 0), 0);

  const revenue = payments.reduce((s, p) => s + Number(p.amount ?? 0), 0);
  const subCount = new Set(subs.map((s) => s.owner_id)).size;

  return {
    revenueByMonth,
    washesByMonth,
    subsByMonth,
    planMix,
    topPartners,
    credits: { issued, redeemed, expiredUnused, activeRemaining },
    totals: {
      revenue,
      washes: washes.length,
      subscribers: subCount,
      avgWashesPerSub: subCount > 0 ? washes.length / subCount : 0,
    },
  };
}

/* ---------------- settings ---------------- */

export interface AuditEntry {
  id: string;
  adminId: string | null;
  adminName: string;
  adminEmail: string;
  action: string;
  entity: string;
  entityId: string;
  detail: string;
  createdAt: string;
}

export async function adminListAuditLog(limit = 100): Promise<AuditEntry[]> {
  const { data, error } = await getSupabase()
    .from("admin_audit_log")
    .select("*,admin:profiles!admin_audit_log_admin_id_fkey(name,email)")
    .order("created_at", { ascending: false })
    .limit(limit);
  if (error) throw error;
  return ((data ?? []) as any[]).map((r) => ({
    id: r.id,
    adminId: r.admin_id,
    adminName: r.admin?.name ?? "—",
    adminEmail: r.admin?.email ?? "",
    action: r.action,
    entity: r.entity,
    entityId: r.entity_id,
    detail: r.detail ?? "",
    createdAt: r.created_at,
  }));
}

export interface AdminUser {
  id: string;
  name: string;
  email: string;
  createdAt: string;
}

export async function adminListAdmins(): Promise<AdminUser[]> {
  const { data, error } = await getSupabase()
    .from("profiles")
    .select("id,name,email,created_at")
    .eq("is_admin", true)
    .order("created_at", { ascending: true });
  if (error) throw error;
  return ((data ?? []) as any[]).map((r) => ({
    id: r.id,
    name: r.name ?? "—",
    email: r.email ?? "",
    createdAt: r.created_at,
  }));
}

/** Grant admin to the account with this email. The grant and its
 *  audit row happen in one server-side transaction (A-M3). */
export async function adminGrantAdmin(email: string): Promise<void> {
  const db = getSupabase();
  const { error } = await db.rpc("admin_grant_admin", {
    p_email: email.trim(),
  });
  if (error) throw new Error(friendlyRpcError(error));
}

/** Revoke admin. Refuses to revoke yourself or the last admin.
 *  Mutation + audit row in one server-side transaction (A-M3). */
export async function adminRevokeAdmin(profileId: string): Promise<void> {
  const db = getSupabase();
  const { error } = await db.rpc("admin_revoke_admin", {
    p_profile_id: profileId,
  });
  if (error) throw new Error(friendlyRpcError(error));
}

/** PostgREST surfaces RPC raise-exception text in error.message,
 *  usually prefixed with the Postgres context — keep the admin-facing
 *  string clean. */
function friendlyRpcError(error: { message?: string }): string {
  const msg = (error.message ?? "Action failed.").trim();
  return msg.length > 200 ? `${msg.slice(0, 200)}…` : msg;
}

export interface PlanRow {
  id: string;
  name: string;
  amount: number;
  washes: number;
  popular: boolean;
}

export async function adminListPlans(): Promise<PlanRow[]> {
  const { data, error } = await getSupabase()
    .from("plans")
    .select("id,name,amount,washes,popular")
    .neq("id", "referral")
    .order("amount");
  if (error) throw error;
  return ((data ?? []) as any[]).map((r) => ({
    id: r.id,
    name: r.name,
    amount: Number(r.amount),
    washes: Number(r.washes),
    popular: !!r.popular,
  }));
}

/** Update a plan's price/wash allowance. Applies to NEW purchases only —
 *  existing subscriptions keep the values they were sold with. */
export async function adminUpdatePlan(
  id: string,
  patch: { amount: number; washes: number; popular: boolean }
): Promise<void> {
  const db = getSupabase();
  const { data: before } = await db
    .from("plans")
    .select("name,amount,washes")
    .eq("id", id)
    .maybeSingle();
  if (patch.amount <= 0 || patch.washes <= 0)
    throw new Error("Amount and washes must be positive.");
  const { error } = await db
    .from("plans")
    .update({ amount: Math.round(patch.amount), washes: Math.round(patch.washes), popular: patch.popular })
    .eq("id", id);
  if (error) throw error;
  const b = before as any;
  await logAdminAction(
    "plan.update",
    "plan",
    id,
    `${b?.name ?? id}: ₦${Number(b?.amount).toLocaleString("en-NG")}/${b?.washes} washes → ₦${patch.amount.toLocaleString("en-NG")}/${patch.washes} washes`
  ).catch(() => {});
}

/* ---------------- reviews / locations ---------------- */

export interface AdminReviewRow {
  id: string;
  partnerId: string;
  partnerName: string;
  subscriberName: string;
  rating: number;
  body: string;
  at: string;
}

export async function adminListReviews(limit = 100): Promise<AdminReviewRow[]> {
  const db = getSupabase();
  const { data, error } = await db
    .from("reviews")
    .select(
      "id,rating,body,created_at,partner_id,partner:partners(name),subscriber:profiles(name)"
    )
    .order("created_at", { ascending: false })
    .limit(limit);
  if (error) throw error;
  return ((data ?? []) as any[]).map((r) => ({
    id: r.id,
    partnerId: r.partner_id,
    partnerName: r.partner?.name ?? r.partner_id,
    subscriberName: r.subscriber?.name ?? "—",
    rating: r.rating,
    body: r.body,
    at: r.created_at,
  }));
}

export interface AreaStat {
  area: string;
  subscribers: number;
  partners: number;
  washes: number;
}

export async function adminLocationStats(): Promise<AreaStat[]> {
  const db = getSupabase();
  const [subs, parts, wash, excluded] = await Promise.all([
    db.from("profiles").select("id,area").limit(2000),
    db.from("partners").select("area,status").limit(500),
    db
      .from("wash_transactions")
      .select("partner:partners(area)")
      .limit(2000),
    nonSubscriberIds(db),
  ]);
  const m = new Map<string, AreaStat>();
  const bump = (area: string | null, key: "subscribers" | "partners" | "washes") => {
    const a = (area ?? "").trim() || "Unknown";
    if (!m.has(a)) m.set(a, { area: a, subscribers: 0, partners: 0, washes: 0 });
    m.get(a)![key] += 1;
  };
  for (const s of (subs.data ?? []) as any[]) {
    if (!excluded.has(s.id)) bump(s.area, "subscribers");
  }
  for (const p of (parts.data ?? []) as any[]) {
    if (p.status === "approved") bump(p.area, "partners");
  }
  for (const w of (wash.data ?? []) as any[]) bump(w.partner?.area, "washes");
  return [...m.values()].sort((a, b) => b.washes - a.washes || b.subscribers - a.subscribers);
}
