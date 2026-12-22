-- ============ migration_058: integrity locks =====================
-- Decision (Mm, 2026-12-22, "fix"): two leaks found live the night
-- category pricing shipped.
--
-- LOCK 1 — plan car-cap enforcement. A subscriber registered 4 cars
-- pre-plan, bought Basic (covers 1 car) and every car stayed
-- washable. Covered cars are now the first N active vehicles by
-- created_at (N = the pack's plan car_limit: basic 1, standard 2,
-- premium 3, premium_plus 4), computed at read time — no stored
-- flag, so removing a covered car promotes the next oldest
-- automatically. Over-cap cars refuse at redeem, show disabled /
-- not-covered at inspect, and credential minting refuses when no
-- covered washable car exists (mirrors the migration_055 pending
-- guard). This supersedes the old "downgrade: over-cap cars stay
-- washable" rule — enforcement applies on downgrade too. Gift /
-- referral packs carry no car_limit of their own, so they inherit
-- the owner's live paid pack cap when one exists (no cap when the
-- owner has no live paid pack — nothing else is washable then
-- beyond the bonus itself, still category-capped by 055).
--
-- LOCK 2 — raise-only category. The profile chips let a subscriber
-- set a GLE to Compact/Saloon. A trigger now clamps body_class up
-- to classify_vehicle_label(label) — the SQL mirror of
-- lib/vehicle-class.ts classifyVehicleLabel(), token/phrase lists
-- generated from that file (INCLUDING alpha-prefix model codes:
-- RX350 -> rx, and the migration_057 additions). Raising above
-- detection stays free. Admin (is_admin), service-role and direct
-- SQL (auth.uid() null) writes bypass the clamp so Support can
-- still correct a genuinely mis-detected car downward. Existing
-- below-detection rows are lifted to their detected category.
-- KEEP THE LISTS IN SYNC: editing lib/vehicle-class.ts means
-- re-issuing classify_vehicle_label() here (and vice versa).
--
-- Idempotent: safe to re-run. The app feature-detects this
-- migration (integrity_locks_active() probe) and behaves exactly
-- as before until it runs — deploy code first, run this when ready.
--
-- Bodies copied from migration_055 (inspect / redeem / mint) with
-- only the covered-car guard added.

-- ---------- 1. SQL classifier (mirror of lib/vehicle-class.ts) ----
create or replace function public.classify_vehicle_label(p_label text)
returns text
language plpgsql immutable as $$
declare
  v_s      text := ' ' || lower(coalesce(p_label, '')) || ' ';
  v_tokens text[];
begin
  -- Tokens split on [^a-z0-9-]+, plus the alpha prefix of model
  -- codes carrying engine digits (RX350 -> rx, NX200t -> nx) —
  -- exactly the TS tokenisation.
  select coalesce(array_agg(t), '{}') into v_tokens
    from (select distinct x.t
            from (select raw as t
                    from regexp_split_to_table(v_s, '[^a-z0-9-]+') raw
                   where raw <> ''
                  union all
                  select regexp_replace(raw, '[0-9]+[a-z]?$', '')
                    from regexp_split_to_table(v_s, '[^a-z0-9-]+') raw
                   where raw <> ''
                     and length(regexp_replace(
                           raw, '[0-9]+[a-z]?$', '')) >= 2
                     and regexp_replace(raw, '[0-9]+[a-z]?$', '')
                         <> raw) x) d;

  if v_tokens && array[
      'prado', 'sequoia', 'tundra', 'tacoma', 'hilux', 'ranger',
      'frontier', 'navara', 'pickup', 'pick-up', 'truck', 'highlander',
      'pilot', 'palisade', 'telluride', 'traverse', 'explorer',
      'pathfinder', 'armada', 'patrol', 'tahoe', 'suburban', 'escalade',
      'yukon', 'navigator', 'qx80', 'fortuner', '4runner', 'everest',
      'pajero', 'sienna', 'odyssey', 'carnival', 'hiace', 'minivan', 'gx',
      'lx', 'gls', 'x7', 'q7', 'discovery', 'defender', 'durango', 'cx-9',
      'cx9', 'landcruiser', 'touareg', 'xc90', 'q8', 'qx60', 'mdx',
      'cx-90', 'cx90', '5008', 'staria', 'coaster', 'g63', 'g65', 'g500',
      'g550'] then
    return 'large';
  end if;
  -- "Range Rover Evoque/Velar" are crossovers, not full-size: the
  -- large-phrase check is skipped when an SUV token is present.
  if not (v_tokens && array[
      'rav4', 'cr-v', 'crv', 'hr-v', 'hrv', 'venza', 'evoque', 'velar',
      'x1', 'x3', 'x5', 'x6', 'gla', 'glb', 'glc', 'gle', 'q3', 'q5',
      'tucson', 'sportage', 'sorento', 'seltos', 'creta', 'escape', 'edge',
      'murano', 'rogue', 'xterra', 'forester', 'outback', 'crosstrek',
      'cx-3', 'cx-30', 'cx-5', 'cx-50', 'outlander', 'wrangler',
      'cherokee', 'compass', 'equinox', 'nx', 'rx', 'ux', 'rz', 'cx3',
      'cx5', 'cx30', 'cx50', 'suv', 'crossover', '4x4', 'c-hr', 'chr',
      'qashqai', 'juke', 'asx', 'tiguan', 'xc60', 'macan', 'cayenne', 'x2',
      'x4', 'kona', 'tiggo', 'h6', 'jolion', 'coolray', 'atto',
      'territory', 'rush', 'vitara', 'zr-v', 'zrv', 'rdx', '3008',
      'duster', 'jimny'])
     and exists (select 1
                   from unnest(array[
      'g-wagon', 'g wagon', 'g-class', 'land cruiser', 'range rover',
      'grand cherokee l', 'pick up']) p
                  where position(p in v_s) > 0) then
    return 'large';
  end if;
  if v_tokens && array[
      'picanto', 'morning', 'i10', 'i20', 'i30', 'yaris', 'vitz', 'fit',
      'jazz', 'rio', 'micra', 'alto', 'spark', 'accent', 'atos', 'eon',
      'kwid', 'celerio', 'swift', 'baleno', 'polo', 'golf', 'fiesta',
      'aygo', 'twingo', 'sandero', 'logan', 'demio', 'mazda2', 'note',
      'march', 'aveo', 'sonic', 'corsa', 'clio', '208', '308'] then
    return 'compact';
  end if;
  if v_tokens && array[
      'rav4', 'cr-v', 'crv', 'hr-v', 'hrv', 'venza', 'evoque', 'velar',
      'x1', 'x3', 'x5', 'x6', 'gla', 'glb', 'glc', 'gle', 'q3', 'q5',
      'tucson', 'sportage', 'sorento', 'seltos', 'creta', 'escape', 'edge',
      'murano', 'rogue', 'xterra', 'forester', 'outback', 'crosstrek',
      'cx-3', 'cx-30', 'cx-5', 'cx-50', 'outlander', 'wrangler',
      'cherokee', 'compass', 'equinox', 'nx', 'rx', 'ux', 'rz', 'cx3',
      'cx5', 'cx30', 'cx50', 'suv', 'crossover', '4x4', 'c-hr', 'chr',
      'qashqai', 'juke', 'asx', 'tiguan', 'xc60', 'macan', 'cayenne', 'x2',
      'x4', 'kona', 'tiggo', 'h6', 'jolion', 'coolray', 'atto',
      'territory', 'rush', 'vitara', 'zr-v', 'zrv', 'rdx', '3008',
      'duster', 'jimny']
     or exists (select 1
                  from unnest(array[
      'santa fe', 'x-trail', 'grand cherokee', 'corolla cross',
      'eclipse cross', 'grand vitara', 'mg zs', 'mg hs']) p
                 where position(p in v_s) > 0) then
    return 'suv';
  end if;
  return 'saloon';
end;
$$;
revoke all on function public.classify_vehicle_label(text)
  from public, anon;
grant execute on function public.classify_vehicle_label(text)
  to authenticated, service_role;

-- ---------- 2. covered-car helpers ---------------------------------
create or replace function public.plan_car_limit(p_plan_id text)
returns int
language sql stable security definer set search_path = public as $$
  select coalesce(
    (select car_limit from plans where id = p_plan_id),
    case p_plan_id when 'basic' then 1 when 'standard' then 2
                   when 'premium' then 3 when 'premium_plus' then 4
                   end);
$$;

-- Is this vehicle inside the first-N covered set for the pack?
-- Position is computed (created_at, id tiebreak) — never stored —
-- so removal promotes the next car with no bookkeeping.
create or replace function public.vehicle_covered(
  p_owner_id   uuid,
  p_vehicle_id uuid,
  p_plan_id    text
)
returns boolean
language plpgsql stable security definer set search_path = public as $$
declare
  v_cap int := public.plan_car_limit(p_plan_id);
begin
  if v_cap is null then
    -- Gift/referral pack: inherit the owner's live paid pack cap.
    select p.car_limit into v_cap
      from subscriptions s
      join plans p on p.id = s.plan_id
     where s.owner_id = p_owner_id
       and s.status = 'active'
       and s.renews_at > now()
       and s.plan_id not in ('referral', 'gift')
     order by s.created_at desc
     limit 1;
  end if;
  if v_cap is null then
    return true;  -- no cap applies (no live paid pack)
  end if;
  return exists (
    select 1
      from (select id,
                   row_number() over (order by created_at, id) as rn
              from vehicles
             where owner_id = p_owner_id
               and removed_at is null) ranked
     where ranked.id = p_vehicle_id
       and ranked.rn <= v_cap);
end;
$$;
revoke all on function public.plan_car_limit(text),
  public.vehicle_covered(uuid, uuid, text) from public, anon;
grant execute on function public.plan_car_limit(text),
  public.vehicle_covered(uuid, uuid, text)
  to authenticated, service_role;

-- Feature-detect probe for the app (fail-soft gate): existence of
-- this function is the signal; it simply returns true.
create or replace function public.integrity_locks_active()
returns boolean
language sql immutable as $$ select true $$;
revoke all on function public.integrity_locks_active() from public;
grant execute on function public.integrity_locks_active()
  to anon, authenticated, service_role;

-- ---------- 3. lift existing below-detection rows ------------------
-- (e.g. the GLE registered as Compact/Saloon on 2026-12-22.)
-- Runs as the SQL-editor role, so the clamp trigger below — created
-- after this — is not what does the lifting; pending_activation is
-- recomputed by the migration_055 trigger on these updates.
update public.vehicles v
   set body_class = public.classify_vehicle_label(v.label)
 where v.removed_at is null
   and public.category_rank(v.body_class)
       < public.category_rank(public.classify_vehicle_label(v.label));

-- ---------- 4. raise-only category trigger -------------------------
-- Clamp, don't reject: saveVehicles() rewrites every vehicle row on
-- any profile edit, so an exception here would block unrelated
-- edits (removing another car, fixing a plate) over one row. The
-- UI disables below-detection chips once this migration is live,
-- so honest flows never see the clamp; direct-API attempts are
-- silently corrected to the detected category.
create or replace function public.enforce_vehicle_category_floor()
returns trigger
language plpgsql security definer set search_path = public as $$
declare
  v_detected text;
begin
  -- Support/admin corrections, service-role server writes and
  -- direct SQL keep full control (admin vehicle edits go through
  -- the "vehicles admin" RLS policy as an is_admin user).
  if auth.uid() is null
     or coalesce(auth.role(), '') = 'service_role'
     or public.is_admin() then
    return new;
  end if;
  v_detected := public.classify_vehicle_label(new.label);
  if public.category_rank(new.body_class)
       < public.category_rank(v_detected) then
    new.body_class := v_detected;
  end if;
  return new;
end;
$$;
drop trigger if exists vehicles_category_floor on public.vehicles;
create trigger vehicles_category_floor
  before insert or update of body_class, label on public.vehicles
  for each row execute function public.enforce_vehicle_category_floor();
-- Trigger order note: vehicles_category_floor fires before
-- vehicles_category_pending (name order), so pending_activation is
-- recomputed from the clamped category.

-- ---------- 5. inspect: covered flag per vehicle -----------------
-- (migration_055 bodies; vehicles jsonb gains 'covered'.)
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
                                   v.pending_activation,
                                 'covered',
                                   public.vehicle_covered(
                                     v_tok.subscriber_id, v.id,
                                     v_sub.plan_id))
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
                                   v.pending_activation,
                                 'covered',
                                   public.vehicle_covered(
                                     v_tok.subscriber_id, v.id,
                                     v_sub.plan_id))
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

-- ---------- 6. redeem: over-cap cars refuse ----------------------
-- (migration_055 bodies + covered guard. Auto-selection only
-- considers covered, non-pending cars.)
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
    if not public.vehicle_covered(
         v_tok.subscriber_id, v_vehicle.id, v_sub.plan_id) then
      raise exception 'vehicle not covered by plan';
    end if;
  elsif (select count(*) from vehicles
          where owner_id = v_tok.subscriber_id
            and removed_at is null
            and not pending_activation
            and public.vehicle_covered(
                  v_tok.subscriber_id, id, v_sub.plan_id)) > 1 then
    raise exception 'select the vehicle being washed';
  else
    select * into v_vehicle from vehicles
     where owner_id = v_tok.subscriber_id
       and removed_at is null
       and not pending_activation
       and public.vehicle_covered(
             v_tok.subscriber_id, id, v_sub.plan_id)
     order by created_at limit 1;
    if not found and exists (select 1 from vehicles
                              where owner_id = v_tok.subscriber_id
                                and removed_at is null) then
      if exists (select 1 from vehicles v
                  where v.owner_id = v_tok.subscriber_id
                    and v.removed_at is null
                    and v.pending_activation
                    and public.vehicle_covered(
                          v_tok.subscriber_id, v.id, v_sub.plan_id)) then
        raise exception 'vehicle pending activation';
      end if;
      raise exception 'vehicle not covered by plan';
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
    if not public.vehicle_covered(
         v_tok.subscriber_id, v_vehicle.id, v_sub.plan_id) then
      raise exception 'vehicle not covered by plan';
    end if;
  elsif (select count(*) from vehicles
          where owner_id = v_tok.subscriber_id
            and removed_at is null
            and not pending_activation
            and public.vehicle_covered(
                  v_tok.subscriber_id, id, v_sub.plan_id)) > 1 then
    raise exception 'select the vehicle being washed';
  else
    select * into v_vehicle from vehicles
     where owner_id = v_tok.subscriber_id
       and removed_at is null
       and not pending_activation
       and public.vehicle_covered(
             v_tok.subscriber_id, id, v_sub.plan_id)
     order by created_at limit 1;
    if not found and exists (select 1 from vehicles
                              where owner_id = v_tok.subscriber_id
                                and removed_at is null) then
      if exists (select 1 from vehicles v
                  where v.owner_id = v_tok.subscriber_id
                    and v.removed_at is null
                    and v.pending_activation
                    and public.vehicle_covered(
                          v_tok.subscriber_id, v.id, v_sub.plan_id)) then
        raise exception 'vehicle pending activation';
      end if;
      raise exception 'vehicle not covered by plan';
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

-- ---------- 7. minting refuses with no covered washable car -------
-- (migration_055 bodies + covered condition in the guard.)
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
                        and public.vehicle_covered(
                              v_sub.owner_id, id, v_sub.plan_id)
                        and public.category_rank(body_class)
                            <= public.category_rank(v_sub.priced_category))
  then
    if exists (select 1 from vehicles v
                where v.owner_id = v_sub.owner_id
                  and v.removed_at is null
                  and v.pending_activation
                  and public.vehicle_covered(
                        v_sub.owner_id, v.id, v_sub.plan_id)) then
      raise exception 'vehicle pending activation';
    end if;
    raise exception 'vehicle not covered by plan';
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
                        and public.vehicle_covered(
                              v_sub.owner_id, id, v_sub.plan_id)
                        and public.category_rank(body_class)
                            <= public.category_rank(v_sub.priced_category))
  then
    if exists (select 1 from vehicles v
                where v.owner_id = v_sub.owner_id
                  and v.removed_at is null
                  and v.pending_activation
                  and public.vehicle_covered(
                        v_sub.owner_id, v.id, v_sub.plan_id)) then
      raise exception 'vehicle pending activation';
    end if;
    raise exception 'vehicle not covered by plan';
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

-- ===================================================================
-- VERIFICATION (run separately after this migration; expect:
-- classify checks saloon/suv/large/compact as labelled; zero
-- below-detection rows; covered positions 1..N true, N+1 false):
--
-- select public.classify_vehicle_label('Toyota Camry')        as camry,      -- saloon
--        public.classify_vehicle_label('Lexus RX350')         as rx350,      -- suv
--        public.classify_vehicle_label('Mercedez Benz GLE450') as gle450,     -- suv
--        public.classify_vehicle_label('Toyota Highlander')   as highlander, -- large
--        public.classify_vehicle_label('Lexus GX460')         as gx460,      -- large
--        public.classify_vehicle_label('Toyota Corolla Cross') as corolla_x, -- suv
--        public.classify_vehicle_label('Range Rover Velar')   as velar,      -- suv
--        public.classify_vehicle_label('Kia Picanto')         as picanto;    -- compact
-- select count(*) as below_detection
--   from public.vehicles
--  where removed_at is null
--    and public.category_rank(body_class)
--        < public.category_rank(public.classify_vehicle_label(label));
-- select v.label, v.body_class,
--        public.vehicle_covered(v.owner_id, v.id, 'basic')    as basic_covered,
--        public.vehicle_covered(v.owner_id, v.id, 'standard') as standard_covered
--   from public.vehicles v
--  where v.removed_at is null
--  order by v.owner_id, v.created_at;
-- select proname from pg_proc
--  where proname in ('classify_vehicle_label', 'vehicle_covered',
--                    'plan_car_limit', 'integrity_locks_active',
--                    'enforce_vehicle_category_floor')
--  order by 1;
-- ===================================================================
