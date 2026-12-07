-- migration_042 — partner staff (attendant) accounts.
--
-- Mm's requirement (2026-12-06): the people who actually scan and record
-- washes at a car wash must NOT see the business's money. Today a partner
-- has exactly ONE login (the owner's), so any attendant using it sees
-- earnings, ledger and settlement history.
--
-- This migration adds a second role under each partner:
--   * OWNER — the existing partners.user_id login; full access (unchanged).
--   * ATTENDANT — a partner_staff row + linked auth user, created by the
--     owner in the partner app, signing in with Partner ID + PIN (the PIN
--     is verified server-side by /api/partner/staff-login; only a scrypt
--     hash lives here). Attendants can inspect + redeem washes and read
--     back ONLY their own washes for today (staff_my_washes_today) —
--     no amounts anywhere. Every wash they redeem is stamped with who
--     scanned it (scanned_by_staff_id / scanned_by_name on
--     wash_transactions) for dispute + settlement accountability.
--
-- Money data stays owner-only at the database level: the existing RLS
-- policies on partners / wash_transactions / ledger_entries /
-- settlements all key on partners.user_id = auth.uid(), which an
-- attendant's auth user never satisfies, and this migration adds NO
-- staff read path to any of them. All staff writes go through API
-- routes using the service role after owner verification; the table
-- grants clients SELECT only, scoped by the policies below.

-- ---------- 1. partner_staff ----------
create table if not exists public.partner_staff (
  id         uuid primary key default gen_random_uuid(),
  partner_id text not null references public.partners (id) on delete cascade,
  name       text not null,
  phone      text,
  pin_hash   text not null,  -- scrypt "salt:hash", set by the staff API route
  auth_email text not null,  -- synthetic login email of the linked auth user
  user_id    uuid unique references auth.users (id) on delete set null,
  active     boolean not null default true,
  created_at timestamptz not null default now()
);
create index if not exists idx_partner_staff_partner
  on public.partner_staff (partner_id);

alter table public.partner_staff enable row level security;

-- An attendant can read their own row (session validation); an owner
-- can read their own shop's staff (Staff page); admins read all.
-- No client writes at all — creates, PIN resets and deactivations go
-- through /api/partner/staff with the service role.
drop policy if exists "partner staff read own" on public.partner_staff;
create policy "partner staff read own" on public.partner_staff
  for select using (user_id = auth.uid());
drop policy if exists "partner staff owner read" on public.partner_staff;
create policy "partner staff owner read" on public.partner_staff
  for select using (
    exists (select 1 from public.partners p
             where p.id = partner_staff.partner_id
               and p.user_id = auth.uid()));
drop policy if exists "partner staff admin" on public.partner_staff;
create policy "partner staff admin" on public.partner_staff
  for all using (public.is_admin()) with check (public.is_admin());

grant select on public.partner_staff to authenticated, service_role;

-- ---------- 2. PIN-login attempt log (staff-login lockout) ----------
-- Written and read only by the /api/partner/staff-login route via the
-- service role (RLS on, no policies = no client access).
create table if not exists public.staff_login_attempts (
  id           bigint generated always as identity primary key,
  partner_id   text not null,
  attempted_at timestamptz not null default now()
);
create index if not exists idx_staff_login_attempts
  on public.staff_login_attempts (partner_id, attempted_at desc);
alter table public.staff_login_attempts enable row level security;

-- ---------- 3. Wash attribution ----------
alter table public.wash_transactions
  add column if not exists scanned_by_staff_id uuid
    references public.partner_staff (id) on delete set null,
  add column if not exists scanned_by_name text;

-- ---------- 4. Caller-staff helper ----------
-- The active attendant row for the signed-in user at one partner, or no
-- row. Self-scoped by construction (auth.uid()), safe to expose.
create or replace function public.caller_staff(p_partner_id text)
returns public.partner_staff
language sql security definer set search_path = public stable as $$
  select * from public.partner_staff
   where partner_id = p_partner_id
     and user_id = auth.uid()
     and active
   limit 1;
$$;
revoke all on function public.caller_staff(text) from public, anon;
grant execute on function public.caller_staff(text)
  to authenticated, service_role;

-- ---------- 5. redeem_wash: owner OR active attendant ----------
-- Body is migration_035's, with the partner authorisation widened to an
-- active attendant of the same partner and the wash stamped with the
-- attendant who scanned it. All other guards (token state, balance,
-- expiry voiding, self-redemption) are unchanged; the self-redemption
-- guard additionally covers the attendant's own subscription.
create or replace function public.redeem_wash(
  p_token_hash text,
  p_partner_id text,
  p_type       text default 'Standard Wash'
)
returns table (wash_id uuid, washes_remaining int)
language plpgsql security definer set search_path = public as $$
declare
  v_tok     wash_tokens%rowtype;
  v_sub     subscriptions%rowtype;
  v_partner partners%rowtype;
  v_staff   partner_staff%rowtype;
  v_wash_id uuid;
begin
  select * into v_partner from partners where id = p_partner_id;
  if not found or v_partner.status <> 'approved' then
    raise exception 'not authorized for this partner';
  end if;
  if v_partner.user_id is distinct from auth.uid() then
    select * into v_staff from partner_staff
     where partner_id = v_partner.id
       and user_id = auth.uid()
       and active;
    if not found then
      raise exception 'not authorized for this partner';
    end if;
  end if;

  select * into v_tok from wash_tokens where token_hash = p_token_hash for update;
  if not found                 then raise exception 'invalid token'; end if;
  if v_tok.used_at is not null then raise exception 'token already used'; end if;
  if v_tok.expires_at < now()  then raise exception 'token expired'; end if;

  -- Self-redemption: nobody washes their own subscription — no service
  -- is delivered but a real earning would post.
  if (v_partner.user_id is not null
      and v_tok.subscriber_id = v_partner.user_id)
     or v_tok.subscriber_id = auth.uid() then
    raise exception 'You cannot redeem a wash from your own subscription.';
  end if;

  select * into v_sub from subscriptions where id = v_tok.subscription_id for update;
  if not found
     or v_sub.status <> 'active'
     or v_sub.washes_remaining <= 0 then
    raise exception 'no washes remaining';
  end if;
  if v_sub.renews_at < now() then
    update subscriptions
       set status = 'expired', washes_remaining = 0
     where id = v_sub.id;
    return;
  end if;

  update wash_tokens
     set used_at = now(), redeemed_by_partner_id = p_partner_id
   where token_hash = p_token_hash;

  update subscriptions
     set washes_remaining = subscriptions.washes_remaining - 1
   where id = v_sub.id
  returning * into v_sub;

  insert into wash_transactions
        (subscription_id, subscriber_id, partner_id, token_hash, type,
         payout, scanned_by_staff_id, scanned_by_name)
  values (v_sub.id, v_tok.subscriber_id, p_partner_id, p_token_hash, p_type,
          v_partner.settlement_rate, v_staff.id, v_staff.name)
  returning id into v_wash_id;

  insert into ledger_entries (partner_id, kind, label, amount, ref, status)
  values (p_partner_id, 'wash_earning',
          'Wash ' || left(v_wash_id::text, 8) || ' — ' || p_type,
          v_partner.settlement_rate, v_wash_id::text, 'pending_settlement');

  return query select v_wash_id, v_sub.washes_remaining;
end;
$$;

-- ---------- 6. redeem_wash_by_code: owner OR active attendant ----------
-- Body is migration_039's with the same widening + attribution.
create or replace function public.redeem_wash_by_code(
  p_code_hash  text,
  p_partner_id text,
  p_type       text default 'Standard Wash'
)
returns table (wash_id uuid, washes_remaining int)
language plpgsql security definer set search_path = public as $$
declare
  v_tok     wash_tokens%rowtype;
  v_sub     subscriptions%rowtype;
  v_partner partners%rowtype;
  v_staff   partner_staff%rowtype;
  v_wash_id uuid;
begin
  select * into v_partner from partners where id = p_partner_id;
  if not found or v_partner.status <> 'approved' then
    raise exception 'not authorized for this partner';
  end if;
  if v_partner.user_id is distinct from auth.uid() then
    select * into v_staff from partner_staff
     where partner_id = v_partner.id
       and user_id = auth.uid()
       and active;
    if not found then
      raise exception 'not authorized for this partner';
    end if;
  end if;

  if public.code_entry_locked(v_partner.id) then
    raise exception 'code entry locked';
  end if;

  select * into v_tok from wash_tokens where code_hash = p_code_hash for update;
  if not found then
    insert into wash_code_attempts (partner_id) values (v_partner.id);
    raise exception 'invalid code';
  end if;
  if v_tok.used_at is not null then
    insert into wash_code_attempts (partner_id) values (v_partner.id);
    raise exception 'code already used';
  end if;
  if v_tok.expires_at < now() then raise exception 'code expired'; end if;

  -- Self-redemption guard (same as redeem_wash).
  if (v_partner.user_id is not null
      and v_tok.subscriber_id = v_partner.user_id)
     or v_tok.subscriber_id = auth.uid() then
    raise exception 'You cannot redeem a wash from your own subscription.';
  end if;

  select * into v_sub from subscriptions where id = v_tok.subscription_id for update;
  if not found
     or v_sub.status <> 'active'
     or v_sub.washes_remaining <= 0 then
    raise exception 'no washes remaining';
  end if;
  if v_sub.renews_at < now() then
    update subscriptions
       set status = 'expired', washes_remaining = 0
     where id = v_sub.id;
    return;
  end if;

  update wash_tokens
     set used_at = now(), redeemed_by_partner_id = p_partner_id
   where code_hash = p_code_hash;

  update subscriptions
     set washes_remaining = subscriptions.washes_remaining - 1
   where id = v_sub.id
  returning * into v_sub;

  insert into wash_transactions
        (subscription_id, subscriber_id, partner_id, token_hash, type,
         payout, scanned_by_staff_id, scanned_by_name)
  values (v_sub.id, v_tok.subscriber_id, p_partner_id, v_tok.token_hash, p_type,
          v_partner.settlement_rate, v_staff.id, v_staff.name)
  returning id into v_wash_id;

  insert into ledger_entries (partner_id, kind, label, amount, ref, status)
  values (p_partner_id, 'wash_earning',
          'Wash ' || left(v_wash_id::text, 8) || ' — ' || p_type,
          v_partner.settlement_rate, v_wash_id::text, 'pending_settlement');

  return query select v_wash_id, v_sub.washes_remaining;
end;
$$;

revoke all on function public.redeem_wash_by_code(text, text, text)
  from public, anon;
grant execute on function public.redeem_wash_by_code(text, text, text)
  to authenticated, service_role;

-- ---------- 7. inspect_wash_token: attendants may inspect ----------
-- Body is migration_035's; only the "partners only" gate widens to
-- include active attendants of an approved partner.
create or replace function public.inspect_wash_token(p_token_hash text)
returns table (
  valid            boolean,
  failure          text,
  subscription_id  uuid,
  subscriber_name  text,
  plan_name        text,
  washes_remaining int
)
language plpgsql security definer set search_path = public as $$
declare
  v_tok  wash_tokens%rowtype;
  v_sub  subscriptions%rowtype;
  v_name text;
begin
  if auth.uid() is null then
    raise exception 'not authenticated';
  end if;
  if not exists (select 1 from partners p
                  where p.user_id = auth.uid() and p.status = 'approved')
     and not exists (select 1 from partner_staff s
                       join partners p on p.id = s.partner_id
                      where s.user_id = auth.uid()
                        and s.active
                        and p.status = 'approved') then
    raise exception 'partners only';
  end if;

  select * into v_tok from wash_tokens where token_hash = p_token_hash;
  if not found then
    return query select false, 'bad-token'::text,
      null::uuid, null::text, null::text, null::int;
    return;
  end if;
  if v_tok.used_at is not null then
    return query select false, 'already-used'::text,
      null::uuid, null::text, null::text, null::int;
    return;
  end if;
  if v_tok.expires_at < now() then
    return query select false, 'expired'::text,
      null::uuid, null::text, null::text, null::int;
    return;
  end if;

  select * into v_sub from subscriptions where id = v_tok.subscription_id;
  if not found then
    return query select false, 'bad-token'::text,
      null::uuid, null::text, null::text, null::int;
    return;
  end if;
  if v_sub.status <> 'active' then
    return query select false, 'inactive'::text,
      null::uuid, null::text, null::text, null::int;
    return;
  end if;
  if v_sub.washes_remaining <= 0 then
    return query select false, 'no-washes'::text,
      null::uuid, null::text, null::text, null::int;
    return;
  end if;

  select name into v_name from profiles where id = v_tok.subscriber_id;

  return query select true, null::text,
    v_sub.id, v_name, v_sub.plan_name, v_sub.washes_remaining;
end;
$$;

-- ---------- 8. inspect_wash_code: attendants may inspect ----------
-- Body is migration_039's; the partner resolution falls back to the
-- caller's attendant membership when they own no partner themselves.
create or replace function public.inspect_wash_code(p_code_hash text)
returns table (
  valid            boolean,
  failure          text,
  subscription_id  uuid,
  subscriber_name  text,
  plan_name        text,
  washes_remaining int
)
language plpgsql security definer set search_path = public as $$
declare
  v_partner partners%rowtype;
  v_tok     wash_tokens%rowtype;
  v_sub     subscriptions%rowtype;
  v_name    text;
begin
  if auth.uid() is null then
    raise exception 'not authenticated';
  end if;
  select * into v_partner from partners
   where user_id = auth.uid() and status = 'approved'
   limit 1;
  if not found then
    select p.* into v_partner from partners p
      join partner_staff s on s.partner_id = p.id
     where s.user_id = auth.uid()
       and s.active
       and p.status = 'approved'
     limit 1;
  end if;
  if not found then
    raise exception 'partners only';
  end if;

  if public.code_entry_locked(v_partner.id) then
    return query select false, 'locked'::text,
      null::uuid, null::text, null::text, null::int;
    return;
  end if;

  select * into v_tok from wash_tokens where code_hash = p_code_hash;
  if not found then
    insert into wash_code_attempts (partner_id) values (v_partner.id);
    return query select false, 'bad-code'::text,
      null::uuid, null::text, null::text, null::int;
    return;
  end if;
  if v_tok.used_at is not null then
    insert into wash_code_attempts (partner_id) values (v_partner.id);
    return query select false, 'already-used'::text,
      null::uuid, null::text, null::text, null::int;
    return;
  end if;
  if v_tok.expires_at < now() then
    return query select false, 'expired'::text,
      null::uuid, null::text, null::text, null::int;
    return;
  end if;

  select * into v_sub from subscriptions where id = v_tok.subscription_id;
  if not found then
    return query select false, 'bad-code'::text,
      null::uuid, null::text, null::text, null::int;
    return;
  end if;
  if v_sub.status <> 'active' then
    return query select false, 'inactive'::text,
      null::uuid, null::text, null::text, null::int;
    return;
  end if;
  if v_sub.washes_remaining <= 0 then
    return query select false, 'no-washes'::text,
      null::uuid, null::text, null::text, null::int;
    return;
  end if;

  select name into v_name from profiles where id = v_tok.subscriber_id;

  return query select true, null::text,
    v_sub.id, v_name, v_sub.plan_name, v_sub.washes_remaining;
end;
$$;

revoke all on function public.inspect_wash_code(text) from public, anon;
grant execute on function public.inspect_wash_code(text)
  to authenticated, service_role;

-- ---------- 9. Extras status (QR + code): attendants allowed ----------
-- Bodies are migration_038/039's; only the caller gate widens.
create or replace function public.wash_extras_status(p_token_hash text)
returns table (
  plan_id          text,
  plan_name        text,
  extras_available boolean,
  extras_used_at   timestamptz
)
language plpgsql security definer set search_path = public as $$
declare
  v_tok  wash_tokens%rowtype;
  v_sub  subscriptions%rowtype;
  v_plan plans%rowtype;
  v_used timestamptz;
begin
  if not exists (
       select 1 from partners
        where user_id = auth.uid() and status = 'approved'
     ) and not exists (
       select 1 from partner_staff s
         join partners p on p.id = s.partner_id
        where s.user_id = auth.uid()
          and s.active
          and p.status = 'approved'
     ) and not exists (
       select 1 from profiles where id = auth.uid() and is_admin
     ) then
    raise exception 'not authorized';
  end if;

  select * into v_tok from wash_tokens where token_hash = p_token_hash;
  if not found then raise exception 'invalid token'; end if;

  select * into v_sub from subscriptions where id = v_tok.subscription_id;
  if not found then raise exception 'invalid token'; end if;

  select * into v_plan from plans where id = v_sub.plan_id;

  if coalesce(v_plan.extras_per_cycle, 0) > 0 then
    select max(redeemed_at) into v_used
      from wash_transactions
     where subscription_id = v_sub.id
       and extras
       and redeemed_at > v_sub.renews_at - interval '30 days';
  end if;

  return query select
    v_sub.plan_id,
    v_sub.plan_name,
    (coalesce(v_plan.extras_per_cycle, 0) > 0 and v_used is null),
    v_used;
end;
$$;

revoke all on function public.wash_extras_status(text) from public, anon;
grant execute on function public.wash_extras_status(text) to authenticated;

create or replace function public.wash_extras_status_by_code(p_code_hash text)
returns table (
  plan_id          text,
  plan_name        text,
  extras_available boolean,
  extras_used_at   timestamptz
)
language plpgsql security definer set search_path = public as $$
declare
  v_tok  wash_tokens%rowtype;
  v_sub  subscriptions%rowtype;
  v_plan plans%rowtype;
  v_used timestamptz;
begin
  if not exists (
       select 1 from partners
        where user_id = auth.uid() and status = 'approved'
     ) and not exists (
       select 1 from partner_staff s
         join partners p on p.id = s.partner_id
        where s.user_id = auth.uid()
          and s.active
          and p.status = 'approved'
     ) and not exists (
       select 1 from profiles where id = auth.uid() and is_admin
     ) then
    raise exception 'not authorized';
  end if;

  select * into v_tok from wash_tokens where code_hash = p_code_hash;
  if not found then raise exception 'invalid code'; end if;

  select * into v_sub from subscriptions where id = v_tok.subscription_id;
  if not found then raise exception 'invalid code'; end if;

  select * into v_plan from plans where id = v_sub.plan_id;

  if coalesce(v_plan.extras_per_cycle, 0) > 0 then
    select max(redeemed_at) into v_used
      from wash_transactions
     where subscription_id = v_sub.id
       and extras
       and redeemed_at > v_sub.renews_at - interval '30 days';
  end if;

  return query select
    v_sub.plan_id,
    v_sub.plan_name,
    (coalesce(v_plan.extras_per_cycle, 0) > 0 and v_used is null),
    v_used;
end;
$$;

revoke all on function public.wash_extras_status_by_code(text) from public, anon;
grant execute on function public.wash_extras_status_by_code(text)
  to authenticated;

-- ---------- 10. redeem_extras_session: the attendant who washed may attach ----------
-- Body is migration_038's; the partner check accepts the owner OR an
-- active attendant of the wash's partner.
create or replace function public.redeem_extras_session(p_wash_id uuid)
returns void
language plpgsql security definer set search_path = public as $$
declare
  v_tx   wash_transactions%rowtype;
  v_sub  subscriptions%rowtype;
  v_plan plans%rowtype;
begin
  select * into v_tx from wash_transactions where id = p_wash_id for update;
  if not found then raise exception 'wash not found'; end if;

  -- Only the partner who performed the wash (owner or their attendant)
  -- can attach the session.
  perform 1 from partners
   where id = v_tx.partner_id and user_id = auth.uid();
  if not found then
    perform 1 from partner_staff
     where partner_id = v_tx.partner_id
       and user_id = auth.uid()
       and active;
    if not found then
      raise exception 'not authorized for this partner';
    end if;
  end if;

  if v_tx.extras then raise exception 'extras already added to this wash'; end if;
  if v_tx.redeemed_at < now() - interval '2 hours' then
    raise exception 'too late to add the extras session to this wash';
  end if;

  select * into v_sub from subscriptions where id = v_tx.subscription_id;
  select * into v_plan from plans where id = v_sub.plan_id;
  if coalesce(v_plan.extras_per_cycle, 0) <= 0 then
    raise exception 'this plan has no extras session';
  end if;

  -- One session per cycle (window ends at the pack's renews_at).
  perform 1 from wash_transactions
   where subscription_id = v_sub.id
     and extras
     and redeemed_at > v_sub.renews_at - interval '30 days';
  if found then raise exception 'extras session already used this cycle'; end if;

  update wash_transactions
     set extras = true,
         type   = 'Premium Plus Wash + Extras'
   where id = p_wash_id;
end;
$$;

revoke all on function public.redeem_extras_session(uuid) from public, anon;
grant execute on function public.redeem_extras_session(uuid) to authenticated;

-- ---------- 11. The attendant's own washes today ----------
-- The ONLY read path an attendant has into wash history: their own
-- washes, today (Africa/Lagos), with NO payout/amount column anywhere
-- in the result.
create or replace function public.staff_my_washes_today()
returns table (
  wash_id         uuid,
  type            text,
  redeemed_at     timestamptz,
  subscriber_name text
)
language plpgsql security definer set search_path = public as $$
declare
  v_staff partner_staff%rowtype;
begin
  select * into v_staff from partner_staff
   where user_id = auth.uid() and active
   limit 1;
  if not found then raise exception 'attendants only'; end if;

  return query
    select w.id, w.type, w.redeemed_at,
           coalesce(p.name, 'Subscriber')
      from wash_transactions w
      left join profiles p on p.id = w.subscriber_id
     where w.scanned_by_staff_id = v_staff.id
       and (w.redeemed_at at time zone 'Africa/Lagos')::date
           = (now() at time zone 'Africa/Lagos')::date
     order by w.redeemed_at desc;
end;
$$;

revoke all on function public.staff_my_washes_today() from public, anon;
grant execute on function public.staff_my_washes_today()
  to authenticated, service_role;
