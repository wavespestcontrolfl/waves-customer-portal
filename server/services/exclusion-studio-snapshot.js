'use strict';

// Exclusion Studio draft validation, server-owned persistence guard, priced-scope match check,
// atomic send-time freeze, presigned S3 pin photos, and fail-closed public /data builder.
const { S3Client, GetObjectCommand } = require('@aws-sdk/client-s3');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');
const db = require('../models/db');
const config = require('../config');
const logger = require('./logger');
const { addressKey, addressZip } = require('./misting-layout-validate');
const { storedRodentExclusionRows } = require('./estimate-result-container');
const { customerCopyViolations, containsReportAccessCode } = require('./service-report/technician-report-copy');

const METERS_PER_FOOT = 0.3048; const MAX_STUDIO_RUNS = 40; const MAX_STUDIO_PINS = 40; const MAX_RUN_POINTS = 30; const DOC_PHOTO_URL_SECONDS = 20 * 60;
const RUN_FIELD = { barrel_eave: 'barrelEaveFt', mesh_soft: 'meshSoftLF', mesh_hard: 'meshConcreteLF' };
const PIN_FIELD = { standard_point: 'standardWireMeshPoints', roof_high_point: 'advancedWireMeshPoints', standard_bird_box: 'standardBirdBoxes', tile_high_bird_box: 'tileHighBirdBoxes', custom_bird_box: 'customBirdBoxes' };
const ALLOWED_RUN_KINDS = new Set(Object.keys(RUN_FIELD));
const ALLOWED_PIN_CATEGORIES = new Set([...Object.keys(PIN_FIELD), 'advisory']);
const ALLOWED_IMAGE_HOSTS = new Set(['www.mymanatee.org', 'ags3.scgov.net', 'srqgis.sarasotafl.gov', 'agis.charlottecountyfl.gov', 'maps.hillsboroughcounty.org', 'imagery.nationalmap.gov']);
const TRUSTED_IMAGE_LABELS = new Set(['Manatee County 2026 (3-inch)', 'Manatee County 2025 (3-inch)', 'Sarasota County 2026 (3-inch)', 'City of Sarasota 2025 (3-inch)', 'Charlotte County 2026 (5-inch)', 'Hillsborough County 2023 (3-inch)', 'USGS National Map Aerial (1-ft public domain)']);
const PHOTO_KEY_RE = /^service-photos\/exclusion-studio\/([0-9a-f-]{36})\/[0-9a-f-]{36}\.jpg$/i;
const PRIVATE_NOTE_RE = /(\$\d|\b(margin|profit|labor|cost|stop benchmark|route-profit|internal|ai dot|starter wall)\b|\b\d{3}[-.\s]?\d{3}[-.\s]?\d{4}\b|@[a-z0-9.-]+\.[a-z]{2,})/i;
const s3 = new S3Client({ region: config.s3?.region, credentials: config.s3?.accessKeyId ? { accessKeyId: config.s3.accessKeyId, secretAccessKey: config.s3.secretAccessKey } : undefined });

const parsed = (v) => { if (v == null || typeof v !== 'string') return v ?? null; try { return JSON.parse(v); } catch { return null; } };
const timeMs = (v) => (v ? new Date(v).getTime() : NaN);
const clampNorm = (n) => (Number.isFinite(Number(n)) ? Math.round(Math.min(1, Math.max(0, Number(n))) * 10000) / 10000 : null);
function sameHome(a, b) {
  const key = addressKey(a);
  if (!key || key !== addressKey(b)) return false;
  const [zipA, zipB] = [addressZip(a), addressZip(b)];
  return !zipA || !zipB || zipA === zipB;
}
function safeAerialUrl(url) {
  const s = String(url || '').trim();
  if (!s || s.length > 1000) return null;
  try { const u = new URL(s); return u.protocol === 'https:' && ALLOWED_IMAGE_HOSTS.has(u.hostname) ? s : null; } catch { return null; }
}
function safeEstimatePhotoKey(key, estimateId = null) {
  const match = PHOTO_KEY_RE.exec(String(key || '').trim());
  return match && (!estimateId || match[1].toLowerCase() === String(estimateId).toLowerCase()) ? match[0] : null;
}
function cleanCaption(raw, fallback) {
  const text = String(raw || '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, 180);
  return !text || PRIVATE_NOTE_RE.test(text) || containsReportAccessCode(text) || customerCopyViolations(text).length ? fallback : text;
}
function extractFrame(raw) {
  const f = raw?.frame || raw?.imageryMeta?.frame || null;
  return f && Number(f.groundWidthM) > 0 && Number(f.groundHeightM) > 0 ? { groundWidthM: Math.round(Number(f.groundWidthM) * 100) / 100, groundHeightM: Math.round(Number(f.groundHeightM) * 100) / 100 } : null;
}
function measurePointsFeet(pts, frame) {
  if (!frame || pts.length < 2) return 0;
  let totalM = 0;
  for (let i = 1; i < pts.length; i += 1) totalM += Math.hypot((pts[i].x - pts[i - 1].x) * frame.groundWidthM, (pts[i - 1].y - pts[i].y) * frame.groundHeightM);
  return Math.round((totalM / METERS_PER_FOOT) * 10) / 10;
}
function resolveRunFeet(r, pts, frame) {
  const manual = Number(r.manualFeet);
  if (Number.isFinite(manual) && manual > 0) return { feet: Math.round(manual * 10) / 10, source: 'tape_laser', manualFeet: Math.round(manual * 10) / 10 };
  const stored = Number(r.measuredFeet) > 0 ? Number(r.measuredFeet) : (Number(r.feet) > 0 ? Number(r.feet) : 0);
  if (Number.isFinite(stored) && stored > 0) { const rounded = Math.round(stored * 10) / 10; return { feet: rounded, source: r.source === 'tape_laser' ? 'tape_laser' : 'aerial', measuredFeet: rounded }; }
  const computed = measurePointsFeet(pts, frame);
  return computed > 0 ? { feet: computed, source: 'aerial', measuredFeet: computed } : null;
}
function sanitizeSingleRun(r, idx, frame, { forStorage = false } = {}) {
  const pts = (Array.isArray(r.points) ? r.points : []).slice(0, MAX_RUN_POINTS).map((p) => ({ x: clampNorm(p?.x), y: clampNorm(p?.y) })).filter((p) => p.x !== null && p.y !== null);
  const resolved = pts.length >= 2 ? resolveRunFeet(r, pts, frame) : null;
  if (!resolved) return null;
  const base = { id: String(r.id || `run-${idx + 1}`).slice(0, 48), kind: r.kind, points: pts, feet: resolved.feet, source: resolved.source };
  return forStorage ? { ...base, confirmed: true, ...(resolved.manualFeet ? { manualFeet: resolved.manualFeet } : {}), ...(resolved.measuredFeet ? { measuredFeet: resolved.measuredFeet } : {}) } : base;
}
const sanitizeRuns = (runs, frame, opts = {}) => (Array.isArray(runs) ? runs.filter((r) => r && r.confirmed === true && ALLOWED_RUN_KINDS.has(r.kind)).slice(0, MAX_STUDIO_RUNS).map((r, i) => sanitizeSingleRun(r, i, frame, opts)).filter(Boolean) : []);
function sanitizePins(pins, { forStorage = false, estimateId = null } = {}) {
  if (!Array.isArray(pins)) return [];
  const out = [];
  for (const p of pins.filter((x) => x && x.confirmed === true && ALLOWED_PIN_CATEGORIES.has(x.category)).slice(0, MAX_STUDIO_PINS)) {
    const x = clampNorm(p.x); const y = clampNorm(p.y);
    if (x === null || y === null) continue;
    const photoKey = safeEstimatePhotoKey(p.photoKey, estimateId);
    const fallback = p.category === 'advisory' ? 'Documented site note' : 'Confirmed exclusion entry point';
    const base = { n: out.length + 1, x, y, category: p.category, label: cleanCaption(p.label || p.caption, fallback), ...(photoKey ? { photoKey } : {}) };
    out.push(forStorage ? { ...base, confirmed: true } : base);
  }
  return out;
}
const trustedImageLabel = (raw) => { const l = String(raw.imageLabel || raw.imageryMeta?.label || '').trim(); return TRUSTED_IMAGE_LABELS.has(l) ? l : null; };
function sanitizeExclusionStudioSnapshot(raw, { forStorage = false, estimateId = null, ignoreHide = false } = {}) {
  if (!raw || typeof raw !== 'object' || (!ignoreHide && raw.hideOnEstimate === true)) return null;
  const frame = extractFrame(raw); const runs = sanitizeRuns(raw.runs, frame, { forStorage }); const pins = sanitizePins(raw.pins, { forStorage, estimateId });
  if (!runs.length && !pins.length) return null;
  return { version: 1, address: String(raw.address || '').trim().slice(0, 240), imageUrl: safeAerialUrl(raw.imageUrl), imageYear: Number.isInteger(Number(raw.imageYear)) ? Number(raw.imageYear) : null, imageLabel: trustedImageLabel(raw), ...(frame ? { frame } : {}), runs, pins };
}
function flatAdminExclusionQuantities(src) {
  if (!src || typeof src !== 'object') return null;
  if (!['exclBarrelEaveFt', 'exclMeshSoftLF', 'exclMeshConcreteLF', 'exclStandardWireMesh', 'exclAdvancedWireMesh', 'exclStandardBirdBox', 'exclTileHighBirdBox', 'exclCustomBirdBox', 'exclSealScope', 'exclRoofStyle'].some((k) => src[k] !== undefined)) return null;
  return { barrelEaveFt: src.exclRoofStyle === 'barrel_tile' ? Number(src.exclBarrelEaveFt || 0) : 0, meshSoftLF: Number(src.exclMeshSoftLF || 0), meshConcreteLF: Number(src.exclMeshConcreteLF || 0), standardWireMeshPoints: Number(src.exclStandardWireMesh || 0), advancedWireMeshPoints: Number(src.exclAdvancedWireMesh || 0), standardBirdBoxes: Number(src.exclStandardBirdBox || 0), tileHighBirdBoxes: Number(src.exclTileHighBirdBox || 0), customBirdBoxes: Number(src.exclCustomBirdBox || 0) };
}
const reqSelectsExclusion = (req) => Array.isArray(req?.selectedServices) && req.selectedServices.some((s) => /^(rodent_)?exclusion$/i.test(String(s || '')));
function rowQuantities(rows) {
  const qtyRow = rows.find((r) => r && r.quantities && typeof r.quantities === 'object');
  return qtyRow ? { ...qtyRow.quantities, barrelEaveFt: Number(qtyRow.barrelEaveFt || 0) } : null;
}
function pricedExclusionQuantities(data, rows) {
  if ((data.result || data.engineResult) && !rows.length) return null;
  if (Array.isArray(data.engineRequest?.selectedServices)) return reqSelectsExclusion(data.engineRequest) ? flatAdminExclusionQuantities(data.engineRequest.options) : null;
  const direct = data.inputs?.services?.exclusion || data.engineInputs?.services?.exclusion;
  return direct && typeof direct === 'object' ? direct : (flatAdminExclusionQuantities(data.inputs) || rowQuantities(rows));
}
function confirmedStudioTotals(snapshot) {
  const totals = {};
  for (const r of snapshot.runs) { const f = RUN_FIELD[r.kind]; if (f) totals[f] = (totals[f] || 0) + Number(r.feet || 0); }
  for (const p of snapshot.pins) { const f = PIN_FIELD[p.category]; if (f) totals[f] = (totals[f] || 0) + 1; }
  return totals;
}
function studioConfirmedScopeMatchesEstimate(snapshot, data) {
  if (!snapshot || !data) return false;
  const rows = storedRodentExclusionRows(data); const exclIn = pricedExclusionQuantities(data, rows);
  if ((!rows.length && !exclIn) || ((data.result || data.engineResult) && !rows.length)) return false;
  const entries = Object.entries(confirmedStudioTotals(snapshot));
  return !entries.length || (Boolean(exclIn) && entries.every(([k, qty]) => Number(exclIn[k] || 0) + 0.2 >= qty));
}
function currentFrozenStudio(data, estimate) {
  const frozen = data.exclusionStudioFrozen;
  const latest = timeMs(data.deliveryState?.lastDeliveredAt); const frozenMs = timeMs(frozen?.deliveredAt);
  if (!frozen || typeof frozen !== 'object' || !Number.isFinite(latest) || !Number.isFinite(frozenMs) || frozenMs < latest || !sameHome(frozen.address, estimate.address)) return null;
  const hydrated = { ...frozen, runs: (Array.isArray(frozen.runs) ? frozen.runs : []).map((r) => ({ ...r, confirmed: true })), pins: (Array.isArray(frozen.pins) ? frozen.pins : []).map((p) => ({ ...p, confirmed: true })) };
  const clean = sanitizeExclusionStudioSnapshot(hydrated, { forStorage: false, estimateId: estimate.id });
  return studioConfirmedScopeMatchesEstimate(clean, data) ? clean : null;
}
function pendingDraftStudio(data, estimate) {
  const draft = data.exclusionStudio;
  if (!draft || !sameHome(draft.address, estimate.address)) return null;
  const clean = sanitizeExclusionStudioSnapshot(draft, { forStorage: false, estimateId: estimate.id });
  return studioConfirmedScopeMatchesEstimate(clean, data) ? clean : null;
}
async function defaultSignPhotoKey(key) {
  if (!key || !config.s3?.bucket) return null;
  try { return await getSignedUrl(s3, new GetObjectCommand({ Bucket: config.s3.bucket, Key: key }), { expiresIn: DOC_PHOTO_URL_SECONDS }); } catch { return null; }
}
async function withSignedPinPhotos(snapshot, { signPhotoKey = defaultSignPhotoKey, isPdfRenderPass = false, deliveryPdfRender = false } = {}) {
  if (!snapshot) return null;
  let failed = 0;
  const pins = await Promise.all(snapshot.pins.map(async ({ photoKey, ...rest }) => { const photoUrl = photoKey ? await signPhotoKey(photoKey) : null; if (photoKey && !photoUrl) failed += 1; return photoUrl ? { ...rest, photoUrl } : rest; }));
  return { ...snapshot, pins, ...((isPdfRenderPass || deliveryPdfRender) && failed > 0 ? { photoSignFailures: failed } : {}) };
}
const isDeliveryPdfPass = (est, opts) => opts.deliveryPdfRender === true || (opts.isPdfRenderPass === true && opts.docRenderPin?.deliveryRender === true && est.status === 'sending');
const isVerifiedStaffPreview = (opts) => opts.staffPreview === true || (opts.isPdfRenderPass === true && opts.docRenderPin?.staffPreview === true);
async function exclusionStudioDocBlock(estimate, opts = {}) {
  const data = estimate?.id ? parsed(estimate.estimate_data) : null;
  if (!data || typeof data !== 'object' || data.exclusionStudio?.hideOnEstimate === true) return {};
  if (isDeliveryPdfPass(estimate, opts)) { const draft = pendingDraftStudio(data, estimate); return draft ? { exclusionStudio: await withSignedPinPhotos(draft, opts) } : {}; }
  const frozen = currentFrozenStudio(data, estimate);
  if (frozen) return { exclusionStudio: await withSignedPinPhotos(frozen, opts) };
  if (!isVerifiedStaffPreview(opts)) return {};
  const preview = pendingDraftStudio(data, estimate);
  if (!preview) return {};
  const signed = await withSignedPinPhotos(preview, opts);
  return { exclusionStudio: opts.docRenderPin?.staffPreview === true ? signed : { ...signed, preview: true } };
}
async function freezeExclusionStudioForEstimate(estimate, { deliveredAt, claimedEstimateData = null, knex = db } = {}) {
  if (!estimate?.id || !Number.isFinite(timeMs(deliveredAt))) return 'skipped';
  try {
    const at = new Date(deliveredAt).toISOString();
    return await knex.transaction(async (trx) => {
      await trx.raw("SET LOCAL lock_timeout = '5s'");
      const row = await trx('estimates').where({ id: estimate.id }).forUpdate().first('id', 'address', 'estimate_data');
      if (!row) return 'skipped';
      const rowData = parsed(row.estimate_data) || {};
      if (Number.isFinite(timeMs(rowData.exclusionStudioFrozen?.deliveredAt)) && timeMs(rowData.exclusionStudioFrozen?.deliveredAt) > timeMs(at)) return 'skipped';
      const sourceData = claimedEstimateData ? (parsed(claimedEstimateData) || {}) : rowData;
      const candidate = sourceData.exclusionStudio && sameHome(sourceData.exclusionStudio.address, row.address) ? sanitizeExclusionStudioSnapshot(sourceData.exclusionStudio, { forStorage: true, estimateId: row.id }) : null;
      const clean = studioConfirmedScopeMatchesEstimate(candidate, sourceData) ? candidate : null;
      const nextData = { ...rowData }; if (clean) nextData.exclusionStudioFrozen = { ...clean, deliveredAt: at }; else delete nextData.exclusionStudioFrozen;
      await trx('estimates').where({ id: estimate.id }).update({ estimate_data: JSON.stringify(nextData) });
      return clean ? 'frozen' : 'cleared';
    });
  } catch (err) { logger.warn(`[exclusion-studio] freeze skipped for estimate ${estimate.id}: ${err?.code || 'error'}`); return 'skipped'; }
}
const resolveEstimateIdArg = (idOrCtx) => (!idOrCtx ? null : (typeof idOrCtx === 'string' ? idOrCtx : (idOrCtx.storedEstimateRow?.id || idOrCtx.body?.clientDraftId || null)));
function hiddenExclusionStudioValue(incoming, stored, estimateId) {
  const kept = sanitizeExclusionStudioSnapshot(incoming, { forStorage: true, estimateId, ignoreHide: true }) || sanitizeExclusionStudioSnapshot(stored?.exclusionStudio, { forStorage: true, estimateId, ignoreHide: true });
  return kept ? { ...kept, hideOnEstimate: true } : { hideOnEstimate: true };
}
const clearedStudioTombstone = (stored) => (stored?.exclusionStudioFrozen || stored?.exclusionStudio?.hideOnEstimate === true ? { hideOnEstimate: true } : undefined);
function nextExclusionStudioValue(incoming, stored, estimateId) {
  if (incoming === undefined) return stored?.exclusionStudio && typeof stored.exclusionStudio === 'object' ? stored.exclusionStudio : undefined;
  if (incoming === null || incoming.clear === true) return clearedStudioTombstone(stored);
  if (incoming.hideOnEstimate === true) return hiddenExclusionStudioValue(incoming, stored, estimateId);
  const clean = sanitizeExclusionStudioSnapshot(incoming, { forStorage: true, estimateId });
  if (clean) return clean;
  if (incoming.hideOnEstimate !== false) return undefined;
  return sanitizeExclusionStudioSnapshot(stored?.exclusionStudio, { forStorage: true, estimateId, ignoreHide: true }) || undefined;
}
function preserveServerOwnedExclusionStudio(estimateData, storedEstimateData = null, estimateIdOrCtx = null) {
  if (!estimateData || typeof estimateData !== 'object' || Array.isArray(estimateData)) return estimateData;
  delete estimateData.exclusionStudioFrozen;
  if (storedEstimateData?.exclusionStudioFrozen && typeof storedEstimateData.exclusionStudioFrozen === 'object') estimateData.exclusionStudioFrozen = storedEstimateData.exclusionStudioFrozen;
  const next = nextExclusionStudioValue(estimateData.exclusionStudio, storedEstimateData, resolveEstimateIdArg(estimateIdOrCtx));
  if (next) estimateData.exclusionStudio = next; else delete estimateData.exclusionStudio;
  return estimateData;
}
function preserveExclusionStudioOnLockedWrite(targetData, lockedData, body, estimateId) {
  if (!targetData || typeof targetData !== 'object') return targetData;
  targetData.exclusionStudio = body?.estimateData && typeof body.estimateData === 'object' ? body.estimateData.exclusionStudio : undefined;
  return preserveServerOwnedExclusionStudio(targetData, lockedData, estimateId);
}

async function exclusionStudioForEditSource(estData, estimateId, { signPhotoKey = defaultSignPhotoKey } = {}) {
  const raw = estData?.exclusionStudio;
  if (!raw || typeof raw !== 'object') return null;
  const clean = sanitizeExclusionStudioSnapshot(raw, { forStorage: true, estimateId, ignoreHide: true });
  if (!clean) return raw.hideOnEstimate === true ? { hideOnEstimate: true } : null;
  const pins = await Promise.all(clean.pins.map(async (p) => { const photoUrl = p.photoKey ? await signPhotoKey(p.photoKey) : null; return photoUrl ? { ...p, photoUrl } : p; }));
  return { ...clean, pins, ...(raw.hideOnEstimate === true ? { hideOnEstimate: true } : {}) };
}

module.exports = { MAX_STUDIO_RUNS, MAX_STUDIO_PINS, MAX_RUN_POINTS, safeEstimatePhotoKey, sanitizeExclusionStudioSnapshot, studioConfirmedScopeMatchesEstimate, preserveServerOwnedExclusionStudio, preserveExclusionStudioOnLockedWrite, exclusionStudioDocBlock, exclusionStudioForEditSource, freezeExclusionStudioForEstimate };
