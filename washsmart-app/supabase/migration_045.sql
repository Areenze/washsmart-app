-- ⛔ HISTORICAL — DO NOT RE-RUN (m-17, 2026-12-17). Superseded by
-- migration_047 (vehicle-class rates ₦1,700/₦2,000): this file's
-- approve_partner_application writes the dead ₦2,500 flat
-- settlement_rate. Kept verbatim for migration history only; the
-- live definition is migration_047's. Header comment only — body
-- intentionally untouched.
-- migration_045 — settlement bank details at partner onboarding.
--
-- Until now the application form collected NO bank details, and the
-- partners table held only bank_name + bank_account_last4 with no
-- screen anywhere able to fill them — settlement details would have
-- been chased by phone at payout time. Now:
--   1. The application wizard gains a Settlement step: bank (from
--      Paystack's bank list), account number, and the account name
--      resolved via Paystack's account-resolution API (or typed
--      manually if resolution is unavailable — bank_verified flags
--      which path was taken).
--   2. Approval copies the bank details onto the partner record,
--      including the full account number (needed for the manual
--      Phase-1 transfers) and the last-4 for display.
--   3. The new partner bank columns join the migration_035 freeze
--      list: a partner can never rewrite their own settlement bank
--      via the API — changes are admin/service-role only, so a
--      settlement cannot be quietly diverted.
--   4. The public partner_directory view is untouched: it selects
--      explicit columns and gains none of the bank fields.

alter table public.partner_applications
  add column if not exists bank_code          text,
  add column if not exists bank_name          text,
  add column if not exists bank_account_number text,
  add column if not exists bank_account_name  text,
  add column if not exists bank_verified      boolean not null default false;

alter table public.partners
  add column if not exists bank_code          text,
  add column if not exists bank_account_number text,
  add column if not exists bank_account_name  text;

-- ---------- freeze the new bank columns (extends migration_035) ----------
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

-- ---------- approval copies bank details (extends migration_030) ----------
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
         address, area, lga, state, gps, hours, services,
         bays, daily_capacity, years_operating, staff_count,
         cac_type, cac_number,
         bank_name, bank_account_last4, bank_code,
         bank_account_number, bank_account_name,
         status, approved_at)
  values
        (v_pid, v_app.ref, v_app.car_wash_name, v_app.owner_name, v_app.phone,
         v_app.whatsapp, v_app.email,
         v_pid, 2500,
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
