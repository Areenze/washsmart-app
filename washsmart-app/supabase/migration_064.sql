-- ============================================================
-- migration_064: deactivate test partner + test agent records
-- Cleanup sweep Block 1 (approved by Mm 2026-12-28)
-- ============================================================
-- PURPOSE
--   Real signed partner count is 0. The three approved partner
--   records are TEST records and must stop appearing in the
--   public directory as if they were real centres:
--     WS-2026-0001  'Sparkle Wash Ng'
--     WS-2026-0002  'Shyne Car Wash'
--     WS-2026-0003  'Emi wash sutos'
--   This migration sets those three (matched by partner code
--   AND exact name) to status = 'suspended'. The
--   partner_directory view only lists status = 'approved'
--   (migration_035, recreated without phone in migration_041),
--   and partners.status only allows
--   ('pending','approved','rejected','suspended') (schema.sql),
--   so 'suspended' removes them from the directory, /find-a-wash,
--   the homepage/in-app partner finder, and wash redemption,
--   while keeping the rows and all history intact.
--
--   It also sets agent AGT-004 ('Overflow Test') to
--   status = 'inactive' (agents.status only allows
--   ('active','inactive'), migration_025; agent_login_lookup
--   requires 'active', so this also blocks that agent login).
--   AGT-001 (Mm) and AGT-003 (Divine Ogbonna) are explicitly
--   excluded and stay active. AGT-002 stays permanently vacant;
--   numbering is untouched.
--
--   NOTHING is deleted. Ledger entries, settlements, wash
--   transactions, reviews, tickets and attendant accounts that
--   reference these partners are untouched. Affected partner
--   and agent rows are snapshotted first into dated backup
--   tables (RLS enabled, no policies, grants revoked — they
--   hold partner PII/bank columns and must never be readable
--   through the API).
--
-- HOW Mm RUNS THIS
--   Supabase dashboard -> SQL Editor -> New query -> paste this
--   WHOLE file -> Run. It is one transaction: either everything
--   applies or nothing does. It is idempotent — running it a
--   second time changes nothing and keeps the original
--   pre-deactivation snapshot (insert ... on conflict do
--   nothing). If the three test partners are not found under
--   exactly those codes + names, the migration aborts with an
--   error and changes nothing; check the records and tell Muse
--   what the directory actually holds before retrying.
--   Afterwards, run the verification SELECTs at the bottom
--   (uncomment them, or paste them separately).
--
-- REVERSIBILITY
--   Fully reversible. To undo:
--     update public.partners set status = 'approved'
--      where partner_id in
--        ('WS-2026-0001','WS-2026-0002','WS-2026-0003');
--     update public.agents set status = 'active'
--      where code = 'AGT-004';
--   Original row values are also preserved in
--   public.cleanup_backup_20261228_partners and
--   public.cleanup_backup_20261228_agents. Drop those backup
--   tables only after a clean settlement cycle, and only on
--   Mm's say-so.
--
-- NOTE (separate checklist item 1.5, not done here): suspended
--   partners can still sign in to view their own record. If Mm
--   wants the test logins fully disabled, that is a Supabase
--   Auth step (disable/ban those auth users) after this runs.
-- ============================================================

begin;

-- ---------- 0. Guard: the three test partners must match exactly ----------
do $$
declare
  v_matched integer;
begin
  select count(*) into v_matched
    from public.partners
   where (partner_id = 'WS-2026-0001' and name = 'Sparkle Wash Ng')
      or (partner_id = 'WS-2026-0002' and name = 'Shyne Car Wash')
      or (partner_id = 'WS-2026-0003' and name = 'Emi wash sutos');
  if v_matched <> 3 then
    raise exception
      'migration_064 aborted: expected 3 test partners matching code+name, found %. Nothing changed — check the partners table before retrying.',
      v_matched;
  end if;
end $$;

-- ---------- 1. Snapshot affected rows (before any change) ----------
create table if not exists public.cleanup_backup_20261228_partners
  (like public.partners including all);

create table if not exists public.cleanup_backup_20261228_agents
  (like public.agents including all);

-- Backup tables hold PII/bank columns: lock them down completely.
-- RLS on + no policies + no API grants = service-role/SQL-editor only.
alter table public.cleanup_backup_20261228_partners enable row level security;
alter table public.cleanup_backup_20261228_agents   enable row level security;
revoke all on public.cleanup_backup_20261228_partners from public, anon, authenticated;
revoke all on public.cleanup_backup_20261228_agents   from public, anon, authenticated;

insert into public.cleanup_backup_20261228_partners
select * from public.partners
 where (partner_id = 'WS-2026-0001' and name = 'Sparkle Wash Ng')
    or (partner_id = 'WS-2026-0002' and name = 'Shyne Car Wash')
    or (partner_id = 'WS-2026-0003' and name = 'Emi wash sutos')
on conflict (id) do nothing;

insert into public.cleanup_backup_20261228_agents
select * from public.agents
 where code = 'AGT-004'
   and code not in ('AGT-001', 'AGT-003')
on conflict (id) do nothing;

-- ---------- 2. Deactivate the three test partners ----------
-- 'suspended' is excluded by partner_directory (approved only)
-- and refused by wash redemption. History/ledger untouched.
update public.partners
   set status = 'suspended'
 where ((partner_id = 'WS-2026-0001' and name = 'Sparkle Wash Ng')
     or (partner_id = 'WS-2026-0002' and name = 'Shyne Car Wash')
     or (partner_id = 'WS-2026-0003' and name = 'Emi wash sutos'))
   and status <> 'suspended';

-- ---------- 3. Deactivate test agent AGT-004 only ----------
-- AGT-001 (Mm) and AGT-003 (Divine) explicitly excluded.
update public.agents
   set status = 'inactive'
 where code = 'AGT-004'
   and code not in ('AGT-001', 'AGT-003')
   and status <> 'inactive';

commit;

-- ============================================================
-- VERIFICATION (run after the commit above; uncomment or paste
-- separately). Expected results noted on each query.
-- ============================================================
-- 1. Public directory is empty (real signed partners = 0):
-- select count(*) as directory_count from public.partner_directory;
--    expect: 0
--
-- 2. Test codes absent from the public view:
-- select partner_id, name from public.partner_directory
--  where partner_id in ('WS-2026-0001','WS-2026-0002','WS-2026-0003');
--    expect: 0 rows
--
-- 3. Test partners suspended, rows + history kept:
-- select partner_id, name, status from public.partners
--  where partner_id in ('WS-2026-0001','WS-2026-0002','WS-2026-0003')
--  order by partner_id;
--    expect: 3 rows, all status = 'suspended'
--
-- 4. Agents: AGT-001 + AGT-003 active, AGT-004 inactive,
--    AGT-002 absent (permanently vacant):
-- select code, name, status from public.agents order by code;
--
-- 5. Snapshots taken:
-- select count(*) from public.cleanup_backup_20261228_partners;
--    expect: 3
-- select count(*) from public.cleanup_backup_20261228_agents;
--    expect: 1 (0 only if AGT-004 did not exist)
