-- ============ migration_049: vehicle swap limit (2 per cycle) ========
-- Mm's rule (2026-12-07): a subscriber may swap cars at most 2 times
-- per 30-day pack cycle. Filling the plan's slots the first time is
-- not a swap. Enforcement model: within the live pack's window
-- [created_at, renews_at], total vehicle INSERTS (including cars
-- later deleted) may not exceed car_limit + 2 — every insert beyond
-- the plan's slots is a swap. Inserts are counted from an append-only
-- log because deleted cars leave the vehicles table.
--
-- No live paid pack (onboarding, expired) → no swap budget applies;
-- only the existing cap-4 rule from migration_037 governs.

-- ---------- additions log ----------
create table if not exists public.vehicle_additions (
  id         uuid primary key default gen_random_uuid(),
  owner_id   uuid not null references public.profiles(id) on delete cascade,
  vehicle_id uuid,
  created_at timestamptz not null default now()
);
create index if not exists vehicle_additions_owner_idx
  on public.vehicle_additions (owner_id, created_at desc);
alter table public.vehicle_additions enable row level security;
-- No policies: only the SECURITY DEFINER triggers/RPC below touch it.

create or replace function public.log_vehicle_addition()
returns trigger
language plpgsql security definer set search_path = public as $$
begin
  insert into public.vehicle_additions (owner_id, vehicle_id)
  values (new.owner_id, new.id);
  return new;
end;
$$;

drop trigger if exists vehicles_log_addition on public.vehicles;
create trigger vehicles_log_addition
  after insert on public.vehicles
  for each row execute function public.log_vehicle_addition();

-- ---------- cap + swap budget ----------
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
  select p.car_limit, s.created_at, s.renews_at
    into v_cap, v_start, v_end
    from subscriptions s
    join plans p on p.id = s.plan_id
   where s.owner_id = new.owner_id
     and s.status = 'active'
     and s.renews_at > now()
     and s.plan_id not in ('referral', 'gift')
   order by s.created_at desc
   limit 1;
  -- No live paid pack (e.g. onboarding, before a plan is chosen): the
  -- highest tier cap applies so signup is never blocked.
  v_cap := coalesce(v_cap, 4);
  select count(*) into v_count from vehicles where owner_id = new.owner_id;
  if v_count >= v_cap then
    raise exception 'CAR_LIMIT: your current plan covers up to % registered car(s).', v_cap;
  end if;
  -- Swap budget (only inside a live pack's cycle window).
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

drop trigger if exists vehicles_cap on public.vehicles;
create trigger vehicles_cap
  before insert on public.vehicles
  for each row execute function public.enforce_vehicle_cap();

-- ---------- status RPC for the app ----------
-- Lets the client pre-check a save BEFORE deleting the old car, and
-- show "changes left this cycle" on the profile page.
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
  select p.car_limit, s.created_at, s.renews_at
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
    -- No live pack: cap-4 onboarding rule, no cycle budget in play.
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
