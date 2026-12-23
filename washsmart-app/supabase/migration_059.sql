-- ===================================================================
-- migration_059 (Mm, 2026-12-23): completes three parked items.
-- 1. migration_057 lifts folded in (run this file INSTEAD of 057 —
--    idempotent either way if 057 already ran).
-- 2. Boundary model calls: Sorento/Santa Fe -> Large;
--    Sonet/Venue/Raize/Yaris Cross/Peugeot 2008 -> Compact;
--    Xpander/Avanza -> SUV; Grand Cherokee stays SUV (L is Large).
-- 3. classify_vehicle_label() re-issued with the boundary lists,
--    mirroring lib/vehicle-class.ts (keep both in sync).
-- Deploy code first; run in Supabase SQL Editor, new empty query.
-- ===================================================================

-- ---- 1. migration_057 lifts (classifier sweep, 2026-12-22) ----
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

-- ---- 2. Boundary reclassifications ----
-- Sorento / Santa Fe: 7-seaters -> Large.
update public.vehicles
   set body_class = 'large'
 where removed_at is null
   and body_class in ('compact', 'saloon', 'suv')
   and label ~* '\m(sorento|santa fe)\M';

-- Xpander / Avanza: small 7-seat MPVs -> SUV.
update public.vehicles
   set body_class = 'suv'
 where removed_at is null
   and body_class in ('compact', 'saloon')
   and label ~* '\m(xpander|avanza)\M';

-- Sonet / Venue / Raize / Yaris Cross / Peugeot 2008: small
-- crossovers -> Compact (a deliberate lowering from saloon default).
update public.vehicles
   set body_class = 'compact'
 where removed_at is null
   and body_class = 'saloon'
   and label ~* '\m(sonet|venue|raize|yaris cross|2008)\M';

-- ---- 3. SQL classifier mirror, boundary lists ----
create or replace function public.classify_vehicle_label(p_label text)
returns text
language plpgsql immutable as $$
declare
  v_s      text := ' ' || lower(coalesce(p_label, '')) || ' ';
  v_tokens text[];
begin
  -- Tokens split on [^a-z0-9-]+, plus the alpha prefix of model
  -- codes carrying engine digits (RX350 -> rx, NX200t -> nx) —
  -- exactly the TS tokenisation.
  select coalesce(array_agg(t), '{}') into v_tokens
    from (select distinct x.t
            from (select raw as t
                    from regexp_split_to_table(v_s, '[^a-z0-9-]+') raw
                   where raw <> ''
                  union all
                  select regexp_replace(raw, '[0-9]+[a-z]?$', '')
                    from regexp_split_to_table(v_s, '[^a-z0-9-]+') raw
                   where raw <> ''
                     and length(regexp_replace(
                           raw, '[0-9]+[a-z]?$', '')) >= 2
                     and regexp_replace(raw, '[0-9]+[a-z]?$', '')
                         <> raw) x) d;

  if position('grand cherokee l' in v_s) > 0 then
    return 'large';
  end if;
  if v_tokens && array[
      'prado', 'sequoia', 'tundra', 'tacoma', 'hilux', 'ranger',
      'frontier', 'navara', 'pickup', 'pick-up', 'truck', 'highlander',
      'pilot', 'palisade', 'telluride', 'traverse', 'explorer',
      'pathfinder', 'armada', 'patrol', 'tahoe', 'suburban', 'escalade',
      'yukon', 'navigator', 'qx80', 'fortuner', '4runner', 'everest',
      'pajero', 'sienna', 'odyssey', 'carnival', 'hiace', 'minivan', 'gx',
      'lx', 'gls', 'x7', 'q7', 'discovery', 'defender', 'durango', 'cx-9',
      'cx9', 'landcruiser', 'touareg', 'xc90', 'q8', 'qx60', 'mdx',
      'cx-90', 'cx90', '5008', 'staria', 'coaster', 'g63', 'g65', 'g500',
      'g550', 'sorento'] then
    return 'large';
  end if;
  -- "Range Rover Evoque/Velar" are crossovers, not full-size: the
  -- large-phrase check is skipped when an SUV token is present.
  if not (v_tokens && array[
      'rav4', 'cr-v', 'crv', 'hr-v', 'hrv', 'venza', 'evoque', 'velar',
      'x1', 'x3', 'x5', 'x6', 'gla', 'glb', 'glc', 'gle', 'q3', 'q5',
      'tucson', 'sportage', 'seltos', 'creta', 'escape', 'edge',
      'murano', 'rogue', 'xterra', 'forester', 'outback', 'crosstrek',
      'cx-3', 'cx-30', 'cx-5', 'cx-50', 'outlander', 'wrangler',
      'cherokee', 'compass', 'equinox', 'nx', 'rx', 'ux', 'rz', 'cx3',
      'cx5', 'cx30', 'cx50', 'suv', 'crossover', '4x4', 'c-hr', 'chr',
      'qashqai', 'juke', 'asx', 'tiguan', 'xc60', 'macan', 'cayenne', 'x2',
      'x4', 'kona', 'tiggo', 'h6', 'jolion', 'coolray', 'atto',
      'territory', 'rush', 'vitara', 'zr-v', 'zrv', 'rdx', '3008',
      'duster', 'jimny', 'xpander', 'avanza'])
     and exists (select 1
                   from unnest(array[
      'santa fe', 'g-wagon', 'g wagon', 'g-class', 'land cruiser',
      'range rover',
      'grand cherokee l', 'pick up']) p
                  where position(p in v_s) > 0) then
    return 'large';
  end if;
  if v_tokens && array[
      'picanto', 'morning', 'i10', 'i20', 'i30', 'yaris', 'vitz', 'fit',
      'jazz', 'rio', 'micra', 'alto', 'spark', 'accent', 'atos', 'eon',
      'kwid', 'celerio', 'swift', 'baleno', 'polo', 'golf', 'fiesta',
      'aygo', 'twingo', 'sandero', 'logan', 'demio', 'mazda2', 'note',
      'march', 'aveo', 'sonic', 'corsa', 'clio', '208', '308', 'sonet', 'venue', 'raize', '2008'] then
    return 'compact';
  end if;
  if v_tokens && array[
      'rav4', 'cr-v', 'crv', 'hr-v', 'hrv', 'venza', 'evoque', 'velar',
      'x1', 'x3', 'x5', 'x6', 'gla', 'glb', 'glc', 'gle', 'q3', 'q5',
      'tucson', 'sportage', 'seltos', 'creta', 'escape', 'edge',
      'murano', 'rogue', 'xterra', 'forester', 'outback', 'crosstrek',
      'cx-3', 'cx-30', 'cx-5', 'cx-50', 'outlander', 'wrangler',
      'cherokee', 'compass', 'equinox', 'nx', 'rx', 'ux', 'rz', 'cx3',
      'cx5', 'cx30', 'cx50', 'suv', 'crossover', '4x4', 'c-hr', 'chr',
      'qashqai', 'juke', 'asx', 'tiguan', 'xc60', 'macan', 'cayenne', 'x2',
      'x4', 'kona', 'tiggo', 'h6', 'jolion', 'coolray', 'atto',
      'territory', 'rush', 'vitara', 'zr-v', 'zrv', 'rdx', '3008',
      'duster', 'jimny']
     or exists (select 1
                  from unnest(array[
      'x-trail', 'grand cherokee', 'corolla cross',
      'eclipse cross', 'grand vitara', 'mg zs', 'mg hs']) p
                 where position(p in v_s) > 0) then
    return 'suv';
  end if;
  return 'saloon';
end;
$$;

-- Verification (run separately):
-- select public.classify_vehicle_label('Kia Sorento') as sorento,   -- large
--        public.classify_vehicle_label('Hyundai Santa Fe') as santa_fe, -- large
--        public.classify_vehicle_label('Kia Sonet') as sonet,       -- compact
--        public.classify_vehicle_label('Toyota Yaris Cross') as yaris_cross, -- compact
--        public.classify_vehicle_label('Mitsubishi Xpander') as xpander, -- suv
--        public.classify_vehicle_label('Toyota Corolla Cross') as corolla_cross, -- suv
--        public.classify_vehicle_label('Jeep Grand Cherokee') as grand_cherokee, -- suv
--        public.classify_vehicle_label('Jeep Grand Cherokee L') as grand_cherokee_l; -- large
-- select label, body_class from public.vehicles
--  where removed_at is null order by created_at desc limit 20;
