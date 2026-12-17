-- ============ migration_053: remaining QA majors (2026-12-17) =======
-- Fixes: P-M5 (swap budget resets on renewal), P-M7 (10-digit phone
-- login), P-M9 (closed-ticket replies blocked in RLS), G-M2 (login
-- lookup RPCs no longer anon-callable), G-M3 (partner-photos bucket
-- size/MIME limits + image-extension-only anonymous uploads).
--
-- ORDER: deploy the 2026-12-17 code FIRST, then run this. The new
-- /api/auth/identity route resolves identities with the service role;
-- revoking anon EXECUTE before that code is live would break partner/
-- agent/subscriber phone sign-in on the old client. Everything else
-- here is safe to run at any time.

-- ---------- P-M7: normalize_ng_phone learns the 10-digit form -------
-- 8031234567 (no trunk 0) must equal the stored 08031234567 form.
-- Also strips a leading +234 correctly to the same canonical form.
create or replace function public.normalize_ng_phone(p text)
returns text
language sql immutable set search_path = public as $$
  select case
    when _d is null or _d = '' then null
    when _d like '234%' and length(_d) = 13 then '0' || substr(_d, 4)
    when length(_d) = 10 and _d ~ '^[789]' then '0' || _d
    else _d
  end
  from (select regexp_replace(p, '\D', '', 'g') as _d) s
$$;

-- ---------- P-M5: swap budget window resets on renewal --------------
-- Renewal moves renews_at to renewal-date + 30 days but never moves
-- created_at, so the old [created_at, renews_at] window kept counting
-- additions from every previous cycle. Anchor the cycle start at
-- greatest(created_at, renews_at - 30 days): first cycle unchanged,
-- each renewal starts a fresh budget.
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
  select count(*) into v_count from vehicles where owner_id = new.owner_id;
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

create or replace function public.vehicle_swap_status()
returns table (
  car_limit      int,
  additions_used int,
  swaps_left     int,
  cycle_ends_at  timestamptz
)
language plpgsql security definer set search_path = public as $$
declare
  v_uid   uuid := auth.uid();
  v_cap   int;
  v_start timestamptz;
  v_end   timestamptz;
  v_used  int := 0;
  c_swaps constant int := 2;
begin
  if v_uid is null then
    return;
  end if;
  select p.car_limit,
         greatest(s.created_at, s.renews_at - interval '30 days'),
         s.renews_at
    into v_cap, v_start, v_end
    from subscriptions s
    join plans p on p.id = s.plan_id
   where s.owner_id = v_uid
     and s.status = 'active'
     and s.renews_at > now()
     and s.plan_id not in ('referral', 'gift')
   order by s.created_at desc
   limit 1;
  if v_cap is null then
    return query select 4, 0, c_swaps, null::timestamptz;
    return;
  end if;
  select count(*) into v_used
    from vehicle_additions
   where owner_id = v_uid
     and created_at >= v_start
     and created_at < v_end;
  return query
    select v_cap,
           v_used,
           greatest(0, v_cap + c_swaps - v_used),
           v_end;
end;
$$;

revoke all on function public.vehicle_swap_status() from public, anon;
grant execute on function public.vehicle_swap_status() to authenticated;

-- ---------- P-M9: closed tickets refuse reporter replies in RLS -----
-- Admins may still reply on a closed ticket (matches the UI rule);
-- the reporter may not. Previously UI-only.
drop policy if exists "ticket_messages insert" on public.ticket_messages;
create policy "ticket_messages insert" on public.ticket_messages
  for insert with check (
    author_id = auth.uid()
    and (
      (author_role = 'admin' and public.is_admin())
      or (author_role = 'reporter' and exists (
        select 1 from public.tickets t
         where t.id = ticket_id
           and t.subscriber_id = auth.uid()
           and t.status <> 'closed'
      ))
    )
  );

-- ---------- G-M2: login lookup RPCs become service-role only --------
-- They return account emails for sequential Partner IDs / agent codes.
-- The app now resolves identities in /api/auth/identity (service
-- role); no browser client may call these directly any more.
revoke all on function public.partner_login_lookup(text) from public, anon, authenticated;
revoke all on function public.agent_login_lookup(text) from public, anon, authenticated;
revoke all on function public.partner_login_lookup_identity(text) from public, anon, authenticated;
revoke all on function public.agent_login_lookup_identity(text) from public, anon, authenticated;
revoke all on function public.subscriber_login_lookup_identity(text) from public, anon, authenticated;
grant execute on function public.partner_login_lookup(text) to service_role;
grant execute on function public.agent_login_lookup(text) to service_role;
grant execute on function public.partner_login_lookup_identity(text) to service_role;
grant execute on function public.agent_login_lookup_identity(text) to service_role;
grant execute on function public.subscriber_login_lookup_identity(text) to service_role;

-- ---------- G-M3: partner-photos bucket limits ----------------------
-- Anonymous application uploads stay (public intake form) but are now
-- bounded: 5 MB max, image MIME types only, image extensions only —
-- no more arbitrary anonymous public file hosting.
update storage.buckets
   set file_size_limit = 5242880,  -- 5 MB, matches lib/db/photos.ts
       allowed_mime_types = array[
         'image/jpeg', 'image/png', 'image/webp', 'image/gif'
       ]
 where id = 'partner-photos';

drop policy if exists "partner-photos application upload" on storage.objects;
create policy "partner-photos application upload" on storage.objects
  for insert with check (
    bucket_id = 'partner-photos'
    and (storage.foldername(name))[1] = 'applications'
    and name ~* '\.(jpg|jpeg|png|webp|gif)$'
  );
