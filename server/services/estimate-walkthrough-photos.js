'use strict';

const crypto = require('crypto');
const sharp = require('sharp');
const db = require('../models/db');
const logger = require('./logger');
const PhotoService = require('./photos');
const { convertHeicToJpeg, MAX_HEIC_BYTES } = require('./heic-to-jpeg');
const {
  ALLOWED_SERVICE_KEYS, deriveEstimateGuaranteeScope, cleanText, validateWalkthroughFields, isWalkthroughItemSafe,
} = require('./estimate-walkthrough-sanitizer');
const {
  PHOTOS_TABLE, SNAPSHOTS_TABLE, PHOTO_ORDER, isUuid, operationalError,
  walkthroughPhotosEnabled, walkthroughAiEnabled, parseJson, sameHome, holderMatches, publishWalkthroughPhotos,
} = require('./estimate-walkthrough-snapshot');

const HEIC_BRANDS = new Set(['heic', 'heix', 'hevc', 'hevx', 'mif1', 'msf1', 'heim', 'heis']);
const MAX_PHOTOS_PER_ESTIMATE = 6;
const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
const MAX_INPUT_PIXELS = 40_000_000;
const DISPLAY_MAX_EDGE = 1400;
const JPEG_QUALITY = 82;
const ADMIN_VIEW_TTL_SECONDS = 15 * 60;
const ESTIMATE_COLS = ['id', 'customer_id', 'address', 'status', 'estimate_data', 'customer_changes'];
const CUSTOMER_SERVICE_KEY_MAP = Object.freeze({
  pest_control: 'pest_control', commercial_pest: 'pest_control', general_pest: 'pest_control', ant_control: 'pest_control',
  lawn_care: 'lawn_care', turf_care: 'lawn_care',
  tree_shrub: 'tree_shrub', ornamental: 'tree_shrub', palm_care: 'tree_shrub', palm_injection: 'tree_shrub',
  rodent_bait: 'rodent_bait', rodent_bait_quarterly: 'rodent_bait', rodent_bait_setup: 'rodent_bait',
  rodent_exclusion: 'rodent_exclusion', rodent_trapping: 'rodent_exclusion',
  mosquito: 'mosquito', mosquito_misting: 'mosquito',
  termite: 'termite', termite_bait: 'termite', termite_monitoring: 'termite',
});

const errCode = (err) => err?.code || 'error';
const lowerId = (v) => (v ? String(v).toLowerCase() : null);
const rowOwnedForEstimate = (row, estimate) => holderMatches(row, estimate) && sameHome(row.address_snapshot, estimate.address);
const sameEstimateOrigin = (origin, locked) => (
  lowerId(locked.customer_id) === origin.customerId
  && locked.customer_changes === origin.customerChanges
  && sameHome(locked.address, origin.address)
);

function matchesExpectedOrigin(locked, expected) {
  if (!expected) return true;
  if (expected.customerId !== undefined) {
    const expId = ['null', ''].includes(String(expected.customerId ?? '')) ? null : lowerId(expected.customerId);
    if (lowerId(locked.customer_id) !== expId) return false;
  }
  const hasChanges = expected.customerChanges !== undefined && String(expected.customerChanges ?? '') !== '';
  if (hasChanges && Number(locked.customer_changes) !== Number(expected.customerChanges)) return false;
  const expectedAddr = cleanText(expected.address);
  return !expectedAddr || sameHome(locked.address, expectedAddr);
}

function addMappedServiceKey(activeKeys, raw) {
  const mapped = CUSTOMER_SERVICE_KEY_MAP[String(raw || '').trim().toLowerCase()];
  if (mapped) activeKeys.add(mapped);
}

function estimateVisibilityState(estimate) {
  const estData = parseJson(estimate.estimate_data, {}) || {};
  const { hasRegulatedCertificateServiceMix, normalizeOneTimeBreakdown } = require('../routes/estimate-public');
  const recurring = estData.result?.recurring?.services || estData.services || [];
  const oneTime = normalizeOneTimeBreakdown(estData)?.items || [];
  const categoryText = String(estData.serviceCategory || '').replace(/[_-]+/g, ' ');
  const regulated = hasRegulatedCertificateServiceMix(recurring, oneTime)
    || /\bwdo\b|wood destroying|pre slab|slab pre ?treat/i.test(categoryText);
  const activeKeys = new Set();
  for (const row of [...recurring, ...oneTime]) {
    if (!row || row.optedOut === true) continue;
    const keys = [row.key, row.service, row.name, ...(Array.isArray(row.memberKeys) ? row.memberKeys : [])];
    keys.forEach((k) => addMappedServiceKey(activeKeys, k));
  }
  if (!activeKeys.size) addMappedServiceKey(activeKeys, estData.serviceCategory);
  return { regulated, activeKeys };
}

function detectImageType(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return null;
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'jpeg';
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) return 'png';
  if (buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') return 'webp';
  if (buffer.toString('ascii', 4, 8) === 'ftyp' && HEIC_BRANDS.has(buffer.toString('ascii', 8, 12).toLowerCase())) {
    return 'heic';
  }
  return null;
}

async function decodeHeic(buffer) {
  if (buffer.length > MAX_HEIC_BYTES) {
    throw operationalError('HEIC photo exceeds the 5 MB conversion limit. Save as JPG or resize first.', 413);
  }
  try {
    return await convertHeicToJpeg(buffer);
  } catch (err) {
    if (err?.code === 'HEIC_CAPACITY') {
      throw operationalError('Photo converter is busy. Please retry in a few seconds.', 503);
    }
    throw operationalError('Could not read that HEIC photo. Please save it as JPG and upload again.', 400);
  }
}

async function normalizeUploadedPhoto(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) throw operationalError('Photo file is empty.', 400);
  if (buffer.length > MAX_UPLOAD_BYTES) throw operationalError('Photo exceeds the 10 MB limit.', 413);
  const kind = detectImageType(buffer);
  if (!kind) throw operationalError('Upload a JPG, PNG, WebP, or HEIC photo.', 400);
  const working = kind === 'heic' ? await decodeHeic(buffer) : buffer;
  try {
    // sharp strips EXIF/GPS metadata by default when withMetadata() is not called.
    return await sharp(working, { limitInputPixels: MAX_INPUT_PIXELS })
      .rotate()
      .resize({ width: DISPLAY_MAX_EDGE, height: DISPLAY_MAX_EDGE, fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: JPEG_QUALITY, mozjpeg: true })
      .toBuffer();
  } catch {
    throw operationalError('Could not process that image. Please upload a standard JPG, PNG, or WebP photo.', 400);
  }
}

async function signAdminUrl(s3Key) {
  if (!s3Key || !PhotoService?.getViewUrl) return null;
  try {
    return await PhotoService.getViewUrl(s3Key, ADMIN_VIEW_TTL_SECONDS);
  } catch (err) {
    logger.warn(`[estimate-walkthrough-photos] presign skipped: ${errCode(err)}`);
    return null;
  }
}

async function shapeAdminPhoto(row) {
  const url = await signAdminUrl(row.s3_key);
  return {
    id: row.id, estimateId: row.estimate_id, serviceKey: row.service_key,
    sortOrder: Number(row.sort_order || 0), title: row.title || '', finding: row.finding || '',
    protocolNote: row.protocol_note || '', aiGenerated: row.ai_generated === true, aiModel: row.ai_model || null,
    reviewedAt: row.reviewed_at || null, visibleToCustomer: row.visible_to_customer !== false,
    addressSnapshot: row.address_snapshot || '', url,
    createdAt: row.created_at || null, updatedAt: row.updated_at || null,
  };
}

async function loadEstimateOrThrow(estimateId, knex = db, { forUpdate = false } = {}) {
  if (!isUuid(estimateId)) throw operationalError('Estimate not found.', 404);
  const query = knex('estimates').where({ id: estimateId });
  if (forUpdate) query.forUpdate();
  const estimate = await query.first(...ESTIMATE_COLS);
  if (!estimate) throw operationalError('Estimate not found.', 404);
  return estimate;
}

function snapshotIsFresh(snapshot, estimate) {
  const copyMs = snapshot?.delivered_at ? new Date(snapshot.delivered_at).getTime() : NaN;
  if (!Number.isFinite(copyMs)) return false;
  const latestRaw = parseJson(estimate.estimate_data)?.deliveryState?.lastDeliveredAt;
  const latestMs = latestRaw ? new Date(latestRaw).getTime() : NaN;
  return !Number.isFinite(latestMs) || copyMs >= latestMs;
}

function livePublishedInfo(snapshot, ownedRows, estimate) {
  if (!snapshot || !snapshotIsFresh(snapshot, estimate) || !holderMatches(snapshot, estimate) || !sameHome(snapshot.address, estimate.address)) {
    return { publishedCount: 0, publishedAt: null };
  }
  const { regulated, activeKeys } = estimateVisibilityState(estimate);
  if (regulated) return { publishedCount: 0, publishedAt: null };
  const parsed = parseJson(snapshot.snapshot, []);
  if (!Array.isArray(parsed)) return { publishedCount: 0, publishedAt: null };
  const estimateScope = deriveEstimateGuaranteeScope(estimate);
  const visibleKeys = new Map(ownedRows.filter((r) => r.visible_to_customer !== false).map((r) => [r.id, r.s3_key]));
  const publishedCount = parsed.filter((item) => {
    const key = String(item?.serviceKey || '').trim().toLowerCase();
    const sectionActive = key === 'general' || activeKeys.has(key);
    return sectionActive && item?.id && item?.s3Key && visibleKeys.get(item.id) === item.s3Key && isWalkthroughItemSafe(item, { estimateScope });
  }).length;
  return { publishedCount, publishedAt: publishedCount > 0 ? (snapshot.frozen_at || snapshot.delivered_at || null) : null };
}

async function listWalkthroughPhotos(estimateId, { knex = db } = {}) {
  const estimate = await loadEstimateOrThrow(estimateId, knex);
  const [rows, snapshot] = await Promise.all([
    knex(PHOTOS_TABLE).where({ estimate_id: estimate.id }).orderBy(PHOTO_ORDER).select(),
    knex(SNAPSHOTS_TABLE).where({ estimate_id: estimate.id }).first('customer_id', 'lead_changes', 'address', 'delivered_at', 'frozen_at', 'snapshot'),
  ]);
  const ownedRows = rows.filter((row) => rowOwnedForEstimate(row, estimate));
  const photos = await Promise.all(ownedRows.map(shapeAdminPhoto));
  const { publishedCount, publishedAt } = livePublishedInfo(snapshot, ownedRows, estimate);
  return {
    enabled: walkthroughPhotosEnabled(),
    aiEnabled: walkthroughAiEnabled(),
    maxPhotos: MAX_PHOTOS_PER_ESTIMATE,
    allowedServiceKeys: ALLOWED_SERVICE_KEYS,
    photos,
    publishedCount,
    publishedAt,
    canPublish: ['sent', 'viewed'].includes(String(estimate.status || '').toLowerCase()),
    estimateOrigin: {
      customerId: lowerId(estimate.customer_id),
      customerChanges: estimate.customer_changes,
      address: cleanText(estimate.address),
    },
  };
}

async function captureUploadOrigin(estimateId, { knex = db } = {}) {
  const estimate = await loadEstimateOrThrow(estimateId, knex);
  const originAddress = cleanText(estimate.address);
  if (!originAddress) throw operationalError('Estimate needs a property address before adding photos.', 400);
  await assertPhotoSlotAvailable(estimate, knex);
  return {
    estimate,
    origin: {
      customerId: lowerId(estimate.customer_id),
      customerChanges: estimate.customer_changes,
      address: originAddress,
    },
  };
}

async function assertPhotoSlotAvailable(estimate, knex) {
  const rows = await knex(PHOTOS_TABLE).where({ estimate_id: estimate.id }).select('id', 'customer_id', 'lead_changes', 'address_snapshot');
  const ownedCount = rows.filter((r) => rowOwnedForEstimate(r, estimate)).length;
  if (ownedCount >= MAX_PHOTOS_PER_ESTIMATE) {
    throw operationalError(`You can attach up to ${MAX_PHOTOS_PER_ESTIMATE} walkthrough photos per estimate.`, 400);
  }
}

async function cleanupOrphanS3(s3Key) {
  if (!s3Key || !PhotoService?.deletePhoto) return;
  await PhotoService.deletePhoto(s3Key).catch((err) => {
    logger.warn(`[estimate-walkthrough-photos] s3 cleanup skipped: ${errCode(err)}`);
  });
}

async function insertUploadedPhotoRow(trx, { estimateId, origin, expectedOrigin, photoId, s3Key, rawFields, actorId }) {
  await trx.raw("SET LOCAL lock_timeout = '5s'");
  const locked = await loadEstimateOrThrow(estimateId, trx, { forUpdate: true });
  const lockedAddress = cleanText(locked.address);
  if (!lockedAddress) throw operationalError('Estimate needs a property address before adding photos.', 400);
  if (!sameEstimateOrigin(origin, locked) || !matchesExpectedOrigin(locked, expectedOrigin)) {
    throw operationalError('Estimate customer or address changed during upload. Please reload and try again.', 409);
  }
  await assertPhotoSlotAvailable(locked, trx);
  const fields = validateWalkthroughFields(rawFields, { estimateScope: deriveEstimateGuaranteeScope(locked) });
  const maxOrderRow = await trx(PHOTOS_TABLE).where({ estimate_id: locked.id }).max('sort_order as maxOrder').first();
  const nextOrder = maxOrderRow?.maxOrder == null ? 0 : Number(maxOrderRow.maxOrder) + 1;
  const leadChanges = !locked.customer_id && Number.isInteger(locked.customer_changes) ? locked.customer_changes : null;
  const [row] = await trx('estimate_walkthrough_photos').insert({
    id: photoId, estimate_id: locked.id, customer_id: locked.customer_id || null, lead_changes: leadChanges,
    address_snapshot: lockedAddress, s3_key: s3Key, service_key: fields.serviceKey, sort_order: nextOrder,
    title: fields.title, finding: fields.finding, protocol_note: fields.protocolNote,
    ai_generated: false, ai_model: null, reviewed_at: trx.fn.now(), visible_to_customer: true,
    created_by: isUuid(actorId) ? actorId : null,
  }).returning('*');
  return row;
}

async function uploadWalkthroughPhoto({ estimateId, buffer, serviceKey, title, finding, protocolNote, actorId, preCapturedOrigin, expectedOrigin }, { knex = db } = {}) {
  const captured = preCapturedOrigin || await captureUploadOrigin(estimateId, { knex });
  const { estimate, origin } = captured;
  if (!matchesExpectedOrigin(estimate, expectedOrigin)) {
    throw operationalError('Estimate customer or address changed during upload. Please reload and try again.', 409);
  }

  const rawFields = { serviceKey: serviceKey || 'general', title: title || '', finding: finding || '', protocolNote: protocolNote || '' };
  validateWalkthroughFields(rawFields, { estimateScope: deriveEstimateGuaranteeScope(estimate) });

  const jpegBuffer = await normalizeUploadedPhoto(buffer);
  const photoId = crypto.randomUUID();
  const s3Key = `estimate-walkthrough/${photoId}.jpg`;
  await PhotoService.putPhotoBuffer(s3Key, jpegBuffer, 'image/jpeg');

  try {
    const inserted = await knex.transaction((trx) => insertUploadedPhotoRow(trx, {
      estimateId: estimate.id, origin, expectedOrigin, photoId, s3Key, rawFields, actorId,
    }));
    return shapeAdminPhoto(inserted);
  } catch (err) {
    await cleanupOrphanS3(s3Key);
    throw err;
  }
}

const CONTENT_PATCH_KEYS = ['serviceKey', 'title', 'finding', 'protocolNote', 'markReviewed'];

function buildPhotoUpdates(existing, patch, estimateScope, knex) {
  const pureHide = patch.visibleToCustomer === false && CONTENT_PATCH_KEYS.every((k) => patch[k] === undefined);
  if (pureHide) return { visible_to_customer: false, updated_at: knex.fn.now() };
  const nextFields = validateWalkthroughFields({
    serviceKey: patch.serviceKey !== undefined ? patch.serviceKey : existing.service_key,
    title: patch.title !== undefined ? patch.title : existing.title,
    finding: patch.finding !== undefined ? patch.finding : existing.finding,
    protocolNote: patch.protocolNote !== undefined ? patch.protocolNote : existing.protocol_note,
  }, { estimateScope });
  const updates = {
    service_key: nextFields.serviceKey,
    title: nextFields.title,
    finding: nextFields.finding,
    protocol_note: nextFields.protocolNote,
    updated_at: knex.fn.now(),
  };
  if (typeof patch.visibleToCustomer === 'boolean') updates.visible_to_customer = patch.visibleToCustomer;
  if (Number.isInteger(patch.sortOrder) && patch.sortOrder >= 0) updates.sort_order = patch.sortOrder;
  const textEdited = nextFields.title !== cleanText(existing.title)
    || nextFields.finding !== cleanText(existing.finding)
    || nextFields.protocolNote !== cleanText(existing.protocol_note);
  if (textEdited || patch.markReviewed === true) updates.reviewed_at = knex.fn.now();
  return updates;
}

async function updateWalkthroughPhoto({ estimateId, photoId, patch = {} }, { knex = db } = {}) {
  if (!isUuid(estimateId) || !isUuid(photoId)) throw operationalError('Walkthrough photo not found.', 404);
  const updated = await knex.transaction(async (trx) => {
    await trx.raw("SET LOCAL lock_timeout = '5s'");
    const estimate = await loadEstimateOrThrow(estimateId, trx, { forUpdate: true });
    const existing = await trx(PHOTOS_TABLE).where({ id: photoId, estimate_id: estimate.id }).first();
    if (!existing || !rowOwnedForEstimate(existing, estimate)) throw operationalError('Walkthrough photo not found.', 404);
    const updates = buildPhotoUpdates(existing, patch, deriveEstimateGuaranteeScope(estimate), trx);
    const [row] = await trx(PHOTOS_TABLE).where({ id: photoId, estimate_id: estimate.id }).update(updates).returning('*');
    return row;
  });
  return shapeAdminPhoto(updated);
}

async function reorderWalkthroughPhotos({ estimateId, photoIds }, { knex = db } = {}) {
  if (!Array.isArray(photoIds) || !photoIds.length || photoIds.some((id) => !isUuid(id))) {
    throw operationalError('photoIds must be a non-empty list of photo IDs.', 400);
  }
  const uniqueIds = [...new Set(photoIds)];
  if (uniqueIds.length !== photoIds.length) throw operationalError('photoIds must not contain duplicates.', 400);

  await knex.transaction(async (trx) => {
    await trx.raw("SET LOCAL lock_timeout = '5s'");
    const estimate = await loadEstimateOrThrow(estimateId, trx, { forUpdate: true });
    const rows = await trx(PHOTOS_TABLE).where({ estimate_id: estimate.id }).select('id', 'customer_id', 'lead_changes', 'address_snapshot');
    const ownedIds = new Set(rows.filter((r) => rowOwnedForEstimate(r, estimate)).map((r) => r.id));
    if (uniqueIds.length !== ownedIds.size || uniqueIds.some((id) => !ownedIds.has(id))) {
      throw operationalError('photoIds must match every photo on this estimate.', 400);
    }
    for (let i = 0; i < uniqueIds.length; i += 1) {
      await trx(PHOTOS_TABLE).where({ id: uniqueIds[i], estimate_id: estimate.id }).update({ sort_order: i, updated_at: trx.fn.now() });
    }
  });
  return listWalkthroughPhotos(estimateId, { knex });
}

async function deleteWalkthroughPhoto({ estimateId, photoId }, { knex = db } = {}) {
  if (!isUuid(estimateId) || !isUuid(photoId)) throw operationalError('Walkthrough photo not found.', 404);
  const deleted = await knex.transaction(async (trx) => {
    await trx.raw("SET LOCAL lock_timeout = '5s'");
    const estimate = await loadEstimateOrThrow(estimateId, trx, { forUpdate: true });
    const existing = await trx(PHOTOS_TABLE).where({ id: photoId, estimate_id: estimate.id }).first();
    if (!existing || !rowOwnedForEstimate(existing, estimate)) throw operationalError('Walkthrough photo not found.', 404);
    const [row] = await trx(PHOTOS_TABLE).where({ id: photoId, estimate_id: estimate.id }).del().returning(['id', 's3_key']);
    return row;
  });
  await cleanupOrphanS3(deleted.s3_key);
  return { deleted: true, id: deleted.id };
}

module.exports = {
  MAX_PHOTOS_PER_ESTIMATE, MAX_UPLOAD_BYTES, walkthroughPhotosEnabled, walkthroughAiEnabled,
  detectImageType, normalizeUploadedPhoto, captureUploadOrigin, listWalkthroughPhotos, uploadWalkthroughPhoto,
  updateWalkthroughPhoto, reorderWalkthroughPhotos, deleteWalkthroughPhoto, publishWalkthroughPhotos,
};
