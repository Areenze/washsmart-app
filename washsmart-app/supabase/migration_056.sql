-- ===================================================================
-- migration_056: reclassify model-code vehicles the 055 backfill
-- missed (found live 2026-12-22: "Lexus RX350" sat in 'saloon'
-- because the token list holds 'rx', not 'rx350').
-- Only lifts clear misclassifications; never lowers a category a
-- subscriber may have set deliberately.
-- ===================================================================

-- SUV crossovers written as model codes: RX350, NX200t, UX250h,
-- RZ450e, GLC300, GLE450, CX5 (no hyphen).
update public.vehicles
   set body_class = 'suv'
 where removed_at is null
   and body_class in ('compact', 'saloon')
   and (label ~* '\m(rx|nx|ux|rz|glc|gle)[0-9]'
        or label ~* '\mcx(3|5|30|50)\M');

-- Large written as model codes: GX460, LX570, GLS580, CX9.
update public.vehicles
   set body_class = 'large'
 where removed_at is null
   and body_class in ('compact', 'saloon', 'suv')
   and (label ~* '\m(gx|lx|gls)[0-9]'
        or label ~* '\mcx9\M');

-- Verification (run separately):
-- select label, body_class from public.vehicles
--  where removed_at is null order by created_at desc limit 20;
