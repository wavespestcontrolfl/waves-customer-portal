// client/src/lib/fast-complete-products.js
//
// The product rules of the tech Fast Complete sheet (components/tech/
// FastCompleteSheet.jsx and its "+ Other product" picker): which catalog
// products the picker lists, ONE unit model for every row on the sheet, and
// when a stock at zero holds Complete.
//
// Units (owner rulings 2026-09-27/28, 2026-12-26): nothing a tech sees or
// types is in mL. A row opens in the one unit its product is used in: a
// liquid in fl oz, a dry product mixed in a tank or a gel in g, a granule in
// lb, a station, trap or block by count. It keeps that measure and offers
// only its units. The server's unit list has no tsp, so an amount a tech
// enters in tsp is sent as fl oz (6 tsp = 1 fl oz).
import { blockText, blocksPerStockUnit } from "./bait-blocks";
import { byName } from "./by-name";
import { formatMeasuredAmount } from "./mix-amount";
import { TSP_PER_FL_OZ, submittedAmount } from "./measure-units";
import { defaultApplicationMethodForLine, isDryFormProduct, resolveRatePrefill } from "./product-rate-prefill";
import { cleanSearchInput } from "@search-query";
import {
  matchesAllCatalogTokens,
  matchesCatalogInOrder,
  tokenizeCatalogText,
} from "./catalog-search";

// Grams for a weight, fluid ounces for a liquid.
const IN_BASE_UNIT = { g: 1, oz: 28.3495, lb: 453.592, tsp: 1 / TSP_PER_FL_OZ, fl_oz: 1, gal: 128 };

// products_catalog.category values. Pest products are listed first; the
// hidden ones are never applied to a property (yard signs, cleaner, traps,
// termite monitors); everything else waits behind "Show other products".
const PEST_CATEGORIES = new Set([
  "insecticide", "termiticide", "termiticide / insecticide", "igr", "bait",
  "rodenticide", "mosquito", "termite bait", "adjuvant",
]);
const HIDDEN_CATEGORIES = new Set(["supplies", "cleaner", "rodent trap", "termite monitoring"]);

// Talus 70 DF's label: "Do not apply this product in residential areas". No picker offers it (owner 2026-12-24); its row and any
// record of it stay.
export const isNotForHomes = (product) => /^\s*71711-21(?:-|\s*$)/.test(String(product?.epa_reg_number ?? product?.epaRegNumber ?? ""))
  || /^talus\b/i.test(String(product?.name || "").trim());

function categoryKey(product) {
  return String(product?.category || "").trim().toLowerCase()
    .replace(/_/g, " ").replace(/\s*\/\s*/g, " / ").replace(/\s+/g, " ");
}

const PLANT_LINES = ["lawn", "tree_shrub", "palm"];
const isPlantOnly = (product) => {
  const lines = productServiceLines(product) || [];
  return lines.length > 0 && lines.every((line) => PLANT_LINES.includes(line));
};

/** 'pest' | 'other' | 'hidden' — where the picker lists a catalog product. One tagged for plants only is not a pest product. */
export function productGroup(product) {
  const key = categoryKey(product);
  if (HIDDEN_CATEGORIES.has(key) || isNotForHomes(product)) return "hidden";
  return PEST_CATEGORIES.has(key) && !isPlantOnly(product) ? "pest" : "other";
}

const isBaitStation = (product) => /\b(trelona|station|cartridges?|baiting)\b/i.test(product.name);
// The products each service offers first (owner 2026-12-31, product by product): its Inventory line, and what that line alone cannot tell.
const LANES = {
  mosquito: { line: "mosquito" },
  rodent: { line: "rodent" },
  tree_shrub: { line: "tree_shrub" },
  // The trunk injections, all Arborjet's. Safari and the other palm sprays go down on a tree and shrub visit.
  palm: { line: "palm", only: (product) => /\barborjet\b/i.test(product.name) },
  stations: { line: "termite", only: isBaitStation },
  termite: { line: "termite", only: (product) => !isBaitStation(product) },
  // Before the pour: the soil liquids and the wood treatment, never Crosscheck Plus.
  slab: { line: "termite", only: (product) => /^(?:(?:taurus|navigator|termidor) sc|bora-?care)\b/i.test(product.name) },
};

/** Whether a product is one of the lane's own. */
export function inProductLane(lane, product) {
  const { line, only } = LANES[lane];
  return (productServiceLines(product) || []).includes(line) && (!only || only(product));
}

const laneProductGroup = (lane) => (product) => {
  // An install can put a HexPro in the ground: a monitor is listed on a station visit only.
  const monitorHere = lane === "stations" && categoryKey(product) === "termite monitoring";
  if (productGroup(product) === "hidden" && !monitorHere) return "hidden";
  return inProductLane(lane, product) ? "pest" : "other";
};
const everyProductGroup = (product) => (productGroup(product) === "hidden" ? "hidden" : "pest");

/** How a picker on this line groups the catalog; a pest visit's own grouping when the line is not named. */
export function productGroupFor(line) {
  if (line === "lawn") return lawnProductGroup;
  if (line === "every") return everyProductGroup;
  return LANES[line] ? laneProductGroup(line) : productGroup;
}

// The categories a lawn visit applies, listed first in the lawn-aware picker.
// Everything else (pest baits, termiticides, ...) waits behind "Show other
// products".
const LAWN_CATEGORIES = new Set([
  "herbicide", "pre-emergent", "post-emergent", "fungicide", "insecticide", "fertilizer",
  "liquid fertilizer", "micronutrient", "micronutrient fertilizer", "pgr", "amendment", "soil amendment", "biostimulant",
  "wetting agent", "adjuvant", "surfactant", "soil surfactant",
]);

// products_catalog.service_lines: the lines a product is applied on, set in
// Inventory (null = not tagged yet, so the category decides). pg hands jsonb
// back parsed; a fake store may hand back the string.
export function productServiceLines(product) {
  const raw = product?.service_lines;
  if (Array.isArray(raw)) return raw;
  if (typeof raw === "string" && raw.trim().startsWith("[")) {
    try { return JSON.parse(raw); } catch { return null; }
  }
  return null;
}

/**
 * 'pest' (the primary list) | 'other' | 'hidden' for the lawn-aware picker.
 * A product tagged with its service lines is a lawn product only when "lawn"
 * is one of them; an untagged product is one by its category, except an
 * insecticide: the category alone cannot tell a lawn insecticide from a roach
 * one, so an untagged insecticide (one created after the seed) waits under
 * "other" until Inventory tags it "lawn" (Codex #5993 r8).
 */
export function lawnProductGroup(product) {
  const key = categoryKey(product);
  if (HIDDEN_CATEGORIES.has(key) || isNotForHomes(product)) return "hidden";
  const lines = productServiceLines(product);
  if (lines) return lines.includes("lawn") ? "pest" : "other";
  return LAWN_CATEGORIES.has(key) && key !== "insecticide" ? "pest" : "other";
}

/** The category as the tech reads it: "Insecticide", "IGR", "Termite bait". */
export function categoryLabel(product) {
  const text = String(product?.category || "").trim().replace(/_/g, " ");
  if (!text) return "";
  if (text.toLowerCase() === "igr") return "IGR";
  return text.charAt(0).toUpperCase() + text.slice(1);
}

// A stored unit's base, the way the server normalizes inventory units:
// "fl_oz/gal" → "fl_oz", "Fl Oz" → "fl_oz", "lbs" → "lb".
function baseUnit(unit) {
  return String(unit || "").split("/")[0].trim().toLowerCase()
    .replace(/\s+/g, "_").replace(/s$/, "");
}

const LIQUID_UNITS = new Set(["fl_oz", "floz", "gal", "gallon", "qt", "quart", "pt", "pint", "ml", "l", "liter", "litre"]);
const WEIGHT_UNITS = new Set(["lb", "pound", "g", "gram", "kg"]);

// Bare "oz" says nothing: it is recorded for liquids and dry weights alike.
function unitDimension(unit) {
  const base = baseUnit(unit);
  if (LIQUID_UNITS.has(base)) return "liquid";
  if (WEIGHT_UNITS.has(base)) return "weight";
  return base === "each" ? "count" : null;
}

// The catalog's formulation names a gel its name doesn't (Vendetta Plus).
const isGelProduct = (product) => /\bgels?\b/i.test(
  `${product?.name || ""} ${product?.category || ""} ${product?.formulation || ""}`,
);

// The catalog formulation names the form outright ("granular", "dust",
// "bait block", "DF", "SC", "flowable", "liquid concentrate"). A dry form is
// weighed even when it is sprayed (a DF or soluble granule); "dry flowable"
// is dry, a bare "flowable" is not.
const DRY_FORMULATION = /\b(granul\w*|dust|bait|briquet|block|cartridge|pellets?|df|sg|wdg|wsg|wg|wp|dry)\b/i;
const LIQUID_FORMULATION = /\b(sc|ec|ew|cs|me|mec|sl|se|aq|flowable|liquid|concentrate|suspension|emulsion|microemulsion|emulsifiable)\b/i;
function formulationDimension(product) {
  const text = String(product?.formulation || "");
  if (DRY_FORMULATION.test(text)) return "weight";
  return LIQUID_FORMULATION.test(text) ? "liquid" : null;
}

/**
 * 'liquid' | 'weight' | 'count' | 'block' (a bait block stocked by weight). The first source that settles it wins: a
 * gel bait is weighed; then the unit its stock is kept in; then the unit it
 * is usually recorded in on these visits; then its catalog rate unit; then
 * its catalog formulation; then its name and category (a dust, granule or
 * bait is weighed, anything else is a liquid).
 */
export function productDimension(product, common) {
  if (isGelProduct(product)) return "weight";
  if (blocksPerStockUnit(product)) return "block";
  const measure = measuredDimension(product, common);
  return measure !== "liquid" && !WEIGHT_UNITS.has(baseUnit(product?.inventory_unit)) && BLOCK_NAME.test(product?.name || "") ? "block" : measure;
}

// Counted whatever the catalog leaves out: a station, a cartridge or a trap is never weighed (owner 2026-12-26). A block is
// counted too, unless its stock is kept by a weight that names no block size.
const COUNTED_NAME = /\b(stations?|cartridges?|traps?)\b|^\s*(trelona|talpirid)\b/i;
const BLOCK_NAME = /\b(blox|blocks?)\b/i;
// Spread dry: a granule, or a fertilizer that is not a liquid.
const isGranule = (product) => defaultApplicationMethodForLine(product || {}, "lawn") === "granular_broadcast";
function measuredDimension(product, common) {
  const resolved = resolveRatePrefill(product, { serviceLine: "pest" });
  return unitDimension(product?.inventory_unit)
    || unitDimension(common?.usualUnit)
    || unitDimension(resolved.amountUnit)
    || unitDimension(resolved.rateUnit)
    || (COUNTED_NAME.test(product?.name || "") ? "count" : null)
    || formulationDimension(product)
    || (isGranule(product) ? "weight" : null)
    || (isDryFormProduct(product) ? "weight" : "liquid");
}

/** The units a row offers, by its measure. Never mL. */
export const UNIT_CHOICES = {
  liquid: [{ value: "tsp", label: "tsp" }, { value: "fl_oz", label: "fl oz" }, { value: "gal", label: "gal" }],
  weight: [{ value: "g", label: "g" }, { value: "oz", label: "oz" }, { value: "lb", label: "lb" }],
  count: [{ value: "each", label: "each" }],
  block: [{ value: "each", label: "blocks" }],
};
const FALLBACK_UNIT = { liquid: "fl_oz", weight: "g", count: "each", block: "each" };

// A recorded unit as one of the measure's own units, or null. Bare "oz" is
// a fluid ounce for a liquid and a weight ounce for a dry product.
const UNIT_ALIASES = {
  liquid: { tsp: "tsp", oz: "fl_oz", ounce: "fl_oz", fl_oz: "fl_oz", floz: "fl_oz", gal: "gal", gallon: "gal" },
  weight: { g: "g", gram: "g", oz: "oz", ounce: "oz", lb: "lb", pound: "lb" },
  count: { each: "each" },
  block: { each: "each" },
};
export function measureUnit(unit, dimension) {
  return UNIT_ALIASES[dimension]?.[baseUnit(unit)] || null;
}

/**
 * The measure last time's unit belongs to. The product's own comes first: a bare "oz" is a fluid ounce for a liquid and a
 * weight ounce for a dry product or a bait block. Only a unit of another measure (a "lb" on a liquid row) moves the row.
 */
export const recordedDimension = (unit, own) =>
  [own, own === "block" ? "weight" : own, ...Object.keys(UNIT_CHOICES)].find((name) => measureUnit(unit, name));

// The row unit a reading is written in: "1½ tsp" → tsp, "4 fl oz" → fl_oz.
function readingUnit(text, dimension) {
  const label = String(text || "").replace(/^-?[\d.]*[⅛¼⅜½⅝¾⅞]?\s+/, "");
  return UNIT_CHOICES[dimension].find((choice) => choice.label === label)?.value || null;
}

// The usual amount on these visits as the picker writes it, and the row unit
// that is written in: a liquid reads in fl oz, a dry weight under 1 oz in
// grams, and a product used in grams always in grams.
function usualReading(product, common, dimension) {
  const amount = Number(common?.usualAmount);
  if (!common?.usualUnit || !(amount > 0)) return null;
  if (dimension === "block") {
    const perUnit = baseUnit(common.usualUnit) === "each" ? 1 : blocksPerStockUnit({ ...product, inventory_unit: common.usualUnit });
    return perUnit ? { text: blockText(Number((amount * perUnit).toFixed(2))), unit: "each" } : null;
  }
  const unit = measureUnit(common.usualUnit, dimension);
  const usage = usageUnit(product, dimension);
  // In the unit the row opens in, always: a reading of "8 oz" beside a box in pounds would record 8 lb.
  const inUsage = usage && IN_BASE_UNIT[unit] ? (amount * IN_BASE_UNIT[unit]) / IN_BASE_UNIT[usage] : null;
  if (inUsage) return { text: amountText(usage === "oz" ? inUsage : Number(inUsage.toFixed(2)) || inUsage, usage), unit: usage };
  const text = formatMeasuredAmount(amount, unit || common.usualUnit, { spoons: false });
  return { text, unit: readingUnit(text, dimension) };
}

/** Celsius comes with a cup marked in ounces, so it is ounces on every screen (owner 2026-12-26). */
export const hasOunceCup = (name) => /^celsius\b/i.test(String(name || "").trim());
const ounces = (amount) => Number(amount < 1 ? amount.toPrecision(3) : amount.toFixed(2));

/**
 * The one unit a product is used in (owner 2026-12-26: "specific to what the typical usage rate is"): its label rate's own, so Certainty
 * is grams, a granule is pounds and a spray is fluid ounces. Null for a liquid or a count whose catalog row names no rate.
 * Celsius is ounces: it is measured in its own cup, marked in ounces.
 */
function usageUnit(product, dimension) {
  if (isGelProduct(product)) return "g";
  if (hasOunceCup(product?.name)) return "oz";
  const unit = measureUnit(product?.default_unit || product?.rate_unit, dimension);
  if (dimension !== "weight") return unit;
  // Anything dry that is not spread by the pound goes on the scale.
  return unit === "lb" || (!unit && isGranule(product)) ? "lb" : "g";
}

/**
 * A new row's measure and preselected unit. Only the unit is preselected:
 * the amount is the tech's to enter. Gel baits start in grams (owner ruling
 * 2026-09-28), any other product in its label rate's unit; with none, the
 * unit the picker wrote the usual amount in, so typing the number the tech
 * was shown records that amount; else the catalog's amount unit at the row's
 * method.
 */
export function productUnits(product, { common = null, method = "" } = {}) {
  const dimension = productDimension(product, common);
  const resolved = resolveRatePrefill(product, { applicationMethod: method, serviceLine: "pest" });
  const unit = usageUnit(product, dimension)
    || usualReading(product, common, dimension)?.unit
    || measureUnit(common?.usualUnit, dimension)
    || measureUnit(resolved.amountUnit, dimension)
    || FALLBACK_UNIT[dimension];
  return { dimension, unit };
}

/** The amount /complete would receive is above zero (a tsp amount goes as fl oz). */
export const hasAmount = (row) => submittedAmount(row.totalAmount, row.amountUnit).totalAmount > 0;

/** An amount in the unit it was entered in: "0.25 fl oz", "5 g"; teaspoons only where the technician picked teaspoons. */
export function amountText(amount, unit) {
  if (unit === "tsp") return formatMeasuredAmount(Number(amount) / TSP_PER_FL_OZ, "fl_oz");
  if (unit === "oz" && Number(amount) > 0) return `${ounces(Number(amount))} oz`;
  return formatMeasuredAmount(amount, unit, { spoons: false });
}

const G_PER_OZ = 28.3495;
/** The warning for products about to be recorded with no amount, else null. It never holds Complete; Inventory lists them as Missed. */
export function noAmountNote(rows) {
  const names = rows.map((row) => row.name).filter(Boolean);
  return names.length ? `No amount entered for ${names.join(", ")}.` : null;
}

/** A row's amount as people read it: "4 fl oz", "8 blocks". Celsius worked out from gallons is kept in grams, for the exact record, and read in ounces. */
export function rowAmount(row) {
  if (row.dimension === "block") return blockText(row.totalAmount);
  if (row.amountUnit === "g" && !row.unitPicked && hasOunceCup(row.name) && Number(row.totalAmount) > 0) return amountText(row.totalAmount / G_PER_OZ, "oz");
  return amountText(row.totalAmount, row.amountUnit);
}

/**
 * The usual amount on these visits as a number and a row unit ({ amount, unit }),
 * or null when the sheet knows none: the same figure usualAmountText words, for
 * "same as last time" said of a product the sheet has a usual amount for. A gel
 * bait reads in grams, as the picker writes it.
 */
export function usualAmountFor(product, common) {
  // The very reading the picker shows ("1½ tsp", "5 g", a legacy ml amount in
  // its truck measure), as a number in that row unit: what the tech sees is what
  // "same as last time" fills.
  const reading = usualReading(product, common, productDimension(product, common));
  if (!reading?.unit) return null;
  const amount = readingAmount(reading.text);
  return amount > 0 ? { amount, unit: reading.unit } : null;
}

// The number a reading starts with: "1½ tsp" → 1.5, "4 fl oz" → 4, "¼ tsp" → 0.25.
const READING_FRACTIONS = { "⅛": 0.125, "¼": 0.25, "⅜": 0.375, "½": 0.5, "⅝": 0.625, "¾": 0.75, "⅞": 0.875 };
function readingAmount(text) {
  const match = String(text || "").match(/^(\d*\.?\d*)([⅛¼⅜½⅝¾⅞])?/);
  if (!match) return 0;
  return (Number(match[1]) || 0) + (READING_FRACTIONS[match[2]] || 0);
}

/** "5 g", "1½ tsp": the usual amount on these visits, in the product's measure. */
export function usualAmountText(product, common) {
  return usualReading(product, common, productDimension(product, common))?.text ?? null;
}

/** A tracked stock at or below zero (inventory_on_hand null = not tracked). */
export function isOutOfStock(product) {
  const raw = product?.inventory_on_hand;
  if (raw == null || raw === "") return false;
  const onHand = Number(raw);
  return Number.isFinite(onHand) && onHand <= 0;
}

// A unit's measure as the server's stock conversion reads it
// (inventory-units.js): a bare oz may stand in for a liquid or a weight.
function stockMeasure(unit) {
  const base = baseUnit(unit);
  return base === "oz" || base === "ounce" ? "oz" : unitDimension(unit);
}

/**
 * Whether /complete would refuse this product for stock: a tracked stock at
 * or below zero that the submitted amount unit converts to. The server
 * deducts only an amount it can convert (the same measure, or a bare oz for
 * a liquid or a weight, never a count) and skips any other, so a gel weighed
 * in grams against tubes counted "each" is never held here. A bait block
 * converts by its own weight. A stock with no
 * unit is counted in the amount's own unit.
 */
export function stockHolds(product, amountUnit) {
  if (!isOutOfStock(product)) return false;
  if (!baseUnit(product.inventory_unit)) return true;
  if (blocksPerStockUnit(product) && unitDimension(amountUnit) === "count") return true;
  const stock = stockMeasure(product.inventory_unit);
  const amount = stockMeasure(amountUnit);
  if (!stock || !amount) return false;
  if (stock === "oz" || amount === "oz") return stock !== "count" && amount !== "count";
  return stock === amount;
}

function matchesTextTokens(raw, tokens) {
  return matchesAllCatalogTokens(tokenizeCatalogText(raw), tokens)
    || matchesAllCatalogTokens(tokenizeCatalogText(raw, { joinHyphenApostrophe: true }), tokens);
}

// Name prefix, name word-starts in order, all words in name, then display_name,
// active_ingredient, and category.
function matchScore(product, queryText, queryJoinedText, tokens) {
  const name = product?.name || "";
  const nameTokens = tokenizeCatalogText(name);
  const nameJoinedTokens = tokenizeCatalogText(name, { joinHyphenApostrophe: true });
  const nameMatchesAll = matchesAllCatalogTokens(nameTokens, tokens)
    || matchesAllCatalogTokens(nameJoinedTokens, tokens);
  if (nameMatchesAll && (nameTokens.join(" ").startsWith(queryText) || nameJoinedTokens.join(" ").startsWith(queryJoinedText))) {
    return 6;
  }
  if (matchesCatalogInOrder(nameTokens, tokens) || matchesCatalogInOrder(nameJoinedTokens, tokens)) return 5;

  const displayRaw = `${name} ${product?.display_name || ""}`;
  const ingredientRaw = `${displayRaw} ${product?.active_ingredient || ""}`;
  const tiers = [
    [4, name],
    [3, displayRaw],
    [2, ingredientRaw],
    [1, `${ingredientRaw} ${product?.category || ""}`],
  ];
  for (const [score, raw] of tiers) {
    if (matchesTextTokens(raw, tokens)) return score;
  }
  return 0;
}

function hasExactGradeMatch(product, tokens) {
  const gradeTokens = tokens.filter((t) => /^\d+(?:\.\d+)?(?:-\d+(?:\.\d+)?){2}$/.test(t));
  if (!gradeTokens.length) return 0;
  const hay = tokenizeCatalogText(
    `${product?.name || ""} ${product?.display_name || ""} ${product?.active_ingredient || ""}`,
  );
  return gradeTokens.every((g) => hay.includes(g)) ? 1 : 0;
}

/** Search results, best match first; ties alphabetical. Multi-word token-AND. */
export function rankProducts(products, q) {
  const list = Array.isArray(products) ? products : [];
  const cleaned = cleanSearchInput(q);
  if (!cleaned) return [...list].sort(byName);
  const tokens = tokenizeCatalogText(cleaned);
  if (!tokens.length) return [];
  const queryText = tokens.join(" ");
  const queryJoinedText = tokenizeCatalogText(cleaned, { joinHyphenApostrophe: true }).join(" ");
  return list
    .map((product) => ({
      product,
      score: matchScore(product, queryText, queryJoinedText, tokens),
      exactGrade: hasExactGradeMatch(product, tokens),
    }))
    .filter((entry) => entry.score > 0)
    .sort((a, b) => (b.exactGrade - a.exactGrade) || (b.score - a.score) || byName(a.product, b.product))
    .map((entry) => entry.product);
}

/** Filters and ranks products when query is non-empty; preserves list order when blank. */
export function filterRankedProducts(products, q) {
  const list = (Array.isArray(products) ? products : []).filter((product) => !isNotForHomes(product));
  return cleanSearchInput(q) ? rankProducts(list, q) : list;
}
