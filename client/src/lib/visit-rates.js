// client/src/lib/visit-rates.js
//
// How strong this visit mixed each product: the Low, Medium or High a technician slid to on the visit's mix sheets, or the one the sheet
// opened at. The finish screen records that strength (owner 2026-12-26). Kept on the phone for two days, so a reload between the mixing
// and the finish does not lose it; it holds ids and rates only, and signing out clears it (adminAuth.js).
import { detectServiceCategory } from './service-colors';
import { VISIT_RATES_KEY } from './visit-rates-key';

const KEEP_MS = 48 * 60 * 60 * 1000;
let memory = {};
let unsaved = false; // the phone would not store the last change, so this page's own copy is the newer one

function readAll() {
  if (unsaved) return memory;
  try { memory = JSON.parse(localStorage.getItem(VISIT_RATES_KEY) || '{}') || {}; } catch { /* storage unavailable: this page's own copy */ }
  return memory;
}
function writeAll(all) {
  memory = Object.fromEntries(Object.entries(all).filter(([, { at }]) => Date.now() - at < KEEP_MS));
  try { localStorage.setItem(VISIT_RATES_KEY, JSON.stringify(memory)); unsaved = false; } catch { unsaved = true; }
}

// What is kept for one visit; nothing once it is two days old, so a later change never brings an old rate or pick back.
function keptFor(visitId) {
  const kept = visitId ? readAll()[visitId] : null;
  return kept && Date.now() - kept.at < KEEP_MS ? kept : {};
}
const writeVisit = (visitId, change) => writeAll({ ...readAll(), [visitId]: { ...keptFor(visitId), at: Date.now(), ...change } });

const watchers = new Set();
/** Calls `onChange` after any rate is kept, until the returned function is called: one product can be on two open sheets. */
export function watchVisitRates(onChange) {
  watchers.add(onChange);
  return () => { watchers.delete(onChange); };
}

const unitKey = (unit) => String(unit || '').trim().toLowerCase().replace(/\s+/g, '_').replace(/^lbs$/, 'lb');
const idKey = (id) => String(id).toLowerCase();
const isRate = (rate) => Number(rate?.amount) > 0 && Boolean(rate.unit);

/**
 * Keeps `rates`, `{ [productId]: { label, amount, unit, per: 'gallon' | '1000', carrier } }`, for the visit. A rate that was only shown
 * (`moved` false) never stands over one already kept: the visit's own sheet comes before a look in the calculator.
 */
export function keepVisitRates(visitId, rates, moved) {
  const found = Object.entries(rates || {}).filter(([, rate]) => isRate(rate));
  if (!visitId || !found.length) return;
  const had = keptFor(visitId).rates || {};
  const fresh = found.filter(([id]) => moved || !had[idKey(id)]);
  if (!fresh.length) return;
  writeVisit(visitId, { rates: { ...had, ...Object.fromEntries(fresh.map(([id, rate]) => [idKey(id), { ...rate, unit: unitKey(rate.unit) }])) } });
  watchers.forEach((tell) => tell());
}

/** The rate kept for one product of the visit, or null. */
export function visitRate(visitId, productId) {
  const rate = productId ? keptFor(visitId).rates?.[idKey(productId)] : null;
  return isRate(rate) ? rate : null;
}

// Kept beside the rates, with a time of their own: a pick never keeps an old rate alive, and a finish screen opening keeps neither.
const picksOf = (visitId) => visitId && `picks:${visitId}`;

/** Diagnose's Use: the product starts on the visit's finish screen. `on` false takes it back. `line`: the work it was picked for; a visit
 *  since changed to other work starts over. `slug`: the answer it came from, which the finish screen checks again. */
export function keepVisitPick(visitId, line, productId, on = true, slug = null) {
  if (!visitId || !productId) return;
  const { picks = [], added = [], slugs } = picksFor(visitId, line);
  const others = picks.filter((id) => id !== idKey(productId));
  writeVisit(picksOf(visitId), { line, added, picks: on ? [...others, idKey(productId)] : others, slugs: { ...slugs, [idKey(productId)]: slug } });
}

const picksFor = (visitId, line) => { const kept = keptFor(picksOf(visitId)); return kept.line === line ? kept : {}; };

/** The ids of the products picked with Use for this work on the visit. */
export const visitPicks = (visitId, line) => picksFor(visitId, line).picks || [];

/** The answers this visit's picks came from. */
export const pickSlugs = (visitId, line) => {
  const { picks = [], slugs = {} } = picksFor(visitId, line);
  return [...new Set(picks.map((id) => slugs[id]).filter(Boolean))];
};

/** Forgets each pick its answer no longer gives this visit: its grass was corrected, or it became a follow-up. `uses`: product ids by
 *  answer asked about; a pick made since is left alone. What a pick put on a saved finish screen is still known as its own, so that screen can take it off. */
export function dropOldPicks(visitId, line, uses) {
  const kept = picksFor(visitId, line);
  const { picks = [], slugs = {} } = kept;
  const still = picks.filter((id) => !uses[slugs[id]] || uses[slugs[id]].map(idKey).includes(id));
  if (still.length < picks.length) writeVisit(picksOf(visitId), { at: kept.at, picks: still });
}

/** A finish screen opening with `here`, the ids it holds: what is picked, and what a pick put on it that was since taken back. */
export function settleVisitPicks(visitId, line, here) {
  const { picks = [], added = [], at } = picksFor(visitId, line);
  const had = new Set(here.map(idKey));
  if (picks.length || added.length) writeVisit(picksOf(visitId), { at, added: picks.filter((id) => added.includes(id) || !had.has(id)) });
  return { picked: picks, takenBack: added.filter((id) => !picks.includes(id)) };
}

const WORK = { lawn: "lawn", tree: "tree_shrub", pest: "pest" };
/** The work a Diagnose pick can be for on this visit, or null: a rodent, termite or mosquito stop takes none. Pest named first is pest
 *  work and so is a palmetto roach, as the server reads them (detectServiceLine). */
export const pickLineFor = (serviceType) => (/\bpalmetto\b|\bpest\b.*\b(rodent|termite)\b/i.test(serviceType || "") ? "pest" : WORK[detectServiceCategory(serviceType)] || null);

/** The full form fills in its own products, so it only names what was picked in Diagnose for this work and is not on it yet, or null. */
export function missedPicksNote(visitId, serviceType, products, onForm) {
  const picks = visitPicks(visitId, pickLineFor(serviceType));
  const has = new Set((onForm || []).map((row) => idKey(row.productId)));
  const names = (products || []).filter(({ id }) => picks.includes(idKey(id)) && !has.has(idKey(id))).map(({ name }) => name);
  return names.length ? `Picked in Diagnose and not added yet: ${names.join(", ")}.` : null;
}

/** The technician took a picked product off the finish screen. */
export function forgetVisitPick(visitId, productId) {
  const without = (ids = []) => ids.filter((id) => id !== idKey(productId));
  const { picks, added, at = Date.now() } = keptFor(picksOf(visitId));
  writeVisit(picksOf(visitId), { at, picks: without(picks), added: without(added) });
}

const DRY = { g: 1, oz: 28.3495, lb: 453.592 };
const WET = { ml: 1, tsp: 4.92892, fl_oz: 29.5735, gal: 3785.41 };
/** An amount in another unit of its own kind, or null: a weight never becomes a liquid. */
export function inUnit(amount, fromUnit, toUnit) {
  const [from, to] = [fromUnit, toUnit].map(unitKey);
  if (from === to) return Number(amount);
  const share = [DRY, WET].map((units) => units[from] / units[to]).find((ratio) => ratio > 0);
  return share ? Math.round(amount * share * 10000) / 10000 : null;
}

/** What went in each gallon, `{ amount, unit }`, or null for a product not mixed by the gallon. A small liquid measure reads in fl oz. */
export function visitGallonRate(visitId, productId) {
  const rate = visitRate(visitId, productId);
  const gallons = rate?.per === '1000' ? Number(rate.carrier) : 1;
  if (!rate || !(gallons > 0)) return null;
  const unit = rate.unit in WET ? 'fl_oz' : rate.unit;
  return { amount: Math.round((inUnit(rate.amount, rate.unit, unit) / gallons) * 10000) / 10000, unit };
}

/** The rate this visit mixed a product at, in a finish screen row's own unit ("g/gal", or "oz" per 1,000 sq ft), or null. */
export function visitRateIn(visitId, productId, rateUnit) {
  const [base, per] = unitKey(rateUnit).split('/');
  const kept = per === 'gal' ? visitGallonRate(visitId, productId) : visitRate(visitId, productId);
  if (!kept || (per !== 'gal' && kept.per !== '1000') || (per && !/^gal$|^1000/.test(per))) return null;
  return inUnit(kept.amount, kept.unit, base);
}

/** A lawn plan item at the rate this visit mixed it: its amount goes with it. As it was when nothing was kept for it. */
export function atVisitRate(planned, visitId, productId) {
  const had = Number(planned?.ratePer1000);
  const rate = had > 0 ? visitRateIn(visitId, productId, planned.rateUnit) : null;
  if (!rate || /\/gal/i.test(planned.rateUnit)) return planned;
  const { carrier } = visitRate(visitId, productId);
  return {
    ...planned,
    ratePer1000: rate,
    ...(Number(carrier) > 0 && { carrierGalPer1000: carrier }),
    ...(Number(planned.amount) > 0 && { amount: Math.round(planned.amount * (rate / had) * 1000) / 1000 }),
  };
}
