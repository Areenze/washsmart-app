-- migration_041: remove partner phone numbers from the public directory.
--
-- Decision (Mm, 2026-11-27, after the security regression sweep): the
-- partner_directory view (migration_035) withheld email, settlement rate
-- and bank details but still exposed `phone` to anyone with the public
-- anon key. The phone column now leaves the view entirely. The partners
-- table itself is untouched — the partner's own record and admin reads
-- keep the number; only the public directory loses it.
--
-- CREATE OR REPLACE VIEW cannot drop a middle column, so the view is
-- dropped and recreated with the identical column list minus phone.
-- No policies or functions depend on the view; grants are re-applied.

drop view if exists public.partner_directory;

create view public.partner_directory as
  select id, partner_id, name,
         address, area, lga, state, gps, hours, services,
         bays, daily_capacity, years_operating, staff_count,
         rating, reviews, open_now, status, photos,
         cac_type, cac_number
    from partners
   where status = 'approved';

grant select on public.partner_directory to anon, authenticated, service_role;
