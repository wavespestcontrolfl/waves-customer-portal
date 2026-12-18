// Display-only approved same-active generic equivalents shown beside canonical
// brand names on protocol cards (owner ruling 2026-12-02 "update cards").
// Catalog usage names (products_catalog.name) and protocol line keys stay unchanged.

const GENERIC_BY_PRODUCT = new Map([
  ["taurus sc", "Navigator SC"],
  ["lesco 90/10 nonionic surfactant", "Surf-AC 910"],
  ["atticus antapex wsg", "formerly Alpine WSG"],
  ["advion evolution cockroach gel bait", "Atticus Savitri Cockroach Gel Bait"],
  ["delta dust", "D-Fense Dust"],
  ["contrac blox", "JT Eaton Bait Block 2G"],
  ["acelepryn insecticide", "Atticus Asenra SC"],
  ["distance igr", "Atticus Defiance 0.86 EC"],
  ["merit 2f", "LESCO Bandit 2F"],
  ["reliant systemic fungicide", "Verdesian Fungi-Phite"],
  ["avid insecticide", "Quali-Pro Abamectin 0.15 EC"],
  ["tritek 1%", "SuffOil-X"],
  ["tritek 1.5%", "SuffOil-X"],
  ["suffoil-x spray oil emulsion", "BRANDT TriTek"],
  ["lesco stonewall 4fl prodiamine 40.7% pre-emergent liquid herbicide", "Quali-Pro Prodiamine 4L"],
  ["barricade 4fl", "Quali-Pro Prodiamine 4L"],
  ["artavia 2 sc (azoxy)", "Azoxy 2SC Select"],
  ["gravex 20 ew", "Myclobutanil 20EW T&O"],
  // Headway Fungicide -> Quali-Pro Strobe Pro SC (EPA 53883-418, accepted 2026-08-17: 0.62 fl oz/gal
  // handheld landscape-turf cap, 15 mph wind; owner ruling 2026-12-18). AzProp Select (EPA 89442-41,
  // 2025-11-10 label) caps handheld landscape-turf foliar sprays at 0.6 fl oz/acre and stays blocked.
  ["headway fungicide", "Quali-Pro Strobe Pro SC"],
  ["certainty turf herbicide", "Atticus Sertay"],
  ["fusilade ii post emergent liquid herbicide", "Atticus Vendra II"],
  ["dismiss 64 oz", "Albaugh Sulfentrazone 4SC Select"],
  ["dismiss", "Albaugh Sulfentrazone 4SC Select"],
  ["sedgehammer", "Halo 75WDG Select"],
]);

export function genericForProduct(name) {
  if (!name) return null;
  return GENERIC_BY_PRODUCT.get(String(name).trim().toLowerCase()) || null;
}

export function formatGenericTag(generic) {
  if (!generic) return null;
  const text = String(generic).trim();
  if (!text) return null;
  return /^formerly\b/i.test(text) ? ` (${text})` : ` (or ${text})`;
}

export function splitProtocolStepProduct(text) {
  const raw = String(text || "");
  const idx = raw.indexOf(" — ");
  if (idx <= 0) return null;
  const product = raw.slice(0, idx).trim();
  const generic = genericForProduct(product);
  if (!generic) return null;
  return { product, genericTag: formatGenericTag(generic), rest: raw.slice(idx) };
}
