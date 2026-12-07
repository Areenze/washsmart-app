/* Vehicle body class — drives the partner settlement rate
 * (migration_047): 'saloon' ₦1,700/wash, 'suv' ₦2,000/wash.
 * Auto-classified from the registered make/model label; the
 * subscriber can correct it on their profile. The SQL backfill in
 * migration_047 uses the same model list. */

export type VehicleClass = "saloon" | "suv";

export const VEHICLE_CLASS_LABEL: Record<VehicleClass, string> = {
  saloon: "Saloon",
  suv: "SUV / Crossover / Pickup",
};

const SUV_PHRASES = [
  "land cruiser",
  "range rover",
  "santa fe",
  "x-trail",
  "pick up",
];

const SUV_TOKENS = new Set([
  "rav4", "cr-v", "crv", "hr-v", "hrv", "pilot", "highlander",
  "4runner", "fortuner", "prado", "sequoia", "tacoma", "tundra",
  "hilux", "venza", "sienna", "discovery", "defender", "evoque",
  "velar", "x1", "x3", "x5", "x6", "x7", "gla", "glb", "glc",
  "gle", "gls", "q3", "q5", "q7", "tucson", "palisade", "sportage",
  "sorento", "seltos", "creta", "telluride", "explorer", "escape",
  "edge", "everest", "ranger", "pathfinder", "patrol", "xterra",
  "murano", "rogue", "frontier", "navara", "forester", "outback",
  "crosstrek", "cx-3", "cx-30", "cx-5", "cx-9", "cx-50", "pajero",
  "outlander", "wrangler", "cherokee", "compass", "durango",
  "traverse", "equinox", "tahoe", "escalade", "odyssey", "hiace",
  "gx", "lx", "nx", "rx", "suv", "crossover", "pickup", "4x4",
  "truck", "minivan",
]);

export function classifyVehicleLabel(label: string): VehicleClass {
  const s = ` ${label.toLowerCase()} `;
  if (SUV_PHRASES.some((p) => s.includes(p))) return "suv";
  const tokens = s.split(/[^a-z0-9-]+/).filter(Boolean);
  return tokens.some((t) => SUV_TOKENS.has(t)) ? "suv" : "saloon";
}
