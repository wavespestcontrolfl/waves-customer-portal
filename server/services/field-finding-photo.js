'use strict';

// Dedicated yard-finding photo storage, presets, signing, and server-owned persistence guard.
// Photos live under service-photos/field-findings/<serviceId>/<photoId>.jpg and NEVER touch `service_photos`.
const crypto = require('crypto');
const sharp = require('sharp');
const { S3Client, PutObjectCommand, GetObjectCommand, HeadObjectCommand } = require('@aws-sdk/client-s3');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');
const config = require('../config');
const logger = require('./logger');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SAFE_SERVICE_ID_RE = /^[0-9a-zA-Z_-]{1,64}$/;
const FIELD_FINDING_PHOTO_KEY_RE = /^service-photos\/field-findings\/([0-9a-zA-Z_-]{1,64})\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jpg$/i;

const FIELD_FINDING_SERVICES = Object.freeze({
  lawn_care: 'Lawn Care',
  mosquito: 'Mosquito Control',
  rodent: 'Rodent Control',
  termite: 'Termite Control',
  pest_control: 'Pest Control',
  tree_shrub: 'Tree & Shrub Care',
  other: 'Field Yard Observation',
});

// Neutral customer-safe observation presets (no written termite diagnosis per FL WDO rules).
const FIELD_FINDING_OBSERVATIONS = Object.freeze({
  lawn_care: Object.freeze({ thin_brown_turf: 'Thin or brown lawn areas', spreading_weeds: 'Weeds spreading in lawn', stressed_turf: 'Patchy or stressed turf' }),
  mosquito: Object.freeze({ shaded_harborage: 'Shaded damp mosquito areas', standing_water: 'Standing water near yard' }),
  rodent: Object.freeze({ rodent_activity: 'Possible rodent activity outside', entry_gap: 'Gap or entry point spotted' }),
  termite: Object.freeze({ wood_moisture_check: 'Exterior area to inspect' }),
  pest_control: Object.freeze({ exterior_insect_activity: 'Exterior ant or insect trails', eaves_webs: 'Webs or insect activity around eaves' }),
  tree_shrub: Object.freeze({ stressed_shrubs_palms: 'Yellowing or stressed shrubs or palms', bed_pest_damage: 'Pest activity on beds or palms' }),
  other: Object.freeze({ yard_issue: 'Yard area to review' }),
});

const FIELD_FINDING_GRASS_CHOICES = Object.freeze({
  st_augustine: 'St. Augustine', zoysia: 'Zoysia', bermuda: 'Bermuda', bahia: 'Bahia', not_sure: 'Not sure',
});

const s3 = new S3Client({
  region: config.s3?.region,
  credentials: config.s3?.accessKeyId ? { accessKeyId: config.s3.accessKeyId, secretAccessKey: config.s3.secretAccessKey } : undefined,
});

const isPlainObject = (v) => Boolean(v && typeof v === 'object' && !Array.isArray(v));
const trimOrNull = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);

const cleanObservation = (serviceKey, rawKey) => {
  const key = typeof rawKey === 'string' ? rawKey.trim() : '';
  const label = FIELD_FINDING_OBSERVATIONS[serviceKey]?.[key];
  return label ? { observationKey: key, observationLabel: label } : null;
};
const cleanGrassNote = (serviceKey, raw) => {
  const key = serviceKey === 'lawn_care' && typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  return FIELD_FINDING_GRASS_CHOICES[key] ? key : null;
};
const cleanPhotoId = (raw) => {
  const id = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  return UUID_RE.test(id) ? id : null;
};
const buildFieldFindingPhotoKey = (serviceId, photoId) => {
  const sid = String(serviceId || '').trim();
  const pid = cleanPhotoId(photoId);
  return pid && SAFE_SERVICE_ID_RE.test(sid) ? `service-photos/field-findings/${sid}/${pid}.jpg` : null;
};
const safeFieldFindingPhotoKey = (photoKey, expectedServiceId = null) => {
  const m = FIELD_FINDING_PHOTO_KEY_RE.exec(String(photoKey || '').trim());
  return m && (!expectedServiceId || m[1] === String(expectedServiceId).trim()) ? m[0] : null;
};
const parseMeta = (raw) => {
  if (!raw || typeof raw === 'object') return raw || null;
  try { return JSON.parse(raw); } catch { return null; }
};

async function uploadFieldFindingPhotoBuffer({ serviceId, buffer, s3Client = s3, bucket = config.s3?.bucket, sharpFn = sharp, signUrl = getSignedUrl } = {}) {
  const sid = String(serviceId || '').trim();
  if (!SAFE_SERVICE_ID_RE.test(sid)) throw Object.assign(new Error('Invalid serviceId'), { code: 'invalid_service_id' });
  if (!Buffer.isBuffer(buffer) || !buffer.length) throw Object.assign(new Error('Photo file is required'), { code: 'missing_photo' });
  if (!bucket) throw Object.assign(new Error('Photo storage is not configured'), { code: 'storage_not_configured' });
  const jpeg = await sharpFn(buffer, { limitInputPixels: 25_000_000 }).rotate().resize(1600, 1600, { fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 82 }).toBuffer();
  const photoId = crypto.randomUUID();
  const photoKey = buildFieldFindingPhotoKey(sid, photoId);
  await s3Client.send(new PutObjectCommand({ Bucket: bucket, Key: photoKey, Body: jpeg, ContentType: 'image/jpeg' }));
  const photoUrl = await signUrl(s3Client, new GetObjectCommand({ Bucket: bucket, Key: photoKey }), { expiresIn: 15 * 60 });
  return { photoId, photoKey, photoUrl };
}

async function verifyFieldFindingPhotoExists(photoKey, { s3Client = s3, bucket = config.s3?.bucket } = {}) {
  const safeKey = safeFieldFindingPhotoKey(photoKey);
  if (!safeKey || !bucket) return false;
  try { await s3Client.send(new HeadObjectCommand({ Bucket: bucket, Key: safeKey })); return true; }
  catch (err) { logger.warn(`[field-finding-photo] head check failed for ${safeKey}: ${err?.name || err?.code || 'error'}`); return false; }
}

async function signFieldFindingPhotoKey(photoKey, { expiresInSeconds = 20 * 60, s3Client = s3, bucket = config.s3?.bucket, signUrl = getSignedUrl } = {}) {
  const safeKey = safeFieldFindingPhotoKey(photoKey);
  if (!safeKey || !bucket) return null;
  try { return await signUrl(s3Client, new GetObjectCommand({ Bucket: bucket, Key: safeKey }), { expiresIn: expiresInSeconds }); }
  catch { return null; }
}

function normalizeFinding(raw) {
  if (!isPlainObject(raw)) return null;
  const serviceKey = FIELD_FINDING_SERVICES[raw.serviceKey] ? raw.serviceKey : null;
  if (!serviceKey) return null;
  const obs = cleanObservation(serviceKey, raw.observationKey) || { observationKey: null, observationLabel: null };
  const grassType = cleanGrassNote(serviceKey, raw.grassType);
  const photoKey = safeFieldFindingPhotoKey(raw.photoKey, raw.serviceId || null);
  return {
    leadId: raw.leadId || null, serviceId: raw.serviceId || null, serviceDate: raw.serviceDate || null,
    serviceKey, serviceLabel: raw.serviceLabel || FIELD_FINDING_SERVICES[serviceKey],
    ...obs, grassType, grassLabel: grassType ? FIELD_FINDING_GRASS_CHOICES[grassType] : null,
    note: trimOrNull(raw.note ?? raw.notes), spottedBy: trimOrNull(raw.spottedBy),
    technicianId: raw.technicianId || null, photoKey, photoId: photoKey ? cleanPhotoId(raw.photoId) : null,
    showPhotoToCustomer: raw.showPhotoToCustomer === true, photoRemoved: raw.photoRemoved === true,
  };
}

function toStoredFieldFinding(n) {
  if (!n) return null;
  return {
    leadId: n.leadId, serviceId: n.serviceId, serviceDate: n.serviceDate, serviceKey: n.serviceKey, serviceLabel: n.serviceLabel,
    ...(n.observationKey ? { observationKey: n.observationKey, observationLabel: n.observationLabel } : {}),
    ...(n.grassType ? { grassType: n.grassType } : {}),
    ...(n.photoKey ? { photoId: n.photoId, photoKey: n.photoKey, showPhotoToCustomer: false } : {}),
    ...(n.technicianId ? { technicianId: n.technicianId } : {}),
    note: n.note, spottedBy: n.spottedBy, officeReviewRequired: true,
  };
}

async function toAdminPreview(raw, { signPhotoKey = signFieldFindingPhotoKey } = {}) {
  const n = normalizeFinding(raw);
  if (!n) return null;
  const { photoKey, technicianId: _t, ...pub } = n;
  const photoUrl = photoKey ? await signPhotoKey(photoKey) : null;
  const gateMode = require('../config/feature-gates').fieldFindingEstimatePhotosMode?.() || 'off';
  return { ...pub, hasPhoto: Boolean(photoKey), photoUrl, gateMode };
}

function extractLeadFindingRaw(lead, activities = []) {
  if (!lead || lead.lead_type !== 'tech_spot_flag') return null;
  const created = (Array.isArray(activities) ? activities : []).find((a) => a?.activity_type === 'created' && parseMeta(a.metadata)?.source === 'field_spot_flag');
  if (!created) return null;
  const m = parseMeta(created.metadata) || {};
  return { ...m, leadId: lead.id, serviceLabel: lead.service_interest || FIELD_FINDING_SERVICES[m.serviceKey], spottedBy: created.performed_by || null, showPhotoToCustomer: false };
}

const fieldFindingForEditSource = (estData, opts) => (estData?.fieldSpotFlag ? toAdminPreview(estData.fieldSpotFlag, opts) : Promise.resolve(null));
const fieldFindingFromLeadActivities = (lead, activities, opts) => {
  const raw = extractLeadFindingRaw(lead, activities);
  return raw ? toAdminPreview(raw, opts) : Promise.resolve(null);
};

async function withLeadFieldFinding(response, lead, activities, opts) {
  const finding = await fieldFindingFromLeadActivities(lead, activities, opts);
  return finding ? { ...response, fieldFinding: finding } : response;
}

const matchesCustomerScope = (lead, expectedCustomerId) => !expectedCustomerId || !lead.customer_id || String(lead.customer_id) === String(expectedCustomerId);

async function seedFieldFindingFromLead(knex, leadId, { expectedCustomerId = null } = {}) {
  if (!knex || !leadId) return null;
  try {
    const lead = await knex('leads').where({ id: leadId, lead_type: 'tech_spot_flag' }).whereNull('deleted_at').first('id', 'customer_id', 'lead_type', 'service_interest');
    if (!lead || !matchesCustomerScope(lead, expectedCustomerId)) return null;
    const activities = await knex('lead_activities').where({ lead_id: lead.id, activity_type: 'created' }).orderBy('created_at', 'desc').limit(5);
    return toStoredFieldFinding(normalizeFinding(extractLeadFindingRaw(lead, activities)));
  } catch (err) {
    logger.warn(`[field-finding-photo] seed from lead ${leadId} failed: ${err?.code || 'error'}`);
    return null;
  }
}

function preserveServerOwnedFieldFinding(targetData, storedData = null) {
  if (!isPlainObject(targetData)) return targetData;
  delete targetData.fieldSpotFlag;
  delete targetData.fieldFindingPhotoFrozen;
  if (isPlainObject(storedData?.fieldSpotFlag)) targetData.fieldSpotFlag = storedData.fieldSpotFlag;
  if (isPlainObject(storedData?.fieldFindingPhotoFrozen)) targetData.fieldFindingPhotoFrozen = storedData.fieldFindingPhotoFrozen;
  return targetData;
}

async function preserveOrSeedFieldFinding(targetData, storedData = null, { database = null, body = null } = {}) {
  preserveServerOwnedFieldFinding(targetData, storedData);
  if (!isPlainObject(targetData) || targetData.fieldSpotFlag || storedData || !body?.leadId) return targetData;
  const seeded = await seedFieldFindingFromLead(database, body.leadId, { expectedCustomerId: body.customerId || null });
  if (seeded) targetData.fieldSpotFlag = seeded;
  return targetData;
}

module.exports = {
  FIELD_FINDING_SERVICES, FIELD_FINDING_OBSERVATIONS, FIELD_FINDING_GRASS_CHOICES,
  cleanObservation, cleanGrassNote, cleanPhotoId, buildFieldFindingPhotoKey, safeFieldFindingPhotoKey,
  uploadFieldFindingPhotoBuffer, verifyFieldFindingPhotoExists, signFieldFindingPhotoKey,
  fieldFindingForEditSource, fieldFindingFromLeadActivities, withLeadFieldFinding,
  seedFieldFindingFromLead, preserveServerOwnedFieldFinding, preserveOrSeedFieldFinding,
};
