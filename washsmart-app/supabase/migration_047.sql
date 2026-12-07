-- ============ migration_047: vehicle-class settlement rates ==========
-- Decision (Mm, 2026-12-07): the flat ₦2,500 settlement default is
-- replaced by vehicle-class rates — saloon ₦1,750/wash, SUV ₦2,000/wash.
-- Subscribers still pay one flat price and spend one credit either way;
-- only the partner payout differs, by the class of the car washed.
--
-- Pieces:
--  1. partners gains settlement_rate_saloon / settlement_rate_suv
--     (defaults 1750 / 2000). Existing partners are moved onto them;
--     the legacy settlement_rate column is set to the saloon rate and
--     frozen alongside the new columns. Approvals write the new rates.
--  2. vehicles gains body_class ('saloon' | 'suv'), auto-classified
--     from the make/model label; subscribers can correct it in their
--     profile. Existing vehicles are backfilled by the same model list
--     as lib/vehicle-class.ts.
--  3. wash_transactions snapshots vehicle_id + vehicle_class next to
--     the existing payout snapshot, so every settlement statement can
--     show which class each paid wash was.
--  4. inspect_wash_token / inspect_wash_code also return the
--     subscriber's registered vehicles, so the partner verify screen
--     can ask which car is being washed (never a price negotiation —
--     the class comes from the subscriber's own registration).
--  5. redeem_wash / redeem_wash_by_code take p_vehicle_id: the rate
--     is the partner's rate for that vehicle's class. One registered
--     vehicle → it is used automatically; several → one must be
--     chosen; none registered → saloon rate.

-- ---------- 1. partner rate columns ----------
alter table public.partners
  add column if not exists settlement_rate_saloon integer not null default 1750,
  add column if not exists settlement_rate_suv    integer not null default 2000;

update public.partners
   set settlement_rate_saloon = 1750,
       settlement_rate_suv    = 2000,
       settlement_rate        = 1750;

-- ---------- 2. vehicle body class ----------
alter table public.vehicles
  add column if not exists body_class text not null default 'saloon'
  check (body_class in ('saloon', 'suv'));

update public.vehicles v
   set body_class = 'suv'
 where v.label ilike any (array[
   '%rav4%','%cr-v%','%crv%','%hr-v%','%hrv%','%pilot%','%highlander%',
   '%4runner%','%fortuner%','%land cruiser%','%prado%','%sequoia%',
   '%tacoma%','%tundra%','%hilux%','%venza%','%sienna%','%range rover%',
   '%discovery%','%defender%','%evoque%','%velar%','%x1%','%x3%','%x5%',
   '%x6%','%x7%','%gla%','%glb%','%glc%','%gle%','%gls%','%q3%','%q5%',
   '%q7%','%tucson%','%santa fe%','%palisade%','%sportage%','%sorento%',
   '%seltos%','%creta%','%telluride%','%explorer%','%escape%','%edge%',
   '%everest%','%ranger%','%pathfinder%','%patrol%','%xterra%',
   '%x-trail%','%murano%','%rogue%','%frontier%','%navara%','%forester%',
   '%outback%','%crosstrek%','%cx-3%','%cx-30%','%cx-5%','%cx-9%',
   '%pajero%','%outlander%','%wrangler%','%cherokee%','%compass%',
   '%durango%','%traverse%','%equinox%','%tahoe%','%escalade%',
   '%odyssey%','%hiace%','%suv%','%crossover%','%pickup%','%pick-up%',
   '%4x4%','%truck%','%minivan%','%gx %','%lx %','%nx %','%rx %',
   '%gx4%','%lx5%','%nx2%','%rx3%','%rx4%','%rx5%'
 ]);

-- ---------- 3. wash transaction vehicle snapshot ----------
alter table public.wash_transactions
  add column if not exists vehicle_id    uuid references public.vehicles (id) on delete set null,
  add column if not exists vehicle_class text;

-- ---------- freeze the new rate columns (extends migration_045) ------
create or replace function public.freeze_partner_sensitive()
returns trigger
language plpgsql security definer set search_path = public as $$
begin
  -- Service role (no JWT) and admins manage these fields.
  if auth.uid() is null or public.is_admin() then
    return NEW;
  end if;
  NEW.id                 := OLD.id;
  NEW.partner_id         := OLD.partner_id;
  NEW.user_id            := OLD.user_id;
  NEW.application_ref    := OLD.application_ref;
  NEW.status             := OLD.status;
  NEW.approved_at        := OLD.approved_at;
  NEW.settlement_rate    := OLD.settlement_rate;
  NEW.settlement_rate_saloon := OLD.settlement_rate_saloon;
  NEW.settlement_rate_suv    := OLD.settlement_rate_suv;
  NEW.bank_name          := OLD.bank_name;
  NEW.bank_account_last4 := OLD.bank_account_last4;
  NEW.bank_code          := OLD.bank_code;
  NEW.bank_account_number := OLD.bank_account_number;
  NEW.bank_account_name  := OLD.bank_account_name;
  NEW.rating             := OLD.rating;
  NEW.reviews            := OLD.reviews;
  NEW.cac_type           := OLD.cac_type;
  NEW.cac_number         := OLD.cac_number;
  -- Phone verification can be REMOVED by the partner (e.g. number
  -- change drops it until re-verified) but never self-granted; the
  -- verify-phone confirm route grants it via the service role.
  if not coalesce(OLD.phone_verified, false)
     and coalesce(NEW.phone_verified, false) then
    NEW.phone_verified    := false;
    NEW.phone_verified_at := OLD.phone_verified_at;
  end if;
  return NEW;
end;
$$;

-- ---------- approval writes the class rates (extends migration_045) --
create or replace function public.approve_partner_application(p_ref text)
returns text
language plpgsql security definer set search_path = public as $$
declare
  v_app partner_applications%rowtype;
  v_pid text;
begin
  if not public.is_admin() then
    raise exception 'admin only';
  end if;
  select * into v_app from partner_applications where ref = p_ref;
  if not found then
    raise exception 'application not found';
  end if;
  if v_app.status <> 'pending' then
    raise exception 'application already reviewed';
  end if;

  select 'WS-2026-' || lpad((count(*) + 1)::text, 4, '0') into v_pid from partners;
  while exists (select 1 from partners where partner_id = v_pid) loop
    v_pid := 'WS-2026-' || lpad(((floor(random() * 9000) + 1000)::int)::text, 4, '0');
  end loop;

  insert into partners
        (id, application_ref, name, owner_name, phone, whatsapp, email,
         partner_id, settlement_rate, settlement_rate_saloon, settlement_rate_suv,
         address, area, lga, state, gps, hours, services,
         bays, daily_capacity, years_operating, staff_count,
         cac_type, cac_number,
         bank_name, bank_account_last4, bank_code,
         bank_account_number, bank_account_name,
         status, approved_at)
  values
        (v_pid, v_app.ref, v_app.car_wash_name, v_app.owner_name, v_app.phone,
         v_app.whatsapp, v_app.email,
         v_pid, 1750, 1750, 2000,
         v_app.address, v_app.area, v_app.lga, v_app.state, v_app.gps,
         v_app.opening_hours, v_app.services,
         coalesce(v_app.wash_bays, 1), v_app.daily_capacity,
         v_app.years_operating, v_app.staff_count,
         v_app.cac_type, v_app.cac_number,
         v_app.bank_name,
         case when v_app.bank_account_number is not null
              then right(v_app.bank_account_number, 4) end,
         v_app.bank_code,
         v_app.bank_account_number, v_app.bank_account_name,
         'approved', now());

  update partner_applications
     set status = 'approved', reviewed_by = auth.uid(), reviewed_at = now()
   where ref = p_ref;

  return v_pid;
end;
$$;

-- ---------- 4. inspect: also return the subscriber's vehicles --------
-- (DROP + CREATE: adding a return column changes the return type.)
drop function if exists public.inspect_wash_token(text);
create function public.inspect_wash_token(p_token_hash text)
returns table (
  valid            boolean,
  failure          text,
  subscription_id  uuid,
  subscriber_name  text,
  plan_name        text,
  washes_remaining int,
  washes_total     int,
  vehicles         jsonb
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
      null::uuid, null::text, null::text, null::int, null::int, null::jsonb;
    return;
  end if;
  if v_tok.used_at is not null then
    return query select false, 'already-used'::text,
      null::uuid, null::text, null::text, null::int, null::int, null::jsonb;
    return;
  end if;
  if v_tok.expires_at < now() then
    return query select false, 'expired'::text,
      null::uuid, null::text, null::text, null::int, null::int, null::jsonb;
    return;
  end if;

  select * into v_sub from subscriptions where id = v_tok.subscription_id;
  if not found then
    return query select false, 'bad-token'::text,
      null::uuid, null::text, null::text, null::int, null::int, null::jsonb;
    return;
  end if;
  if v_sub.status <> 'active' then
    return query select false, 'inactive'::text,
      null::uuid, null::text, null::text, null::int, null::int, null::jsonb;
    return;
  end if;
  if v_sub.washes_remaining <= 0 then
    return query select false, 'no-washes'::text,
      null::uuid, null::text, null::text, null::int, null::int, null::jsonb;
    return;
  end if;

  select name into v_name from profiles where id = v_tok.subscriber_id;

  return query select true, null::text,
    v_sub.id, coalesce(nullif(v_name, ''), 'Subscriber'),
    v_sub.plan_name, v_sub.washes_remaining, v_sub.washes_total,
    (select coalesce(jsonb_agg(
              jsonb_build_object('id', v.id, 'label', v.label,
                                 'plate', v.plate, 'body_class', v.body_class)
              order by v.created_at), '[]'::jsonb)
       from vehicles v where v.owner_id = v_tok.subscriber_id);
end;
$$;
revoke all on function public.inspect_wash_token(text) from public, anon;
grant execute on function public.inspect_wash_token(text)
  to authenticated, service_role;

drop function if exists public.inspect_wash_code(text);
create function public.inspect_wash_code(p_code_hash text)
returns table (
  valid            boolean,
  failure          text,
  subscription_id  uuid,
  subscriber_name  text,
  plan_name        text,
  washes_remaining int,
  washes_total     int,
  vehicles         jsonb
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
      null::uuid, null::text, null::text, null::int, null::int, null::jsonb;
    return;
  end if;

  select * into v_tok from wash_tokens where code_hash = p_code_hash;
  if not found then
    insert into wash_code_attempts (partner_id) values (v_partner.id);
    return query select false, 'bad-code'::text,
      null::uuid, null::text, null::text, null::int, null::int, null::jsonb;
    return;
  end if;
  if v_tok.used_at is not null then
    insert into wash_code_attempts (partner_id) values (v_partner.id);
    return query select false, 'already-used'::text,
      null::uuid, null::text, null::text, null::int, null::int, null::jsonb;
    return;
  end if;
  if v_tok.expires_at < now() then
    return query select false, 'expired'::text,
      null::uuid, null::text, null::text, null::int, null::int, null::jsonb;
    return;
  end if;

  select * into v_sub from subscriptions where id = v_tok.subscription_id;
  if not found then
    return query select false, 'bad-code'::text,
      null::uuid, null::text, null::text, null::int, null::int, null::jsonb;
    return;
  end if;
  if v_sub.status <> 'active' then
    return query select false, 'inactive'::text,
      null::uuid, null::text, null::text, null::int, null::int, null::jsonb;
    return;
  end if;
  if v_sub.washes_remaining <= 0 then
    return query select false, 'no-washes'::text,
      null::uuid, null::text, null::text, null::int, null::int, null::jsonb;
    return;
  end if;

  select name into v_name from profiles where id = v_tok.subscriber_id;

  return query select true, null::text,
    v_sub.id, coalesce(nullif(v_name, ''), 'Subscriber'),
    v_sub.plan_name, v_sub.washes_remaining, v_sub.washes_total,
    (select coalesce(jsonb_agg(
              jsonb_build_object('id', v.id, 'label', v.label,
                                 'plate', v.plate, 'body_class', v.body_class)
              order by v.created_at), '[]'::jsonb)
       from vehicles v where v.owner_id = v_tok.subscriber_id);
end;
$$;
revoke all on function public.inspect_wash_code(text) from public, anon;
grant execute on function public.inspect_wash_code(text)
  to authenticated, service_role;

-- ---------- 5. redeem: class-based payout (extends migration_042) ----
-- Signature gains p_vehicle_id, so the 3-arg versions are dropped.
drop function if exists public.redeem_wash(text, text, text);
create function public.redeem_wash(
  p_token_hash text,
  p_partner_id text,
  p_type       text default 'Standard Wash',
  p_vehicle_id uuid default null
)
returns table (wash_id uuid, washes_remaining int)
language plpgsql security definer set search_path = public as $$
declare
  v_tok     wash_tokens%rowtype;
  v_sub     subscriptions%rowtype;
  v_partner partners%rowtype;
  v_staff   partner_staff%rowtype;
  v_vehicle vehicles%rowtype;
  v_class   text;
  v_rate    int;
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

  -- Which car is being washed? The class (and therefore the rate)
  -- comes from the subscriber's own registration, never negotiation.
  if p_vehicle_id is not null then
    select * into v_vehicle from vehicles
     where id = p_vehicle_id and owner_id = v_tok.subscriber_id;
    if not found then
      raise exception 'vehicle not registered to this subscriber';
    end if;
  elsif (select count(*) from vehicles where owner_id = v_tok.subscriber_id) > 1 then
    raise exception 'select the vehicle being washed';
  else
    select * into v_vehicle from vehicles
     where owner_id = v_tok.subscriber_id
     order by created_at limit 1;
  end if;
  v_class := coalesce(v_vehicle.body_class, 'saloon');
  v_rate  := case when v_class = 'suv'
                  then v_partner.settlement_rate_suv
                  else v_partner.settlement_rate_saloon end;

  update wash_tokens
     set used_at = now(), redeemed_by_partner_id = p_partner_id
   where token_hash = p_token_hash;

  update subscriptions
     set washes_remaining = subscriptions.washes_remaining - 1
   where id = v_sub.id
  returning * into v_sub;

  insert into wash_transactions
        (subscription_id, subscriber_id, partner_id, token_hash, type,
         payout, scanned_by_staff_id, scanned_by_name,
         vehicle_id, vehicle_class)
  values (v_sub.id, v_tok.subscriber_id, p_partner_id, p_token_hash, p_type,
          v_rate, v_staff.id, v_staff.name,
          v_vehicle.id, v_class)
  returning id into v_wash_id;

  insert into ledger_entries (partner_id, kind, label, amount, ref, status)
  values (p_partner_id, 'wash_earning',
          'Wash ' || left(v_wash_id::text, 8) || ' — ' || p_type
            || ' · ' || case when v_class = 'suv' then 'SUV' else 'Saloon' end,
          v_rate, v_wash_id::text, 'pending_settlement');

  return query select v_wash_id, v_sub.washes_remaining;
end;
$$;
revoke all on function public.redeem_wash(text, text, text, uuid)
  from public, anon;
grant execute on function public.redeem_wash(text, text, text, uuid)
  to authenticated, service_role;

drop function if exists public.redeem_wash_by_code(text, text, text);
create function public.redeem_wash_by_code(
  p_code_hash  text,
  p_partner_id text,
  p_type       text default 'Standard Wash',
  p_vehicle_id uuid default null
)
returns table (wash_id uuid, washes_remaining int)
language plpgsql security definer set search_path = public as $$
declare
  v_tok     wash_tokens%rowtype;
  v_sub     subscriptions%rowtype;
  v_partner partners%rowtype;
  v_staff   partner_staff%rowtype;
  v_vehicle vehicles%rowtype;
  v_class   text;
  v_rate    int;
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

  -- Vehicle resolution: same rules as redeem_wash.
  if p_vehicle_id is not null then
    select * into v_vehicle from vehicles
     where id = p_vehicle_id and owner_id = v_tok.subscriber_id;
    if not found then
      raise exception 'vehicle not registered to this subscriber';
    end if;
  elsif (select count(*) from vehicles where owner_id = v_tok.subscriber_id) > 1 then
    raise exception 'select the vehicle being washed';
  else
    select * into v_vehicle from vehicles
     where owner_id = v_tok.subscriber_id
     order by created_at limit 1;
  end if;
  v_class := coalesce(v_vehicle.body_class, 'saloon');
  v_rate  := case when v_class = 'suv'
                  then v_partner.settlement_rate_suv
                  else v_partner.settlement_rate_saloon end;

  update wash_tokens
     set used_at = now(), redeemed_by_partner_id = p_partner_id
   where code_hash = p_code_hash;

  update subscriptions
     set washes_remaining = subscriptions.washes_remaining - 1
   where id = v_sub.id
  returning * into v_sub;

  insert into wash_transactions
        (subscription_id, subscriber_id, partner_id, token_hash, type,
         payout, scanned_by_staff_id, scanned_by_name,
         vehicle_id, vehicle_class)
  values (v_sub.id, v_tok.subscriber_id, p_partner_id, v_tok.token_hash, p_type,
          v_rate, v_staff.id, v_staff.name,
          v_vehicle.id, v_class)
  returning id into v_wash_id;

  insert into ledger_entries (partner_id, kind, label, amount, ref, status)
  values (p_partner_id, 'wash_earning',
          'Wash ' || left(v_wash_id::text, 8) || ' — ' || p_type
            || ' · ' || case when v_class = 'suv' then 'SUV' else 'Saloon' end,
          v_rate, v_wash_id::text, 'pending_settlement');

  return query select v_wash_id, v_sub.washes_remaining;
end;
$$;
revoke all on function public.redeem_wash_by_code(text, text, text, uuid)
  from public, anon;
grant execute on function public.redeem_wash_by_code(text, text, text, uuid)
  to authenticated, service_role;
