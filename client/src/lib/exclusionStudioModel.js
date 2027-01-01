// Pure geometry, work-run/pin catalog, deterministic $0 captions, one-way pricing sync,
// private staff route-profit math, and offline IndexedDB+localStorage autosave for Exclusion Studio.
const METERS_PER_FOOT = 0.3048;
const DB_NAME = 'waves_exclusion_studio_v1';
const STORE_NAME = 'drafts';
export const MAX_STUDIO_RUNS = 40;
export const MAX_STUDIO_PINS = 40;
export const MAX_RUN_POINTS = 30;

export const RUN_KINDS = Object.freeze({
  barrel_eave: { key: 'barrel_eave', label: 'Barrel-Tile Eave Closure', shortLabel: 'Barrel Eave', color: '#D97706', rateLabel: '$12/ft ($395 min)' },
  mesh_soft: { key: 'mesh_soft', label: 'Linear Mesh (Soft / Soffit)', shortLabel: 'Soft Mesh', color: '#0D9488', rateLabel: '$14/LF' },
  mesh_hard: { key: 'mesh_hard', label: 'Linear Mesh (Hard / Roofline)', shortLabel: 'Hard Mesh', color: '#DC2626', rateLabel: '$22/LF' },
});
export const PIN_CATEGORIES = Object.freeze({
  standard_point: { key: 'standard_point', label: 'Standard Entry Point', priceLabel: '$75', defaultCaption: 'Seal the gap with 1/4-inch galvanized steel mesh, fastened with screws and washers' },
  roof_high_point: { key: 'roof_high_point', label: 'Roof / High Entry Point', priceLabel: '$150+', defaultCaption: 'Seal the gap where the roof lines meet with 1/4-inch galvanized steel mesh, fastened with screws and washers' },
  standard_bird_box: { key: 'standard_bird_box', label: 'Standard Bird Box', boxRate: 'standard', defaultCaption: 'Install custom-fitted metal bird box exclusion at roof return' },
  tile_high_bird_box: { key: 'tile_high_bird_box', label: 'Tile / High Bird Box', boxRate: 'tileHighAccess', defaultCaption: 'Install tile-profile metal bird box at elevated roof intersection' },
  custom_bird_box: { key: 'custom_bird_box', label: 'Custom Oversized Bird Box', boxRate: 'customOversized', defaultCaption: 'Fabricate and install oversized metal bird box at complex roof joint' },
  advisory: { key: 'advisory', label: 'Note / Photo Only (No Charge)', priceLabel: '$0', defaultCaption: 'Documented site finding for homeowner reference' },
});
// Entry points on a spot repair charge the server's spot price when it sends one, and bird boxes the server's prices; every other pin keeps its own label.
const SPOT_PRICE_LABELS = Object.freeze({ standard_point: (price) => `$${price}`, roof_high_point: (price) => `$${price}+` });
export const pinPriceLabel = (category, spotPrice, boxRates) => {
  if (category.boxRate) return boxRates ? `$${boxRates[category.boxRate]}${category.key === 'custom_bird_box' ? '+' : ''}` : 'price not loaded';
  const label = SPOT_PRICE_LABELS[category.key];
  if (label && spotPrice === false) return 'price not loaded';
  return label && spotPrice ? label(spotPrice) : category.priceLabel;
};
const RUN_KIND_TO_FIELD = Object.freeze({ barrel_eave: 'barrelEaveFt', mesh_soft: 'meshSoftLF', mesh_hard: 'meshConcreteLF' });
const PIN_CATEGORY_TO_FIELD = Object.freeze({ standard_point: 'standardWireMeshPoints', roof_high_point: 'advancedWireMeshPoints', standard_bird_box: 'standardBirdBoxes', tile_high_bird_box: 'tileHighBirdBoxes', custom_bird_box: 'customBirdBoxes' });

export function measureNormalizedRunFeet(points, frame) {
  if (!Array.isArray(points) || points.length < 2 || !frame?.groundWidthM || !frame?.groundHeightM) return 0;
  const bounded = points.slice(0, MAX_RUN_POINTS);
  let totalM = 0;
  for (let i = 1; i < bounded.length; i += 1) {
    const dE = (Number(bounded[i].x) - Number(bounded[i - 1].x)) * frame.groundWidthM;
    const dN = (Number(bounded[i - 1].y) - Number(bounded[i].y)) * frame.groundHeightM;
    if (Number.isFinite(dE) && Number.isFinite(dN)) totalM += Math.hypot(dE, dN);
  }
  return Math.round((totalM / METERS_PER_FOOT) * 10) / 10;
}
export function effectiveRunFeet(run, frame = null) {
  const manual = Number(run?.manualFeet);
  if (Number.isFinite(manual) && manual > 0) return { feet: Math.round(manual * 10) / 10, source: 'tape_laser' };
  const stored = Number(run?.measuredFeet);
  if (Number.isFinite(stored) && stored > 0) return { feet: Math.round(stored * 10) / 10, source: 'aerial' };
  return { feet: measureNormalizedRunFeet(run?.points, frame), source: 'aerial' };
}
export function defaultPinCaption(category, locationHint = '') {
  const base = PIN_CATEGORIES[category]?.defaultCaption || PIN_CATEGORIES.standard_point.defaultCaption;
  const hint = String(locationHint || '').trim();
  return hint ? `${hint}: ${base}` : base;
}
export function studioCapStatus(studio) {
  const runs = Array.isArray(studio?.runs) ? studio.runs.filter((r) => r?.confirmed === true) : [];
  const pins = Array.isArray(studio?.pins) ? studio.pins.filter((p) => p?.confirmed === true) : [];
  return { confirmedRuns: runs.length, confirmedPins: pins.length, runsAtCap: runs.length >= MAX_STUDIO_RUNS, pinsAtCap: pins.length >= MAX_STUDIO_PINS, runsOverflow: Math.max(0, runs.length - MAX_STUDIO_RUNS), pinsOverflow: Math.max(0, pins.length - MAX_STUDIO_PINS) };
}
function accumulateConfirmedRuns(out, runs, frame) {
  for (const run of runs.filter((r) => r?.confirmed === true && RUN_KIND_TO_FIELD[r.kind]).slice(0, MAX_STUDIO_RUNS)) {
    const { feet } = effectiveRunFeet(run, frame);
    if (feet > 0) out[RUN_KIND_TO_FIELD[run.kind]] += feet;
  }
}
// One-way sync from confirmed studio items into V2 exclusion pricing inputs; unconfirmed AI/starter items never price.
export function studioToPricingInputs(studio) {
  const out = { barrelEaveFt: 0, meshSoftLF: 0, meshConcreteLF: 0, standardWireMeshPoints: 0, advancedWireMeshPoints: 0, standardBirdBoxes: 0, tileHighBirdBoxes: 0, customBirdBoxes: 0 };
  if (!studio || typeof studio !== 'object') return out;
  accumulateConfirmedRuns(out, Array.isArray(studio.runs) ? studio.runs : [], studio.imageryMeta?.frame || null);
  for (const pin of (Array.isArray(studio.pins) ? studio.pins : []).filter((p) => p?.confirmed === true && PIN_CATEGORIES[p.category]).slice(0, MAX_STUDIO_PINS)) {
    const field = PIN_CATEGORY_TO_FIELD[pin.category];
    if (field) out[field] += 1;
  }
  out.barrelEaveFt = Math.round(out.barrelEaveFt * 10) / 10; out.meshSoftLF = Math.round(out.meshSoftLF * 10) / 10; out.meshConcreteLF = Math.round(out.meshConcreteLF * 10) / 10;
  return out;
}
const routeProfitBand = (revPerHr, marginPct) => (revPerHr >= 220 && marginPct >= 65 ? 'strong' : (revPerHr >= 140 && marginPct >= 50 ? 'ok' : 'below_route'));
export function computeRouteProfit({ quoteTotal = 0, estimatedMinutes = 120, materialCostEst = 0, laborRatePerHr = 35, stopBenchmark = 93.12 } = {}) {
  const revenue = Math.max(0, Number(quoteTotal) || 0);
  const hours = Math.round((Math.max(30, Number(estimatedMinutes) || 120) / 60) * 100) / 100;
  const laborCost = Math.round(hours * laborRatePerHr * 100) / 100;
  const materials = Math.max(0, Number(materialCostEst) || 0);
  const netMargin = Math.round((revenue - laborCost - materials) * 100) / 100;
  const marginPct = revenue > 0 ? Math.round((netMargin / revenue) * 100) : 0;
  const revenuePerHour = Math.round(revenue / hours);
  const stopEquivalents = stopBenchmark > 0 ? Math.round((revenue / stopBenchmark) * 10) / 10 : 0;
  return { revenue, hours, laborCost, materialCostEst: materials, netMargin, marginPct, revenuePerHour, stopEquivalents, band: routeProfitBand(revenuePerHour, marginPct) };
}
const localKey = (k) => `${DB_NAME}:${k}`;
const readLocalDraft = (k) => { try { const raw = localStorage.getItem(localKey(k)); return raw ? JSON.parse(raw) : null; } catch { return null; } };
const writeLocalDraft = (k, record) => { try { localStorage.setItem(localKey(k), JSON.stringify(record)); return true; } catch { return false; } };
const removeLocalDraft = (k) => { try { localStorage.removeItem(localKey(k)); return true; } catch { return false; } };
function openStudioDb() {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => { if (!req.result.objectStoreNames.contains(STORE_NAME)) req.result.createObjectStore(STORE_NAME); };
      req.onsuccess = () => resolve(req.result); req.onerror = () => resolve(null);
    } catch { resolve(null); }
  });
}
const idbRun = (db, mode, fn) => new Promise((resolve) => { try { fn(db.transaction(STORE_NAME, mode), resolve); } catch { resolve(null); } });
const idbPut = (db, key, rec) => idbRun(db, 'readwrite', (tx, res) => { tx.objectStore(STORE_NAME).put(rec, String(key)); tx.oncomplete = () => res(true); tx.onerror = () => res(false); tx.onabort = () => res(false); });
const idbGet = (db, key) => idbRun(db, 'readonly', (tx, res) => { const r = tx.objectStore(STORE_NAME).get(String(key)); r.onsuccess = () => res(r.result || null); r.onerror = () => res(null); tx.onabort = () => res(null); });
const idbDelete = (db, key) => idbRun(db, 'readwrite', (tx, res) => { tx.objectStore(STORE_NAME).delete(String(key)); tx.oncomplete = () => res(true); tx.onerror = () => res(false); tx.onabort = () => res(false); });
function newestDraft(a, b) {
  if (!a) return b || null;
  if (!b) return a;
  const ta = Date.parse(a.savedAt || ''); const tb = Date.parse(b.savedAt || '');
  return Number.isFinite(tb) && (!Number.isFinite(ta) || tb > ta) ? b : a;
}
export async function saveStudioDraftOffline(draftKey, payload) {
  const record = { ...payload, savedAt: new Date().toISOString(), syncState: payload?.syncState || 'saved_on_device' };
  const db = await openStudioDb();
  if (db && (await idbPut(db, draftKey, record))) { removeLocalDraft(draftKey); return { ok: true, storage: 'indexeddb', savedAt: record.savedAt }; }
  return writeLocalDraft(draftKey, record) ? { ok: true, storage: 'localstorage', savedAt: record.savedAt } : { ok: false, storage: 'none' };
}
export async function loadStudioDraftOffline(draftKey) {
  const db = await openStudioDb();
  return newestDraft(db ? await idbGet(db, draftKey) : null, readLocalDraft(draftKey));
}
export async function clearStudioDraftOffline(draftKey) {
  const db = await openStudioDb();
  return Boolean((db ? await idbDelete(db, draftKey) : true) && removeLocalDraft(draftKey));
}
