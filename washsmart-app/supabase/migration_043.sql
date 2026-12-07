-- migration_043 — verify-screen data fixes (found in the migration_042
-- attendant E2E, 2026-12-07).
--
-- 1. inspect_wash_token / inspect_wash_code now also return
--    washes_total, so the partner verify checklist can show
--    "23 of 24" instead of "23 of 0" (the client stub previously had
--    no total to display, for owners and attendants alike).
-- 2. Subscriber names pass through nullif(..., ''): a profile whose
--    name is an empty string now displays as "Subscriber" instead of
--    blank, in the inspect results and in staff_my_washes_today.
--
-- Adding a return column requires DROP + CREATE for the inspect
-- functions (CREATE OR REPLACE cannot change a return type).

-- ---------- inspect_wash_token ----------
drop function if exists public.inspect_wash_token(text);
create function public.inspect_wash_token(p_token_hash text)
returns table (
  valid            boolean,
  failure          text,
  subscription_id  uuid,
  subscriber_name  text,
  plan_name        text,
  washes_remaining int,
  washes_total     int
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
      null::uuid, null::text, null::text, null::int, null::int;
    return;
  end if;
  if v_tok.used_at is not null then
    return query select false, 'already-used'::text,
      null::uuid, null::text, null::text, null::int, null::int;
    return;
  end if;
  if v_tok.expires_at < now() then
    return query select false, 'expired'::text,
      null::uuid, null::text, null::text, null::int, null::int;
    return;
  end if;

  select * into v_sub from subscriptions where id = v_tok.subscription_id;
  if not found then
    return query select false, 'bad-token'::text,
      null::uuid, null::text, null::text, null::int, null::int;
    return;
  end if;
  if v_sub.status <> 'active' then
    return query select false, 'inactive'::text,
      null::uuid, null::text, null::text, null::int, null::int;
    return;
  end if;
  if v_sub.washes_remaining <= 0 then
    return query select false, 'no-washes'::text,
      null::uuid, null::text, null::text, null::int, null::int;
    return;
  end if;

  select name into v_name from profiles where id = v_tok.subscriber_id;

  return query select true, null::text,
    v_sub.id, coalesce(nullif(v_name, ''), 'Subscriber'),
    v_sub.plan_name, v_sub.washes_remaining, v_sub.washes_total;
end;
$$;
revoke all on function public.inspect_wash_token(text) from public, anon;
grant execute on function public.inspect_wash_token(text)
  to authenticated, service_role;

-- ---------- inspect_wash_code ----------
drop function if exists public.inspect_wash_code(text);
create function public.inspect_wash_code(p_code_hash text)
returns table (
  valid            boolean,
  failure          text,
  subscription_id  uuid,
  subscriber_name  text,
  plan_name        text,
  washes_remaining int,
  washes_total     int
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
      null::uuid, null::text, null::text, null::int, null::int;
    return;
  end if;

  select * into v_tok from wash_tokens where code_hash = p_code_hash;
  if not found then
    insert into wash_code_attempts (partner_id) values (v_partner.id);
    return query select false, 'bad-code'::text,
      null::uuid, null::text, null::text, null::int, null::int;
    return;
  end if;
  if v_tok.used_at is not null then
    insert into wash_code_attempts (partner_id) values (v_partner.id);
    return query select false, 'already-used'::text,
      null::uuid, null::text, null::text, null::int, null::int;
    return;
  end if;
  if v_tok.expires_at < now() then
    return query select false, 'expired'::text,
      null::uuid, null::text, null::text, null::int, null::int;
    return;
  end if;

  select * into v_sub from subscriptions where id = v_tok.subscription_id;
  if not found then
    return query select false, 'bad-code'::text,
      null::uuid, null::text, null::text, null::int, null::int;
    return;
  end if;
  if v_sub.status <> 'active' then
    return query select false, 'inactive'::text,
      null::uuid, null::text, null::text, null::int, null::int;
    return;
  end if;
  if v_sub.washes_remaining <= 0 then
    return query select false, 'no-washes'::text,
      null::uuid, null::text, null::text, null::int, null::int;
    return;
  end if;

  select name into v_name from profiles where id = v_tok.subscriber_id;

  return query select true, null::text,
    v_sub.id, coalesce(nullif(v_name, ''), 'Subscriber'),
    v_sub.plan_name, v_sub.washes_remaining, v_sub.washes_total;
end;
$$;
revoke all on function public.inspect_wash_code(text) from public, anon;
grant execute on function public.inspect_wash_code(text)
  to authenticated, service_role;

-- ---------- staff_my_washes_today: empty-name hardening ----------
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
           coalesce(nullif(p.name, ''), 'Subscriber')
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
