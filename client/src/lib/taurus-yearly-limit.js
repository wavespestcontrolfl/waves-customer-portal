// client/src/lib/taurus-yearly-limit.js
//
// Navigator SC (EPA 93182-23) has a yearly label limit at each home: two
// 0.06% perimeter applications, or up to 4 at 0.03%. The house mix is 0.06%
// twice a year, then Crosscheck alone (owner ruling 2027-01-01). Taurus SC and
// Termidor SC are the same fipronil with the same yearly table, so an
// application of any of the three counts, and any of them is warned about; only
// Navigator, or the Taurus that is left, is in the house mix. The server reads the compliance ledger
// (server/services/taurus-yearly-count.js) and sends
// `taurusYearly: { high, low, count, eligible, eligibleHigh, year, strongHouseMix }` with the
// close-out's product context, where `eligible` says whether another 0.03%
// application fits and `eligibleHigh` whether another 0.06% one does. This module turns that into: the house mix without Navigator when a 0.06%
// one does not fit, a plain line saying so, and a warning when it is added back.
//
// It filters the selections pestDefaultMixSelections returns, by product name;
// pest-default-mix.js stays the one place that names the house mix.
// An UNKNOWN answer (null, a failed request, no home) leaves it out too
// (Codex P1: never default an application whose label eligibility is not
// known); the line says so and the tech adds it by hand. Nothing here blocks
// a save.

import {
  COUNTED_EPA_SOURCE, COUNTED_NAME_SOURCE, HOUSE_FL_OZ_PER_GAL, flOzAmount, flOzPerGal, isFlOzPerGalUnit, isHouseTaurusFlOz, isStrongHouseMixDay, taurusConcentration,
} from '@taurus-concentration';
const FOUNDATION_RE = /^(?:navigator|taurus)\s*sc\b/i;
const FOUNDATION_EPA_RE = /(?:^|[^0-9])(?:93182-23|53883-279)(?:[^0-9]|$)/;
const COUNTED_RE = new RegExp(`${COUNTED_NAME_SOURCE}\\b`, 'i');
const COUNTED_EPA_RE = new RegExp(COUNTED_EPA_SOURCE);
const TERMITE_LIQUID_KEY_RE = /^(?:termite_(?:liquid|trench|pre|slab|sub_?slab|soil|barrier|spot|foam)|foam_(?:drill|recurring)$)/;
const TERMITE_LIQUID_VISIT_RE = /\b(?:subterranean\s+termite|liquid\s+termite|termite\s+(?:spot|foam|liquid|trench|trenching|pre[- ]?treat(?:ment)?|pre[- ]?slab|preslab|slab|soil|barrier)|termiticide|pre[- ]?slab|slab\s+pre[- ]?treat(?:ment)?|sub[- ]?slab|drill[- ]and[- ]foam\s+termite|recurring\s+foam\s+treatment)\b/i;
const NON_LIQUID_TERMITE_VISIT_RE = /\b(?:pest|bait|monitor|monitoring|inspection|wdo|renewal|bond)\b/i;

export function productEpaRegNumber(product, catalog = null) {
  const direct = product?.epa_reg_number ?? product?.epaRegNumber ?? product?.epa_registration_number ?? product?.product?.epa_reg_number ?? null;
  if (direct) return direct;
  if (!Array.isArray(catalog) || !product?.id) return null;
  return catalog.find((p) => String(p.id) === String(product.id))?.epa_reg_number ?? null;
}

// Subterranean liquid / trenching / pre-slab / spot / foam termite treatments are governed by the separate termite label
// section of EPA 53883-279, not the exterior perimeter pest yearly cap. Combined pest + termite bait monitoring
// visits (e.g. pest_termite_bait_quarterly) and bait/inspection visits still follow the perimeter pest cap.
const serviceKeyOf = (service) => String(service.completionProfile?.serviceKey || service.serviceKey || service.service_key_snapshot || '').toLowerCase();
export function isTermiteTaurusExempt(service) {
  if (!service || typeof service !== 'object') return false;
  const key = serviceKeyOf(service);
  const label = String(service.serviceType || service.service_type || '');
  if (key && /(^pest_|bait|monitor|inspection|renewal|bond)/.test(key)) return false;
  // A treatment's own key outranks its name: "Termite Liquid Treatment + 1-Year Bond" is still the treatment.
  if (TERMITE_LIQUID_KEY_RE.test(key)) return true;
  return !NON_LIQUID_TERMITE_VISIT_RE.test(label) && TERMITE_LIQUID_VISIT_RE.test(label);
}

const matchesProduct = (product, nameRe, epaRe) => {
  if (!product || typeof product !== 'object') return false;
  const epa = String(productEpaRegNumber(product) || '').trim();
  if (epa && epaRe.test(epa)) return true;
  return nameRe.test(String(product.name || product.product_name || product.productName || '').trim());
};
// The house mix's own row: Navigator, or the Taurus that is left.
export const isFoundationProduct = (product) => matchesProduct(product, FOUNDATION_RE, FOUNDATION_EPA_RE);
// Any product the yearly count covers: Taurus SC, Navigator SC or Termidor SC.
export const isCountedFipronil = (product) => matchesProduct(product, COUNTED_RE, COUNTED_EPA_RE);

// Termite work with Taurus, Navigator or Termidor SC starts at 0.8 fl oz per gallon (0.06%), the least their labels allow
// (owner ruling 2026-12-24). Soil work may go to 1.6 (0.125%) for severe infestations, problem soils or difficult
// construction; spot, void, wood and foam work stays at 0.06%. Never the pest perimeter mix or a station check.
export const productForVisit = (product, service) => {
  if (!isTermiteTaurusExempt(service) || !isCountedFipronil(product)) return product;
  const spot = /spot|foam/i.test(`${serviceKeyOf(service)} ${service.serviceType || service.service_type || ''}`);
  return { ...product, default_rate: spot ? '0.8' : '0.8-1.6', default_unit: 'fl_oz/gal', application_method: spot ? 'spot_treatment' : 'soil_drench' };
};

// The note for a termite row mixed stronger than the label allows for the way it went down. Warns only.
export function termiteMixNote(service, products) {
  if (!isTermiteTaurusExempt(service)) return null;
  const notes = (Array.isArray(products) ? products : []).filter(isCountedFipronil).map((row) => {
    const [most, percent, work] = row.applicationMethod === 'soil_drench' ? [1.6, '0.125%', 'termite soil work'] : [0.8, '0.06%', 'termite spot and foam work'];
    return flOzPerGal(row.rate, row.rateUnit) > most + 1e-6 ? `${row.name} is over ${most} fl oz per gallon (${percent}), the most its label allows for ${work}.` : null;
  });
  return notes.filter(Boolean).join(' ') || null;
}

// The server's `taurusYearly` object when it answers whether another application fits; null when unknown.
export function taurusYearlyOf(taurusYearly) {
  return typeof taurusYearly?.eligible === 'boolean' ? taurusYearly : null;
}

const known = (taurusYearly) => taurusYearlyOf(taurusYearly) !== null;
// Whether the house mix, a 0.06% application, still fits this home's year.
const hasRoom = (taurusYearly) => known(taurusYearly) && taurusYearly.eligibleHigh === true;

export { HOUSE_FL_OZ_PER_GAL };
// A per-gallon fl oz unit (the house row's seed applies only in "fl_oz/gal" / "oz/gal").
export const isFlOzPerGal = isFlOzPerGalUnit;
// Whether a row's amount is the house mix's (tsp, gal and mL converted; a unitless amount reads as fl oz).
export const isHouseTaurusAmount = (totalAmount, amountUnit) => isHouseTaurusFlOz(flOzAmount(totalAmount, amountUnit, { nullUnitIsFlOz: true }));
// A selected row that is a 0.06% application, by the rule the yearly count applies to the saved ledger row
// (shared/taurus-concentration.cjs): its dilution, else its per-gallon rate, else its amount against the
// 1.6 fl oz a 4 gal tank takes at 0.03%. A reopened recap's recorded row carries the ledger's dilution and application date; a row
// being entered is dated by `strongHouseMix` (the server's `taurusYearly.strongHouseMix`: the visit may be dated on a
// day whose house mix was 0.06%).
export const isHighTaurusRate = (row, { strongHouseMix = false } = {}) => taurusConcentration({
  dilution: row?.dilution,
  rate: row?.rate,
  rateUnit: row?.rateUnit,
  amount: row?.totalAmount,
  amountUnit: row?.amountUnit,
  strongHouseMix: typeof row?.applicationDate === 'string' ? isStrongHouseMixDay(row.applicationDate) : strongHouseMix,
  nullAmountUnitIsFlOz: true,
}) === 'high';

// pestDefaultMixSelections(...) rows, minus Navigator SC (or Taurus) unless the home is known to have room under the label.
export function applyTaurusYearlyLimit(selections, taurusYearly) {
  const list = Array.isArray(selections) ? selections : [];
  return hasRoom(taurusYearly) ? list : list.filter(({ product }) => !isFoundationProduct(product));
}

const UNKNOWN_LINE = 'Skip Navigator and Taurus: yearly count unavailable.';
export const UNKNOWN_SELECTED_WARNING = "This year's Navigator count is unavailable. Confirm this home is still within the label's yearly limit before applying.";

// The line under the house mix when Navigator was left out; null when the answer says it stays.
export function taurusLeftOutLine(taurusYearly) {
  if (!known(taurusYearly)) return UNKNOWN_LINE;
  return hasRoom(taurusYearly) ? null : `Skip Navigator and Taurus: yearly label limit reached (${taurusYearly.count} this year).`;
}

/** What the visit card says in place of Navigator's amounts at this home; null when it stays. */
export const foundationSkipLine = (card, product) => (
  card.serviceLine === 'pest' && isFoundationProduct(product) ? taurusLeftOutLine(card.pestSizing?.taurusYearly) : null
);

const SHARED_COUNT_LINE = 'Navigator, Taurus and Termidor SC share one yearly count.';
// A tech who picked Taurus or Termidor sees why the line talks about Navigator.
const withSharedLine = (line, list) => (list.some((p) => isCountedFipronil(p) && !/^navigator/i.test(p.name || '')) ? `${line} ${SHARED_COUNT_LINE}` : line);

// The warning when a counted row is on the list although the label has no room for it at this home; null otherwise.
// A row mixed above 0.4 fl_oz/gal is a 0.06% application and is judged by `eligibleHigh`, any other by `eligible`.
// `products` are the selected rows ({ name, epaRegNumber, rate, rateUnit, totalAmount, amountUnit }) or catalog entries; warns only, never blocks.
export function taurusOverLimitWarning(taurusYearly, products) {
  if (!known(taurusYearly)) return null;
  const list = Array.isArray(products) ? products : [];
  const over = list.some((p) => {
    if (!isCountedFipronil(p)) return false;
    const high = isHighTaurusRate(p, { strongHouseMix: taurusYearly.strongHouseMix === true });
    const fits = high && typeof taurusYearly.eligibleHigh === 'boolean' ? taurusYearly.eligibleHigh : taurusYearly.eligible;
    return fits === false;
  });
  return over ? withSharedLine("Over the label's yearly Navigator limit at this home.", list) : null;
}

// The one note a close-out shows:
//   - when a counted product is selected over a known limit -> over-limit warning;
//   - when one is selected while this year's count is unavailable -> unknown-history warning (warns only, never blocks);
//   - on a visit that opens on the house mix (`mixVisit`) with none selected -> left-out line;
//   - else null (including while the count is still loading).
// On a termite treatment visit only a row recorded as a perimeter spray is judged: the ledger counts that row and no other.
export function taurusYearlyNote(taurusYearly, selectedProducts, { mixVisit = false, countChecked = true, service = null } = {}) {
  if (!countChecked) return null;
  const termite = isTermiteTaurusExempt(service);
  const selected = Array.isArray(selectedProducts) ? selectedProducts : [];
  const list = termite ? selected.filter((p) => /perimeter/i.test(String(p?.applicationMethod || ''))) : selected;
  const warning = taurusOverLimitWarning(taurusYearly, list);
  if (warning) return warning;
  const hasCounted = list.some(isCountedFipronil);
  if (!known(taurusYearly) && hasCounted) return withSharedLine(UNKNOWN_SELECTED_WARNING, list);
  return mixVisit && !termite && !hasCounted ? taurusLeftOutLine(taurusYearly) : null;
}
