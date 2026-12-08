/**
 * Wave 1 Field AI foundation (owner 2026-12-08 "okdo your picks"):
 * - Owner 1-tap grass-type confirmation for unconfirmed active lawns (canonical turf fence + move check)
 * - Universal "Saw something" photo flag tags & S3 photo storage (zero customer comms / auto-billing)
 * - 4-number weekly scoreboard + technician evening spot-check (through 2027-02-03)
 */
const db = require('../models/db');
const PhotoService = require('./photos');
const { GRASS_SOURCE, resolveTrackKey } = require('./lawn-grass-context');
const { withTurfProfileFence } = require('./customer-pricing-ai');
const { GRASS_CONFIRMED_FIELD, confirmIrrigationFields, grassConfirmedAfterMove } = require('./irrigation-schedule-confirmation');
const { paidStopsForWindow } = require('./monthly-financial-snapshot');
const { recordAuditEvent } = require('./audit-log');
const { etDateString } = require('../utils/datetime-et');
const { addDateOnlyDays, dateOnlyString, dateOnlyWeekday, validDateOnly } = require('../utils/date-only');

const CONFIRMED_GRASS_TYPES = Object.freeze(['st_augustine', 'zoysia', 'bermuda', 'bahia', 'mixed']);
const MATT_SPOT_CHECK_END_DATE = '2027-02-03';
const MAX_FLAG_PHOTO_BYTES = 2 * 1024 * 1024;
const CLOSEUP_ZONES = ['close_up', 'blade_crown', 'trouble'];
const NUMERIC_RE_SQL = '^[0-9]+(\\.[0-9]+)?$';

const SAW_SOMETHING_TAGS = Object.freeze({
  shrubs: Object.freeze({ label: 'Shrubs or palms', needsOwnerApproval: false }),
  fire_ants: Object.freeze({ label: 'Fire ant mounds', needsOwnerApproval: false }),
  bermuda: Object.freeze({ label: 'Bermuda invasion', needsOwnerApproval: false }),
  rodent: Object.freeze({ label: 'Rodent activity', needsOwnerApproval: false }),
  termite: Object.freeze({ label: 'Termite signs', needsOwnerApproval: false }),
  mosquito: Object.freeze({ label: 'Mosquito breeding', needsOwnerApproval: false }),
  recheck: Object.freeze({ label: 'Unpaid recheck', needsOwnerApproval: true }),
});

function detectImageType(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return { ext: 'jpg', mime: 'image/jpeg' };
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return { ext: 'png', mime: 'image/png' };
  if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return { ext: 'webp', mime: 'image/webp' };
  return null;
}

async function parseAndUploadFlagPhoto(flagId, dataUrl) {
  if (!dataUrl) return null;
  const match = /^data:image\/(?:jpeg|jpg|png|webp);base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl).trim());
  if (!match) throw Object.assign(new Error('Invalid photo format. Use JPEG, PNG, or WebP.'), { statusCode: 400 });
  const buf = Buffer.from(match[1], 'base64');
  if (!buf.length || buf.length > MAX_FLAG_PHOTO_BYTES) throw Object.assign(new Error('Photo must be under 2 MB.'), { statusCode: 400 });
  const detected = detectImageType(buf);
  if (!detected) throw Object.assign(new Error('Photo bytes do not match a valid image.'), { statusCode: 400 });
  const s3Key = `service-photos/field-flags/${flagId}.${detected.ext}`;
  try {
    await PhotoService.putPhotoBuffer(s3Key, buf, detected.mime, { flag_id: flagId });
    return s3Key;
  } catch {
    throw Object.assign(new Error('Photo upload failed. Keep this form open and tap Send again.'), { statusCode: 503 });
  }
}

function parseMetaObject(raw) {
  if (!raw) return {};
  if (typeof raw === 'object') return raw;
  try { return JSON.parse(raw) || {}; } catch { return {}; }
}

async function findFlagPhotoMeta(flagId, dbh) {
  const notifRow = await dbh('notifications')
    .where({ recipient_type: 'admin' })
    .whereRaw("metadata->>'ownerAlert' = 'tech-saw-something'")
    .whereRaw("metadata->>'flagId' = ?", [flagId])
    .first('metadata');
  if (notifRow?.metadata) return parseMetaObject(notifRow.metadata);
  const auditRow = await dbh('audit_log')
    .where({ action: 'tech_saw_something_flagged' })
    .whereRaw("metadata->>'flagId' = ?", [flagId])
    .first('metadata');
  return parseMetaObject(auditRow?.metadata);
}

async function resolveFlagPhotoViewUrl(flagId, dbh = db) {
  const meta = await findFlagPhotoMeta(flagId, dbh);
  const s3Key = String(meta.photoS3Key || '').trim();
  if (!s3Key.startsWith(`service-photos/field-flags/${flagId}.`)) return null;
  const url = await PhotoService.getViewUrl(s3Key, 300);
  const spec = SAW_SOMETHING_TAGS[meta.tag];
  return {
    flagId, url, tag: meta.tag || null, label: spec ? spec.label : 'Field flag',
    note: meta.note || null, serviceId: meta.serviceId || null, serviceDate: meta.serviceDate || null,
  };
}

function needsGrassConfirmation(row) {
  if (!row.grass_type || row.grass_type === 'unknown' || row.profile_active === false) return true;
  if (!['staff', 'admin'].includes(String(row.grass_type_source || '').toLowerCase())) return true;
  return !grassConfirmedAfterMove(row);
}

async function listUnconfirmedGrassLawns(dbh = db) {
  const todayET = etDateString(new Date());
  const res = await dbh.raw(`
    WITH active_lawn AS (
      SELECT DISTINCT customer_id FROM scheduled_services
      WHERE status IN ('pending', 'confirmed') AND scheduled_date >= ?::date AND is_recurring = true AND service_type ILIKE '%lawn%'
    )
    SELECT c.id AS customer_id, TRIM(COALESCE(c.first_name, '') || ' ' || COALESCE(c.last_name, '')) AS customer_name,
           c.address_line1, c.city, ctp.grass_type, ctp.grass_type_source, ctp.active AS profile_active,
           pp.irrigation_home_changed_at, pp.irrigation_confirmed_fields,
           lp.s3_key AS latest_s3_key, lp.visit_date AS latest_visit_date
    FROM active_lawn al
    JOIN customers c ON c.id = al.customer_id AND c.deleted_at IS NULL
    LEFT JOIN customer_turf_profiles ctp ON ctp.customer_id = c.id
    LEFT JOIN property_preferences pp ON pp.customer_id = c.id
    LEFT JOIN LATERAL (
      SELECT p.s3_key, la.service_date AS visit_date FROM lawn_assessments la
      JOIN lawn_assessment_photos p ON p.assessment_id = la.id
      WHERE la.customer_id = c.id AND p.s3_key IS NOT NULL
        AND (pp.irrigation_home_changed_at IS NULL
          OR la.service_date >= (pp.irrigation_home_changed_at AT TIME ZONE 'America/New_York')::date)
        AND (la.property_id IS NULL OR EXISTS (
          SELECT 1 FROM customer_properties cp WHERE cp.id = la.property_id AND cp.customer_id = c.id AND cp.is_primary = true
        ))
      ORDER BY la.service_date DESC, p.created_at DESC LIMIT 1
    ) lp ON true
    ORDER BY c.last_name ASC, c.first_name ASC
  `, [todayET]);
  const rows = res.rows || [];
  const lawns = await Promise.all(rows.filter(needsGrassConfirmation).map(async (r) => ({
    customerId: r.customer_id,
    customerName: r.customer_name || 'Customer',
    address: [r.address_line1, r.city].filter(Boolean).join(', '),
    currentGrass: r.grass_type || null,
    grassSource: r.grass_type_source || 'default',
    confirmedAsOf: r.irrigation_home_changed_at ? new Date(r.irrigation_home_changed_at).toISOString() : null,
    latestVisitDate: dateOnlyString(r.latest_visit_date),
    latestPhotoUrl: r.latest_s3_key ? await PhotoService.getViewUrl(r.latest_s3_key, 3600).catch(() => null) : null,
  })));
  return { totalActiveLawns: rows.length, unconfirmedCount: lawns.length, lawns };
}

const stampMs = (v) => {
  if (!v) return null;
  const ms = new Date(v).getTime();
  return Number.isFinite(ms) ? ms : null;
};

function isFreshHomeStamp({ currentStampMs, hasConfirmedAsOf, confirmedAsOf }) {
  if (currentStampMs == null) return true;
  const renderedMs = stampMs(confirmedAsOf);
  return hasConfirmedAsOf && renderedMs === currentStampMs;
}

async function confirmLawnGrassType({ customerId, grassType, actorId, confirmedAsOf = null, hasConfirmedAsOf = false, dbh = db }) {
  if (!CONFIRMED_GRASS_TYPES.includes(grassType)) throw Object.assign(new Error(`grassType must be one of: ${CONFIRMED_GRASS_TYPES.join(', ')}`), { statusCode: 400 });
  const saved = await withTurfProfileFence(dbh, customerId, async (trx) => {
    const live = await trx('customers').where({ id: customerId }).whereNull('deleted_at').first('id');
    if (!live) return null;
    const prefsRow = await trx('property_preferences').where({ customer_id: customerId }).first('irrigation_home_changed_at');
    const currentStampMs = stampMs(prefsRow?.irrigation_home_changed_at);
    if (!isFreshHomeStamp({ currentStampMs, hasConfirmedAsOf, confirmedAsOf })) {
      throw Object.assign(new Error('Customer address changed since this list loaded. Refresh and confirm the new lawn.'), { statusCode: 409 });
    }
    const trackKey = resolveTrackKey(null, grassType);
    await trx('customer_turf_profiles')
      .insert({ customer_id: customerId, grass_type: grassType, track_key: trackKey, grass_type_source: GRASS_SOURCE.STAFF, active: true })
      .onConflict('customer_id')
      .merge({ grass_type: grassType, track_key: trackKey, grass_type_source: GRASS_SOURCE.STAFF, active: true, updated_at: new Date() });
    await confirmIrrigationFields(trx, customerId, [GRASS_CONFIRMED_FIELD]);
    return { customerId, grassType, trackKey, grassSource: GRASS_SOURCE.STAFF };
  });
  if (!saved) throw Object.assign(new Error('Customer not found'), { statusCode: 404 });
  await recordAuditEvent({
    action: 'field_ai.grass_type_confirmed', actor_type: 'admin', actor_id: actorId || null,
    resource_type: 'customer', resource_id: customerId, metadata: { grassType, grassSource: GRASS_SOURCE.STAFF },
  }).catch(() => {});
  return saved;
}

async function loadCloseUpStats(asOfDay, dbh) {
  const res = await dbh.raw(`
    SELECT COUNT(DISTINCT ss.id)::int AS total_visits,
           COUNT(DISTINCT ss.id) FILTER (
             WHERE p.zone = ANY(?) AND p.quality_gate_passed = true
               AND (
                 (COALESCE(p.capture_exif->>'digitalZoom', '') ~ ? AND (p.capture_exif->>'digitalZoom')::numeric <= 1.5
                   AND (COALESCE(p.capture_exif->>'focalLength35mm', '') = ''
                     OR (p.capture_exif->>'focalLength35mm' ~ ? AND (p.capture_exif->>'focalLength35mm')::numeric < 48)))
                 OR (COALESCE(p.capture_exif->>'digitalZoom', '') = ''
                   AND COALESCE(p.capture_exif->>'focalLength35mm', '') ~ ? AND (p.capture_exif->>'focalLength35mm')::numeric < 48)
               )
           )::int AS usable_visits,
           COUNT(DISTINCT ss.id) FILTER (
             WHERE p.zone = ANY(?) AND p.quality_gate_passed = true
               AND COALESCE(p.capture_exif->>'digitalZoom', '') = ''
               AND COALESCE(p.capture_exif->>'focalLength35mm', '') = ''
           )::int AS unmeasured_visits
    FROM scheduled_services ss
    LEFT JOIN service_records sr ON sr.scheduled_service_id = ss.id
    LEFT JOIN lawn_assessments la ON (la.service_id = ss.id OR (sr.id IS NOT NULL AND la.service_record_id = sr.id))
    LEFT JOIN lawn_assessment_photos p ON p.assessment_id = la.id
    WHERE ss.status = 'completed' AND ss.service_type ILIKE '%lawn%'
      AND ss.scheduled_date >= (?::date - INTERVAL '29 days') AND ss.scheduled_date <= ?::date
  `, [CLOSEUP_ZONES, NUMERIC_RE_SQL, NUMERIC_RE_SQL, NUMERIC_RE_SQL, CLOSEUP_ZONES, asOfDay, asOfDay]);
  const row = res.rows?.[0] || {};
  const total = Number(row.total_visits) || 0;
  const usable = Number(row.usable_visits) || 0;
  const unmeasured = Number(row.unmeasured_visits) || 0;
  return { usableVisits: usable, unmeasuredVisits: unmeasured, totalVisits: total, ratePct: total ? Math.round((usable / total) * 100) : 0, targetPct: 70 };
}

async function loadCallbackAndTsStats(asOfDay, dbh) {
  const [cbRes, tsRes] = await Promise.all([
    dbh.raw(`
      SELECT COUNT(DISTINCT ss.id)::int AS cnt FROM scheduled_services ss
      LEFT JOIN service_records sr ON sr.scheduled_service_id = ss.id
      WHERE ss.status = 'completed' AND ss.service_type ILIKE '%lawn%'
        AND ss.scheduled_date >= (?::date - INTERVAL '89 days') AND ss.scheduled_date <= ?::date
        AND COALESCE(ss.estimated_price, 0) = 0
        AND (COALESCE(ss.is_callback, false) = true OR COALESCE(sr.is_callback, false) = true OR ss.service_type ILIKE '%re-service%')
    `, [asOfDay, asOfDay]),
    dbh.raw(`
      SELECT COUNT(*)::int AS total_ts,
             COUNT(*) FILTER (WHERE EXISTS (
               SELECT 1 FROM service_records sr JOIN service_products sp ON sp.service_record_id = sr.id
               WHERE sr.scheduled_service_id = ss.id
             ))::int AS logged_ts
      FROM scheduled_services ss
      WHERE ss.scheduled_date >= (?::date - INTERVAL '89 days') AND ss.scheduled_date <= ?::date
        AND ss.status = 'completed' AND ss.service_type ILIKE '%tree%' AND ss.service_type ILIKE '%shrub%'
    `, [asOfDay, asOfDay]),
  ]);
  const ts = tsRes.rows?.[0] || {};
  return { freeLawnCallbacks90d: Number(cbRes.rows?.[0]?.cnt) || 0, treeShrubLogged90d: Number(ts.logged_ts) || 0, treeShrubTotal90d: Number(ts.total_ts) || 0 };
}

async function resolveTargetTech(technicianId, dbh) {
  const res = technicianId
    ? await dbh.raw(`SELECT id, name FROM technicians WHERE id = ? AND LOWER(COALESCE(role, '')) = 'technician' LIMIT 1`, [technicianId])
    : await dbh.raw(`SELECT id, name FROM technicians WHERE LOWER(COALESCE(role, '')) = 'technician' AND COALESCE(employment_status, 'active') = 'active' ORDER BY created_at ASC LIMIT 1`);
  return res.rows?.[0] || null;
}

function mondayOfWeek(ymd) {
  const weekday = dateOnlyWeekday(ymd);
  const diff = weekday == null ? 0 : (weekday + 6) % 7;
  return addDateOnlyDays(ymd, -diff) || ymd;
}

async function loadMattStatsAndSpotCheck(asOfDay, technicianId, dbh) {
  const tech = await resolveTargetTech(technicianId, dbh);
  const weekStart = mondayOfWeek(asOfDay);
  const [paidStops, flagsRes, spotRes] = await Promise.all([
    tech ? paidStopsForWindow(dbh, weekStart, asOfDay, { technicianId: tech.id }) : Promise.resolve(0),
    dbh.raw(`
      SELECT COUNT(DISTINCT COALESCE(metadata->>'flagId', id::text))::int AS cnt FROM audit_log
      WHERE action = 'tech_saw_something_flagged'
        AND (created_at AT TIME ZONE 'America/New_York')::date >= (?::date - INTERVAL '6 days')
        AND (created_at AT TIME ZONE 'America/New_York')::date <= ?::date
    `, [asOfDay, asOfDay]),
    tech && asOfDay <= MATT_SPOT_CHECK_END_DATE ? dbh.raw(`
      SELECT ss.id AS service_id, ss.service_type, TRIM(COALESCE(c.first_name, '') || ' ' || COALESCE(c.last_name, '')) AS customer_name,
             EXISTS (
               SELECT 1 FROM service_records sr JOIN service_products sp ON sp.service_record_id = sr.id
               JOIN products_catalog pc ON pc.id = sp.product_id
               WHERE sr.scheduled_service_id = ss.id
                 AND (ss.service_type ILIKE '%lawn%' OR (ss.service_type ILIKE '%tree%' AND ss.service_type ILIKE '%shrub%'))
                 AND (LOWER(COALESCE(pc.category, '')) = 'fungicide'
                   OR (LOWER(COALESCE(pc.category, '')) = 'insecticide' AND LOWER(COALESCE(sp.application_method, '')) = 'spot_treatment'))
             ) AS used_curative,
             (ss.service_type ILIKE '%lawn%' AND NOT EXISTS (
               SELECT 1 FROM lawn_assessments la JOIN lawn_assessment_photos p ON p.assessment_id = la.id
               LEFT JOIN service_records sr2 ON sr2.id = la.service_record_id
               WHERE la.service_id = ss.id OR sr2.scheduled_service_id = ss.id
             )) AS missing_photos
      FROM scheduled_services ss JOIN customers c ON c.id = ss.customer_id
      WHERE ss.scheduled_date = ?::date AND ss.status = 'completed' AND ss.technician_id = ?
      ORDER BY used_curative DESC, missing_photos DESC, ss.updated_at DESC LIMIT 3
    `, [asOfDay, tech.id]) : Promise.resolve({ rows: [] }),
  ]);
  const stops = (spotRes.rows || []).filter((r) => r.used_curative || r.missing_photos).map((r) => ({
    serviceId: r.service_id, customerName: r.customer_name || 'Customer', techName: tech?.name || 'Technician', serviceType: r.service_type,
    reasons: [r.used_curative ? 'Fungicide or spot insecticide applied' : null, r.missing_photos ? 'Lawn photos skipped or missing' : null].filter(Boolean),
  }));
  return {
    targetTechnician: tech ? { id: tech.id, name: tech.name } : null,
    mattPaidStopsThisWeek: Number(paidStops) || 0,
    mattTargetStopsPerWeek: 48,
    techFlags7d: Number(flagsRes.rows?.[0]?.cnt) || 0,
    mattEveningSpotCheck: { active: asOfDay <= MATT_SPOT_CHECK_END_DATE, endsOn: MATT_SPOT_CHECK_END_DATE, asOfDate: asOfDay, stops },
  };
}

async function getWeeklyScoreboard({ asOfDate, technicianId, dbh = db } = {}) {
  const asOfDay = validDateOnly(String(asOfDate || '')) ? String(asOfDate) : etDateString(new Date());
  const [closeUp, cbTs, matt] = await Promise.all([loadCloseUpStats(asOfDay, dbh), loadCallbackAndTsStats(asOfDay, dbh), loadMattStatsAndSpotCheck(asOfDay, technicianId, dbh)]);
  return { asOfDate: asOfDay, closeUp, ...cbTs, ...matt };
}

module.exports = {
  CONFIRMED_GRASS_TYPES, MATT_SPOT_CHECK_END_DATE, SAW_SOMETHING_TAGS, NUMERIC_RE_SQL,
  parseAndUploadFlagPhoto, resolveFlagPhotoViewUrl, listUnconfirmedGrassLawns, confirmLawnGrassType, getWeeklyScoreboard,
};
