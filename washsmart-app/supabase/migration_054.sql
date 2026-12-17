-- ============ migration_054: QA minors, SQL/DB subset (2026-12-17) ====
-- Fixes from qa-bug-sweep-2026-12-09.md §4: m-6, m-7 (SQL half), m-10,
-- m-12, m-13 (DB backstop), m-14, m-20, m-22, m-25 (DB half), m-32,
-- m-33, m-34 (documented), m-37. (m-17 is handled by editing the stale
-- baseline files rls.sql / schema.sql / migration_045.sql headers; it
-- has no live-DB component and does not appear below.)
--
-- Requires migrations up to 053 (053 already run in production: login
-- lookup RPCs are service-role only, normalize_ng_phone knows the
-- 10-digit form, enforce_vehicle_cap anchors the swap window at
-- renews_at - 30 days). Current function bodies copied from their
-- LATEST definitions: topup_subscription_for + wash_is_paid from 052
-- (not 037/051), issue_wash_token from 035, issue_wash_token_with_code
-- from 040, staff_my_washes_today from 043, caller_staff from 042,
-- partner/agent lookups from 028/026, plate_registered_elsewhere from
-- 050, enforce_vehicle_cap from 053.
--
-- ORDER vs app code:
--   * Safe to run before or after the current app code for m-6, m-7,
--     m-12, m-14, m-20, m-22, m-32, m-33, m-37 (extra return columns
--     in m-14 are additive; the client maps named fields).
--   * m-10: run AFTER (or with) the wizard Terms-checkbox code, else
--     applications submitted in between truthfully carry
--     terms_accepted_at = null.
--   * m-13 / m-25: DB halves only. pin_fingerprint stays null and
--     vehicles.removed_at stays null until the API/lib code populates
--     them; both are inert until then (see their sections for the
--     exact code obligations).
-- Idempotent where feasible: safe to re-run (m-22 indexes and m-37
-- constraints self-skip / warn instead of hard-failing).

-- ---------- m-6: minting supersedes prior unused tokens -------------
-- Each dashboard load / scan mount / 5-min rotation minted a fresh
-- token while prior unused ones stayed redeemable until their own
-- expiry — several live bearer tokens per subscriber at once. On mint,
-- prior unused, unexpired tokens for the SAME subscription are now
-- superseded: expires_at is pulled back to now() (so the existing
-- redeem/inspect RPCs in migration_047 refuse them as 'token expired'
-- with no changes needed there), code_hash is cleared (frees the
-- 6-digit value), and superseded_at records why. The subscription row
-- is locked FOR UPDATE so two concurrent mints serialise instead of
-- both superseding-then-inserting two live tokens.
alter table public.wash_tokens
  add column if not exists superseded_at timestamptz;
comment on column public.wash_tokens.superseded_at is
  'm-6 (migration_054): set when a newer token for the same subscription superseded this unused token; expires_at is pulled back to the same instant.';

create or replace function public.issue_wash_token(
  p_subscription_id uuid,
  p_token_hash      text,
  p_ttl_seconds     int default 300
)
returns table (expires_at timestamptz)
language plpgsql security definer set search_path = public as $$
declare
  v_sub subscriptions%rowtype;
  v_exp timestamptz := now() + (least(greatest(coalesce(p_ttl_seconds, 300), 30), 300) || ' seconds')::interval;
begin
  select * into v_sub from subscriptions
   where id = p_subscription_id
   for update;
  if not found or v_sub.owner_id is distinct from auth.uid() then
    raise exception 'subscription not found';
  end if;
  if v_sub.status <> 'active' or v_sub.washes_remaining <= 0 then
    raise exception 'no washes remaining';
  end if;
  if v_sub.renews_at < now() then
    update subscriptions
       set status = 'expired', washes_remaining = 0
     where id = v_sub.id;
    return;
  end if;
  -- m-6: supersede prior unused tokens for this subscription.
  update wash_tokens wt
     set superseded_at = now(),
         expires_at    = least(wt.expires_at, now()),
         code_hash     = null
   where wt.subscription_id = p_subscription_id
     and wt.token_hash <> p_token_hash
     and wt.used_at is null
     and wt.superseded_at is null
     and wt.expires_at > now();
  insert into wash_tokens (token_hash, subscription_id, subscriber_id, expires_at)
  values (p_token_hash, p_subscription_id, v_sub.owner_id, v_exp)
  on conflict (token_hash) do nothing;
  return query select v_exp;
end;
$$;
-- m-33 grant posture applied here too (client-called by subscribers).
revoke all on function public.issue_wash_token(uuid, text, int)
  from public, anon;
grant execute on function public.issue_wash_token(uuid, text, int)
  to authenticated, service_role;

create or replace function public.issue_wash_token_with_code(
  p_subscription_id uuid,
  p_token_hash      text,
  p_code_hash       text,
  p_ttl_seconds     int default 300
)
returns table (expires_at timestamptz)
language plpgsql security definer set search_path = public as $$
declare
  v_sub subscriptions%rowtype;
  v_exp timestamptz := now() + (least(greatest(coalesce(p_ttl_seconds, 300), 30), 300) || ' seconds')::interval;
  v_inserted boolean := false;
begin
  select * into v_sub from subscriptions
   where id = p_subscription_id
   for update;
  if not found or v_sub.owner_id is distinct from auth.uid() then
    raise exception 'subscription not found';
  end if;
  if v_sub.status <> 'active' or v_sub.washes_remaining <= 0 then
    raise exception 'no washes remaining';
  end if;
  if v_sub.renews_at < now() then
    update subscriptions
       set status = 'expired', washes_remaining = 0
     where id = v_sub.id;
    return;
  end if;

  -- m-6: supersede prior unused tokens for this subscription (also
  -- releases their 6-digit codes before the collision check below).
  update wash_tokens wt
     set superseded_at = now(),
         expires_at    = least(wt.expires_at, now()),
         code_hash     = null
   where wt.subscription_id = p_subscription_id
     and wt.token_hash <> p_token_hash
     and wt.used_at is null
     and wt.superseded_at is null
     and wt.expires_at > now();

  -- Release code values whose tokens expired unused (migration_040;
  -- table aliased: bare `expires_at` collides with the output column).
  update wash_tokens wt
     set code_hash = null
   where wt.code_hash is not null
     and wt.used_at is null
     and wt.expires_at < now();

  if exists (select 1 from wash_tokens
              where code_hash = p_code_hash and used_at is null) then
    raise exception 'code collision';
  end if;

  begin
    insert into wash_tokens (token_hash, code_hash, subscription_id, subscriber_id, expires_at)
    values (p_token_hash, p_code_hash, p_subscription_id, v_sub.owner_id, v_exp);
    v_inserted := true;
  exception when unique_violation then
    raise exception 'code collision';
  end;

  if not v_inserted then
    raise exception 'code collision';
  end if;

  return query select v_exp;
end;
$$;
revoke all on function public.issue_wash_token_with_code(uuid, text, text, int)
  from public, anon;
grant execute on function public.issue_wash_token_with_code(uuid, text, text, int)
  to authenticated, service_role;

-- ---------- m-7: referral bonus from most recent PAID plan ----------
-- The reward tier used to require the referrer to hold a LIVE pack at
-- the referee's first purchase; a lapsed Premium referrer got the
-- 1-wash default instead of the tier's 2. Body is migration_052's
-- verbatim except the referrer-plan lookup: most recent paid plan
-- (paid_washes_total > 0, so 100%-off promo / demo mints don't set
-- the tier), live or lapsed, ordered deterministically.
-- NOTE (client half, not SQL): lib/db/store.ts getMyReferralBonus()
-- mirrors the old live-pack rule and must be updated to the same
-- most-recent-paid-plan rule or the referral card will under-advertise.
create or replace function public.topup_subscription_for(
  p_user_id      uuid,
  p_plan_id      text,
  p_method       text default 'card',
  p_reference    text default null,
  p_bonus_washes int  default 0
)
returns uuid
language plpgsql security definer set search_path = public as $$
declare
  v_plan       plans%rowtype;
  v_sub        subscriptions%rowtype;
  v_old        subscriptions%rowtype;
  v_old_plan   plans%rowtype;
  v_now        timestamptz := now();
  v_until      timestamptz := now() + interval '30 days';
  v_id         uuid;
  v_referrer   uuid;
  v_email      text;
  v_ref_row    uuid;
  v_ref_bonus  int := 1;
  v_ref_plan   text;
  v_paid       int;
begin
  select * into v_plan from plans where id = p_plan_id;
  if not found then raise exception 'unknown plan'; end if;
  if v_plan.id in ('referral', 'gift') then raise exception 'unknown plan'; end if;

  -- Washes bought with real money in THIS mint (A-M1).
  v_paid := case when p_method in ('promo', 'demo') then 0
                 else v_plan.washes end;

  select * into v_sub from subscriptions
   where owner_id = p_user_id
     and status = 'active'
     and renews_at > v_now
     and plan_id not in ('referral', 'gift')
   order by created_at desc
   limit 1
   for update;

  if found then
    update subscriptions
       set washes_total      = washes_total + v_plan.washes,
           washes_remaining  = washes_remaining + v_plan.washes,
           paid_washes_total = paid_washes_total + v_paid,
           plan_id           = v_plan.id,
           plan_name         = v_plan.name,
           amount            = v_plan.amount,
           renews_at         = v_until
     where id = v_sub.id;
    v_id := v_sub.id;
  else
    select * into v_old from subscriptions
     where owner_id = p_user_id
       and status in ('active', 'expired')
       and renews_at <= v_now
       and washes_remaining > 0
       and plan_id not in ('referral', 'gift')
     order by renews_at desc
     limit 1
     for update;

    if found then
      select * into v_old_plan from plans where id = v_old.plan_id;
      if found and v_old.renews_at + make_interval(days => v_old_plan.grace_days) > v_now then
        update subscriptions
           set washes_total      = washes_remaining + v_plan.washes,
               washes_remaining  = washes_remaining + v_plan.washes,
               paid_washes_total = least(coalesce(v_old.paid_washes_total, 0),
                                         v_old.washes_remaining) + v_paid,
               plan_id           = v_plan.id,
               plan_name         = v_plan.name,
               amount            = v_plan.amount,
               status            = 'active',
               started_at        = v_now,
               renews_at         = v_until
         where id = v_old.id;
        v_id := v_old.id;
      end if;
    end if;

    if v_id is null then
      insert into subscriptions
        (owner_id, plan_id, plan_name, amount,
         washes_total, washes_remaining, paid_washes_total,
         status, started_at, renews_at)
      values
        (p_user_id, v_plan.id, v_plan.name, v_plan.amount,
         v_plan.washes, v_plan.washes, v_paid,
         'active', v_now, v_until)
      returning id into v_id;
    end if;
  end if;

  if coalesce(p_bonus_washes, 0) > 0 then
    update subscriptions
       set washes_total     = washes_total + p_bonus_washes,
           washes_remaining = washes_remaining + p_bonus_washes
     where id = v_id;
  end if;

  insert into payments
    (subscription_id, owner_id, amount, plan_name, method, reference)
  values
    (v_id, p_user_id, v_plan.amount, v_plan.name, p_method,
     coalesce(p_reference, 'WS-PAY-' || gen_random_uuid()::text));

  -- ---- refer-a-friend reward (first paid purchase only) ----
  select referred_by, email into v_referrer, v_email
    from profiles where id = p_user_id;
  if v_referrer is not null and v_referrer <> p_user_id then
    insert into referrals
      (referrer_id, referee_id, referee_email, status, rewarded_at)
    values
      (v_referrer, p_user_id, coalesce(v_email, ''), 'rewarded', v_now)
    on conflict (referee_id) do nothing
    returning id into v_ref_row;
    if v_ref_row is not null then
      -- m-7: tier from the referrer's most recent PAID plan, whether
      -- or not that pack is still live. paid_washes_total > 0 excludes
      -- referral/gift rows (already filtered) and 100%-off promo /
      -- demo mints, which never paid for a tier.
      select s.plan_id into v_ref_plan from subscriptions s
       where s.owner_id = v_referrer
         and s.plan_id not in ('referral', 'gift')
         and coalesce(s.paid_washes_total, 0) > 0
       order by s.renews_at desc, s.created_at desc, s.id desc
       limit 1;
      if v_ref_plan is not null then
        select referral_bonus into v_ref_bonus from plans where id = v_ref_plan;
      end if;
      insert into subscriptions
        (owner_id, plan_id, plan_name, amount,
         washes_total, washes_remaining, paid_washes_total,
         status, started_at, renews_at)
      values
        (v_referrer, 'referral', 'Referral Bonus', 0,
         coalesce(v_ref_bonus, 1), coalesce(v_ref_bonus, 1), 0,
         'active', v_now, v_now + interval '30 days');
    end if;
  end if;

  return v_id;
end;
$$;
revoke all on function public.topup_subscription_for(uuid, text, text, text, int)
  from public, anon, authenticated;
grant execute on function public.topup_subscription_for(uuid, text, text, text, int)
  to service_role;

-- ---------- m-10: terms stamp only from an explicit action ---------
-- migration_034 defaulted terms_accepted_at to now(), so the stamp
-- proved only that a row was inserted. Drop the default: the wizard's
-- explicit Terms checkbox (app code, separate change) must send the
-- timestamp; direct inserts without it now truthfully store null.
alter table public.partner_applications
  alter column terms_accepted_at drop default;
comment on column public.partner_applications.terms_accepted_at is
  'm-10 (migration_054): stamped ONLY by the applicant''s explicit Terms-checkbox action in the wizard; no DB default. Null = no recorded acceptance.';

-- ---------- m-12: partner identity lookup, deterministic + suspended
-- Was: status='approved' only, limit 1, no ORDER BY — duplicate
-- phones resolved arbitrarily, and a suspended partner (who keeps
-- read access by decision) got "we don't recognise that" on sign-in
-- and forgot-password. Now: approved AND suspended resolve (redeem /
-- staff-login / directory still require 'approved' in their own
-- checks, so suspension still stops trading), and ordering is
-- deterministic: exact Partner ID beats email beats phone (a shared
-- phone can never shadow an exact identifier), approved beats
-- suspended, then earliest-created, then id.
-- migration_053 posture preserved: service-role only (the
-- /api/auth/identity route resolves server-side; no browser client
-- may call this). CREATE OR REPLACE preserves grants; the revoke /
-- grant below re-asserts 053 explicitly.
create or replace function public.partner_login_lookup_identity(p_identity text)
returns table (id text, email text, name text)
language sql security definer set search_path = public as $$
  select p.id, p.email, p.name
    from partners p
   where p.status in ('approved', 'suspended')
     and (
       upper(p.partner_id) = upper(p_identity)
       or lower(p.email) = lower(p_identity)
       or public.normalize_ng_phone(p.phone) = public.normalize_ng_phone(p_identity)
     )
   order by
     case
       when upper(p.partner_id) = upper(p_identity) then 0
       when lower(p.email) = lower(p_identity) then 1
       else 2
     end,
     case when p.status = 'approved' then 0 else 1 end,
     p.created_at asc,
     p.id asc
   limit 1;
$$;
revoke all on function public.partner_login_lookup_identity(text)
  from public, anon, authenticated;
grant execute on function public.partner_login_lookup_identity(text)
  to service_role;

-- Adjacent (same ambiguity class): subscriber lookup gets the same
-- deterministic ordering — exact email beats phone. Service-role
-- only, per migration_053.
create or replace function public.subscriber_login_lookup_identity(p_identity text)
returns table (id uuid, email text)
language sql security definer set search_path = public as $$
  select p.id, p.email
    from profiles p
   where lower(p.email) = lower(p_identity)
      or public.normalize_ng_phone(p.phone) = public.normalize_ng_phone(p_identity)
   order by
     case when lower(p.email) = lower(p_identity) then 0 else 1 end,
     p.created_at asc,
     p.id asc
   limit 1;
$$;
revoke all on function public.subscriber_login_lookup_identity(text)
  from public, anon, authenticated;
grant execute on function public.subscriber_login_lookup_identity(text)
  to service_role;

-- ---------- m-22 (lookup half): agent identity, deterministic -------
-- Exact code beats email beats phone; earliest-created wins ties.
-- The unique indexes below make ties impossible going forward, but
-- ordering keeps resolution deterministic even if an index was
-- skipped due to pre-existing duplicates. Service-role only (053).
create or replace function public.agent_login_lookup_identity(p_identity text)
returns table (id uuid, email text, name text)
language sql security definer set search_path = public as $$
  select a.id, a.email, a.name
    from agents a
   where a.status = 'active'
     and a.user_id is not null
     and (
       upper(a.code) = upper(p_identity)
       or lower(a.email) = lower(p_identity)
       or public.normalize_ng_phone(a.phone) = public.normalize_ng_phone(p_identity)
     )
   order by
     case
       when upper(a.code) = upper(p_identity) then 0
       when lower(a.email) = lower(p_identity) then 1
       else 2
     end,
     a.created_at asc,
     a.id asc
   limit 1;
$$;
revoke all on function public.agent_login_lookup_identity(text)
  from public, anon, authenticated;
grant execute on function public.agent_login_lookup_identity(text)
  to service_role;

-- ---------- m-14: staff_my_washes_today across all the user's shops -
-- Was: pick ONE arbitrary active staff row (limit 1, no order) — an
-- attendant working at two partners saw one shop's washes,
-- non-deterministically. SQL cannot know which partner the stored
-- client session picked, so return today's washes across ALL of the
-- user's active staff rows, each labelled with partner_id +
-- partner_name (additive columns; existing client field mapping is
-- unaffected, and a future client can filter/group by partner).
-- DROP + CREATE: adding return columns changes the return type.
drop function if exists public.staff_my_washes_today();
create function public.staff_my_washes_today()
returns table (
  wash_id         uuid,
  type            text,
  redeemed_at     timestamptz,
  subscriber_name text,
  partner_id      text,
  partner_name    text
)
language plpgsql security definer set search_path = public as $$
begin
  if not exists (
    select 1 from partner_staff
     where user_id = auth.uid() and active
  ) then
    raise exception 'attendants only';
  end if;

  return query
    select w.id, w.type, w.redeemed_at,
           coalesce(nullif(p.name, ''), 'Subscriber'),
           ps.partner_id,
           ptn.name
      from wash_transactions w
      join partner_staff ps
        on ps.id = w.scanned_by_staff_id
       and ps.user_id = auth.uid()
       and ps.active
      join partners ptn on ptn.id = ps.partner_id
      left join profiles p on p.id = w.subscriber_id
     where (w.redeemed_at at time zone 'Africa/Lagos')::date
           = (now() at time zone 'Africa/Lagos')::date
     order by w.redeemed_at desc, w.id desc;
end;
$$;
revoke all on function public.staff_my_washes_today() from public, anon;
grant execute on function public.staff_my_washes_today()
  to authenticated, service_role;

-- ---------- m-20: extras-carrying paid washes count for commission -
-- migration_052's wash_is_paid excluded extras=true washes entirely,
-- so a Premium Plus paid wash carrying the extras session earned the
-- agent nothing and did not advance the tranches — contradicting the
-- locked "paid verified washes only" definition (an extras session
-- upgrades an ordinary paid wash; it is not a separate free wash).
-- Removing both extras filters: the wash counts, and it consumes one
-- of the subscription's paid_washes_total slots in redemption order
-- (so a later promo-bonus wash cannot take its paid slot). Referral/
-- gift packs and ₦0 promo/demo packs (paid_washes_total = 0) remain
-- excluded. agent_referrals / admin_agent_overview (052) call this
-- helper and need no change.
create or replace function public.wash_is_paid(p_wash_id uuid)
returns boolean
language sql stable security definer set search_path = public as $$
  select coalesce((
    select s.plan_id not in ('referral', 'gift')
       and (select count(*)
              from public.wash_transactions w2
             where w2.subscription_id = w.subscription_id
               and (w2.redeemed_at < w.redeemed_at
                 or (w2.redeemed_at = w.redeemed_at and w2.id <= w.id)))
           <= s.paid_washes_total
    from public.wash_transactions w
    join public.subscriptions s on s.id = w.subscription_id
   where w.id = p_wash_id
  ), false);
$$;
revoke all on function public.wash_is_paid(uuid) from public, anon;
grant execute on function public.wash_is_paid(uuid) to authenticated, service_role;

-- ---------- m-22 (index half): unique agent phone / email / user_id -
-- Phone compared normalised (0803… = +234803… = 803…), email
-- lower-cased + trimmed, user_id exact; partial so unlinked agents
-- (null email/user_id) and blank phones never collide.
-- Each index is guarded: if duplicates already exist, that index is
-- SKIPPED with a WARNING rather than aborting the whole migration —
-- clean the duplicates and re-run this file to create it. (A skipped
-- index means phone/email login stays merely deterministic via the
-- ORDER BY above until cleaned.)
do $$
begin
  if exists (
    select 1 from public.agents
     where public.normalize_ng_phone(phone) is not null
     group by public.normalize_ng_phone(phone)
    having count(*) > 1
  ) then
    raise warning 'm-22: duplicate normalised agent phone(s) exist — agents_phone_norm_uidx NOT created; clean duplicates and re-run migration_054';
  else
    create unique index if not exists agents_phone_norm_uidx
      on public.agents ((public.normalize_ng_phone(phone)))
      where public.normalize_ng_phone(phone) is not null;
  end if;
end $$;

do $$
begin
  if exists (
    select 1 from public.agents
     where email is not null and btrim(email) <> ''
     group by lower(btrim(email))
    having count(*) > 1
  ) then
    raise warning 'm-22: duplicate agent email(s) exist — agents_email_norm_uidx NOT created; clean duplicates and re-run migration_054';
  else
    create unique index if not exists agents_email_norm_uidx
      on public.agents ((lower(btrim(email))))
      where email is not null and btrim(email) <> '';
  end if;
end $$;

do $$
begin
  if exists (
    select 1 from public.agents
     where user_id is not null
     group by user_id
    having count(*) > 1
  ) then
    raise warning 'm-22: duplicate agent user_id(s) exist — agents_user_id_uidx NOT created; clean duplicates and re-run migration_054';
  else
    create unique index if not exists agents_user_id_uidx
      on public.agents (user_id)
      where user_id is not null;
  end if;
end $$;

-- ---------- m-25: vehicles soft-delete (DB half) --------------------
-- Hard-deleting a vehicle nulls wash_transactions.vehicle_id
-- (ON DELETE SET NULL, migration_047), breaking the "snapshots
-- untouched" promise for traceability. Add removed_at so code can
-- soft-delete instead; the FK stays as-is (a future hard purge would
-- still set null rather than cascade-delete wash history).
-- INERT until code switches: nothing sets removed_at yet. The SQL
-- adjustments below are all no-ops while removed_at is null, and are
-- the minimum needed so soft-delete, once coded, frees the plate and
-- the car-cap slot. Code obligations before switching deletes to
-- soft-deletes (see report): filter removed_at is null in
-- getVehicles / saveVehicles / admin vehicle lists + counts, AND
-- update inspect_wash_token / inspect_wash_code / redeem_wash /
-- redeem_wash_by_code (migration_047) vehicle selection — those are
-- deliberately NOT redefined here to avoid copying ~400 lines for an
-- inert column; they must land in the same release as the code
-- switch, before it.
alter table public.vehicles
  add column if not exists removed_at timestamptz;
comment on column public.vehicles.removed_at is
  'm-25 (migration_054): soft-delete stamp. Null = registered car. Removed cars keep wash_transactions.vehicle_id traceability; plate + cap slot are freed.';
create index if not exists idx_vehicles_owner_live
  on public.vehicles (owner_id)
  where removed_at is null;

-- Plate uniqueness applies to live cars only, so removing a car frees
-- its plate for the next owner (migration_050 rule preserved).
drop index if exists public.vehicles_plate_unique;
create unique index vehicles_plate_unique
  on public.vehicles ((public.normalize_plate(plate)))
  where plate is not null
    and public.normalize_plate(plate) <> ''
    and removed_at is null;

-- Pre-check mirrors the index: removed cars don't hold plates.
create or replace function public.plate_registered_elsewhere(p_plate text)
returns boolean
language plpgsql security definer set search_path = public as $$
declare
  v_norm text := public.normalize_plate(p_plate);
begin
  if auth.uid() is null or v_norm = '' then
    return false;
  end if;
  return exists (
    select 1 from vehicles
     where owner_id <> auth.uid()
       and removed_at is null
       and plate is not null
       and public.normalize_plate(plate) = v_norm
  );
end;
$$;
revoke all on function public.plate_registered_elsewhere(text) from public, anon;
grant execute on function public.plate_registered_elsewhere(text) to authenticated;

-- Car cap counts live cars only (body is migration_053's, with the
-- removed_at filter on the vehicle count).
create or replace function public.enforce_vehicle_cap()
returns trigger
language plpgsql security definer set search_path = public as $$
declare
  v_cap      int;
  v_count    int;
  v_start    timestamptz;
  v_end      timestamptz;
  v_used     int;
  c_swaps    constant int := 2; -- Mm: 2 swaps per cycle
begin
  select p.car_limit,
         greatest(s.created_at, s.renews_at - interval '30 days'),
         s.renews_at
    into v_cap, v_start, v_end
    from subscriptions s
    join plans p on p.id = s.plan_id
   where s.owner_id = new.owner_id
     and s.status = 'active'
     and s.renews_at > now()
     and s.plan_id not in ('referral', 'gift')
   order by s.created_at desc
   limit 1;
  v_cap := coalesce(v_cap, 4);
  select count(*) into v_count
    from vehicles
   where owner_id = new.owner_id
     and removed_at is null;
  if v_count >= v_cap then
    raise exception 'CAR_LIMIT: your current plan covers up to % registered car(s).', v_cap;
  end if;
  if v_start is not null then
    select count(*) into v_used
      from vehicle_additions
     where owner_id = new.owner_id
       and created_at >= v_start
       and created_at < v_end;
    if v_used >= v_cap + c_swaps then
      raise exception
        'SWAP_LIMIT: you have used your % car changes for this cycle. Changes reset when your pack renews.',
        c_swaps;
    end if;
  end if;
  return new;
end;
$$;

-- ---------- m-13: PIN-fingerprint backstop (DB half) ----------------
-- Attendant PIN uniqueness per partner was check-then-insert in the
-- API with no DB backstop (impossible on salted scrypt hashes): two
-- concurrent creates with the same PIN could both land, and sign-in
-- then stamps the second attendant's washes with the first's name.
-- pin_fingerprint + a partial unique index is the backstop — INERT
-- until the staff API populates it. API obligations:
--   * populate on create + reset-pin with a KEYED HMAC of the PIN
--     (server secret; e.g. HMAC-SHA256(secret, partner_id || ':' ||
--     pin)) — NEVER a plain hash: a 4–6 digit PIN space is trivially
--     brute-forced from an unkeyed fingerprint if it ever leaks.
--   * handle the unique-violation on create / reset-pin / reactivate
--     (reactivating after another active attendant took the PIN will
--     now fail at the DB; surface "PIN already in use" instead of 500).
-- Included now (rather than skipped) so the column + index exist
-- before the API change and the API diff stays small; while the
-- column is null the partial index constrains nothing.
alter table public.partner_staff
  add column if not exists pin_fingerprint text;
comment on column public.partner_staff.pin_fingerprint is
  'm-13 (migration_054): KEYED HMAC of the PIN (server secret), populated by /api/partner/staff on create/reset. Never a plain hash of a 4-6 digit PIN. Null until the API populates it.';
create unique index if not exists partner_staff_pin_fingerprint_uidx
  on public.partner_staff (partner_id, pin_fingerprint)
  where active and pin_fingerprint is not null;

-- ---------- m-32: pin_hash never leaves the server ------------------
-- caller_staff() returned the full partner_staff row (pin_hash
-- included) and table-level SELECT let owner/staff read the column
-- directly. No app/SQL caller uses caller_staff today (grep-clean),
-- and the owner staff list selects id,name,phone,active,created_at;
-- session validation selects id; admin selects user_id. So:
--   1. caller_staff returns named columns only — no pin_hash, no
--      pin_fingerprint, no auth_email (synthetic login identity).
--      DROP + CREATE: return type changes from partner_staff row to
--      TABLE. Any future caller gets exactly these columns.
--   2. Table-level SELECT for authenticated is replaced with a
--      column grant excluding pin_hash / pin_fingerprint /
--      auth_email. (A column-level REVOKE alone would not subtract
--      from the existing table-level grant.) Service role keeps full
--      access — the staff API routes read pin_hash server-side only.
--      Client writes were already impossible (no write policies);
--      write grants are revoked explicitly for defence in depth.
drop function if exists public.caller_staff(text);
create function public.caller_staff(p_partner_id text)
returns table (
  id         uuid,
  partner_id text,
  name       text,
  phone      text,
  user_id    uuid,
  active     boolean,
  created_at timestamptz
)
language sql security definer set search_path = public stable as $$
  select ps.id, ps.partner_id, ps.name, ps.phone,
         ps.user_id, ps.active, ps.created_at
    from public.partner_staff ps
   where ps.partner_id = p_partner_id
     and ps.user_id = auth.uid()
     and ps.active
   order by ps.created_at asc, ps.id asc
   limit 1;
$$;
revoke all on function public.caller_staff(text) from public, anon;
grant execute on function public.caller_staff(text)
  to authenticated, service_role;

revoke select, insert, update, delete
  on public.partner_staff from public, anon, authenticated;
grant select (id, partner_id, name, phone, user_id, active, created_at)
  on public.partner_staff to authenticated;
grant all on public.partner_staff to service_role;

-- ---------- m-33: EXECUTE posture on DEFINER functions --------------
-- These relied on internal checks only, with Postgres' default
-- PUBLIC execute intact. Verified callers (app/ + lib/ grep):
--   approve_partner_application — no direct client call; invoked by
--     admin_approve_application (052, DEFINER). Grant authenticated
--     anyway (internal is_admin() check; zero outage risk).
--   admin_agent_overview, agent_referrals, agent_my_applications —
--     client RPCs from lib/db/agents.ts (signed-in admin/agent).
--   issue_wash_token — client RPC (lib/db/store.ts); also handled in
--     the m-6 section above, re-asserted here for completeness.
--   apply_referral_code, mint_referral_code — client RPCs
--     (lib/db/store.ts, signed-in subscriber).
-- All: revoke public/anon, grant authenticated (+ service_role).
revoke all on function public.approve_partner_application(text)
  from public, anon;
grant execute on function public.approve_partner_application(text)
  to authenticated, service_role;

revoke all on function public.admin_agent_overview() from public, anon;
grant execute on function public.admin_agent_overview()
  to authenticated, service_role;

revoke all on function public.agent_referrals() from public, anon;
grant execute on function public.agent_referrals()
  to authenticated, service_role;

revoke all on function public.agent_my_applications() from public, anon;
grant execute on function public.agent_my_applications()
  to authenticated, service_role;

revoke all on function public.apply_referral_code(text) from public, anon;
grant execute on function public.apply_referral_code(text)
  to authenticated, service_role;

revoke all on function public.mint_referral_code() from public, anon;
grant execute on function public.mint_referral_code()
  to authenticated, service_role;

-- ---------- m-34: is_email_registered — accepted trade-off ----------
-- Anon-callable boolean email-enumeration oracle BY DESIGN: login /
-- checkout UX already distinguishes registered vs unregistered, and
-- the function returns nothing beyond that boolean. Rate limiting is
-- not feasible in SQL; if this is ever tightened, the route is an
-- API-layer wrapper (per-IP limit, like /api/auth/identity) with the
-- anon grant below removed in the same change — app code must switch
-- to that route FIRST or login/checkout break. Until then the risk
-- is accepted and documented here + on the function. The PUBLIC
-- default grant is still revoked so the posture is explicit.
revoke all on function public.is_email_registered(text) from public;
grant execute on function public.is_email_registered(text)
  to anon, authenticated;
comment on function public.is_email_registered(text) is
  'm-34 accepted trade-off (migration_054): anon boolean email-registered check for login/checkout UX; enumeration risk accepted (UX already reveals the state). Rate limiting belongs in an API wrapper, not SQL.';

-- ---------- m-37: length caps on anon-insert surfaces ---------------
-- waitlist_signups / location_requests / page_views / client_errors
-- accept anon inserts with unbounded text. Caps are generous vs the
-- real client (analytics already slices path 200 / referrer 300 /
-- message 500 / stack 2000) so legit inserts never trip them; they
-- bound row size for table-flooding, they do not rate-limit (that
-- stays an edge/API concern). Added NOT VALID then validated: if
-- pre-existing spam rows violate a cap, validation warns and the
-- constraint stays NOT VALID — which still enforces every NEW insert
-- — instead of aborting the migration. Clean + re-run to validate.

do $$
begin
  if not exists (select 1 from pg_constraint
                  where conname = 'waitlist_signups_lengths'
                    and conrelid = 'public.waitlist_signups'::regclass) then
    alter table public.waitlist_signups
      add constraint waitlist_signups_lengths check (
        char_length(name) <= 200
        and char_length(email) <= 320
        and char_length(area) <= 200
        and (how_heard is null or char_length(how_heard) <= 200)
      ) not valid;
  end if;
  begin
    alter table public.waitlist_signups
      validate constraint waitlist_signups_lengths;
  exception when others then
    raise warning 'm-37: waitlist_signups_lengths left NOT VALID (existing rows violate it): %', sqlerrm;
  end;
end $$;

do $$
begin
  if not exists (select 1 from pg_constraint
                  where conname = 'location_requests_lengths'
                    and conrelid = 'public.location_requests'::regclass) then
    alter table public.location_requests
      add constraint location_requests_lengths check (
        char_length(email) <= 320
        and char_length(area) <= 200
      ) not valid;
  end if;
  begin
    alter table public.location_requests
      validate constraint location_requests_lengths;
  exception when others then
    raise warning 'm-37: location_requests_lengths left NOT VALID (existing rows violate it): %', sqlerrm;
  end;
end $$;

do $$
begin
  if not exists (select 1 from pg_constraint
                  where conname = 'page_views_lengths'
                    and conrelid = 'public.page_views'::regclass) then
    alter table public.page_views
      add constraint page_views_lengths check (
        char_length(session_id) <= 200
        and char_length(path) <= 500
        and (referrer is null or char_length(referrer) <= 1000)
      ) not valid;
  end if;
  begin
    alter table public.page_views
      validate constraint page_views_lengths;
  exception when others then
    raise warning 'm-37: page_views_lengths left NOT VALID (existing rows violate it): %', sqlerrm;
  end;
end $$;

do $$
begin
  if not exists (select 1 from pg_constraint
                  where conname = 'client_errors_lengths'
                    and conrelid = 'public.client_errors'::regclass) then
    alter table public.client_errors
      add constraint client_errors_lengths check (
        (session_id is null or char_length(session_id) <= 200)
        and (path is null or char_length(path) <= 500)
        and char_length(message) <= 2000
        and (stack is null or char_length(stack) <= 10000)
      ) not valid;
  end if;
  begin
    alter table public.client_errors
      validate constraint client_errors_lengths;
  exception when others then
    raise warning 'm-37: client_errors_lengths left NOT VALID (existing rows violate it): %', sqlerrm;
  end;
end $$;
