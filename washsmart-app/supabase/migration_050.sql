-- ============ migration_050: one plate = one account ==================
-- Mm's rule (2026-12-07): a plate number can be registered on ONE
-- account only. Plates are compared normalised (uppercase, spaces and
-- hyphens stripped) so "LND 456 XY" and "LND456XY" are the same plate.
-- Cars without a plate stay exempt. A car that changes hands is freed
-- when the old owner removes it (or via a support ticket).

create or replace function public.normalize_plate(p text)
returns text
language sql immutable as $$
  select upper(regexp_replace(coalesce(p, ''), '[^A-Za-z0-9]', '', 'g'));
$$;

create unique index if not exists vehicles_plate_unique
  on public.vehicles ((public.normalize_plate(plate)))
  where plate is not null and public.normalize_plate(plate) <> '';

-- Pre-check for the app: is this plate held by a DIFFERENT account?
-- Lets saveVehicles refuse before deleting anything (RLS hides other
-- accounts' vehicles from a direct select).
create or replace function public.plate_registered_elsewhere(p_plate text)
returns boolean
language plpgsql security definer set search_path = public as $$
declare
  v_norm text := public.normalize_plate(p_plate);
begin
  if auth.uid() is null or v_norm = '' then
    return false;
  end if;
  return exists (
    select 1 from vehicles
     where owner_id <> auth.uid()
       and plate is not null
       and public.normalize_plate(plate) = v_norm
  );
end;
$$;

revoke all on function public.plate_registered_elsewhere(text) from public, anon;
grant execute on function public.plate_registered_elsewhere(text) to authenticated;
