/**
 * Wave 2 Living Visuals server metadata builders (Pest, Mosquito, Termite,
 * Cockroach V2).
 *
 * Pure builders compose:
 *  - techCareCard: technician attribution strip (respects GATE_REPORT_TECH_PHOTO
 *    via `techVisitCard` and hides generic placeholder labels).
 *  - protectionStreak: completed-visit streak chip (>= 2 performed completed
 *    visits up through the current service date, deduplicated per appointment/
 *    visit per #7028 and filtered through customer-visible / performed rules).
 *  - fourteenDayTimeline: 3-stage post-treatment expectation timeline for pest
 *    and mosquito reports ONLY when an application was actually made.
 *
 * Every customer-facing string is screened through `validateCustomerCopy`.
 */

const { isGenericTechnicianLabel } = require('../../utils/technician-name');
const { validateCustomerCopy } = require('./customer-copy-forbidden');
const { isSprayApplicationMethod, isProductApplicationRow } = require('./service-line-configs');
const { isPerformedVisitOutcome } = require('../pest-pressure/first-visit');
const { parseJsonObject, serviceRecordSuppressesCustomerArtifacts } = require('../pest-pressure/history-filter');

const WAVEGUARD_TIERS = new Set(['Bronze', 'Silver', 'Gold', 'Platinum']);
const MOSQUITO_LIQUID_METHODS = new Set(['fog_ulv', 'foliar_spray', 'spot_treatment']);
const MOSQUITO_TREATMENT_METHODS = new Set(['fog_ulv', 'foliar_spray', 'spot_treatment', 'granular_broadcast']);

function normalizeMethodKey(method) {
  return String(method || '').toLowerCase().replace(/[^a-z0-9]+/g, '_');
}

function parseCalendarDay(value) {
  if (!value) return null;
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return null;
    const y = value.getUTCFullYear();
    const m = String(value.getUTCMonth() + 1).padStart(2, '0');
    const d = String(value.getUTCDate()).padStart(2, '0');
    return { key: `${y}-${m}-${d}`, year: y, month: value.getUTCMonth() };
  }
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(value).trim());
  if (!match) {
    const parsed = new Date(String(value));
    if (Number.isNaN(parsed.getTime())) return null;
    return parseCalendarDay(parsed);
  }
  const year = Number(match[1]);
  const month = Number(match[2]) - 1;
  if (month < 0 || month > 11) return null;
  return { key: `${match[1]}-${match[2]}-${match[3]}`, year, month };
}

function cleanVerifiedText(value) {
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  if (!text || !validateCustomerCopy(text)) return null;
  return text;
}

/**
 * Pure builder for the hero technician attribution strip.
 * Only surfaces `photoUrl` when `techVisitCard === true` (GATE_REPORT_TECH_PHOTO).
 */
function buildTechCareCard({
  technician = null,
  applicatorFdacsId = null,
  waveGuardTier = null,
  techVisitCard = false,
} = {}) {
  const rawName = String(technician?.name || '').replace(/\s+/g, ' ').trim();
  if (!rawName || isGenericTechnicianLabel(rawName)) return null;
  const name = cleanVerifiedText(rawName);
  if (!name) return null;

  const rawPhoto = techVisitCard === true && technician?.photoUrl
    ? String(technician.photoUrl).trim()
    : '';
  const photoUrl = rawPhoto || null;
  const verifiedLine = applicatorFdacsId && String(applicatorFdacsId).trim()
    ? 'FDACS Applicator Verified'
    : null;
  const memberBadge = WAVEGUARD_TIERS.has(waveGuardTier)
    ? `WaveGuard ${waveGuardTier} Member`
    : null;

  return {
    name,
    photoUrl,
    verifiedLine,
    memberBadge,
  };
}

function visitIdentityForRow(row) {
  if (row.visit_id) return `visit:${row.visit_id}`;
  if (row.scheduled_service_id) return `booking:${row.scheduled_service_id}`;
  return `record:${row.id}`;
}

function isRowEligibleForStreak(row, asOfDay) {
  if (!row || row.id == null) return false;
  if (row.status != null && row.status !== 'completed') return false;
  if (serviceRecordSuppressesCustomerArtifacts(row)) return false;
  const notes = parseJsonObject(row.structured_notes);
  if (!isPerformedVisitOutcome(notes.visitOutcome)) return false;
  if (asOfDay) {
    const rowDay = parseCalendarDay(row.service_date);
    if (rowDay && rowDay.key > asOfDay.key) return false;
  }
  return true;
}

/**
 * Pure builder for the completed-visit protection streak badge.
 * Deduplicates sibling service_records per physical visit/appointment (#7028)
 * and returns null for first-time customers (< 2 completed visits).
 */
function buildProtectionStreak(visitRows = [], { asOfDate = null } = {}) {
  if (!Array.isArray(visitRows) || visitRows.length === 0) return null;
  const asOfDay = parseCalendarDay(asOfDate);
  const byVisit = new Map();

  for (const row of visitRows) {
    if (!isRowEligibleForStreak(row, asOfDay)) continue;
    const key = visitIdentityForRow(row);
    const day = parseCalendarDay(row.service_date);
    const existing = byVisit.get(key);
    if (!existing || (day && (!existing.day || day.key < existing.day.key))) {
      byVisit.set(key, { day });
    }
  }

  const completedVisits = byVisit.size;
  if (completedVisits < 2) return null;

  const days = [...byVisit.values()].map((entry) => entry.day).filter(Boolean);
  let monthsSpan = 0;
  if (days.length) {
    days.sort((a, b) => a.key.localeCompare(b.key));
    const earliest = days[0];
    const latest = asOfDay && asOfDay.key >= days[days.length - 1].key
      ? asOfDay
      : days[days.length - 1];
    monthsSpan = Math.max(0, (latest.year - earliest.year) * 12 + (latest.month - earliest.month));
  }

  const label = monthsSpan >= 2
    ? `${completedVisits} visits · ${monthsSpan} months cared for by Waves`
    : `${completedVisits} visits cared for by Waves`;

  const verifiedLabel = cleanVerifiedText(label);
  if (!verifiedLabel) return null;

  return {
    completedVisits,
    monthsSpan,
    label: verifiedLabel,
  };
}

/**
 * Best-effort DB loader for completed visit history up through `service.service_date`.
 * Uses `COALESCE(service_records.status, 'completed') = 'completed'` (#7028).
 */
async function loadCompletedVisitHistoryForStreak(knex, service) {
  if (!knex || !service?.customer_id) return [];
  try {
    const query = knex('service_records')
      .leftJoin('scheduled_services', 'scheduled_services.id', 'service_records.scheduled_service_id')
      .where('service_records.customer_id', service.customer_id)
      .whereRaw("COALESCE(service_records.status, 'completed') = 'completed'");
    if (service.service_date) {
      query.andWhere('service_records.service_date', '<=', service.service_date);
    }
    const rows = await query.select(
      'service_records.id',
      'service_records.status',
      'service_records.scheduled_service_id',
      'service_records.service_date',
      'service_records.structured_notes',
      'scheduled_services.visit_id',
    );
    return Array.isArray(rows) ? rows : [];
  } catch {
    return [];
  }
}

function verifyStages(stages) {
  if (!Array.isArray(stages) || !stages.length) return null;
  for (const stage of stages) {
    if (!cleanVerifiedText(stage.label) || !cleanVerifiedText(stage.heading) || !cleanVerifiedText(stage.body)) {
      return null;
    }
  }
  return stages;
}

function buildPestStageOne(appliedRows) {
  const hasDryDown = appliedRows.some((app) => (
    isSprayApplicationMethod(app.method) && normalizeMethodKey(app.method) !== 'granular_broadcast'
  ));
  if (hasDryDown) {
    return {
      key: 'days_1_2',
      label: 'Today (Dry)',
      heading: 'Days 1–2',
      body: 'Allow treated areas to dry completely before regular activity resumes in those spots. Follow any label precautions listed below.',
    };
  }
  const allBait = appliedRows.every((app) => normalizeMethodKey(app.method) === 'bait_placement');
  return {
    key: 'days_1_2',
    label: 'Today',
    heading: 'Days 1–2',
    body: allBait
      ? 'Leave bait placements undisturbed so foraging pests can locate and carry the bait back to harborages. Follow any label precautions listed below.'
      : 'Leave treated areas and product placements undisturbed so pests encounter today’s treatment. Follow any label precautions listed below.',
  };
}

/**
 * Pure 3-stage post-treatment timeline for Pest V2 and Mosquito V2.
 * Returns null on inspection-only / no-application visits so treatment claims
 * are never fabricated. Drying instructions require dry-down spray/liquid
 * evidence (`isSprayApplicationMethod` excluding dry granular broadcast);
 * bait-only and granular-only visits omit drying claims.
 */
function buildFourteenDayTimeline({
  serviceLine = null,
  applications = [],
  applicationMade = null,
  waveGuardTier = null,
  reserviceEligible = false,
} = {}) {
  if (applicationMade === false) return null;
  if (!Array.isArray(applications) || applications.length === 0) return null;
  const appliedRows = applications.filter(isProductApplicationRow);
  if (!appliedRows.length) return null;

  if (serviceLine === 'pest') {
    const hasMemberReservice = WAVEGUARD_TIERS.has(waveGuardTier) || reserviceEligible === true;
    return verifyStages([
      buildPestStageOne(appliedRows),
      {
        key: 'days_3_7',
        label: 'Days 3–7',
        heading: 'Days 3–7',
        body: 'Brief pest sightings can happen as pests move through treated areas and harborages.',
      },
      {
        key: 'days_8_14',
        label: 'Days 8–14+',
        heading: 'Days 8–14+',
        body: hasMemberReservice
          ? 'Activity typically settles over the second week. WaveGuard members receive free re-service when covered activity continues after the treatment window.'
          : 'Activity typically settles over the second week. Contact Waves Pest Control if you continue to notice activity.',
      },
    ]);
  }

  if (serviceLine === 'mosquito') {
    const mosquitoRows = appliedRows.filter((app) => MOSQUITO_TREATMENT_METHODS.has(normalizeMethodKey(app.method)));
    if (!mosquitoRows.length) return null;
    const hasLiquidSpray = mosquitoRows.some((app) => MOSQUITO_LIQUID_METHODS.has(normalizeMethodKey(app.method)));
    return verifyStages([
      hasLiquidSpray
        ? {
          key: 'today',
          label: 'Today (Dry)',
          heading: 'Today',
          body: 'Allow treated foliage and shaded resting areas to dry completely before using treated sections of the yard.',
        }
        : {
          key: 'today',
          label: 'Today',
          heading: 'Today',
          body: 'Leave treated yard and drainage areas undisturbed so today’s application can take effect. Follow any label precautions listed below.',
        },
      {
        key: 'days_2_7',
        label: 'Days 2–7',
        heading: 'Days 2–7',
        body: hasLiquidSpray
          ? 'Adult mosquito pressure eases as resting mosquitoes contact treated foliage and brush.'
          : 'Larval mosquito activity drops as today’s treatment works in treated yard and drainage zones.',
      },
      {
        key: 'days_8_21',
        label: 'Days 8–21',
        heading: 'Days 8–21',
        body: 'Emptying standing water from planters, toys, and birdbaths helps maintain relief between visits.',
      },
    ]);
  }

  return null;
}

function hasTermiteBaitReport(data) {
  if (data?.typedReport?.type === 'termite_bait_station') return true;
  return Array.isArray(data?.companionReports)
    && data.companionReports.some((c) => c && c.type === 'termite_bait_station' && !c.internalOnly);
}

function needsStreakQuery({ data, service, dynamicContext, preview }) {
  if (preview || !service?.customer_id || !data) return false;
  const isRoachTyped = /roach/i.test(String(data.typedReport?.type || ''));
  const pestOn = process.env.PEST_REPORT_V2 === 'true'
    && data.serviceLine === 'pest'
    && !isRoachTyped
    && Boolean(dynamicContext?.premiumExperience);
  const mosquitoOn = process.env.MOSQUITO_REPORT_V2 === 'true'
    && data.serviceLine === 'mosquito'
    && !data.typedReport
    && !/\b(?:event|one[- ]?time)\b/i.test(String(service.service_type || ''))
    && Boolean(dynamicContext?.premiumExperience);
  const termiteOn = process.env.TERMITE_REPORT_V2 === 'true' && hasTermiteBaitReport(data);
  return pestOn || mosquitoOn || termiteOn;
}

async function resolveTermiteProtectionStreak({ data, service, knex = null } = {}) {
  if (!knex || process.env.TERMITE_REPORT_V2 !== 'true' || !service?.customer_id || !hasTermiteBaitReport(data)) {
    return null;
  }
  const rows = await loadCompletedVisitHistoryForStreak(knex, service);
  return buildProtectionStreak(rows, { asOfDate: service?.service_date });
}

/**
 * Shared route helper that builds living-visuals metadata once per report
 * without adding extra queries for lines that do not consume protectionStreak.
 */
async function resolveLivingVisualsMeta({ data, service, dynamicContext = null, preview = false, knex = null } = {}) {
  const techCareCard = buildTechCareCard({
    technician: data?.technician,
    applicatorFdacsId: data?.applicatorFdacsId,
    waveGuardTier: data?.waveGuardTier,
    techVisitCard: data?.techVisitCard === true,
  });

  let protectionStreak = null;
  if (knex && needsStreakQuery({ data, service, dynamicContext, preview })) {
    const rows = await loadCompletedVisitHistoryForStreak(knex, service);
    protectionStreak = buildProtectionStreak(rows, { asOfDate: service?.service_date });
  }

  const fourteenDayTimeline = buildFourteenDayTimeline({
    serviceLine: data?.serviceLine,
    applications: data?.applications,
    applicationMade: data?.applicationMade,
    waveGuardTier: data?.waveGuardTier,
    reserviceEligible: data?.reserviceEligible === true,
  });

  return {
    techCareCard,
    protectionStreak,
    fourteenDayTimeline,
  };
}

function buildTechCareCardFromReportData(data) {
  return buildTechCareCard({
    technician: data?.technician,
    applicatorFdacsId: data?.applicatorFdacsId,
    waveGuardTier: data?.waveGuardTier,
    techVisitCard: data?.techVisitCard === true,
  });
}

function attachLivingVisualsFields(payload, {
  techCareCard = null,
  protectionStreak = null,
  fourteenDayTimeline = null,
  allowTimeline = true,
} = {}) {
  if (!payload) return payload;
  const extras = {};
  if (techCareCard) extras.techCareCard = techCareCard;
  if (protectionStreak) extras.protectionStreak = protectionStreak;
  if (allowTimeline && Array.isArray(fourteenDayTimeline) && fourteenDayTimeline.length) {
    extras.fourteenDayTimeline = fourteenDayTimeline;
  }
  return Object.keys(extras).length ? { ...payload, ...extras } : payload;
}

function extractProtectionStreak(options) {
  return options && options.protectionStreak ? options.protectionStreak : null;
}

module.exports = {
  buildTechCareCard,
  buildTechCareCardFromReportData,
  buildProtectionStreak,
  loadCompletedVisitHistoryForStreak,
  buildFourteenDayTimeline,
  attachLivingVisualsFields,
  extractProtectionStreak,
  resolveLivingVisualsMeta,
  resolveTermiteProtectionStreak,
};
