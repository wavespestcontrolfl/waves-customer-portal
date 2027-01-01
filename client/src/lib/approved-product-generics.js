import { genericFirst } from '@generic-first';

// Display-only approved same-active generic equivalents shown with their
// brand on protocol cards (owner ruling 2026-12-02 "update cards"). @generic-first says which name comes first.
// Only the ones that cost less than their brand (owner 2026-12-28); generics-only-when-cheaper-migration.db.test.js holds this list to
// approved_product_generics. Catalog usage names (products_catalog.name) and protocol line keys stay unchanged.

const GENERIC_BY_PRODUCT = new Map([
  // Taurus SC has none since 2027-01-01: the plan names Navigator itself. Where it still says Taurus (carpenter bees, a new-construction
  // work order), Navigator may not take its place.
  ["lesco 90/10 nonionic surfactant", "Surf-AC 910"],
  ["atticus antapex wsg", "formerly Alpine WSG"],
  ["acelepryn insecticide", "Atticus Asenra SC"],
  ["distance igr", "Atticus Defiance 0.86 EC"],
  ["merit 2f", "LESCO Bandit 2F"],
  ["floramite sc", "Bifenamite 2SC"],
  ["floramite miticide 1 qt", "Bifenamite 2SC"],
  ["avid insecticide", "Quali-Pro Abamectin 0.15 EC"],
  ["lesco stonewall 4fl prodiamine 40.7% pre-emergent liquid herbicide", "Quali-Pro Prodiamine 4L"],
  ["barricade 4fl", "Quali-Pro Prodiamine 4L"],
  // Artavia 2 SC has none (owner 2026-12-30): Azoxy 2SC Select (EPA 89442-21, 2025-08-18 label) caps turf sprays at 0.0025 lb
  // of active per gallon, about 0.154 fl oz. Our 0.77 fl oz in 2 gallons is about 2.5 times that. Artavia's label has no such cap.
  // Headway Fungicide -> Quali-Pro Strobe Pro SC (EPA 53883-418, accepted 2026-08-17: 0.62 fl oz/gal
  // handheld landscape-turf cap, 15 mph wind; owner ruling 2026-12-18). AzProp Select (EPA 89442-41,
  // 2025-11-10 label) caps handheld landscape-turf foliar sprays at 0.6 fl oz/acre and stays blocked.
  ["headway fungicide", "Quali-Pro Strobe Pro SC"],
  ["certainty turf herbicide", "Atticus Sertay"],
  ["sedgehammer", "Empero Herbicide"],
  ["sedgehammer halosulfuron-methyl 75% post emergent soluble herbicide", "Empero Herbicide"],
  ["heritage wdg", "Strobe 50WG"],
  ["dismiss 64 oz", "Albaugh Sulfentrazone 4SC Select"],
  ["dismiss", "Albaugh Sulfentrazone 4SC Select"],
  // Owner 2026-12-30: comparable and cheaper. Suspend Polyzone keeps no generic: its label claims a polymer Adjourn does not have.
  ["dimension 2ew dithiopyr 24% pre-emergent liquid herbicide", "Quali-Pro Dithiopyr 2EW"],
  ["primo maxx", "Quali-Pro T-Nex"],
  ["primo maxx plant growth regulator for turf", "Quali-Pro T-Nex"],
  ["barricade 65wg", "Prodiamine 65 WDG"],
  ["manor", "QP MSM 60DF"],
  ["subdue maxx fungicide", "Quali-Pro Mefenoxam 2 AQ"],
  ["medallion sc", "Fludioxonil SC"],
  ["suspend sc", "Adjourn SC"],
  ["arborjet phospho-jet systemic fungicide", "Reliant"],
  ["headway g", "AzProp G Select"],
  ["hexygon iq miticide", "Hexamite 1AQ Select"],
  ["shortstop 2sc plant growth regulator for trees & shrubs", "Tide Paclo 2SC"],
  ["lesco manicure 6fl contact fungicide", "Chlorothalonil 720 SFT"],
]);

export function genericForProduct(name) {
  if (!name) return null;
  return GENERIC_BY_PRODUCT.get(String(name).trim().toLowerCase()) || null;
}

export function splitProtocolStepProduct(text) {
  const raw = String(text || "");
  const idx = raw.indexOf(" — ");
  if (idx <= 0) return null;
  const product = raw.slice(0, idx).trim();
  const generic = genericForProduct(product);
  if (!generic) return null;
  return { ...genericFirst(product, generic), rest: raw.slice(idx) };
}
