-- ============ migration_060: money-integrity fixes (2026-12-24) ====
-- Four holes from the 2026-12-24 app gaps audit. App-layer halves
-- shipped in the same deploy and protect the live app before this
-- runs; this migration makes the database itself enforce them.
--
--  1. Category bypass on first purchase: the mint RPC raised
--     priced_category to the largest NON-pending car. Before a first
--     purchase every car is non-pending, so adding a Large car
--     between checkout initiate (₦8,000 Compact Basic) and payment
--     minted a Large pack — partner paid ₦3,000/wash on ₦2,000
--     received. Mint now prices at the PAID category exactly; the
--     raise survives only against a live/grace pack, capped at that
--     pack's priced category. Larger cars re-pend (top-up/renewal).
--  2. Promo redemption atomicity is enforced app-side (claim before
--     mint via record_promo_redemption_for's conditional used_count
--     bump + UNIQUE redemption row; stale-discount intent TTL in
--     activation). No DB change needed here.
--  3. Car-swap bypass by editing in place: label/plate UPDATEs now
--     count against the same 2-changes-per-cycle budget as inserts
--     (logged in vehicle_additions). Colour/category-only edits are
--     free; admin/service-role/direct-SQL bypass preserved.
--  4. Referral bonus paid on free mints, capped by an unpaid car:
--     reward now requires real money in THIS mint (v_paid > 0) and
--     caps at the referrer's PAID priced category; no
--     largest-registered-car fallback, and no bonus (and no
--     referrals row) until the referrer has paid for a pack.
--
-- Run as one transaction in the Supabase SQL Editor. Idempotent:
-- functions are CREATE OR REPLACE, triggers DROP IF EXISTS first.
-- Verification SELECTs are at the end, commented out.

begin;

-- ---------- 1+4. mint RPC: paid category exact, referral paid-only --
create or replace function public.topup_subscription_for(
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
  v_source_cat text;
begin
  select * into v_plan from plans where id = p_plan_id;
  if not found then raise exception 'unknown plan'; end if;
  if v_plan.id in ('referral', 'gift') then raise exception 'unknown plan'; end if;

  -- Washes bought with real money in THIS mint (A-M1).
  v_paid := case when p_method in ('promo', 'demo') then 0
                 else v_plan.washes end;

  v_category := case when p_category in ('compact','saloon','suv','large')
                     then p_category else 'saloon' end;
  -- migration_060 (hole 1): mint at the PAID category exactly. The
  -- old raise-to-largest-non-pending-car rule let a first purchase
  -- mint above the paid category (before any pack exists every car
  -- is non-pending, so a Large car added between initiate and
  -- payment was washed at Large partner rates on a Compact payment).
  -- The raise now applies only against a live/grace source pack and
  -- never above that pack's priced category — cars already washable
  -- under a paid pack stay washable, nothing unpaid is granted.
  -- Larger cars are re-pended by the pending-flag update below.
  select s.priced_category into v_source_cat
    from subscriptions s
   where s.owner_id = p_user_id
     and s.status = 'active'
     and s.renews_at > v_now
     and s.plan_id not in ('referral', 'gift')
   order by s.created_at desc
   limit 1;
  if v_source_cat is null then
    select s.priced_category into v_source_cat
      from subscriptions s
      join plans gp on gp.id = s.plan_id
     where s.owner_id = p_user_id
       and s.status in ('active', 'expired')
       and s.renews_at <= v_now
       and s.washes_remaining > 0
       and s.plan_id not in ('referral', 'gift')
       and s.renews_at + make_interval(days => gp.grace_days) > v_now
     order by s.renews_at desc
     limit 1;
  end if;
  if v_source_cat is not null then
    select v.body_class into v_ref_cat
      from vehicles v
     where v.owner_id = p_user_id
       and v.removed_at is null
       and not v.pending_activation
     order by public.category_rank(v.body_class) desc
     limit 1;
    if v_ref_cat is not null
       and public.category_rank(v_ref_cat)
           > public.category_rank(v_category)
       and public.category_rank(v_ref_cat)
           <= public.category_rank(v_source_cat) then
      v_category := v_ref_cat;
    end if;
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

  -- ---- refer-a-friend reward (first PAID purchase only) ----
  -- migration_060 (hole 4): v_paid > 0 means real money funded this
  -- mint. 100%-promo and demo mints no longer trigger the reward
  -- (previously farmable with alt accounts + free codes), and the
  -- bonus cap is the referrer's PAID priced category only — the
  -- largest-registered-car fallback is gone. If the referrer has
  -- never paid for a pack, no bonus is granted yet and no referrals
  -- row is written, so a later paid purchase can still reward.
  select referred_by, email into v_referrer, v_email
    from profiles where id = p_user_id;
  if v_paid > 0 and v_referrer is not null and v_referrer <> p_user_id then
    select s.plan_id, s.priced_category
      into v_ref_plan, v_ref_cat
      from subscriptions s
     where s.owner_id = v_referrer
       and s.plan_id not in ('referral', 'gift')
       and coalesce(s.paid_washes_total, 0) > 0
     order by s.renews_at desc, s.created_at desc, s.id desc
     limit 1;
    if v_ref_plan is not null then
    insert into referrals
      (referrer_id, referee_id, referee_email, status, rewarded_at)
    values
      (v_referrer, p_user_id, coalesce(v_email, ''), 'rewarded', v_now)
    on conflict (referee_id) do nothing
    returning id into v_ref_row;
    if v_ref_row is not null then
      -- Tier + cap from the referrer's most recent PAID plan (looked
      -- up above, before the referrals row was written).
      select referral_bonus into v_ref_bonus from plans where id = v_ref_plan;
      v_ref_cat := coalesce(v_ref_cat, 'compact');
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
  end if;

  return v_id;
end;
$$;
revoke all on function public.topup_subscription_for(uuid, text, text, text, int, text, int)
  from public, anon, authenticated;
grant execute on function public.topup_subscription_for(uuid, text, text, text, int, text, int)
  to service_role;

-- ---------- 3. vehicle identity edits count as car changes ----------
-- An identity change = normalised label or plate actually changes.
-- saveVehicles() rewrites every row on any profile save, so unchanged
-- values must never count. Budget mirrors migration_049/054 inserts:
-- within the live pack's cycle window, inserts + identity edits may
-- not exceed car_limit + 2. No live pack → onboarding edits are free
-- (still logged, like inserts always were).
create or replace function public.vehicle_identity_changed(
  p_old_label text, p_old_plate text, p_new_label text, p_new_plate text
)
returns boolean
language sql immutable set search_path = public as $$
  select lower(btrim(coalesce(p_old_label, '')))
           is distinct from lower(btrim(coalesce(p_new_label, '')))
      or public.normalize_plate(coalesce(p_old_plate, ''))
           is distinct from public.normalize_plate(coalesce(p_new_plate, ''));
$$;

create or replace function public.enforce_vehicle_identity_budget()
returns trigger
language plpgsql security definer set search_path = public as $$
declare
  v_cap   int;
  v_start timestamptz;
  v_end   timestamptz;
  v_used  int;
  c_swaps constant int := 2; -- Mm: 2 swaps per cycle
begin
  -- Support/admin corrections, service-role server writes and direct
  -- SQL keep full control (same bypass as the category-floor trigger).
  if auth.uid() is null
     or coalesce(auth.role(), '') = 'service_role'
     or public.is_admin() then
    return new;
  end if;
  if not public.vehicle_identity_changed(old.label, old.plate, new.label, new.plate) then
    return new;
  end if;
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
  if v_cap is null then
    return new; -- no live pack: onboarding, no cycle budget
  end if;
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
  return new;
end;
$$;
drop trigger if exists vehicles_identity_budget on public.vehicles;
create trigger vehicles_identity_budget
  before update of label, plate on public.vehicles
  for each row execute function public.enforce_vehicle_identity_budget();

create or replace function public.log_vehicle_identity_edit()
returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if public.vehicle_identity_changed(old.label, old.plate, new.label, new.plate) then
    insert into public.vehicle_additions (owner_id, vehicle_id)
    values (new.owner_id, new.id);
  end if;
  return new;
end;
$$;
drop trigger if exists vehicles_log_identity_edit on public.vehicles;
create trigger vehicles_log_identity_edit
  after update of label, plate on public.vehicles
  for each row execute function public.log_vehicle_identity_edit();

commit;

-- ---------- verification (run separately after the above) ----------
-- select proname from pg_proc
--  where proname in ('topup_subscription_for',
--                    'enforce_vehicle_identity_budget',
--                    'log_vehicle_identity_edit',
--                    'vehicle_identity_changed');
-- select tgname from pg_trigger
--  where tgname in ('vehicles_identity_budget',
--                   'vehicles_log_identity_edit')
--    and not tgisinternal;
-- -- mint body carries both fixes:
-- select prosrc like '%v_source_cat%' as hole1_fix,
--        prosrc like '%v_paid > 0%'  as hole4_fix
--   from pg_proc where proname = 'topup_subscription_for';
