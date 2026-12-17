-- ============ migration_052: QA sweep fixes (2026-12-09) ============
-- Fixes from the pre-launch bug sweep (qa-bug-sweep-2026-12-09.md):
--   B1  payment_intents — the Paystack reference, buyer, plan, promo and
--       expected amount are persisted server-side BEFORE payment opens,
--       so the webhook / a returning user can finish activation without
--       the browser tab surviving.
--   B2  (app-side: verify checks the amount locked in the intent, never
--       a promo re-validated after the fact.)
--   A-M1 subscriptions.paid_washes_total — how many of a pack's washes
--       were actually paid for with real money. topup_subscription_for
--       maintains it; agent commission counts only the first
--       paid_washes_total non-extras redemptions per subscription, so
--       promo bonus washes and 100%-off promo packs earn no commission.
--   S-M1/S-M2 generate_settlement — one atomic, period-aware RPC:
--       advisory-locked per partner, claims the window's pending ledger
--       entries FOR UPDATE, stamps settlement_id, sequence-generated
--       settlement ID, audit row in the same transaction.
--   A-M3 transactional admin RPCs (bank change, suspend/reactivate,
--       approve, reject, grant/revoke admin) — mutation + audit row in
--       ONE transaction, written server-side. A money change can no
--       longer succeed without its audit record.
--   A-M2 agent_code normalised on insert (trigger) + backfilled.
--   W-M1 sanitize trigger: bank_verified can only be set by the
--       service role (the /api/applications/submit route, after it
--       re-resolves the account with Paystack server-side). Anon /
--       authenticated inserts always store bank_verified = false.

-- ---------- 1. payment_intents (B1) ----------
create table if not exists public.payment_intents (
  reference       text primary key,
  user_id         uuid not null references public.profiles (id) on delete cascade,
  plan_id         text not null,
  promo_code      text,
  promo_id        uuid,
  promo_kind      text,
  bonus_washes    int  not null default 0,
  expected_kobo   int  not null,
  status          text not null default 'initiated'
                  check (status in ('initiated', 'paid', 'activated', 'failed')),
  subscription_id uuid references public.subscriptions (id),
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now()
);
create index if not exists idx_payment_intents_user
  on public.payment_intents (user_id, created_at desc);
alter table public.payment_intents enable row level security;
-- No policies: service-role access only (API routes). Browsers never
-- read or write this table directly.

-- ---------- 2. subscriptions.paid_washes_total (A-M1) ----------
alter table public.subscriptions
  add column if not exists paid_washes_total int not null default 0;

-- Backfill: a pack's paid washes = its total washes minus promo bonus
-- washes granted onto it — and only when a real (non-promo, non-demo)
-- payment stands behind the subscription. Referral/gift packs stay 0.
update public.subscriptions s
   set paid_washes_total = greatest(0, s.washes_total - coalesce((
     select sum(pc.value)::int
       from public.promo_redemptions pr
       join public.payments pay on pay.id = pr.payment_id
       join public.promo_codes pc on pc.id = pr.promo_id
      where pay.subscription_id = s.id
        and pc.kind = 'bonus_washes'), 0))
 where s.plan_id not in ('referral', 'gift')
   and exists (
     select 1 from public.payments p
      where p.subscription_id = s.id
        and p.method not in ('promo', 'demo'));

-- ---------- 3. topup_subscription_for: maintain paid_washes_total ----------
-- Body is migration_037's, with paid_washes_total threaded through the
-- renewal / grace-revival / fresh-insert branches. Bonus washes never
-- count as paid; 'promo' and 'demo' mints contribute 0 paid washes.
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
      select s.plan_id into v_ref_plan from subscriptions s
       where s.owner_id = v_referrer
         and s.status = 'active' and s.renews_at > v_now
         and s.plan_id not in ('referral', 'gift')
       order by s.created_at desc limit 1;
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

-- ---------- 4. wash_is_paid + commission counting (A-M1) ----------
-- A wash counts toward agent commission only when it is one of the
-- subscription's paid washes: rank the subscription's non-extras
-- redemptions in redemption order; the first paid_washes_total are
-- paid, the rest are promo bonus washes (₦0 collected). Subscriptions
-- minted by 100%-off promos / demo have paid_washes_total = 0, so none
-- of their washes count. Referral/gift packs never count.
create or replace function public.wash_is_paid(p_wash_id uuid)
returns boolean
language sql stable security definer set search_path = public as $$
  select coalesce((
    select w.extras = false
       and s.plan_id not in ('referral', 'gift')
       and (select count(*)
              from public.wash_transactions w2
             where w2.subscription_id = w.subscription_id
               and w2.extras = false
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

-- agent_referrals / admin_agent_overview: migration_051 bodies with the
-- "paid verified wash" test replaced by wash_is_paid().
create or replace function public.agent_referrals()
returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_agent agents%rowtype;
begin
  select * into v_agent
    from agents
   where user_id = auth.uid()
     and status = 'active';
  if not found then
    raise exception 'not an agent';
  end if;

  return coalesce((
    select jsonb_agg(to_jsonb(x) order by (x.approved_at is null), x.approved_at desc nulls last)
    from (
      select
        p.partner_id as partner_id,
        p.name       as name,
        p.area       as area,
        p.status     as status,
        p.approved_at as approved_at,
        fw.first_wash_at as first_wash_at,
        coalesce(wc.washes_total, 0)  as washes_total,
        coalesce(wc.washes_90d, 0)    as washes_90d,
        coalesce(wc.washes_9mo, 0)    as washes_9mo,
        coalesce(wc.washes_trail, 0)  as washes_trail,
        least(30000,
          (case when coalesce(wc.washes_90d, 0) >= 60  then 2500 else 0 end) +
          (case when coalesce(wc.washes_9mo, 0) >= 120 then 2500 else 0 end) +
          coalesce(wc.washes_trail, 0) * 50
        )::int as earned_ngn
      from partners p
      join partner_applications pa on pa.ref = p.application_ref
      left join lateral (
        select min(w.redeemed_at) as first_wash_at
          from wash_transactions w
         where w.partner_id = p.id
           and public.wash_is_paid(w.id)
      ) fw on true
      left join lateral (
        select
          count(*) as washes_total,
          count(*) filter (where w.redeemed_at < fw.first_wash_at + interval '90 days') as washes_90d,
          count(*) filter (where w.redeemed_at < fw.first_wash_at + interval '9 months') as washes_9mo,
          count(*) filter (where w.redeemed_at < fw.first_wash_at + interval '6 months') as washes_trail
          from wash_transactions w
         where w.partner_id = p.id
           and public.wash_is_paid(w.id)
      ) wc on true
      where pa.agent_code = v_agent.code
    ) x
  ), '[]'::jsonb);
end;
$$;

create or replace function public.admin_agent_overview()
returns jsonb
language plpgsql security definer set search_path = public as $$
begin
  if not public.is_admin() then
    raise exception 'admin only';
  end if;

  return coalesce((
    select jsonb_agg(to_jsonb(x) order by x.created_at desc)
    from (
      select
        a.id        as id,
        a.code      as code,
        a.name      as name,
        a.phone     as phone,
        a.email     as email,
        a.status    as status,
        a.created_at as created_at,
        (a.user_id is not null) as linked,
        (select count(*) from partners p
          join partner_applications pa on pa.ref = p.application_ref
         where pa.agent_code = a.code) as partners_referred,
        (select count(*) from partners p
          join partner_applications pa on pa.ref = p.application_ref
         where pa.agent_code = a.code
           and p.status = 'approved') as partners_active,
        (select count(*) from wash_transactions w
          join partners p on p.id = w.partner_id
          join partner_applications pa on pa.ref = p.application_ref
         where pa.agent_code = a.code
           and public.wash_is_paid(w.id)) as washes_total,
        coalesce(pe.commission_earned, 0) as commission_earned
      from agents a
      left join lateral (
        select sum(least(30000,
          (case when wc.washes_90d >= 60  then 2500 else 0 end) +
          (case when wc.washes_9mo >= 120 then 2500 else 0 end) +
          wc.washes_trail * 50
        ))::int as commission_earned
        from partners p
        join partner_applications pa on pa.ref = p.application_ref
        join lateral (
          select min(w.redeemed_at) as first_wash_at
            from wash_transactions w
           where w.partner_id = p.id
             and public.wash_is_paid(w.id)
        ) fw on true
        join lateral (
          select
            count(*) filter (where w.redeemed_at < fw.first_wash_at + interval '90 days') as washes_90d,
            count(*) filter (where w.redeemed_at < fw.first_wash_at + interval '9 months') as washes_9mo,
            count(*) filter (where w.redeemed_at < fw.first_wash_at + interval '6 months') as washes_trail
            from wash_transactions w
           where w.partner_id = p.id
             and public.wash_is_paid(w.id)
        ) wc on true
        where pa.agent_code = a.code
      ) pe on true
    ) x
  ), '[]'::jsonb);
end;
$$;

-- ---------- 5. Settlement generation: atomic + period-aware (S-M1/S-M2) ----------
create sequence if not exists public.settlement_seq;
-- Seed the sequence past any existing settlement ids. With no settlements
-- yet this must still be valid: setval(..., 0) is out of bounds for a
-- sequence starting at 1, so seed to (max + 1) with is_called = false,
-- which makes the next nextval return exactly that value.
select setval('public.settlement_seq',
  coalesce((select max(substring(id from 'WS-SET-([0-9]+)')::bigint)
              from public.settlements), 0) + 1,
  false);

create or replace function public.generate_settlement(
  p_partner_id   text,
  p_start        timestamptz,
  p_end          timestamptz,
  p_settle_date  timestamptz,
  p_period_label text
)
returns text
language plpgsql security definer set search_path = public as $$
declare
  v_partner partners%rowtype;
  v_gross   bigint;
  v_washes  int;
  v_fee     int;
  v_id      text;
  v_ids     uuid[];
begin
  if not public.is_admin() then
    raise exception 'admin only';
  end if;

  select * into v_partner from partners where id = p_partner_id;
  if not found then raise exception 'partner not found'; end if;

  -- Serialise generation per partner: two admins (or a double-click)
  -- can never generate two settlements over the same entries.
  perform pg_advisory_xact_lock(hashtext('generate_settlement:' || p_partner_id));

  -- Claim this window's pending entries, locked until commit. The
  -- exact claimed IDs are captured so the stamp below hits precisely
  -- this set — a wash redeemed mid-generation can never be stamped
  -- into a settlement whose totals exclude it.
  select coalesce(sum(amount), 0), count(*), array_agg(id)
    into v_gross, v_washes, v_ids
    from (
      select id, amount
        from ledger_entries
       where partner_id = p_partner_id
         and kind = 'wash_earning'
         and status = 'pending_settlement'
         and created_at >= p_start
         and created_at <  p_end
       for update
    ) claimed;
  if v_washes = 0 then
    raise exception 'No pending wash earnings for this partner in that window.';
  end if;

  v_fee := round(v_gross * 0.1)::int;
  v_id  := 'WS-SET-' || lpad(nextval('public.settlement_seq')::text, 6, '0');

  insert into settlements
    (id, partner_id, period, period_start, period_end, washes, gross,
     washsmart_fee, adjustments, payable, status, settlement_date)
  values
    (v_id, p_partner_id, p_period_label, p_start, p_end, v_washes,
     v_gross::int, v_fee, 0, (v_gross - v_fee)::int, 'pending', p_settle_date);

  -- Stamp exactly the claimed set with the link the partner
  -- statement reads.
  update ledger_entries
     set status = 'settled', settlement_id = v_id
   where id = any(v_ids);

  insert into admin_audit_log (admin_id, action, entity, entity_id, detail)
  values (auth.uid(), 'settlement.generate', 'settlement', v_id,
    'Generated ' || v_partner.name || ' ' || p_period_label || ' — ' ||
    v_washes || ' washes, ₦' || v_gross || ' gross, ₦' || v_fee ||
    ' fee, ₦' || (v_gross - v_fee) || ' payable');

  return v_id;
end;
$$;
revoke all on function public.generate_settlement(text, timestamptz, timestamptz, timestamptz, text)
  from public, anon;
grant execute on function public.generate_settlement(text, timestamptz, timestamptz, timestamptz, text)
  to authenticated;

-- ---------- 6. Transactional admin actions + audit (A-M3) ----------
-- Each RPC performs the mutation and writes its audit row in the same
-- transaction: if the audit write fails, the change rolls back.
create or replace function public.admin_set_partner_bank(
  p_partner_code   text,
  p_bank_code      text,
  p_bank_name      text,
  p_account_number text,
  p_account_name   text
)
returns void
language plpgsql security definer set search_path = public as $$
declare v_p partners%rowtype;
begin
  if not public.is_admin() then raise exception 'admin only'; end if;
  select * into v_p from partners where partner_id = p_partner_code;
  if not found then raise exception 'partner not found'; end if;

  update partners
     set bank_name           = p_bank_name,
         bank_code           = nullif(p_bank_code, ''),
         bank_account_number = p_account_number,
         bank_account_name   = p_account_name,
         bank_account_last4  = right(p_account_number, 4)
   where id = v_p.id;

  insert into admin_audit_log (admin_id, action, entity, entity_id, detail)
  values (auth.uid(), 'partner.bank_update', 'partner', p_partner_code,
    v_p.name || ' — settlement bank set to ' || p_bank_name || ' ····' ||
    right(p_account_number, 4) || ' (' || p_account_name || ')');
end;
$$;
revoke all on function public.admin_set_partner_bank(text, text, text, text, text)
  from public, anon;
grant execute on function public.admin_set_partner_bank(text, text, text, text, text)
  to authenticated;

create or replace function public.admin_set_partner_status(
  p_partner_code text,
  p_status       text
)
returns text
language plpgsql security definer set search_path = public as $$
declare v_p partners%rowtype;
begin
  if not public.is_admin() then raise exception 'admin only'; end if;
  if p_status not in ('suspended', 'approved') then
    raise exception 'invalid status';
  end if;
  select * into v_p from partners where partner_id = p_partner_code;
  if not found then raise exception 'partner not found'; end if;
  if v_p.status = p_status then return p_status; end if;  -- no change, no audit

  update partners set status = p_status where id = v_p.id;

  insert into admin_audit_log (admin_id, action, entity, entity_id, detail)
  values (auth.uid(),
    case when p_status = 'suspended' then 'partner.suspend'
         else 'partner.reactivate' end,
    'partner', p_partner_code,
    case when p_status = 'suspended' then 'Suspended ' else 'Reactivated ' end
      || v_p.name || ' (' || p_partner_code || ')');
  return p_status;
end;
$$;
revoke all on function public.admin_set_partner_status(text, text)
  from public, anon;
grant execute on function public.admin_set_partner_status(text, text)
  to authenticated;

-- Approval already runs through approve_partner_application; this
-- wrapper adds the audit row in the same transaction.
create or replace function public.admin_approve_application(p_ref text)
returns text
language plpgsql security definer set search_path = public as $$
declare
  v_pid  text;
  v_name text;
begin
  v_pid := public.approve_partner_application(p_ref);
  select car_wash_name into v_name from partner_applications where ref = p_ref;
  insert into admin_audit_log (admin_id, action, entity, entity_id, detail)
  values (auth.uid(), 'application.approve', 'partner_application', p_ref,
    'Approved ' || coalesce(v_name, p_ref) || ' → partner ' || v_pid);
  return v_pid;
end;
$$;
revoke all on function public.admin_approve_application(text) from public, anon;
grant execute on function public.admin_approve_application(text) to authenticated;

create or replace function public.admin_reject_application(p_ref text)
returns void
language plpgsql security definer set search_path = public as $$
declare v_name text;
begin
  if not public.is_admin() then raise exception 'admin only'; end if;
  update partner_applications
     set status = 'rejected', reviewed_at = now(), reviewed_by = auth.uid()
   where ref = p_ref
  returning car_wash_name into v_name;
  if not found then raise exception 'application not found'; end if;

  insert into admin_audit_log (admin_id, action, entity, entity_id, detail)
  values (auth.uid(), 'application.reject', 'partner_application', p_ref,
    'Rejected ' || coalesce(v_name, p_ref));
end;
$$;
revoke all on function public.admin_reject_application(text) from public, anon;
grant execute on function public.admin_reject_application(text) to authenticated;

create or replace function public.admin_grant_admin(p_email text)
returns void
language plpgsql security definer set search_path = public as $$
declare v_p profiles%rowtype;
begin
  if not public.is_admin() then raise exception 'admin only'; end if;
  select * into v_p from profiles
   where lower(email) = lower(trim(p_email));
  if not found then raise exception 'No account found with that email.'; end if;
  if v_p.is_admin then raise exception 'That account is already an admin.'; end if;

  update profiles set is_admin = true where id = v_p.id;

  insert into admin_audit_log (admin_id, action, entity, entity_id, detail)
  values (auth.uid(), 'admin.grant', 'profile', v_p.id::text,
    'Granted admin to ' || v_p.email);
end;
$$;
revoke all on function public.admin_grant_admin(text) from public, anon;
grant execute on function public.admin_grant_admin(text) to authenticated;

create or replace function public.admin_revoke_admin(p_profile_id uuid)
returns void
language plpgsql security definer set search_path = public as $$
declare
  v_email text;
  v_count int;
begin
  if not public.is_admin() then raise exception 'admin only'; end if;
  if p_profile_id = auth.uid() then
    raise exception 'You can''t revoke your own admin access.';
  end if;
  select count(*) into v_count from profiles where is_admin;
  if v_count <= 1 then
    raise exception 'You can''t remove the last admin.';
  end if;
  update profiles set is_admin = false where id = p_profile_id
  returning email into v_email;
  if not found then raise exception 'Account not found.'; end if;

  insert into admin_audit_log (admin_id, action, entity, entity_id, detail)
  values (auth.uid(), 'admin.revoke', 'profile', p_profile_id::text,
    'Revoked admin from ' || coalesce(v_email, p_profile_id::text));
end;
$$;
revoke all on function public.admin_revoke_admin(uuid) from public, anon;
grant execute on function public.admin_revoke_admin(uuid) to authenticated;

-- ---------- 7. Application insert sanitation (W-M1 + A-M2) ----------
-- Extends migration_035's function: bank_verified is server-established
-- only — the service role (the /api/applications/submit route, after
-- re-resolving with Paystack) may set it; every other insert path
-- stores false. agent_code is normalised (upper-case, spaces stripped)
-- so hand-typed codes match the issued AGT-… codes.
create or replace function public.sanitize_application_insert()
returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is null or not public.is_admin() then
    NEW.status      := 'pending';
    NEW.reviewed_by := null;
    NEW.reviewed_at := null;
  end if;
  if coalesce(auth.role(), '') <> 'service_role' then
    NEW.bank_verified := false;
  end if;
  if NEW.agent_code is not null then
    NEW.agent_code :=
      nullif(upper(regexp_replace(NEW.agent_code, '\s', '', 'g')), '');
  end if;
  return NEW;
end;
$$;

-- Backfill: normalise agent codes already on file (A-M2).
update public.partner_applications
   set agent_code = nullif(upper(regexp_replace(agent_code, '\s', '', 'g')), '')
 where agent_code is not null
   and agent_code is distinct from
       nullif(upper(regexp_replace(agent_code, '\s', '', 'g')), '');
