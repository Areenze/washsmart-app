/* WashSMART data layer — Supabase (Postgres) backend.
 *
 * Every screen talks to the database through the functions in this file.
 * They keep the same names and return the same UI types as the old demo
 * store, but every call is async and hits Supabase instead of localStorage.
 *
 * Conventions:
 *  - DB rows are snake_case; mappers below convert to the camelCase UI types
 *    in lib/db/types.ts.
 *  - Subscribers authenticate with Supabase Auth (email magic link);
 *    profiles.id = auth.users.id (created by the handle_new_user trigger).
 *  - Partners authenticate with Supabase Auth (email+password). The login
 *    screen still takes the Partner ID as the username: partner_login_lookup()
 *    resolves it to the auth email, then signInWithPassword runs.
 *  - QR tokens are server-issued and single-use: the client generates the raw
 *    token, stores only its SHA-256 hash via issue_wash_token(), and the QR
 *    carries the raw token. Redemption is atomic in redeem_wash().
 */

import { getSupabase } from "./supabase";
import { notifySoon } from "./notifications";
import { normalizePhone } from "../phone";
import {
  classifyVehicleLabel,
  isVehicleClass,
  largestVehicleClass,
  VEHICLE_CLASS_RANK,
  type VehicleClass,
} from "../vehicle-class";
import {
  categoryPricingActive,
  categoryTopup,
  integrityLocksActive,
  planPriceForCategory,
} from "../category-pricing";
import type {
  LedgerEntry,
  LocationRequest,
  WaitlistSignup,
  Partner,
  PartnerApplication,
  PartnerLoginResult,
  PartnerStatus,
  Payment,
  PendingSettlement,
  Plan,
  Profile,
  RedeemFailure,
  RedeemResult,
  Settlement,
  Subscription,
  Vehicle,
  WashTransaction,
} from "./types";

export const PARTNER_SESSION_KEY = "washsmart_partner_session";

/** QR tokens are valid for 5 minutes (matches issue_wash_token default). */
export const TOKEN_TTL_MS = 300_000;
/** No WashSMART fee at settlement: category rates are net to partner
 * (Mm, 2026-12-22). Margin is the subscriber/partner spread only.
 * Kept as a named zero so display maths stays explicit. */
export const SETTLEMENT_FEE_RATE = 0;

/** Page through a PostgREST query past the 1,000-row default cap
 *  (bug S-M4 — money-path reads must never silently truncate). The
 *  builder receives a [from, to] range and must apply .range(from, to)
 *  with a stable ORDER BY. */
export async function fetchAllRows<T>(
  build: (from: number, to: number) => PromiseLike<{
    data: T[] | null;
    error: unknown;
  }>
): Promise<T[]> {
  const PAGE = 1000;
  const out: T[] = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await build(from, from + PAGE - 1);
    if (error) throw error;
    const rows = (data ?? []) as T[];
    out.push(...rows);
    if (rows.length < PAGE) break;
  }
  return out;
}

/** The twice-monthly settlement window a date falls in (S-M1):
 *  washes redeemed 1st–15th are paid ~the 20th of the same month;
 *  16th–month-end ~the 5th of the next. `end` is exclusive. */
export interface SettlementWindow {
  start: Date;
  end: Date;
  payDate: Date;
  label: string; // e.g. "December 2026 (1–15)"
}
/* Africa/Lagos calendar parts for a date (m-15). Owner-side day/month
 * buckets must match the attendant RPC, which buckets in Lagos time —
 * never the viewer's device timezone. Lagos is UTC+1 year-round (no
 * DST), so Lagos midnight is 23:00 UTC the previous day. */
export function lagosParts(d: Date): { y: number; m: number; day: number } {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Africa/Lagos",
    year: "numeric",
    month: "numeric",
    day: "numeric",
  }).formatToParts(d);
  const get = (t: string) =>
    Number(parts.find((x) => x.type === t)?.value ?? "0");
  return { y: get("year"), m: get("month") - 1, day: get("day") };
}
const lagosMidnight = (y: number, m: number, day: number) =>
  new Date(Date.UTC(y, m, day, -1));

export function settlementWindowFor(d: Date): SettlementWindow {
  const { y, m, day } = lagosParts(d);
  const month = new Date(Date.UTC(y, m, 1)).toLocaleDateString("en-GB", {
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  });
  if (day <= 15) {
    return {
      start: lagosMidnight(y, m, 1),
      end: lagosMidnight(y, m, 16),
      payDate: lagosMidnight(y, m, 20),
      label: `${month} (1–15)`,
    };
  }
  return {
    start: lagosMidnight(y, m, 16),
    end: lagosMidnight(y, m + 1, 1),
    payDate: lagosMidnight(y, m + 1, 5),
    label: `${month} (16–end of month)`,
  };
}

const isBrowser = () => typeof window !== "undefined";

/* ---------------- small pure helpers (unchanged) ---------------- */

export function fmtDate(iso: string): string {
  try {
    return new Date(iso).toLocaleDateString("en-GB", {
      day: "numeric",
      month: "short",
      year: "numeric",
    });
  } catch {
    return iso;
  }
}

export function fmtTime(iso: string): string {
  try {
    return new Date(iso).toLocaleTimeString("en-GB", {
      hour: "numeric",
      minute: "2-digit",
    });
  } catch {
    return "";
  }
}

export function fmtNaira(n: number): string {
  return "₦" + n.toLocaleString("en-NG");
}

async function sha256Hex(s: string): Promise<string> {
  const buf = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(s)
  );
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function randomToken(chars = 32): string {
  const bytes = new Uint8Array(chars);
  crypto.getRandomValues(bytes);
  return Array.from(bytes)
    .map((b) => b.toString(36))
    .join("")
    .replace(/[^a-z0-9]/g, "")
    .slice(0, chars)
    .padEnd(chars, "x");
}

/** 6-digit fallback code (migration_039). Human-dictable by design; the
 *  server stores only its SHA-256 hash, single-use, same 300s window as
 *  the QR token, with a per-partner guessing lockout. */
function randomCode6(): string {
  const n =
    (crypto.getRandomValues(new Uint32Array(1))[0] % 900000) + 100000;
  return String(n);
}

/* ---------------- row mappers (DB snake_case -> UI types) ---------------- */

function mapPartner(r: any): Partner {
  return {
    id: r.id,
    name: r.name,
    ownerName: r.owner_name,
    phone: r.phone,
    phoneVerified: r.phone_verified ?? false,
    whatsapp: r.whatsapp ?? undefined,
    email: r.email,
    partnerId: r.partner_id,
    settlementRate: r.settlement_rate ?? 1700,
    settlementRateCompact: r.settlement_rate_compact ?? 1500,
    settlementRateSaloon: r.settlement_rate_saloon ?? 1700,
    settlementRateSuv: r.settlement_rate_suv ?? 2000,
    settlementRateLarge: r.settlement_rate_large ?? 3000,
    bankName: r.bank_name ?? "—",
    bankLast4: r.bank_account_last4 ?? "————",
    bankAccountName: r.bank_account_name ?? undefined,
    bankAccountNumber: r.bank_account_number ?? undefined,
    address: r.address,
    area: r.area,
    lga: r.lga,
    state: r.state,
    gps: r.gps ?? undefined,
    location: `${r.area}, ${r.state}`,
    distance: "—",
    rating: Number(r.rating ?? 5),
    reviews: r.reviews ?? 0,
    status: r.open_now ? "Open" : "Closed",
    hours: r.hours ?? "",
    services: r.services ?? [],
    bays: r.bays ?? 1,
    dailyCapacity: r.daily_capacity ?? 0,
    yearsOperating: r.years_operating ?? 0,
    staffCount: r.staff_count ?? 0,
    partnerStatus: r.status,
    appliedAt: r.created_at,
    approvedAt: r.approved_at ?? undefined,
    photos: r.photos ?? [],
    cacType: r.cac_type ?? undefined,
    cacNumber: r.cac_number ?? undefined,
  };
}

function mapApplication(r: any): PartnerApplication {
  return {
    ref: r.ref,
    status: r.status,
    submittedAt: r.submitted_at,
    termsAcceptedAt: r.terms_accepted_at ?? undefined,
    business: {
      carWashName: r.car_wash_name,
      ownerName: r.owner_name,
      phone: r.phone,
      whatsapp: r.whatsapp ?? "",
      email: r.email,
    },
    location: {
      address: r.address,
      area: r.area,
      lga: r.lga,
      state: r.state,
      gps: r.gps ?? "",
    },
    operations: {
      openingHours: r.opening_hours ?? "",
      openingTime: "",
      closingTime: "",
      washBays: String(r.wash_bays ?? ""),
      dailyCapacity: String(r.daily_capacity ?? ""),
      yearsOperating: String(r.years_operating ?? ""),
      staffCount: String(r.staff_count ?? ""),
    },
    services: r.services ?? [],
    otherService: r.other_service ?? "",
    agentCode: r.agent_code ?? "",
    cacType: r.cac_type ?? "",
    cacNumber: r.cac_number ?? "",
    bank: {
      bankCode: r.bank_code ?? "",
      bankName: r.bank_name ?? "",
      accountNumber: r.bank_account_number ?? "",
      accountName: r.bank_account_name ?? "",
      verified: r.bank_verified ?? false,
    },
    photos: {
      business: r.business_photos ?? [],
      location: r.location_photos ?? [],
    },
  };
}

/* Tier perks decided 2026-11-19 (migration_037 adds the columns).
 * The per-id fallbacks keep the app correct in the window before the
 * migration runs; once it has run, the plans row is the source. */
const PLAN_PERK_FALLBACKS: Record<
  string,
  Pick<Plan, "carLimit" | "referralBonus" | "graceDays" | "prioritySupport" | "guestWash" | "extrasPerCycle">
> = {
  basic: { carLimit: 1, referralBonus: 1, graceDays: 0, prioritySupport: false, guestWash: false, extrasPerCycle: 0 },
  standard: { carLimit: 2, referralBonus: 1, graceDays: 0, prioritySupport: true, guestWash: false, extrasPerCycle: 0 },
  premium: { carLimit: 3, referralBonus: 2, graceDays: 3, prioritySupport: true, guestWash: true, extrasPerCycle: 0 },
  premium_plus: { carLimit: 4, referralBonus: 2, graceDays: 5, prioritySupport: true, guestWash: true, extrasPerCycle: 1 },
};

function mapPlan(r: any): Plan {
  const fb = PLAN_PERK_FALLBACKS[r.id];
  return {
    id: r.id,
    name: r.name,
    price: fmtNaira(r.amount),
    amount: r.amount,
    washes: r.washes,
    popular: r.popular ?? undefined,
    carLimit: r.car_limit ?? fb?.carLimit ?? 1,
    referralBonus: r.referral_bonus ?? fb?.referralBonus ?? 1,
    graceDays: r.grace_days ?? fb?.graceDays ?? 0,
    prioritySupport: r.priority_support ?? fb?.prioritySupport ?? false,
    guestWash: r.guest_wash ?? fb?.guestWash ?? false,
    extrasPerCycle: r.extras_per_cycle ?? fb?.extrasPerCycle ?? 0,
  };
}

/** Subscriber-facing perk lines for a plan (plan cards, checkout). */
export function planPerkLines(plan: Plan): string[] {
  const lines: string[] = [
    `${plan.washes} washes, valid 30 days`,
    `Covers ${plan.carLimit} registered car${plan.carLimit === 1 ? "" : "s"}`,
    "Unused washes roll over when you renew before expiry",
  ];
  if (plan.graceDays > 0)
    lines.push(
      `${plan.graceDays}-day grace — renew just after expiry and leftovers still roll over`
    );
  if (plan.prioritySupport) lines.push("Priority support");
  if (plan.guestWash) lines.push("Gift 1 wash to a friend every cycle");
  if (plan.extrasPerCycle > 0)
    lines.push(
      `${plan.extrasPerCycle} extras session per cycle — engine wash, interior wipe, tyre shine & vacuuming`
    );
  lines.push(
    `Refer a friend, earn ${plan.referralBonus} free wash${plan.referralBonus === 1 ? "" : "es"}`
  );
  return lines;
}

function mapSubscription(r: any, email: string): Subscription {
  return {
    id: r.id,
    planId: r.plan_id,
    planName: r.plan_name,
    price: fmtNaira(r.amount),
    amount: r.amount,
    washesTotal: r.washes_total,
    washesRemaining: r.washes_remaining,
    status: r.status,
    startedAt: r.started_at,
    expiresAt: r.renews_at, // DB column renews_at now stores the credit expiry
    email,
    pricedCategory: isVehicleClass(r.priced_category)
      ? r.priced_category
      : undefined,
  };
}

function mapWashTx(r: any): WashTransaction {
  return {
    id: r.id,
    subscriptionId: r.subscription_id,
    subscriberName: r.subscriber?.name ?? "Subscriber",
    partnerId: r.partner_id,
    partnerName: r.partner?.name ?? "WashSMART Partner",
    location: r.partner?.area ?? "Lagos",
    type: r.type,
    at: r.redeemed_at,
    payout: r.payout,
    scannedByName: r.scanned_by_name ?? null,
    scannedByStaffId: r.scanned_by_staff_id ?? null,
    vehicleClass: isVehicleClass(r.vehicle_class) ? r.vehicle_class : null,
  };
}

function mapPayment(r: any): Payment {
  return {
    id: r.id,
    subscriptionId: r.subscription_id,
    amount: r.amount,
    planName: r.plan_name,
    at: r.paid_at,
    method: r.method,
    reference: r.reference,
  };
}

function mapSettlement(r: any): Settlement {
  return {
    id: r.id,
    partnerId: r.partner_id,
    period: r.period,
    periodStart: r.period_start,
    periodEnd: r.period_end,
    washes: r.washes,
    gross: r.gross,
    washsmartFee: r.washsmart_fee,
    adjustments: r.adjustments,
    payable: r.payable,
    status: r.status,
    settlementDate: r.settlement_date,
    paidAt: r.paid_at ?? undefined,
    bankName: r.bank_name ?? "",
    bankLast4: r.bank_last4 ?? "",
    note: r.note ?? undefined,
  };
}

function mapLedger(r: any): LedgerEntry {
  return {
    id: r.id,
    partnerId: r.partner_id,
    kind: r.kind,
    label: r.label,
    amount: r.amount,
    at: r.created_at,
    ref: r.ref,
    settlementId: r.settlement_id ?? undefined,
    status: r.status,
  };
}

/* ---------------- auth ---------------- */

async function currentUser() {
  const { data } = await getSupabase().auth.getUser();
  return data.user;
}

/** The signed-in auth user id (null when logged out). */
export async function currentUserId(): Promise<string | null> {
  const u = await currentUser();
  return u?.id ?? null;
}

/** Create a subscriber account with email + password. Sends the one-time
 *  confirmation email; the user clicks it once to verify, then signs in
 *  with their password from then on. The handle_new_user trigger creates
 *  their profile row. */
export async function signUpWithPassword(
  email: string,
  password: string,
  name: string,
  phone: string,
  redirectTo: string
): Promise<{ ok: boolean; error?: string }> {
  const { error } = await getSupabase().auth.signUp({
    email: email.trim().toLowerCase(),
    password,
    options: {
      // terms_accepted_at: the form states that creating an account
      // means agreeing to the Terms + Privacy Policy; the timestamp is
      // stamped here and copied onto the profile by handle_new_user
      // (migration_033). Harmless metadata until that migration runs.
      data: {
        name: name.trim(),
        phone: phone.trim(),
        terms_accepted_at: new Date().toISOString(),
      },
      emailRedirectTo: redirectTo,
    },
  });
  if (!error) return { ok: true };
  if (/rate limit/i.test(error.message)) {
    return {
      ok: false,
      error:
        "Too many emails sent recently — please wait a little while and try again. " +
        "Any link already in your inbox still works.",
    };
  }
  return { ok: false, error: error.message };
}

export type PasswordSignInResult =
  | { ok: true }
  | {
      ok: false;
      reason: "wrong-credentials" | "not-confirmed" | "unknown-identity" | "error";
      error?: string;
    };

/** Sign in with email + password. Verified users never need another email link. */
export async function signInWithPassword(
  email: string,
  password: string
): Promise<PasswordSignInResult> {
  const { error } = await getSupabase().auth.signInWithPassword({
    email: email.trim().toLowerCase(),
    password,
  });
  if (!error) return { ok: true };
  const msg = error.message.toLowerCase();
  if (msg.includes("email not confirmed"))
    return { ok: false, reason: "not-confirmed" };
  if (msg.includes("invalid login credentials"))
    return { ok: false, reason: "wrong-credentials" };
  return { ok: false, reason: "error", error: error.message };
}

/**
 * Sign in with email or phone number + password.
 * A phone number is resolved to the account email via
 * subscriber_login_lookup_identity, then signed in normally.
 * Returns the resolved email so callers can show email-specific
 * follow-ups (e.g. the "verify your email" step).
 */
export async function signInWithIdentifier(
  identifier: string,
  password: string
): Promise<PasswordSignInResult & { resolvedEmail?: string }> {
  const idf = identifier.trim();
  if (idf.includes("@")) {
    const res = await signInWithPassword(idf, password);
    return { ...res, resolvedEmail: idf.toLowerCase() };
  }
  // Phone path: server-side resolution (G-M2) — the account email is
  // never disclosed; resolvedEmail carries the MASKED form for display.
  const res = await identitySignIn("subscriber", idf, password);
  if (res.ok) return { ok: true };
  return {
    ok: false,
    reason: res.reason,
    error: res.error,
    resolvedEmail: res.maskedEmail,
  };
}


/**
 * G-M2: identifier -> session via /api/auth/identity. The lookup RPCs
 * used to hand the account email to any anon caller (sequential
 * Partner IDs / agent codes made enumeration trivial); resolution and
 * the password grant now happen server-side and only session tokens
 * come back. P-M7: phone identifiers are normalised client-side first
 * (10-digit 803… form included) so they match the stored number.
 */
export async function identitySignIn(
  kind: "subscriber" | "partner" | "agent",
  identifier: string,
  password: string
): Promise<
  | { ok: true; id: string }
  | {
      ok: false;
      reason: "unknown-identity" | "wrong-credentials" | "not-confirmed" | "error";
      error?: string;
      maskedEmail?: string;
    }
> {
  const idf = identifier.trim();
  const identity = idf.includes("@") ? idf : (normalizePhone(idf) ?? idf);
  let body: any;
  try {
    const res = await fetch("/api/auth/identity", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "signin", kind, identity, password }),
    });
    body = await res.json().catch(() => ({}));
  } catch {
    return { ok: false, reason: "error", error: "Could not reach the sign-in service. Try again." };
  }
  if (!body?.ok) {
    return {
      ok: false,
      reason: body?.reason ?? "error",
      error: body?.error,
      maskedEmail: body?.maskedEmail,
    };
  }
  const { error } = await getSupabase().auth.setSession({
    access_token: body.session.access_token,
    refresh_token: body.session.refresh_token,
  });
  if (error) return { ok: false, reason: "error", error: "Could not complete sign-in. Try again." };
  return { ok: true, id: body.id };
}

/** Resend signup confirmation for a phone-identifier account (G-M2:
 *  the email is resolved server-side, never disclosed to the client). */
export async function resendConfirmationByIdentity(
  identifier: string
): Promise<{ ok: boolean; error?: string; maskedEmail?: string }> {
  const idf = identifier.trim();
  const identity = idf.includes("@") ? idf : (normalizePhone(idf) ?? idf);
  try {
    const res = await fetch("/api/auth/identity", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "resend-confirmation", identity }),
    });
    const body = await res.json().catch(() => ({}));
    if (body?.ok) return { ok: true, maskedEmail: body.maskedEmail };
    return { ok: false, error: body?.error ?? "Could not resend the verification email." };
  } catch {
    return { ok: false, error: "Could not reach the sign-in service. Try again." };
  }
}

/** Resend the one-time signup confirmation email. */
export async function resendConfirmationEmail(
  email: string,
  redirectTo: string
): Promise<{ ok: boolean; error?: string }> {
  const { error } = await getSupabase().auth.resend({
    type: "signup",
    email: email.trim().toLowerCase(),
    options: { emailRedirectTo: redirectTo },
  });
  if (!error) return { ok: true };
  if (/rate limit/i.test(error.message)) {
    return {
      ok: false,
      error: "Too many emails sent recently — please wait a little while and try again.",
    };
  }
  return { ok: false, error: error.message };
}

/** Send the subscriber a password-reset email (forgot-password flow). */
export async function sendPasswordResetEmail(
  email: string,
  redirectTo: string
): Promise<{ ok: boolean; error?: string }> {
  const { error } = await getSupabase().auth.resetPasswordForEmail(
    email.trim().toLowerCase(),
    { redirectTo }
  );
  if (!error) return { ok: true };
  if (/rate limit/i.test(error.message)) {
    return {
      ok: false,
      error: "Too many emails sent recently — please wait a little while and try again.",
    };
  }
  return { ok: false, error: error.message };
}

/** Send the subscriber a sign-in (magic link) email. Creates the auth user
 *  on first use; the handle_new_user trigger creates their profile row. */
export async function sendSignInLink(
  email: string,
  name: string,
  phone: string,
  redirectTo: string
): Promise<{ ok: boolean; error?: string }> {
  const { error } = await getSupabase().auth.signInWithOtp({
    email: email.trim().toLowerCase(),
    options: {
      data: { name: name.trim(), phone: phone.trim() },
      emailRedirectTo: redirectTo,
    },
  });
  if (!error) return { ok: true };
  // Supabase's built-in email sender allows only a few emails per hour per
  // project — translate the cryptic 429 into something a human can act on.
  if (/rate limit/i.test(error.message)) {
    return {
      ok: false,
      error:
        "Too many emails sent recently — please wait a little while and try again. " +
        "Any link already in your inbox still works.",
    };
  }
  return { ok: false, error: error.message };
}

/** Exchange the ?code= from the magic-link redirect for a session. */
export async function exchangeCodeForSession(code: string): Promise<void> {
  const { error } = await getSupabase().auth.exchangeCodeForSession(code);
  if (error) throw error;
}

export async function signOut(): Promise<void> {
  await getSupabase().auth.signOut();
  if (isBrowser()) {
    try {
      window.localStorage.removeItem(PARTNER_SESSION_KEY);
    } catch {
      /* ignore */
    }
  }
}

export async function isAdmin(): Promise<boolean> {
  const { data } = await getSupabase().rpc("is_admin");
  return data === true;
}

/* ---------------- partners ---------------- */

/* Subscriber asks for coverage in their neighborhood/city.
 * Public insert (RLS); only admins can read the requests. */
export async function submitLocationRequest(  email: string,
  area: string
): Promise<{ ok: boolean; error?: string }> {
  try {
    const { error } = await getSupabase()
      .from("location_requests")
      .insert({ email: email.trim(), area: area.trim() });
    if (error) throw error;
    return { ok: true };
  } catch (e) {
    return {
      ok: false,
      error: e instanceof Error ? e.message : "Could not send your request.",
    };
  }
}

/* ---------------- admin: coverage requests inbox ---------------- */

/* Pre-launch waitlist (washsmart.ng holding page).
 * Public insert (RLS); only admins can read the signups. */
export async function submitWaitlistSignup(input: {
  name: string;
  email: string;
  area: string;
  ownsCar: boolean;
  howHeard?: string;
}): Promise<{ ok: boolean; duplicate?: boolean; error?: string }> {
  try {
    const { error } = await getSupabase().from("waitlist_signups").insert({
      name: input.name.trim(),
      email: input.email.trim(),
      area: input.area.trim(),
      owns_car: input.ownsCar,
      how_heard: input.howHeard?.trim() || null,
    });
    if (error) {
      if (error.code === "23505") return { ok: false, duplicate: true };
      throw error;
    }
    return { ok: true };
  } catch (e) {
    // m-37: never surface the raw PostgREST error (constraint/column
    // names) on the public holding page.
    console.error("waitlist signup failed:", e);
    return { ok: false, error: "Could not join the waitlist. Please try again." };
  }
}

/* WhatsApp share link for a waitlist signup inviting friends. */
export function waitlistWhatsappShareUrl(): string {
  const msg =
    "WashSMART is launching in Lagos — one subscription, multiple car washes " +
    "at approved partners. I just joined the waitlist for early access: " +
    "https://washsmart.ng";
  return `https://wa.me/?text=${encodeURIComponent(msg)}`;
}

export async function listLocationRequests(): Promise<LocationRequest[]> {
  const { data, error } = await getSupabase()
    .from("location_requests")
    .select("id,email,area,created_at")
    .order("created_at", { ascending: false });
  if (error) throw error;
  return (data ?? []).map((r: any) => ({
    id: r.id,
    email: r.email,
    area: r.area,
    createdAt: r.created_at,
  }));
}

export async function deleteLocationRequest(id: string): Promise<void> {
  const { error } = await getSupabase()
    .from("location_requests")
    .delete()
    .eq("id", id);
  if (error) throw error;
}

/* ---------------- admin: waitlist inbox ---------------- */

export async function listWaitlistSignups(): Promise<WaitlistSignup[]> {
  const { data, error } = await getSupabase()
    .from("waitlist_signups")
    .select("id,name,email,area,owns_car,how_heard,created_at")
    .order("created_at", { ascending: false });
  if (error) throw error;
  return (data ?? []).map((r: any) => ({
    id: r.id,
    name: r.name,
    email: r.email,
    area: r.area,
    ownsCar: r.owns_car,
    howHeard: r.how_heard,
    createdAt: r.created_at,
  }));
}

export async function deleteWaitlistSignup(id: string): Promise<void> {
  const { error } = await getSupabase()
    .from("waitlist_signups")
    .delete()
    .eq("id", id);
  if (error) throw error;
}

const PARTNER_COLS =
  "id,name,owner_name,phone,whatsapp,email,partner_id,settlement_rate,settlement_rate_saloon,settlement_rate_suv,bank_name,bank_account_last4,bank_code,bank_account_number,bank_account_name,address,area,lga,state,gps,hours,services,bays,daily_capacity,years_operating,staff_count,rating,reviews,open_now,status,approved_at,created_at,photos";

/* Public directory columns — the partner_directory view (migration_035,
 * phone removed by migration_041) exposes display fields only: no email,
 * WhatsApp, owner name, phone, settlement rate, bank details or auth
 * user id. PARTNER_COLS above stays for the partner's OWN record and
 * admin reads, which the base table now restricts to the owner + admins. */
const PARTNER_PUBLIC_COLS =
  "id,partner_id,name,address,area,lga,state,gps,hours,services,bays,daily_capacity,years_operating,staff_count,rating,reviews,open_now,status,photos,cac_type,cac_number";

export async function listApprovedPartners(): Promise<Partner[]> {
  const { data, error } = await getSupabase()
    .from("partner_directory")
    .select(PARTNER_PUBLIC_COLS)
    .order("name");
  if (error) throw error;
  return (data ?? []).map(mapPartner);
}

/** Public (directory) view of one partner — display fields only. */
export async function getPartnerPublic(
  id: string
): Promise<Partner | undefined> {
  const { data, error } = await getSupabase()
    .from("partner_directory")
    .select(PARTNER_PUBLIC_COLS)
    .eq("id", id)
    .maybeSingle();
  if (error) return undefined;
  return data ? mapPartner(data) : undefined;
}

export async function getPartner(id: string): Promise<Partner | undefined> {
  const sb = getSupabase();
  // Category rate columns land with migration_055; fall back to the
  // legacy column set (mapPartner defaults the new rates) until then.
  const full = await sb
    .from("partners")
    .select(
      PARTNER_COLS.replace(
        "settlement_rate_suv",
        "settlement_rate_compact,settlement_rate_suv,settlement_rate_large"
      )
    )
    .eq("id", id)
    .maybeSingle();
  if (!full.error) return full.data ? mapPartner(full.data) : undefined;
  const { data, error } = await sb
    .from("partners")
    .select(PARTNER_COLS)
    .eq("id", id)
    .maybeSingle();
  if (error) throw error;
  return data ? mapPartner(data) : undefined;
}

/**
 * Partner phone-verification state (migration_032). Loaded separately
 * from PARTNER_COLS so partner queries keep working before the
 * migration runs — any error (e.g. column not there yet) reads as
 * "not verified".
 */
export async function getPartnerPhoneVerified(
  partnerId: string
): Promise<boolean> {
  try {
    const { data, error } = await getSupabase()
      .from("partners")
      .select("phone_verified")
      .eq("id", partnerId)
      .maybeSingle();
    if (error) return false;
    return !!(data as any)?.phone_verified;
  } catch {
    return false;
  }
}

/* ---------------- partner reviews ---------------- */

export interface Review {
  id: string;
  partnerId: string;
  subscriberId: string;
  subscriberName: string;
  rating: number;
  body: string;
  createdAt: string;
}

function mapReview(r: any): Review {
  return {
    id: r.id,
    partnerId: r.partner_id,
    subscriberId: r.subscriber_id,
    subscriberName: r.subscriber?.name ?? "WashSMART subscriber",
    rating: r.rating,
    body: r.body ?? "",
    createdAt: r.created_at,
  };
}

export async function listPartnerReviews(
  partnerId: string
): Promise<Review[]> {
  const { data, error } = await getSupabase()
    .from("reviews")
    .select("id,partner_id,subscriber_id,rating,body,created_at,subscriber:profiles(name)")
    .eq("partner_id", partnerId)
    .order("created_at", { ascending: false });
  if (error) throw error;
  return (data ?? []).map(mapReview);
}

/** True when the signed-in subscriber has a completed wash at this partner. */
export async function hasWashedAt(partnerId: string): Promise<boolean> {
  const user = await currentUser();
  if (!user) return false;
  const { count, error } = await getSupabase()
    .from("wash_transactions")
    .select("id", { count: "exact", head: true })
    .eq("subscriber_id", user.id)
    .eq("partner_id", partnerId);
  if (error) return false;
  return (count ?? 0) > 0;
}

/** The signed-in subscriber's own review for this partner, if any. */
export async function getMyReview(
  partnerId: string
): Promise<Review | null> {
  const user = await currentUser();
  if (!user) return null;
  const { data, error } = await getSupabase()
    .from("reviews")
    .select("id,partner_id,subscriber_id,rating,body,created_at,subscriber:profiles(name)")
    .eq("partner_id", partnerId)
    .eq("subscriber_id", user.id)
    .maybeSingle();
  if (error) return null;
  return data ? mapReview(data) : null;
}

/** Create or update the signed-in subscriber's review.
 *  The RPC enforces "wash here first" and refreshes the partner aggregate. */
export async function submitReview(
  partnerId: string,
  rating: number,
  body: string
): Promise<void> {
  const { error } = await getSupabase().rpc("submit_review", {
    p_partner_id: partnerId,
    p_rating: rating,
    p_body: body,
  });
  if (error) throw error;
}

const PARTNER_PATCH_COLS: Record<string, string> = {
  ownerName: "owner_name",
  phone: "phone",
  phoneVerified: "phone_verified",
  whatsapp: "whatsapp",
  email: "email",
  hours: "hours",
  services: "services",
  bays: "bays",
  dailyCapacity: "daily_capacity",
  yearsOperating: "years_operating",
  staffCount: "staff_count",
  address: "address",
  area: "area",
  lga: "lga",
  state: "state",
  gps: "gps",
  // settlement_rate and bank details are deliberately NOT patchable
  // from the client (audit 2026-11-17): they are set by WashSMART at
  // approval / by an admin, and migration_035 also freezes them at
  // the database level.
  photos: "photos",
};

export async function updatePartner(
  id: string,
  patch: Partial<Partner>
): Promise<Partner | undefined> {
  const cols: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(patch)) {
    const col = PARTNER_PATCH_COLS[k];
    if (col && v !== undefined) cols[col] = v;
  }
  // open/closed toggle
  if (patch.status === "Open") cols["open_now"] = true;
  if (patch.status === "Closed") cols["open_now"] = false;
  // Un-verifying (e.g. the number changed) also clears the verified stamp.
  if (cols["phone_verified"] === false) cols["phone_verified_at"] = null;
  if (Object.keys(cols).length === 0) return getPartner(id);
  const { data, error } = await getSupabase()
    .from("partners")
    .update(cols)
    .eq("id", id)
    .select(PARTNER_COLS)
    .maybeSingle();
  if (error) throw error;
  return data ? mapPartner(data) : undefined;
}

/* ---------------- applications ---------------- */

export type ApplicationInput = Omit<
  PartnerApplication,
  "ref" | "status" | "submittedAt" | "termsAcceptedAt"
> & {
  /** m-10: explicit Terms checkbox state from the wizard review step.
   *  The server stamps terms_accepted_at only when this is true and
   *  rejects the submission otherwise. */
  termsAccepted?: boolean;
};

export async function submitApplication(
  input: ApplicationInput
): Promise<PartnerApplication> {
  // Submission goes through the server route (W-M1/A-M2): the server
  // re-resolves the bank account and derives bank_verified itself,
  // normalises + validates the agent code, and issues the reference.
  // The browser's `verified` flag is never trusted.
  if (input.termsAccepted !== true) {
    throw new Error(
      "Please accept the WashSMART partner terms to submit your application."
    );
  }
  // m-11: reject malformed ops values here instead of silently
  // nulling them (the wizard validates inline too; this is the
  // backstop for any other caller).
  const opsNum = (v: string, label: string): number | null => {
    const t = (v ?? "").trim();
    if (!t) return null;
    const n = Number(t);
    if (!Number.isFinite(n) || n < 0 || !Number.isInteger(n)) {
      throw new Error(`${label} must be a whole number of 0 or more.`);
    }
    return n;
  };
  const washBays = opsNum(input.operations.washBays, "Number of wash bays");
  const dailyCapacity = opsNum(
    input.operations.dailyCapacity,
    "Daily capacity"
  );
  const yearsOperating = opsNum(
    input.operations.yearsOperating,
    "Years operating"
  );
  const staffCount = opsNum(input.operations.staffCount, "Staff count");
  const agentCode =
    input.agentCode.trim().toUpperCase().replace(/\s/g, "") || null;
  const res = await fetch("/api/applications/submit", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      car_wash_name: input.business.carWashName,
      owner_name: input.business.ownerName,
      phone: input.business.phone,
      whatsapp: input.business.whatsapp || null,
      email: input.business.email,
      address: input.location.address,
      area: input.location.area,
      lga: input.location.lga,
      state: input.location.state,
      gps: input.location.gps || null,
      opening_hours: input.operations.openingHours || null,
      wash_bays: washBays,
      daily_capacity: dailyCapacity,
      years_operating: yearsOperating,
      staff_count: staffCount,
      terms_accepted: true,
      services: input.services,
      other_service: input.otherService || null,
      agent_code: agentCode,
      cac_type: input.cacType || null,
      cac_number: input.cacNumber.trim() || null,
      bank_code: input.bank.bankCode || null,
      bank_name: input.bank.bankName || null,
      bank_account_number: input.bank.accountNumber || null,
      bank_account_name: input.bank.accountName.trim() || null,
      business_photos: input.photos.business,
      location_photos: input.photos.location,
    }),
  });
  const out = await res.json().catch(() => ({}));
  if (!res.ok || !out.ok) {
    throw new Error(out.error ?? "Could not submit your application. Please try again.");
  }
  const ref = out.ref as string;
  return {
    ref,
    status: "pending",
    submittedAt: new Date().toISOString(),
    business: {
      carWashName: input.business.carWashName,
      ownerName: input.business.ownerName,
      phone: input.business.phone,
      whatsapp: input.business.whatsapp || "",
      email: input.business.email,
    },
    location: {
      address: input.location.address,
      area: input.location.area,
      lga: input.location.lga,
      state: input.location.state,
      gps: input.location.gps || "",
    },
    operations: {
      openingHours: input.operations.openingHours || "",
      openingTime: "",
      closingTime: "",
      washBays: input.operations.washBays || "",
      dailyCapacity: input.operations.dailyCapacity || "",
      yearsOperating: input.operations.yearsOperating || "",
      staffCount: input.operations.staffCount || "",
    },
    services: input.services,
    otherService: input.otherService || "",
    agentCode: agentCode ?? "",
    cacType: input.cacType || "",
    cacNumber: input.cacNumber.trim() || "",
    bank: {
      bankCode: input.bank.bankCode,
      bankName: input.bank.bankName,
      accountNumber: input.bank.accountNumber,
      accountName: input.bank.accountName,
      verified: Boolean(out.bankVerified),
    },
    photos: {
      business: input.photos.business,
      location: input.photos.location,
    },
  };
}

export async function listApplications(
  status?: PartnerStatus
): Promise<PartnerApplication[]> {
  let q = getSupabase()
    .from("partner_applications")
    .select("*")
    .order("submitted_at", { ascending: false });
  if (status) q = q.eq("status", status);
  const { data, error } = await q;
  if (error) throw error;
  return (data ?? []).map(mapApplication);
}

export async function getApplication(
  ref: string
): Promise<PartnerApplication | undefined> {
  // Public status lookup goes through the RPC (no table read policy).
  const { data, error } = await getSupabase().rpc("application_status_lookup", {
    p_ref: ref,
  });
  if (error || !data || data.length === 0) return undefined;
  // Admins get the full row.
  const { data: full } = await getSupabase()
    .from("partner_applications")
    .select("*")
    .eq("ref", ref)
    .maybeSingle();
  if (full) return mapApplication(full);
  const s = data[0];
  return {
    ref,
    status: s.status,
    submittedAt: s.submitted_at,
    business: { carWashName: s.car_wash_name, ownerName: "", phone: "", whatsapp: "", email: "" },
    location: { address: "", area: "", lga: "", state: "Lagos", gps: "" },
    operations: { openingHours: "", openingTime: "", closingTime: "", washBays: "", dailyCapacity: "", yearsOperating: "", staffCount: "" },
    services: [],
    otherService: "",
    agentCode: "",
    cacType: "",
    cacNumber: "",
    bank: { bankCode: "", bankName: "", accountNumber: "", accountName: "", verified: false },
    photos: { business: [], location: [] },
  };
}

export async function approveApplication(ref: string): Promise<string> {
  // admin_approve_application wraps the approval RPC and writes the
  // audit row in the same transaction (A-M3).
  const { data, error } = await getSupabase().rpc("admin_approve_application", {
    p_ref: ref,
  });
  if (error) throw error;
  return data as string; // the issued Partner ID
}

export async function rejectApplication(ref: string): Promise<void> {
  // RPC sets status + reviewed_by and writes the audit row atomically
  // (A-M3).
  const { error } = await getSupabase().rpc("admin_reject_application", {
    p_ref: ref,
  });
  if (error) throw error;
}

/* ---------------- plans / profile / vehicles ---------------- */

export async function getPlans(): Promise<Plan[]> {
  const { data, error } = await getSupabase()
    .from("plans")
    .select("*")
    .not("id", "in", '("referral","gift")') // internal bonus plans, never sold
    .order("amount");
  if (error) throw error;
  return (data ?? []).map(mapPlan);
}

export async function getPlan(id: string): Promise<Plan | undefined> {
  const { data, error } = await getSupabase()
    .from("plans")
    .select("*")
    .eq("id", id)
    .maybeSingle();
  if (error) throw error;
  return data ? mapPlan(data) : undefined;
}

export async function getProfile(): Promise<Profile | null> {
  const user = await currentUser();
  if (!user) return null;
  const { data, error } = await getSupabase()
    .from("profiles")
    .select("name,email,phone,area,phone_verified")
    .eq("id", user.id)
    .maybeSingle();
  if (error) throw error;
  if (!data) {
    return {
      name: (user.user_metadata?.name as string) ?? "",
      email: user.email ?? "",
      phone: (user.user_metadata?.phone as string) ?? "",
    };
  }
  return data as Profile;
}

export async function saveProfile(p: Profile): Promise<void> {
  const user = await currentUser();
  if (!user) throw new Error("Not signed in.");
  // Defense in depth: always persist E.164 (+234…) regardless of caller.
  const phone = normalizePhone(p.phone) ?? p.phone;
  const { error } = await getSupabase()
    .from("profiles")
    .upsert(
      {
        id: user.id,
        name: p.name,
        // P-M6: profiles.email must always mirror the AUTH email. Phone
        // login resolves phone -> profiles.email and then password-auths
        // against it, so writing any other address here permanently
        // breaks phone login and password reset. Ignore p.email.
        email: user.email ?? p.email,
        phone,
        area: p.area ?? null,
        // Only touch verification when the caller says so (e.g. number changed).
        ...(p.phone_verified !== undefined ? { phone_verified: p.phone_verified } : {}),
      },
      { onConflict: "id" }
    );
  if (error) throw error;
}

/* Update just the subscriber's Lagos area (used by vehicle onboarding). */
export async function setProfileArea(area: string): Promise<void> {
  const user = await currentUser();
  if (!user) throw new Error("Not signed in.");
  const { error } = await getSupabase()
    .from("profiles")
    .update({ area })
    .eq("id", user.id);
  if (error) throw error;
}

export async function getVehicles(): Promise<Vehicle[]> {
  const user = await currentUser();
  if (!user) return [];
  const sb = getSupabase();
  // body_class lands with migration_047, pending_activation with
  // migration_055; until they run, fall back to the legacy column
  // sets and classify from the label client-side.
  let rows: any[] | null = null;
  const full = await sb
    .from("vehicles")
    .select("id,label,plate,color,body_class,pending_activation")
    .eq("owner_id", user.id)
    .order("created_at");
  if (full.error) {
    const mid = await sb
      .from("vehicles")
      .select("id,label,plate,color,body_class")
      .eq("owner_id", user.id)
      .order("created_at");
    if (mid.error) {
      const legacy = await sb
        .from("vehicles")
        .select("id,label,plate,color")
        .eq("owner_id", user.id)
        .order("created_at");
      if (legacy.error) throw legacy.error;
      rows = legacy.data;
    } else {
      rows = mid.data;
    }
  } else {
    rows = full.data;
  }
  return (rows ?? []).map((v: any) => ({
    id: v.id,
    label: v.label,
    plate: v.plate ?? "",
    color: v.color ?? "",
    bodyClass: isVehicleClass(v.body_class)
      ? v.body_class
      : classifyVehicleLabel(v.label ?? ""),
    pendingActivation: !!v.pending_activation,
  }));
}

/**
 * How many registered cars the subscriber's current plan covers.
 * No live paid pack (e.g. onboarding, before a plan is chosen) → the
 * highest tier's cap, so signup is never blocked by the cap.
 */
export async function getMyCarLimit(): Promise<number> {
  const summary = await getWashSummary();
  const primary = summary.primary;
  if (primary && primary.planId !== "referral" && primary.planId !== "gift") {
    const plan = await getPlan(primary.planId).catch(() => undefined);
    if (plan) return plan.carLimit;
  }
  return 4;
}

export interface VehicleSwapStatus {
  carLimit: number;
  additionsUsed: number;
  /** Inserts still available this cycle (plan slots + 2 swaps). */
  swapsLeft: number;
  /** When the current cycle ends (null = no live pack). */
  cycleEndsAt: string | null;
}

/**
 * Swap-budget state for the live pack (migration_049): within a
 * cycle, total car additions may not exceed the plan's car limit + 2.
 * Returns null when the RPC isn't available yet.
 */
export async function getVehicleSwapStatus(): Promise<VehicleSwapStatus | null> {
  const sb = getSupabase();
  const { data, error } = await sb.rpc("vehicle_swap_status");
  if (error || !data || (data as any[]).length === 0) return null;
  const r = (data as any[])[0];
  return {
    carLimit: r.car_limit,
    additionsUsed: r.additions_used,
    swapsLeft: r.swaps_left,
    cycleEndsAt: r.cycle_ends_at ?? null,
  };
}

/** Bonus washes the subscriber earns per referred friend (tier perk). */
export async function getMyReferralBonus(): Promise<number> {
  // m-7: mirror migration_054 — tier from most recent PAID plan, live or
  // lapsed, so a Premium subscriber whose pack lapsed still advertises 2.
  const user = await currentUser();
  if (!user) return 1;
  const { data } = await getSupabase()
    .from("subscriptions")
    .select("plan_id")
    .eq("owner_id", user.id)
    .gt("paid_washes_total", 0)
    .not("plan_id", "in", "(referral,gift)")
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (data?.plan_id) {
    const plan = await getPlan(data.plan_id).catch(() => undefined);
    if (plan) return plan.referralBonus;
  }
  return 1;
}

/** Plate comparison key — mirrors public.normalize_plate (migration_050). */
function normalizePlate(p: string): string {
  return (p ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
}

const PLATE_TAKEN_MESSAGE =
  "This plate is already registered on another account. If you just bought this car, contact Support and we'll transfer it.";

/** Map raw vehicle-write errors to subscriber-friendly messages. */
function friendlyVehicleError(error: any): Error {
  const msg = error?.message ?? "";
  if (msg.includes("CAR_LIMIT")) {
    return new Error(
      "Your current plan covers fewer cars than this. Remove a car or upgrade your plan to add more."
    );
  }
  if (msg.includes("SWAP_LIMIT")) {
    return new Error(
      "You've used your 2 car changes for this cycle. Car changes reset when your pack renews."
    );
  }
  if (error?.code === "23505" || msg.includes("vehicles_plate_unique")) {
    return new Error(PLATE_TAKEN_MESSAGE);
  }
  return error instanceof Error ? error : new Error(msg || "Save failed.");
}

/**
 * Diff-based save (insert new / update kept / delete removed) so that
 * editing a car never trips the per-plan car cap, and cars registered
 * under a bigger plan are never wiped by a downgrade — the cap only
 * blocks ADDING beyond it (the DB trigger in migration_037 backstops).
 */
export async function saveVehicles(v: Vehicle[]): Promise<void> {
  const user = await currentUser();
  if (!user) throw new Error("Not signed in.");
  const sb = getSupabase();
  const { data: existing, error: exError } = await sb
    .from("vehicles")
    .select("id,label,plate,color")
    .eq("owner_id", user.id);
  if (exError) throw exError;
  const existingRows = (existing ?? []) as any[];
  const cap = await getMyCarLimit();
  const ceiling = Math.max(cap, existingRows.length);
  if (v.length > ceiling) {
    throw new Error(
      `Your current plan covers up to ${cap} registered car${cap === 1 ? "" : "s"}. Remove a car or upgrade your plan to add more.`
    );
  }
  const existingIds = new Set(existingRows.map((r) => r.id as string));
  const keepIds = new Set(
    v.filter((x) => existingIds.has(x.id)).map((x) => x.id)
  );
  const toDelete = existingRows
    .filter((r) => !keepIds.has(r.id as string))
    .map((r) => r.id as string);
  const freshCount = v.filter((x) => !existingIds.has(x.id)).length;
  // Plate rules pre-check (migration_050: one plate = one account) —
  // all before any delete, so a refused save changes nothing.
  {
    const seen = new Map<string, string>();
    for (const x of v) {
      const norm = normalizePlate(x.plate ?? "");
      if (!norm) continue;
      if (seen.has(norm)) {
        throw new Error("You've entered the same plate number twice.");
      }
      seen.set(norm, x.id);
      const clash = existingRows.find(
        (r) => r.id !== x.id && normalizePlate(r.plate ?? "") === norm
      );
      if (clash) {
        throw new Error("That plate is already on one of your cars.");
      }
    }
    for (const norm of seen.keys()) {
      const { data: taken } = await sb.rpc("plate_registered_elsewhere", {
        p_plate: norm,
      });
      if (taken) throw new Error(PLATE_TAKEN_MESSAGE);
    }
  }
  // Swap budget pre-check (migration_049 + 060): inserts AND
  // identity edits (label/plate changes on an existing row — the
  // in-place rotation bypass) count against the same 2-changes
  // budget. Fail BEFORE deleting anything — otherwise a remove+add
  // save could delete the old car and then be refused. Colour and
  // category-only edits are not car changes.
  const identityEdits = v.filter((x) => {
    const old = existingRows.find((r) => r.id === x.id);
    if (!old) return false;
    const labelChanged =
      (old.label ?? "").trim().toLowerCase() !==
      (x.label ?? "").trim().toLowerCase();
    const plateChanged =
      normalizePlate(old.plate ?? "") !== normalizePlate(x.plate ?? "");
    return labelChanged || plateChanged;
  }).length;
  if (freshCount + identityEdits > 0) {
    const swap = await getVehicleSwapStatus().catch(() => null);
    if (
      swap &&
      swap.cycleEndsAt &&
      swap.additionsUsed + freshCount + identityEdits > swap.carLimit + 2
    ) {
      throw new Error(
        "You've used your 2 car changes for this cycle. Car changes reset when your pack renews."
      );
    }
  }
  if (toDelete.length > 0) {
    const { error } = await sb.from("vehicles").delete().in("id", toDelete);
    if (error) throw error;
  }
  // Raise-only category (migration_058): never write a category
  // below auto-detection. The DB trigger clamps too; doing it here
  // keeps the returned state honest. Gated on the probe so
  // pre-058 behaviour is unchanged.
  if (await isIntegrityLocksActive().catch(() => false)) {
    v = v.map((x) => {
      const detected = classifyVehicleLabel(x.label);
      const cls = x.bodyClass ?? detected;
      return VEHICLE_CLASS_RANK[cls] < VEHICLE_CLASS_RANK[detected]
        ? { ...x, bodyClass: detected }
        : x;
    });
  }
  // Before migration_055 the body_class check only allows
  // 'saloon' | 'suv': clamp the new categories (compact→saloon,
  // large→suv) and retry once on a check violation. The 055
  // backfill reclassifies from the label, so nothing is lost.
  const legacyClass = (c: VehicleClass): string =>
    c === "compact" ? "saloon" : c === "large" ? "suv" : c;
  const isCheckViolation = (e: any) =>
    e?.code === "23514" || /body_class/.test(e?.message ?? "");
  for (const x of v.filter((x) => existingIds.has(x.id))) {
    const cls = x.bodyClass ?? classifyVehicleLabel(x.label);
    const row = {
      label: x.label,
      plate: x.plate || null,
      color: x.color || null,
      body_class: cls as string,
    };
    let { error } = await sb.from("vehicles").update(row).eq("id", x.id);
    if (error && isCheckViolation(error)) {
      ({ error } = await sb
        .from("vehicles")
        .update({ ...row, body_class: legacyClass(cls) })
        .eq("id", x.id));
    }
    if (error) throw friendlyVehicleError(error);
  }
  const fresh = v.filter((x) => !existingIds.has(x.id));
  if (fresh.length > 0) {
    const rows = fresh.map((x) => ({
      owner_id: user.id,
      label: x.label,
      plate: x.plate || null,
      color: x.color || null,
      body_class: (x.bodyClass ?? classifyVehicleLabel(x.label)) as string,
    }));
    let { error } = await sb.from("vehicles").insert(rows);
    if (error && isCheckViolation(error)) {
      ({ error } = await sb.from("vehicles").insert(
        rows.map((r) => ({
          ...r,
          body_class: legacyClass(r.body_class as VehicleClass),
        }))
      ));
    }
    if (error) throw friendlyVehicleError(error);
  }
}

/* ---------------- guest wash (Premium perk, migration_037) ---------------- */

export interface GiftStatus {
  /** The subscriber's live plan includes the guest-wash perk. */
  eligible: boolean;
  /** They have already gifted in the current 30-day cycle. */
  giftedThisCycle: boolean;
  /** Gifting is possible right now (eligible, not yet gifted, washes left). */
  canGift: boolean;
  planName: string | null;
}

export async function getGiftStatus(): Promise<GiftStatus> {
  const none: GiftStatus = {
    eligible: false,
    giftedThisCycle: false,
    canGift: false,
    planName: null,
  };
  const user = await currentUser();
  if (!user) return none;
  const summary = await getWashSummary();
  const primary = summary.primary;
  if (!primary || primary.planId === "referral" || primary.planId === "gift")
    return none;
  const plan = await getPlan(primary.planId).catch(() => undefined);
  if (!plan?.guestWash) return { ...none, planName: plan?.name ?? primary.planName };
  // Cycle window: the 30 days ending at the pack's expiry.
  const cycleStart = new Date(
    new Date(primary.expiresAt).getTime() - 30 * 86_400_000
  ).toISOString();
  const { data, error } = await getSupabase()
    .from("wash_gifts")
    .select("id")
    .eq("giver_id", user.id)
    .eq("giver_subscription_id", primary.id)
    .gt("created_at", cycleStart)
    .limit(1);
  if (error) return none; // table lands with migration_037 — stay hidden until then
  const gifted = (data ?? []).length > 0;
  return {
    eligible: true,
    giftedThisCycle: gifted,
    canGift: !gifted && primary.washesRemaining > 0,
    planName: plan.name,
  };
}

/** Gift 1 wash from the subscriber's own pool to another account. */
export async function giftWash(recipientEmail: string): Promise<void> {
  const { error } = await getSupabase().rpc("gift_wash", {
    p_recipient_email: recipientEmail.trim(),
  });
  if (error) throw new Error(error.message);
}

/* ---------------- extras session (Premium Plus, migration_038) ---------------- */

export interface ExtrasStatus {
  /** The subscriber's live plan includes extras sessions. */
  eligible: boolean;
  /** A session is still unused in the current cycle. */
  available: boolean;
  /** When the current cycle's session was used, if it was. */
  usedAt: string | null;
}

export async function getExtrasStatus(): Promise<ExtrasStatus> {
  const none: ExtrasStatus = { eligible: false, available: false, usedAt: null };
  const user = await currentUser();
  if (!user) return none;
  const summary = await getWashSummary();
  const primary = summary.primary;
  if (!primary || primary.planId === "referral" || primary.planId === "gift")
    return none;
  const plan = await getPlan(primary.planId).catch(() => undefined);
  if (!plan || plan.extrasPerCycle <= 0) return none;
  const cycleStart = new Date(
    new Date(primary.expiresAt).getTime() - 30 * 86_400_000
  ).toISOString();
  const { data, error } = await getSupabase()
    .from("wash_transactions")
    .select("redeemed_at")
    .eq("subscription_id", primary.id)
    .eq("extras", true)
    .gt("redeemed_at", cycleStart)
    .order("redeemed_at", { ascending: false })
    .limit(1);
  if (error) return { eligible: true, available: true, usedAt: null }; // column lands with migration_038
  const usedAt = (data?.[0] as any)?.redeemed_at ?? null;
  return { eligible: true, available: !usedAt, usedAt };
}

/* ---------------- subscriptions ---------------- */

const SUB_COLS =
  "id,plan_id,plan_name,amount,washes_total,washes_remaining,status,started_at,renews_at,owner_id";

async function profileEmail(): Promise<string> {
  const p = await getProfile();
  return p?.email ?? "";
}

export async function getMySubscription(): Promise<Subscription | null> {
  const summary = await getWashSummary();
  return summary.primary;
}

/**
 * Full wash-credit picture for the signed-in subscriber.
 * primary: the subscription shown as "current" — the live paid pack when
 * there is one, otherwise a live referral-bonus credit.
 * totalRemaining: washes left across ALL live (unexpired, active) credits,
 *   paid packs and referral bonuses alike.
 */
export interface WashSummary {
  primary: Subscription | null;
  totalRemaining: number;
  bonusRemaining: number;
  bonuses: Subscription[];
}

export async function getWashSummary(): Promise<WashSummary> {
  const empty: WashSummary = {
    primary: null,
    totalRemaining: 0,
    bonusRemaining: 0,
    bonuses: [],
  };
  const user = await currentUser();
  if (!user) return empty;
  const sb = getSupabase();
  // priced_category lands with migration_055; fall back to the
  // legacy column set until it runs.
  let data: any[] | null = null;
  const full = await sb
    .from("subscriptions")
    .select(`${SUB_COLS},priced_category`)
    .eq("owner_id", user.id)
    .eq("status", "active")
    .order("created_at", { ascending: false })
    .limit(25);
  if (full.error) {
    const legacy = await sb
      .from("subscriptions")
      .select(SUB_COLS)
      .eq("owner_id", user.id)
      .eq("status", "active")
      .order("created_at", { ascending: false })
      .limit(25);
    if (legacy.error) throw legacy.error;
    data = legacy.data;
  } else {
    data = full.data;
  }
  const email = await profileEmail();
  const now = Date.now();
  // 30-day credits: a row past its expiry is dead, even if it still says
  // 'active' (the DB functions mark it expired when hit). Expired credits
  // never roll over; renewing before expiry carries the balance forward
  // (see topup_subscription, migration_031).
  const live = (data ?? [])
    .map((r) => mapSubscription(r, email))
    .filter((s) => new Date(s.expiresAt).getTime() > now);
  const bonuses = live.filter(
    (s) => s.planId === "referral" || s.planId === "gift"
  );
  const paid = live.filter(
    (s) => s.planId !== "referral" && s.planId !== "gift"
  );
  const primary =
    paid[0] ?? bonuses.find((b) => b.washesRemaining > 0) ?? null;
  return {
    primary,
    totalRemaining: live.reduce((n, s) => n + s.washesRemaining, 0),
    bonusRemaining: bonuses.reduce((n, s) => n + s.washesRemaining, 0),
    bonuses,
  };
}

/* ---------------- category pricing (migration_055) ---------------- */

/** True once migration_055 has run; before that every price and
 * picker behaves exactly as the pre-category app. */
export async function isCategoryPricingActive(): Promise<boolean> {
  return categoryPricingActive(getSupabase());
}

/** True once migration_058 has run (plan car-cap enforcement +
 * raise-only category); before that the locks' UI stays hidden and
 * behaviour is exactly as today. */
export async function isIntegrityLocksActive(): Promise<boolean> {
  return integrityLocksActive(getSupabase());
}

/**
 * Category a new purchase prices at: the largest COVERED car under
 * the plan being bought (first `carLimit` registered cars, audit
 * 2026-12-24 item 8 — mirrors buyerPricing server-side), saloon when
 * no car is registered yet. No cap → largest registered.
 */
export async function getPurchaseCategory(
  carLimit?: number | null
): Promise<VehicleClass> {
  const vehicles = await getVehicles().catch(() => [] as Vehicle[]);
  const covered =
    carLimit != null && carLimit > 0 ? vehicles.slice(0, carLimit) : vehicles;
  return largestVehicleClass(covered.map((v) => v.bodyClass)) ?? "saloon";
}

export interface PlanQuote {
  /** Category pricing live (migration_055 run). */
  active: boolean;
  category: VehicleClass;
  /** Plan price at that category (saloon anchor before 055). */
  price: number;
  /** Rollover top-up: rolled credits × per-wash difference when the
   * renewal category is larger than the current pack's. */
  rolloverTopup: number;
  rolledCredits: number;
  /** price + rolloverTopup, before any promo discount. */
  total: number;
}

/**
 * Display quote for buying/renewing `plan`. The server recomputes
 * authoritatively at /api/paystack/initiate; this mirrors it so the
 * amount shown is the amount charged.
 */
export async function getPlanQuote(plan: Plan): Promise<PlanQuote> {
  const active = await isCategoryPricingActive();
  if (!active) {
    return {
      active,
      category: "saloon",
      price: plan.amount,
      rolloverTopup: 0,
      rolledCredits: 0,
      total: plan.amount,
    };
  }
  const category = await getPurchaseCategory(plan.carLimit);
  const price = planPriceForCategory(plan, category);
  // Rollover source: the live paid pack, or an expired pack still
  // inside its grace window with credits left (migration_031/037).
  const summary = await getWashSummary().catch(() => null);
  let rolloverTopup = 0;
  let rolledCredits = 0;
  const primary = summary?.primary;
  if (
    primary &&
    primary.planId !== "referral" &&
    primary.planId !== "gift" &&
    primary.pricedCategory &&
    primary.washesRemaining > 0
  ) {
    rolledCredits = primary.washesRemaining;
    rolloverTopup = categoryTopup(
      primary.pricedCategory,
      category,
      rolledCredits
    );
  }
  return {
    active,
    category,
    price,
    rolloverTopup,
    rolledCredits: rolloverTopup > 0 ? rolledCredits : 0,
    total: price + rolloverTopup,
  };
}

/** Days left before the current wash credits expire (0 when none/expired). */
export function creditDaysLeft(expiresAt: string): number {
  const ms = new Date(expiresAt).getTime() - Date.now();
  return ms > 0 ? Math.ceil(ms / 86_400_000) : 0;
}

/* ---------------- registered emails (compat) ----------------
 * Duplicate-email blocking now reads the profiles table (email is unique).
 * registerEmail/seedDemoEmail are no-ops kept for compatibility. */

export async function isEmailRegistered(email: string): Promise<boolean> {
  // Logged-out callers can't SELECT profiles directly (RLS only exposes a
  // user's own row), so this goes through the SECURITY DEFINER RPC, which
  // returns just the boolean without leaking profile data.
  const { data, error } = await getSupabase().rpc("is_email_registered", {
    p_email: email.trim().toLowerCase(),
  });
  if (error) throw error;
  return !!data;
}

export function registeredEmails(): string[] {
  return [];
}

export function registerEmail(_email: string): void {
  /* no-op: profiles are created by the auth trigger */
}

export function seedDemoEmail(): void {
  /* no-op */
}

/** Reset the demo database (no-op against the production backend). */
export function resetDb(): void {
  /* no-op */
}

/* ---------------- QR tokens ---------------- */

export interface WashCredentials {
  token: string;
  /** 6-digit fallback code for when the partner's camera can't scan.
   *  Null when migration_039 hasn't run yet (token-only mint). */
  code: string | null;
}

/** Mint a fresh time-boxed credential pair for the signed-in subscriber.
 *  Only SHA-256 hashes are stored server-side; the QR carries the raw
 *  token, and the 6-digit code rides on the same row with the same
 *  single-use + 300s semantics. Draws from the live credit (paid pack or
 *  referral bonus) expiring soonest that still has washes left, so
 *  credits are used before they expire. */
export async function getWashCredentials(): Promise<WashCredentials | null> {
  const user = await currentUser();
  if (!user) return null;
  const sb = getSupabase();
  const { data: subs } = await sb
    .from("subscriptions")
    .select("id,washes_remaining,status,renews_at")
    .eq("owner_id", user.id)
    .eq("status", "active")
    .gt("renews_at", new Date().toISOString())
    .gt("washes_remaining", 0)
    .order("renews_at", { ascending: true })
    .limit(1);
  const sub = subs?.[0];
  if (!sub) return null;

  // Paired mint (token + code). The server rejects a code that is
  // already live on another unused token — re-roll and retry.
  for (let attempt = 0; attempt < 3; attempt++) {
    const raw = `WS1-${randomToken(32)}`;
    const code = randomCode6();
    const hash = await sha256Hex(raw);
    const codeHash = await sha256Hex(code);
    const { data: issued, error } = await sb.rpc(
      "issue_wash_token_with_code",
      {
        p_subscription_id: sub.id,
        p_token_hash: hash,
        p_code_hash: codeHash,
        p_ttl_seconds: 300,
      }
    );
    if (!error && issued && issued.length > 0) return { token: raw, code };
    // No rows + no error means the pack lapsed and was voided server-side.
    if (!error) return null;
    if (error.message?.includes("code collision")) continue;
    // RPC missing (migration_039 not run yet) or any other failure:
    // fall through to the legacy token-only mint so the QR never breaks.
    break;
  }

  const raw = `WS1-${randomToken(32)}`;
  const hash = await sha256Hex(raw);
  const { data: issued, error } = await sb.rpc("issue_wash_token", {
    p_subscription_id: sub.id,
    p_token_hash: hash,
    p_ttl_seconds: 300,
  });
  // No rows + no error means the pack lapsed and was voided server-side.
  if (error || !issued || issued.length === 0) return null;
  // The raw token stays QR-only (audit 2026-11-17): never persisted and
  // never rendered as copyable text. The 6-digit code is the deliberate
  // exception — short-lived, single-use and rate-limited server-side,
  // it exists to be read out when a partner's camera cannot scan.
  return { token: raw, code: null };
}

export async function getQRToken(): Promise<string | null> {
  const creds = await getWashCredentials();
  return creds?.token ?? null;
}

/** Legacy JSON-payload token parser (kept for compatibility; new tokens
 *  are opaque server-issued strings). */
export function parseToken(token: string): {
  s: string;
  t: number;
  n: string;
} | null {
  try {
    const b64 = token
      .trim()
      .replace(/-/g, "+")
      .replace(/_/g, "/");
    const pad = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
    const p = JSON.parse(atob(pad)) as Partial<{
      s: string;
      t: number;
      n: string;
    }>;
    if (
      typeof p.s === "string" &&
      typeof p.t === "number" &&
      typeof p.n === "string"
    )
      return p as { s: string; t: number; n: string };
    return null;
  } catch {
    return null;
  }
}

export function tokenAgeMs(token: string): number | null {
  const p = parseToken(token);
  return p ? Date.now() - p.t : null;
}

/** A subscriber's registered vehicle, as returned by the inspect
 * RPCs (migration_047) for the partner verify screen. */
export interface SubscriberVehicle {
  id: string;
  label: string;
  plate: string;
  bodyClass: VehicleClass;
  /** Larger category than the pack was priced at; not washable
   * until top-up/renewal (migration_055). */
  pendingActivation?: boolean;
  /** Inside the plan's car cap (first N registered cars).
   * Undefined before migration_058 — treat as covered. */
  covered?: boolean;
}

function parseInspectVehicles(raw: any): SubscriberVehicle[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((v: any) => ({
    id: v.id,
    label: v.label ?? "",
    plate: v.plate ?? "",
    bodyClass: isVehicleClass(v.body_class) ? v.body_class : "saloon",
    pendingActivation: !!v.pending_activation,
    covered: typeof v.covered === "boolean" ? v.covered : undefined,
  }));
}

/** Validate a token without redeeming it (verification checklist).
 *  Reads go through the inspect_wash_token RPC — token hashes are never
 *  directly readable (the hash IS the bearer credential). */
export async function inspectToken(
  token: string
): Promise<
  | { ok: true; subscription: Subscription; vehicles: SubscriberVehicle[] }
  | { ok: false; failure: RedeemFailure }
> {
  const hash = await sha256Hex(token.trim());
  const { data, error } = await getSupabase().rpc("inspect_wash_token", {
    p_token_hash: hash,
  });
  if (error || !data || data.length === 0)
    return { ok: false, failure: "bad-token" };
  const r = data[0];
  if (!r.valid) {
    const failure = ((): RedeemFailure => {
      switch (r.failure) {
        case "already-used":
          return "already-used";
        case "expired":
          return "expired-token";
        case "no-washes":
          return "no-washes-left";
        case "inactive":
          return "inactive-subscription";
        default:
          return "bad-token";
      }
    })();
    return { ok: false, failure };
  }
  const subscription: Subscription = {
    id: r.subscription_id,
    planId: "",
    planName: r.plan_name,
    price: "",
    amount: 0,
    washesTotal: r.washes_total ?? 0,
    washesRemaining: r.washes_remaining,
    status: "active",
    startedAt: "",
    expiresAt: "",
    email: "",
    pricedCategory: isVehicleClass(r.priced_category)
      ? r.priced_category
      : undefined,
    subscriberName: r.subscriber_name ?? "",
  };
  return { ok: true, subscription, vehicles: parseInspectVehicles(r.vehicles) };
}

/**
 * Redeem a wash: the server verifies the token, marks it used, decrements
 * the subscription, records the wash transaction and posts the partner's
 * ledger earning — atomically. vehicleId (migration_047) says which of
 * the subscriber's registered cars was washed; its class sets the
 * partner's payout rate. Omit it when the subscriber has one car.
 */
export async function redeemWash(
  token: string,
  partnerId: string,
  vehicleId?: string | null
): Promise<RedeemResult> {
  const hash = await sha256Hex(token.trim());
  const sb = getSupabase();
  const { data, error } = await sb.rpc("redeem_wash", {
    p_token_hash: hash,
    p_partner_id: partnerId,
    p_type: "Standard Wash",
    p_vehicle_id: vehicleId ?? null,
  });
  if (!error && (!data || data.length === 0)) {
    // Subscription lapsed: the RPC voided the pack (status='expired') and
    // returned no rows instead of raising, so the voiding is committed.
    return { ok: false, reason: "inactive-subscription" };
  }
  if (error || !data || data.length === 0) {
    const msg = error?.message ?? "";
    const reason: RedeemFailure = msg.includes("not covered by plan")
      ? "vehicle-not-covered"
      : msg.includes("pending activation") ||
          msg.includes("above the plan category")
        ? "vehicle-pending"
      : msg.includes("select the vehicle")
        ? "vehicle-required"
      : msg.includes("already used")
        ? "already-used"
        : msg.includes("expired")
          ? "expired-token"
          : msg.includes("no washes")
            ? "no-washes-left"
            : "bad-token";
    return { ok: false, reason };
  }
  return finishRedeem(sb, data[0], partnerId);
}

/** Shared tail of a successful redemption (token or code path): load the
 *  recorded transaction and notify the subscriber. */
async function finishRedeem(
  sb: ReturnType<typeof getSupabase>,
  row: { wash_id: string; washes_remaining: number },
  partnerId: string
): Promise<RedeemResult> {
  const { data: tx } = await sb
    .from("wash_transactions")
    .select(
      "id,subscription_id,subscriber_id,partner_id,type,payout,redeemed_at,scanned_by_name,scanned_by_staff_id,vehicle_class,subscriber:profiles(name),partner:partners(name,area)"
    )
    .eq("id", row.wash_id)
    .maybeSingle();
  const transaction: WashTransaction = tx
    ? mapWashTx(tx)
    : {
        id: row.wash_id,
        subscriptionId: "",
        subscriberName: "Subscriber",
        partnerId,
        partnerName: "WashSMART Partner",
        location: "Lagos",
        type: "Standard Wash",
        at: new Date().toISOString(),
        payout: 0,
      };
  const result: RedeemResult = {
    ok: true,
    transaction,
    washesRemaining: Number(row.washes_remaining),
  };

  // In-app notifications for the subscriber (best-effort, partner-triggered).
  const subscriberId = (tx as any)?.subscriber_id as string | undefined;
  if (subscriberId) {
    const pName = transaction.partnerName;
    const left = result.washesRemaining;
    notifySoon(
      subscriberId,
      "credit_redeemed",
      `1 wash credit used at ${pName}`,
      left > 0
        ? `${left} wash${left === 1 ? "" : "es"} left on your subscription.`
        : "That was your last wash — top up to keep washing.",
      "/app/history"
    );
    if (left === 2 || left === 1) {
      notifySoon(
        subscriberId,
        "credits_low",
        "Running low on washes",
        `Only ${left} wash${left === 1 ? "" : "es"} left. Top up before your credits run out.`,
        "/app/subscription"
      );
    }
  }
  return result;
}

/* -------- 6-digit code fallback (migration_039) -------- */

/** Validate a subscriber's 6-digit code without redeeming it — the
 *  camera-free twin of inspectToken. */
export async function inspectCode(
  code: string
): Promise<
  | { ok: true; subscription: Subscription; vehicles: SubscriberVehicle[] }
  | { ok: false; failure: RedeemFailure }
> {
  const hash = await sha256Hex(code.trim());
  const { data, error } = await getSupabase().rpc("inspect_wash_code", {
    p_code_hash: hash,
  });
  if (error || !data || data.length === 0)
    return { ok: false, failure: "bad-code" };
  const r = data[0];
  if (!r.valid) {
    const failure = ((): RedeemFailure => {
      switch (r.failure) {
        case "already-used":
          return "already-used";
        case "expired":
          return "expired-token";
        case "no-washes":
          return "no-washes-left";
        case "inactive":
          return "inactive-subscription";
        case "locked":
          return "code-locked";
        default:
          return "bad-code";
      }
    })();
    return { ok: false, failure };
  }
  const subscription: Subscription = {
    id: r.subscription_id,
    planId: "",
    planName: r.plan_name,
    price: "",
    amount: 0,
    washesTotal: r.washes_total ?? 0,
    washesRemaining: r.washes_remaining,
    status: "active",
    startedAt: "",
    expiresAt: "",
    email: "",
    pricedCategory: isVehicleClass(r.priced_category)
      ? r.priced_category
      : undefined,
    subscriberName: r.subscriber_name ?? "",
  };
  return { ok: true, subscription, vehicles: parseInspectVehicles(r.vehicles) };
}

/** Redeem a wash by the subscriber's 6-digit code — same server-side
 *  effects as redeemWash (mark used, decrement, transaction, ledger). */
export async function redeemWashByCode(
  code: string,
  partnerId: string,
  vehicleId?: string | null
): Promise<RedeemResult> {
  const hash = await sha256Hex(code.trim());
  const sb = getSupabase();
  const { data, error } = await sb.rpc("redeem_wash_by_code", {
    p_code_hash: hash,
    p_partner_id: partnerId,
    p_type: "Standard Wash",
    p_vehicle_id: vehicleId ?? null,
  });
  if (!error && (!data || data.length === 0)) {
    // Subscription lapsed: the RPC voided the pack and returned no rows.
    return { ok: false, reason: "inactive-subscription" };
  }
  if (!error && data?.[0] && !data[0].wash_id) {
    // migration_061 sentinel: invalid/used code returns normally
    // (wash_id null, washes_remaining -1 invalid / -2 already used)
    // so the failed-attempt log commits and the lockout can trip —
    // raising rolled the log back. Pre-061 the RPC still raises and
    // the error mapping below handles it.
    return {
      ok: false,
      reason: data[0].washes_remaining === -2 ? "already-used" : "bad-code",
    };
  }
  if (error || !data || data.length === 0) {
    const msg = error?.message ?? "";
    const reason: RedeemFailure = msg.includes("locked")
      ? "code-locked"
      : msg.includes("not covered by plan")
        ? "vehicle-not-covered"
        : msg.includes("pending activation") ||
          msg.includes("above the plan category")
        ? "vehicle-pending"
        : msg.includes("select the vehicle")
        ? "vehicle-required"
        : msg.includes("already used")
          ? "already-used"
          : msg.includes("expired")
            ? "expired-token"
            : msg.includes("no washes")
              ? "no-washes-left"
              : "bad-code";
    return { ok: false, reason };
  }
  return finishRedeem(sb, data[0], partnerId);
}

/* ---------------- history & stats ---------------- */

const TX_COLS =
  "id,subscription_id,partner_id,type,payout,redeemed_at,scanned_by_name,scanned_by_staff_id,vehicle_class,subscriber:profiles(name),partner:partners(name,area)";

/* -------- extras session at the partner door (migration_038) -------- */

export interface WashExtrasStatus {
  planId: string;
  planName: string;
  extrasAvailable: boolean;
  extrasUsedAt: string | null;
}

/** Partner-side: does this scanned subscription have an extras session
 *  available this cycle? Returns null when unknown (e.g. before
 *  migration_038 has run) — the verify screen just skips the option. */
export async function getWashExtrasStatus(
  rawToken: string
): Promise<WashExtrasStatus | null> {
  const hash = await sha256Hex(rawToken.trim());
  const { data, error } = await getSupabase().rpc("wash_extras_status", {
    p_token_hash: hash,
  });
  if (error || !data || data.length === 0) return null;
  const r = data[0] as any;
  return {
    planId: r.plan_id ?? "",
    planName: r.plan_name ?? "",
    extrasAvailable: !!r.extras_available,
    extrasUsedAt: r.extras_used_at ?? null,
  };
}

/** Code-path twin of getWashExtrasStatus (migration_039). */
export async function getWashExtrasStatusByCode(
  code: string
): Promise<WashExtrasStatus | null> {
  const hash = await sha256Hex(code.trim());
  const { data, error } = await getSupabase().rpc(
    "wash_extras_status_by_code",
    { p_code_hash: hash }
  );
  if (error || !data || data.length === 0) return null;
  const r = data[0] as any;
  return {
    planId: r.plan_id ?? "",
    planName: r.plan_name ?? "",
    extrasAvailable: !!r.extras_available,
    extrasUsedAt: r.extras_used_at ?? null,
  };
}

/** Attach the subscriber's extras session to a just-redeemed wash. */
export async function redeemExtrasSession(washId: string): Promise<void> {
  const { error } = await getSupabase().rpc("redeem_extras_session", {
    p_wash_id: washId,
  });
  if (error) throw new Error(error.message);
}

export async function listWashHistory(): Promise<WashTransaction[]> {
  const user = await currentUser();
  if (!user) return [];
  const { data, error } = await getSupabase()
    .from("wash_transactions")
    .select(TX_COLS)
    .eq("subscriber_id", user.id)
    .order("redeemed_at", { ascending: false });
  if (error) throw error;
  return (data ?? []).map(mapWashTx);
}

export async function listPartnerTransactions(
  partnerId: string
): Promise<WashTransaction[]> {
  const data = await fetchAllRows<any>((from, to) =>
    getSupabase()
      .from("wash_transactions")
      .select(TX_COLS)
      .eq("partner_id", partnerId)
      .order("redeemed_at", { ascending: false })
      .range(from, to)
  );
  return data.map(mapWashTx);
}

export interface PartnerStats {
  todayWashes: number;
  monthWashes: number;
  totalWashes: number;
  todayEarnings: number;
  monthEarnings: number;
  totalEarnings: number;
  subscribersServed: number;
}

export async function partnerStats(partnerId: string): Promise<PartnerStats> {
  const txs = await listPartnerTransactions(partnerId);
  // m-15: bucket by Africa/Lagos calendar day/month, matching the
  // attendant RPC — not the viewing device's timezone.
  const now = lagosParts(new Date());
  const inMonth = (t: WashTransaction) => {
    const p = lagosParts(new Date(t.at));
    return p.y === now.y && p.m === now.m;
  };
  const todayTxs = txs.filter((t) => {
    const p = lagosParts(new Date(t.at));
    return p.y === now.y && p.m === now.m && p.day === now.day;
  });
  const monthTxs = txs.filter(inMonth);
  return {
    todayWashes: todayTxs.length,
    monthWashes: monthTxs.length,
    totalWashes: txs.length,
    todayEarnings: todayTxs.reduce((s, t) => s + t.payout, 0),
    monthEarnings: monthTxs.reduce((s, t) => s + t.payout, 0),
    totalEarnings: txs.reduce((s, t) => s + t.payout, 0),
    subscribersServed: new Set(txs.map((t) => t.subscriptionId)).size,
  };
}

/* ---------------- settlements & ledger queries ---------------- */

/** Partner's own ledger lines (per-wash earnings, fees, adjustments,
 * settlement payouts), newest first. RLS: partners read their own. */
export interface PartnerLedgerEntry {
  id: string;
  kind: string;
  label: string;
  amount: number; // signed ₦: + earning, − fee/payout
  ref: string;
  status: string;
  createdAt: string;
}

export async function listPartnerLedger(
  partnerId: string
): Promise<PartnerLedgerEntry[]> {
  const { data, error } = await getSupabase()
    .from("ledger_entries")
    .select("id,kind,label,amount,ref,status,created_at")
    .eq("partner_id", partnerId)
    .order("created_at", { ascending: false })
    .limit(200);
  if (error) throw error;
  return ((data ?? []) as any[]).map((r) => ({
    id: r.id,
    kind: r.kind,
    label: r.label,
    amount: Number(r.amount),
    ref: r.ref,
    status: r.status,
    createdAt: r.created_at,
  }));
}

/** Single wash transaction for the partner's history detail view. */
export async function getPartnerTransaction(
  partnerId: string,
  txId: string
): Promise<WashTransaction | null> {
  const { data, error } = await getSupabase()
    .from("wash_transactions")
    .select(
      "id,subscription_id,subscriber_id,partner_id,token_hash,type,payout,redeemed_at,scanned_by_name,scanned_by_staff_id,subscriber:profiles(name),partner:partners(name)"
    )
    .eq("id", txId)
    .eq("partner_id", partnerId)
    .maybeSingle();
  if (error) throw error;
  return data ? mapWashTx(data) : null;
}

/** Past (closed) settlements for a partner, newest first. */
export async function listSettlements(partnerId: string): Promise<Settlement[]> {
  const { data, error } = await getSupabase()
    .from("settlements")
    .select("*")
    .eq("partner_id", partnerId)
    .order("period_start", { ascending: false });
  if (error) throw error;
  return (data ?? []).map(mapSettlement);
}

export async function getSettlement(
  ref: string,
  partnerId: string
): Promise<Settlement | undefined> {
  const { data, error } = await getSupabase()
    .from("settlements")
    .select("*")
    .eq("id", ref)
    .eq("partner_id", partnerId)
    .maybeSingle();
  if (error) throw error;
  return data ? mapSettlement(data) : undefined;
}

/**
 * What's still owed to the partner: their UNSETTLED wash-earning
 * ledger entries (bug S-M3 — the old version summed this month's wash
 * transactions, so it never dropped after a settlement was generated
 * and always promised the 5th). Entries are grouped by settlement
 * window and the earliest open window is what this figure describes:
 * its washes, its gross, and ITS pay date (20th for 1–15 washes, 5th
 * of next month for 16–end washes).
 */
/** Washes + gross grouped by vehicle category, largest first —
 * the settlement-statement breakdown (migration_055). Washes
 * recorded before vehicle_class existed count as saloon. */
export function categoryBreakdown(
  txs: { vehicleClass?: string | null; payout: number }[]
): { category: string; washes: number; gross: number }[] {
  const m = new Map<string, { category: string; washes: number; gross: number }>();
  for (const t of txs) {
    const category = isVehicleClass(t.vehicleClass)
      ? t.vehicleClass
      : "saloon";
    const row = m.get(category) ?? { category, washes: 0, gross: 0 };
    row.washes += 1;
    row.gross += t.payout ?? 0;
    m.set(category, row);
  }
  return [...m.values()].sort(
    (a, b) =>
      VEHICLE_CLASS_RANK[b.category as VehicleClass] -
      VEHICLE_CLASS_RANK[a.category as VehicleClass]
  );
}

/** Category breakdown for a set of ledger wash refs (statement). */
export async function categoryBreakdownForRefs(
  refs: (string | null | undefined)[]
): Promise<{ category: string; washes: number; gross: number }[]> {
  const ids = refs.filter(Boolean) as string[];
  if (ids.length === 0) return [];
  try {
    const { data } = await getSupabase()
      .from("wash_transactions")
      .select("vehicle_class,payout")
      .in("id", ids);
    if (!data) return [];
    return categoryBreakdown(
      (data as any[]).map((w) => ({
        vehicleClass: w.vehicle_class,
        payout: w.payout,
      }))
    );
  } catch {
    return [];
  }
}

export async function getPendingSettlement(
  partnerId: string
): Promise<PendingSettlement> {
  const partner = await getPartner(partnerId);
  const rate = partner?.settlementRateSaloon || 1700;
  const entries = await fetchAllRows<any>((from, to) =>
    getSupabase()
      .from("ledger_entries")
      .select("amount,created_at,ref,label")
      .eq("partner_id", partnerId)
      .eq("kind", "wash_earning")
      .eq("status", "pending_settlement")
      .order("created_at", { ascending: true })
      .range(from, to)
  );
  const nowWindow = settlementWindowFor(new Date());
  if (entries.length === 0) {
    return {
      period: nowWindow.label.replace(/ \(.*\)$/, ""),
      periodStart: nowWindow.start.toISOString(),
      periodEnd: new Date(nowWindow.end.getTime() - 1).toISOString(),
      washes: 0,
      gross: 0,
      washsmartFee: 0,
      adjustments: 0,
      payable: 0,
      settlementDate: nowWindow.payDate.toISOString(),
      rate,
    };
  }
  const first = settlementWindowFor(new Date(entries[0].created_at));
  const inWindow = entries.filter((e) => {
    const t = new Date(e.created_at).getTime();
    return t >= first.start.getTime() && t < first.end.getTime();
  });
  const gross = inWindow.reduce((s, e) => s + (Number(e.amount) || 0), 0);
  const washsmartFee = Math.round(gross * SETTLEMENT_FEE_RATE);
  // Category breakdown for the statement: ledger ref = wash id.
  let byCategory: PendingSettlement["byCategory"];
  try {
    const refs = inWindow.map((e) => e.ref).filter(Boolean);
    if (refs.length > 0) {
      const { data: washes } = await getSupabase()
        .from("wash_transactions")
        .select("vehicle_class,payout")
        .in("id", refs);
      if (washes) {
        byCategory = categoryBreakdown(
          (washes as any[]).map((w) => ({
            vehicleClass: w.vehicle_class,
            payout: w.payout,
          }))
        );
      }
    }
  } catch {
    /* breakdown is display-only; totals above stand */
  }
  const extrasEntries = inWindow.filter((e) =>
    String(e.label ?? "").startsWith("Extras session")
  );
  if (extrasEntries.length > 0) {
    byCategory = [
      ...(byCategory ?? []),
      {
        category: "Extras session",
        washes: extrasEntries.length,
        gross: extrasEntries.reduce((sum, e) => sum + (Number(e.amount) || 0), 0),
      },
    ];
  }
  return {
    period: first.label.replace(/ \(.*\)$/, ""),
    periodStart: first.start.toISOString(),
    periodEnd: new Date(first.end.getTime() - 1).toISOString(),
    washes: inWindow.filter((e) => !String(e.label ?? "").startsWith("Extras session")).length,
    gross,
    washsmartFee,
    adjustments: 0,
    payable: gross - washsmartFee,
    settlementDate: first.payDate.toISOString(),
    rate,
    byCategory,
  };
}

/** Audit-trail lines behind one closed settlement, newest first. */
export async function ledgerForSettlement(
  partnerId: string,
  ref: string
): Promise<LedgerEntry[]> {
  const data = await fetchAllRows<any>((from, to) =>
    getSupabase()
      .from("ledger_entries")
      .select("*")
      .eq("partner_id", partnerId)
      .or(`settlement_id.eq.${ref},ref.eq.${ref}`)
      .order("created_at", { ascending: false })
      .range(from, to)
  );
  return data.map(mapLedger);
}

/** This month's not-yet-settled earning lines, newest first. */
export async function pendingLedger(partnerId: string): Promise<LedgerEntry[]> {
  const data = await fetchAllRows<any>((from, to) =>
    getSupabase()
      .from("ledger_entries")
      .select("*")
      .eq("partner_id", partnerId)
      .eq("status", "pending_settlement")
      .order("created_at", { ascending: false })
      .range(from, to)
  );
  return data.map(mapLedger);
}

/** Lifetime totals across all closed settlements. */
export async function lifetimeSettled(
  partnerId: string
): Promise<{ washes: number; paid: number }> {
  const ss = await listSettlements(partnerId);
  return {
    washes: ss.reduce((s, x) => s + x.washes, 0),
    paid: ss.reduce((s, x) => s + x.payable, 0),
  };
}

/* ---------------- partner session ---------------- */

/* Two roles share the partner app (migration_042): the OWNER (the
 * partner's own login — full access incl. all money views) and
 * ATTENDANTS (partner_staff accounts the owner creates; scan + redeem
 * + their own washes today, nothing financial). The stored session
 * records which role signed in; the database enforces the split (the
 * money tables key on partners.user_id, which an attendant never
 * satisfies). Legacy stored values are a bare partner id = owner. */
export type PartnerRole = "owner" | "attendant";

export interface PartnerSessionContext {
  partner: Partner;
  role: PartnerRole;
  staffId?: string;
  staffName?: string;
}

interface StoredPartnerSession {
  id: string;
  role: PartnerRole;
  staffId?: string;
  staffName?: string;
}

function readStoredPartnerSession(): StoredPartnerSession | null {
  if (!isBrowser()) return null;
  try {
    const raw = window.localStorage.getItem(PARTNER_SESSION_KEY);
    if (!raw) return null;
    if (raw.startsWith("{")) {
      const p = JSON.parse(raw) as Partial<StoredPartnerSession>;
      if (!p || typeof p.id !== "string") return null;
      return {
        id: p.id,
        role: p.role === "attendant" ? "attendant" : "owner",
        staffId: p.staffId,
        staffName: p.staffName,
      };
    }
    return { id: raw, role: "owner" };
  } catch {
    return null;
  }
}

function writeStoredPartnerSession(s: StoredPartnerSession): void {
  if (!isBrowser()) return;
  try {
    window.localStorage.setItem(PARTNER_SESSION_KEY, JSON.stringify(s));
  } catch {
    /* ignore */
  }
}

function clearStoredPartnerSession(): void {
  if (!isBrowser()) return;
  try {
    window.localStorage.removeItem(PARTNER_SESSION_KEY);
  } catch {
    /* ignore */
  }
}

/**
 * Partner App login. The username is the Partner ID (e.g. "WS-2026-0001").
 * The ID is resolved to the partner's auth email server-side, then Supabase
 * Auth verifies the password — no plain-text passwords anywhere.
 */
export async function partnerLogin(
  identifier: string,
  password: string
): Promise<PartnerLoginResult> {
  // G-M2: server-side resolution; the partner email never reaches the
  // client (sequential Partner IDs made the old RPC an email oracle).
  const res = await identitySignIn("partner", identifier, password);
  if (!res.ok) {
    return {
      ok: false,
      reason: res.reason === "unknown-identity" ? "unknown-identity" : "wrong-password",
    };
  }
  const id = res.id;
  writeStoredPartnerSession({ id, role: "owner" });
  const partner = await getPartner(id);
  if (!partner) return { ok: false, reason: "unknown-identity" };
  return { ok: true, partner };
}

/**
 * Attendant sign-in (migration_042): Partner ID + PIN, verified
 * server-side by /api/partner/staff-login, which returns a one-time
 * magic-link token for the attendant's auth user. Exchanging it here
 * establishes the real Supabase session; the stored partner session
 * records the attendant role + identity.
 */
export type StaffLoginResult =
  | { ok: true; partner: Partner }
  | { ok: false; error: string };

export async function staffLogin(
  partnerCode: string,
  pin: string
): Promise<StaffLoginResult> {
  let body: any;
  try {
    const res = await fetch("/api/partner/staff-login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ partnerCode: partnerCode.trim(), pin }),
    });
    body = await res.json().catch(() => ({}));
    if (!res.ok || !body?.ok)
      return {
        ok: false,
        error: body?.error ?? "Partner ID or PIN not recognised.",
      };
  } catch {
    return { ok: false, error: "Could not reach the sign-in service. Try again." };
  }
  const sb = getSupabase();
  const { error } = await sb.auth.verifyOtp({
    token_hash: body.tokenHash,
    type: "magiclink",
  });
  if (error)
    return { ok: false, error: "Could not complete sign-in. Try again." };
  writeStoredPartnerSession({
    id: body.partner.id,
    role: "attendant",
    staffId: body.staff.id,
    staffName: body.staff.name,
  });
  const partner = await getPartnerPublic(body.partner.id);
  if (!partner)
    return { ok: false, error: "Could not load the car wash. Try again." };
  return { ok: true, partner };
}

export async function partnerLogout(): Promise<void> {
  await signOut();
}

/* Shared-till switch (migration_042): an attendant handing the phone to
 * the next attendant must not leave their name on the next person's
 * scans. The switch button signs out and flags the login page to open
 * on the Attendant tab. */
const LOGIN_MODE_KEY = "washsmart_login_mode";

export function markAttendantLoginMode(): void {
  if (!isBrowser()) return;
  try {
    window.sessionStorage.setItem(LOGIN_MODE_KEY, "attendant");
  } catch {
    /* ignore */
  }
}

export function takeLoginModeHint(): "attendant" | null {
  if (!isBrowser()) return null;
  try {
    const v = window.sessionStorage.getItem(LOGIN_MODE_KEY);
    window.sessionStorage.removeItem(LOGIN_MODE_KEY);
    return v === "attendant" ? "attendant" : null;
  } catch {
    return null;
  }
}

/* The stored partner id is only a hint. The session is real only when
 * the partner row belongs to the signed-in user (partners.user_id) —
 * a planted or stale localStorage value must not open the partner
 * experience keyed to someone else's business (audit 2026-11-17).
 * The database enforces the same rule (migration_035 own-row read
 * policy); this keeps the client honest and clears bad state early. */
async function partnerSessionOwned(
  id: string,
  userId: string,
  strict: boolean
): Promise<boolean> {
  const { data, error } = await getSupabase()
    .from("partners")
    .select("user_id")
    .eq("id", id)
    .maybeSingle();
  if (error) {
    if (strict) throw error;
    return false;
  }
  return !!data && (data as any).user_id === userId;
}

/* Attendant twin of partnerSessionOwned: the stored staff id must be an
 * ACTIVE attendant of this partner whose linked auth user is the
 * signed-in user. Deactivating an attendant in the Staff page therefore
 * kills their stored session at the next check, even before tokens
 * expire. RLS lets an attendant read exactly their own staff row. */
async function staffSessionValid(
  stored: StoredPartnerSession,
  userId: string,
  strict: boolean
): Promise<boolean> {
  if (!stored.staffId) return false;
  const { data, error } = await getSupabase()
    .from("partner_staff")
    .select("id")
    .eq("id", stored.staffId)
    .eq("partner_id", stored.id)
    .eq("user_id", userId)
    .eq("active", true)
    .maybeSingle();
  if (error) {
    if (strict) throw error;
    return false;
  }
  return !!data;
}

async function partnerSessionValid(
  stored: StoredPartnerSession,
  userId: string,
  strict: boolean
): Promise<boolean> {
  return stored.role === "attendant"
    ? staffSessionValid(stored, userId, strict)
    : partnerSessionOwned(stored.id, userId, strict);
}

/** Full session context (partner + role) for shells and role-aware
 * pages. Attendants get the public directory view of the partner (the
 * base row — money fields included — is owner-only at the DB level);
 * owners get their full record. */
async function partnerSessionContext(
  strict: boolean
): Promise<PartnerSessionContext | undefined> {
  if (!isBrowser()) return undefined;
  const stored = readStoredPartnerSession();
  if (!stored) return undefined;
  const {
    data: { session },
  } = await getSupabase().auth.getSession();
  if (!session) {
    clearStoredPartnerSession();
    return undefined;
  }
  if (!(await partnerSessionValid(stored, session.user.id, strict))) {
    clearStoredPartnerSession();
    return undefined;
  }
  const partner =
    stored.role === "attendant"
      ? await getPartnerPublic(stored.id)
      : await getPartner(stored.id);
  if (!partner) return undefined;
  return {
    partner,
    role: stored.role,
    staffId: stored.staffId,
    staffName: stored.staffName,
  };
}

export async function currentPartnerSessionContext(): Promise<
  PartnerSessionContext | undefined
> {
  try {
    return await partnerSessionContext(false);
  } catch {
    return undefined;
  }
}

/* Strict variant for shell gates: THROWS on DB/network errors so the
 * caller can distinguish a transient failure from logged-out and avoid
 * bouncing a logged-in partner to the login page on a blip. */
export async function currentPartnerSessionContextStrict(): Promise<
  PartnerSessionContext | undefined
> {
  return partnerSessionContext(true);
}

export async function currentPartnerSession(): Promise<Partner | undefined> {
  return (await currentPartnerSessionContext())?.partner;
}

/* Strict variant for shell gates: returns undefined only when there is
 * genuinely no session (or the session key is stale); THROWS on DB/network
 * errors so the caller can distinguish a transient failure from logged-out
 * and avoid bouncing a logged-in partner to the login page on a blip. */
export async function currentPartnerSessionStrict(): Promise<
  Partner | undefined
> {
  return (await currentPartnerSessionContextStrict())?.partner;
}

/* ---------------- partner staff (attendants) ---------------- */

export interface PartnerStaffMember {
  id: string;
  name: string;
  phone: string | null;
  active: boolean;
  createdAt: string;
}

/** The owner's staff list. RLS scopes the read to the owner's own
 * partner; writes go through /api/partner/staff (service role). */
export async function listPartnerStaff(
  partnerId: string
): Promise<PartnerStaffMember[]> {
  const { data, error } = await getSupabase()
    .from("partner_staff")
    .select("id,name,phone,active,created_at")
    .eq("partner_id", partnerId)
    .order("created_at", { ascending: true });
  if (error) throw error;
  return ((data ?? []) as any[]).map((r) => ({
    id: r.id,
    name: r.name,
    phone: r.phone ?? null,
    active: !!r.active,
    createdAt: r.created_at,
  }));
}

async function staffApi(
  method: "POST" | "PATCH",
  body: Record<string, unknown>
): Promise<any> {
  const {
    data: { session },
  } = await getSupabase().auth.getSession();
  if (!session) throw new Error("Not signed in.");
  const res = await fetch("/api/partner/staff", {
    method,
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${session.access_token}`,
    },
    body: JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || !json?.ok)
    throw new Error(json?.error ?? "Staff update failed. Try again.");
  return json;
}

export async function createPartnerStaff(
  name: string,
  phone: string,
  pin: string
): Promise<PartnerStaffMember> {
  const json = await staffApi("POST", { name, phone, pin });
  const s = json.staff;
  return {
    id: s.id,
    name: s.name,
    phone: s.phone ?? null,
    active: !!s.active,
    createdAt: s.created_at,
  };
}

export async function updatePartnerStaff(
  staffId: string,
  action: "deactivate" | "reactivate" | "reset-pin",
  pin?: string
): Promise<void> {
  await staffApi("PATCH", { staffId, action, pin });
}

export interface StaffWashToday {
  id: string;
  type: string;
  at: string;
  subscriberName: string;
}

/** The signed-in attendant's own washes today — the ONLY history an
 * attendant can read (migration_042 RPC; no amounts exist in it). */
export async function staffMyWashesToday(): Promise<StaffWashToday[]> {
  const { data, error } = await getSupabase().rpc("staff_my_washes_today");
  if (error) throw error;
  return ((data ?? []) as any[]).map((r) => ({
    id: r.wash_id,
    type: r.type,
    at: r.redeemed_at,
    subscriberName: r.subscriber_name ?? "Subscriber",
  }));
}

/** Per-attendant wash counts for the owner's Staff page, computed from
 * the partner's own transactions (owner-readable via RLS). */
export async function partnerStaffWashCounts(
  partnerId: string
): Promise<Record<string, { today: number; total: number }>> {
  const { data, error } = await getSupabase()
    .from("wash_transactions")
    .select("scanned_by_staff_id,redeemed_at")
    .eq("partner_id", partnerId)
    .not("scanned_by_staff_id", "is", null);
  if (error) throw error;
  const today = new Date().toDateString();
  const out: Record<string, { today: number; total: number }> = {};
  for (const r of (data ?? []) as any[]) {
    const k = r.scanned_by_staff_id as string;
    out[k] ??= { today: 0, total: 0 };
    out[k].total += 1;
    if (new Date(r.redeemed_at).toDateString() === today) out[k].today += 1;
  }
  return out;
}

/* ---------------- refer-a-friend ----------------
 * Share a link; when a friend buys their first plan the referrer instantly
 * gets a 1-wash credit valid 30 days (minted by topup_subscription). */

const REF_STASH_KEY = "washsmart_ref";

export function stashReferralCode(code: string): void {
  if (!isBrowser() || !code) return;
  try {
    window.localStorage.setItem(REF_STASH_KEY, code.trim().toUpperCase());
  } catch {
    /* ignore */
  }
}

export function takeStashedReferralCode(): string | null {
  if (!isBrowser()) return null;
  try {
    const code = window.localStorage.getItem(REF_STASH_KEY);
    window.localStorage.removeItem(REF_STASH_KEY);
    return code;
  } catch {
    return null;
  }
}

/** The caller's shareable referral code (mints one on first use). */
export async function getReferralCode(): Promise<string> {
  const user = await currentUser();
  if (!user) throw new Error("Not signed in.");
  const { data, error } = await getSupabase().rpc("mint_referral_code");
  if (error) throw new Error(error.message);
  return data as string;
}

/** How many friends have subscribed through this user's link. */
export async function getReferralCount(): Promise<number> {
  const user = await currentUser();
  if (!user) return 0;
  const { count, error } = await getSupabase()
    .from("referrals")
    .select("id", { count: "exact", head: true })
    .eq("referrer_id", user.id);
  if (error) return 0;
  return count ?? 0;
}

/** Attribute the signed-in user to a referrer. Safe to call with junk. */
export async function applyReferralCode(code: string): Promise<boolean> {
  const user = await currentUser();
  if (!user || !code) return false;
  const { data, error } = await getSupabase().rpc("apply_referral_code", {
    p_code: code.trim().toUpperCase(),
  });
  if (error) return false;
  return !!data;
}

/** Public signup link carrying the referral code. */
export function referralLink(code: string): string {
  // Always the canonical app origin — never window.location.origin:
  // on a preview/deployment URL the link would point at an ephemeral
  // deployment (possibly behind Deployment Protection) and the friend
  // could not open it. Switch to https://washsmart.ng when the
  // coming-soon gate lifts at launch.
  const origin = "https://washsmart-alpha.vercel.app";
  return `${origin}/app/signup?ref=${encodeURIComponent(code)}`;
}

/** WhatsApp share URL for the referral link (WhatsApp is huge in Lagos). */
export function whatsappShareUrl(code: string): string {
  const msg =
    `I get my car washed with WashSMART across Lagos — one subscription, ` +
    `multiple washes at approved partners. Join with my link and start ` +
    `washing smarter: ${referralLink(code)}`;
  return `https://wa.me/?text=${encodeURIComponent(msg)}`;
}

/* ---------------- verification pending ----------------
 * Magic-link auth needs the inbox hop. Instead of parking the user on a
 * dead-end "check your inbox" screen, we stash the pending email, send them
 * on to the app, and show a dismissible reminder banner there. */

const VERIFY_PENDING_KEY = "washsmart_verify_pending";

export function setVerifyPending(email: string): void {
  if (!isBrowser() || !email) return;
  try {
    window.localStorage.setItem(VERIFY_PENDING_KEY, email.trim());
  } catch {
    /* ignore */
  }
}

export function getVerifyPending(): string | null {
  if (!isBrowser()) return null;
  try {
    return window.localStorage.getItem(VERIFY_PENDING_KEY);
  } catch {
    return null;
  }
}

export function clearVerifyPending(): void {
  if (!isBrowser()) return;
  try {
    window.localStorage.removeItem(VERIFY_PENDING_KEY);
  } catch {
    /* ignore */
  }
}
