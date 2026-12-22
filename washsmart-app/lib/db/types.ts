/* WashSMART shared domain types.
 * These mirror the production Postgres schema (see supabase/schema.sql).
 * All ids are strings; partner ids are stable slugs like "p-cleanride". */

export type PartnerStatus = "pending" | "approved" | "rejected" | "suspended";

export interface Partner {
  id: string;
  name: string;
  ownerName: string;
  phone: string;
  /** Termii OTP verified (migration_032); loaded separately from PARTNER_COLS. */
  phoneVerified?: boolean;
  whatsapp?: string;
  email: string;
  /** Login username for the Partner App, e.g. "WS-2026-0001" */
  partnerId: string;
  /** @deprecated demo-era field. Production uses Supabase Auth; never populated from the DB. */
  password?: string;
  /** Legacy flat payout — superseded by the class rates below
   * (migration_047); kept for older settlement records. */
  settlementRate: number;
  /** ₦ payout per verified Compact wash (migration_055). */
  settlementRateCompact: number;
  /** ₦ payout per verified Saloon wash (migration_047/055). */
  settlementRateSaloon: number;
  /** ₦ payout per verified SUV/Crossover wash (migration_047/055). */
  settlementRateSuv: number;
  /** ₦ payout per verified Large wash (migration_055). */
  settlementRateLarge: number;
  bankName: string;
  /** last 4 digits of the settlement account, for display */
  bankLast4: string;
  /** Name on the settlement account (migration_045). */
  bankAccountName?: string;
  /** Full settlement account number — populated ONLY on admin reads
   *  (PARTNER_COLS); the partner's own reads use bankLast4. */
  bankAccountNumber?: string;
  address: string;
  area: string;
  lga: string;
  state: string;
  /** "lat,lng" pin captured at registration (demo) */
  gps?: string;
  location: string; // display string, e.g. "Lekki Phase 1, Lagos"
  distance: string; // display string, e.g. "1.2 km"
  rating: number;
  reviews: number;
  status: "Open" | "Closed";
  hours: string;
  services: string[];
  bays: number;
  dailyCapacity: number;
  yearsOperating: number;
  staffCount: number;
  partnerStatus: PartnerStatus;
  appliedAt: string; // ISO date
  approvedAt?: string;
  /** Public gallery photo URLs (Supabase Storage) */
  photos: string[];
  /** CAC registration copied from the application at approval (optional). */
  cacType?: string;
  cacNumber?: string;
}

/** One application carrying the signed-in agent's code (agent dashboard). */
export interface AgentApplication {
  ref: string;
  businessName: string;
  area: string;
  status: string; // pending | approved | rejected | suspended
  submittedAt: string;
}

export interface PartnerApplication {
  ref: string; // WS-2026-XXXX
  status: PartnerStatus;
  submittedAt: string;
  /** When the applicant agreed to the partner terms (migration_034);
   *  undefined for applications submitted before the column existed. */
  termsAcceptedAt?: string;
  business: {
    carWashName: string;
    ownerName: string;
    phone: string;
    whatsapp: string;
    email: string;
  };
  location: {
    address: string;
    area: string;
    lga: string;
    state: string;
    gps: string;
  };
  operations: {
    openingHours: string;
    openingTime: string;
    closingTime: string;
    washBays: string;
    dailyCapacity: string;
    yearsOperating: string;
    staffCount: string;
  };
  services: string[];
  otherService: string;
  /** Field-agent referral code entered by the applicant (optional, Phase 1). */
  agentCode: string;
  /** Optional CAC registration: "BN" (Business Name) or "RC" (Limited
   *  company); empty when unregistered. Powers the Verified Business badge. */
  cacType: string;
  cacNumber: string;
  /** Settlement bank (migration_045): captured on the Settlement step;
   *  `verified` is true when the account name came back from
   *  Paystack's resolution API rather than being typed in. */
  bank: {
    bankCode: string;
    bankName: string;
    accountNumber: string;
    accountName: string;
    verified: boolean;
  };
  photos: {
    business: string[];
    location: string[];
  };
}

export interface Agent {
  id: string;
  code: string; // AGT-001
  name: string;
  phone: string;
  email: string;
  status: "active" | "inactive";
  createdAt: string;
  linked: boolean; // auth user linked
}

export interface AgentReferral {
  partner_id: string;
  name: string;
  area: string;
  status: string;
  approved_at: string | null;
  /** Activation date (locked structure, migration_051): first paid verified wash. */
  first_wash_at: string | null;
  /** Paid verified washes, all time (excludes referral/gift packs and extras). */
  washes_total: number;
  /** Paid verified washes within 90 days of activation (tranche 1 test). */
  washes_90d: number;
  /** Paid verified washes within 9 months of activation (tranche 2 test). */
  washes_9mo: number;
  /** Paid verified washes within 6 months of activation (trail base). */
  washes_trail: number;
  /** Commission earned on this partner under the locked structure, capped at ₦30,000. */
  earned_ngn: number;
}

export interface AgentOverviewRow extends Agent {
  partners_referred: number;
  partners_active: number;
  washes_total: number;
  commission_earned: number;
}

export interface Plan {
  id: string;
  name: string;
  price: string; // display, e.g. "₦15,000"
  amount: number; // kobo-free naira integer
  washes: number;
  popular?: boolean;
  // Tier perks (migration_037). mapPlan fills these from the plans row,
  // falling back to the decided values per plan id before the migration.
  carLimit: number; // registered cars the plan covers
  referralBonus: number; // bonus washes the referrer earns per signup
  graceDays: number; // post-expiry rollover grace window
  prioritySupport: boolean;
  guestWash: boolean; // may gift 1 wash per cycle
  extrasPerCycle: number; // extras sessions per cycle (migration_038; Premium Plus)
}

export interface Profile {
  name: string;
  email: string;
  phone: string;
  area?: string;
  phone_verified?: boolean;
}

export interface Vehicle {
  id: string;
  label: string; // e.g. "Toyota Camry"
  plate: string;
  color: string;
  /** Pricing category (migration_047/055): auto-classified from the
   * label; since migration_058 the subscriber may only raise it
   * above detection, never lower it. */
  bodyClass: import("@/lib/vehicle-class").VehicleClass;
  /** Added mid-cycle in a larger category than the live pack was
   * priced at (migration_055): not washable until the category
   * top-up is paid or the plan renews at the larger category. */
  pendingActivation?: boolean;
}

export interface Subscription {
  id: string;
  planId: string;
  planName: string;
  price: string;
  amount: number;
  washesTotal: number;
  washesRemaining: number;
  status: "active" | "expired" | "cancelled";
  startedAt: string; // ISO
  expiresAt: string; // ISO — wash credits valid until (30 days from purchase)
  email: string;
  /** Category this pack was priced at (migration_055): the largest
   * registered category at purchase. Cars in a larger category are
   * pending until top-up/renewal. For gift/referral packs this is
   * the cap — the giver's/referrer's priced category. Undefined
   * before migration_055. */
  pricedCategory?: import("@/lib/vehicle-class").VehicleClass;
  /** Subscriber's display name — only populated on the partner-side
   * inspect stubs (migration_043), where the verify screen shows it. */
  subscriberName?: string;
}

export interface WashTransaction {
  id: string;
  subscriptionId: string;
  subscriberName: string;
  partnerId: string;
  partnerName: string;
  location: string;
  type: string; // e.g. "Standard Wash"
  at: string; // ISO
  /** per-wash partner payout estimate (₦) */
  payout: number;
  /** Attendant who scanned the wash (migration_042); null when the
   * partner owner scanned it themselves. Name is a snapshot — the
   * attendant may later be renamed or removed. */
  scannedByName?: string | null;
  scannedByStaffId?: string | null;
  /** Vehicle class snapshotted at redemption (migration_047);
   * null on washes recorded before it. */
  vehicleClass?: import("@/lib/vehicle-class").VehicleClass | null;
}

export interface Payment {
  id: string;
  subscriptionId: string;
  amount: number;
  planName: string;
  at: string;
  method: string; // "card (demo)"
  reference: string;
}

/** Result of redeemWash() */
export type RedeemResult =
  | { ok: true; transaction: WashTransaction; washesRemaining: number }
  | { ok: false; reason: RedeemFailure };

/* ---------------- partner money flow: settlements & ledger ----------------
 * WashSMART does NOT pay partners per wash. Verified washes accrue as
 * ledger entries, then a monthly settlement cycle nets them out:
 *
 *   wash completed → ledger entry (pending) → settlement approved
 *     → Paystack transfer → partner bank → paid
 *
 * Paystack never decides what a partner earns — WashSMART does, from
 * verified washes and the commercial settlement rate. */

export type SettlementStatus = "pending" | "approved" | "paid";

export interface Settlement {
  /** e.g. "WS-SET-000184" — also the payout reference */
  id: string;
  partnerId: string;
  /** display, e.g. "September 2026" */
  period: string;
  periodStart: string; // ISO
  periodEnd: string; // ISO
  washes: number;
  /** washes × settlementRate */
  gross: number;
  /** WashSMART commission on the gross */
  washsmartFee: number;
  /** refunds / dispute reversals (signed; usually negative or 0) */
  adjustments: number;
  /** gross − fee + adjustments */
  payable: number;
  status: SettlementStatus;
  /** when the payout is/was made */
  settlementDate: string; // ISO
  paidAt?: string; // ISO
  bankName: string;
  bankLast4: string;
  note?: string;
}

export type LedgerKind =
  | "wash_earning"
  | "washsmart_fee"
  | "adjustment"
  | "settlement_payout";

export type LedgerStatus = "pending_settlement" | "settled" | "paid";

/** One accounting line. The full audit trail behind every settlement. */
export interface LedgerEntry {
  id: string;
  partnerId: string;
  kind: LedgerKind;
  label: string;
  /** signed naira: + earning, − fee / payout */
  amount: number;
  at: string; // ISO
  /** wash transaction id or settlement id this line belongs to */
  ref: string;
  /** the settlement this line was closed into (undefined while pending) */
  settlementId?: string;
  status: LedgerStatus;
}

/** Live, not-yet-settled current cycle (computed from this month's washes). */
export interface CategoryBreakdownRow {
  category: string; // vehicle_class snapshot, 'saloon' when unrecorded
  washes: number;
  gross: number;
}

export interface PendingSettlement {
  period: string;
  periodStart: string; // ISO
  periodEnd: string; // ISO
  washes: number;
  gross: number;
  washsmartFee: number;
  adjustments: number;
  payable: number;
  settlementDate: string; // ISO — 5th of next month
  rate: number;
  /** Washes + gross by vehicle category (migration_055 statement). */
  byCategory?: CategoryBreakdownRow[];
}

export type PartnerLoginResult =
  | { ok: true; partner: Partner }
  | { ok: false; reason: "unknown-identity" | "wrong-password" };

export type RedeemFailure =
  | "bad-token"
  | "expired-token"
  | "unknown-subscription"
  | "inactive-subscription"
  | "no-washes-left"
  | "already-used"
  | "bad-code"
  | "code-locked"
  | "vehicle-required"
  /** Car added mid-cycle in a larger category; top-up/renewal due
   * before it can be washed (migration_055). */
  | "vehicle-pending"
  /** Car beyond the plan's car cap — only the first N registered
   * cars are covered (migration_058). */
  | "vehicle-not-covered";

export interface LocationRequest {
  id: string;
  email: string;
  area: string;
  createdAt: string;
}

export interface WaitlistSignup {
  id: string;
  name: string;
  email: string;
  area: string;
  ownsCar: boolean;
  howHeard: string | null;
  createdAt: string;
}

/* ---------------- pack liveness (derive, don't trust) ----------------
 * A subscription row past its renews_at is expired even if its stored
 * status still says 'active' — expiry is lazy (the redeem functions flip
 * the row when hit; untouched rows keep the stale status). Every read
 * that lists or counts packs must go through these helpers so screens
 * and totals never overstate live packs or credits (Mm, 2026-12-19). */

export function effectivePackStatus(
  status: string,
  renewsAt: string | null | undefined,
  now: number = Date.now()
): string {
  if (
    status === "active" &&
    renewsAt &&
    new Date(renewsAt).getTime() <= now
  ) {
    return "expired";
  }
  return status;
}

export function isLivePack(
  status: string,
  renewsAt: string | null | undefined,
  now: number = Date.now()
): boolean {
  return effectivePackStatus(status, renewsAt, now) === "active";
}
