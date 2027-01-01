// Customer 360 optional desktop Property Outlines loader (owner 2026-12-15).
// Surfaces hand-saved Pest, Lawn, and Mosquito property outlines plus the best
// target visit (upcoming visit preferred, else latest completed) so office/owner
// can draw or update an outline on desktop via TechTreatmentZoneModal (0 migrations).

const { S3Client, GetObjectCommand } = require('@aws-sdk/client-s3');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');
const db = require('../models/db');
const config = require('../config');
const featureGates = require('../config/feature-gates');
const logger = require('./logger');
const { isLawnPestName } = require('../config/one-time-lawn-names');

const s3 = new S3Client({
  region: config.s3?.region,
  credentials: config.s3?.accessKeyId
    ? { accessKeyId: config.s3.accessKeyId, secretAccessKey: config.s3.secretAccessKey }
    : undefined,
});

const EXCLUDED_RE = /\b(re-?service|call\s*back|callback|bed\s*bugs?|german\s*roach|bait\s*station|trapping|exclusion|sanitation|inspection|wdo|misting|bee|wasp|mud\s*dauber|hornet|dethatch|plugging|aeration|palm\s*injection|termite|wildlife|consult)/i;
const PEST_LABEL_RE = /\b(quarterly|bi-?monthly|monthly|semi-?annual|general|one-?time|initial)\b.*\bpest\b|\bpest\s*(control|cleanout|maintenance|service)\b/i;
const TREE_SHRUB_RE = /\b(tree|shrub|ornamental|palm|irrigation)\b/i;

const FAMILY_MODES = {
  pest: new Set(['perimeter']),
  lawn: new Set(['lawn', 'lawn_highlight']),
  mosquito: new Set(['yard']),
};

function familyOfServiceType(serviceType) {
  const label = String(serviceType || '').trim();
  if (!label || EXCLUDED_RE.test(label)) return null;
  if (PEST_LABEL_RE.test(label) && !isLawnPestName(label)) return 'pest';
  if (/\blawn\b|\bturf\b/i.test(label) && !TREE_SHRUB_RE.test(label)) return 'lawn';
  if (/\bmosquito\b/i.test(label)) return 'mosquito';
  return null;
}

function validOutlineForFamily(row, family) {
  if (!row || !row.snapshot_s3_key || row.capture_mode === 'interior') return false;
  if (family === 'pest') return row.capture_mode === 'perimeter' || row.capture_mode == null;
  return Boolean(row.closed_loop) && FAMILY_MODES[family].has(row.capture_mode);
}

async function signSnapshotUrl(key) {
  if (!key || !config.s3?.bucket) return null;
  try {
    return await getSignedUrl(s3, new GetObjectCommand({ Bucket: config.s3.bucket, Key: key }), { expiresIn: 3600 });
  } catch (err) {
    logger.warn(`[property-outlines] snapshot presign failed: ${err.message}`);
    return null;
  }
}

const ACTIVE_VISIT_STATUSES = ['pending', 'confirmed', 'en_route', 'on_site'];
// 'rescheduled' is excluded alongside 'cancelled' because admin-schedule treats it as a parked/replaced row.
const TARGET_VISIT_STATUSES = [...ACTIVE_VISIT_STATUSES, 'completed'];
const TARGET_VISIT_ORDER_SQL = [
  "CASE WHEN status IN ('on_site','en_route') THEN 0 WHEN status IN ('pending','confirmed') THEN 1 ELSE 2 END ASC",
  "CASE WHEN status IN ('on_site','en_route','pending','confirmed') THEN scheduled_date END ASC",
  'scheduled_date DESC',
].join(', ');

function formatCustomerName(customer) {
  return [customer?.first_name, customer?.last_name].filter(Boolean).join(' ').trim();
}

function formatPropertyAddress(prop, customer) {
  const src = prop?.address_line1 ? prop : customer;
  return [src?.address_line1, src?.city, src?.state, src?.zip].filter(Boolean).join(', ');
}

function finiteCoord(primary, fallback) {
  const raw = primary ?? fallback;
  if (raw == null || raw === '') return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

function matchesDisplayedProperty(row, primaryProp, activePropCount) {
  if (!primaryProp) return row.property_id == null;
  if (row.property_id === primaryProp.id) return true;
  return row.property_id == null && activePropCount <= 1;
}

function applyPropertyScope(qb, col, primaryProp, activePropCount) {
  if (!primaryProp) return qb.whereNull(col);
  if (activePropCount > 1) return qb.where(col, primaryProp.id);
  return qb.where((inner) => inner.where(col, primaryProp.id).orWhereNull(col));
}

async function buildFamilyItem(family, savedRows, visits, signFn) {
  const saved = savedRows.find((r) => familyOfServiceType(r.service_type) === family && validOutlineForFamily(r, family)) || null;
  const target = visits.find((v) => familyOfServiceType(v.service_type) === family) || null;
  const snapshotUrl = saved?.snapshot_s3_key ? await signFn(saved.snapshot_s3_key).catch(() => null) : null;
  return {
    family,
    outline: saved ? {
      scheduledServiceId: saved.scheduled_service_id,
      captureMode: saved.capture_mode || (family === 'pest' ? 'perimeter' : null),
      linearFt: saved.linear_ft ?? null,
      updatedAt: saved.updated_at,
      serviceDate: saved.scheduled_date,
      serviceType: saved.service_type,
      snapshotUrl,
    } : null,
    targetVisit: target ? {
      id: target.id,
      propertyId: target.property_id ?? null,
      serviceType: target.service_type,
      status: target.status,
      scheduledDate: target.scheduled_date,
      lawnMode: family !== 'pest',
      yardMode: family === 'mosquito',
    } : null,
  };
}

async function loadCustomerPropertyOutlines(customerId, { knex = db, signS3Key = signSnapshotUrl, visitScope = (query) => query } = {}) {
  const customer = await knex('customers')
    .where({ id: customerId })
    .first('id', 'first_name', 'last_name', 'address_line1', 'city', 'state', 'zip', 'latitude', 'longitude');
  if (!customer) return null;
  const activeProps = await knex('customer_properties')
    .where({ customer_id: customerId, active: true })
    .orderBy('is_primary', 'desc')
    .orderBy('created_at', 'asc')
    .select('id', 'address_line1', 'city', 'state', 'zip', 'latitude', 'longitude');
  const primaryProp = activeProps[0] || null;
  const savedQuery = knex('treatment_zone_maps as tzm')
    .join('scheduled_services as ss', 'ss.id', 'tzm.scheduled_service_id')
    .where('ss.customer_id', customerId);
  applyPropertyScope(savedQuery, 'ss.property_id', primaryProp, activeProps.length);
  const rawSavedRows = await savedQuery
    .orderBy('tzm.updated_at', 'desc')
    .limit(30)
    .select('tzm.*', 'ss.service_type', 'ss.scheduled_date', 'ss.property_id');
  const visitsQuery = knex('scheduled_services')
    .where({ customer_id: customerId })
    .whereIn('status', TARGET_VISIT_STATUSES);
  applyPropertyScope(visitsQuery, 'property_id', primaryProp, activeProps.length);
  // The visit an outline is drawn on: a technician's own only, as its save demands.
  const rawVisits = await visitScope(visitsQuery)
    .orderByRaw(TARGET_VISIT_ORDER_SQL)
    .limit(40)
    .select('id', 'property_id', 'service_type', 'status', 'scheduled_date');
  const savedRows = rawSavedRows.filter((r) => matchesDisplayedProperty(r, primaryProp, activeProps.length));
  const visits = rawVisits.filter((v) => matchesDisplayedProperty(v, primaryProp, activeProps.length));
  const items = [];
  for (const family of ['pest', 'lawn', 'mosquito']) {
    items.push(await buildFamilyItem(family, savedRows, visits, signS3Key));
  }
  return {
    enabled: featureGates.isEnabled('treatmentZoneMap'),
    customerName: formatCustomerName(customer),
    address: formatPropertyAddress(primaryProp, customer),
    lat: finiteCoord(primaryProp?.latitude, customer.latitude),
    lng: finiteCoord(primaryProp?.longitude, customer.longitude),
    items,
  };
}

module.exports = {
  ACTIVE_VISIT_STATUSES,
  TARGET_VISIT_STATUSES,
  TARGET_VISIT_ORDER_SQL,
  finiteCoord,
  familyOfServiceType,
  validOutlineForFamily,
  loadCustomerPropertyOutlines,
};
