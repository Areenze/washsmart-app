-- ===================================================================
-- migration_057 (approved by Mm 2026-12-22):
-- lift existing vehicles the classifier defaulted to 'saloon'
-- because their model names were missing from the token lists
-- (found by sweep after the RX350 fix in migration_056).
-- Only lifts clear misclassifications; never lowers a category a
-- subscriber may have set deliberately. Pairs with the matching
-- token additions in lib/vehicle-class.ts — deploy code first.
-- ===================================================================

-- SUV / Crossover models missing from the lists.
update public.vehicles
   set body_class = 'suv'
 where removed_at is null
   and body_class in ('compact', 'saloon')
   and (label ~* '\m(corolla cross|c-hr|chr|qashqai|juke|asx|eclipse cross|tiguan|xc60|macan|cayenne|x2|x4|kona|mg zs|mg hs|tiggo|h6|jolion|coolray|atto|territory|rush|vitara|zr-v|zrv|rdx|3008|duster|jimny)\M');

-- Large models missing from the lists.
update public.vehicles
   set body_class = 'large'
 where removed_at is null
   and body_class in ('compact', 'saloon', 'suv')
   and (label ~* '\m(touareg|xc90|q8|qx60|mdx|cx-90|cx90|5008|staria|coaster|g-wagon|g wagon|g-class|g63|g65|g500|g550)\M');

-- Verification (run separately):
-- select label, body_class from public.vehicles
--  where removed_at is null order by created_at desc limit 20;
