/**
 * Customer-Facing Lawn Health Routes
 *
 * Returns lawn assessment scores, photos with signed S3 URLs,
 * before/after comparisons, trend history, and AI recommendations
 * from the Knowledge Bridge (Claudeopedia + Agronomic Wiki).
 */

const express = require('express');
const router = express.Router();
const db = require('../models/db');
const { authenticate } = require('../middleware/auth');
const { getLatestTurfHeight, getTurfHeightTrend } = require('../services/turf-height-service');
const { buildMowingHeightContext } = require('../services/service-report/turf-height');
const logger = require('../services/logger');
const { pairBeforeAfterPhotos } = require('../services/lawn-visit-input');
const { preferredPhotoS3Key, buildProgressionFrames } = require('../services/lawn-photo-progression');
const { labelPicksFromStored, pickedReportLabel } = require('../services/lawn-photo-shots');
const { resolvePropertyCoordinates } = require('../services/property-coordinates');

const CARD_PRIORITY_RANK = { high: 1, medium: 2, low: 3 };

let PhotoService;
try { PhotoService = require('../services/photos'); } catch { PhotoService = null; }

let LawnIntel;
try { LawnIntel = require('../services/lawn-intelligence'); } catch { LawnIntel = null; }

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
// Helper: generate signed URL for a photo record
// =========================================================================
async function attachPortalProgression(beforeAfter, { assessments, latest, customerId, calcOverall }) {
  try {
    const gatesMod = require('../config/feature-gates');
    const lightMatchLive = Boolean(gatesMod.lawnPhotoLightMatchLive());
    const ids = assessments.map((a) => a.id);
    const allVis = await db('lawn_assessment_photos')
      .whereIn('assessment_id', ids)
      .where({ customer_visible: true })
      .orderByRaw('is_best_photo DESC, quality_score DESC, photo_order ASC');
    const byAssess = new Map();
    for (const p of allVis) {
      const k = String(p.assessment_id);
      if (!byAssess.has(k)) byAssess.set(k, []);
      byAssess.get(k).push(p);
    }
    const visitAssessOn = Boolean(gatesMod.gateEnvValue('GATE_LAWN_VISIT_ASSESSMENT'));
    const lights = visitAssessOn
      ? await require('../services/lawn-lighting').loadVisitLights(db, ids, { customerId }).catch(() => new Map())
      : new Map();
    const prog = await buildProgressionFrames({
      historyRows: assessments,
      photosByAssessment: byAssess,
      lightsByAssessment: lights,
      currentAssessment: latest,
      scoreOf: calcOverall,
      dateOf: (a) => a.service_date,
      signUrl: signedUrl,
      lightMatchLive,
    });
    if (prog?.frames?.length >= 2) {
      beforeAfter.progression = prog.frames;
      beforeAfter.defaultBeforeIndex = prog.defaultBeforeIndex;
    }
  } catch { /* fail-soft: keep basic beforeAfter */ }
}

async function signedUrl(s3Key) {
  if (!s3Key || !PhotoService || s3Key.startsWith('pending/')) return null;
  try {
    return await PhotoService.getViewUrl(s3Key, PhotoService.CUSTOMER_DWELL_TTL_SECONDS);
  } catch {
    return null;
  }
}

// Scoring math + lawn-program predicate live in lawn-health-shared.js (one
// copy, shared with the Property Score service).
const {
  lawnStressDamage,
  lawnOverall,
  applyLawnServiceFilter,
  hasCustomerLawnCare,
} = require('../services/lawn-health-shared');

function formatScore(row) {
  return {
    assessmentId: row.id,
    assessmentDate: row.visit_date || row.service_date,
    turfDensity: row.turf_density,
    weedSuppression: row.weed_suppression,
    colorHealth: row.color_health,
    stressDamage: lawnStressDamage(row),
    fungusControl: row.fungus_control,
    thatchScore: row.thatch_level,
    overallScore: lawnOverall(row),
    season: row.season,
    observations: row.observations,
    aiSummary: row.ai_summary || null,
    recommendations: row.recommendations ? safeJsonParse(row.recommendations) : null,
  };
}

function safeJsonParse(val) {
  if (!val) return null;
  if (typeof val === 'object') return val;
  try { return JSON.parse(val); } catch { return null; }
}

function normalizeNeighborBenchmark(value) {
  const row = Array.isArray(value) ? value[0] : value;
  if (!row || typeof row !== 'object') return null;

  const customerScore = row.customerScore ?? row.yourScore;
  const neighborhoodAvg = row.neighborhoodAvg ?? row.avgScore;
  if (customerScore == null || neighborhoodAvg == null) return null;

  return {
    customerScore,
    neighborhoodAvg,
    percentile: row.percentile ?? null,
    customerCount: row.customerCount ?? row.sampleSize ?? null,
    avgImprovement: row.avgImprovement ?? null,
    segmentName: row.segmentName ?? row.segment ?? null,
    segmentType: row.segmentType ?? null,
  };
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
  return { propertyHistoryEnabled, sessionPropertyId, scopeEcho, closed, eligibleVisitIds, assessments };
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

    const { propertyHistoryEnabled, sessionPropertyId, scopeEcho, closed, eligibleVisitIds, assessments } = await loadScopedLawnDashboardData(req, customerId);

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
        photos: [],
        beforeAfter: null,
        trend: [],
        mowingHeight,
      });
    }

    const initial = assessments[0];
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
        qualityScore: p.quality_score,
        scores: {
          turfDensity: p.turf_density,
          weedCoverage: p.weed_coverage,
          colorHealth: p.color_health,
        },
        takenAt: p.taken_at,
      }))
    );

    // Build before/after data
    let beforeAfter = null;
    if (assessments.length >= 2) {
      const pairCandidates = (assessmentId) => db('lawn_assessment_photos')
        .where({ assessment_id: assessmentId, customer_visible: true })
        .orderByRaw('is_best_photo DESC, quality_score DESC, photo_order ASC');
      // Every photo, not the 5-photo gallery slice: the Front may rank lower.
      const [initialPhotos, latestCandidates] = await Promise.all([pairCandidates(initial.id), pairCandidates(latest.id)]);

      // Same pairing rule as the service report: Front pairs Front; close-up
      // and trouble photos never stand in as progress.
      const { before: initialBest, after: latestBest } = pairBeforeAfterPhotos(initialPhotos, latestCandidates);

      const calcOverall = (a) => lawnOverall(a);

      beforeAfter = {
        before: {
          date: initial.service_date,
          photoUrl: initialBest ? await signedUrl(preferredPhotoS3Key(initialBest)) : null,
          overallScore: calcOverall(initial),
          notes: initial.observations,
        },
        after: {
          date: latest.service_date,
          photoUrl: latestBest ? await signedUrl(preferredPhotoS3Key(latestBest)) : null,
          overallScore: calcOverall(latest),
          notes: latest.observations,
        },
        improvement: {
          turfDensity: (latest.turf_density || 0) - (initial.turf_density || 0),
          weedSuppression: (latest.weed_suppression || 0) - (initial.weed_suppression || 0),
          colorHealth: (latest.color_health || 0) - (initial.color_health || 0),
          stressDamage: lawnStressDamage(latest) - lawnStressDamage(initial),
          fungusControl: (latest.fungus_control || 0) - (initial.fungus_control || 0),
          thatchLevel: (latest.thatch_level || 0) - (initial.thatch_level || 0),
          overall: calcOverall(latest) - calcOverall(initial),
          daysSinceStart: Math.round(
            (new Date(latest.service_date) - new Date(initial.service_date)) / (1000 * 60 * 60 * 24)
          ),
        },
      };
      await attachPortalProgression(beforeAfter, { assessments, latest, customerId, calcOverall });
    }

    // Build trend data for chart
    const trend = assessments.map(a => ({
      date: a.service_date,
      turfDensity: a.turf_density,
      weedSuppression: a.weed_suppression,
      colorHealth: a.color_health,
      stressDamage: lawnStressDamage(a),
      fungusControl: a.fungus_control,
      thatchLevel: a.thatch_level,
      overallScore: lawnOverall(a),
      season: a.season,
    }));

    const recommendations = safeJsonParse(latest.recommendations);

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

    // Neighbor comparison benchmark
    let neighborBenchmark = null;
    try {
      if (LawnIntel?.getCustomerPercentile) {
        neighborBenchmark = await LawnIntel.getCustomerPercentile(customerId);
      } else {
        const analytics = require('../services/assessment-analytics');
        neighborBenchmark = await analytics.getCustomerBenchmark(customerId);
      }
    } catch { /* ignore */ }

    // Lawn lighting-aware color (owner 2026-10-04; needs the visit assessment, GATE_LAWN_VISIT_ASSESSMENT): the card's "Color /
    // Nutrients: +N from X%" compares the latest visit with the FIRST one, so it is
    // shown only when those two visits were photographed in known, compatible
    // light. Otherwise the initial color is flagged hidden (`initialScores.colorHidden`)
    // and the color improvement is null; every other number is a raw reading and
    // stays. A failed light read is unknown light (the comparison is hidden).
    const initialScores = formatScore(initial);
    const gates = require('../config/feature-gates');
    if (gates.gateEnvValue('GATE_LAWN_VISIT_ASSESSMENT') && initial.id !== latest.id) {
      let comparable = false;
      try {
        const lighting = require('../services/lawn-lighting');
        const lights = await lighting.loadVisitLights(db, [initial.id, latest.id], { customerId });
        comparable = lighting.colorComparability(lights.get(String(latest.id)), lights.get(String(initial.id))).comparable;
      } catch { /* unreadable light = unknown light */ }
      if (!comparable) {
        initialScores.colorHidden = true;
        if (beforeAfter) beforeAfter.improvement.colorHealth = null;
      }
    }

    res.json({
      ...scopeEcho,
      hasLawnCare: true,
      scores: formatScore(latest),
      initialScores,
      photos: photosWithUrls,
      beforeAfter,
      trend,
      recommendations,
      seasonalContext,
      // The neighborhood benchmark is CUSTOMER-wide (profile ZIP / latest
      // customer assessment): under a per-property read it would sit house
      // A's score next to house B's benchmark — omitted when a session
      // property was applied (GitHub codex #4322 r0 P1).
      neighborBenchmark: propertyHistoryEnabled && sessionPropertyId ? null : normalizeNeighborBenchmark(neighborBenchmark),
      mowingHeight,
      assessmentCount: assessments.length,
      nextMilestone: assessments.length < 3
        ? { message: `${3 - assessments.length} more visit${assessments.length < 2 ? 's' : ''} until full trend data`, type: 'visits' }
        : null,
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
          ...formatScore(a),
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
        scores: {
          turfDensity: p.turf_density,
          weedCoverage: p.weed_coverage,
          colorHealth: p.color_health,
          fungalActivity: p.fungal_activity,
          thatchVisibility: p.thatch_visibility,
        },
        observations: p.observations,
        takenAt: p.taken_at,
      }))
    );

    res.json({
      assessment: formatScore(assessment),
      photos: photosWithUrls,
    });
  } catch (err) {
    next(err);
  }
});

router._test = {
  normalizeNeighborBenchmark,
  photoAssessmentLookupCriteria,
};

module.exports = router;
