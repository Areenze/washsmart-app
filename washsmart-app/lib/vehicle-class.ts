/* Vehicle category — drives BOTH sides of category pricing
 * (Mm approved 2026-12-22, migration_055):
 *
 *   category  subscriber/wash (promo)   partner settlement/wash
 *   compact   ₦2,000                    ₦1,500
 *   saloon    ₦2,500                    ₦2,000
 *   suv       ₦3,000                    ₦2,500
 *   large     ₦3,500                    ₦3,000
 *
 * Auto-classified from the registered make/model label. Since
 * migration_058 the subscriber may only RAISE the category above
 * detection, never lower it (raise-only lock, Mm 2026-12-22);
 * public.classify_vehicle_label() in migration_058 mirrors the
 * token/phrase lists below — KEEP THEM IN SYNC: editing a list
 * here means re-issuing that SQL function, and vice versa.
 * Before migration_055 the DB check constraint only allows
 * 'saloon' | 'suv'; writes of the new values are clamped by
 * saveVehicles (lib/db/store.ts) until the migration runs. */

export type VehicleClass = "compact" | "saloon" | "suv" | "large";

export const VEHICLE_CLASSES: VehicleClass[] = [
  "compact",
  "saloon",
  "suv",
  "large",
];

export const VEHICLE_CLASS_LABEL: Record<VehicleClass, string> = {
  compact: "Compact",
  saloon: "Saloon",
  suv: "SUV / Crossover",
  large: "Large",
};

/** Short label for tight chips (320px screens). */
export const VEHICLE_CLASS_SHORT: Record<VehicleClass, string> = {
  compact: "Compact",
  saloon: "Saloon",
  suv: "SUV",
  large: "Large",
};

export const VEHICLE_CLASS_RANK: Record<VehicleClass, number> = {
  compact: 1,
  saloon: 2,
  suv: 3,
  large: 4,
};

export function isVehicleClass(v: unknown): v is VehicleClass {
  return (
    v === "compact" || v === "saloon" || v === "suv" || v === "large"
  );
}

/** Largest category in a list (null when empty). */
export function largestVehicleClass(
  classes: (VehicleClass | null | undefined)[]
): VehicleClass | null {
  let best: VehicleClass | null = null;
  for (const c of classes) {
    if (!c) continue;
    if (!best || VEHICLE_CLASS_RANK[c] > VEHICLE_CLASS_RANK[best]) best = c;
  }
  return best;
}

/* Large: full-size SUVs, 7-seaters, pickups, vans. Checked FIRST so
 * e.g. "Land Cruiser Prado" and "Range Rover" (full-size) land here,
 * while Evoque/Velar tokens below keep those crossovers in 'suv'
 * (the phrase check excludes labels carrying an SUV token). */
const LARGE_PHRASES = [
  "santa fe",
  "g-wagon",
  "g wagon",
  "g-class",
  "land cruiser",
  "range rover",
  "grand cherokee l",
  "pick up",
];

const LARGE_TOKENS = new Set([
  "prado", "sequoia", "tundra", "tacoma", "hilux", "ranger", "frontier",
  "navara", "pickup", "pick-up", "truck", "highlander", "pilot",
  "palisade", "telluride", "traverse", "explorer", "pathfinder",
  "armada", "patrol", "tahoe", "suburban", "escalade", "yukon",
  "navigator", "qx80", "fortuner", "4runner", "everest", "pajero",
  "sienna", "odyssey", "carnival", "hiace", "minivan", "gx", "lx",
  "gls", "x7", "q7", "discovery", "defender", "durango", "cx-9", "cx9",
  "landcruiser", "touareg", "xc90", "q8", "qx60", "mdx", "cx-90",
  "cx90", "5008", "staria", "coaster", "g63", "g65", "g500", "g550",
  "sorento",
]);

const SUV_PHRASES = [
  "x-trail", "grand cherokee", "corolla cross",
  "eclipse cross", "grand vitara", "mg zs", "mg hs",
];

const SUV_TOKENS = new Set([
  "rav4", "cr-v", "crv", "hr-v", "hrv", "venza", "evoque", "velar",
  "x1", "x3", "x5", "x6", "gla", "glb", "glc", "gle", "q3", "q5",
  "tucson", "sportage", "seltos", "creta", "escape",
  "edge", "murano", "rogue", "xterra", "forester", "outback",
  "crosstrek", "cx-3", "cx-30", "cx-5", "cx-50", "outlander",
  "wrangler", "cherokee", "compass", "equinox", "nx", "rx", "ux", "rz",
  "cx3", "cx5", "cx30", "cx50", "suv", "crossover", "4x4", "c-hr",
  "chr", "qashqai", "juke", "asx", "tiguan", "xc60", "macan",
  "cayenne", "x2", "x4", "kona", "tiggo", "h6", "jolion", "coolray",
  "atto", "territory", "rush", "vitara", "zr-v", "zrv", "rdx",
  "3008", "duster", "jimny", "xpander", "avanza",
]);

const COMPACT_TOKENS = new Set([
  "picanto", "morning", "i10", "i20", "i30", "yaris", "vitz", "fit",
  "jazz", "rio", "micra", "alto", "spark", "accent", "atos", "eon",
  "kwid", "celerio", "swift", "baleno", "polo", "golf", "fiesta",
  "aygo", "twingo", "sandero", "logan", "demio", "mazda2", "note",
  "march", "aveo", "sonic", "corsa", "clio", "208", "308",
  "sonet", "venue", "raize", "2008",
]);

export function classifyVehicleLabel(label: string): VehicleClass {
  const s = ` ${(label ?? "").toLowerCase()} `;
  const raw = s.split(/[^a-z0-9-]+/).filter(Boolean);
  // Model codes often carry engine digits: RX350, GX460, LX570,
  // NX200t, GLC300, GLS580. Add the alpha prefix as an extra token
  // so 'rx'/'gx'/'lx'/'nx'/'glc'/'gls' match (found live 2026-12-22:
  // "Lexus RX350" classified saloon). Originals are kept, so tokens
  // like 'rav4'/'i10'/'x5' still match exactly.
  const tokens = raw.flatMap((t) => {
    const prefix = t.replace(/[0-9]+[a-z]?$/, "");
    return prefix.length >= 2 && prefix !== t ? [t, prefix] : [t];
  });
  const has = (set: Set<string>) => tokens.some((t) => set.has(t));

  // "Range Rover Evoque/Velar" are crossovers, not full-size.
  const suvToken = has(SUV_TOKENS);
  if (has(LARGE_TOKENS)) return "large";
  // Grand Cherokee L is the 7-seat Large; plain Grand Cherokee is SUV.
  // Checked before the SUV-token exclusion below ('cherokee' token).
  if (s.includes("grand cherokee l")) return "large";
  if (!suvToken && LARGE_PHRASES.some((p) => s.includes(p))) return "large";
  if (has(COMPACT_TOKENS)) return "compact";
  if (suvToken || SUV_PHRASES.some((p) => s.includes(p))) return "suv";
  return "saloon";
}
