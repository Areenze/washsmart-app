-- ============ migration_063: security audit 2026-12-27 ============
-- DB-side fixes from the comprehensive security audit. App-layer
-- halves shipped in the deploy before this file (verify-phone routes
-- are service-role-only, support selects explicit columns, suspended
-- owners blocked from staff management in the API, extras client
-- handles the sentinel row). Until this runs, those code fixes hold
-- and the DB behaves as before.
--
--  1. wash_extras_status_by_code: close the unlimited 6-digit-code
--     guessing oracle (lockout + attempt log, sentinel returns so
--     the attempt row commits — the migration_061 lesson).
--  2. phone_verifications: drop client policy (service-role only).
--  3. Freeze triggers: changing phone clears phone_verified;
--     partners.email frozen.
--  4. Tickets: reporter cannot read internal_notes (column grant),
--     cannot delete / reopen / reprioritise own ticket; admin notes
--     via RPC.
--  5. admin_audit_log: insert/select only, own admin_id, no edits.
--  6. profiles: no self-DELETE; INSERT sanitised (no self-granted
--     phone_verified / referral squatting on a fresh row).
--  7. Storage: public read only for partners/ photos, never
--     applications/; upload path back to applications/draft-*.
--  8. redeem_extras_session: suspended partner cannot attach extras.
--  9. notify_admins: caller must own a ticket, internal link only,
--     length caps. validate_promo_code: revoke anon/public.
-- 10. partners.password_hash dropped (dead column, never used;
--     aborts the whole transaction if any value is non-null).
-- 11. Staff PIN attempts: atomic reservation RPC so concurrent
--     bursts cannot all pass under the lockout ceiling.
--
-- Run as ONE transaction in the Supabase SQL Editor. Idempotent —
-- safe to re-run from the top. Any failure rolls everything back.
-- Verification SELECTs are at the end, commented out; run them
-- after and check the expected values in the comments.

begin;

-- ---------- 1. extras-by-code oracle -> lockout + attempt log ----
-- Latest definition was migration_042: no code_entry_locked check,
-- no wash_code_attempts insert, raise on miss = clean hit/miss
-- oracle over the 900k code space. Mirrors inspect_wash_code (058).
create or replace function public.wash_extras_status_by_code(p_code_hash text)
returns table (
  plan_id          text,
  plan_name        text,
  extras_available boolean,
  extras_used_at   timestamptz
)
language plpgsql security definer set search_path = public as $$
declare
  v_partner partners%rowtype;
  v_tok     wash_tokens%rowtype;
  v_sub     subscriptions%rowtype;
  v_plan    plans%rowtype;
  v_used    timestamptz;
begin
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
    if exists (select 1 from profiles where id = auth.uid() and is_admin) then
      select * into v_tok from wash_tokens where code_hash = p_code_hash;
      if not found then
        return query select null::text, null::text, false, null::timestamptz;
        return;
      end if;
    else
      raise exception 'not authorized';
    end if;
  else
    if public.code_entry_locked(v_partner.id) then
      return query select null::text, null::text, false, null::timestamptz;
      return;
    end if;
    select * into v_tok from wash_tokens where code_hash = p_code_hash;
    if not found or v_tok.used_at is not null then
      -- RETURN, not raise, so this attempt row commits (061 lesson).
      insert into wash_code_attempts (partner_id) values (v_partner.id);
      return query select null::text, null::text, false, null::timestamptz;
      return;
    end if;
    if v_tok.expires_at < now() then
      return query select null::text, null::text, false, null::timestamptz;
      return;
    end if;
  end if;

  select * into v_sub from subscriptions where id = v_tok.subscription_id;
  if not found then
    return query select null::text, null::text, false, null::timestamptz;
    return;
  end if;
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
  to authenticated, service_role;

-- ---------- 2. phone_verifications: service-role only ------------
-- Was FOR ALL own-row (migration_023): read pin_id, erase send
-- caps, reset attempts, rebind pending row to any number and get
-- it marked verified. Routes now use the service role for every op.
drop policy if exists "phone_verifications own" on public.phone_verifications;
-- (RLS stays enabled with no policies = deny-all for clients.)

-- ---------- 3. freeze triggers: phone change clears verified ----
-- Based on latest definitions: freeze_profile_sensitive (035),
-- freeze_partner_sensitive (055). Additions marked audit-063.
create or replace function public.freeze_profile_sensitive()
returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is null or public.is_admin() then
    return NEW;
  end if;
  NEW.email             := OLD.email;
  NEW.terms_accepted_at := OLD.terms_accepted_at;
  -- audit-063: a changed number is unverified until re-proved.
  if NEW.phone is distinct from OLD.phone then
    NEW.phone_verified    := false;
    NEW.phone_verified_at := null;
  end if;
  if not coalesce(OLD.phone_verified, false)
     and coalesce(NEW.phone_verified, false) then
    NEW.phone_verified    := false;
    NEW.phone_verified_at := OLD.phone_verified_at;
  end if;
  if OLD.referred_by is not null then
    NEW.referred_by := OLD.referred_by;
  elsif NEW.referred_by is not null then
    if NEW.referred_by = NEW.id
       or not exists (select 1 from profiles p
                       where p.id = NEW.referred_by
                         and p.referral_code is not null) then
      NEW.referred_by := null;
    end if;
  end if;
  if OLD.referral_code is not null then
    NEW.referral_code := OLD.referral_code;
  end if;
  return NEW;
end;
$$;

create or replace function public.freeze_partner_sensitive()
returns trigger
language plpgsql security definer set search_path = public as $$
begin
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
  -- audit-063: login-identity email is not self-service editable.
  NEW.email              := OLD.email;
  -- audit-063: a changed number is unverified until re-proved.
  if NEW.phone is distinct from OLD.phone then
    NEW.phone_verified    := false;
    NEW.phone_verified_at := null;
  end if;
  if not coalesce(OLD.phone_verified, false)
     and coalesce(NEW.phone_verified, false) then
    NEW.phone_verified    := false;
    NEW.phone_verified_at := OLD.phone_verified_at;
  end if;
  return NEW;
end;
$$;

-- ---------- 4. tickets: internal_notes + workflow freeze ---------
-- Split own FOR ALL (migration_016) into select/insert/update;
-- no reporter DELETE. Column grant removes internal_notes from
-- every authenticated SELECT (admin reads via RPC below); app
-- already selects explicit columns.
drop policy if exists "tickets own" on public.tickets;
drop policy if exists "tickets own select" on public.tickets;
create policy "tickets own select" on public.tickets
  for select using (auth.uid() = subscriber_id);
drop policy if exists "tickets own insert" on public.tickets;
create policy "tickets own insert" on public.tickets
  for insert with check (auth.uid() = subscriber_id);
drop policy if exists "tickets own update" on public.tickets;
create policy "tickets own update" on public.tickets
  for update using (auth.uid() = subscriber_id)
  with check (auth.uid() = subscriber_id);

revoke select on public.tickets from authenticated, anon;
grant select (
  id, subscriber_id, partner_id, wash_id, category, subject,
  description, status, priority, resolved_at, created_at, updated_at
) on public.tickets to authenticated;

create or replace function public.admin_ticket_internal_notes(p_ticket_id uuid)
returns text
language plpgsql security definer set search_path = public as $$
declare v_notes text;
begin
  if not public.is_admin() then
    return null;
  end if;
  select internal_notes into v_notes from tickets where id = p_ticket_id;
  return coalesce(v_notes, '');
end;
$$;
revoke all on function public.admin_ticket_internal_notes(uuid) from public, anon;
grant execute on function public.admin_ticket_internal_notes(uuid)
  to authenticated, service_role;

-- Extend the strip trigger: non-admins cannot move status,
-- priority, or the linked partner/wash/reporter after creation.
create or replace function public.strip_ticket_admin_fields()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if not public.is_admin() then
    if TG_OP = 'INSERT' then
      NEW.internal_notes := '';
      NEW.status := 'open';
    else
      NEW.internal_notes := OLD.internal_notes;
      NEW.status         := OLD.status;
      NEW.priority       := OLD.priority;
      NEW.subscriber_id  := OLD.subscriber_id;
      NEW.partner_id     := OLD.partner_id;
      NEW.wash_id        := OLD.wash_id;
      NEW.resolved_at    := OLD.resolved_at;
    end if;
  end if;
  return NEW;
end $$;

-- ---------- 5. admin_audit_log: append-only ----------------------
drop policy if exists "admin audit admin" on public.admin_audit_log;
drop policy if exists "admin audit select" on public.admin_audit_log;
create policy "admin audit select" on public.admin_audit_log
  for select using (public.is_admin());
drop policy if exists "admin audit insert" on public.admin_audit_log;
create policy "admin audit insert" on public.admin_audit_log
  for insert with check (public.is_admin() and admin_id = auth.uid());
-- No update/delete policies: audit rows cannot be edited or erased
-- by any client session, admin included.

-- ---------- 6. profiles: no self-delete, sanitised insert --------
drop policy if exists "profiles own" on public.profiles;
drop policy if exists "profiles own select" on public.profiles;
create policy "profiles own select" on public.profiles
  for select using (auth.uid() = id);
drop policy if exists "profiles own insert" on public.profiles;
create policy "profiles own insert" on public.profiles
  for insert with check (auth.uid() = id);
drop policy if exists "profiles own update" on public.profiles;
create policy "profiles own update" on public.profiles
  for update using (auth.uid() = id) with check (auth.uid() = id);
-- No own DELETE policy (admin policy unchanged).

create or replace function public.sanitize_profile_insert()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is null or public.is_admin() then
    return NEW;
  end if;
  -- A client-inserted profile (handle_new_user normally creates it)
  -- starts unverified, unattributed, with no referral code.
  NEW.phone_verified    := false;
  NEW.phone_verified_at := null;
  NEW.referral_code     := null;
  NEW.referred_by       := null;
  NEW.is_admin          := false;
  return NEW;
end $$;
drop trigger if exists profiles_sanitize_insert on public.profiles;
create trigger profiles_sanitize_insert
  before insert on public.profiles
  for each row execute function public.sanitize_profile_insert();

-- ---------- 7. storage: applications/ photos not public ----------
drop policy if exists "partner-photos public read" on storage.objects;
create policy "partner-photos public read" on storage.objects
  for select using (
    bucket_id = 'partner-photos'
    and (storage.foldername(name))[1] = 'partners'
  );
-- This stops anonymous LISTING/enumeration of applications/* via
-- the Storage API. It does not make the bucket private: public-URL
-- fetches still serve any object whose exact path is known (paths
-- carry timestamp+random). Full privacy needs a separate private
-- bucket + signed URLs — flagged in the audit report, not done
-- here because admin/applicant flows use public URLs today.

drop policy if exists "partner-photos application upload" on storage.objects;
create policy "partner-photos application upload" on storage.objects
  for insert with check (
    bucket_id = 'partner-photos'
    and (storage.foldername(name))[1] = 'applications'
    and (storage.foldername(name))[2] like 'draft-%'
    and name ~* '\.(jpg|jpeg|png|webp|gif)$'
  );

-- ---------- 8. redeem_extras_session: approved partner only ------
-- (Body generated from migration_061, status checks added.)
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
  -- audit 2026-12-27: suspended shops cannot attach extras either.
  perform 1 from partners
   where id = v_tx.partner_id and user_id = auth.uid()
     and status = 'approved';
  if not found then
    select * into v_staff from partner_staff
     where partner_id = v_tx.partner_id
       and user_id = auth.uid()
       and active
       and exists (select 1 from partners p
                    where p.id = v_tx.partner_id
                      and p.status = 'approved');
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
grant execute on function public.redeem_extras_session(uuid)
  to authenticated, service_role;

-- ---------- 9. notify_admins gate + promo oracle revoke ----------
create or replace function public.notify_admins(
  p_kind text, p_title text,
  p_body text default '', p_link text default null
) returns integer
language plpgsql security definer set search_path = public as $$
declare v_count integer := 0;
begin
  if p_kind not in ('ticket_new', 'ticket_reply') then
    raise exception 'kind not allowed for admin notifications';
  end if;
  -- audit-063: only a user with a real ticket may raise admin
  -- alerts, the link must be internal, and lengths are capped.
  if coalesce(auth.role(), '') <> 'service_role'
     and not public.is_admin()
     and not exists (select 1 from tickets t
                      where t.subscriber_id = auth.uid()) then
    raise exception 'not authorized';
  end if;
  if p_link is not null
     and (p_link not like '/%' or p_link like '//%' or p_link like '%\%') then
    p_link := null;
  end if;
  insert into public.notifications (user_id, kind, title, body, link, audience)
  select p.id, p_kind, left(p_title, 200), left(coalesce(p_body, ''), 1000),
         left(p_link, 300), 'admin'
    from public.profiles p
   where p.is_admin;
  get diagnostics v_count = row_count;
  return v_count;
end $$;
revoke all on function public.notify_admins(text, text, text, text)
  from public, anon;
grant execute on function public.notify_admins(text, text, text, text)
  to authenticated, service_role;

revoke all on function public.validate_promo_code(text, text)
  from public, anon;
grant execute on function public.validate_promo_code(text, text)
  to authenticated, service_role;

-- ---------- 10. drop dead partners.password_hash -----------------
do $$
declare v_nonnull integer;
begin
  if exists (select 1 from information_schema.columns
              where table_schema = 'public'
                and table_name = 'partners'
                and column_name = 'password_hash') then
    execute 'select count(*) from public.partners where password_hash is not null'
      into v_nonnull;
    if v_nonnull > 0 then
      raise exception 'partners.password_hash has % non-null values — investigate before dropping', v_nonnull;
    end if;
  end if;
end $$;
alter table public.partners drop column if exists password_hash;

-- ---------- 11. staff PIN attempts: atomic reservation -----------
-- One transaction: advisory lock per partner, count, insert.
-- Returns true when this attempt may proceed to PIN verification.
-- The staff-login route calls this when present and falls back to
-- count-then-insert until this migration runs.
create or replace function public.reserve_staff_login_attempt(
  p_partner_id text, p_max integer, p_window_minutes integer
) returns text
language plpgsql security definer set search_path = public as $$
declare v_count integer; v_id text;
begin
  perform pg_advisory_xact_lock(hashtext('staff-login:' || p_partner_id));
  select count(*) into v_count
    from staff_login_attempts
   where partner_id = p_partner_id
     and attempted_at > now() - make_interval(mins => p_window_minutes);
  if v_count >= p_max then
    return null;
  end if;
  insert into staff_login_attempts (partner_id) values (p_partner_id)
    returning id::text into v_id;
  return v_id;
end;
$$;
-- Route deletes the reserved row on successful sign-in, so the
-- ceiling still counts failures only, as before.
revoke all on function public.reserve_staff_login_attempt(text, integer, integer)
  from public, anon, authenticated;
grant execute on function public.reserve_staff_login_attempt(text, integer, integer)
  to service_role;

commit;

-- ================= verification (run after, expect noted values) =
-- 1. phone_verifications policies: expect 0 rows
-- select policyname from pg_policies
--  where schemaname='public' and tablename='phone_verifications';
-- 2. tickets policies: expect own select/insert/update + admin
-- select policyname, cmd from pg_policies
--  where schemaname='public' and tablename='tickets' order by 1;
-- 3. audit policies: expect select + insert only
-- select policyname, cmd from pg_policies
--  where schemaname='public' and tablename='admin_audit_log';
-- 4. profiles policies: expect own select/insert/update + admin, no DELETE for own
-- select policyname, cmd from pg_policies
--  where schemaname='public' and tablename='profiles' order by 1;
-- 5. password_hash gone: expect 0
-- select count(*) from information_schema.columns
--  where table_schema='public' and table_name='partners'
--    and column_name='password_hash';
-- 6. extras oracle logs attempts: expect true
-- select pg_get_functiondef(oid) like '%wash_code_attempts%'
--   from pg_proc where proname='wash_extras_status_by_code';
-- 7. storage read policy scoped: expect partners-only qual
-- select policyname, qual from pg_policies
--  where schemaname='storage' and tablename='objects'
--    and policyname='partner-photos public read';
-- 8. backup schema check (drop manually only if sweep verified):
-- select nspname from pg_namespace where nspname='backup_sweep_20261030';
