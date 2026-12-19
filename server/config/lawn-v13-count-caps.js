/**
 * The yearly COUNT caps of the v13 lawn program (GATE_LAWN_V13; owner 2026-10-06), kept entirely
 * behind the gate: no product_limits row carries them, so with the gate off every reader behaves as
 * it did before v13.
 *
 *   Celsius WG                2   stored row is the legacy 3 (compliance seed 20260401000020); the
 *                                 cap LOWERS it while the gate is on.
 *   Arena 50 WDG              2   new cap, no legacy value: while the gate is on a synthetic
 *                                 hard_block annual_max_apps limit is ADDED. The v13 chinch rate is
 *                                 0.147 oz per 1,000 sq ft (6.4 oz per acre), the low end of the label's
 *                                 turf range (6.4 to 12.8 oz per acre; "multiple applications can be made
 *                                 but do not exceed 12.8 oz per acre per year", 0.4 lb clothianidin per
 *                                 acre), so two passes reach the yearly limit. The 56 days (8 weeks)
 *                                 between passes is the company's own rule, not a label interval (it follows
 *                                 the manufacturer's former Florida recommendation). The label's limit is
 *                                 an AMOUNT, so the entry also carries annualAmount (0.294 oz per 1,000 sq ft
 *                                 a year, hard block): the lawn's recorded Arena rates plus the one being
 *                                 planned must fit it (an unreadable rate counts as the old 0.29 oz). An entry's
 *                                 minIntervalDays adds a synthetic hard_block min_interval_days limit the
 *                                 same way (a stored product-level row is raised to it, never lowered).
 *   Certainty Turf Herbicide  2   new cap: synthetic limit. Also minIntervalDays 28 (label: a sequential
 *                                 application "may be made 4 or more weeks after the initial treatment").
 *   Blindside Herbicide       2   new cap: synthetic limit. The v13 rate is 0.149 oz a pass (the label's warm-season
 *                                 rate is 0.149 to 0.23 oz) and the label's yearly limit is 0.23 oz per 1,000 sq ft
 *                                 ("do not exceed 10 oz. product per acre per year", EPA 279-3411), so ONE pass a
 *                                 year fits. The entry says so twice: effectiveCap 1 is the count every runtime reader
 *                                 uses, and annualAmount 0.23 oz blocks a second pass by amount. `cap` stays 2 only
 *                                 because the pushed migrations 20261007175000 and 20261007177000 read it when they run.
 *
 * effectiveCap. An entry may carry `effectiveCap`: the count the app enforces and shows (the synthetic count limit, a
 * stored row lowered to it, the plan and visit-brief figures). Every runtime reader goes through capOf(entry) =
 * effectiveCap ?? cap. Only frozen migrations read `cap` itself.
 *
 * Entries that carry no yearly count (v13 final pass, 2026-10-09; V13_MORE_LIMITS below). An entry may carry
 * any of: a count `cap`, a `minIntervalDays`, an `annualAmount`; the module adds only the synthetic rows an
 * entry asks for.
 *   Velista                       yearly amount 2.2 oz per 1,000 sq ft (label EPA 100-1534).
 *   Artavia 2 SC (Azoxy)          yearly amount 7.1 fl oz per 1,000 sq ft (label: 9.6 quarts per acre per year).
 *   Tetrino Insecticide           yearly amount 1.47 fl oz per 1,000 sq ft (label: 64 fl oz per acre; at most 2 maximum-rate passes of
 *                                 0.735) and 28 days between applications (label: 4 weeks). Owner 2026-10-22.
 *
 * V13_COUNT_CAPS keeps its four entries and nothing else: migrations 20261007175000 and 20261007177000
 * (pushed, frozen) read its names when they RUN, and a fifth name would make them stamp annualMaxApps 2 on
 * that product's staged rows on every fresh database. New entries go in V13_MORE_LIMITS; V13_LIMITS is both.
 *
 * Under v13 every limit is a hard block. A stored count row is lowered to the cap AND made hard_block
 * (in memory; the database row is never rewritten), never raised, never replaced by a synthetic one.
 *
 * Identity. The caps are keyed by catalog product ID, not by name, so a catalog rename does not drop
 * one. The ids are resolved once per connection and cached for a minute, from (1) the staged v13
 * protocol rows that carry gates.annualMaxApps (their product_id survives a rename; migration
 * 20261007175000 writes those keys), (2) the exact catalog name, else (3) an exact alias. A product
 * no resolver found is matched by its current name as the last resort.
 */
const LABEL = 'owner 2026-10-06';
const FINAL_PASS = 'v13 final pass 2026-10-09';
const CHINCH_PASS = 'owner 2026-10-22';
const { AZOXY_PROP_LIQUID_EPAS } = require('./lawn-fungicide-equivalents');

const V13_COUNT_CAPS = Object.freeze([
  { name: 'Celsius WG', cap: 2, yearWindow: 'rolling365', description: `Celsius WG: max 2 applications per lawn per year under the v13 lawn program (${LABEL}).` }, // label: 0.17 oz per 1,000 sq ft "per year (365 days)"
  {
    name: 'Arena 50 WDG',
    cap: 2,
    description: `Arena 50 WDG: max 2 applications per lawn per year under the v13 lawn program (${LABEL}), at 0.147 oz per 1,000 sq ft (6.4 oz per acre, the low end of the label's turf range): two applications reach the label's yearly limit of 12.8 oz per acre (0.4 lb clothianidin per acre).`,
    // The label's limit is an AMOUNT (12.8 oz per acre = 0.294 oz per 1,000 sq ft a year, 0.4 lb clothianidin per acre), so
    // the count of 2 alone would let a lawn that took the old 0.29 oz rate take a second pass. A history row that cannot be
    // sized counts at fallbackRate (the old rate = the whole year).
    annualAmount: {
      cap: 0.294,
      unit: 'oz/1000sf/year',
      fallbackRate: 0.29,
      description: 'Arena 50 WDG: no more than 12.8 oz per acre (0.294 oz per 1,000 sq ft) a year under the v13 lawn program, all applications on the lawn added up (label: 0.4 lb clothianidin per acre per year). An earlier application with no readable rate counts as 0.29 oz.',
    },
    minIntervalDays: 56,
    intervalDescription: `Arena 50 WDG: at least 56 days (8 weeks) between applications on a lawn under the v13 lawn program (${LABEL}; the company's own spacing, not a label interval).`,
  },
  {
    name: 'Certainty Turf Herbicide',
    cap: 2,
    yearWindow: 'rolling365', // label says per year; counted over 365 days by Waves rule
    description: `Certainty Turf Herbicide: max 2 applications per lawn per year under the v13 lawn program (${LABEL}).`,
    // Certainty label: "A sequential application of 1.25 ounces per acre may be made 4 or more weeks after the initial treatment."
    minIntervalDays: 28,
    intervalDescription: `Certainty Turf Herbicide: at least 28 days (4 weeks) between applications on a lawn under the v13 lawn program (label: "A sequential application ... may be made 4 or more weeks after the initial treatment"; ${FINAL_PASS}).`,
  },
  {
    name: 'Blindside Herbicide',
    cap: 2,
    // `cap: 2` is what migrations 20261007175000 and 20261007177000 (pushed, frozen) read when they run, so it stays. The count the
    // app enforces and shows is effectiveCap: Blindside label (EPA 279-3411) warm-season single rate 0.149 to 0.23 oz per 1,000 sq ft
    // (6.5 to 10 oz per acre) and "do not exceed 10 oz. product per acre per year" = 0.23 oz per 1,000 sq ft, so at the v13 rate of
    // 0.149 oz one pass fits the year (two would be 0.298 oz). The yearly amount below blocks a second pass by amount as well.
    effectiveCap: 1,
    description: `Blindside Herbicide: max 1 application per lawn per year under the v13 lawn program (${LABEL}; ${FINAL_PASS}): at the program rate of 0.149 oz per 1,000 sq ft one pass fills the label's 0.23 oz yearly amount.`,
    // A spot row's rate is read as recorded (a spot is not scaled to its area).
    annualAmount: {
      cap: 0.23,
      unit: 'oz/1000sf/year',
      fallbackRate: 0.23,
      description: `Blindside Herbicide: no more than 0.23 oz per 1,000 sq ft (10 oz per acre) a year under the v13 lawn program, all applications on the lawn added up (label EPA 279-3411: "do not exceed 10 oz. product per acre per year"). An earlier application with no readable rate counts as 0.23 oz, the whole year. ${FINAL_PASS}.`,
    },
  },
]);

// Limits that are not a yearly count of 2 (v13 final pass). Each entry carries only what it needs: a `cap` (count), a
// `minIntervalDays`, an `annualAmount`. Kept out of V13_COUNT_CAPS (see the header).
const V13_MORE_LIMITS = Object.freeze([
  {
    name: 'Velista',
    // Velista label (EPA 100-1534): "Do not apply more than 2.2 oz of Velista per 1,000 sq ft per year or 6 lb ... per acre per year" and
    // "Do not apply more than 0.7 oz ... per application". An application the ledger cannot size counts at the single-application maximum.
    annualAmount: {
      cap: 2.2,
      unit: 'oz/1000sf/year',
      fallbackRate: 0.7,
      description: `Velista: no more than 2.2 oz per 1,000 sq ft (6 lb per acre) a year under the v13 lawn program, all applications on the lawn added up (label EPA 100-1534). An earlier application with no readable rate counts as 0.7 oz, the label's single-application maximum. ${FINAL_PASS}.`,
    },
  },
  {
    name: 'Artavia 2 SC (Azoxy)',
    // Artavia label: "Do not apply more than 9.6 quarts product/acre/year (7.1 fl. oz. product/1,000 square feet/year)". The catalog rate is
    // 0.77 fl oz (the label's single-application figure), so an unsized application counts at 0.77.
    annualAmount: {
      cap: 7.1,
      unit: 'fl oz/1000sf/year',
      fallbackRate: 0.77,
      description: `Artavia 2 SC (Azoxy): no more than 7.1 fl oz per 1,000 sq ft (9.6 quarts per acre) a year under the v13 lawn program, all applications on the lawn added up (label). An earlier application with no readable rate counts as 0.77 fl oz. ${FINAL_PASS}.`,
    },
  },
  {
    name: 'Tetrino Insecticide',
    // Tetrino label (EPA 432-1591), chinch bugs: 16 to 32 fl oz per acre a pass (0.367 to 0.735 fl oz per 1,000 sq ft), "no more than 2
    // applications at the maximum rate a year", at least 4 weeks (28 days) between applications, and 64 fl oz per acre a year. The label's
    // 0.735 per 1,000 is its own conversion of 32 fl oz per acre, so two maximum-rate passes (1.47) must fit: the yearly amount is 1.47,
    // the same conversion of 64 fl oz per acre (1.469 would block the second label-rate pass by 0.001). The yearly amount also holds the
    // maximum-rate count: a third 0.735 pass is 2.205, and the program rate 0.367 four times (1.468) fits. v13 owner 2026-10-22
    // (GATE_LAWN_CHINCH_TETRINO_RATE raises the May rate to 0.735). This entry limits Tetrino whether or not that gate is on, because it
    // enforces the label for every Tetrino application the lawn records, planned, manual or added by search.
    // An earlier application the ledger cannot size counts at the maximum rate, 0.735.
    minIntervalDays: 28,
    intervalDescription: `Tetrino Insecticide: at least 28 days (4 weeks) between applications on a lawn under the v13 lawn program (label EPA 432-1591; ${CHINCH_PASS}).`,
    annualAmount: {
      cap: 1.47,
      unit: 'fl oz/1000sf/year',
      fallbackRate: 0.735,
      description: `Tetrino Insecticide: no more than 1.47 fl oz per 1,000 sq ft (64 fl oz per acre) a year under the v13 lawn program, all applications on the lawn added up (label EPA 432-1591; at most 2 applications at the maximum rate 0.735 fl oz per 1,000 sq ft). An earlier application with no readable rate counts as 0.735 fl oz. ${CHINCH_PASS}.`,
    },
  },
  {
    name: 'Advion Insect Granule',
    // Advion Insect Granule label (EPA 100-1483): "DO NOT exceed 4.6 pounds of Advion Insect Granular Bait per 1000 sq ft per year". The v13 spot rate is
    // 3 lb, once per spot per year, so a second 3 lb pass on the same spot is blocked and a new tunnel area is judged on its own (owner 2026-10-23). An application the ledger cannot size counts at
    // the 3 lb program rate.
    annualAmount: {
      cap: 4.6,
      unit: 'lb/1000sf/year',
      fallbackRate: 3,
      // The pest-control catalog row "Advion WDG Granular" is the same granule (EPA 100-1483) under another product id, and the label's yearly
      // maximum is the product's, not a row's. History under ANY catalog row with this EPA number counts against this cap, as the shared
      // active-ingredient caps count prodiamine across formulations (owner 2026-10-23).
      sharedEpaRegNumber: '100-1483',
      description: 'Advion Insect Granule: no more than 4.6 lb per 1,000 sq ft a year under the v13 lawn program, all applications at one spot added up, so one 3 lb pass per spot a year (label EPA 100-1483). An earlier application with no readable rate counts as 3 lb, the program rate.',
    },
  },
  {
    name: 'Suprado Insecticide',
    // Suprado label (EPA 53883-480, novaluron 10%, IRAC 15): chinch bugs 2.2 to 3.0 fl oz per 1,000 sq ft (3 to 4 qt/ac),
    // at least 30 days between applications, max 9.2 qt/ac/yr = 6.76 fl oz per 1,000 sq ft per year (owner 2026-12-07).
    minIntervalDays: 30,
    intervalDescription: 'Suprado Insecticide: at least 30 days between applications on a lawn under the v13 lawn program (label EPA 53883-480; owner 2026-12-07).',
    annualAmount: {
      cap: 6.76,
      unit: 'fl oz/1000sf/year',
      fallbackRate: 3.0,
      description: 'Suprado Insecticide: no more than 6.76 fl oz per 1,000 sq ft (9.2 qt per acre) a year under the v13 lawn program, all applications on the lawn added up (label EPA 53883-480). An earlier application with no readable rate counts as 3.0 fl oz.',
    },
  },
  {
    name: 'Dismiss 64 oz',
    // Dismiss Turf Herbicide label (EPA 279-3295, sulfentrazone 39.6%): max 12 fl oz per acre per 12-month period =
    // 0.275 fl oz per 1,000 sq ft per rolling 365 days (program spot rate 0.18 fl oz/1k; two passes within 12 months = 0.36 > 0.275, blocked).
    annualAmount: {
      cap: 0.275,
      unit: 'fl oz/1000sf/year',
      fallbackRate: 0.18,
      yearWindow: 'rolling365',
      description: 'Dismiss 64 oz: no more than 0.275 fl oz per 1,000 sq ft (12 fl oz per acre) in any rolling 365-day period under the v13 lawn program, all applications on the lawn added up (label EPA 279-3295). An earlier application with no readable rate counts as 0.18 fl oz.',
    },
  },
  {
    name: 'Headway Fungicide',
    aliases: Object.freeze(['Quali-Pro Strobe Pro SC', 'Strobe Pro SC']),
    // Headway Fungicide (EPA 100-1216) and its approved one-jug backpack generic Quali-Pro Strobe Pro SC (EPA 53883-418)
    // carry the same azoxystrobin + propiconazole load (0.52 + 0.87 lb/gal) and the same annual turf maximum:
    // 8.1 gal/acre/year = 23.75 fl oz per 1,000 sq ft per year (AzProp Select EPA 89442-41 shares the same active load
    // and is included in sharedEpaRegNumbers so any historical application counts toward the shared yearly cap; owner 2026-12-18).
    annualAmount: {
      cap: 23.75,
      unit: 'fl oz/1000sf/year',
      fallbackRate: 3.0,
      sharedEpaRegNumbers: AZOXY_PROP_LIQUID_EPAS,
      description: 'Headway Fungicide / Quali-Pro Strobe Pro SC: no more than 23.75 fl oz per 1,000 sq ft (8.1 gal per acre) a year across all liquid azoxystrobin + propiconazole applications (EPA 100-1216 / 53883-418 / 89442-41). An earlier application with no readable rate counts as 3.0 fl oz.',
    },
  },
  {
    name: 'Atticus Sertay',
    // Atticus Sertay (EPA 91234-120) and Certainty Turf Herbicide (EPA 59639-226) share sulfosulfuron 75% WDG:
    // max 1.25 oz/ac per pass (0.0286 oz/1k floored), max 2.5 oz/ac/yr (0.0573 oz/1k/yr floored), and 28+ days between applications.
    minIntervalDays: 28,
    intervalDescription: `Atticus Sertay / Certainty: at least 28 days (4 or more weeks) between applications on a lawn under the v13 lawn program (EPA 91234-120 / 59639-226; ${FINAL_PASS}).`,
    annualAmount: {
      cap: 0.0573,
      unit: 'oz/1000sf/year',
      fallbackRate: 0.0286,
      yearWindow: 'rolling365',
      sharedEpaRegNumbers: Object.freeze(['59639-226', '91234-120']),
      description: 'Atticus Sertay / Certainty Turf Herbicide: no more than 0.0573 oz per 1,000 sq ft (2.5 oz per acre) per rolling 365 days across all sulfosulfuron applications (EPA 59639-226 / 91234-120). An earlier application with no readable rate counts as 0.0286 oz.',
    },
  },
  {
    name: 'Dimension 2EW Dithiopyr 24% Pre-Emergent Liquid Herbicide',
    aliases: Object.freeze(['Quali-Pro Dithiopyr 2EW', 'Dithiopyr 2EW']),
    // Dimension 2EW (EPA 62719-542) and Quali-Pro Dithiopyr 2EW (EPA 53883-500) carry identical 2 lb ai/gal dithiopyr
    // with a shared 1.5 lb ai/ac/yr = 96 fl oz/ac/yr = 2.2 fl oz/1,000 sq ft/yr annual turf maximum.
    annualAmount: {
      cap: 2.2,
      unit: 'fl oz/1000sf/year',
      fallbackRate: 0.73,
      sharedEpaRegNumbers: Object.freeze(['62719-542', '53883-500']),
      description: 'Dimension 2EW / Quali-Pro Dithiopyr 2EW: no more than 2.2 fl oz per 1,000 sq ft (96 fl oz per acre) a year across all dithiopyr 2EW applications (EPA 62719-542 / 53883-500). An earlier application with no readable rate counts as 0.73 fl oz.',
    },
  },
]);
const V13_LIMITS = Object.freeze([...V13_COUNT_CAPS, ...V13_MORE_LIMITS]);

// The count every runtime reader uses: effectiveCap when the entry has one, else cap. The frozen migrations read `cap`.
const capOf = (entry) => entry.effectiveCap ?? entry.cap;

const normalize = (name) => String(name || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const BY_NAME = new Map(
  V13_LIMITS.flatMap((entry) => [entry.name, ...(entry.aliases || [])].map((alias) => [normalize(alias), entry]))
);

const gateLive = () => require('./feature-gates').lawnV13Live?.() === true;
const v13CountCapFor = (productName) => BY_NAME.get(normalize(productName)) || null;

// ── Identity ────────────────────────────────────────────────────────────────

const CACHE_MS = 60 * 1000;
let cache = new WeakMap(); // database handle -> { at, ids: Map(productId -> entry) }

// savepointScope, never savepointRead: callers (the plan's v13Limits, the closeout audit) already run
// this inside a queued savepointRead on the same transaction, and a nested savepointRead would wait on
// its own outer read forever (grouped completion packets). A scope nests freely and still isolates a
// failed query, so it cannot abort the caller's transaction.
async function read(database, query) {
  const { savepointScope } = require('../utils/savepoint-read');
  try { return await savepointScope(database, query); } catch { return []; }
}

// productId -> cap entry, for every product a resolver found.
async function resolveCapIds(database) {
  const ids = new Map();
  const add = (productId, name) => {
    const entry = v13CountCapFor(name);
    if (productId && entry) ids.set(String(productId), entry);
  };
  // (1) the staged protocol rows: their product_id is the stable identity (a row keeps its own product_name when the
  // catalog row is renamed). The rows that carry a cap, and the rows named as a limit entry: Velista and
  // Artavia rows carry no gates.annualMaxApps, and a catalog rename must not drop their limit.
  const names = V13_LIMITS.map((entry) => entry.name);
  for (const row of await read(database, (k) => k('lawn_protocol_products').whereRaw("gates->>'annualMaxApps' is not null").orWhereIn('product_name', names).distinct('product_id', 'product_name'))) {
    add(row.product_id, row.product_name);
  }
  // (2) the exact catalog name (active rows first), (3) an exact alias.
  const catalog = await read(database, (k) => k('products_catalog').whereIn('name', V13_LIMITS.map((entry) => entry.name)).select('id', 'name', 'active'));
  for (const row of [...catalog].sort((a, b) => Number(b.active !== false) - Number(a.active !== false))) add(row.id, row.name);
  const aliases = await read(database, (k) => k('product_aliases').whereIn('alias_name', V13_LIMITS.map((entry) => entry.name)).select('product_id', 'alias_name'));
  for (const row of aliases) add(row.product_id, row.alias_name);
  // (4) a cap whose label maximum is shared by every catalog row matching its EPA registration number(s)
  // (Advion EPA 100-1483; liquid azoxystrobin+propiconazole Headway 100-1216 / Quali-Pro Strobe Pro SC 53883-418 / AzProp Select 89442-41):
  // each row resolves to the entry, so the shared yearly amount is judged whichever row is applied next.
  for (const entry of V13_LIMITS.filter((item) => item.annualAmount && (item.annualAmount.sharedEpaRegNumber || item.annualAmount.sharedEpaRegNumbers?.length))) {
    const epas = entry.annualAmount.sharedEpaRegNumbers?.length
      ? entry.annualAmount.sharedEpaRegNumbers
      : [entry.annualAmount.sharedEpaRegNumber];
    const shared = await read(database, (k) => k('products_catalog').whereIn('epa_reg_number', epas).select('id'));
    for (const row of shared) if (!ids.has(String(row.id))) ids.set(String(row.id), entry);
  }
  return ids;
}

async function capIdMap(database) {
  const hit = cache.get(database);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.ids;
  const ids = await resolveCapIds(database);
  cache.set(database, { at: Date.now(), ids });
  return ids;
}

// Tests (and a catalog edit that must show at once) drop the cached identity.
function resetV13CapIdentity() {
  cache = new WeakMap();
}

// The cap entry that applies to a product, or null: by id first, by current name as the last resort.
async function v13CapEntryFor(database, productId, productName) {
  if (!gateLive()) return null;
  const ids = await capIdMap(database);
  return ids.get(String(productId)) || (ids.size < V13_LIMITS.length ? v13CountCapFor(productName) : null);
}

// ── Applying a cap ──────────────────────────────────────────────────────────

const isProductCount = (limit) => limit.limit_type === 'annual_max_apps' && (limit.match_type || 'product') === 'product';

function syntheticCountLimit(entry, productId = null) {
  return {
    id: null,
    product_id: productId,
    match_type: 'product',
    match_value: null,
    limit_type: 'annual_max_apps',
    limit_value: capOf(entry),
    limit_unit: 'applications',
    severity: 'hard_block',
    description: entry.description,
    synthetic: true,
  };
}

// The product's limit rows under its cap entry: a stored product-level annual_max_apps row is lowered
// to the cap and made hard_block (in memory); with none stored, a synthetic hard_block row is added.
function withEntryCaps(entry, limits, productId = null) {
  const rows = limits || [];
  if (!entry) return rows;
  const timed = withEntryInterval(entry, withEntryCount(entry, rows, productId), productId);
  return entry.annualAmount && !timed.some((limit) => limit.match_type === V13_AMOUNT) ? [...timed, syntheticAmountLimit(entry, productId)] : timed;
}

// The count part of an entry. An entry with no `cap` (only an interval or a yearly amount) adds no count row and leaves a
// stored one as it is.
function withEntryCount(entry, rows, productId = null) {
  if (capOf(entry) == null) return rows;
  if (!rows.some(isProductCount)) return [...rows, syntheticCountLimit(entry, productId)];
  return rows.map((limit) => {
    if (!isProductCount(limit)) return limit;
    const stored = Number(limit.limit_value);
    const value = Number.isFinite(stored) ? Math.min(stored, capOf(entry)) : capOf(entry);
    return { ...limit, limit_value: value, severity: 'hard_block' };
  });
}

const isProductInterval = (limit) => limit.limit_type === 'min_interval_days' && (limit.match_type || 'product') === 'product';

function syntheticIntervalLimit(entry, productId = null) {
  return {
    id: null,
    product_id: productId,
    match_type: 'product',
    match_value: null,
    limit_type: 'min_interval_days',
    limit_value: entry.minIntervalDays,
    limit_unit: 'days',
    severity: 'hard_block',
    description: entry.intervalDescription,
    synthetic: true,
  };
}

// An entry with a minimum interval: a stored product-level min_interval_days row is raised to it and made
// hard_block (in memory), never lowered; with none stored, a synthetic hard_block row is added.
function withEntryInterval(entry, rows, productId = null) {
  if (!entry.minIntervalDays) return rows;
  if (!rows.some(isProductInterval)) return [...rows, syntheticIntervalLimit(entry, productId)];
  return rows.map((limit) => {
    if (!isProductInterval(limit)) return limit;
    const stored = Number(limit.limit_value);
    const value = Number.isFinite(stored) ? Math.max(stored, entry.minIntervalDays) : entry.minIntervalDays;
    return { ...limit, limit_value: value, severity: 'hard_block' };
  });
}

// The match_type of the synthetic yearly-amount row. application-limits evaluates it; no stored row ever carries it.
const V13_AMOUNT = 'v13_amount';

function syntheticAmountLimit(entry, productId = null) {
  const amount = entry.annualAmount;
  return {
    id: null,
    product_id: productId,
    match_type: V13_AMOUNT,
    match_value: null,
    limit_type: 'annual_max_rate',
    limit_value: amount.cap,
    limit_unit: amount.unit,
    severity: 'hard_block',
    description: amount.description,
    fallback_rate: amount.fallbackRate,
    ...(amount.yearWindow ? { year_window: amount.yearWindow } : {}),
    ...(amount.sharedEpaRegNumber ? { history_epa_reg_number: amount.sharedEpaRegNumber } : {}),
    ...(amount.sharedEpaRegNumbers?.length ? { history_epa_reg_numbers: amount.sharedEpaRegNumbers } : {}),
    synthetic: true,
  };
}

// withEntryCaps for a product, resolving its entry through the id map.
async function applyV13CountCaps(database, product, limits, productId = product?.id) {
  return withEntryCaps(await v13CapEntryFor(database, productId, product?.name), limits, productId);
}

// A stale row cannot advertise a shorter wait than the app enforces.
const staleInterval = (entry, gates) => !!(entry.minIntervalDays && gates && typeof gates.minIntervalDays === 'number' && gates.minIntervalDays < entry.minIntervalDays);

// The cap figures a staged protocol row advertises (gates.annualMaxApps, annual_counter.maxApplications),
// clamped to the entry's cap: min(row figure, cap), never raised, never added. A stale row cannot show
// the field more than the app enforces. Returns the product itself when nothing changes.
function withEntryCapMetadata(entry, product) {
  if (!entry || !product) return product;
  // An entry with no count cap (an interval or a yearly amount only) clamps nothing.
  const clamp = (value) => (capOf(entry) != null && typeof value === 'number' && Number.isFinite(value) && value > capOf(entry) ? capOf(entry) : value);
  const gates = product.gates && typeof product.gates === 'object' ? product.gates : null;
  const counter = product.annual_counter && typeof product.annual_counter === 'object' ? product.annual_counter : null;
  const gateValue = gates ? clamp(gates.annualMaxApps) : undefined;
  const counterValue = counter ? clamp(counter.maxApplications) : undefined;
  const gateChanged = gates && gateValue !== gates.annualMaxApps;
  const counterChanged = counter && counterValue !== counter.maxApplications;
  const intervalChanged = staleInterval(entry, gates);
  if (!gateChanged && !counterChanged && !intervalChanged) return product;
  return {
    ...product,
    ...(gateChanged || intervalChanged ? { gates: { ...gates, ...(gateChanged ? { annualMaxApps: gateValue } : {}), ...(intervalChanged ? { minIntervalDays: entry.minIntervalDays } : {}) } } : {}),
    ...(counterChanged ? { annual_counter: { ...counter, maxApplications: counterValue } } : {}),
  };
}

// ── The Celsius yearly figure, as the report copy and the portal read it ───────────────────────────
// CELSIUS_YTD_CAP is the v13 value, CELSIUS_YTD_CAP_LEGACY the one before v13; celsiusYtdCap() is the ONE
// reader that follows GATE_LAWN_V13 (the service report's expectations, the portal stats route).
const CELSIUS_YTD_CAP = capOf(V13_COUNT_CAPS.find((entry) => entry.name === 'Celsius WG'));
const CELSIUS_YTD_CAP_LEGACY = 3;
const celsiusYtdCap = () => (gateLive() ? CELSIUS_YTD_CAP : CELSIUS_YTD_CAP_LEGACY);

module.exports = {
  CELSIUS_YTD_CAP, CELSIUS_YTD_CAP_LEGACY, celsiusYtdCap,
  withEntryCapMetadata,
  syntheticIntervalLimit,
  syntheticAmountLimit,
  V13_AMOUNT,
  V13_COUNT_CAPS, V13_MORE_LIMITS, V13_LIMITS, v13CountCapFor, v13CapEntryFor, capIdMap, resetV13CapIdentity, withEntryCaps, applyV13CountCaps, syntheticCountLimit,
};
