-- ============ migration_061: gap-audit batch 2 (2026-12-24) ======
-- DB-side fixes from the 2026-12-24 app gaps audit. App-layer halves
-- shipped in the same deploy; until this runs, extras-by-attendant,
-- extras-only settlement, the top-up covered backstop and the
-- wash-code lockout log behave as before (the app already handles
-- both the old raise and the new sentinel).
--
--  8.  apply_category_topup refuses a car outside the plan car-cap
--      (top-up sold for a car that still could not wash).
--  11. redeem_extras_session: attendant may attach (042 allowed it,
--      055 regressed to owner-only), subscription row locked for the
--      one-per-cycle check, attendant stamped. generate_settlement:
--      extras-only windows settle instead of raising at washes=0.
--  12. Agent commission already counts paid washes only
--      (wash_is_paid, migrations 052/054) — verified, no change;
--      self-attribution is blocked in the submit route. The
--      verification block below proves the live definitions.
--  13. redeem_wash_by_code returns a sentinel for invalid/used
--      codes so the failed-attempt log commits and the 5-in-15-min
--      lockout actually trips on direct-RPC guessing.
--
-- Run as one transaction in the Supabase SQL Editor. Idempotent:
-- functions are CREATE OR REPLACE. Verification SELECTs are at the
-- end, commented out.

begin;

-- ---------- 11a. extras: attendant allowed, cycle check locked ----
create or replace function public.redeem_extras_session(p_wash_id uuid)
returns void
language plpgsql security definer set search_path = public as $$
declare
  v_tx    wash_transactions%rowtype;
  v_sub   subscriptions%rowtype;
  v_plan  plans%rowtype;
  v_staff partner_staff%rowtype;
begin
  select * into v_tx from wash_transactions where id = p_wash_id for update;
  if not found then raise exception 'wash not found'; end if;

  -- migration_061 (item 11): owner OR active attendant of the wash's
  -- partner may attach the session. migration_042 allowed this;
  -- migration_055's copy regressed to owner-only, so attendant-run
  -- washes silently lost the ₦2,500 session the verify page offered.
  perform 1 from partners
   where id = v_tx.partner_id and user_id = auth.uid();
  if not found then
    select * into v_staff from partner_staff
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

  -- Lock the subscription row so the one-per-cycle check below is
  -- serialised: two concurrent attaches on different washes of the
  -- same pack can no longer both pass it (item 11 race).
  select * into v_sub from subscriptions where id = v_tx.subscription_id for update;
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
         type   = 'Premium Plus Wash + Extras',
         -- Stamp the attendant who attached it, like washes are
         -- stamped at redeem (never overwrite the redeem stamp).
         scanned_by_staff_id = coalesce(scanned_by_staff_id, v_staff.id),
         scanned_by_name     = coalesce(scanned_by_name, v_staff.name)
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

-- ---------- 11b. settlement: extras-only windows settle ----------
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
  -- migration_061 (item 11): an extras-only window must settle —
  -- the ₦2,500 session is real partner pay with zero washes beside
  -- it. Only a window with NO claimed entries at all is an error.
  if v_ids is null then
    raise exception 'No pending earnings for this partner in that window.';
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

-- ---------- 8. top-up: covered-car backstop ----------------------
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

  -- migration_061 (item 8): a top-up cannot activate a car outside
  -- the plan's car-cap — it would still refuse at redeem. The quote
  -- path refuses first; this is the DB backstop.
  if not public.vehicle_covered(p_user_id, p_vehicle_id, v_sub.plan_id) then
    raise exception 'vehicle not covered by plan';
  end if;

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

-- ---------- 13. wash-code lockout log survives -------------------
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
  -- migration_061 (item 13): invalid/used codes RETURN a sentinel
  -- row (wash_id null, washes_remaining -1 invalid / -2 used)
  -- instead of raising — raising rolled back the wash_code_attempts
  -- insert, so direct-RPC guessing never tripped the lockout. The
  -- app maps the sentinel to the same failure reasons as before.
  if not found then
    insert into wash_code_attempts (partner_id) values (v_partner.id);
    return query select null::uuid, -1;
    return;
  end if;
  if v_tok.used_at is not null then
    insert into wash_code_attempts (partner_id) values (v_partner.id);
    return query select null::uuid, -2;
    return;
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

commit;

-- ===================================================================
-- VERIFICATION (run separately after this migration):
--
-- -- extras + settlement + top-up + redeem bodies carry the fixes:
-- select proname,
--        position('v_staff' in pg_get_functiondef(oid)) > 0 as extras_attendant,
--        position('v_ids is null' in pg_get_functiondef(oid)) > 0 as extras_only_settles,
--        position('vehicle_covered(p_user_id' in pg_get_functiondef(oid)) > 0 as topup_covered_guard,
--        position('null::uuid, -1' in pg_get_functiondef(oid)) > 0 as code_sentinel
--   from pg_proc
--  where proname in ('redeem_extras_session','generate_settlement',
--                    'apply_category_topup','redeem_wash_by_code');
--
-- -- item 12: commission counting already paid-only (052/054):
-- select proname,
--        position('wash_is_paid' in pg_get_functiondef(oid)) > 0 as paid_only
--   from pg_proc
--  where proname in ('agent_referrals','admin_agent_overview');
