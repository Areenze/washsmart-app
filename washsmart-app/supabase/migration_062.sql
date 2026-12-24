-- ============ migration_062: paid-but-not-activated + refund/dispute flags ============
-- Audit item 10 (2026-12-24). Until now:
--   * a top-up recomputed at activation could raise "underpaid" after
--     Paystack had taken the money, with no record anywhere but logs;
--   * a rollover top-up shortfall kept the partial top-up while the
--     pack stayed at the old priced category;
--   * the webhook handled only charge.success, so refunds and
--     chargebacks never froze credits or reached an admin.
--
-- This migration adds:
--   1. public.payment_flags — one row per (kind, reference), so
--      webhook replays and activation retries are idempotent. Admins
--      read/update via RLS; writes go through the service-role RPC.
--   2. subscriptions.status 'frozen' — every redeem/inspect/mint path
--      already requires status='active', so freezing a pack stops
--      further washes pre-settlement without deleting credits.
--   3. flag_payment_issue(...) — records the flag, freezes the pack
--      for refund_processed / dispute_open, unfreezes on
--      dispute_resolved (unless a refund already landed), notifies
--      admins and writes an audit row, all in one transaction.
--
-- Kinds: refund_due (we hold money we could not activate),
-- refund_processed (Paystack refunded), dispute_open,
-- dispute_resolved.
--
-- Run the whole file in a new empty Supabase SQL Editor query, then
-- run the verification block at the end separately.

begin;

-- ---------- 1. payment_flags ----------
create table if not exists public.payment_flags (
  id              uuid primary key default gen_random_uuid(),
  reference       text not null,
  kind            text not null
                  check (kind in ('refund_due','refund_processed',
                                  'dispute_open','dispute_resolved')),
  amount          integer,  -- naira, when known
  reason          text not null default '',
  status          text not null default 'open'
                  check (status in ('open','resolved')),
  subscription_id uuid references public.subscriptions(id) on delete set null,
  user_id         uuid references public.profiles(id) on delete set null,
  created_at      timestamptz not null default now(),
  unique (kind, reference)
);
create index if not exists payment_flags_status_idx
  on public.payment_flags (status, created_at desc);

alter table public.payment_flags enable row level security;
drop policy if exists "payment flags admin" on public.payment_flags;
create policy "payment flags admin" on public.payment_flags
  for all using (public.is_admin()) with check (public.is_admin());

-- ---------- 2. frozen pack status ----------
alter table public.subscriptions
  drop constraint if exists subscriptions_status_check;
alter table public.subscriptions
  add constraint subscriptions_status_check
  check (status in ('active','expired','cancelled','frozen'));

-- ---------- 3. flag RPC (service-role only) ----------
create or replace function public.flag_payment_issue(
  p_reference text,
  p_kind      text,
  p_amount    int  default null,
  p_reason    text default ''
)
returns uuid
language plpgsql security definer set search_path = public as $$
declare
  v_id     uuid;
  v_sub    uuid;
  v_user   uuid;
  v_new    boolean := false;
begin
  if p_kind not in ('refund_due','refund_processed',
                    'dispute_open','dispute_resolved') then
    raise exception 'unknown payment flag kind';
  end if;

  -- Resolve the pack/owner from the payment row, else the intent.
  select subscription_id, owner_id into v_sub, v_user
    from public.payments where reference = p_reference;
  if v_user is null then
    select subscription_id, user_id into v_sub, v_user
      from public.payment_intents where reference = p_reference;
  end if;

  insert into public.payment_flags
    (reference, kind, amount, reason, subscription_id, user_id)
  values
    (p_reference, p_kind, p_amount, coalesce(p_reason, ''), v_sub, v_user)
  on conflict (kind, reference) do nothing
  returning id into v_id;

  if v_id is null then
    -- Replay: flag already recorded. Still return its id; freeze
    -- state below is re-asserted idempotently.
    select id, subscription_id, user_id into v_id, v_sub, v_user
      from public.payment_flags
     where kind = p_kind and reference = p_reference;
  else
    v_new := true;
  end if;

  -- Freeze / unfreeze the pack.
  if v_sub is not null and p_kind in ('refund_processed','dispute_open') then
    update public.subscriptions
       set status = 'frozen'
     where id = v_sub and status = 'active';
  elsif v_sub is not null and p_kind = 'dispute_resolved' then
    -- Unfreeze only if no refund landed for this pack and it has
    -- not expired in the meantime.
    update public.subscriptions s
       set status = 'active'
     where s.id = v_sub
       and s.status = 'frozen'
       and s.renews_at > now()
       and not exists (
         select 1 from public.payment_flags f
          where f.subscription_id = s.id
            and f.kind = 'refund_processed');
  end if;

  if v_new then
    insert into public.notifications (user_id, kind, title, body, link, audience)
    select p.id, 'payment_flag',
           'Payment issue: ' || p_kind,
           'Reference ' || p_reference
             || coalesce(' · ₦' || p_amount::text, '')
             || case when coalesce(p_reason,'') <> ''
                     then ' · ' || p_reason else '' end,
           '/admin/payments', 'admin'
      from public.profiles p
     where p.is_admin;

    insert into public.admin_audit_log (admin_id, action, entity, entity_id, detail)
    values (null, 'payment.flag.' || p_kind, 'payment', p_reference,
            coalesce(p_reason, ''));
  end if;

  return v_id;
end;
$$;
revoke all on function public.flag_payment_issue(text, text, int, text)
  from public, anon, authenticated;
grant execute on function public.flag_payment_issue(text, text, int, text)
  to service_role;

commit;

-- ---------- verification (run separately after the above) ----------
-- select kind, reference, amount, status, created_at
--   from public.payment_flags order by created_at desc limit 20;
-- select pg_get_constraintdef(oid) from pg_constraint
--  where conname = 'subscriptions_status_check';
-- select proname from pg_proc where proname = 'flag_payment_issue';
