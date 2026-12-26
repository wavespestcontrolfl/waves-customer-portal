// client/src/lib/product-rate-prefill.js
//
// Single source of truth for the catalog rate-prefill decision, shared by
// the CompletionPanel product picker (SchedulePage addProduct) and
// the pest Fast Complete sheet (codex P1, PR #3419 r6): the same visit and product
// must prefill the same rate whichever completion path the technician
// takes. Precedence, in order:
//   1. verified per-1,000 catalog rate (default_rate_per_1000)
//   2. outside pest sprays with no catalog rate: the house mix's amount, else
//      the label's rule for the band (outside-spray-rules.js), else blank
//   3. per-basis display default's LOW bound in its label-native unit
//      ("0.1 g/spot", "4 fl_oz/100gal", …)
// A product whose label rate is kept in mL takes none of these but the house
// default: nothing on a completion is in mL (resolveRatePrefill).
import { methodsForProduct, normalizeApplicationMethod } from "@application-method";
import { TSP_PER_FL_OZ, isMlUnit } from "./measure-units";
import { outsideSprayMix } from "./outside-spray-rules";
import { PEST_DEFAULT_MIX } from "./pest-default-mix";
import { isCountedFipronil } from "./taurus-yearly-limit";

// A "/"-suffixed display unit is a label rate in the label's own basis — mix
// concentration ("fl_oz/gal", "fl_oz/100gal"), spot placement ("g/spot"),
// trunk dose ("ml/inch dbh"), per-acre broadcast ("oz/acre"), bed rate
// ("lb/100sf"), station density ("each/15ft") — everything except the
// per-1,000 area units, whose rates live in default_rate_per_1000 instead.
// Rate × sqft derivations and 1:1 amount units don't apply to these.
export function isPerBasisUnit(unit) {
  const u = String(unit || "");
  return u.includes("/") && !u.endsWith("/1000sf");
}

// A per-gallon rate ("fl_oz/gal", "oz/gal", "g/gal") is a tank concentration:
// it becomes a real applied quantity once the technician says how many gallons
// of mix went out — amount = rate x gallons, in the unit before the "/". Every
// other per-basis unit (g/spot, ml/inch dbh, oz/acre) has no carrier volume to
// multiply by and still waits for the technician's actual.
// These live here, beside isPerBasisUnit, because the closeout panel AND the
// lawn plan reconciliation both have to agree on what a tank row is: a rule
// re-implemented per call site is what let a refresh blank a dose the tech had
// already measured.
export function isPerGallonUnit(unit) {
  return /\/gal$/.test(String(unit || ""));
}
// Gallons the technician entered make this row's quantity an actual, not a
// suggestion — no plan refresh, visit-area change or withdrawal may blank it.
export function isTankCalculation(product = {}) {
  return isPerGallonUnit(product.rateUnit) && Number(product.carrierGallons) > 0;
}
export function derivedTankTotal(rate, gallons) {
  const r = Number(rate);
  const g = Number(gallons);
  if (!Number.isFinite(r) || r <= 0 || !Number.isFinite(g) || g <= 0) return "";
  // Four decimals, matching the server's per-gallon calculator and above the
  // three `service_products.total_amount` stores: a 0.03 fl oz/gal mix in half
  // a gallon is 0.015, not 0.02, and small valid doses must not round to zero
  // and render blank (Codex r1 P2).
  return Math.round(r * g * 10000) / 10000;
}

// The tank rules, in one place, as three small operations over a product row.
// The closeout's per-product updater was accumulating a branch per rule; the
// tank concern lives here instead so that updater stays a state machine about
// plan provenance, not about carrier volume.

// The row whose corrections travel: the one that FIRST set the volume, not any
// row the technician has since edited (a detached row's second keystroke must
// not start driving its old siblings again — typing "12" is two edits).
export function tankOwnerRow(rows = []) {
  // An owner with no usable volume owns nothing: once the technician clears
  // the tank, the next entry on any row establishes it again rather than
  // detaching against an empty owner (Codex r3 P2).
  return rows.find((row) => isPerGallonUnit(row.rateUnit) && row.tankOwner
    && Number(row.carrierGallons) > 0) || null;
}

// Removing the owner leaves its followers holding the same mix: promote one so
// the next product added still joins that tank instead of asking for the
// volume again (Codex r2 P2).
export function promoteTankOwner(rows = []) {
  if (tankOwnerRow(rows)) return rows;
  // Only a row still FOLLOWING the tank can inherit it. A detached row holds
  // its own mix — promoting it would make its next edit rewrite the rows that
  // were following the removed owner, and hand new products its volume
  // (pre-push audit P1). With no follower left there is no shared tank.
  const heir = rows.find((row) => isPerGallonUnit(row.rateUnit)
    && !row.carrierGallonsManual && Number(row.carrierGallons) > 0);
  return heir ? rows.map((row) => (row === heir ? { ...row, tankOwner: true } : row)) : rows;
}

// A quantity the tech did not type (a tank dose, a rate x area total, a house
// seed) under the amount unit the tech picked. Spoons and fluid ounces are one
// measure (6 tsp to the fl oz, owner ruling 2026-09-27), so the number
// converts; any other change to or from tsp withdraws it for the tech to enter
// (a bare "oz" may be a dry weight) — never "0.25 tsp" for 0.25 fl oz. Changes
// between other units keep each caller's own rule and pass through.
export function amountInUnit(amount, fromUnit, toUnit) {
  if (fromUnit === toUnit || (fromUnit !== "tsp" && toUnit !== "tsp")) return amount;
  if (amount === "" || amount == null) return amount;
  const n = Number(amount);
  if (!Number.isFinite(n)) return "";
  // Four decimals, as a derived tank dose keeps (derivedTankTotal).
  if (fromUnit === "fl_oz" && toUnit === "tsp") return Math.round(n * TSP_PER_FL_OZ * 10000) / 10000;
  if (fromUnit === "tsp" && toUnit === "fl_oz") return Math.round((n / TSP_PER_FL_OZ) * 10000) / 10000;
  return "";
}

// A per-gallon row with the technician's gallons behind it shows rate x
// gallons in the rate's own base unit — whatever cleared it earlier — or, for
// a fl oz dose the tech reads in spoons, in tsp (the completion body sends it
// as fl oz). Applied as the closing step of every row update, so a handler
// that blanks a derived total it cannot express does not have to know about
// tanks.
export function applyTankDose(row) {
  if (!isPerGallonUnit(row.rateUnit)) return row;
  // A SEEDED total is a house default, not a technician entry: it is marked
  // manual only so a rate or area edit cannot recompute it. Stating the
  // carrier volume is the technician saying what actually went out, so the
  // seed gives way and the row becomes derived from here on — otherwise a
  // seeded total stands while the rate and gallons say 8 (Codex r5 P1).
  if (row.totalAmountManual && !row.totalAmountSeeded) return row;
  const dose = derivedTankTotal(row.rate, row.carrierGallons);
  if (row.totalAmountSeeded && dose === "") return row;
  // Clearing the gallons clears the dose: derivedTankTotal returns "" without
  // a volume, so this one call covers both halves of the rule. A tsp pick
  // stays: snapping it back to fl oz would record spoons typed next as fl oz.
  const baseUnit = String(row.rateUnit).split("/")[0];
  const amountUnit = row.amountUnit === "tsp" && baseUnit === "fl_oz" ? "tsp" : baseUnit;
  return {
    ...row,
    amountUnit,
    totalAmount: amountInUnit(dose, baseUnit, amountUnit),
    totalAmountManual: false,
    totalAmountSeeded: false,
  };
}

// The identity of a selected-product row: the product AND the area add-on it is recorded for. The host's
// Snapshot and the Bed Pre-Emergent add-on's Snapshot are two rows of one product; nothing may merge them.
export function productRowId(row) {
  return row && row.areaAddOnKey ? `${row.productId}::${row.areaAddOnKey}` : row?.productId;
}

// Gallons entered on the tank's owner (or on any row while nobody owns it)
// travel; a detached row's edits are its own.
export function tankPropagates(rows, rowId, field) {
  if (field !== "carrierGallons") return false;
  const owner = tankOwnerRow(rows);
  return !owner || productRowId(owner) === rowId;
}

// One tank, one carrier volume: a row still following the tank takes the new
// volume and the dose it implies. A row holding its own gallons is left alone.
export function followTank(row, gallons) {
  if (!isPerGallonUnit(row.rateUnit) || row.carrierGallonsManual) return row;
  return applyTankDose({ ...row, carrierGallons: gallons });
}

// The technician typed this row's own gallons: it stops following the tank,
// and if no row owned the tank yet it becomes the owner.
export function markTankEntry(row, owner) {
  const hasVolume = Number(row.carrierGallons) > 0;
  // Clearing an override while a tank is still active rejoins it there and
  // then: the row has no volume of its own, and leaving it blank until the
  // owner happens to be edited again would block the closeout on a missing
  // actual (Codex r4 P2). The owner clearing its OWN gallons is the other
  // case — that clear has already travelled to the followers.
  if (!hasVolume && owner && productRowId(owner) !== productRowId(row)) {
    return applyTankDose({
      ...row, carrierGallons: owner.carrierGallons, carrierGallonsManual: false, tankOwner: false,
    });
  }
  return {
    ...row,
    // A row holds its own gallons only while it HAS gallons: clearing them
    // leaves nothing to protect, so the row rejoins the shared tank instead
    // of sitting blank while the rest of the mix has a volume (Codex r3 P2).
    carrierGallonsManual: hasVolume,
    // Claim the tank only with a volume to share, and give it up when that
    // volume is cleared.
    tankOwner: hasVolume && (!owner || productRowId(owner) === productRowId(row)),
  };
}

// The mirror of clearTankOnUnitChange: a row converted INTO a per-gallon rate
// joins the mix already in the tank, exactly as adding a per-gallon product
// does, instead of asking for a volume the visit has already recorded
// (Codex r3 P2).
export function joinTankOnUnitChange(row, previousRateUnit, owner) {
  if (isPerGallonUnit(previousRateUnit) || !isPerGallonUnit(row.rateUnit)) return row;
  return applyTankDose({ ...row, carrierGallons: owner?.carrierGallons ?? "", carrierGallonsManual: false });
}

// Leaving a per-gallon rate retires the tank with it: the volume is cleared so
// a round-trip back cannot re-drive a quantity from a stale figure, and the
// owner slot frees for the next entry.
export function clearTankOnUnitChange(row, previousRateUnit) {
  if (!isPerGallonUnit(previousRateUnit) || isPerGallonUnit(row.rateUnit)) return row;
  return { ...row, carrierGallons: "", carrierGallonsManual: false, tankOwner: false };
}

// Generic "insecticide" categories cover dry/bait/packet forms too (e.g.
// Advion WDG Granular, Delta Dust, Alpine WSG), whose inferred method
// still falls through to perimeter_spray — a 4 oz liquid default would be
// a wrong compliance record for those, so screen the name/category for
// dry-form and dry-formulation markers (WSG/WDG/WG/WP/DF).
export function isDryFormProduct(product = {}) {
  return /\b(granul\w*|dust|bait|gel|station|trap|briquet|tablet|blox|dunk|packet|wsg|wdg|wg|wp|df)\b/i.test(
    `${product.name || ""} ${product.category || product.product_category || ""}`,
  );
}

// Adjuvants (surfactants) ride the tank as mix partners, not pest products —
// the pest perimeter start is an insecticide rate and must not
// prefill for them; with no catalog rate of their own they start blank.
export function isAdjuvantProduct(product = {}) {
  return /adjuvant|surfactant/i.test(
    `${product.name || ""} ${product.category || product.product_category || ""}`,
  );
}

// Application-method inference with the service LINE already resolved —
// SchedulePage wraps this with its serviceLineFromType(serviceType);
// the pest recap calls it with "pest" directly (the recap path is
// server-gated to the pest-control category).
export function defaultApplicationMethodForLine(
  product = {},
  serviceLine = "",
  { serviceType = "", interiorLane = false } = {},
) {
  const category = String(product.category || product.product_category || "").toLowerCase();
  const explicit = product.application_method || product.method;
  if (explicit) return normalizeApplicationMethod(explicit);
  if (category.includes("bait") || category.includes("gel") || category.includes("glue")) return "bait_placement";
  // Liquid fertilizers (K-Flow, Green Flo, chelated micros — catalog rate
  // unit fl_oz/gal or "Liquid" in the name) go down as a spray, not granular.
  const rateUnit = String(
    product.rate_unit || product.rateUnit || product.default_unit || product.defaultUnit || "",
  ).toLowerCase();
  const liquidProduct =
    rateUnit.includes("fl") || rateUnit.includes("gal") ||
    /\b(liquid|flow?)\b/i.test(String(product.name || ""));
  if (category.includes("fert") && liquidProduct) return "broadcast_spray";
  // A granule is never sprayed, whatever its category ("Headway G" is a fungicide).
  if (category.includes("fert") || String(methodsForProduct(product)) === "granular_broadcast") return "granular_broadcast";
  if (serviceLine === "mosquito") return "fog_ulv";
  if (serviceLine === "lawn") return category.includes("herb") ? "spot_treatment" : "broadcast_spray";
  if (serviceLine === "palm" || serviceLine === "tree_shrub") return "foliar_spray";
  if (serviceLine === "termite" || serviceLine === "rodent") return "station_check";
  // Bed bug is an interior treatment: the pest perimeter_spray fallback
  // recorded interior work as exterior AND demanded perimeter footage the
  // (hidden) zone tracer would have prefilled, blocking a routine closeout
  // — default methodless products to an interior spot application instead
  // (codex P1 on the bed-bug untype). interiorLane comes from the STABLE
  // profile key; the name regex is the fallback for callers without it.
  if (interiorLane || /\bbed\s*bugs?\b/i.test(String(serviceType || ""))) return "spot_treatment";
  return "perimeter_spray";
}

/**
 * The label ceiling a prefilled rate is reviewed against, in that rate's own
 * unit: a per-basis band's upper bound, or the verified per-1,000 catalog
 * max. Neither applies to the pest house default, whose "oz" is an
 * amount in the tank, not the label's basis: 4 oz is never "over" a 0.8 fl
 * oz per gallon label.
 */
export function prefillRateCeiling(resolved, product = {}) {
  if (resolved.usePestSprayDefault) return null;
  const raw = resolved.perBasisUnit
    ? resolved.labelMaxRate
    : parseFloat(String(product?.max_label_rate_per_1000 ?? ""));
  return Number.isFinite(raw) && raw > 0 ? raw : null;
}

// The pest perimeter house default's rate: a product in the house mix starts at that mix's own amount (Taurus 0.3, Crosscheck
// 1.25) so its rate and total agree. Termidor SC is Taurus under another label, so it starts at Taurus's amount. Navigator is too,
// but its foundation directions name only the 0.06% mix, so it opens blank until its maker answers (owner 2026-12-24). Null for
// every other product: outside-spray-rules.js, or blank. Nothing opens at a flat 4 fl oz any more.
const NAVIGATOR_RE = /^navigator\s*sc\b/i;
function pestHouseRate(product) {
  const name = String(product?.name || "").trim();
  if (NAVIGATOR_RE.test(name)) return null;
  const entry = PEST_DEFAULT_MIX.find((e) => (isCountedFipronil(product) ? e.key === "taurus" : e.pattern.test(name)));
  return product?.houseAmount ?? entry?.totalAmount ?? null;
}

const labelBandText = (product) => String(product.default_rate ?? product.defaultRate ?? "");

// The UPPER bound of a per-basis label band ("X-Y" -> Y; single value -> itself) in the label's own unit: the most a typed rate is
// reviewed against (codex P1 r18). maxLabelRatePer1000 only covers per-1,000 products.
function labelBandMax(product, unit) {
  if (!isPerBasisUnit(unit)) return null;
  const parts = labelBandText(product).split("-").map((part) => parseFloat(part)).filter((n) => n > 0);
  return parts.length ? parts[parts.length - 1] : null;
}

// A label unit kept in mL (Arborjet's "ml/inch dbh", Palm-Jet's "ml/palm", a supplement's "ml/gal") is never prefilled or offered:
// nothing a tech sees or enters on a completion is in mL (owner ruling 2026-09-27; every service 2026-09-29). The row starts with a
// blank rate and its amount in fl oz; the catalog keeps the label's own figure.
const keptInMl = (product) => [product.defaultUnit, product.default_unit, product.rateUnit, product.rate_unit].some(isMlUnit);

// An outside pest spray: the house mix's own amount, else its label's strength per gallon with the total left to the feet or the
// gallons, else blank in the catalog's own unit, never the catalog's band, which is not this visit's band rate.
function outsideSprayPrefill(product, catalogUnit, band) {
  const defaultUnit = keptInMl(product) ? "" : catalogUnit;
  // A blank rate is still checked against the catalog's maximum once the technician types one.
  const catalog = { labelMaxRate: labelBandMax(product, defaultUnit), perBasisUnit: isPerBasisUnit(defaultUnit), defaultUnit };
  const houseRate = pestHouseRate(product);
  if (houseRate != null) return { ...catalog, rate: houseRate, rateUnit: "oz", amountUnit: "oz", usePestSprayDefault: true };
  const mix = outsideSprayMix(product, band);
  if (mix) {
    return {
      ...catalog, rate: mix.perGal, labelMaxRate: mix.mostPerGal, rateUnit: "fl_oz/gal", amountUnit: "fl_oz",
      usePestSprayDefault: false, perBasisUnit: true, checkLabel: false, byFeet: true,
    };
  }
  return {
    ...catalog, rate: "", rateUnit: defaultUnit, amountUnit: catalog.perBasisUnit ? defaultUnit.split("/")[0] : "fl_oz",
    usePestSprayDefault: false, checkLabel: true, byFeet: false,
  };
}

// A per-1,000 rate is written in rate_unit, so it always shows in that unit, even when default_unit differs (Delta Dust
// showed its 0.5 lb as 0.5 oz until 2026-12-24). "fl oz" is a stored spelling /complete refuses.
function prefillUnit(product, catalogRate) {
  const rateUnit = String(product.rateUnit || product.rate_unit || "").replace(/^fl oz\b/i, "fl_oz");
  return (catalogRate !== "" && rateUnit) || product.defaultUnit || product.default_unit || rateUnit || "oz";
}

const isLiquidSpray = (product) => !isDryFormProduct(product) && !isAdjuvantProduct(product);

// The rate-prefill decision. Returns everything the caller needs to build
// its selected-product state: the prefill rate, the rate unit, the amount
// unit (per-basis rates record the amount in the base unit before the "/"
// — inventory deduction can't convert a concentration), and the flags the
// downstream derivations key on.
export function resolveRatePrefill(product = {}, { applicationMethod = "", serviceLine = "", band = null } = {}) {
  const catalogRate =
    product.defaultRatePer1000 ?? product.default_rate_per_1000 ?? product.ratePer1000 ?? "";
  const defaultUnit = prefillUnit(product, catalogRate);
  // General-pest perimeter sprays with no catalog rate: the house mix's own
  // amount (pestHouseRate; rate/total units move together with it so a
  // catalog unit like "oz/1000sf" can't pair with it), else the label's
  // rule for the band, else blank. Editable; catalog rates still win.
  const outsidePestSpray = catalogRate === "" && applicationMethod === "perimeter_spray" && serviceLine === "pest";
  if (outsidePestSpray && isLiquidSpray(product)) return outsideSprayPrefill(product, defaultUnit, band);
  if (keptInMl(product)) {
    return { rate: "", labelMaxRate: null, rateUnit: "", amountUnit: "fl_oz", usePestSprayDefault: false, perBasisUnit: false, defaultUnit: "" };
  }
  // Per-basis products carry their verified label rate in the legacy
  // display fields (default_rate "0.2-0.8" + default_unit "fl_oz/gal").
  // When there is no per-1k rate, start the tech at the label band's LOW
  // end in the label's own unit — parseFloat reads the low bound out of an "X-Y" band.
  const perBasisUnit = isPerBasisUnit(defaultUnit);
  const labelDisplayRate = perBasisUnit ? parseFloat(labelBandText(product)) : NaN;
  const labelMaxRate = labelBandMax(product, defaultUnit);
  // DB numerics arrive as strings with trailing zeros ("0.5000") — show the
  // tech a clean number.
  const rate = catalogRate !== "" && Number.isFinite(Number(catalogRate))
    ? Number(catalogRate)
    : Number.isFinite(labelDisplayRate)
      ? labelDisplayRate
      : catalogRate;
  return {
    rate,
    labelMaxRate,
    rateUnit: defaultUnit,
    amountUnit: perBasisUnit ? defaultUnit.split("/")[0] : defaultUnit,
    usePestSprayDefault: false,
    perBasisUnit,
    defaultUnit,
  };
}

/**
 * The rate a completion row starts at. The strength this visit's mix sheet was slid to (`slid`) comes first. Then, on a per-gallon row,
 * the visit card's own tank rate (`cardRate`: Antapex at 20 g per gallon on the bed bug card), never above the label band's top; ''
 * when two booked cards disagree. Any other row starts from the catalog.
 */
export function startRateOf({ rate, rateUnit, labelMaxRate }, { slid, cardRate }) {
  if (slid && rateUnit === `${slid.unit}/gal`) return slid.amount;
  if (cardRate === undefined || !isPerGallonUnit(rateUnit)) return rate;
  return cardRate === "" || labelMaxRate == null || cardRate <= labelMaxRate ? cardRate : rate;
}
