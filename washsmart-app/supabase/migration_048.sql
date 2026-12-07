-- ============ migration_048: widen the ticket category check ==========
-- The live tickets_category_check (migration_016) still allows only the
-- original 9 subscriber categories. The partner categories added with
-- the audience split (migration_044 era) were never added to it — a
-- partner filing under e.g. 'settlement_not_received' hits the check —
-- and the new field-agent categories need room too. This replaces the
-- check with the full union of subscriber + partner + agent keys,
-- matching TICKET_CATEGORIES in lib/db/support.ts.

alter table public.tickets
  drop constraint if exists tickets_category_check;

alter table public.tickets
  add constraint tickets_category_check
  check (category in (
    -- subscriber
    'wash_quality','refused_redemption','qr_problem','wrong_deduction',
    'payment_issue','partner_unavailable','refund_request',
    'account_problem','other',
    -- partner
    'settlement_not_received','wash_not_credited','scan_problem_partner',
    'subscriber_dispute','bank_change','login_problem','app_problem',
    -- field agent
    'login_access','referral_missing','application_question',
    'commission_payout','partner_escalation','profile_update'
  ));
