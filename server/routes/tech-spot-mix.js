/**
 * Dark Wave 1 AI Spot-Treatment Mix routes (/api/tech/spot-mix).
 * Gated behind GATE_FIELD_AI_SPOT_MIX (dark by default = 404, $0 spend).
 *
 * - POST /evaluate                 (tech own visit or admin; Lawn visits only in Wave 1)
 * - POST /verify-shadow/:serviceId (admin only; records owner verification for 20-stop shadow graduation)
 *
 * Resolves close-up photo usability, EXIF zoom, candidate products, premises-scoped grass profile,
 * mixed-grass rules, and property annual limits strictly from server records. Truck-specific stock
 * and planned-tank pair compatibility remain fail-closed (advisory only) until Wave 2 per-truck ledgers ship.
 */
const express = require('express');
const router = express.Router();
const db = require('../models/db');
const { adminAuthenticate, requireAdmin, requireTechOrAdmin } = require('../middleware/admin-auth');
const featureGates = require('../config/feature-gates');
const { recordAuditEvent } = require('../services/audit-log');
const { grassConfirmedAfterMove } = require('../services/irrigation-schedule-confirmation');
const { activeGrassProductRules, loadVisitGrassProfile } = require('../services/lawn-product-grass-warnings');
const { profilePropertyScope } = require('../services/lawn-bermuda-removal');
const applicationLimits = require('../services/application-limits');
const { SIGNED_SPOT_ALLOWLIST, isCurbZoomExif, evaluateSpotMixPlan } = require('../services/field-ai-spot-mix');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CLOSEUP_ZONES = new Set(['trouble', 'close_up', 'blade_crown']);
const FUNGAL_ACTIVE_RE = /moderate|severe|high|active|present|patch|spot|blight|rot/i;

router.use(adminAuthenticate);

function parseJsonSafe(raw) {
  if (!raw) return null;
  if (typeof raw === 'object') return raw;
  try { return JSON.parse(raw); } catch { return null; }
}

async function countVerifiedShadowStops() {
  const row = await db('audit_log')
    .where({ action: 'field_ai.spot_mix_shadow_verified' })
    .whereRaw("metadata->>'verified' = 'true'")
    .countDistinct('resource_id as cnt')
    .first()
    .catch(() => null);
  return Number(row?.cnt) || 0;
}

function isLawnVisit(serviceType) {
  const raw = String(serviceType || '');
  return /lawn/i.test(raw) && !/tree.*shrub/i.test(raw);
}

function hasMeasuredNonZoomExif(exif) {
  if (!exif || typeof exif !== 'object') return false;
  const hasZoom = exif.digitalZoom != null && Number.isFinite(Number(exif.digitalZoom));
  const hasFl35 = exif.focalLength35mm != null && Number.isFinite(Number(exif.focalLength35mm));
  return (hasZoom || hasFl35) && !isCurbZoomExif(exif);
}

function hasActiveFungalSignal(val) {
  if (val == null || val === '') return false;
  const num = Number(val);
  if (Number.isFinite(num)) return num >= 20;
  return FUNGAL_ACTIVE_RE.test(String(val));
}

function candidatesFromPhotoEvidence(photos) {
  // Structured photo measurements only — never regex-parse free-text observations where negations ("no weeds") false-positive.
  const keys = new Set();
  for (const p of photos || []) {
    if (p.quality_gate_passed !== true) continue;
    if (Number(p.weed_coverage) >= 15) keys.add('celsius_wg');
    if (hasActiveFungalSignal(p.fungal_activity)) keys.add('velista');
  }
  return [...keys].map((key) => ({ key }));
}

async function loadVisitEvidence(visit) {
  const assessment = await db('lawn_assessments as la')
    .leftJoin('service_records as sr', 'sr.id', 'la.service_record_id')
    .where((qb) => qb.where('la.service_id', visit.id).orWhere('sr.scheduled_service_id', visit.id))
    .orderBy('la.created_at', 'desc')
    .first('la.id');
  if (!assessment) return { hasUsableCloseUp: false, closeUpExif: null, candidates: [] };
  const photos = await db('lawn_assessment_photos')
    .where({ assessment_id: assessment.id })
    .select('zone', 'quality_gate_passed', 'capture_exif', 'weed_coverage', 'fungal_activity');
  const usablePhoto = (photos || []).find((p) => {
    if (!CLOSEUP_ZONES.has(String(p.zone || '').toLowerCase()) || p.quality_gate_passed !== true) return false;
    return hasMeasuredNonZoomExif(parseJsonSafe(p.capture_exif));
  });
  return {
    hasUsableCloseUp: Boolean(usablePhoto),
    closeUpExif: usablePhoto ? parseJsonSafe(usablePhoto.capture_exif) : null,
    candidates: candidatesFromPhotoEvidence(photos),
  };
}

function matchAllowlistKey(catalogName) {
  const lower = String(catalogName || '').toLowerCase();
  for (const [key, spec] of Object.entries(SIGNED_SPOT_ALLOWLIST)) {
    const token = spec.name.toLowerCase().split('(')[0].trim();
    if (lower.includes(token) || lower.includes(key.replace(/_/g, ' '))) return key;
  }
  return null;
}

function ruleMatchesProduct(rule, productName) {
  if (!rule?.pattern) return false;
  try {
    const re = rule.pattern instanceof RegExp ? rule.pattern : new RegExp(String(rule.pattern), 'i');
    return re.test(productName);
  } catch {
    return false;
  }
}

function computeGrassBlockedPairs(grassProfile, candidates) {
  const { rules = [] } = activeGrassProductRules(grassProfile) || {};
  const pairs = [];
  for (const c of candidates) {
    const spec = SIGNED_SPOT_ALLOWLIST[c.key];
    if (!spec) continue;
    const hit = rules.find((r) => ruleMatchesProduct(r, spec.name));
    if (hit) pairs.push({ productKey: c.key, verdict: 'never', reason: hit.message || 'Blocked by grass safety rules.' });
  }
  return pairs;
}

function buildCatalogIdMap(rows) {
  const map = new Map();
  for (const row of rows || []) {
    const key = matchAllowlistKey(row.name);
    if (key) map.set(key, row.id);
  }
  return map;
}

async function loadCatalogAndLimits(visit, candidates, visitDate) {
  const limitBlockedReasons = new Map();
  try {
    const catalogIdByKey = buildCatalogIdMap(await db('products_catalog').where({ active: true }).select('id', 'name'));
    const lawnReads = new Map();
    for (const c of candidates) {
      const productId = catalogIdByKey.get(c.key);
      const spec = SIGNED_SPOT_ALLOWLIST[c.key];
      if (!productId || !spec) continue;
      const check = await applicationLimits.checkLimits(visit.customer_id, productId, visitDate, db, {
        propertyId: visit.property_id || null,
        excludeScheduledServiceId: visit.id,
        proposed: { ratePer1000: spec.ratePer1k, unit: spec.rateUnit },
        lawnReads,
      });
      if (check?.allowed === false || check?.blocks?.length) {
        limitBlockedReasons.set(c.key, check.blocks?.[0]?.message || 'Blocked by annual property application limit.');
      }
    }
    return { protocolCheckAvailable: true, limitBlockedReasons };
  } catch {
    return { protocolCheckAvailable: false, limitBlockedReasons };
  }
}

function isStaffVerifiedTurf(turfRow, prefsRow, grassType) {
  if (!turfRow || turfRow.grass_type !== grassType) return false;
  const source = String(turfRow.grass_type_source || '').toLowerCase();
  return (source === 'staff' || source === 'admin') && grassConfirmedAfterMove(prefsRow || {});
}

async function resolvePremisesGrass(visit) {
  const profile = await loadVisitGrassProfile(visit, db);
  if (!profile?.grassType || profile.grassType === 'unknown') return { grassType: null, otherGrasses: [], grassConfirmed: false };
  const otherGrasses = profile.otherGrasses || [];
  const propScope = await profilePropertyScope(db, visit.customer_id, visit.property_id || null, false);
  if (!(propScope?.ok === true || (propScope?.count === 0 && !visit.property_id))) {
    return { grassType: profile.grassType, otherGrasses, grassConfirmed: false };
  }
  const [turfRow, prefsRow] = await Promise.all([
    db('customer_turf_profiles').where({ customer_id: visit.customer_id, active: true }).first('grass_type', 'grass_type_source'),
    db('property_preferences').where({ customer_id: visit.customer_id }).first('irrigation_home_changed_at', 'irrigation_confirmed_fields'),
  ]);
  return { grassType: profile.grassType, otherGrasses, grassConfirmed: isStaffVerifiedTurf(turfRow, prefsRow, profile.grassType) };
}

async function loadAuthorizedVisit(req, serviceId) {
  if (!UUID_RE.test(serviceId)) return { status: 400, error: 'Invalid serviceId' };
  const visit = await db('scheduled_services')
    .where({ id: serviceId })
    .first(
      'id', 'customer_id', 'property_id', 'technician_id', 'service_type', 'scheduled_date',
      'service_address_line1', 'service_address_line2', 'service_address_city', 'service_address_zip', 'source_estimate_id',
    );
  if (!visit) return { status: 404, error: 'Visit not found' };
  if (req.techRole === 'technician' && String(visit.technician_id || '') !== String(req.technicianId || '')) {
    return { status: 403, error: 'Visit is assigned to another technician' };
  }
  if (!isLawnVisit(visit.service_type)) {
    return { status: 400, error: 'Spot-treatment governor evaluates Lawn visits only in Wave 1' };
  }
  return { visit };
}

function visitMonthFrom(rawDate) {
  const d = rawDate ? new Date(rawDate) : new Date();
  return Number.isNaN(d.getTime()) ? new Date().getMonth() + 1 : d.getUTCMonth() + 1;
}

router.post('/evaluate', requireTechOrAdmin, async (req, res, next) => {
  try {
    if (!featureGates.fieldAiSpotMixLive()) return res.status(404).json({ enabled: false });
    const body = req.body || {};
    const { visit, status, error } = await loadAuthorizedVisit(req, String(body.serviceId || '').trim());
    if (error) return res.status(status).json({ error });

    const [shadowCount, evidence, premisesGrass] = await Promise.all([
      countVerifiedShadowStops(), loadVisitEvidence(visit), resolvePremisesGrass(visit),
    ]);
    const visitDate = visit.scheduled_date ? new Date(visit.scheduled_date) : new Date();
    const { protocolCheckAvailable, limitBlockedReasons } = await loadCatalogAndLimits(visit, evidence.candidates, visitDate);
    const blockedMixPairs = computeGrassBlockedPairs(premisesGrass, evidence.candidates);
    const plan = evaluateSpotMixPlan({
      serviceLine: 'lawn',
      grassType: premisesGrass.grassType,
      grassConfirmed: premisesGrass.grassConfirmed,
      visitMonth: visitMonthFrom(visit.scheduled_date),
      hasUsableCloseUp: evidence.hasUsableCloseUp,
      closeUpExif: evidence.closeUpExif,
      verifiedShadowCount: shadowCount,
      candidates: evidence.candidates,
      // Per-truck stock and planned-tank pair compatibility stay fail-closed (advisory only) until Wave 2 per-truck ledgers ship.
      stockCheckAvailable: false,
      inStockKeys: null,
      mixCheckAvailable: false,
      blockedMixPairs,
      protocolCheckAvailable,
      limitBlockedReasons,
      handChecksConfirmed: body.handChecksConfirmed && typeof body.handChecksConfirmed === 'object' ? body.handChecksConfirmed : {},
    });

    await recordAuditEvent({
      action: 'field_ai.spot_mix_evaluated',
      actor_type: req.techRole === 'technician' ? 'technician' : 'admin',
      actor_id: req.technicianId || req.adminUser?.id || null,
      resource_type: 'scheduled_service',
      resource_id: visit.id,
      metadata: { mode: plan.mode, failClosed: plan.failClosed, spotCount: plan.spotAdditions.length, advisoryCount: plan.advisories.length, baseFertilizerLocked: plan.baseFertilizerLocked },
    }).catch(() => {});

    return res.json({ ok: true, enabled: true, ...plan });
  } catch (err) {
    return next(err);
  }
});

router.post('/verify-shadow/:serviceId', requireAdmin, async (req, res, next) => {
  try {
    if (!featureGates.fieldAiSpotMixLive()) return res.status(404).json({ enabled: false });
    const serviceId = String(req.params.serviceId || '').trim();
    if (!UUID_RE.test(serviceId)) return res.status(400).json({ error: 'Invalid serviceId' });
    const evalRow = await db('audit_log')
      .where({ action: 'field_ai.spot_mix_evaluated', resource_id: serviceId })
      .orderBy('created_at', 'desc')
      .first('id');
    if (!evalRow) return res.status(404).json({ error: 'No recorded spot-mix evaluation found for this visit' });
    await recordAuditEvent({
      action: 'field_ai.spot_mix_shadow_verified',
      actor_type: 'admin',
      actor_id: req.adminUser?.id || req.technicianId || null,
      resource_type: 'scheduled_service',
      resource_id: serviceId,
      metadata: { verified: true, serviceId, evaluationAuditId: evalRow.id },
      critical: true,
    });
    const verifiedShadowCount = await countVerifiedShadowStops();
    return res.json({ ok: true, serviceId, verifiedShadowCount });
  } catch (err) {
    return next(err);
  }
});

module.exports = router;
