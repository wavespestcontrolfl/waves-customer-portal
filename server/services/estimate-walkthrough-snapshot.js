'use strict';

const db = require('../models/db');
const logger = require('./logger');
const PhotoService = require('./photos');
const featureGates = require('../config/feature-gates');
const { addressKey, addressZip } = require('./misting-layout-validate');
const {
  deriveEstimateGuaranteeScope, normalizeServiceKey, cleanText, isWalkthroughItemSafe,
} = require('./estimate-walkthrough-sanitizer');

const PHOTOS_TABLE = 'estimate_walkthrough_photos';
const SNAPSHOTS_TABLE = 'estimate_walkthrough_snapshots';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PHOTO_ORDER = [
  { column: 'sort_order', order: 'asc' }, { column: 'created_at', order: 'asc' }, { column: 'id', order: 'asc' },
];
const isUuid = (v) => UUID_RE.test(String(v || '').trim());
const errCode = (err) => err?.code || 'error';
const timeMs = (v) => (v ? new Date(v).getTime() : NaN);
const lowerId = (v) => (v ? String(v).toLowerCase() : null);
const walkthroughPhotosEnabled = () => Boolean(featureGates.estimatePhotoWalkthroughLive?.());
const walkthroughAiEnabled = () => Boolean(featureGates.estimatePhotoWalkthroughAiLive?.());
function operationalError(message, statusCode = 400) {
  return Object.assign(new Error(message), { isOperational: true, statusCode });
}

function parseJson(value, fallback = null) {
  if (value == null) return fallback;
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value); } catch { return fallback; }
}

function sameHome(a, b) {
  const key = addressKey(a);
  if (!key || key !== addressKey(b)) return false;
  const [zipA, zipB] = [addressZip(a), addressZip(b)];
  return !zipA || !zipB || zipA === zipB;
}

function holderMatches(ownerRow, estimate) {
  if (ownerRow.customer_id) return lowerId(ownerRow.customer_id) === lowerId(estimate.customer_id);
  if (!Number.isInteger(ownerRow.lead_changes) || !Number.isInteger(estimate.customer_changes)) {
    return false;
  }
  const delta = estimate.customer_changes - ownerRow.lead_changes;
  return estimate.customer_id ? delta === 1 : delta === 0;
}

function rowSkipReason(row, estimate, estimateScope) {
  if (row.visible_to_customer === false) return 'hidden';
  if (!row.reviewed_at) return 'unreviewed_ai';
  if (!holderMatches(row, estimate)) return 'different_customer';
  if (!sameHome(row.address_snapshot, estimate.address)) return 'different_address';
  if (!isWalkthroughItemSafe(row, { estimateScope })) return 'invalid_copy';
  return null;
}

function classifyRowsForFreeze(rows, estimate, { estimateScope = deriveEstimateGuaranteeScope(estimate) } = {}) {
  const eligible = [];
  const skippedReasons = new Set();
  let skippedCount = 0;

  for (const row of rows) {
    const reason = rowSkipReason(row, estimate, estimateScope);
    if (reason) {
      skippedCount += 1;
      skippedReasons.add(reason);
      continue;
    }
    eligible.push({
      id: row.id,
      s3Key: row.s3_key,
      serviceKey: normalizeServiceKey(row.service_key) || 'general',
      sortOrder: Number(row.sort_order || 0),
      title: cleanText(row.title),
      finding: cleanText(row.finding),
      protocolNote: cleanText(row.protocol_note),
    });
  }

  return { eligible, skippedCount, skippedReasons: [...skippedReasons] };
}

async function writeFrozenSnapshot(estimate, eligible, at, { knex }) {
  const leadChanges = !estimate.customer_id && Number.isInteger(estimate.customer_changes)
    ? estimate.customer_changes
    : null;
  const record = {
    estimate_id: estimate.id,
    customer_id: estimate.customer_id || null,
    lead_changes: leadChanges,
    address: String(estimate.address || ''),
    snapshot: JSON.stringify(eligible),
    delivered_at: at,
    frozen_at: knex.fn.now(),
  };
  const written = await knex(SNAPSHOTS_TABLE)
    .insert(record)
    .onConflict('estimate_id')
    .merge()
    .where(`${SNAPSHOTS_TABLE}.delivered_at`, '<=', at)
    .returning('estimate_id');
  return written.length > 0;
}

const DELIVERY_CAPTURES = new Map();
const DELIVERY_CAPTURE_TTL_MS = 5 * 60 * 1000;

async function rememberDeliveryWalkthroughCapture(estimate, { knex = db } = {}) {
  if (!walkthroughPhotosEnabled() || !estimate?.id) return null;
  const rows = await knex(PHOTOS_TABLE).where({ estimate_id: estimate.id }).orderBy(PHOTO_ORDER).select();
  const classified = classifyRowsForFreeze(rows, estimate);
  if (DELIVERY_CAPTURES.size >= 50) DELIVERY_CAPTURES.clear();
  DELIVERY_CAPTURES.set(estimate.id, { at: Date.now(), cid: lowerId(estimate.customer_id), addr: String(estimate.address || ''), classified });
  return classified;
}
const clearDeliveryWalkthroughCapture = (estimateId) => { if (estimateId) DELIVERY_CAPTURES.delete(estimateId); };
function consumeDeliveryWalkthroughCapture(estimate) {
  const entry = estimate?.id ? DELIVERY_CAPTURES.get(estimate.id) : null;
  if (!entry) return null;
  DELIVERY_CAPTURES.delete(estimate.id);
  return Date.now() - entry.at <= DELIVERY_CAPTURE_TTL_MS && entry.cid === lowerId(estimate.customer_id) && sameHome(entry.addr, estimate.address)
    ? entry.classified : null;
}

async function freezeWalkthroughPhotosForEstimate(estimate, { deliveredAt, knex = db, useLiveRows = false } = {}) {
  if (!walkthroughPhotosEnabled()) {
    return { status: 'disabled', publishedCount: 0, skippedCount: 0, skippedReasons: [] };
  }
  if (!estimate?.id || !Number.isFinite(timeMs(deliveredAt))) {
    return { status: 'skipped', publishedCount: 0, skippedCount: 0, skippedReasons: [] };
  }

  try {
    const at = new Date(deliveredAt).toISOString();
    const captured = useLiveRows ? null : consumeDeliveryWalkthroughCapture(estimate);
    const { eligible, skippedCount, skippedReasons } = captured || classifyRowsForFreeze(
      await knex(PHOTOS_TABLE).where({ estimate_id: estimate.id }).orderBy(PHOTO_ORDER).select(),
      estimate,
    );

    if (!eligible.length) {
      const cleared = await writeFrozenSnapshot(estimate, [], at, { knex });
      return {
        status: cleared ? 'cleared' : 'skipped',
        publishedCount: 0,
        skippedCount,
        skippedReasons,
      };
    }

    const saved = await writeFrozenSnapshot(estimate, eligible, at, { knex });
    return {
      status: saved ? 'frozen' : 'skipped',
      publishedCount: saved ? eligible.length : 0,
      skippedCount,
      skippedReasons,
    };
  } catch (err) {
    logger.warn(`[estimate-walkthrough-snapshot] freeze skipped for estimate ${estimate.id}: ${errCode(err)}`);
    return { status: 'skipped', publishedCount: 0, skippedCount: 0, skippedReasons: ['storage_error'] };
  }
}

async function publishWalkthroughPhotos(estimateId, { knex = db } = {}) {
  if (!isUuid(estimateId)) throw operationalError('Estimate not found.', 404);
  return knex.transaction(async (trx) => {
    await trx.raw("SET LOCAL lock_timeout = '5s'");
    const estimate = await trx('estimates')
      .where({ id: estimateId })
      .forUpdate()
      .first('id', 'customer_id', 'address', 'status', 'estimate_data', 'customer_changes');
    if (!estimate) throw operationalError('Estimate not found.', 404);
    if (!['sent', 'viewed'].includes(String(estimate.status || '').toLowerCase())) {
      throw operationalError('Only sent or viewed estimates can publish photos without sending.', 400);
    }
    const existing = await trx(SNAPSHOTS_TABLE).where({ estimate_id: estimate.id }).first('delivered_at');
    const lastDeliveredMs = timeMs(parseJson(estimate.estimate_data)?.deliveryState?.lastDeliveredAt);
    const existingMs = timeMs(existing?.delivered_at);
    const floorMs = Math.max(
      Date.now(),
      Number.isFinite(lastDeliveredMs) ? lastDeliveredMs : 0,
      Number.isFinite(existingMs) ? existingMs : 0,
    );
    const publishedAt = new Date(floorMs).toISOString();
    const result = await freezeWalkthroughPhotosForEstimate(estimate, { deliveredAt: publishedAt, knex: trx, useLiveRows: true });
    return { ...result, publishedAt };
  });
}

function copyIsCurrent(snapshotRow, estimate) {
  const latest = timeMs(parseJson(estimate.estimate_data)?.deliveryState?.lastDeliveredAt);
  const copy = timeMs(snapshotRow?.delivered_at);
  if (!Number.isFinite(copy)) return false;
  if (!Number.isFinite(latest)) return true;
  return copy >= latest;
}

async function signCustomerItems(items, estimateScope) {
  const signed = [];
  for (const item of items) {
    if (!item?.s3Key || !isWalkthroughItemSafe(item, { estimateScope }) || !PhotoService?.getViewUrl) continue;
    let imageUrl = null;
    try {
      imageUrl = await PhotoService.getViewUrl(item.s3Key, PhotoService.CUSTOMER_DWELL_TTL_SECONDS);
    } catch (err) {
      logger.warn(`[estimate-walkthrough-snapshot] presign skipped: ${errCode(err)}`);
    }
    if (!imageUrl) continue;
    signed.push({
      id: item.id,
      serviceKey: normalizeServiceKey(item.serviceKey) || 'general',
      sortOrder: Number(item.sortOrder || 0),
      title: cleanText(item.title),
      finding: cleanText(item.finding),
      protocolNote: cleanText(item.protocolNote),
      imageUrl,
    });
  }
  return signed;
}

const isDeliveryPdfPass = (estimate, opts) => (
  opts.deliveryPdfRender === true
  || (opts.isPdfRenderPass === true && opts.docRenderPin?.deliveryRender === true && estimate.status === 'sending')
);

const isVerifiedStaffPreview = (opts) => (
  opts.staffPreview === true
  || (opts.isPdfRenderPass === true && opts.docRenderPin?.staffPreview === true)
);

function snapshotEligibleForEstimate(snapshotRow, estimate) {
  return Boolean(
    snapshotRow
    && copyIsCurrent(snapshotRow, estimate)
    && holderMatches(snapshotRow, estimate)
    && sameHome(snapshotRow.address, estimate.address),
  );
}

async function resolveFrozenBlock(snapshotRow, liveVisibleRows, estimate, estimateScope) {
  const frozen = parseJson(snapshotRow.snapshot, []);
  const ownedVisibleIds = new Set(
    liveVisibleRows
      .filter((r) => holderMatches(r, estimate) && sameHome(r.address_snapshot, estimate.address))
      .map((r) => r.id),
  );
  const activeItems = (Array.isArray(frozen) ? frozen : []).filter((item) => ownedVisibleIds.has(item.id));
  const items = await signCustomerItems(activeItems, estimateScope);
  return items.length ? { walkthroughPhotos: { items } } : {};
}

async function resolvePendingBlock(liveVisibleRows, estimate, estimateScope, { preview }) {
  const { eligible } = classifyRowsForFreeze(liveVisibleRows, estimate, { estimateScope });
  const items = await signCustomerItems(eligible, estimateScope);
  if (!items.length) return {};
  return preview ? { walkthroughPhotos: { items, preview: true } } : { walkthroughPhotos: { items } };
}

async function walkthroughPhotosDocBlock(estimate, opts = {}) {
  const { knex = db } = opts;
  if (!walkthroughPhotosEnabled() || opts.regulatedSurface === true || !estimate?.id) return {};
  try {
    const estimateScope = deriveEstimateGuaranteeScope(estimate, opts);
    const liveVisibleRows = await knex(PHOTOS_TABLE)
      .where({ estimate_id: estimate.id, visible_to_customer: true })
      .orderBy(PHOTO_ORDER)
      .select();

    if (isDeliveryPdfPass(estimate, opts)) {
      return resolvePendingBlock(liveVisibleRows, estimate, estimateScope, { preview: false });
    }

    const snapshotRow = await knex(SNAPSHOTS_TABLE).where({ estimate_id: estimate.id }).first();
    if (snapshotEligibleForEstimate(snapshotRow, estimate)) {
      return resolveFrozenBlock(snapshotRow, liveVisibleRows, estimate, estimateScope);
    }

    if (!isVerifiedStaffPreview(opts)) return {};
    return resolvePendingBlock(liveVisibleRows, estimate, estimateScope, { preview: opts.docRenderPin?.staffPreview !== true });
  } catch (err) {
    logger.warn(`[estimate-walkthrough-snapshot] doc block skipped for estimate ${estimate.id}: ${errCode(err)}`);
    return {};
  }
}

function walkthroughFreezeField(result) {
  const reasons = Array.isArray(result?.skippedReasons) ? result.skippedReasons : [];
  if (!result || (Number(result.publishedCount || 0) === 0 && Number(result.skippedCount || 0) === 0 && reasons.length === 0)) return {};
  return {
    walkthroughPhotos: {
      status: result.status || 'skipped',
      publishedCount: Number(result.publishedCount || 0),
      skippedCount: Number(result.skippedCount || 0),
      skippedReasons: reasons,
    },
  };
}

function walkthroughPhotosFingerprint(payload) {
  const items = payload?.walkthroughPhotos?.items;
  if (!Array.isArray(items)) return {};
  return {
    walkthroughPhotos: items.map(({ id, serviceKey, sortOrder, title, finding, protocolNote }) => ({
      id: id ?? null, serviceKey: serviceKey ?? null, sortOrder: sortOrder ?? null,
      title: title ?? null, finding: finding ?? null, protocolNote: protocolNote ?? null,
    })),
  };
}

module.exports = {
  PHOTOS_TABLE, SNAPSHOTS_TABLE, PHOTO_ORDER, isUuid, operationalError,
  walkthroughPhotosEnabled, walkthroughAiEnabled, parseJson, sameHome, holderMatches,
  classifyRowsForFreeze, rememberDeliveryWalkthroughCapture, clearDeliveryWalkthroughCapture,
  freezeWalkthroughPhotosForEstimate, publishWalkthroughPhotos,
  walkthroughPhotosDocBlock, walkthroughFreezeField, walkthroughPhotosFingerprint,
};
