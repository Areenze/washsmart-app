-- ============ migration_055: category pricing ======================
-- Decision (Mm, 2026-12-22): "Approve category pricing and build it."
-- Four vehicle categories — Compact / Saloon / SUV-Crossover / Large.
-- Promo per-wash (live): subscriber ₦2,000 / ₦2,500 / ₦3,000 / ₦3,500;
-- partner settlement ₦1,500 / ₦2,000 / ₦2,500 / ₦3,000. Plan price =
-- washes × subscriber per-wash; Premium Plus = Premium + ₦5,000 flat
-- (the plans table keeps SALOON anchor amounts; category price =
-- washes × category per-wash + (anchor − washes × 2500)).
-- Standard prices (+₦500/wash subscriber side) are recorded in the
-- decision sheet only — NOT implemented here; promo stays live.
--
-- Rules implemented:
--  * Multi-car plan priced by the largest category registered; one
--    credit per wash whichever car; partner paid by car washed.
--  * subscriptions.priced_category records the category at purchase.
--  * Mid-cycle larger car: vehicles.pending_activation = true — not
--    redeemable, no QR minted if every car is pending — until the
--    category top-up (per-wash difference × credits remaining) is
--    paid via apply_category_topup, or the plan renews repriced.
--    Same-or-smaller is free/immediate; removing the big car refunds
--    nothing and renewal reprices down.
--  * Rollover into a larger category: top-up (difference × rolled
--    credits) is charged with the renewal (payment_intents.topup_amount,
--    verified by amount before mint; shortfall keeps the old priced
--    category and larger cars stay pending).
--  * Guest (gift) and referral bonus washes are capped at the
--    giver's/referrer's priced category (redeem backstop).
--  * Attendant never reprices at the bay; inspect returns category +
--    pending flag for the verify screen.
--
-- Idempotent: safe to re-run. The app feature-detects this migration
-- (category_pricing table probe) and behaves exactly as before until
-- it runs — deploy code first, run this when ready.
--
-- Bodies copied from: redeem/inspect/freeze/approve migration_047,
-- issue_wash_token(_with_code)/topup_subscription_for migration_054,
-- gift_wash migration_037.

-- ---------- 1. category pricing table (SQL price authority) -------
create table if not exists public.category_pricing (
  category            text primary key
                      check (category in ('compact','saloon','suv','large')),
  rank                int  not null,
  subscriber_per_wash int  not null,
  partner_rate        int  not null
);
insert into public.category_pricing
  (category, rank, subscriber_per_wash, partner_rate)
values
  ('compact', 1, 2000, 1500),
  ('saloon',  2, 2500, 2000),
  ('suv',     3, 3000, 2500),
  ('large',   4, 3500, 3000)
on conflict (category) do update
  set rank                = excluded.rank,
      subscriber_per_wash = excluded.subscriber_per_wash,
      partner_rate        = excluded.partner_rate;
alter table public.category_pricing enable row level security;
drop policy if exists "category pricing readable" on public.category_pricing;
create policy "category pricing readable"
  on public.category_pricing for select using (true);
revoke all on public.category_pricing from public, anon, authenticated;
grant select on public.category_pricing to anon, authenticated;
grant all on public.category_pricing to service_role;
comment on table public.category_pricing is
  'migration_055: category pricing authority for SQL. Mirrors lib/category-pricing.ts constants — keep both in sync; the verification query at the end of migration_055 compares them.';

create or replace function public.category_rank(p_category text)
returns int
language sql stable security definer set search_path = public as $$
  select coalesce(
    (select rank from category_pricing where category = p_category),
    case p_category when 'compact' then 1 when 'suv' then 3
                    when 'large' then 4 else 2 end);
$$;
create or replace function public.category_per_wash(p_category text)
returns int
language sql stable security definer set search_path = public as $$
  select coalesce(
    (select subscriber_per_wash from category_pricing
      where category = p_category),
    case p_category when 'compact' then 2000 when 'suv' then 3000
                    when 'large' then 3500 else 2500 end);
$$;
create or replace function public.category_partner_rate(p_category text)
returns int
language sql stable security definer set search_path = public as $$
  select coalesce(
    (select partner_rate from category_pricing where category = p_category),
    case p_category when 'compact' then 1500 when 'suv' then 2500
                    when 'large' then 3000 else 2000 end);
$$;
create or replace function public.category_label(p_category text)
returns text
language sql immutable as $$
  select case p_category
           when 'compact' then 'Compact'
           when 'suv'     then 'SUV / Crossover'
           when 'large'   then 'Large'
           else 'Saloon' end;
$$;
revoke all on function public.category_rank(text),
  public.category_per_wash(text), public.category_partner_rate(text),
  public.category_label(text) from public, anon;
grant execute on function public.category_rank(text),
  public.category_per_wash(text), public.category_partner_rate(text),
  public.category_label(text) to authenticated, service_role;

-- ---------- 2. vehicles: 4 categories + pending activation --------
alter table public.vehicles
  add column if not exists pending_activation boolean not null default false;
comment on column public.vehicles.pending_activation is
  'migration_055: true when the car''s category is larger than the live pack''s priced_category. Not redeemable until category top-up or renewal. Maintained by trigger + mint/top-up RPCs; subscribers cannot clear it directly.';

-- Widen the body_class check (name from migration_047's inline check).
alter table public.vehicles
  drop constraint if exists vehicles_body_class_check;
alter table public.vehicles
  add constraint vehicles_body_class_check
  check (body_class in ('compact','saloon','suv','large'));

-- Backfill: existing 'suv' rows that are Large models, and 'saloon'
-- rows that are Compact models. Lists mirror lib/vehicle-class.ts —
-- keep in sync. Subscriber-corrected saloon/suv choices are otherwise
-- left alone (only the two new categories are carved out).
update public.vehicles v
   set body_class = 'large'
 where v.body_class = 'suv'
   and v.label ilike any (array[
     '%land cruiser%','%landcruiser%','%range rover%','%grand cherokee l%',
     '%pick up%','%pickup%','%pick-up%','%prado%','%sequoia%','%tundra%',
     '%tacoma%','%hilux%','%ranger%','%frontier%','%navara%','%truck%',
     '%highlander%','%pilot%','%palisade%','%telluride%','%traverse%',
     '%explorer%','%pathfinder%','%armada%','%patrol%','%tahoe%',
     '%suburban%','%escalade%','%yukon%','%navigator%','%qx80%',
     '%fortuner%','%4runner%','%everest%','%pajero%','%sienna%',
     '%odyssey%','%carnival%','%hiace%','%minivan%','%gls%','%x7%',
     '%q7%','%discovery%','%defender%','%durango%','%cx-9%',
     '%gx %','%gx4%','%lx %','%lx5%'
   ])
   and v.label not ilike any (array['%evoque%','%velar%']);

update public.vehicles v
   set body_class = 'compact'
 where v.body_class = 'saloon'
   and v.label ilike any (array[
     '%picanto%','%morning%','%i10%','%i20%','%i30%','%yaris%','%vitz%',
     '%fit%','%jazz%','%rio%','%micra%','%alto%','%spark%','%accent%',
     '%atos%','%eon%','%kwid%','%celerio%','%swift%','%baleno%','%polo%',
     '%golf%','%fiesta%','%aygo%','%twingo%','%sandero%','%logan%',
     '%demio%','%mazda2%','%note%','%march%','%aveo%','%sonic%','%corsa%',
     '%clio%','%208%','%308%'
   ]);

-- wash_transactions.vehicle_class snapshot widens with the same values
-- (free text column from migration_047 — no constraint to change).

-- ---------- 3. subscriptions: priced category ----------------------
alter table public.subscriptions
  add column if not exists priced_category text not null default 'saloon';
alter table public.subscriptions
  drop constraint if exists subscriptions_priced_category_check;
alter table public.subscriptions
  add constraint subscriptions_priced_category_check
  check (priced_category in ('compact','saloon','suv','large'));
comment on column public.subscriptions.priced_category is
  'migration_055: category the pack was priced at (largest registered at purchase). For gift/referral packs, the cap: giver''s/referrer''s priced category.';

-- Backfill from the owner's largest live vehicle category (test data
-- only today; gift/referral use the same approximation).
update public.subscriptions s
   set priced_category = coalesce((
     select v.body_class from public.vehicles v
      where v.owner_id = s.owner_id
        and v.removed_at is null
      order by public.category_rank(v.body_class) desc
      limit 1), 'saloon');

-- Vehicles larger than the live pack's priced category start pending.
update public.vehicles v
   set pending_activation = true
 where v.removed_at is null
   and exists (
     select 1 from public.subscriptions s
      where s.owner_id = v.owner_id
        and s.status = 'active'
        and s.renews_at > now()
        and s.plan_id not in ('referral','gift')
        and public.category_rank(v.body_class)
            > public.category_rank(s.priced_category));

-- ---------- 4. partner category rates ------------------------------
alter table public.partners
  add column if not exists settlement_rate_compact integer not null default 1500,
  add column if not exists settlement_rate_large   integer not null default 3000;
alter table public.partners
  alter column settlement_rate_saloon set default 2000,
  alter column settlement_rate_suv    set default 2500;
update public.partners
   set settlement_rate_compact = 1500,
       settlement_rate_saloon  = 2000,
       settlement_rate_suv     = 2500,
       settlement_rate_large   = 3000,
       settlement_rate         = 2000;

-- ---------- 5. payment_intents: purpose / category / top-up --------
alter table public.payment_intents
  add column if not exists purpose      text not null default 'plan',
  add column if not exists category     text,
  add column if not exists vehicle_id   uuid references public.vehicles (id) on delete set null,
  add column if not exists topup_amount int  not null default 0;
alter table public.payment_intents
  drop constraint if exists payment_intents_purpose_check;
alter table public.payment_intents
  add constraint payment_intents_purpose_check
  check (purpose in ('plan','category_topup'));
alter table public.payment_intents
  drop constraint if exists payment_intents_category_check;
alter table public.payment_intents
  add constraint payment_intents_category_check
  check (category is null
         or category in ('compact','saloon','suv','large'));
comment on column public.payment_intents.topup_amount is
  'migration_055: rollover top-up (purpose=plan) or mid-cycle category top-up (purpose=category_topup) included in expected_kobo.';

-- ---------- 6. pending-activation trigger --------------------------
-- The owner can UPDATE their own vehicle rows (RLS "own vehicles"),
-- so pending_activation is recomputed here on every write:
--  * live paid pack exists → pending iff category > priced category
--    (a subscriber can never clear it by hand);
--  * no live pack → pending is left exactly as it was (expiry must
--    not launder a pending car into a cheap renewal; renewal itself
--    reprices by largest car and the mint clears it).
create or replace function public.enforce_vehicle_pending()
returns trigger
language plpgsql security definer set search_path = public as $$
declare
  v_priced text;
begin
  select s.priced_category into v_priced
    from subscriptions s
   where s.owner_id = new.owner_id
     and s.status = 'active'
     and s.renews_at > now()
     and s.plan_id not in ('referral','gift')
   order by s.created_at desc
   limit 1;
  if found then
    new.pending_activation :=
      public.category_rank(new.body_class)
        > public.category_rank(v_priced);
  elsif tg_op = 'INSERT' then
    new.pending_activation := false;
  else
    new.pending_activation := old.pending_activation;
  end if;
  return new;
end;
$$;
drop trigger if exists vehicles_category_pending on public.vehicles;
create trigger vehicles_category_pending
  before insert or update on public.vehicles
  for each row execute function public.enforce_vehicle_pending();

-- ---------- 7. freeze + approval carry the category rates ----------
-- (migration_047 bodies + compact/large columns and new rates.)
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
  NEW.settlement_rate_compact := OLD.settlement_rate_compact;
  NEW.settlement_rate_saloon  := OLD.settlement_rate_saloon;
  NEW.settlement_rate_suv     := OLD.settlement_rate_suv;
  NEW.settlement_rate_large   := OLD.settlement_rate_large;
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
         partner_id, settlement_rate,
         settlement_rate_compact, settlement_rate_saloon,
         settlement_rate_suv, settlement_rate_large,
         address, area, lga, state, gps, hours, services,
         bays, daily_capacity, years_operating, staff_count,
         cac_type, cac_number,
         bank_name, bank_account_last4, bank_code,
         bank_account_number, bank_account_name,
         status, approved_at)
  values
        (v_pid, v_app.ref, v_app.car_wash_name, v_app.owner_name, v_app.phone,
         v_app.whatsapp, v_app.email,
         v_pid, 2000,
         1500, 2000, 2500, 3000,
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

-- ---------- 8. inspect: category + pending flag --------------------
-- (migration_047 bodies; vehicles jsonb gains pending_activation,
-- removed cars excluded, priced_category returned. DROP + CREATE:
-- adding a return column changes the return type.)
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
  vehicles         jsonb,
  priced_category  text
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
      null::uuid, null::text, null::text, null::int, null::int,
      null::jsonb, null::text;
    return;
  end if;
  if v_tok.used_at is not null then
    return query select false, 'already-used'::text,
      null::uuid, null::text, null::text, null::int, null::int,
      null::jsonb, null::text;
    return;
  end if;
  if v_tok.expires_at < now() then
    return query select false, 'expired'::text,
      null::uuid, null::text, null::text, null::int, null::int,
      null::jsonb, null::text;
    return;
  end if;

  select * into v_sub from subscriptions where id = v_tok.subscription_id;
  if not found then
    return query select false, 'bad-token'::text,
      null::uuid, null::text, null::text, null::int, null::int,
      null::jsonb, null::text;
    return;
  end if;
  if v_sub.status <> 'active' then
    return query select false, 'inactive'::text,
      null::uuid, null::text, null::text, null::int, null::int,
      null::jsonb, null::text;
    return;
  end if;
  if v_sub.washes_remaining <= 0 then
    return query select false, 'no-washes'::text,
      null::uuid, null::text, null::text, null::int, null::int,
      null::jsonb, null::text;
    return;
  end if;

  select name into v_name from profiles where id = v_tok.subscriber_id;

  return query select true, null::text,
    v_sub.id, coalesce(nullif(v_name, ''), 'Subscriber'),
    v_sub.plan_name, v_sub.washes_remaining, v_sub.washes_total,
    (select coalesce(jsonb_agg(
              jsonb_build_object('id', v.id, 'label', v.label,
                                 'plate', v.plate,
                                 'body_class', v.body_class,
                                 'pending_activation',
                                   v.pending_activation)
              order by v.created_at), '[]'::jsonb)
       from vehicles v
      where v.owner_id = v_tok.subscriber_id
        and v.removed_at is null),
    v_sub.priced_category;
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
  vehicles         jsonb,
  priced_category  text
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
      null::uuid, null::text, null::text, null::int, null::int,
      null::jsonb, null::text;
    return;
  end if;

  select * into v_tok from wash_tokens where code_hash = p_code_hash;
  if not found then
    insert into wash_code_attempts (partner_id) values (v_partner.id);
    return query select false, 'bad-code'::text,
      null::uuid, null::text, null::text, null::int, null::int,
      null::jsonb, null::text;
    return;
  end if;
  if v_tok.used_at is not null then
    insert into wash_code_attempts (partner_id) values (v_partner.id);
    return query select false, 'already-used'::text,
      null::uuid, null::text, null::text, null::int, null::int,
      null::jsonb, null::text;
    return;
  end if;
  if v_tok.expires_at < now() then
    return query select false, 'expired'::text,
      null::uuid, null::text, null::text, null::int, null::int,
      null::jsonb, null::text;
    return;
  end if;

  select * into v_sub from subscriptions where id = v_tok.subscription_id;
  if not found then
    return query select false, 'bad-code'::text,
      null::uuid, null::text, null::text, null::int, null::int,
      null::jsonb, null::text;
    return;
  end if;
  if v_sub.status <> 'active' then
    return query select false, 'inactive'::text,
      null::uuid, null::text, null::text, null::int, null::int,
      null::jsonb, null::text;
    return;
  end if;
  if v_sub.washes_remaining <= 0 then
    return query select false, 'no-washes'::text,
      null::uuid, null::text, null::text, null::int, null::int,
      null::jsonb, null::text;
    return;
  end if;

  select name into v_name from profiles where id = v_tok.subscriber_id;

  return query select true, null::text,
    v_sub.id, coalesce(nullif(v_name, ''), 'Subscriber'),
    v_sub.plan_name, v_sub.washes_remaining, v_sub.washes_total,
    (select coalesce(jsonb_agg(
              jsonb_build_object('id', v.id, 'label', v.label,
                                 'plate', v.plate,
                                 'body_class', v.body_class,
                                 'pending_activation',
                                   v.pending_activation)
              order by v.created_at), '[]'::jsonb)
       from vehicles v
      where v.owner_id = v_tok.subscriber_id
        and v.removed_at is null),
    v_sub.priced_category;
end;
$$;
revoke all on function public.inspect_wash_code(text) from public, anon;
grant execute on function public.inspect_wash_code(text)
  to authenticated, service_role;

-- ---------- 9. redeem: category rate + pending/cap guards ----------
-- (migration_047 bodies. Rate = category_partner_rate of the car
-- washed — the locked ₦1,500/₦2,000/₦2,500/₦3,000 ladder; partner
-- rate columns mirror it for display. Pending cars refuse; a car
-- above the pack's priced category refuses — that backstop is what
-- caps gift/referral washes at the giver's/referrer's category.
-- Removed cars are invisible to selection.)
create or replace function public.redeem_wash(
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

  -- Which car is being washed? The category (and therefore the rate)
  -- comes from the subscriber's own registration, never negotiation.
  -- Pending-activation cars are not washable; auto-selection only
  -- considers washable cars.
  if p_vehicle_id is not null then
    select * into v_vehicle from vehicles
     where id = p_vehicle_id and owner_id = v_tok.subscriber_id
       and removed_at is null;
    if not found then
      raise exception 'vehicle not registered to this subscriber';
    end if;
    if v_vehicle.pending_activation then
      raise exception 'vehicle pending activation';
    end if;
  elsif (select count(*) from vehicles
          where owner_id = v_tok.subscriber_id
            and removed_at is null
            and not pending_activation) > 1 then
    raise exception 'select the vehicle being washed';
  else
    select * into v_vehicle from vehicles
     where owner_id = v_tok.subscriber_id
       and removed_at is null
       and not pending_activation
     order by created_at limit 1;
    if not found and exists (select 1 from vehicles
                              where owner_id = v_tok.subscriber_id
                                and removed_at is null) then
      raise exception 'vehicle pending activation';
    end if;
  end if;
  v_class := coalesce(v_vehicle.body_class, 'saloon');
  -- Category cap backstop: no car above the pack's priced category,
  -- on paid, gift and referral packs alike.
  if public.category_rank(v_class)
       > public.category_rank(v_sub.priced_category) then
    raise exception 'vehicle above the plan category';
  end if;
  v_rate := public.category_partner_rate(v_class);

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
            || ' · ' || public.category_label(v_class),
          v_rate, v_wash_id::text, 'pending_settlement');

  return query select v_wash_id, v_sub.washes_remaining;
end;
$$;
revoke all on function public.redeem_wash(text, text, text, uuid)
  from public, anon;
grant execute on function public.redeem_wash(text, text, text, uuid)
  to authenticated, service_role;

create or replace function public.redeem_wash_by_code(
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
     where id = p_vehicle_id and owner_id = v_tok.subscriber_id
       and removed_at is null;
    if not found then
      raise exception 'vehicle not registered to this subscriber';
    end if;
    if v_vehicle.pending_activation then
      raise exception 'vehicle pending activation';
    end if;
  elsif (select count(*) from vehicles
          where owner_id = v_tok.subscriber_id
            and removed_at is null
            and not pending_activation) > 1 then
    raise exception 'select the vehicle being washed';
  else
    select * into v_vehicle from vehicles
     where owner_id = v_tok.subscriber_id
       and removed_at is null
       and not pending_activation
     order by created_at limit 1;
    if not found and exists (select 1 from vehicles
                              where owner_id = v_tok.subscriber_id
                                and removed_at is null) then
      raise exception 'vehicle pending activation';
    end if;
  end if;
  v_class := coalesce(v_vehicle.body_class, 'saloon');
  if public.category_rank(v_class)
       > public.category_rank(v_sub.priced_category) then
    raise exception 'vehicle above the plan category';
  end if;
  v_rate := public.category_partner_rate(v_class);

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
            || ' · ' || public.category_label(v_class),
          v_rate, v_wash_id::text, 'pending_settlement');

  return query select v_wash_id, v_sub.washes_remaining;
end;
$$;
revoke all on function public.redeem_wash_by_code(text, text, text, uuid)
  from public, anon;
grant execute on function public.redeem_wash_by_code(text, text, text, uuid)
  to authenticated, service_role;

-- ---------- 10. credential minting refuses all-pending ------------
-- (migration_054 bodies + one guard: if the subscriber has cars but
-- every one is pending activation, no QR/code is issued. No cars at
-- all still mints — legacy behaviour; redeem settles at saloon.)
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
  if exists (select 1 from vehicles
              where owner_id = v_sub.owner_id and removed_at is null)
     and not exists (select 1 from vehicles
                      where owner_id = v_sub.owner_id
                        and removed_at is null
                        and not pending_activation
                        and public.category_rank(body_class)
                            <= public.category_rank(v_sub.priced_category))
  then
    raise exception 'vehicle pending activation';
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
  if exists (select 1 from vehicles
              where owner_id = v_sub.owner_id and removed_at is null)
     and not exists (select 1 from vehicles
                      where owner_id = v_sub.owner_id
                        and removed_at is null
                        and not pending_activation
                        and public.category_rank(body_class)
                            <= public.category_rank(v_sub.priced_category))
  then
    raise exception 'vehicle pending activation';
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

-- ---------- 11. purchase mint: priced category + rollover top-up --
-- (migration_054 body + p_category / p_topup_amount. The 5-arg
-- version is dropped; the 7-arg defaults keep old 5-named-arg calls
-- working — they price at saloon, exactly the legacy anchor they
-- paid. Price is recomputed here from category_pricing, never taken
-- from the caller: subscriptions.amount = category plan price,
-- payments.amount = category price + top-up charged (promo discount
-- ignored, as before).
--
-- Priced category = greatest(p_category, largest NON-pending car):
-- a caller can never mint below the category of cars already
-- washable. Pending larger cars activate only when p_category
-- covers them AND the rollover top-up charged covers the amount due
-- recomputed at mint; on shortfall the old priced category stands
-- and larger cars stay pending (credits are never underpriced).)
drop function if exists public.topup_subscription_for(uuid, text, text, text, int);
create function public.topup_subscription_for(
  p_user_id      uuid,
  p_plan_id      text,
  p_method       text default 'card',
  p_reference    text default null,
  p_bonus_washes int  default 0,
  p_category     text default null,
  p_topup_amount int  default 0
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
  v_category   text;
  v_price      int;
  v_source     subscriptions%rowtype;
  v_rolled     int := 0;
  v_due        int := 0;
  v_ref_cat    text;
begin
  select * into v_plan from plans where id = p_plan_id;
  if not found then raise exception 'unknown plan'; end if;
  if v_plan.id in ('referral', 'gift') then raise exception 'unknown plan'; end if;

  -- Washes bought with real money in THIS mint (A-M1).
  v_paid := case when p_method in ('promo', 'demo') then 0
                 else v_plan.washes end;

  v_category := case when p_category in ('compact','saloon','suv','large')
                     then p_category else 'saloon' end;
  -- Never mint below the largest already-washable car.
  select v.body_class into v_ref_cat
    from vehicles v
   where v.owner_id = p_user_id
     and v.removed_at is null
     and not v.pending_activation
   order by public.category_rank(v.body_class) desc
   limit 1;
  if v_ref_cat is not null
     and public.category_rank(v_ref_cat)
         > public.category_rank(v_category) then
    v_category := v_ref_cat;
  end if;
  v_price := v_plan.washes * public.category_per_wash(v_category)
             + (v_plan.amount - v_plan.washes * 2500);

  select * into v_sub from subscriptions
   where owner_id = p_user_id
     and status = 'active'
     and renews_at > v_now
     and plan_id not in ('referral', 'gift')
   order by created_at desc
   limit 1
   for update;

  if found then
    v_source := v_sub;
    v_rolled := greatest(0, v_sub.washes_remaining);
    v_due := greatest(0,
      (public.category_per_wash(v_category)
       - public.category_per_wash(v_sub.priced_category)) * v_rolled);
    if coalesce(p_topup_amount, 0) < v_due then
      -- Rollover top-up underpaid (credits grew since initiate):
      -- keep the old priced category; larger cars stay pending.
      v_category := v_sub.priced_category;
      v_price := v_plan.washes * public.category_per_wash(v_category)
                 + (v_plan.amount - v_plan.washes * 2500);
    end if;
    update subscriptions
       set washes_total      = washes_total + v_plan.washes,
           washes_remaining  = washes_remaining + v_plan.washes,
           paid_washes_total = paid_washes_total + v_paid,
           plan_id           = v_plan.id,
           plan_name         = v_plan.name,
           amount            = v_price,
           priced_category   = v_category,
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
        v_source := v_old;
        v_rolled := greatest(0, v_old.washes_remaining);
        v_due := greatest(0,
          (public.category_per_wash(v_category)
           - public.category_per_wash(v_old.priced_category)) * v_rolled);
        if coalesce(p_topup_amount, 0) < v_due then
          v_category := v_old.priced_category;
          v_price := v_plan.washes * public.category_per_wash(v_category)
                     + (v_plan.amount - v_plan.washes * 2500);
        end if;
        update subscriptions
           set washes_total      = washes_remaining + v_plan.washes,
               washes_remaining  = washes_remaining + v_plan.washes,
               paid_washes_total = least(coalesce(v_old.paid_washes_total, 0),
                                         v_old.washes_remaining) + v_paid,
               plan_id           = v_plan.id,
               plan_name         = v_plan.name,
               amount            = v_price,
               priced_category   = v_category,
               status            = 'active',
               started_at        = v_now,
               renews_at         = v_until
         where id = v_old.id;
        v_id := v_old.id;
      end if;
    end if;

    if v_id is null then
      insert into subscriptions
        (owner_id, plan_id, plan_name, amount, priced_category,
         washes_total, washes_remaining, paid_washes_total,
         status, started_at, renews_at)
      values
        (p_user_id, v_plan.id, v_plan.name, v_price, v_category,
         v_plan.washes, v_plan.washes, v_paid,
         'active', v_now, v_until)
      returning id into v_id;
    end if;
  end if;

  -- Pending flags follow the (possibly repriced) live pack. The
  -- subscription update above lands first, so the vehicles trigger
  -- recomputes against the new priced category.
  update vehicles
     set pending_activation =
           public.category_rank(body_class)
             > public.category_rank(v_category)
   where owner_id = p_user_id
     and removed_at is null;

  if coalesce(p_bonus_washes, 0) > 0 then
    update subscriptions
       set washes_total     = washes_total + p_bonus_washes,
           washes_remaining = washes_remaining + p_bonus_washes
     where id = v_id;
  end if;

  insert into payments
    (subscription_id, owner_id, amount, plan_name, method, reference)
  values
    (v_id, p_user_id, v_price + greatest(0, coalesce(p_topup_amount, 0)),
     v_plan.name, p_method,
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
      select s.plan_id, s.priced_category
        into v_ref_plan, v_ref_cat
        from subscriptions s
       where s.owner_id = v_referrer
         and s.plan_id not in ('referral', 'gift')
         and coalesce(s.paid_washes_total, 0) > 0
       order by s.renews_at desc, s.created_at desc, s.id desc
       limit 1;
      if v_ref_plan is not null then
        select referral_bonus into v_ref_bonus from plans where id = v_ref_plan;
      end if;
      -- Bonus washes cap at the referrer's priced category; with no
      -- paid pack on record, fall back to their largest car, else
      -- saloon.
      if v_ref_cat is null then
        select v.body_class into v_ref_cat
          from vehicles v
         where v.owner_id = v_referrer
           and v.removed_at is null
         order by public.category_rank(v.body_class) desc
         limit 1;
        v_ref_cat := coalesce(v_ref_cat, 'saloon');
      end if;
      insert into subscriptions
        (owner_id, plan_id, plan_name, amount, priced_category,
         washes_total, washes_remaining, paid_washes_total,
         status, started_at, renews_at)
      values
        (v_referrer, 'referral', 'Referral Bonus', 0, v_ref_cat,
         coalesce(v_ref_bonus, 1), coalesce(v_ref_bonus, 1), 0,
         'active', v_now, v_now + interval '30 days');
    end if;
  end if;

  return v_id;
end;
$$;
revoke all on function public.topup_subscription_for(uuid, text, text, text, int, text, int)
  from public, anon, authenticated;
grant execute on function public.topup_subscription_for(uuid, text, text, text, int, text, int)
  to service_role;

-- ---------- 12. mid-cycle category top-up --------------------------
-- Service-role only: called by /api/paystack/initiate (free case,
-- amount 0) and by activation after the Paystack amount check.
-- Recomputes the amount due from live data; an underpayment refuses
-- rather than activating. Idempotent via payments.reference UNIQUE.
create or replace function public.apply_category_topup(
  p_user_id    uuid,
  p_vehicle_id uuid,
  p_category   text,
  p_amount     int,
  p_reference  text
)
returns uuid
language plpgsql security definer set search_path = public as $$
declare
  v_vehicle vehicles%rowtype;
  v_sub     subscriptions%rowtype;
  v_due     int;
  v_now     timestamptz := now();
begin
  if p_category not in ('compact','saloon','suv','large') then
    raise exception 'unknown category';
  end if;
  select * into v_vehicle from vehicles
   where id = p_vehicle_id and owner_id = p_user_id
     and removed_at is null
   for update;
  if not found then raise exception 'vehicle not found'; end if;
  if v_vehicle.body_class <> p_category then
    raise exception 'category mismatch';
  end if;
  if not v_vehicle.pending_activation then
    raise exception 'vehicle already covered';
  end if;

  select * into v_sub from subscriptions
   where owner_id = p_user_id
     and status = 'active'
     and renews_at > v_now
     and plan_id not in ('referral','gift')
   order by created_at desc
   limit 1
   for update;
  if not found then raise exception 'no active plan'; end if;

  v_due := greatest(0,
    (public.category_per_wash(p_category)
     - public.category_per_wash(v_sub.priced_category))
    * greatest(0, v_sub.washes_remaining));
  if coalesce(p_amount, 0) < v_due then
    raise exception 'top-up underpaid';
  end if;

  update subscriptions
     set priced_category = p_category
   where id = v_sub.id;

  -- Trigger recomputes against the new priced category: this car
  -- (and any other at or below it) clears; larger cars stay pending.
  update vehicles
     set pending_activation =
           public.category_rank(body_class)
             > public.category_rank(p_category)
   where owner_id = p_user_id
     and removed_at is null;

  insert into payments
    (subscription_id, owner_id, amount, plan_name, method, reference)
  values
    (v_sub.id, p_user_id, greatest(0, coalesce(p_amount, 0)),
     'Category top-up', 'paystack',
     coalesce(p_reference, 'WS-TOP-' || gen_random_uuid()::text));

  return v_sub.id;
end;
$$;
revoke all on function public.apply_category_topup(uuid, uuid, text, int, text)
  from public, anon, authenticated;
grant execute on function public.apply_category_topup(uuid, uuid, text, int, text)
  to service_role;

-- ---------- 13. gift wash: cap at the giver's priced category -----
-- (migration_037 body; the gift pack records the giver's priced
-- category and redeem's backstop enforces it.)
create or replace function public.gift_wash(p_recipient_email text)
returns uuid
language plpgsql security definer set search_path = public as $$
declare
  v_giver     uuid := auth.uid();
  v_recipient profiles%rowtype;
  v_sub       subscriptions%rowtype;
  v_giver_nm  text;
  v_new_sub   uuid;
  v_gift_id   uuid;
  v_now       timestamptz := now();
begin
  if v_giver is null then raise exception 'not signed in'; end if;

  select * into v_recipient from profiles
   where lower(email) = lower(trim(p_recipient_email));
  if not found then
    raise exception 'No WashSMART account found for that email — ask them to sign up first.';
  end if;
  if v_recipient.id = v_giver then
    raise exception 'You cannot gift a wash to yourself.';
  end if;

  select * into v_sub from subscriptions
   where owner_id = v_giver
     and status = 'active'
     and renews_at > v_now
     and plan_id not in ('referral', 'gift')
   order by created_at desc
   limit 1
   for update;
  if not found then raise exception 'You need an active plan to gift a wash.'; end if;

  perform 1 from plans where id = v_sub.plan_id and guest_wash;
  if not found then raise exception 'Guest wash is a Premium perk.'; end if;
  if v_sub.washes_remaining <= 0 then raise exception 'No washes left to gift.'; end if;

  -- Once per cycle: the current cycle window ends at renews_at.
  perform 1 from wash_gifts
   where giver_id = v_giver
     and giver_subscription_id = v_sub.id
     and created_at > v_sub.renews_at - interval '30 days';
  if found then raise exception 'You have already gifted a wash this cycle.'; end if;

  -- Move the wash: out of the giver's pack, into a 30-day gift credit
  -- capped at the giver's priced category.
  update subscriptions
     set washes_total     = washes_total - 1,
         washes_remaining = washes_remaining - 1
   where id = v_sub.id;

  insert into subscriptions
    (owner_id, plan_id, plan_name, amount, priced_category,
     washes_total, washes_remaining, status, started_at, renews_at)
  values
    (v_recipient.id, 'gift', 'Gift Wash', 0, v_sub.priced_category,
     1, 1, 'active', v_now, v_now + interval '30 days')
  returning id into v_new_sub;

  insert into wash_gifts
    (giver_id, recipient_id, giver_subscription_id, gift_subscription_id)
  values
    (v_giver, v_recipient.id, v_sub.id, v_new_sub)
  returning id into v_gift_id;

  select name into v_giver_nm from profiles where id = v_giver;
  insert into notifications (user_id, kind, title, body, link, audience)
  values (
    v_recipient.id,
    'gift_received',
    'You received a gift wash 🎁',
    coalesce(nullif(v_giver_nm, ''), 'A WashSMART subscriber') ||
      ' sent you 1 free wash, valid for 30 days. Book your wash at any WashSMART partner.',
    '/app',
    'subscriber'
  );

  return v_gift_id;
end;
$$;
revoke all on function public.gift_wash(text) from public, anon;
grant execute on function public.gift_wash(text) to authenticated;


-- ===================================================================
-- Settlement fee removed (Mm, 2026-12-22): category rates are NET to
-- partner; WashSMART margin is the subscriber/partner spread only.
-- generate_settlement copied from migration_052 with v_fee := 0.
-- ===================================================================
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
  select coalesce(sum(amount), 0),
         count(*) filter (where label not like 'Extras session%'),
         array_agg(id)
    into v_gross, v_washes, v_ids
    from (
      select id, amount, label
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

  v_fee := 0;  -- no WashSMART fee: category rates are net to partner (Mm, 2026-12-22)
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


-- Extras session pay (Mm, 2026-12-22): redeem_extras_session copied
-- from migration_038 + ₦2,500 ledger entry, net to partner.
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

  -- Only the partner who performed the wash can attach the session.
  perform 1 from partners
   where id = v_tx.partner_id and user_id = auth.uid();
  if not found then raise exception 'not authorized for this partner'; end if;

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

  -- Extras session pay: flat ₦2,500 net to partner (Mm, 2026-12-22),
  -- settled in the normal twice-monthly cycle.
  insert into ledger_entries (partner_id, kind, label, amount, ref, status)
  values (v_tx.partner_id, 'wash_earning',
          'Extras session — wash ' || left(p_wash_id::text, 8),
          2500, p_wash_id::text, 'pending_settlement');
end;
$$;
revoke all on function public.redeem_extras_session(uuid) from public, anon;
grant execute on function public.redeem_extras_session(uuid) to authenticated;

-- ===================================================================
-- VERIFICATION (run separately after this migration; expect:
-- 4 pricing rows at 2000/1500, 2500/2000, 3000/2500, 3500/3000;
-- body_class counts across the 4 categories; every partner on
-- 1500/2000/2500/3000; priced_category present on all subscriptions;
-- pending vehicles only where a live pack prices below the car):
--
-- select * from public.category_pricing order by rank;
-- select body_class, count(*) from public.vehicles
--  where removed_at is null group by 1 order by 1;
-- select settlement_rate_compact, settlement_rate_saloon,
--        settlement_rate_suv, settlement_rate_large, count(*)
--   from public.partners group by 1,2,3,4;
-- select priced_category, count(*) from public.subscriptions group by 1;
-- select count(*) as pending_vehicles from public.vehicles
--  where pending_activation and removed_at is null;
-- select column_name from information_schema.columns
--  where table_name = 'payment_intents'
--    and column_name in ('purpose','category','vehicle_id','topup_amount');
-- select proname, pg_get_function_identity_arguments(oid)
--   from pg_proc
--  where proname in ('topup_subscription_for','apply_category_topup',
--                    'redeem_wash','inspect_wash_token','gift_wash',
--                    'generate_settlement')
--  order by 1,2;
-- ===================================================================
