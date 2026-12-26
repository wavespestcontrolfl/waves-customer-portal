// client/src/lib/visit-rates.js
//
// How strong this visit mixed each product: the Low, Medium or High a technician slid to on the visit's mix sheets, or the one the sheet
// opened at. The finish screen records that strength (owner 2026-12-26). Kept on the phone for two days, so a reload between the mixing
// and the finish does not lose it; it holds ids and rates only, and signing out clears it (adminAuth.js).
import { TSP_PER_FL_OZ } from './measure-units';
import { VISIT_RATES_KEY } from './visit-rates-key';

const KEEP_MS = 48 * 60 * 60 * 1000;
let memory = {};

function readAll() {
  try { memory = JSON.parse(localStorage.getItem(VISIT_RATES_KEY) || '{}') || {}; } catch { /* storage unavailable: this page's own copy */ }
  return memory;
}
function writeAll(all) {
  memory = Object.fromEntries(Object.entries(all).filter(([, { at }]) => Date.now() - at < KEEP_MS));
  try { localStorage.setItem(VISIT_RATES_KEY, JSON.stringify(memory)); } catch { /* storage unavailable or full */ }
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
  const all = readAll();
  const had = all[visitId]?.rates || {};
  const fresh = found.filter(([id]) => moved || !had[idKey(id)]);
  if (!fresh.length) return;
  writeAll({ ...all, [visitId]: { at: Date.now(), rates: { ...had, ...Object.fromEntries(fresh.map(([id, rate]) => [idKey(id), { ...rate, unit: unitKey(rate.unit) }])) } } });
}

/** The rate kept for one product of the visit, or null. */
export function visitRate(visitId, productId) {
  const kept = visitId && productId ? readAll()[visitId] : null;
  const rate = kept && Date.now() - kept.at < KEEP_MS ? kept.rates?.[idKey(productId)] : null;
  return isRate(rate) ? rate : null;
}

/** What went in each gallon, `{ amount, unit }`, or null for a product not mixed by the gallon. */
export function visitGallonRate(visitId, productId) {
  const rate = visitRate(visitId, productId);
  if (!rate) return null;
  if (rate.unit === 'tsp') return { amount: Math.round((rate.amount / TSP_PER_FL_OZ) * 10000) / 10000, unit: 'fl_oz' };
  if (rate.per === 'gallon') return { amount: rate.amount, unit: rate.unit };
  return Number(rate.carrier) > 0 ? { amount: Math.round((rate.amount / rate.carrier) * 10000) / 10000, unit: rate.unit } : null;
}

/** A lawn plan item at the rate this visit mixed it: its amount goes with it. As it was when nothing was kept, or in another unit. */
export function atVisitRate(planned, visitId, productId) {
  const rate = planned && visitRate(visitId, productId);
  const had = Number(planned?.ratePer1000);
  if (!rate || rate.per !== '1000' || !(had > 0) || unitKey(planned.rateUnit).split('/')[0] !== rate.unit) return planned;
  const share = rate.amount / had;
  return {
    ...planned,
    ratePer1000: rate.amount,
    ...(Number(rate.carrier) > 0 && { carrierGalPer1000: rate.carrier }),
    ...(Number(planned.amount) > 0 && { amount: Math.round(planned.amount * share * 1000) / 1000 }),
  };
}

const GRAMS = { g: 1, oz: 28.3495, lb: 453.592 };
/** The rate this visit mixed a product at, in a finish screen row's own unit ("g/gal", or "oz" per 1,000 sq ft), or null. */
export function visitRateIn(visitId, productId, rateUnit) {
  const [base, per] = unitKey(rateUnit).split('/');
  const kept = per === 'gal' ? visitGallonRate(visitId, productId) : visitRate(visitId, productId);
  if (!kept || (per !== 'gal' && kept.per !== '1000') || (per && !/^gal$|^1000/.test(per))) return null;
  if (kept.unit === base) return Number(kept.amount);
  const share = GRAMS[kept.unit] / GRAMS[base];
  return share > 0 ? Math.round(kept.amount * share * 10000) / 10000 : null;
}
