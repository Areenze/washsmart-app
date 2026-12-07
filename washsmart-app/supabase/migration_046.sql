-- ============ migration_046: admin notifications for support tickets ====
-- Until now nothing told an admin when a subscriber or partner opened a
-- support ticket or replied on one — the admin had to poll the Support
-- queue. This adds an 'admin' audience to notifications and a
-- SECURITY DEFINER fan-out RPC that reporters can call (notify_user is
-- relationship-gated, so a reporter can never notify an admin directly).

-- 1. Widen the audience check to include 'admin'.
alter table public.notifications
  drop constraint if exists notifications_audience_check;
alter table public.notifications
  add constraint notifications_audience_check
  check (audience in ('subscriber', 'partner', 'admin'));

-- 2. Fan-out: one notification per admin profile (profiles.is_admin).
--    Kind-whitelisted so a caller can only ever raise ticket alerts.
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
  insert into public.notifications (user_id, kind, title, body, link, audience)
  select p.id, p_kind, p_title, p_body, p_link, 'admin'
    from public.profiles p
   where p.is_admin;
  get diagnostics v_count = row_count;
  return v_count;
end $$;

revoke all on function public.notify_admins(text, text, text, text)
  from public, anon;
grant execute on function public.notify_admins(text, text, text, text)
  to authenticated, service_role;
