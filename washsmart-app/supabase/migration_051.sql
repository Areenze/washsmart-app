-- ============ migration_051: agent commission structure (LOCKED) ======
-- Mm locked the recommended structure on 2026-12-07, replacing the
-- unapproved ₦10,000 / 20-wash / 60-day bounty placeholder:
--   * Activation bonus ₦5,000 per recruited partner, split:
--       ₦2,500 at 60 paid verified washes within 90 days of activation
--       ₦2,500 at 120 cumulative paid verified washes within 9 months
--   * Trail ₦50 per paid verified wash for the partner's first
--     6 months from activation
--   * Lifetime cap ₦30,000 per recruited partner
-- Activation Date = the partner's first paid verified wash.
-- "Paid verified wash" = a wash_transactions row that is not an
-- extras session and whose subscription is a paid plan (not
-- 'referral' / 'gift'). Terms: field-agent offer letter 2026-12-07.

create or replace function public.agent_referrals()
returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_agent agents%rowtype;
begin
  select * into v_agent
    from agents
   where user_id = auth.uid()
     and status = 'active';
  if not found then
    raise exception 'not an agent';
  end if;

  return coalesce((
    select jsonb_agg(to_jsonb(x) order by (x.approved_at is null), x.approved_at desc nulls last)
    from (
      select
        p.partner_id as partner_id,
        p.name       as name,
        p.area       as area,
        p.status     as status,
        p.approved_at as approved_at,
        fw.first_wash_at as first_wash_at,
        coalesce(wc.washes_total, 0)  as washes_total,
        coalesce(wc.washes_90d, 0)    as washes_90d,
        coalesce(wc.washes_9mo, 0)    as washes_9mo,
        coalesce(wc.washes_trail, 0)  as washes_trail,
        least(30000,
          (case when coalesce(wc.washes_90d, 0) >= 60  then 2500 else 0 end) +
          (case when coalesce(wc.washes_9mo, 0) >= 120 then 2500 else 0 end) +
          coalesce(wc.washes_trail, 0) * 50
        )::int as earned_ngn
      from partners p
      join partner_applications pa on pa.ref = p.application_ref
      left join lateral (
        select min(w.redeemed_at) as first_wash_at
          from wash_transactions w
          join subscriptions s on s.id = w.subscription_id
         where w.partner_id = p.id
           and w.extras = false
           and s.plan_id not in ('referral', 'gift')
      ) fw on true
      left join lateral (
        select
          count(*) as washes_total,
          count(*) filter (where w.redeemed_at < fw.first_wash_at + interval '90 days') as washes_90d,
          count(*) filter (where w.redeemed_at < fw.first_wash_at + interval '9 months') as washes_9mo,
          count(*) filter (where w.redeemed_at < fw.first_wash_at + interval '6 months') as washes_trail
          from wash_transactions w
          join subscriptions s on s.id = w.subscription_id
         where w.partner_id = p.id
           and w.extras = false
           and s.plan_id not in ('referral', 'gift')
      ) wc on true
      where pa.agent_code = v_agent.code
    ) x
  ), '[]'::jsonb);
end;
$$;

-- ---------- Admin: agent overview ----------
-- gates_hit is replaced by commission_earned (sum of per-partner
-- earnings under the locked structure).
create or replace function public.admin_agent_overview()
returns jsonb
language plpgsql security definer set search_path = public as $$
begin
  if not public.is_admin() then
    raise exception 'admin only';
  end if;

  return coalesce((
    select jsonb_agg(to_jsonb(x) order by x.created_at desc)
    from (
      select
        a.id        as id,
        a.code      as code,
        a.name      as name,
        a.phone     as phone,
        a.email     as email,
        a.status    as status,
        a.created_at as created_at,
        (a.user_id is not null) as linked,
        (select count(*) from partners p
          join partner_applications pa on pa.ref = p.application_ref
         where pa.agent_code = a.code) as partners_referred,
        (select count(*) from partners p
          join partner_applications pa on pa.ref = p.application_ref
         where pa.agent_code = a.code
           and p.status = 'approved') as partners_active,
        (select count(*) from wash_transactions w
          join partners p on p.id = w.partner_id
          join partner_applications pa on pa.ref = p.application_ref
          join subscriptions s on s.id = w.subscription_id
         where pa.agent_code = a.code
           and w.extras = false
           and s.plan_id not in ('referral', 'gift')) as washes_total,
        coalesce(pe.commission_earned, 0) as commission_earned
      from agents a
      left join lateral (
        select sum(least(30000,
          (case when wc.washes_90d >= 60  then 2500 else 0 end) +
          (case when wc.washes_9mo >= 120 then 2500 else 0 end) +
          wc.washes_trail * 50
        ))::int as commission_earned
        from partners p
        join partner_applications pa on pa.ref = p.application_ref
        join lateral (
          select min(w.redeemed_at) as first_wash_at
            from wash_transactions w
            join subscriptions s on s.id = w.subscription_id
           where w.partner_id = p.id
             and w.extras = false
             and s.plan_id not in ('referral', 'gift')
        ) fw on true
        join lateral (
          select
            count(*) filter (where w.redeemed_at < fw.first_wash_at + interval '90 days') as washes_90d,
            count(*) filter (where w.redeemed_at < fw.first_wash_at + interval '9 months') as washes_9mo,
            count(*) filter (where w.redeemed_at < fw.first_wash_at + interval '6 months') as washes_trail
            from wash_transactions w
            join subscriptions s on s.id = w.subscription_id
           where w.partner_id = p.id
             and w.extras = false
             and s.plan_id not in ('referral', 'gift')
        ) wc on true
        where pa.agent_code = a.code
      ) pe on true
    ) x
  ), '[]'::jsonb);
end;
$$;
