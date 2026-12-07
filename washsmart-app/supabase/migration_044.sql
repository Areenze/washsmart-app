-- migration_044 — support ticket conversations.
--
-- Until now a ticket was one-way: the reporter filed it, admin could
-- only change its status/priority and keep PRIVATE internal notes —
-- there was no way to reply to the reporter or take their follow-up.
-- This adds a two-way message thread per ticket.
--
-- Messages are immutable (no update/delete policies). Readable and
-- writable only by the ticket's reporter and by admins. Every insert
-- bumps tickets.updated_at so the admin queue shows fresh activity.

create table if not exists public.ticket_messages (
  id         uuid primary key default gen_random_uuid(),
  ticket_id  uuid not null references public.tickets(id) on delete cascade,
  author_id  uuid not null,
  author_role text not null check (author_role in ('reporter', 'admin')),
  body       text not null,
  created_at timestamptz not null default now()
);
create index if not exists ticket_messages_ticket_idx
  on public.ticket_messages (ticket_id, created_at);

alter table public.ticket_messages enable row level security;

drop policy if exists "ticket_messages read" on public.ticket_messages;
create policy "ticket_messages read" on public.ticket_messages
  for select using (
    public.is_admin()
    or exists (
      select 1 from public.tickets t
       where t.id = ticket_id and t.subscriber_id = auth.uid()
    )
  );

drop policy if exists "ticket_messages insert" on public.ticket_messages;
create policy "ticket_messages insert" on public.ticket_messages
  for insert with check (
    author_id = auth.uid()
    and (
      (author_role = 'admin' and public.is_admin())
      or (author_role = 'reporter' and exists (
        select 1 from public.tickets t
         where t.id = ticket_id and t.subscriber_id = auth.uid()
      ))
    )
  );

grant select, insert on public.ticket_messages to authenticated;
grant all on public.ticket_messages to service_role;

-- Keep the parent ticket's updated_at fresh as the thread grows.
create or replace function public.touch_ticket_on_message()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  update public.tickets set updated_at = now() where id = NEW.ticket_id;
  return NEW;
end;
$$;
drop trigger if exists ticket_messages_touch on public.ticket_messages;
create trigger ticket_messages_touch
  after insert on public.ticket_messages
  for each row execute function public.touch_ticket_on_message();
