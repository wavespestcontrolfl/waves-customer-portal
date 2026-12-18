'use strict';

/**
 * Dark-gated Gemini vision caption drafting for estimate walkthrough photos
 * (GATE_ESTIMATE_PHOTO_WALKTHROUGH_AI + GATE_ESTIMATE_PHOTO_WALKTHROUGH).
 * Allowlisted Gemini models only; DB-backed caps (3/estimate, 40/ET day);
 * zero customer PII sent to Gemini; strict sanitizer + `reviewed_at = null`.
 */

const db = require('../models/db');
const logger = require('./logger');
const PhotoService = require('./photos');
const MODELS = require('../config/models');
const protocols = require('../config/protocols.json');
const { resolveAddressCounty } = require('../config/address-county');
const { estimateLawnGrassValues } = require('./estimate-bahia-review');
const { dispatch, rejectCall } = require('./llm/call');
const { etDateString } = require('../utils/datetime-et');
const {
  ALLOWED_SERVICE_KEYS, MAX_TITLE_CHARS, MAX_FINDING_CHARS, MAX_PROTOCOL_NOTE_CHARS,
  deriveEstimateGuaranteeScope, normalizeServiceKey, cleanText,
  findDisallowedWalkthroughReason, validateWalkthroughFields,
} = require('./estimate-walkthrough-sanitizer');
const {
  PHOTOS_TABLE, PHOTO_ORDER, isUuid, operationalError,
  walkthroughPhotosEnabled, walkthroughAiEnabled, parseJson, sameHome, holderMatches,
} = require('./estimate-walkthrough-snapshot');

const AI_RUNS_TABLE = 'estimate_walkthrough_ai_runs';
const WALKTHROUGH_KEY_RE = /^estimate-walkthrough\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.jpg$/i;
const MAX_PHOTOS_PER_RUN = 6;
const MAX_AI_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_AI_RUNS_PER_ESTIMATE = 3;
const MAX_AI_RUNS_PER_DAY = 40;
const IN_FLIGHT_WINDOW_MS = 5 * 60 * 1000;
const AI_TIMEOUT_MS = 45_000;
const AI_MAX_TOKENS = 2048;
const PROMPT_VERSION = 'walkthrough-captions-v1';
const LANE_ID = 'estimate_walkthrough_photos';
const DAILY_LOCK_KEY = 'estimate_walkthrough_ai_daily';
const ESTIMATE_COLS = ['id', 'customer_id', 'address', 'status', 'estimate_data', 'customer_changes'];
const AI_DISALLOWED_MEASUREMENT_RE = /\b\d+(?:\.\d+)?\s*(?:%|percent|sq\.?\s*ft\.?|square\s+feet|acres?|inches?|feet|ft\b)/i;
const AI_DISALLOWED_CLAIMS_RE = /\b(?:warrant(?:y|ies|ed)|guarante(?:e|ed|es|eing)|eliminat(?:e|es|ed|ing|ion)|free\s+(?:re[- ]?servic(?:e|es|ing)|callbacks?|retreatments?|treatments?))\b/i;

const SERVICE_TO_PROTOCOL_KEY = Object.freeze({
  pest_control: 'pest', lawn_care: 'lawn', tree_shrub: 'tree_shrub',
  rodent_bait: 'rodent', rodent_exclusion: 'rodent', mosquito: 'mosquito', termite: 'termite',
});

const WALKTHROUGH_CAPTION_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: false,
  required: ['items'],
  properties: {
    items: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['photoId', 'title', 'finding', 'protocolNote'],
        properties: {
          photoId: { type: 'string' },
          title: { type: 'string' },
          finding: { type: 'string' },
          protocolNote: { type: 'string' },
        },
      },
    },
  },
});

const SYSTEM_PROMPT = [
  'You write short, plain-English site walkthrough photo captions for Waves Pest Control estimates in Southwest Florida.',
  'Always write "Waves Pest Control" or "Waves" as the company name.',
  'Describe only what is clearly visible in each photo. Never guess hidden damage or invent counts.',
  'Ground "protocolNote" strictly in the provided Waves protocol context for that service.',
  'NEVER include: dollar amounts, prices, yearly/annual totals, percentages, square footage or measurements (%, sq ft, acres, inches, feet), termite/WDO diagnoses, guarantees/warranties/free re-services, "safe"/"pet-safe"/"kid-safe"/"EPA-approved"/"infestation", fixed re-entry minutes/hours, license numbers, or gate/access codes.',
  'Return JSON matching the schema with one entry per photoId: title (3-7 plain words, max 80 chars), finding (1-2 plain sentences, max 280 chars), protocolNote (1-2 plain sentences, max 280 chars).',
].join('\n');

const lowerId = (v) => (v ? String(v).toLowerCase() : null);
const rowOwnedForEstimate = (row, estimate) => holderMatches(row, estimate) && sameHome(row.address_snapshot, estimate.address);
const sameEstimateOrigin = (origin, locked) => (
  lowerId(locked.customer_id) === origin.customerId
  && locked.customer_changes === origin.customerChanges
  && sameHome(locked.address, origin.address)
);
const timestampKey = (v) => (v ? new Date(v).toISOString() : null);

function resolveAiRoute() {
  const route = MODELS.ROUTES?.estimateWalkthroughPhotos;
  const allowed = MODELS.WALKTHROUGH_PHOTO_AI_ALLOWED_MODELS || [];
  if (!route || route.provider !== MODELS.PROVIDER.GEMINI || !allowed.includes(route.model)) {
    throw operationalError('Walkthrough AI model is not on the approved Gemini allowlist.', 503);
  }
  return route;
}

const COUNTY_NAMES = Object.freeze({ manatee: 'Manatee County, FL', sarasota: 'Sarasota County, FL', charlotte: 'Charlotte County, FL' });

function normalizeExplicitCounty(raw) {
  const key = String(raw || '').trim().toLowerCase().replace(/\s+county(?:,\s*fl)?$/, '');
  return COUNTY_NAMES[key] || null;
}

function parseAddressCityZip(address) {
  const str = cleanText(address);
  const zipMatch = str.match(/\b(\d{5})(?:-\d{4})?\b/);
  const parts = str.split(',').map((p) => p.trim()).filter(Boolean);
  const city = parts.length >= 2 ? parts[parts.length - 2] : null;
  return { zip: zipMatch ? zipMatch[1] : null, city };
}

function inferServiceCounty(estimate) {
  const estData = parseJson(estimate?.estimate_data, {}) || {};
  const explicit = [estData.county, estData.propertyData?.county, estData.inputs?.county].map(normalizeExplicitCounty).find(Boolean);
  if (explicit) return explicit;
  const resolved = resolveAddressCounty(parseAddressCityZip(estimate?.address));
  return (resolved && COUNTY_NAMES[resolved.toLowerCase()]) || 'Southwest Florida';
}

function mapRawServiceKey(raw) {
  const key = String(raw || '').trim().toLowerCase();
  if (normalizeServiceKey(key)) return key;
  if (key.includes('lawn') || key.includes('turf')) return 'lawn_care';
  if (key.includes('tree') || key.includes('shrub') || key.includes('palm')) return 'tree_shrub';
  if (key.includes('rodent')) return key.includes('excl') ? 'rodent_exclusion' : 'rodent_bait';
  if (key.includes('mosquito')) return 'mosquito';
  if (key.includes('termite')) return 'termite';
  return key.includes('pest') ? 'pest_control' : null;
}

const TURF_ALIASES = Object.freeze({
  st_augustine: 'st_augustine', st_aug: 'st_augustine', saint_augustine: 'st_augustine',
  bermuda: 'bermuda', zoysia: 'zoysia', bahia: 'bahia',
});

function resolveTurfType(estimate) {
  const d = parseJson(estimate?.estimate_data, {}) || {};
  const values = [
    ...estimateLawnGrassValues(d),
    d.turfType, d.grassType, d.inputs?.turfType, d.propertyData?.turfType, d.propertyData?.grassType,
  ];
  for (const val of values) {
    const norm = String(val || '').trim().toLowerCase().replace(/[\s.-]+/g, '_');
    if (TURF_ALIASES[norm]) return TURF_ALIASES[norm];
  }
  return null;
}

const serviceItemKey = (item) => (typeof item === 'string' ? item : (item?.service || item?.key || item?.serviceKey || item?.type));
const isServiceEnabled = (val) => Boolean(val) && val.enabled !== false && val.optedOut !== true;

function collectServiceKeysFromSource(source, keys) {
  const rawKeys = Array.isArray(source)
    ? source.filter((item) => typeof item === 'string' || isServiceEnabled(item)).map(serviceItemKey)
    : (source && typeof source === 'object' ? Object.entries(source).filter(([, v]) => isServiceEnabled(v)).map(([k]) => k) : []);
  for (const raw of rawKeys) {
    const mapped = mapRawServiceKey(raw);
    if (mapped) keys.add(mapped);
  }
}

function extractEstimateServiceKeys(estimate, photos) {
  const keys = new Set();
  const estData = parseJson(estimate?.estimate_data, {}) || {};
  collectServiceKeysFromSource(estData.services, keys);
  collectServiceKeysFromSource(estData.selectedServices, keys);
  collectServiceKeysFromSource(estData.inputs?.services, keys);
  collectServiceKeysFromSource(estData.result?.recurring?.services, keys);
  collectServiceKeysFromSource(estData.result?.oneTime?.services, keys);
  collectServiceKeysFromSource(estData.result?.oneTime?.items, keys);
  for (const p of photos) {
    const mapped = normalizeServiceKey(p.service_key);
    if (mapped && mapped !== 'general') keys.add(mapped);
  }
  return [...keys].filter((k) => ALLOWED_SERVICE_KEYS.includes(k));
}

function sanitizeProtocolSnippet(raw) {
  return cleanText(raw)
    .replace(/\$\s*\d[\d,.]*/g, '')
    .replace(/\b\d+(?:\.\d+)?\s*(?:lb|oz|fl\s*oz|gal|ppm|%|sq\.?\s*ft|ft|min(?:ute)?s?|hrs?|hours?)\b/gi, '')
    .replace(/\s{2,}/g, ' ')
    .trim()
    .slice(0, 220);
}

function buildProtocolBrief(serviceKeys, { turfType = null } = {}) {
  const lines = [];
  const seen = new Set();
  for (const serviceKey of serviceKeys) {
    const pKey = SERVICE_TO_PROTOCOL_KEY[serviceKey];
    if (!pKey || seen.has(pKey)) continue;
    seen.add(pKey);
    const entry = pKey === 'lawn' ? (turfType ? protocols.lawn?.[turfType] : null) : protocols[pKey];
    if (!entry) continue;
    const notes = (Array.isArray(entry.notes) ? entry.notes : []).slice(0, 2).map(sanitizeProtocolSnippet).filter(Boolean);
    if (notes.length) lines.push(`- ${serviceKey} (${cleanText(entry.name || pKey)}): ${notes.join(' ')}`);
  }
  return lines.join('\n').slice(0, 1800);
}

function stripMeasurement(raw, maxLen) {
  const text = cleanText(raw).slice(0, maxLen).trim();
  if (!text) return { text: '', dropped: false };
  return AI_DISALLOWED_MEASUREMENT_RE.test(text) ? { text: '', dropped: true } : { text, dropped: false };
}

function sanitizeField(text, { serviceKey }) {
  if (!text) return { value: '', dropped: false };
  if (AI_DISALLOWED_CLAIMS_RE.test(text)) return { value: '', dropped: true };
  return findDisallowedWalkthroughReason(text, { serviceKey, estimateScope: 'none' }).ok
    ? { value: text, dropped: false }
    : { value: '', dropped: true };
}

function sanitizeAiCaptionItem(rawItem, serviceKey, estimateScope) {
  const mTitle = stripMeasurement(rawItem?.title, MAX_TITLE_CHARS);
  const mFinding = stripMeasurement(rawItem?.finding, MAX_FINDING_CHARS);
  const mProto = stripMeasurement(rawItem?.protocolNote, MAX_PROTOCOL_NOTE_CHARS);
  const preParts = [mTitle.text, mFinding.text, mProto.text].filter(Boolean);
  const combinedVerdict = findDisallowedWalkthroughReason(preParts.join(' '), { serviceKey, estimateScope: 'none' });
  let droppedFields = Number(mTitle.dropped) + Number(mFinding.dropped) + Number(mProto.dropped);
  if (!combinedVerdict.ok && combinedVerdict.code === 'access_code') {
    return { valid: false, droppedFields: droppedFields + preParts.length, fields: null };
  }
  const title = sanitizeField(mTitle.text, { serviceKey });
  const finding = sanitizeField(mFinding.text, { serviceKey });
  const protocolNote = sanitizeField(mProto.text, { serviceKey });
  droppedFields += Number(title.dropped) + Number(finding.dropped) + Number(protocolNote.dropped);
  if (!title.value && !finding.value && !protocolNote.value) return { valid: false, droppedFields, fields: null };
  try {
    const fields = validateWalkthroughFields(
      { serviceKey, title: title.value, finding: finding.value, protocolNote: protocolNote.value },
      { requireText: true, estimateScope: 'none' },
    );
    if (estimateScope !== 'none') validateWalkthroughFields(fields, { requireText: true, estimateScope });
    return { valid: true, droppedFields, fields };
  } catch {
    droppedFields += Number(Boolean(title.value)) + Number(Boolean(finding.value)) + Number(Boolean(protocolNote.value));
    return { valid: false, droppedFields, fields: null };
  }
}

function normalizeRequestedPhotoIds(photoIds) {
  if (photoIds === undefined) return null;
  if (!Array.isArray(photoIds) || !photoIds.length || photoIds.some((id) => !isUuid(id))) {
    throw operationalError('photoIds must be a non-empty list of valid photo IDs.', 400);
  }
  return new Set(photoIds.map((id) => String(id).toLowerCase()));
}

async function claimAiRunSlot({ estimateId, photoIds, actorId, route, now, knex }) {
  const wantedSet = normalizeRequestedPhotoIds(photoIds);
  const runDateEt = etDateString(now);
  const inFlightCutoff = new Date(now.getTime() - IN_FLIGHT_WINDOW_MS);

  return knex.transaction(async (trx) => {
    await trx.raw("SET LOCAL lock_timeout = '5s'");
    const estimate = await trx('estimates').where({ id: estimateId }).forUpdate().first(...ESTIMATE_COLS);
    if (!estimate) throw operationalError('Estimate not found.', 404);
    const originAddress = cleanText(estimate.address);
    if (!originAddress) throw operationalError('Estimate needs a property address before drafting captions.', 400);

    const ownedRows = (await trx(PHOTOS_TABLE).where({ estimate_id: estimate.id }).orderBy(PHOTO_ORDER).select())
      .filter((r) => rowOwnedForEstimate(r, estimate));
    const targetPhotos = (wantedSet ? ownedRows.filter((r) => wantedSet.has(String(r.id).toLowerCase())) : ownedRows).slice(0, MAX_PHOTOS_PER_RUN);
    if (wantedSet && targetPhotos.length !== wantedSet.size) {
      throw operationalError('One or more selected photos were not found on this estimate.', 400);
    }
    if (!targetPhotos.length) throw operationalError('Upload at least one photo before drafting captions.', 400);

    await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [DAILY_LOCK_KEY]);

    const inFlight = await trx(AI_RUNS_TABLE)
      .where({ estimate_id: estimate.id, status: 'started' })
      .andWhere('created_at', '>=', inFlightCutoff)
      .first('id');
    if (inFlight) throw operationalError('Caption drafting is already running for this estimate.', 409);

    const [estCountRow, dayCountRow] = await Promise.all([
      trx(AI_RUNS_TABLE).where({ estimate_id: estimate.id }).whereNot({ status: 'no_key' }).count('id as cnt').first(),
      trx(AI_RUNS_TABLE).where({ run_date_et: runDateEt }).whereNot({ status: 'no_key' }).count('id as cnt').first(),
    ]);
    const estRuns = Number(estCountRow?.cnt || 0);
    const dayRuns = Number(dayCountRow?.cnt || 0);
    if (estRuns >= MAX_AI_RUNS_PER_ESTIMATE) throw operationalError(`This estimate reached the ${MAX_AI_RUNS_PER_ESTIMATE}-run AI caption limit. Edit captions manually.`, 429);
    if (dayRuns >= MAX_AI_RUNS_PER_DAY) throw operationalError(`Daily AI caption limit (${MAX_AI_RUNS_PER_DAY} runs) reached. Edit captions manually or retry tomorrow.`, 429);

    const [run] = await trx('estimate_walkthrough_ai_runs').insert({
      estimate_id: estimate.id, run_date_et: runDateEt, model: route.model,
      photo_count: targetPhotos.length, status: 'started', created_by: isUuid(actorId) ? actorId : null,
    }).returning('id');

    return {
      runId: run.id,
      estimate,
      targetPhotos,
      origin: { customerId: lowerId(estimate.customer_id), customerChanges: estimate.customer_changes, address: originAddress },
      photoUpdatedAt: new Map(targetPhotos.map((p) => [p.id, timestampKey(p.updated_at)])),
      remainingEstimateRuns: Math.max(0, MAX_AI_RUNS_PER_ESTIMATE - (estRuns + 1)),
      remainingDailyRuns: Math.max(0, MAX_AI_RUNS_PER_DAY - (dayRuns + 1)),
    };
  });
}

async function loadPhotoImages(targetPhotos, photoService) {
  const images = [];
  const loadedPhotos = [];
  for (const row of targetPhotos) {
    if (!WALKTHROUGH_KEY_RE.test(String(row.s3_key || ''))) continue;
    try {
      const { buffer, contentType } = await photoService.getPhotoBuffer(row.s3_key, { maxBytes: MAX_AI_IMAGE_BYTES });
      if (!Buffer.isBuffer(buffer) || !buffer.length) continue;
      images.push({
        label: `Photo ${loadedPhotos.length + 1} (photoId=${row.id}, serviceKey=${row.service_key})`,
        mimeType: contentType || 'image/jpeg',
        data: buffer.toString('base64'),
      });
      loadedPhotos.push(row);
    } catch (err) {
      logger.warn(`[estimate-walkthrough-ai] photo fetch skipped code=${err?.code || 'error'}`);
    }
  }
  return { images, loadedPhotos };
}

function buildUserPrompt(estimate, loadedPhotos) {
  const county = inferServiceCounty(estimate);
  const serviceKeys = extractEstimateServiceKeys(estimate, loadedPhotos);
  const turfType = resolveTurfType(estimate);
  const protocolBrief = buildProtocolBrief(serviceKeys, { turfType });
  return [
    `Service region: ${county}`,
    `Selected estimate services: ${serviceKeys.join(', ') || 'general'}`,
    turfType ? `Lawn turf type: ${turfType}` : '',
    protocolBrief ? `Waves protocol reference:\n${protocolBrief}` : '',
    'Draft one plain-English entry per photoId listed in the photo labels.',
  ].filter(Boolean).join('\n\n');
}

async function runGeminiCaptionRequest({ route, estimate, targetPhotos, photoService, dispatchFn, rejectCallFn }) {
  const { images, loadedPhotos } = await loadPhotoImages(targetPhotos, photoService);
  if (!images.length) return { ok: false, runStatus: 'failed', statusCode: 502, message: 'Could not load photos for caption drafting.' };

  const result = await dispatchFn(route, {
    system: SYSTEM_PROMPT,
    text: buildUserPrompt(estimate, loadedPhotos),
    images,
    jsonMode: true,
    jsonSchema: WALKTHROUGH_CAPTION_SCHEMA,
    maxTokens: AI_MAX_TOKENS,
    temperature: 0.2,
    thinkingLevel: 'LOW',
    timeoutMs: AI_TIMEOUT_MS,
    laneId: LANE_ID,
    promptVersion: PROMPT_VERSION,
    policyLabel: 'estimateWalkthroughPhotos',
  });

  if (!result?.ok) {
    const noKey = result?.reason === 'no_key';
    return {
      ok: false,
      runStatus: noKey ? 'no_key' : 'failed',
      statusCode: noKey ? 503 : 502,
      message: noKey ? 'AI caption provider is not configured.' : 'Could not draft photo captions right now.',
    };
  }
  if (!Array.isArray(result.json?.items)) {
    rejectCallFn(result, 'invalid_walkthrough_caption_shape');
    return { ok: false, runStatus: 'failed', statusCode: 502, message: 'AI returned an unexpected caption format.' };
  }
  return { ok: true, rawItems: result.json.items, servedModel: result.servedModel || result.model || route.model };
}

async function markRunStatus(knex, runId, status) {
  await knex(AI_RUNS_TABLE).where({ id: runId }).update({ status }).catch((err) => {
    logger.warn(`[estimate-walkthrough-ai] run status update skipped code=${err?.code || 'error'}`);
  });
}

async function applySanitizedDrafts({ estimateId, origin, photoUpdatedAt, rawItems, servedModel, runId, knex }) {
  const byId = new Map();
  for (const item of rawItems) {
    if (item && typeof item.photoId === 'string' && !byId.has(item.photoId)) byId.set(item.photoId, item);
  }

  return knex.transaction(async (trx) => {
    await trx.raw("SET LOCAL lock_timeout = '5s'");
    const locked = await trx('estimates').where({ id: estimateId }).forUpdate().first(...ESTIMATE_COLS);
    if (!locked || !sameEstimateOrigin(origin, locked)) {
      await trx(AI_RUNS_TABLE).where({ id: runId }).update({ status: 'failed' });
      throw operationalError('Estimate customer or address changed while drafting captions. Reload and retry.', 409);
    }

    const estimateScope = deriveEstimateGuaranteeScope(locked);
    let updatedCount = 0;
    let skippedCount = 0;
    let droppedFieldsCount = 0;

    for (const [photoId, expectedUpdatedAt] of photoUpdatedAt.entries()) {
      const rawItem = byId.get(photoId);
      if (!rawItem) { skippedCount += 1; continue; }
      const existing = await trx(PHOTOS_TABLE).where({ id: photoId, estimate_id: locked.id }).first();
      if (!existing || !rowOwnedForEstimate(existing, locked) || timestampKey(existing.updated_at) !== expectedUpdatedAt) {
        skippedCount += 1;
        continue;
      }
      const checked = sanitizeAiCaptionItem(rawItem, existing.service_key, estimateScope);
      droppedFieldsCount += checked.droppedFields;
      if (!checked.valid) { skippedCount += 1; continue; }

      await trx(PHOTOS_TABLE).where({ id: photoId, estimate_id: locked.id }).update({
        title: checked.fields.title,
        finding: checked.fields.finding,
        protocol_note: checked.fields.protocolNote,
        ai_generated: true,
        ai_model: String(servedModel).slice(0, 64),
        reviewed_at: null,
        updated_at: trx.fn.now(),
      });
      updatedCount += 1;
    }

    await trx(AI_RUNS_TABLE).where({ id: runId }).update({ status: 'completed' });
    return { updatedCount, skippedCount, droppedFieldsCount };
  });
}

async function draftWalkthroughPhotoCaptions(
  { estimateId, photoIds = undefined, actorId = null },
  { knex = db, photoService = PhotoService, dispatchFn = dispatch, rejectCallFn = rejectCall, now = new Date() } = {},
) {
  if (!walkthroughPhotosEnabled() || !walkthroughAiEnabled()) throw operationalError('Not enabled', 404);
  if (!isUuid(estimateId)) throw operationalError('Estimate not found.', 404);
  const route = resolveAiRoute();
  const claim = await claimAiRunSlot({ estimateId, photoIds, actorId, route, now, knex });

  let settled = false;
  try {
    const req = await runGeminiCaptionRequest({ route, estimate: claim.estimate, targetPhotos: claim.targetPhotos, photoService, dispatchFn, rejectCallFn });
    if (!req.ok) {
      await markRunStatus(knex, claim.runId, req.runStatus);
      settled = true;
      throw operationalError(req.message, req.statusCode);
    }
    const applied = await applySanitizedDrafts({
      estimateId: claim.estimate.id, origin: claim.origin, photoUpdatedAt: claim.photoUpdatedAt,
      rawItems: req.rawItems, servedModel: req.servedModel, runId: claim.runId, knex,
    });
    settled = true;
    return {
      runId: claim.runId, model: req.servedModel, ...applied,
      remainingEstimateRuns: claim.remainingEstimateRuns, remainingDailyRuns: claim.remainingDailyRuns,
    };
  } catch (err) {
    if (!settled) await markRunStatus(knex, claim.runId, 'failed');
    throw err;
  }
}

module.exports = {
  MAX_AI_RUNS_PER_ESTIMATE, MAX_AI_RUNS_PER_DAY, MAX_PHOTOS_PER_RUN, WALKTHROUGH_CAPTION_SCHEMA,
  inferServiceCounty, resolveTurfType, extractEstimateServiceKeys, buildProtocolBrief, sanitizeAiCaptionItem, draftWalkthroughPhotoCaptions,
};
