-- ============================================================
-- migration_065: suspend fourth test partner 'Swavvy Car wash center'
-- Cleanup sweep follow-up (Mm confirmed 2026-12-28: NOT a real
-- signed partner; real signed partner count remains 0)
-- ============================================================
-- HOW Mm RUNS THIS
--   Supabase dashboard -> SQL Editor -> New query -> paste this
--   WHOLE file -> Run. One transaction, idempotent. Aborts and
--   changes nothing if the record is not found under exactly
--   that name. Afterwards run the verification SELECTs below.
--
-- REVERSIBILITY
--   update public.partners set status = 'approved'
--    where name = 'Swavvy Car wash center';
-- ============================================================

begin;

do $$
declare
  v_count int;
begin
  select count(*) into v_count
    from public.partners
   where name = 'Swavvy Car wash center';
  if v_count <> 1 then
    raise exception 'Expected exactly 1 partner named Swavvy Car wash center, found %', v_count;
  end if;
end $$;

create table if not exists public.cleanup_backup_20261228_partners_swavvy
  (like public.partners including all);
alter table public.cleanup_backup_20261228_partners_swavvy enable row level security;
revoke all on public.cleanup_backup_20261228_partners_swavvy from anon, authenticated;

insert into public.cleanup_backup_20261228_partners_swavvy
select * from public.partners
 where name = 'Swavvy Car wash center'
on conflict do nothing;

update public.partners
   set status = 'suspended'
 where name = 'Swavvy Car wash center'
   and status <> 'suspended';

commit;

-- Verification (run separately):
-- select name, status from public.partners order by name;
-- select count(*) as directory_count from public.partner_directory;
