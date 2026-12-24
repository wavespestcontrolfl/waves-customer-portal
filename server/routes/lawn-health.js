/**
 * Customer-Facing Lawn Health Routes
 *
 * Returns the latest lawn visit, photos with signed S3 URLs, the photo
 * slider, and AI recommendations from the Knowledge Bridge (Claudeopedia +
 * Agronomic Wiki). No score, rating or score trend (owner 2026-12-22).
 */

const express = require('express');
const router = express.Router();
const db = require('../models/db');
const { authenticate } = require('../middleware/auth');
const { getLatestTurfHeight, getTurfHeightTrend } = require('../services/turf-height-service');
const { buildMowingHeightContext } = require('../services/service-report/turf-height');
const logger = require('../services/logger');
const { preferredPhotoS3Key } = require('../services/lawn-photo-progression');
const { loadLawnSlider, photoVisits } = require('../services/progress-slider');
const { labelPicksFromStored, pickedReportLabel } = require('../services/lawn-photo-shots');
const { resolvePropertyCoordinates } = require('../services/property-coordinates');
const { withoutScoreText } = require('../services/service-report/report-without-scores');

const CARD_PRIORITY_RANK = { high: 1, medium: 2, low: 3 };

let PhotoService;
try { PhotoService = require('../services/photos'); } catch { PhotoService = null; }

router.use(authenticate);

// GATE_LAWN_PHOTO_LABEL_PICK: the customer wording the technician chose for each photo of an assessment, stored beside
// it at capture (lawn_assessments.photos[photo_order].labelKey). Returns a function from a photo row to the wording, or
// null. Gate off = never reads the stored picks, so no `labelPicked` key is added and the payload is unchanged.
function pickedLabelReader(assessment) {
  const gates = require('../config/feature-gates');
  if (!(typeof gates.lawnPhotoLabelPickLive === 'function' && gates.lawnPhotoLabelPickLive())) return () => null;
  const picks = labelPicksFromStored(assessment?.photos);
  return (photo) => pickedReportLabel(picks[Number(photo.photo_order)]);
}

// =========================================================================
// Helpers: the photo slider (same photos as the report's), and a signed URL for a photo record
// =========================================================================
async function loadPortalSlider(latest, { customerId, propertyHistoryEnabled }) {
  try {
    const gates = require('../config/feature-gates');
    return await loadLawnSlider({
      visits: await photoVisits(latest, { propertyHistoryEnabled, knex: db }),
      knex: db,
      signUrl: signedUrl,
      endAtNewestPhoto: true,
      lightMatchLive: gates.lawnPhotoLightMatchLive(),
      readVisitLights: async (ids) => (gates.gateEnvValue('GATE_LAWN_VISIT_ASSESSMENT')
        ? require('../services/lawn-lighting').loadVisitLights(db, ids, { customerId }) : new Map()),
    });
  } catch { return null; /* the card renders without the slider */ }
}

async function signedUrl(s3Key) {
  if (!s3Key || !PhotoService || s3Key.startsWith('pending/')) return null;
  try {
    return await PhotoService.getViewUrl(s3Key, PhotoService.CUSTOMER_DWELL_TTL_SECONDS);
  } catch {
    return null;
  }
}

const { hasCustomerLawnCare } = require('../services/lawn-health-shared');

// One visit as the customer sees it. Saved text can quote a score; those sentences are left out.
function visitSummary(row) {
  return {
    assessmentId: row.id,
    assessmentDate: row.visit_date || row.service_date,
    season: row.season,
    observations: withoutScoreText(row.observations),
    aiSummary: withoutScoreText(row.ai_summary) || null,
    recommendations: withoutScoreText(safeJsonParse(row.recommendations)),
  };
}

function safeJsonParse(val) {
  if (!val) return null;
  if (typeof val === 'object') return val;
  try { return JSON.parse(val); } catch { return null; }
}

function photoAssessmentLookupCriteria(customerId, assessmentId) {
  return {
    id: assessmentId,
    customer_id: customerId,
    confirmed_by_tech: true,
  };
}

// App property scope (PR 4): the SESSION's selected saved property is the
// house whose lawn the dashboard and history describe — handed to the
// per-property history reader (#4039) and echoed as `propertyScope` so the
// client can drop a read served under another house than it shows. Resolved
// ONLY while GATE_LAWN_PROPERTY_HISTORY is on: with it off the reads are
// customer-wide (no extra property reads, no echo — never dressed as the
// selected house's). No selection / single home = the reader's own default.
async function lawnSessionScope(req, propertyHistoryEnabled) {
  const { isContactIdentity } = require('../services/contact-capabilities');
  const isContact = isContactIdentity(req);
  if (!propertyHistoryEnabled && !isContact) {
    return { sessionPropertyId: undefined, scopeEcho: {}, usePropertyHistory: false, closed: false };
  }
  const { sessionRecordScope, scopeEchoForRequest } = require('../services/contact-session-projection');
  const scope = await sessionRecordScope(req);
  const scoped = Boolean(scope?.scoped);
  const propertyId = scope?.enabled && scoped && scope.property ? scope.property.id : undefined;
  const closed = Boolean(isContact && scoped && (scope.closed || !propertyId));
  return {
    sessionPropertyId: propertyId,
    scopeEcho: scope?.enabled ? { propertyScope: scopeEchoForRequest(req, scope) } : {},
    usePropertyHistory: Boolean(propertyHistoryEnabled || (isContact && scoped)),
    closed,
  };
}

async function loadScopedLawnDashboardData(req, customerId) {
  const propertyHistoryEnabled = require('../config/feature-gates').gateEnvValue('GATE_LAWN_PROPERTY_HISTORY');
  const { sessionPropertyId, scopeEcho, usePropertyHistory, closed } = await lawnSessionScope(req, propertyHistoryEnabled);
  const historyReader = usePropertyHistory ? require('../services/lawn-assessment-history') : null;
  let eligibleVisitIds;
  if (historyReader) {
    eligibleVisitIds = closed
      ? []
      : await historyReader.eligibleVisitIds(await historyReader.visitEligibility({ customerId, propertyId: sessionPropertyId }, db), db);
  }
  let assessments = [];
  if (!closed) {
    assessments = usePropertyHistory
      ? (await historyReader.latestForCustomer(customerId, { propertyId: sessionPropertyId }, db)).map((row) => ({ ...row, service_date: row.visit_date }))
      : await db('lawn_assessments').where({ customer_id: customerId, confirmed_by_tech: true }).orderBy('service_date', 'asc');
  }
  return { usePropertyHistory, sessionPropertyId, scopeEcho, closed, eligibleVisitIds, assessments };
}

async function contactAssessmentPermitted(req, customerId, assessmentId) {
  const { isContactIdentity } = require('../services/contact-capabilities');
  if (!isContactIdentity(req)) return true;
  const { contactRecordScope } = require('../services/contact-session-projection');
  const scope = await contactRecordScope(req);
  if (!scope || !scope.scoped) return true;
  if (scope.closed || !scope.property?.id) return false;
  const historyReader = require('../services/lawn-assessment-history');
  const allowed = await historyReader.latestForCustomer(customerId, { propertyId: scope.property.id }, db);
  return allowed.some((row) => String(row.id) === String(assessmentId));
}

// =========================================================================
// GET /api/lawn-health/:customerId — Full lawn health dashboard data
// =========================================================================
router.get('/:customerId', async (req, res, next) => {
  try {
    const { customerId } = req.params;

    if (customerId !== req.customerId) {
      return res.status(403).json({ error: 'Forbidden' });
    }

    const { usePropertyHistory, sessionPropertyId, scopeEcho, closed, eligibleVisitIds, assessments } = await loadScopedLawnDashboardData(req, customerId);

    // Mowing height-of-cut (independent of a vision assessment) — latest reading
    // + trend for the card. Fail-soft helpers → null when none / feature off.
    const mowingHeight = buildMowingHeightContext(
      await getLatestTurfHeight(customerId, db, { eligibleVisitIds }),
      await getTurfHeightTrend(customerId, 12, db, null, { eligibleVisitIds }),
    );

    if (!assessments.length) {
      // Under a session property the pending probe is that house's too — a
      // customer-wide probe would answer another house's draft/program under
      // an echo that vouches for the shown house.
      const pending = closed
        ? []
        : await db('lawn_assessments')
          .where({ customer_id: customerId, ...(sessionPropertyId ? { property_id: sessionPropertyId } : {}) })
          .orderBy('service_date', 'asc');

      return res.json({
        ...scopeEcho,
        hasLawnCare: pending.length > 0 || await hasCustomerLawnCare(customerId),
        hasPendingAssessment: pending.length > 0 && !pending[0].confirmed_by_tech,
        scores: null,
        initialScores: null,
        latestVisit: null,
        photos: [],
        progressSlider: null,
        mowingHeight,
      });
    }

    const latest = assessments[assessments.length - 1];

    // Get photos for the latest assessment (customer-visible only)
    const latestPhotos = await db('lawn_assessment_photos')
      .where({ assessment_id: latest.id, customer_visible: true })
      .orderByRaw('is_best_photo DESC, quality_score DESC, photo_order ASC')
      .limit(5);

    // Sign photo URLs
    const pickedLabelFor = pickedLabelReader(latest);
    const photosWithUrls = await Promise.all(
      latestPhotos.map(async (p) => ({
        id: p.id,
        url: await signedUrl(preferredPhotoS3Key(p)),
        type: p.photo_type,
        zone: p.zone,
        ...(pickedLabelFor(p) ? { labelPicked: pickedLabelFor(p) } : {}),
        isBest: p.is_best_photo,
        takenAt: p.taken_at,
      }))
    );

    // Seasonal context from FAWN weather
    let seasonalContext = null;
    try {
      const FawnWeather = require('../services/fawn-weather');
      const month = new Date().getMonth() + 1;
      const weather = {
        fawn_temp_f: latest.fawn_temp_f,
        fawn_humidity_pct: latest.fawn_humidity_pct,
        fawn_rainfall_7d: latest.fawn_rainfall_7d,
        fawn_soil_temp_f: latest.fawn_soil_temp_f,
      };
      // Use assessment weather if available, otherwise fetch current
      if (!weather.fawn_temp_f) {
        const coordinates = await resolvePropertyCoordinates(customerId, sessionPropertyId ?? latest.property_id);
        if (coordinates) Object.assign(weather, await FawnWeather.getCurrent(coordinates));
      }
      seasonalContext = FawnWeather.getSeasonalContext(month, weather);
      seasonalContext.pressureSignals = FawnWeather.getPressureSignals(month);
    } catch { /* ignore */ }

    const { recommendations, ...latestVisit } = visitSummary(latest);
    res.json({
      ...scopeEcho,
      hasLawnCare: true,
      // Always null: an app still open from before this change shows its "no assessment yet" state, not zeros.
      scores: null,
      initialScores: null,
      latestVisit,
      photos: photosWithUrls,
      progressSlider: await loadPortalSlider(latest, { customerId, propertyHistoryEnabled: usePropertyHistory }),
      recommendations,
      seasonalContext,
      mowingHeight,
    });
  } catch (err) {
    next(err);
  }
});

// =========================================================================
// GET /api/lawn-health/:customerId/history — All assessments with photos
// =========================================================================
router.get('/:customerId/history', async (req, res, next) => {
  try {
    const { customerId } = req.params;

    if (customerId !== req.customerId) {
      return res.status(403).json({ error: 'Forbidden' });
    }

    const propertyHistoryEnabled = require('../config/feature-gates').gateEnvValue('GATE_LAWN_PROPERTY_HISTORY');
    const { sessionPropertyId: historyPropertyId, scopeEcho: historyEcho, usePropertyHistory, closed } = await lawnSessionScope(req, propertyHistoryEnabled);
    const assessments = closed
      ? []
      : usePropertyHistory
        ? await require('../services/lawn-assessment-history').latestForCustomer(customerId, { propertyId: historyPropertyId }, db)
        : await db('lawn_assessments')
          .where({ customer_id: customerId, confirmed_by_tech: true })
          .orderBy('service_date', 'asc');

    // Get best photo for each assessment
    const assessmentIds = assessments.map(a => a.id);
    const bestPhotos = assessmentIds.length
      ? await db('lawn_assessment_photos')
          .whereIn('assessment_id', assessmentIds)
          .where({ is_best_photo: true, customer_visible: true })
      : [];

    const photoMap = {};
    for (const p of bestPhotos) {
      photoMap[p.assessment_id] = p;
    }

    const history = await Promise.all(
      assessments.map(async (a) => {
        const photo = photoMap[a.id];
        return {
          ...visitSummary(a),
          photoUrl: photo ? await signedUrl(preferredPhotoS3Key(photo)) : null,
          isBaseline: a.is_baseline,
        };
      })
    );

    res.json({ ...historyEcho, history });
  } catch (err) {
    next(err);
  }
});

// =========================================================================
// GET /api/lawn-health/:customerId/photos/:assessmentId — All photos for one visit
// =========================================================================
router.get('/:customerId/photos/:assessmentId', async (req, res, next) => {
  try {
    const { customerId, assessmentId } = req.params;

    if (customerId !== req.customerId) {
      return res.status(403).json({ error: 'Forbidden' });
    }

    if (!(await contactAssessmentPermitted(req, customerId, assessmentId))) {
      return res.status(404).json({ error: 'Assessment not found' });
    }

    const assessment = await db('lawn_assessments')
      .where(photoAssessmentLookupCriteria(customerId, assessmentId))
      .first();

    if (!assessment) {
      return res.status(404).json({ error: 'Assessment not found' });
    }

    const photos = await db('lawn_assessment_photos')
      .where({ assessment_id: assessmentId, customer_visible: true })
      .orderByRaw('is_best_photo DESC, photo_order ASC');

    const pickedLabelFor = pickedLabelReader(assessment);
    const photosWithUrls = await Promise.all(
      photos.map(async (p) => ({
        id: p.id,
        url: await signedUrl(preferredPhotoS3Key(p)),
        type: p.photo_type,
        zone: p.zone,
        ...(pickedLabelFor(p) ? { labelPicked: pickedLabelFor(p) } : {}),
        isBest: p.is_best_photo,
        observations: withoutScoreText(p.observations),
        takenAt: p.taken_at,
      }))
    );

    res.json({
      assessment: visitSummary(assessment),
      photos: photosWithUrls,
    });
  } catch (err) {
    next(err);
  }
});

router._test = {
  photoAssessmentLookupCriteria,
};

module.exports = router;
