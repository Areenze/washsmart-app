-- ============================================================================
-- ⛔ DO NOT RE-RUN — STALE BASELINE (m-17, migration_054 era, 2026-12-17)
-- ----------------------------------------------------------------------------
-- This is the ORIGINAL schema snapshot. The live database is defined
-- by supabase/migration_003.sql … migration_054.sql (plus rls.sql as
-- migration 002), NOT by this file; columns, policies and functions
-- have moved on in dozens of places since. Re-running it against the
-- live database would at best no-op on `create table if not exists`
-- and at worst resurrect superseded outline policies. Kept for
-- history / fresh-environment archaeology only. Known-dangerous
-- definitions were neutralised in place (settlement rates already
-- ₦1,700/₦2,000 per migration_047; terms_accepted_at no longer
-- defaults to now() per m-10/migration_054), but that does NOT make
-- the file safe to re-run.
-- ============================================================================
-- WashSMART production Postgres schema (Supabase)
-- ----------------------------------------------------------------------------
-- This is the production target for the demo data layer in lib/db/.
-- The demo store (lib/db/store.ts) uses the same entity names, field names and
-- relationships so the frontend can be ported to Supabase with minimal changes:
--   PartnerApplication -> partner_applications
--   Partner            -> partners
--   Profile            -> profiles (1:1 with auth.users)
--   Vehicle            -> vehicles
--   Plan               -> plans
--   Subscription       -> subscriptions
--   WashTransaction    -> wash_transactions
--   Payment            -> payments
--   Settlement         -> settlements
--   LedgerEntry        -> ledger_entries
-- Run this in the Supabase SQL editor. Auth uses Supabase Auth (email);
-- RLS policies below are outlines — tighten them before launch.
-- ============================================================================

-- ---------- lookup: subscription plans ----------
create table if not exists plans (
  id          text primary key,          -- 'basic' | 'standard' | 'premium'
  name        text not null,
  amount      integer not null,          -- naira (no kobo)
  washes      integer not null,          -- washes per month
  popular     boolean not null default false,
  -- tier perks (migration_037, decided 2026-11-19)
  car_limit        integer not null default 1,   -- registered cars covered
  referral_bonus   integer not null default 1,   -- washes the referrer earns
  grace_days       integer not null default 0,   -- post-expiry rollover grace
  priority_support boolean not null default false,
  guest_wash       boolean not null default false, -- gift 1 wash per cycle
  extras_per_cycle integer not null default 0,   -- extras sessions (migration_038)
  created_at  timestamptz not null default now()
);

-- ---------- partner applications (join funnel) ----------
create table if not exists partner_applications (
  ref               text primary key,    -- WS-2026-XXXX
  status            text not null default 'pending'
                    check (status in ('pending','approved','rejected','suspended')),
  submitted_at      timestamptz not null default now(),
  terms_accepted_at timestamptz,  -- partner-terms acceptance stamp; NO default (m-10/migration_054: stamped only by explicit checkbox action)

  -- business information
  car_wash_name     text not null,
  owner_name        text not null,
  phone             text not null,
  whatsapp          text,
  email             text not null,

  -- location
  address           text not null,
  area              text not null,
  lga               text not null,
  state             text not null default 'Lagos',
  gps               text,                -- "lat,lng"

  -- operations
  opening_hours     text,
  wash_bays         integer,
  daily_capacity    integer,
  years_operating   integer,
  staff_count       integer,

  -- services
  services          text[] not null default '{}',
  other_service     text,

  -- verification photos (Supabase Storage paths)
  business_photos   text[] not null default '{}',
  location_photos   text[] not null default '{}',

  reviewed_by       uuid,                -- admin user
  reviewed_at       timestamptz,

  -- field-agent program (Phase 1): optional referral code entered by applicant
  agent_code        text,

  -- optional CAC registration (migration_030): 'BN' | 'RC' + number
  cac_type          text,
  cac_number        text,

  created_at        timestamptz not null default now()
);
create index if not exists idx_applications_status on partner_applications (status);

-- ---------- field agents (Phase 2) ----------
-- Created by admins in /admin/agents; code auto-issued as AGT-001…
-- The admin creates the auth user in the Supabase dashboard and links it:
--   update agents set user_id = '<auth-user-uuid>', email = '<email>'
--   where code = 'AGT-001';
-- Agents sign in at /agent with agent code + password.
create table if not exists agents (
  id          uuid primary key default gen_random_uuid(),
  code        text not null unique
              default ('AGT-' || lpad(nextval('agent_code_seq')::text, 3, '0')),
  name        text not null,
  phone       text not null,
  email       text,
  user_id     uuid,
  status      text not null default 'active'
              check (status in ('active','inactive')),
  created_at  timestamptz not null default now(),
  created_by  uuid
);

-- ---------- approved partners ----------
create table if not exists partners (
  id              text primary key,
  application_ref text references partner_applications (ref),
  name            text not null,
  owner_name      text not null,
  phone           text not null,
  whatsapp        text,
  email           text not null,
  -- Partner App login: Partner ID is the username (issued at approval).
  -- Production uses Supabase Auth; never store plain-text passwords.
  partner_id      text not null unique,  -- e.g. 'WS-2026-XXXX'
  -- NOTE: partners.password_hash was dropped in migration_063
  -- (dead column, never used; Supabase Auth holds credentials).
  -- Do not re-add it to this baseline.
  -- commercial terms: ₦ payout per verified wash, by vehicle class
  -- (migration_047; settlement_rate is the legacy flat column)
  settlement_rate integer not null default 1700,
  settlement_rate_saloon integer not null default 1700,
  settlement_rate_suv    integer not null default 2000,
  bank_name       text,
  bank_account_last4 text,
  address         text not null,
  area            text not null,
  lga             text not null,
  state           text not null default 'Lagos',
  gps             text,
  hours           text,
  services        text[] not null default '{}',
  bays            integer not null default 1,
  daily_capacity  integer,
  years_operating integer,
  staff_count     integer,
  -- optional CAC registration copied from the application (migration_030)
  cac_type        text,
  cac_number      text,
  -- Termii OTP phone verification (migration_032)
  phone_verified  boolean not null default false,
  phone_verified_at timestamptz,
  rating          numeric(2,1) not null default 5.0,
  reviews         integer not null default 0,
  open_now        boolean not null default true,
  status          text not null default 'approved'
                  check (status in ('pending','approved','rejected','suspended')),
  approved_at     timestamptz,
  created_at      timestamptz not null default now()
);
create index if not exists idx_partners_status on partners (status);
create index if not exists idx_partners_area on partners (area);

-- ---------- subscriber profiles (1:1 with auth.users) ----------
create table if not exists profiles (
  id          uuid primary key references auth.users (id) on delete cascade,
  name        text not null,
  email       text not null unique,      -- unique => duplicate-email blocking
  phone       text not null,
  terms_accepted_at timestamptz,         -- migration_033: signup acceptance stamp
  created_at  timestamptz not null default now()
);

-- ---------- vehicles ----------
create table if not exists vehicles (
  id          uuid primary key default gen_random_uuid(),
  owner_id    uuid not null references profiles (id) on delete cascade,
  label       text not null,             -- e.g. "Toyota Camry"
  plate       text,
  color       text,
  body_class  text not null default 'saloon'
              check (body_class in ('saloon', 'suv')), -- migration_047
  created_at  timestamptz not null default now()
);
create index if not exists idx_vehicles_owner on vehicles (owner_id);

-- Append-only log of vehicle additions (migration_049) — the swap
-- budget counts inserts per pack cycle, including cars later deleted.
create table if not exists vehicle_additions (
  id         uuid primary key default gen_random_uuid(),
  owner_id   uuid not null references profiles (id) on delete cascade,
  vehicle_id uuid,
  created_at timestamptz not null default now()
);

-- One plate = one account (migration_050), compared normalised.
create or replace function normalize_plate(p text)
returns text language sql immutable as $$
  select upper(regexp_replace(coalesce(p, ''), '[^A-Za-z0-9]', '', 'g'));
$$;
create unique index if not exists vehicles_plate_unique
  on vehicles ((normalize_plate(plate)))
  where plate is not null and normalize_plate(plate) <> '';

-- ---------- subscriptions ----------
create table if not exists subscriptions (
  id                uuid primary key default gen_random_uuid(),
  owner_id          uuid not null references profiles (id) on delete cascade,
  plan_id           text not null references plans (id),
  plan_name         text not null,
  amount            integer not null,
  washes_total      integer not null,
  washes_remaining  integer not null check (washes_remaining >= 0),
  status            text not null default 'active'
                    check (status in ('active','expired','cancelled')),
  started_at        timestamptz not null default now(),
  renews_at         timestamptz not null,
  created_at        timestamptz not null default now()
);
create index if not exists idx_subscriptions_owner on subscriptions (owner_id);

-- ---------- wash transactions (one row per redeemed wash) ----------
create table if not exists wash_transactions (
  id              uuid primary key default gen_random_uuid(),
  subscription_id uuid not null references subscriptions (id),
  subscriber_id   uuid not null references profiles (id),
  partner_id      text not null references partners (id),
  token_hash      text not null unique,  -- sha256 of the redeemed QR token
  type            text not null,         -- e.g. "Standard Wash"
  extras          boolean not null default false, -- Premium Plus extras session (migration_038)
  payout          integer not null,      -- partner payout (₦), snapshotted at the class rate (migration_047)
  vehicle_id      uuid references vehicles (id) on delete set null, -- migration_047
  vehicle_class   text,                  -- 'saloon' | 'suv' snapshot (migration_047)
  redeemed_at     timestamptz not null default now()
);
create index if not exists idx_wash_partner on wash_transactions (partner_id);
create index if not exists idx_wash_sub on wash_transactions (subscription_id);
create index if not exists idx_wash_redeemed on wash_transactions (redeemed_at desc);

-- ---------- payments ----------
create table if not exists payments (
  id              uuid primary key default gen_random_uuid(),
  subscription_id uuid not null references subscriptions (id),
  owner_id        uuid not null references profiles (id),
  amount          integer not null,
  plan_name       text not null,
  method          text not null,         -- 'paystack'
  reference       text not null unique,  -- Paystack reference
  paid_at         timestamptz not null default now()
);

-- ---------- settlements (partner money flow) ----------
-- Partners are NOT paid per wash. Verified washes accrue as ledger entries;
-- each monthly settlement nets them (gross − commission ± adjustments) and
-- WashSMART pays the partner by bank transfer (Paystack). Paystack moves the
-- money; WashSMART decides the amount from verified washes + contract rate.
create table if not exists settlements (
  id              text primary key,      -- 'WS-SET-000184', also payout ref
  partner_id      text not null references partners (id),
  period          text not null,         -- 'September 2026'
  period_start    timestamptz not null,
  period_end      timestamptz not null,
  washes          integer not null,
  gross           integer not null,      -- washes × settlement_rate (₦)
  washsmart_fee   integer not null,      -- WashSMART commission (₦)
  adjustments     integer not null default 0, -- refunds/disputes (signed)
  payable         integer not null,      -- gross − fee + adjustments (₦)
  status          text not null default 'pending'
                  check (status in ('pending','approved','paid')),
  settlement_date timestamptz not null,  -- payout date (5th of next month)
  paid_at         timestamptz,
  bank_name       text,
  bank_last4      text,
  note            text,
  created_at      timestamptz not null default now()
);
create index if not exists idx_settlements_partner on settlements (partner_id);
create index if not exists idx_settlements_status on settlements (status);

-- ---------- ledger entries (audit trail behind every settlement) ----------
create table if not exists ledger_entries (
  id          uuid primary key default gen_random_uuid(),
  partner_id  text not null references partners (id),
  kind        text not null
              check (kind in ('wash_earning','washsmart_fee','adjustment','settlement_payout')),
  label       text not null,
  amount      integer not null,          -- signed ₦: + earning, − fee/payout
  ref         text not null,             -- wash_transactions.id or settlements.id
  status      text not null default 'pending_settlement'
              check (status in ('pending_settlement','settled','paid')),
  created_at  timestamptz not null default now()
);
create index if not exists idx_ledger_partner on ledger_entries (partner_id);
create index if not exists idx_ledger_ref on ledger_entries (ref);

-- ============================================================================
-- Row Level Security (outlines — enable RLS and tighten before launch)
-- ============================================================================
alter table profiles enable row level security;
alter table vehicles enable row level security;
alter table subscriptions enable row level security;
alter table wash_transactions enable row level security;
alter table payments enable row level security;
alter table partners enable row level security;
alter table partner_applications enable row level security;
alter table settlements enable row level security;
alter table ledger_entries enable row level security;

-- Subscribers read/write only their own rows
create policy "own profile" on profiles
  for all using (auth.uid() = id) with check (auth.uid() = id);
create policy "own vehicles" on vehicles
  for all using (auth.uid() = owner_id) with check (auth.uid() = owner_id);
create policy "own subscriptions" on subscriptions
  for all using (auth.uid() = owner_id) with check (auth.uid() = owner_id);
create policy "own payments" on payments
  for select using (auth.uid() = owner_id);

-- Approved partners are publicly readable (user app partner finder)
create policy "approved partners readable" on partners
  for select using (status = 'approved');

-- Wash transactions: subscriber sees own; partner staff see their shop's
create policy "own washes" on wash_transactions
  for select using (auth.uid() = subscriber_id);

-- Settlements & ledger: partner staff read their own shop's rows
create policy "own settlements" on settlements
  for select using (partner_id = current_setting('app.partner_id', true));
create policy "own ledger" on ledger_entries
  for select using (partner_id = current_setting('app.partner_id', true));

-- Admins (service_role / custom claim) manage applications & partners.
-- TODO: add is_admin() helper checking a staff table or JWT claim.

-- ============================================================================
-- Seed: plans (₦10,000/4 · ₦15,000/6 · ₦20,000/8 — flat ₦2,500/wash, 2026-10-29)
-- ============================================================================
insert into plans (id, name, amount, washes, popular, car_limit, referral_bonus, grace_days, priority_support, guest_wash, extras_per_cycle) values
  ('basic',    'Basic',    10000, 4, false, 1, 1, 0, false, false, 0),
  ('standard', 'Standard', 15000, 6, true,  2, 1, 0, true,  false, 0),
  ('premium',  'Premium',  20000, 8, false, 3, 2, 3, true,  true,  0),
  ('premium_plus', 'Premium Plus', 25000, 8, false, 4, 2, 5, true, true, 1),  -- migration_038
  ('gift',     'Gift Wash',    0, 1, false, 1, 1, 0, false, false, 0)  -- internal, never sold (migration_037)
on conflict (id) do nothing;
