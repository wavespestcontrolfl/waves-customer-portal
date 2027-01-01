/**
 * Lawn Fast Complete, server half (GATE_LAWN_FAST_COMPLETE, lawn report rebuild
 * PR-C1). A lawn visit is a quick job; this is what the one-screen completion
 * sheet needs, built beside the pest, lawn re-service and tree & shrub sheets:
 *
 *   - buildLawnFastContext      GET  /:serviceId/lawn-fast/context
 *   - buildLawnFastWateringPreview  POST /:serviceId/lawn-fast/watering-preview
 *   - preflightLawnFastCompletion   the /complete `lawnFast` block's preflight
 *
 * Everything here is a read or a check: no write, no customer text or email. The
 * sheet completes through the existing /complete path and its existing messaging.
 *
 * Eligibility (owner 2026-10-03, "all lawn, but focus on the recurring"): every
 * regular lawn visit type is eligible, recurring program visits (the primary
 * path), per-application and one-time lawn visits. One function decides it,
 * lawnFastIneligibleReason. Nothing is refused for its visit type; the lawn
 * re-service keeps its own sheet and gate, and the Waves Assessment visit is its
 * own diagnostic lane.
 *
 * The photo minimum is ADVISORY (owner: nothing blocks the technician beyond
 * what the preflight strictly needs): it is reported as a warning in the context
 * and never refuses a completion.
 */
const db = require('../models/db');
const logger = require('./logger');
const { isAreaAddOnCatalogKey } = require('./pricing-engine/constants');
const NON_CHEMICAL_LAWN_SERVICE_KEYS = new Set(require('../../shared/non-chemical-lawn-keys.json'));
const featureGates = require('../config/feature-gates');
const { resolveEligibility, recapServiceIdentity, RECAP_COMPARED_IDENTITY_KEYS } = require('./pest-recap');
const { etCalendarDayOf } = require('../utils/datetime-et');
const { lawnVisitClosedLate } = require('./service-report/lawn-watering-late-close');
const { ASSESSMENT_EXPERIENCE_KEYS } = require('../config/completion-lane-registry');
const shotList = require('./lawn-photo-shots');
const bermudaRemoval = require('./lawn-bermuda-removal');
const { FUNGUS_NITROGEN_NOTE_KEY, RECLAIMED_NITROGEN_NOTE_KEY } = require('../config/lawn-v13-nitrogen-targets');
const { PRODUCT_SWAP_NOTE_KEY } = require('../config/lawn-v13-trouble-product-swaps');
const { CHINCH_TETRINO_NOTE_KEY } = require('../config/lawn-v13-chinch-rate');
const { LAWN_V13_VERSION } = require('./lawn-program');
const { savepointScope } = require('../utils/savepoint-read');
const { readsTogether } = require('./reads-together');
const { isHeadwayLiquidProduct, STROBE_PRO_SC_EPA } = require('../config/lawn-fungicide-equivalents');
const BERMUDA_FULL_FORM_REASON = 'Bermuda removal mix this visit: use the full form';

const LAWN_CATEGORY = 'lawn_care';
// 'rescheduled' is the phantom row a legacy customer reschedule leaves behind
// (both schedule feeds hide it); /complete does not refuse it, so this does.
const TERMINAL_STATUSES = new Set(['completed', 'cancelled', 'skipped', 'no_show', 'incomplete', 'rescheduled']);

// FAIL-CLOSED RULE for every read in this file: a caught read failure is recorded
// (a Set of read names, like the report's readFailures) and NEVER continues with
// a value that is more permissive than a successful read could have produced.
// Everything that depends on the failed read is withheld or reported unknown, and
// the response names the failure so the sheet can say why. A read with no catch
// throws (a 500), which also fails closed.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Every id taken from the client reaches a uuid column; a malformed value would
// raise Postgres 22P02 (a 500), so it is checked first.
const isUuid = (value) => typeof value === 'string' && UUID_RE.test(value);
// The customer's billing lane could not be read: the visit type is unknown.
const BILLING_MODE_UNKNOWN = Symbol('billing_mode_unknown');

// LEGACY advisory photo rule, for an assessment NOT captured under the shot list
// (GATE_LAWN_SHOT_LIST off at capture): at least this many usable photos, one wide
// shot and one close-up (the assessment prompt needs both before confidence can
// exceed low). The zones come from the shared shot definitions: the wide shots are
// the pairable overviews (front, back, side) and the close-ups are the detail
// shots, which for a legacy capture are only close_up and trouble. A capture under
// the shot list uses the shared minimum instead (evaluatePhotoFloor).
const LEGACY_PHOTO_FLOOR = Object.freeze({ minPhotos: 3 });

/**
 * Which kind of lawn visit this APPOINTMENT is: 'recurring' (a recurring lawn
 * program visit, the primary path), 'per_application', 'one_time', 'other', or
 * 'unknown' (the billing lane could not be read).
 * Informational for the eligibility rule (it never makes a visit ineligible) but
 * decisive for the program recipe: only a 'recurring' appointment gets planned
 * products. It is decided from the appointment itself, never the customer's plan
 * or tier (a WaveGuard member's one-time job is not a program visit), by the
 * report's own rule (lawn-program-line.resolveProgramVisit): not a callback, a
 * real (not synthesized) completion profile whose billing type is recurring and
 * whose key is a recurring lawn plan key. Billing per application is how most
 * program customers pay (prod 10-06: 28 of 34 recurring lawn customers), and the
 * plan engine treats it as a membership lane, so a per-application customer's
 * recurring lawn plan visit is 'recurring' like any other; their other visits
 * (callbacks, non-plan keys) stay 'per_application'.
 */
function lawnFastVisitType(profile, billingMode, isCallback = false) {
  // A failed billing read cannot assert any type (a per-application customer would
  // read as recurring), so it is 'unknown' and gets no program defaults.
  if (billingMode === BILLING_MODE_UNKNOWN) return 'unknown';
  const notProgram = billingMode === 'per_application' ? 'per_application' : 'other';
  const billingType = String(profile?.billingType || '').toLowerCase();
  if (billingType === 'one_time' || billingMode === 'one_time') return 'one_time';
  if (isCallback === true || !profile || profile.synthesized) return notProgram;
  if (billingType === 'recurring' && require('./service-report/lawn-program-line').isRecurringLawnPlanKey(profile.serviceKey)) return 'recurring';
  return notProgram;
}

/**
 * THE eligibility rule for the lawn Fast Complete sheet: why this visit cannot
 * use it, or null. Any lawn_care visit is eligible; only a visit the sheet
 * cannot complete correctly, or one with its own lane, is refused. Pure.
 *
 * @param {{ svc: object, profile: object|null, visitGroupStatus?: string|null,
 *           hasVisitGroup?: boolean, allowStatuses?: string[] }} facts
 * `allowStatuses` lists visit statuses NOT treated as terminal (the submit
 * preflight passes ['completed'], see preflightLawnFastCompletion).
 */
// A lawn visit by its completion profile. An area add-on (lawn care by family)
// is generic one-time work with its own governed recipe, and non-chemical
// mechanical/soil-test lawn jobs (plugging, soil test) stay on the full form instead of the chemical lawn program sheet.
function isLawnProgramProfile(profile) {
  return profile.category === LAWN_CATEGORY
    && !isAreaAddOnCatalogKey(profile.serviceKey)
    && !NON_CHEMICAL_LAWN_SERVICE_KEYS.has(String(profile.serviceKey || ''));
}

// Why this is not a lawn-program visit for the sheet, or null: not a lawn visit at all, or a visit
// with an attached area add-on row (work this sheet cannot record: its product and treated area).
function lawnProgramRefusal(svc, profile) {
  if (!isLawnProgramProfile(profile)) return 'not_lawn';
  return svc?.hasAreaAddOnRows ? 'area_addon_attached' : null;
}

function lawnFastIneligibleReason({ svc, profile, hasVisitGroup = false, visitGroupStatus = null, allowStatuses = [] }) {
  if (!profile) return 'profile_unavailable';
  const notLawnProgram = lawnProgramRefusal(svc, profile);
  if (notLawnProgram) return notLawnProgram;
  // The three lawn_care sheets partition the visits: the lawn re-service and Tree & Shrub
  // (which shares the lawn_care category) are decided by their OWN sheets' predicates, and
  // the Waves Assessment visit is its own diagnostic lane. Derived from the completion
  // profile, never the client.
  if (require('./lawn-reservice-fast-context').isLawnReserviceProfile(profile)) return 'lawn_re_service';
  if (require('./tree-shrub-fast-context').isTreeShrubFastProfile(profile)) return 'tree_shrub';
  if (ASSESSMENT_EXPERIENCE_KEYS.includes(profile.serviceKey)) return 'assessment_visit';
  if (profile.projectBacked || profile.requiresProject) return 'project_backed';
  if (Array.isArray(profile.companions) && profile.companions.length) return 'has_companions';
  // A grouped stop takes the full form. An orphaned pointer blocks too:
  // dissolution NULLs child visit_id, so a missing visit row means something is
  // mid-flight (same rule as /completion-status and the sibling sheets).
  if (hasVisitGroup && String(visitGroupStatus || '') !== 'dissolved') return 'grouped_visit';
  const status = String(svc?.status || '');
  if (TERMINAL_STATUSES.has(status) && !allowStatuses.includes(status)) return 'terminal_status';
  return null;
}

async function loadBillingMode(svc, knex, readFailures) {
  try {
    const row = await knex('customers').where({ id: svc.customer_id }).first('billing_mode');
    return row?.billing_mode || null;
  } catch (err) {
    // No driver message: it can echo SQL and bound values.
    logger.warn(`[lawn-fast] billing mode unavailable for ${svc.id}: ${err?.code || err?.name || 'Error'}`);
    readFailures.add('billing_mode');
    return BILLING_MODE_UNKNOWN;
  }
}

/**
 * Load the visit and decide eligibility. `{ ok: false, reason: 'not_found' }`
 * for a missing visit (or a malformed id, which no visit can have); otherwise
 * `{ ok, svc, profile, reason, visitType, readFailures }` with `reason` null when
 * eligible. Eligibility reads no billing data, so a failed billing read changes
 * only `visitType` (to 'unknown'), never the verdict. `withVisitType: false`
 * skips that read (the submit preflight does not need the type).
 */
async function resolveLawnFastEligibility(serviceId, knex = db, { allowStatuses = [], withVisitType = true } = {}) {
  if (!isUuid(serviceId)) return { ok: false, reason: 'not_found' };
  // STRICT profile read: the non-strict resolver swallows a failed availability probe
  // into a synthesized profile that has lost projectBacked / requiresProject /
  // companions, which would approve a project-backed or companion visit. A failed
  // read is a null profile here (profile_unavailable); a SUCCESSFUL read that finds
  // no profile row may still synthesize one, as it always has.
  const base = await resolveEligibility(serviceId, knex, { strict: true });
  if (!base.ok) return { ok: false, reason: base.reason };
  const { svc, profile } = base;
  const readFailures = new Set();
  let visitGroupStatus = null;
  if (svc.visit_id) {
    // No catch: a failed read throws (a 500), never an eligible verdict.
    const visit = await knex('service_visits').where({ id: svc.visit_id }).first('status');
    visitGroupStatus = visit ? String(visit.status || '') : null;
  }
  const reason = lawnFastIneligibleReason({ svc, profile, hasVisitGroup: !!svc.visit_id, visitGroupStatus, allowStatuses });
  let visitType = null;
  if (profile && withVisitType) {
    const billingMode = reason === 'not_lawn' ? null : await loadBillingMode(svc, knex, readFailures);
    visitType = lawnFastVisitType(profile, billingMode, svc.is_callback === true);
  }
  return { ok: true, svc, profile, reason, visitType, readFailures };
}

// ── watering rules ──────────────────────────────────────────────────────────

const ruleSummary = (rule) => {
  if (!rule) return 'No watering rule on file';
  if (rule.mode === 'hold') {
    return rule.hold_until === 'dry' ? 'Hold watering until the treatment has dried' : `Hold watering ${rule.hold_hours} h`;
  }
  if (rule.mode === 'water_in') {
    const hours = Number(rule.water_in_by_hours);
    const within = hours >= 48 && hours % 24 === 0 ? `${hours / 24} days` : `${rule.water_in_by_hours} h`;
    return `Water in ${rule.water_in_inches} in within ${within}${rule.water_in_same_day ? ', same day' : ''}`;
  }
  return 'No watering instruction';
};

// The report's frozen product facts for a catalog row: the SAME builder the
// completion freezes (report-data.approvedReportProductFacts), so the rule a
// product carries here is the rule the report would print. null = not approved
// for reports (no facts, so no rule, so no claim).
function reportFactsFor(row) {
  return require('./service-report/report-data').approvedReportProductFacts(row);
}

async function loadCatalogRows(ids, knex) {
  if (!ids.length) return new Map();
  const rows = await knex('products_catalog').whereIn('id', ids).select('*');
  return new Map((Array.isArray(rows) ? rows : []).map((row) => [String(row.id), row]));
}

function productRuleEntry(id, row) {
  const facts = row ? reportFactsFor(row) : null;
  return {
    productId: id,
    name: row?.name || null,
    approvedForReport: !!facts,
    rule: facts?.wateringRule ?? null,
    mowHoldDays: facts?.mowHoldDays ?? null,
    ruleSummary: ruleSummary(facts?.wateringRule ?? null),
    facts,
  };
}

const publicRuleEntry = ({ facts, ...entry }) => entry;

const MAX_PREVIEW_PRODUCTS = 20;

// The report-side context the watering instruction and banner are built from,
// loaded the way buildLawnAssessmentReportData loads it, for THIS visit:
//   - scheduleUnconfirmed (a moved home withholds the irrigation entries):
//     reportScheduleUnconfirmed over the property preferences, the active turf
//     profile and the visit's assessment;
//   - the week plan card the banner's plan sentence reads (GATE_IRRIGATION_WEEK_PLAN):
//     the current week's snapshot, only when it binds to this premise, rendered by
//     buildReportWeekPlan, the report's own builder.
// Validates what the client sent before any query: products_catalog.id and
// scheduled_services.id are uuid columns, so a malformed value would raise 22P02.
// targets (optional): { [productId]: [target, ...] }, the targets the completion
// will log for each product, so a product whose label splits by target
// (GATE_LAWN_WATERING_EVERY_VISIT) previews the instruction the report prints.
const MAX_PREVIEW_TARGETS = 12;
function parsePreviewTargets(targets) {
  if (targets == null) return { ok: true, byId: new Map() };
  if (typeof targets !== 'object' || Array.isArray(targets)) return { ok: false };
  const byId = new Map();
  for (const [id, list] of Object.entries(targets)) {
    if (!isUuid(String(id).trim()) || !Array.isArray(list) || list.length > MAX_PREVIEW_TARGETS
      || list.some((target) => typeof target !== 'string' || !target.trim() || target.length > 120)) return { ok: false };
    byId.set(String(id).trim().toLowerCase(), list.map((target) => target.trim()));
  }
  return { ok: true, byId };
}

function parsePreviewRequest(serviceId, productIds, targets) {
  if (!Array.isArray(productIds) || productIds.some((id) => typeof id !== 'string' || !isUuid(id.trim()))) {
    return { ok: false, reason: 'invalid_product_ids' };
  }
  // Postgres returns uuid columns in canonical lowercase, so ids are
  // lowercased before dedupe and map lookup: an uppercase id must find its row.
  const ids = [...new Set(productIds.map((id) => id.trim().toLowerCase()))];
  if (ids.length > MAX_PREVIEW_PRODUCTS) return { ok: false, reason: 'too_many_products' };
  const parsedTargets = parsePreviewTargets(targets);
  if (!parsedTargets.ok) return { ok: false, reason: 'invalid_targets' };
  if (!isUuid(serviceId)) return { ok: false, reason: 'not_found' };
  return { ok: true, ids, targetsById: parsedTargets.byId };
}

// ANY failure of a read that feeds the move guard (preferences, turf profile,
// the visit's assessment) or the week plan is listed in `omitted`, and the
// preview then returns NO sentence: the report's move guard would withhold the
// former home's sprinkler figures and its plan sentence is part of the wording,
// so a sentence built from missing context could differ from (and be more
// permissive than) the report's. Nothing rebuilds the instruction around it.
async function loadReportWateringContext(svc, knex) {
  const reportData = require('./service-report/report-data');
  const omitted = [];
  const customerId = svc.customer_id;
  let turfProfile = null;
  let propertyPrefs = null;
  let assessment = null;
  try {
    turfProfile = await knex('customer_turf_profiles').where({ customer_id: customerId, active: true }).first();
    propertyPrefs = await knex('property_preferences').where({ customer_id: customerId }).first();
    assessment = await loadLatestAssessment(svc, knex);
  } catch (err) {
    logger.warn(`[lawn-fast] irrigation context unavailable for ${svc.id}: ${err?.code || err?.name || 'Error'}`);
    omitted.push('irrigation_context');
  }
  const scheduleUnconfirmed = reportData.reportScheduleUnconfirmed({ propertyPrefs, turfProfile, assessment });

  let weekPlan = null;
  if (featureGates.isEnabled('irrigationWeekPlan')) {
    try {
      const { loadCurrentWeekPlan, planBindsToService } = require('./irrigation-week-plan');
      const { resolveVisitAddress } = require('./service-report/report-identity-snapshot');
      const snapshot = await loadCurrentWeekPlan(customerId, { strict: true });
      const address = resolveVisitAddress({
        visit: svc,
        customer: {
          address_line1: svc.cust_address_line1,
          address_line2: svc.cust_address_line2,
          city: svc.cust_city,
          state: svc.cust_state,
          zip: svc.cust_zip,
        },
      });
      const premise = { address_line1: address.line1, address_line2: address.line2, city: address.city, zip: address.zip };
      if (snapshot?.plan && planBindsToService(snapshot, premise)) {
        weekPlan = reportData.buildReportWeekPlan(snapshot, assessment?.service_date || etCalendarDayOf(svc.scheduled_date));
      }
    } catch (err) {
      logger.warn(`[lawn-fast] week plan unavailable for ${svc.id}: ${err?.code || err?.name || 'Error'}`);
      omitted.push('week_plan');
    }
  }
  return { scheduleUnconfirmed, weekPlan, assessment, omitted };
}

/**
 * The watering preview for the chosen products: each product's rule, and the
 * one customer-facing watering instruction the REPORT would print, built by the
 * report's own functions (buildReportWateringInstruction, then
 * buildWateringBanner) from the same frozen-fact shape AND the same visit
 * context (property irrigation entries, move guard, this week's plan), so the
 * sheet's sentence can never differ from the report's. With
 * GATE_LAWN_WATERING_RULE off the report prints none, so neither does this
 * (rules are still listed).
 *
 * Provisional inputs (the report uses what exists at completion / render time):
 *   - completionTime: the report anchors its "until Thu 3 PM" labels to the
 *     visit's completion time; before completion it is `asOf` (now), so the
 *     response says the times hold "if completed now";
 *   - weekPlanLine: the plan sentence is composed on every report render from the
 *     plan present then, so it may differ from a later render;
 *   - assessment: with no confirmed assessment the report has no banner at all
 *     yet; the preview shows what it will say once one is confirmed.
 * A context read that fails withholds the whole sentence (`sentence: null`,
 * `lines: []`) and is named in `omitted`; the sheet never shows wording the
 * report's own guards might withhold or word differently.
 * `{ ok: false, reason }` for a bad request.
 */
async function buildLawnFastWateringPreview({ serviceId, productIds, targets = null, knex = db, now = new Date() }) {
  const request = parsePreviewRequest(serviceId, productIds, targets);
  if (!request.ok) return request;
  const { ids, targetsById } = request;
  const svc = await require('./pest-recap').loadServiceWithCustomer(serviceId, knex);
  if (!svc) return { ok: false, reason: 'not_found' };

  // No catch on the catalog read: a failure throws (a 500), never a rule-less preview.
  const rows = await loadCatalogRows(ids, knex);
  const entries = ids.map((id) => productRuleEntry(id, rows.get(id) || null));
  const wateringRuleLive = featureGates.lawnWateringRuleLive();
  const out = {
    ok: true,
    wateringRuleLive,
    asOf: now.toISOString(),
    provisional: [],
    omitted: [],
    products: entries.map(publicRuleEntry),
    state: null,
    lines: [],
    sentence: null,
    mowHold: null,
  };
  if (!wateringRuleLive || !entries.length) return out;

  const reportData = require('./service-report/report-data');
  const context = await loadReportWateringContext(svc, knex);
  const { assessment } = context;
  if (context.omitted.length) {
    out.omitted.push(...context.omitted);
    return out;
  }
  out.provisional.push('completionTime');
  if (context.weekPlan) out.provisional.push('weekPlanLine');
  if (assessment?.confirmed_by_tech !== true) out.provisional.push('assessment');

  let instruction;
  try {
    // A product the catalog does not have is an unknown rule, exactly as a report
    // product with no frozen facts: no claim.
    instruction = await reportData.buildReportWateringInstruction({
      products: entries.map((entry) => ({ product_id: entry.productId, product_name: entry.name, approved_report_product_facts: entry.facts, targets: targetsById.get(entry.productId) || [] })),
      service: { customer_id: svc.customer_id },
      completionTime: now,
      lawnAssessment: { waterContext: { scheduleUnconfirmed: context.scheduleUnconfirmed } },
      knex,
      // The report freezes this wording at completion, so the preview shows it.
      forCompletion: true,
      // Owner 2026-10-27: a visit worked on an earlier day and completed now gets
      // no steps; judged from the visit's own stamps, as the completion judges it
      // (GATE_LAWN_WATERING_EVERY_VISIT, as there).
      lateClose: featureGates.lawnWateringEveryVisitLive() && lawnVisitClosedLate({
        arrivals: [svc.arrived_at, svc.actual_start_time, svc.check_in_time],
        scheduledDates: [svc.scheduled_date],
        completedAt: now,
      }),
    });
  } catch (err) {
    // The report builds no instruction when its irrigation inputs cannot be read.
    logger.warn(`[lawn-fast] watering inputs unavailable for ${serviceId}: ${err?.code || err?.name || 'Error'}`);
    out.omitted.push('irrigation_inputs');
    return out;
  }
  const banner = reportData.buildWateringBanner(instruction, context.weekPlan);
  if (banner) {
    out.state = banner.state;
    out.lines = banner.lines;
    out.sentence = banner.lines.length ? banner.lines.join(' ') : null;
    out.mowHold = banner.mowHold || null;
  }
  return out;
}

// ── photos and assessment ───────────────────────────────────────────────────

// The hint the technician's photo step shows (client/src/lib/lawn-photo-shots.js
// shotListHint), word for word, so the sheet's warning and the photo step never
// disagree. server/tests/lawn-fast-complete-photo-status.test.js pins the two.
const shotListWarning = (missing) => `Aim for at least ${shotList.SHOT_MINIMUM} photos: front, back or side, canopy close-up, and blade and crown. Still needed: ${missing.join(', ')}. This is a guide only, and Analyze lawn works at any time.`;

const zoneOf = (photo) => String(photo?.zone || '').trim().toLowerCase();

/**
 * Advisory photo status. Never a refusal: `warning` is text for the sheet, null
 * when the minimum is met. `basis` says which rule judged it.
 *   shot list (the assessment was captured under it, or the gate is on and there is
 *   no assessment yet): the SHARED minimum (shared/lawn-photo-shots.json): `missing`
 *   are the shared helper's unmet minimum slots, by label, and the warning is the
 *   photo step's own hint.
 *   legacy: the interim rule (LEGACY_PHOTO_FLOOR), expressed with the shared zone sets.
 */
function evaluatePhotoFloor(photos, { shotList: underShotList = false } = {}) {
  const usable = (Array.isArray(photos) ? photos : []).filter((p) => p && p.quality_gate_passed !== false);
  if (underShotList) {
    const missing = shotList.missingMinimumSlots(usable.map(zoneOf));
    return {
      soft: true,
      basis: 'shot_list',
      count: usable.length,
      minPhotos: shotList.SHOT_MINIMUM,
      meetsFloor: missing.length === 0,
      missing,
      warning: missing.length ? shotListWarning(missing) : null,
    };
  }
  const hasWide = usable.some((p) => shotList.PAIRABLE_SHOT_ZONES.includes(zoneOf(p)));
  const hasCloseUp = usable.some((p) => shotList.NON_PAIRABLE_SHOT_ZONES.includes(zoneOf(p)));
  const missing = [];
  if (usable.length < LEGACY_PHOTO_FLOOR.minPhotos) missing.push('photos');
  if (!hasWide) missing.push('wide');
  if (!hasCloseUp) missing.push('close_up');
  const parts = [];
  if (missing.includes('photos')) parts.push(`${usable.length} of ${LEGACY_PHOTO_FLOOR.minPhotos} photos`);
  if (missing.includes('wide')) parts.push('no wide shot');
  if (missing.includes('close_up')) parts.push('no close-up');
  return {
    soft: true,
    basis: 'legacy',
    count: usable.length,
    minPhotos: LEGACY_PHOTO_FLOOR.minPhotos,
    meetsFloor: missing.length === 0,
    missing,
    warning: missing.length ? `Photo set is light (${parts.join(', ')}). You can still finish; more photos make a stronger read.` : null,
  };
}

// Whether the assessment was captured under the shot list: the marker the assess
// route stores beside each photo (lawn_assessments.photos[].photoVocabulary), or,
// for a row captured before the marker existed, the shared zone-vocabulary
// fallback. With no assessment yet, the gate decides.
function capturedUnderShotListRow(assessmentRow, photos) {
  if (!assessmentRow) return featureGates.gateEnvValue('GATE_LAWN_SHOT_LIST');
  let stored = assessmentRow.photos;
  if (typeof stored === 'string') {
    try { stored = JSON.parse(stored); } catch { stored = null; }
  }
  if (Array.isArray(stored) && stored.some((meta) => meta?.photoVocabulary === shotList.PHOTO_VOCABULARY)) return true;
  return shotList.capturedUnderShotList((Array.isArray(photos) ? photos : []).map(zoneOf));
}

// The context's photoStatus. No assessment yet: with the shot list live, the shared
// minimum as the target (nothing captured); with it off, null (as before). A failed
// photo read on an existing assessment reads as no status (recorded upstream).
function photoStatusFor(assessmentRow, photos) {
  if (!assessmentRow) return featureGates.gateEnvValue('GATE_LAWN_SHOT_LIST') ? evaluatePhotoFloor([], { shotList: true }) : null;
  if (!photos) return null;
  return evaluatePhotoFloor(photos, { shotList: capturedUnderShotListRow(assessmentRow, photos) });
}

async function loadLatestAssessment(svc, knex) {
  return knex('lawn_assessments')
    .where({ service_id: svc.id, customer_id: svc.customer_id })
    .orderBy('created_at', 'desc')
    .orderBy('updated_at', 'desc')
    .first();
}

// The advisory photo set. A failed read is recorded and reads as no photo status
// (no warning to show, nothing refused): the floor is advisory, so withholding it
// is neither more permissive nor blocking.
// Whether the customer report would accept this assessment for the visit. The
// report resolves its lawn assessment through the property-history resolver when
// GATE_LAWN_PROPERTY_HISTORY is on: installedForVisit picks the visit's installed
// row (resolveVisit rejects a link whose property differs from the visit's), and
// resolveLawnAssessmentAndHistory then requires historyForAssessment's current row
// to be that same assessment (property scope: a NULL property on either side, a
// customer with one property, a recorded move, all decided there). The SAME two
// calls decide it here, so an assessment captured before the office moved the visit
// to another property is not a usable confirmed assessment. With the gate off the
// report does no property check, and neither does this. Reads throw (callers fail
// closed).
async function assessmentUsableForReport(svc, assessmentRow, knex) {
  if (!featureGates.gateEnvValue('GATE_LAWN_PROPERTY_HISTORY')) return true;
  const history = require('./lawn-assessment-history');
  const installed = await history.installedForVisit({ customerId: svc.customer_id, serviceId: svc.id }, knex);
  if (!installed || String(installed.id) !== String(assessmentRow.id)) return false;
  const resolved = await history.historyForAssessment(installed, { knex });
  return !!resolved.current && String(resolved.current.id) === String(assessmentRow.id);
}

async function loadAssessmentPhotos(assessmentId, knex, readFailures) {
  try {
    return await knex('lawn_assessment_photos').where({ assessment_id: assessmentId }).select('zone', 'quality_gate_passed');
  } catch (err) {
    logger.warn(`[lawn-fast] photo status unavailable: ${err?.code || err?.name || 'Error'}`);
    readFailures.add('photo_status');
    return null;
  }
}

// ── planned products ────────────────────────────────────────────────────────

function parseConcentrationPct(raw) {
  const match = String(raw || '').match(/(\d+(?:\.\d+)?)\s*%/);
  if (!match) return null;
  const pct = Number(match[1]);
  return Number.isFinite(pct) && pct > 0 && pct <= 10 ? pct : null;
}

// GATE_LAWN_SPOT_RULES: the rate the program approved for a line the plan gave no rate (a
// spot row: the plan sizes none), from its staged protocol row (`ratePer1000` / `rateUnit`,
// the values v13SpotReference prints), so the sheet figures a spot amount from it rather
// than the catalog default. For a concentration-based surfactant ("0.25% v/v"), keeps
// ratePer1000 null and passes concentrationPct (+ carrierGalPer1000) so the sheet computes
// the true per-gallon rate and applied fl oz from the spot area.
function programRateFor(item, programRows) {
  if (!programRows) return {};
  const row = programRows.get(String(item.product.id));
  const water = carrierFor(item, row);
  if (!row || item.mix?.ratePer1000 != null) return water;
  if (row.gates?.concentration) {
    const concentrationPct = parseConcentrationPct(row.gates.concentration);
    if (concentrationPct == null) return water;
    // Nobody's rate: the usual water, which says nothing of how far the gallons went (`carrierAssumed`).
    if (!(Number(row.carrierGalPer1000) > 0)) return { concentrationPct, carrierGalPer1000: 2, carrierAssumed: true };
    return { concentrationPct, carrierGalPer1000: Number(row.carrierGalPer1000) };
  }
  // The plan's own spot rate first: it carries Tetrino's raised rate, the stored row does not.
  const rate = Number(item.spot?.ratePer1000 || row.ratePer1000);
  if (!(rate > 0) || !row.rateUnit) return water;
  return { ratePer1000: rate, rateUnit: row.rateUnit, ...water };
}

// What a pest takes that is not the row's own rate: a fire ant mound's ounces, whatever water they go in, and Arena's rate on grubs.
function pestDosesOf(item, programRows) {
  const { flOzPerMound, grubRatePer1000 } = programRows?.get(String(item.product.id))?.gates || {};
  return { ...(flOzPerMound && { flOzPerMound }), ...(grubRatePer1000 && { grubRatePer1000 }) };
}

// The water a spray's rate goes down in (owner 2026-12-26: every spray reads per gallon, amount = gallons / carrier x rate):
// the plan's own tank where it sized one, else the staged row's. `{}` when neither names it: never a guessed default.
function carrierFor(item, row) {
  if (/granul/i.test(item.applicationMethod || '')) return {};
  const { carrierGallons, treatedSqft } = item.mix || {};
  const planned = Number(carrierGallons) > 0 && Number(treatedSqft) > 0 ? Number(carrierGallons) / (Number(treatedSqft) / 1000) : null;
  const water = planned || Number(row?.carrierGalPer1000);
  return water > 0 ? { carrierGalPer1000: Number(water.toFixed(3)) } : {};
}

// Large patch November cut and reclaimed water: a nitrogen line the plan sized for a reduced target (or left at its full rate on
// a reclaimed lawn because it carries the pre-emergent or the winter potash) keeps the plan's note on the sheet (the planned row prints its
// gateNotes). GATE_LAWN_CHINCH_TETRINO_RATE: the Tetrino line the plan sized at the raised chinch rate keeps its note the same way.
// GATE_LAWN_DEC_LARGE_PATCH_K: so does the potassium bag the plan swapped in. Only those notes are carried: every other planned row is the
// payload it was. `{}` when the plan wrote none.
const NITROGEN_NOTE_KEYS = [FUNGUS_NITROGEN_NOTE_KEY, RECLAIMED_NITROGEN_NOTE_KEY, CHINCH_TETRINO_NOTE_KEY, PRODUCT_SWAP_NOTE_KEY];
function nitrogenNoteOf(item) {
  const texts = (Array.isArray(item.gateNotes) ? item.gateNotes : []).filter((note) => NITROGEN_NOTE_KEYS.includes(note?.key) && note.text).map((note) => note.text);
  return texts.length ? { gateNotes: texts } : {};
}

// With the treatment guide live, a weed mix whose limit read failed carries the guide's one wording
// (its products are released to the search, which the note names). The spot-rules note stands without it.
const unreadableWeedNote = (weedMix) => (featureGates.lawnTreatmentGuideLive() && weedMix.mode === 'unavailable'
  ? { ...weedMix, note: require('./lawn-treatment-guide').UNREADABLE_NOTE } : weedMix);

// GATE_LAWN_SPOT_RULES: the weed add-ons as one cap-aware entry (see lawn-weed-mix.js), as
// `{ weedMix }` to spread into plannedProducts, or `{}` (gate off, or no weed group). Its
// limit read is caught inside (mode 'unavailable'); only a defect lands in the catch here.
async function loadWeedMix({ addOns, svc, plan, knex, readFailures }) {
  if (!featureGates.lawnSpotRulesLive()) return {};
  try {
    const weedMix = await require('./lawn-weed-mix').buildWeedMix({ addOns, svc, structured: plan?.protocol?.structured, knex });
    return weedMix ? { weedMix: unreadableWeedNote(weedMix) } : {};
  } catch (err) {
    logger.warn(`[lawn-fast] weed mix unavailable for ${svc.id}: ${err?.code || err?.name || 'Error'}`);
    readFailures.add('weed_mix');
    return {};
  }
}

// GATE_LAWN_TREATMENT_GUIDE: the chinch bug product for this lawn, as `{ chinch }` to spread into
// plannedProducts (the standing "Chinch bugs found" entry, every month) or `{}` (gate off, no
// staged chinch rows). `chinch.item` is the add-on the tap opens, shaped like a plan add-on: the
// month's own add-on when the plan holds the product, else built from the program's staged row
// (an off-plan product the sheet records like any catalog product the technician adds), and only
// while the plan is eligible for the visit (the same rule the add-ons are built behind).
// Explicit structured confirmation for this visit only (never regex-inferred from prose notes,
// which can contain negated or historical mentions like "no chinch nymphs found").
function confirmedChinchNymphsFrom({ confirmedChinchNymphs } = {}) {
  return confirmedChinchNymphs === true;
}

async function loadChinch({ loaded, sheet, svc, knex, readFailures, confirmedChinchNymphs }) {
  // Only where the plan offers anything for this visit: an ineligible plan (no program applies, the
  // profile does not match the property, the protocol is not the visit's) offers no chinch product.
  if (!featureGates.lawnTreatmentGuideLive() || !loaded.eligible) return {};
  try {
    const chinch = await chinchOffer({ svc, structured: loaded.plan?.protocol?.structured, sheetAddOns: sheet.addOns, knex, confirmedChinchNymphs });
    return chinch ? { chinch } : {};
  } catch (err) {
    logger.warn(`[lawn-fast] chinch product unavailable for ${svc.id}: ${err?.code || err?.name || 'Error'}`);
    readFailures.add('treatment_guide');
    return {};
  }
}

// GATE_LAWN_TREATMENT_GUIDE: the month's add-ons a guide card may own (the fungicide, the caterpillar
// and the wetting-agent rows, by what their staged rows say), as `{ guidedProductIds }` or `{}`. The
// sheet holds their taps until the fresh guide has answered, so a card never finds its product
// already on the sheet. Pure; no limit read.
// `holds`: fungicideHolds for the visit.
function guidedProductIds(loaded, sheet, { takeAllMapped = false, successiveHeld = [] } = {}) {
  if (!featureGates.lawnTreatmentGuideLive() || !loaded.eligible) return {};
  const guide = require('./lawn-treatment-guide');
  const rows = require('./waveguard-plan-engine').v13ProtocolRows(loaded.plan?.protocol?.structured);
  const candidates = loaded.addOns.map((raw, i) => ({ raw, item: sheet.addOns[i] }));
  const picks = guide.pickAddOns(candidates, rows, { takeAllMapped, successiveHeld });
  return {
    guidedProductIds: Object.values(picks).filter(Boolean).map((pick) => pick.item.productId),
    // Every take-all fungicide of the month (a pick or not): the sheet never lists it with the plain add-ons. The large patch Artavia row the
    // pick passed over (Group 11 stacking on a take-all lawn) is held the same way.
    // A row at its label limit on applications in a row (a third Velista) is NOT held: the pick passes it over, but it stays on
    // the list and in the search, and the job card warns beside the amount (owner 2026-11-26: such alerts never stop the job).
    takeAllProductIds: [...guide.takeAllAddOns(candidates, rows), ...guide.group11HeldAddOns(candidates, rows, { takeAllMapped })].map((candidate) => candidate.item.productId),
  };
}

// The large patch Artavia rows passed over for Group 11 stacking (October to December, a lawn with take-all mapped or unknown), as
// `{ group11HeldProductIds }`. Computed on its own: it does not depend on GATE_LAWN_TREATMENT_GUIDE, on the visit being eligible for the
// guide, or on the chinch context read, so a gate that is off or a read that failed never lets the sheet list or search the row. The sheet
// treats these ids as blocked from the start (no list, no search), until a fresh guide answer replaces this with its own blocked list. If
// the staged rows cannot be read the ids are unknown and the key is left out (the guide, when it answers, still blocks the row).
// `holds` = fungicideHolds for this visit (its takeAllMapped is the Group 11 pass-over, released in December after a Velista run). A
// row at its label limit on applications in a row is never held here (owner 2026-11-26: an alert, never a stop).
async function group11HeldContext({ loaded, sheet, svc, knex, holds = null }) {
  try {
    if (featureGates.lawnV13Live?.() !== true) return {};
    const { takeAllMapped } = holds || await fungicideHolds({ svc, knex });
    if (!takeAllMapped) return {};
    const guide = require('./lawn-treatment-guide');
    const rows = require('./waveguard-plan-engine').v13ProtocolRows(loaded.plan?.protocol?.structured);
    const candidates = loaded.addOns.map((raw, i) => ({ raw, item: sheet.addOns[i] }));
    const held = guide.group11HeldAddOns(candidates, rows, { takeAllMapped }).map((candidate) => candidate.item.productId);
    return held.length ? { group11HeldProductIds: held } : {};
  } catch (err) {
    logger.warn(`[lawn-fast] Group 11 held rows unavailable for ${loaded?.plan ? 'a visit' : 'no plan'}: ${err?.code || err?.name || 'Error'}`);
    return {};
  }
}

/**
 * The month's take-all fungicide product ids for a visit, as a Set of lower-case ids (empty when the visit has no plan): the same
 * staged-row rule the guide answer's `takeAllProductIds` uses (`takeAllAddOns`). The completion asks it before it records a
 * `take_all` trouble area, so the sheet's hint alone never creates one.
 */
async function takeAllProductIdsFor(svc, knex = db) {
  return (await troubleTypeIdsFor(svc, knex)).takeAll;
}

// When the month's staged take-all row is liquid Headway Fungicide (EPA 100-1216), include its approved
// one-jug backpack generic Quali-Pro Strobe Pro SC (EPA 53883-418) so Fast Complete governs both in search
// and confirms `take_all` trouble areas when a tech logs Strobe Pro SC instead of Headway (owner 2026-12-18).
async function expandTakeAllSubstituteIds(takeAllCandidates, knex) {
  if (!Array.isArray(takeAllCandidates) || !takeAllCandidates.length) return [];
  if (!takeAllCandidates.some((candidate) => isHeadwayLiquidProduct(candidate?.raw?.product || candidate?.item))) return [];
  if (typeof knex !== 'function') return [];
  try {
    const rows = await savepointScope(knex, (k) => k('products_catalog')
      .where({ epa_reg_number: STROBE_PRO_SC_EPA, active: true, tech_selectable: true })
      .select('id', 'epa_reg_number', 'active', 'tech_selectable'));
    return (Array.isArray(rows) ? rows : [])
      .filter((row) => row?.id && String(row.epa_reg_number || '').trim() === STROBE_PRO_SC_EPA && row.active !== false && row.tech_selectable !== false)
      .map((row) => row.id);
  } catch {
    return [];
  }
}

async function takeAllIdsWithSubstitutes(candidates, rows, knex, { takeAllMapped = false, includeHeld = false } = {}) {
  const guide = require('./lawn-treatment-guide');
  const takeAll = guide.takeAllAddOns(candidates, rows);
  const held = includeHeld ? guide.group11HeldAddOns(candidates, rows, { takeAllMapped }) : [];
  const substituteIds = await expandTakeAllSubstituteIds(takeAll, knex);
  return [...new Set([...takeAll.map((candidate) => candidate.item.productId), ...held.map((candidate) => candidate.item.productId), ...substituteIds])];
}

async function mergeTakeAllProductIds({ guided, heldContext, loaded, sheet, readFailures, knex }) {
  if (readFailures.has('treatment_guide')) return {};
  const base = [...(guided.takeAllProductIds || []), ...(heldContext.group11HeldProductIds || [])];
  const subIds = loaded.eligible && featureGates.lawnTreatmentGuideLive()
    ? await expandTakeAllSubstituteIds(
      require('./lawn-treatment-guide').takeAllAddOns(
        loaded.addOns.map((raw, i) => ({ raw, item: sheet.addOns[i] })),
        require('./waveguard-plan-engine').v13ProtocolRows(loaded.plan?.protocol?.structured)
      ),
      knex
    )
    : [];
  if (!heldContext.group11HeldProductIds?.length && !subIds.length) return {};
  return { takeAllProductIds: [...new Set([...base, ...subIds])] };
}

function propagateSubstituteLimitState({ headwayId, subIds, limitWarned, unreadable }) {
  if (!headwayId || !subIds.length) return;
  const copyMap = (map) => {
    if (!map || !map[headwayId]) return;
    for (const subId of subIds) if (!map[subId]) map[subId] = map[headwayId];
  };
  copyMap(limitWarned);
  if (unreadable.includes(headwayId)) {
    for (const subId of subIds) if (!unreadable.includes(subId)) unreadable.push(subId);
  }
}

async function buildGuideProductIds({ guide, candidates, rows, offers, chinch, weedMix, takeAllMapped, knex }) {
  const takeAllCandidates = guide.takeAllAddOns(candidates, rows);
  const heldCandidates = guide.group11HeldAddOns(candidates, rows, { takeAllMapped });
  const subIds = await expandTakeAllSubstituteIds(takeAllCandidates, knex);
  const takeAll = [...new Set([...takeAllCandidates.map((c) => c.item.productId), ...heldCandidates.map((c) => c.item.productId), ...subIds])];
  const limitWarned = { ...guide.limitWarnedProducts({ offers, chinch, weedMix }) };
  const unreadable = [...guide.unreadableProductIds({ offers, chinch, weedMix })];
  const headwayMatch = takeAllCandidates.find((c) => isHeadwayLiquidProduct((c.raw && c.raw.product) || c.item));
  propagateSubstituteLimitState({ headwayId: headwayMatch ? headwayMatch.item.productId : null, subIds, limitWarned, unreadable });
  return { blocked: guide.blockedProductIds({ offers, chinch, weedMix }), limitWarned, unreadable, takeAll };
}

/**
 * What the completion confirms a trouble-type hint against, as `{ takeAll, chinch, chinchOnly }` (Sets of lower-case product ids): the month's take-all
 * fungicide rows (takeAllAddOns, plus approved liquid Headway substitute Strobe Pro SC) and the chinch ladder's rungs (the staged-row rule resolveChinch uses). Empty for a visit with no plan.
 */
async function troubleTypeIdsFor(svc, knex = db) {
  const empty = { takeAll: new Set(), chinch: new Set(), chinchOnly: new Set() };
  const loaded = await loadPlan(svc, knex);
  if (!loaded?.eligible) return empty;
  const guide = require('./lawn-treatment-guide');
  const sheet = await sheetPlanned(loaded, knex);
  const structured = loaded.plan?.protocol?.structured;
  const rows = require('./waveguard-plan-engine').v13ProtocolRows(structured);
  const candidates = loaded.addOns.map((raw, i) => ({ raw, item: sheet.addOns[i] }));
  const lower = (id) => String(id).toLowerCase();
  const ladder = await guide.chinchLadderSets({ structured, knex });
  const takeAllIds = await takeAllIdsWithSubstitutes(candidates, rows, knex);
  return {
    takeAll: new Set(takeAllIds.map(lower)),
    chinch: new Set(ladder.ladder.map(lower)),
    chinchOnly: new Set(ladder.only.map(lower)),
  };
}

async function chinchOffer({ svc, structured, sheetAddOns, knex, confirmedChinchNymphs }) {
  const guide = require('./lawn-treatment-guide');
  const found = await guide.resolveChinch({ svc, structured, knex, confirmedChinchNymphs: confirmedChinchNymphs === true });
  if (!found) return null;
  const itemFor = async (f) => {
    const key = String(f.productId).toLowerCase();
    const planned = sheetAddOns.find((addOn) => String(addOn.productId).toLowerCase() === key);
    let item = planned;
    if (!item) {
      const catalog = (await loadCatalogRows([f.productId], knex)).get(f.productId) || null;
      const entry = productRuleEntry(f.productId, catalog);
      const staged = f.stagedRow;
      const rate = Number(staged.rate_per_1000);
      const engine = require('./waveguard-plan-engine');
      const gates = typeof staged.gates === 'string' ? JSON.parse(staged.gates) : staged.gates;
      item = {
        productId: f.productId,
        name: f.name,
        applicationMethod: 'spot_treatment',
        amount: null,
        amountUnit: null,
        treatedSqft: null,
        areaUnit: null,
        ratePer1000: rate > 0 ? rate : null,
        rateUnit: rate > 0 ? staged.rate_unit || null : null,
        ...(Number(staged.carrier_gal_per_1000) > 0 ? { carrierGalPer1000: Number(staged.carrier_gal_per_1000) } : {}),
        approvedForReport: entry.approvedForReport,
        wateringRule: entry.rule,
        wateringSummary: entry.ruleSummary,
        mowHoldDays: entry.mowHoldDays,
        line: null,
        substituteFor: null,
        gateNotes: typeof engine.v13GateNotes === 'function' ? engine.v13GateNotes(gates, { monthNumber: visitMonthOf(svc) }).map((note) => note.text) : [],
      };
    }
    return item;
  };
  // The offer for one answer of the ladder: the add-on its tap opens (the month's own when the plan holds the product,
  // else built from the program's staged row: an off-plan product the sheet records like any catalog product the
  // technician adds), and why.
  const offerOf = async (f) => {
    const { rungIds, blockedIds, unreadableIds } = f;
    // limitedIds: the rungs whose own limit was read as forbidding (the sheet's search leaves out only these); absent when the limit read failed.
    const only = { ...(Array.isArray(f.limitedIds) ? { limitedIds: f.limitedIds } : {}), ...(f.limitMessages ? { limitMessages: f.limitMessages } : {}) };
    if (!f.productId) return { item: null, note: f.note, rungIds, blockedIds, unreadableIds, ...only };
    return { item: await itemFor(f), note: f.note, rungIds, blockedIds, unreadableIds, ...only };
  };
  return offerOf(found);
}

// The visit's month (1-12, ET).
const visitMonthOf = (svc) => Number(String(etCalendarDayOf(svc.scheduled_date) || '').slice(5, 7)) || null;

// The plan's lists for a recurring visit, raw: `{ plan, items, addOns }` (the completion defaults'
// planned rows and opt-in rows that name a product), or null when the completion-defaults gates are
// off. A failed plan read throws.
const TETRINO_NAME = 'Tetrino Insecticide';

function normalizedTetrinoScout(value) {
  const block = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  return {
    tetrinoTarget: String(block.tetrinoTarget || block.target || '').trim().toLowerCase(),
    tetrinoCurrentObservations: String(block.tetrinoCurrentObservations || block.currentObservations || '').trim().slice(0, 1000),
    tetrinoPressure: String(block.tetrinoPressure || block.pressure || '').trim().toLowerCase(),
    grubTimingEvidence: String(block.grubTimingEvidence || '').trim().slice(0, 1000),
    tetrinoApplied: block.tetrinoApplied === true || block.applied === true,
  };
}

// `applied`: when given, whether Tetrino is among the final submitted rows (tetrinoScoutFreezeFor reads it), not the sheet's own
// flag: an older sheet may send applied=false beside a Tetrino row now that the row is never refused (owner 2026-11-26).
function tetrinoScoutFreeze(lawnFast, { applied: onRows = null } = {}) {
  const scout = normalizedTetrinoScout(lawnFast?.tetrinoScout);
  if (!scout.tetrinoTarget) return {};
  const applied = typeof onRows === 'boolean' ? onRows : scout.tetrinoApplied;
  return { lawnTetrinoScout: {
    v: 1,
    target: scout.tetrinoTarget,
    currentObservations: scout.tetrinoCurrentObservations,
    pressure: scout.tetrinoPressure || null,
    grubTimingEvidence: scout.grubTimingEvidence || null,
    applied,
  } };
}

// The freeze above with `applied` read from the submitted rows (a catalog read by id). A failed read keeps the sheet's flag.
async function tetrinoScoutFreezeFor(lawnFast, products, knex = db) {
  if (!normalizedTetrinoScout(lawnFast?.tetrinoScout).tetrinoTarget) return {};
  const ids = (Array.isArray(products) ? products : []).map((row) => row?.productId).filter(isUuid);
  try {
    const hit = ids.length ? await knex('products_catalog').whereIn('id', ids).where({ name: TETRINO_NAME }).first('id') : null;
    return tetrinoScoutFreeze(lawnFast, { applied: !!hit });
  } catch (err) {
    logger.warn(`[lawn-fast] Tetrino catalog read failed at the freeze: ${err?.code || err?.name || 'Error'}`);
    return tetrinoScoutFreeze(lawnFast);
  }
}

// One visit is planned here, so its independent look-ups may overlap. The screens that plan many visits at once leave it at one.
const PLAN_READ_WIDTH = 4;

async function loadPlan(svc, knex, tetrinoScout) {
  if (!require('./lawn-completion-defaults').lawnCompletionDefaultsEnabled()) return null;
  const scout = normalizedTetrinoScout(tetrinoScout);
  const planner = require('./waveguard-plan-engine');
  const decision = typeof planner.tetrinoScoutDecision === 'function'
    ? planner.tetrinoScoutDecision(scout) : { eligible: false, highRateEligible: false };
  const plan = await planner.buildPlanForService(svc.id, {
    db: knex,
    includeCompletionDefaults: true,
    readWidth: PLAN_READ_WIDTH,
    ...scout,
    ...(decision.eligible ? { selectedConditionalProductNames: [TETRINO_NAME] } : {}),
  });
  const withProduct = (list) => (Array.isArray(list) ? list : []).filter((item) => item?.product?.id);
  // Only May's row waits for the scouting record (tetrinoDecision); the backup row of another month has no scouting block.
  const tetrinoLine = [...withProduct(plan?.mixCalculator?.items), ...withProduct(plan?.mixCalculator?.conditionalOptions)]
    .find((item) => item.product?.name === TETRINO_NAME && item.tetrinoDecision);
  const defaults = plan?.completionDefaults || {};
  return {
    plan,
    // The plan's own eligibility for this visit: the rule behind the items and the add-ons.
    eligible: defaults.eligible === true,
    items: withProduct(defaults.items),
    addOns: withProduct(defaults.addOns),
    monthLines: withProduct(defaults.monthLines),
    tetrinoScout: tetrinoLine ? {
      offered: true,
      decision,
      selected: tetrinoLine.selected === true,
      productId: tetrinoLine.product.id,
      productName: tetrinoLine.product.name,
      ratePer1000: tetrinoLine.mix?.ratePer1000 ?? null,
      rateUnit: tetrinoLine.mix?.rateUnit ?? null,
      warning: (plan?.propertyGate?.warnings || []).find((warning) => warning.productName === TETRINO_NAME)?.message || null,
    } : null,
  };
}

// The May scouting block belongs to the resolved v13 May program step (round 4
// on lawn_rounds_9 resolves to the same step). Tetrino can still be entered as
// a truthful manual actual on another visit, including an older/non-v13 plan;
// those paths never showed the scouting block and must not be retrofitted with
// its evidence requirement merely because the catalog product name matches.
function isV13MayTetrinoPlan(loaded) {
  const plan = loaded?.plan;
  const month = plan?.roundStep?.month ?? plan?.protocol?.structured?.window?.month ?? plan?.propertyGate?.month;
  return loaded?.tetrinoScout?.offered === true
    && plan?.protocol?.structured?.version === LAWN_V13_VERSION
    && (Number(month) === 5 || String(month || '').trim().toLowerCase() === 'may');
}

async function requiresTetrinoScoutEvidence(svc, knex, tetrinoScout) {
  try {
    return isV13MayTetrinoPlan(await loadPlan(svc, knex, tetrinoScout));
  } catch (err) {
    // Planning evidence is advisory to a manually entered actual. If the plan
    // cannot be resolved at submit, retain the truthful application instead of
    // turning this new scope check into a completion outage.
    logger.warn(`[lawn-fast] Tetrino evidence scope unavailable for ${svc.id}: ${err?.code || err?.name || 'Error'}`);
    return false;
  }
}

// What goes in the tank is on the sheet's per-gallon line, so these notes only repeat it (owner 2026-12-26). Every other note is kept.
const MIX_NOTE_KEYS = ['tankMixWith', 'concentration'];

// The plan's lists as the sheet reads them: `{ items, addOns }`, in the plan's order.
async function sheetPlanned({ plan, items, addOns }, knex) {
  const rows = await loadCatalogRows([...items, ...addOns].map((item) => String(item.product.id)), knex);
  const programRows = featureGates.lawnSpotRulesLive() ? require('./waveguard-plan-engine').v13ProtocolRows(plan?.protocol?.structured) : null;
  const plannedItem = (item) => {
    const entry = productRuleEntry(String(item.product.id), rows.get(String(item.product.id)) || null);
    return {
      productId: item.product.id,
      name: item.product.name || entry.name,
      applicationMethod: item.applicationMethod || null,
      amount: item.mix?.amount ?? null,
      amountUnit: item.mix?.amountUnit ?? null,
      // The treated area and planned rate exactly as the full form's completion defaults
      // prefill them (lawnPlanSelections reads mix.treatedSqft in square feet and
      // mix.ratePer1000 / mix.rateUnit): the same plan item, nothing computed here. null
      // when the plan carries none (never invented); /complete then asks for the area.
      treatedSqft: item.mix?.treatedSqft ?? null,
      areaUnit: item.mix?.treatedSqft != null ? 'sqft' : null,
      ratePer1000: item.mix?.ratePer1000 ?? null,
      rateUnit: item.mix?.rateUnit ?? null,
      ...programRateFor(item, programRows),
      ...pestDosesOf(item, programRows),
      ...nitrogenNoteOf(item),
      approvedForReport: entry.approvedForReport,
      wateringRule: entry.rule,
      wateringSummary: entry.ruleSummary,
      mowHoldDays: entry.mowHoldDays,
    };
  };
  return {
    items: items.map(plannedItem),
    addOns: addOns.map((item) => ({
      ...plannedItem(item),
      line: typeof item.raw === 'string' && item.raw.trim() ? item.raw.trim() : null,
      substituteFor: item.substitution?.originalProductName || null,
      gateNotes: (Array.isArray(item.gateNotes) ? item.gateNotes : []).filter((note) => !MIX_NOTE_KEYS.includes(note?.key)).map((note) => note?.text).filter((text) => typeof text === 'string' && text),
    })),
  };
}

// A recurring lawn with no WaveGuard tier has no program for its sheet to start with, and its month's own products still come first in the
// tabs (owner 2026-12-29), less what is never put first on any lawn: a take-all fungicide, which is for mapped areas only, and a Group 11 row
// this lawn is held from (`takeAllMapped`: fungicideHolds). `{ monthProductIds }`, or `{}`.
function monthOrderOf({ plan, monthLines }, { takeAllMapped }) {
  if (!monthLines.length) return {};
  const guide = require('./lawn-treatment-guide');
  const rows = require('./waveguard-plan-engine').v13ProtocolRows(plan?.protocol?.structured);
  const candidates = monthLines.map((raw) => ({ raw, item: { line: raw.raw } }));
  const notFirst = [...guide.takeAllAddOns(candidates, rows), ...guide.group11HeldAddOns(candidates, rows, { takeAllMapped })];
  return { monthProductIds: candidates.filter((candidate) => !notFirst.includes(candidate)).map(({ raw }) => raw.product.id) };
}

/**
 * The visit's planned products with each one's watering rule: `{ source, items,
 * unavailable }`. Only a recurring program appointment has a plan: with the
 * completion-defaults gates off, or on a visit that is not one (one-time,
 * per-application, callback, other), the list is empty and the sheet starts
 * blank. An UNKNOWN visit type (billing read failed) and a failed plan or
 * catalog read also give the empty list, with `unavailable` naming why, so the
 * sheet can say the defaults could not be loaded. Empty is never more permissive
 * than a loaded plan: the tech adds what they applied. Nothing here blocks
 * opening the sheet.
 */
async function loadPlannedProducts(svc, knex, visitType, readFailures, tetrinoScout, confirmedChinchNymphs) {
  const empty = (unavailable = null) => ({ source: null, items: [], addOns: [], unavailable });
  if (visitType === 'unknown') return empty('billing_mode_lookup_failed');
  // buildPlanForService keys the program off the CUSTOMER (tier / billing mode),
  // so it can return the seasonal recipe for a member's one-time or
  // per-application appointment. Only a recurring program appointment gets it.
  if (visitType !== 'recurring') return empty();
  try {
    const loaded = await loadPlan(svc, knex, tetrinoScout);
    if (!loaded) return empty();
    const sheet = await sheetPlanned(loaded, knex);
    const [weed, chinch, holds] = await readsNamingFailures(knex, readFailures, [
      (failures) => loadWeedMix({ addOns: loaded.addOns, svc, plan: loaded.plan, knex, readFailures: failures }),
      (failures) => loadChinch({ loaded, sheet, svc, knex, readFailures: failures, confirmedChinchNymphs }),
      () => fungicideHolds({ svc, knex }),
    ]);
    const guided = readFailures.has('treatment_guide') ? {} : guidedProductIds(loaded, sheet, holds);
    const heldContext = await group11HeldContext({ loaded, sheet, svc, knex, holds });
    // With the guide on, the sheet's search leaves out only a product it governs, and its governed set comes from the picks and
    // takeAllProductIds. So every held id rides takeAllProductIds too, also when there are no picks (completion defaults not
    // eligible for this property): held and not governed, the search would still list it.
    const governedHeld = await mergeTakeAllProductIds({ guided, heldContext, loaded, sheet, readFailures, knex });
    return {
      source: 'plan',
      unavailable: null,
      items: sheet.items,
      // The visit's month (1-12, ET), for the add-on row's title.
      month: visitMonthOf(svc),
      // The window's opt-in products as the same plan built them (the visit's
      // substitute, the plan's mix and method), offered as one-tap add-ons, with
      // the protocol's own words for when they go down and the plan's gate notes.
      addOns: sheet.addOns,
      ...monthOrderOf(loaded, holds),
      ...(loaded.tetrinoScout ? { tetrinoScout: loaded.tetrinoScout } : {}),
      ...weed,
      ...chinch,
      ...guided,
      ...heldContext,
      ...governedHeld,
      // GATE_LAWN_TROUBLE_AREAS: what the limit read needs (stripped from the payload by the context).
      ...(featureGates.lawnTroubleAreasLive() ? { troubleSeed: troubleSeedOf({ loaded, sheet, weed, chinch }) } : {}),
    };
  } catch (err) {
    logger.warn(`[lawn-fast] planned products unavailable for ${svc.id}: ${err?.code || err?.name || 'Error'}`);
    readFailures.add('planned_products');
    return empty('planned_products_lookup_failed');
  }
}

// readsTogether for reads that name their failures: each is handed its own list, added to `readFailures` in the order of the
// reads, so the sheet is told the same thing whichever one answers first.
async function readsNamingFailures(knex, readFailures, reads) {
  const named = reads.map(() => new Set());
  try {
    return await readsTogether(knex, reads.map((read, i) => () => read(named[i])));
  } finally {
    for (const failures of named) for (const name of failures) readFailures.add(name);
  }
}

// GATE_LAWN_TROUBLE_AREAS: the spot products whose yearly limits the context reads (`limitWarned`), and the staged rows the
// plan's limit reader needs. The weed group and the chinch rungs are left out: their decisions carry their own limit words.
function troubleSeedOf({ loaded, sheet, weed, chinch }) {
  const decided = new Set([
    ...(weed.weedMix?.groupProductIds || []),
    ...(chinch.chinch?.rungIds || []),
  ].map((id) => String(id).toLowerCase()));
  const products = [...sheet.items, ...sheet.addOns]
    .filter((item) => item.productId && item.applicationMethod === 'spot_treatment' && !decided.has(String(item.productId).toLowerCase()))
    .map((item) => ({ id: item.productId, name: item.name }));
  return { products, rows: require('./waveguard-plan-engine').v13ProtocolRows(loaded.plan?.protocol?.structured) };
}

// The height-of-cut capture is optional: a failed flag read hides it (false), the
// less permissive side, and is recorded. The shared isUserFeatureEnabled swallows
// its own query failure into the default, so the same predicate is read here to
// keep the failure visible.
async function loadTurfHeightCapture(technicianId, knex, readFailures) {
  if (!isUuid(technicianId)) return false;
  try {
    const row = await knex('user_feature_flags').where({ user_id: technicianId, flag_key: 'turf-height-capture' }).first('enabled');
    return row ? !!row.enabled : false;
  } catch {
    readFailures.add('turf_height_flag');
    return false;
  }
}

// The visit's latest assessment and whether Fast Complete may count it. A failed
// assessment read reads as "no confirmed assessment" (Complete stays disabled, and
// the submit preflight checks the database itself), never as confirmed. A confirmed
// assessment the report would reject (captured for the visit's former property) is
// unusable with the SAME verdict the submit enforces; a failed property check reads
// as unusable too.
async function loadAssessmentState(svc, knex, readFailures) {
  let assessmentRow = null;
  let assessmentReadFailed = false;
  let assessmentUnusable = null;
  try {
    assessmentRow = await loadLatestAssessment(svc, knex);
  } catch (err) {
    logger.warn(`[lawn-fast] assessment unavailable for ${svc.id}: ${err?.code || err?.name || 'Error'}`);
    assessmentReadFailed = true;
    readFailures.add('assessment');
  }
  if (assessmentRow && assessmentRow.confirmed_by_tech === true) {
    try {
      if (!(await assessmentUsableForReport(svc, assessmentRow, knex))) assessmentUnusable = 'property_scope';
    } catch (err) {
      logger.warn(`[lawn-fast] assessment property check unavailable for ${svc.id}: ${err?.code || err?.name || 'Error'}`);
      assessmentUnusable = 'property_check_failed';
      readFailures.add('assessment_property_check');
    }
  }
  return { assessmentRow, assessmentReadFailed, assessmentUnusable };
}

// GATE_LAWN_RAINFAST_WATCH (P31): a helpful extra for the technician. When the
// PRIOR lawn visit at this property recorded a rainfast retreat-check, the
// technician sees one fixed line on the sheet. The customer sentence promises
// nothing, so nothing depends on this line being shown (it is absent when the
// property-history gate is off, by design). The prior visit comes from the property-scoped history
// (the same resolver the completion defaults and the report copy use; it needs
// GATE_LAWN_PROPERTY_HISTORY, as the visit memory's own prior does), and its
// memory is read from THAT visit's record for THIS customer. Advisory and fail
// closed: any miss, a failed read or an unproven property is no line, and never
// a refusal or a read failure the sheet has to report.
async function loadReCheckNote(svc, knex) {
  if (typeof featureGates.lawnRainfastWatchLive !== 'function' || !featureGates.lawnRainfastWatchLive()
    || !featureGates.gateEnvValue('GATE_LAWN_PROPERTY_HISTORY')) return undefined;
  try {
    const history = require('./lawn-assessment-history');
    const prior = await history.historyBeforeVisit({
      customerId: svc.customer_id, scheduledService: svc, throughVisitDate: etCalendarDayOf(svc.scheduled_date),
    }, knex);
    const previous = prior?.previous;
    const recordId = previous?.history_record_id || previous?.service_record_id || null;
    if (!prior?.scope?.propertyId || !previous?.id || !recordId) return null;
    const row = await knex('service_records').where({ id: recordId, customer_id: svc.customer_id }).first('structured_notes');
    const { storedVisitMemoryFor } = require('./service-report/lawn-visit-memory');
    const line = require('./service-report/lawn-rainfast-watch').reCheckLine(storedVisitMemoryFor(row?.structured_notes, String(previous.id))?.retreatCheck);
    return line ? { line } : null;
  } catch (err) {
    logger.warn(`[lawn-fast] re-check note unavailable for ${svc.id}: ${err?.code || err?.name || 'Error'}`);
    return null;
  }
}

// GATE_LAWN_REPORT_FACTS: the keys the sheet reads to record what the report facts need. Built here, outside the
// context builder's decision path, as a small table of key -> live reader; a key exists only while its reader is live
// (off = byte-identical). `lawnReportTies`: the sheet records the standing chinch tap as a find only while the report
// ties are live. `lawnReportFacts`: the sheet names the spot rows whose area it recorded (lawnFast.spotAreas).
const REPORT_FACTS_CONTEXT_KEYS = Object.freeze([
  ['lawnReportTies', () => featureGates.lawnReportTiesLive()],
  ['lawnReportFacts', () => featureGates.lawnReportFactsLive()],
]);
function reportFactsContextKeys() {
  return Object.fromEntries(REPORT_FACTS_CONTEXT_KEYS.filter(([, live]) => live()).map(([key]) => [key, true]));
}


async function grassProductWarningsKey(svc, knex, profile = null) {
  const mod = require('./lawn-product-grass-warnings');
  const warnings = profile ? mod.activeGrassProductRules(profile) : await mod.buildGrassProductWarningContext(svc, knex);
  return warnings ? { grassProductWarnings: warnings } : {};
}

/**
 * The sheet's context for one scheduled service. `{ ok: false, reason }` for a
 * missing visit; an ineligible visit answers `eligible: false` with the reason
 * and the visit identity and skips the heavier reads.
 */
// The outcome that sends a visit to the full form, or null for the quick sheet. The eligibility's
// own reason comes first. Then the bermuda removal mix: it is one grouped selection the quick sheet
// has no UI for, so a visit that OFFERS it (decided from the visit's step eligibility, whatever the
// completion defaults say) takes the full form. A read error while checking it fails CLOSED to the
// full form (where the warning and the account check live), never an eligible quick sheet.
async function fullFormOutcome(knex, svc, reason, finished) {
  if (finished && reason !== 'profile_unavailable') return null;
  if (reason) return { reason };
  const mixOffered = await bermudaRemoval.stepOffered(knex, svc.id).catch((err) => {
    logger.warn(`[lawn-fast] bermuda eligibility unavailable for ${svc.id}: ${err?.code || err?.name || 'Error'}`);
    return true;
  });
  return mixOffered ? { reason: 'bermuda_removal', needsFullForm: BERMUDA_FULL_FORM_REASON } : null;
}

const LAWN_CAPTURE_MODES = ['lawn', 'lawn_highlight', 'yard'];

function loadHasPriorTreatmentZone(svc, knex) {
  return (async () => {
    try {
      if (!svc?.id) return {};
      const own = await knex('treatment_zone_maps')
        .where({ scheduled_service_id: svc.id })
        .whereIn('capture_mode', LAWN_CAPTURE_MODES)
        .first('id');
      if (own) return { hasCurrentTreatmentZone: true };
      const propertyId = svc.property_id || null;
      const reusableOutline = await require('./outline-reuse')
        .findReusablePropertyOutlineSummary({ knex, scheduledService: svc });
      if (!propertyId) return reusableOutline ? { reusableOutline } : {};
      const { isLawnTreatmentServiceType } = require('./lawn-treatment-visit');
      const priorRows = await knex('treatment_zone_maps as tzm')
        .join('scheduled_services as ss', 'ss.id', 'tzm.scheduled_service_id')
        .where('ss.property_id', propertyId)
        .where('ss.id', '<>', svc.id)
        .where('ss.status', 'completed')
        .whereIn('tzm.capture_mode', LAWN_CAPTURE_MODES)
        .modify((q) => { if (svc.scheduled_date) q.where('ss.scheduled_date', '<', svc.scheduled_date); })
        .orderBy('ss.scheduled_date', 'desc')
        .limit(10)
        .select('tzm.id', 'ss.service_type');
      const base = priorRows.some((r) => isLawnTreatmentServiceType(r.service_type))
        ? { hasPriorTreatmentZone: true }
        : {};
      return reusableOutline ? { ...base, reusableOutline } : base;
    } catch (err) {
      logger.warn(`[lawn-fast] treatment zone check unavailable for ${svc?.id}: ${err?.code || 'Error'}`);
      return {};
    }
  })();
}

const onSiteAtOf = (svc) => svc?.actual_start_time || svc?.arrived_at || svc?.check_in_time || null;

// `finished`: the products of a visit already finished (visit-late-products.js), so nothing about finishing it holds the sheet back.
async function buildLawnFastContext(serviceId, { knex = db, technicianId = null, sodAware, tetrinoScout, confirmedChinchNymphs, finished } = {}) {
  const base = await resolveLawnFastEligibility(serviceId, knex);
  if (!base.ok) return { ok: false, reason: base.reason };
  const { svc, profile, reason, visitType, readFailures } = base;
  // The technician rides the identity so a reassignment since the sheet opened is
  // caught at submit (recapVisitIdentityChanged compares it when sent).
  const service = { ...recapServiceIdentity(svc, profile), technicianId: svc.technician_id ?? null };
  // Why this visit takes the full form, if it does: the eligibility's own reason, or the bermuda
  // removal mix (fullFormOutcome).
  const fullForm = await fullFormOutcome(knex, svc, reason, finished);
  if (fullForm) return { ok: true, eligible: false, ...fullForm, visitType, service };

  const typed = !!profile.findingsType;
  const chinchNymphs = confirmedChinchNymphsFrom({ confirmedChinchNymphs, tetrinoScout });
  const grassWarnings = require('./lawn-product-grass-warnings');
  const [seen, planned, turfHeightCapture, mowDayCapture, reCheck, visitGrassProfile, priorTreatmentZoneField] = await readsNamingFailures(knex, readFailures, [
    async (failures) => {
      const state = await loadAssessmentState(svc, knex, failures);
      return { ...state, photos: state.assessmentRow ? await loadAssessmentPhotos(state.assessmentRow.id, knex, failures) : null };
    },
    (failures) => loadPlannedProducts(svc, knex, visitType, failures, tetrinoScout, chinchNymphs),
    (failures) => (typed ? false : loadTurfHeightCapture(technicianId, knex, failures)),
    () => require('./tech-mowing-day-capture').canShowTechMowDayCapture({ svc, knex }),
    () => loadReCheckNote(svc, knex),
    () => grassWarnings.loadVisitGrassProfile(svc, knex),
    () => loadHasPriorTreatmentZone(svc, knex),
  ]);
  const { assessmentRow, assessmentReadFailed, assessmentUnusable, photos } = seen;
  const { unavailable: plannedProductsUnavailable, troubleSeed, ...plannedProducts } = planned;
  const [sod, troubleBlock, grassWarningsKey] = await readsNamingFailures(knex, readFailures, [
    // The visit's new-sod holds, for a sod-aware sheet only (lawn-sod-sheet.js: `sodContextParts`).
    // An older sheet that did not send the signal: the legacy context exactly, no read of the sod record.
    (failures) => require('./lawn-sod-sheet').sodContextParts({ sodAware, svc, knex, readFailures: failures, plannedProducts, ruleFor: (row) => productRuleEntry(String(row.id), row) }),
    (failures) => require('./lawn-trouble-areas').buildContextBlock({ knex, svc, seed: troubleSeed, readFailures: failures }),
    () => grassProductWarningsKey(svc, knex, visitGrassProfile),
  ]);

  return {
    ok: true,
    eligible: true,
    reason: null,
    visitType,
    service,
    visitDate: etCalendarDayOf(svc.scheduled_date),
    // The completion profile's typed findings form (null when it has none). A one-time lawn
    // visit carries 'one_time_lawn_treatment': its photos are optional (preflightLawnFastCompletion).
    findingsType: profile.findingsType || null,
    // The height-of-cut capture is a lawn-visit feature the typed lawn form
    // never renders (mirrors /complete's turfHeightApplicable).
    turfHeightCapture,
    mowDayCapture,
    plannedProducts: sod.plannedProducts,
    // The banner, the held lines and the rooted tick, only for a home with a sod record that holds something today.
    ...sod.fields,
    // GATE_LAWN_SPOT_RULES: the sheet asks for a spot row's area (and holds Complete without
    // one). The key exists only while the gate is live, so gate off is byte-identical.
    ...(featureGates.lawnSpotRulesLive() ? { spotRules: true } : {}),
    // GATE_LAWN_TROUBLE_AREAS: the lawn's known trouble areas and the yearly-limit words of the plan's products
    // (lawn-trouble-areas.js). The key exists only while the gate is live, so gate off is byte-identical.
    ...troubleBlock,
    // GATE_LAWN_TREATMENT_GUIDE: the sheet reads the "Suggested from this lawn" cards once the
    // assessment is confirmed (the treatment-guide route). Only a visit with a plan has any, and
    // the key exists only while the gate is live, so gate off is byte-identical.
    // A visit whose program rows could not be read has no guide at all (the read failure is named), rather
    // than a guide that claims a clean "no chinch rows staged".
    // GATE_LAWN_SPOT_TARGET: the context also carries the closed lists of a spot fungicide / insecticide row's target (lawn-spot-target.js).
    ...(featureGates.lawnTreatmentGuideLive() && plannedProducts.source === 'plan' && !readFailures.has('treatment_guide') ? { treatmentGuide: true, ...require('./lawn-spot-target').contextKey() } : {}),
    // GATE_LAWN_REC_PREPARE: the sheet may start the lawn recommendation call before the Complete tap (the
    // prepare-recommendations route). The key exists only while the gate is live, so gate off is byte-identical.
    ...recPrepareContextKey(),
    // The sheet shows its Wrap-up section (a sheet from before the section was permanent still reads this key).
    wrapUp: true,
    // Grass & product label warnings (owner 2026-11-28, non-blocking): resolved for this lawn's grass profile.
    ...grassWarningsKey,
    // GATE_LAWN_REPORT_FACTS context keys (the standing chinch find, the recorded spot areas), present only while live.
    ...reportFactsContextKeys(),
    // Why the planned list is empty when it is empty because a read failed
    // (null otherwise), so the sheet can say defaults could not be loaded.
    plannedProductsUnavailable: plannedProductsUnavailable || null,
    // The application methods a product row may take, the lawn re-service
    // sheet's own list ({ value, label, common, requiresSqft }).
    methods: require('./lawn-reservice-fast-context').lawnMethodChoices(),
    // The assessment must be CONFIRMED before the visit completes; the sheet
    // reads `confirmed` to enable Complete.
    assessment: {
      exists: !!assessmentRow,
      id: assessmentRow?.id ?? null,
      confirmed: assessmentRow?.confirmed_by_tech === true && !assessmentUnusable,
      // Why a confirmed assessment is not usable (null otherwise): 'property_scope' =
      // the report would reject it for this visit's property; the tech analyzes again.
      unusableReason: assessmentUnusable,
      readFailed: assessmentReadFailed,
    },
    // Advisory only: a light photo set is a warning, never a refusal. null when the
    // photo read failed, or there is no assessment yet and the shot list is off.
    photoStatus: photoStatusFor(assessmentRow, photos),
    // Same-spot pairing needs the previous visit's front photo; no shared
    // lookup for lawn photos exists yet, so the context carries none.
    previousFrontPhoto: null,
    // Arrival timestamp for Screen-1 Time-on-Site clock fallback when the schedule row omits it.
    onSiteAt: onSiteAtOf(svc),
    // Optional treatment zone outline already saved for this visit or property (reused once traced).
    ...priorTreatmentZoneField,
    // P31: the prior visit's rainfast re-check line, or null. The key exists only
    // while GATE_LAWN_RAINFAST_WATCH is live, so gate off is byte-identical.
    ...(reCheck !== undefined ? { reCheck } : {}),
    // Names of the reads that failed while building this context ([] when none).
    readFailures: [...readFailures],
  };
}

// ── treatment guide ─────────────────────────────────────────────────────────

// GATE_LAWN_TROUBLE_AREAS: the lawn's active take_all areas (a stored area is server-confirmed; a cleared one is not active), less the
// places where the month's take-all product is closed by a limit. `[]` while the gate is off, as the card always had it; a failed read is
// `[]` too (the check-only card, never a guess).
async function takeAllAreasOn({ svc, knex }) {
  if (!featureGates.lawnTroubleAreasLive()) return [];
  try {
    // Every mapped take-all area stays on the card: a place at its yearly limit warns, never closes (owner 2026-10-30); the
    // sheet's limit warning names it.
    return (await require('./lawn-trouble-areas').loadActive(knex, await require('./lawn-trouble-areas').propertyOf(knex, svc))).filter((area) => area.type === 'take_all');
  } catch (err) {
    logger.warn(`[lawn-fast] take-all areas unavailable for ${svc.id}: ${err?.code || err?.name || 'Error'}`);
    return [];
  }
}

// Group 11 stacking (Headway label: no more than 2 consecutive QoI applications, owner 2026-10-23). A lawn with take-all had Artavia in
// September and Headway in October, so October's and December's large patch Artavia row is passed over for Velista. The window is October
// to December: January's Artavia starts a new large patch pair.
const GROUP11_MONTHS = Object.freeze([10, 11, 12]);

// True when the lawn has an active take-all trouble area on file, or when that cannot be told: the places gate is off (no store is read), the
// read failed, or the visit property does not resolve. Unknown counts as mapped, never as unmapped: the guide then suggests Velista, which works
// on large patch whether or not take-all is on the lawn, and never the azoxystrobin row for a lawn that may need to skip it.
async function takeAllMappedOn({ svc, knex }) {
  if (!featureGates.lawnTroubleAreasLive()) return true;
  try {
    const areas = require('./lawn-trouble-areas');
    const propertyId = await areas.propertyOf(knex, svc, { strict: true });
    if (!propertyId) {
      logger.warn(`[lawn-fast] visit property unresolved for ${svc.id}: take-all status unknown`);
      return true;
    }
    return (await areas.loadActive(knex, propertyId)).some((area) => area.type === 'take_all');
  } catch (err) {
    logger.warn(`[lawn-fast] take-all areas unavailable for ${svc.id}: ${err?.code || err?.name || 'Error'}`);
    return true;
  }
}

// Whether the guide passes over the large patch Artavia row for this visit: in the Group 11 window, on a lawn with take-all (or unknown).
async function group11PassOver({ svc, knex }) {
  return GROUP11_MONTHS.includes(visitMonthOf(svc)) && takeAllMappedOn({ svc, knex });
}

// The fungicide rows the guide passes over on this visit, as `{ takeAllMapped, successiveHeld }`:
//   - successiveHeld: the label limits on applications in a row that this lawn has reached (Velista: two; the approval
//     engine's own history read, SUCCESSIVE_USE_LIMITS, at the visit's property or the one its address resolves to). The
//     guide does not suggest the product and suggests the next fungicide. The product stays on the list and in the search;
//     the job card warns and the close-out records the finding (owner 2026-11-26: an alert never stops the job);
//   - takeAllMapped: the Group 11 pass-over above, EXCEPT when such a limit is reached and a record at this property
//     ended the Group 11 run: the lawn's latest fungicide application is placed here, each product of it has a group on
//     file and none is Group 11. That is the December case of the card: Artavia in September, Headway in October, Velista
//     in October and November. November's Velista ended the run, so December's Artavia row is the one offered. In
//     every other case both rows stay passed over.
// A history read that fails leaves every listed product unsuggested (nobody read its run) and leaves the Group 11
// pass-over as it was, the way an unread take-all status counts as mapped.
const GROUP11_RELEASE_MONTH = 12;
async function fungicideHolds({ svc, knex }) {
  const group11 = await group11PassOver({ svc, knex });
  const engine = require('./waveguard-approval-engine');
  let takeAllMapped = group11;
  let successiveHeld;
  try {
    const { reached, rowsByCategory, propertyId } = await engine.successiveLimitsReached(knex, {
      customerId: svc.customer_id, propertyId: svc.property_id || null, visit: svc, serviceDate: svc.scheduled_date, serviceId: svc.id || null, strict: true,
    });
    successiveHeld = reached.map((entry) => entry.limit);
    // December only: the card's one Artavia case. October's large patch pass stays Velista alone, and November's row is Velista.
    if (successiveHeld.length && visitMonthOf(svc) === GROUP11_RELEASE_MONTH && engine.latestApplicationEndsGroup(rowsByCategory.get('fungicide'), '11', { propertyId })) takeAllMapped = false;
  } catch (err) {
    logger.warn(`[lawn-fast] fungicide history unavailable for ${svc.id}: ${err?.code || err?.name || 'Error'}`);
    successiveHeld = [...engine.SUCCESSIVE_USE_LIMITS];
  }
  return { takeAllMapped, successiveHeld };
}

/**
 * GET /:serviceId/lawn-fast/treatment-guide?assessmentId=&weeds=: (`weeds`: the known weed keys the note names) the "Suggested from this lawn" cards for
 * the visit's CONFIRMED assessment (GATE_LAWN_TREATMENT_GUIDE, lawn-treatment-guide.js). The sheet
 * asks once the technician confirms; the plan is read again here so the cards name the same add-ons
 * the sheet lists, each one's limits read fresh. Read-only; nothing is added or recorded.
 * `{ ok: true, v: 1, assessmentId, cards, weedMix, takeAllProductIds }` (`takeAllProductIds` are the plan's take-all fungicide rows read now, which the
 * sheet prefers to the context's; `weedMix` is the Weed spots decision read fresh, the
 * sheet's one source for the weed entry, the weed card and the search exclusion; null when the month has no
 * weed group), `blockedProductIds` (the governed products the fresh read kept out because of a city hold, the Group 11 take-all
 * hold or the label prohibition: see lawn-treatment-guide.blockedProductIds), `limitWarned` (`{ [productId]: the limit's own words }`:
 * the products a yearly limit that was read closes; a WARNING, never a block, so they stay offered: see
 * lawn-treatment-guide.limitWarnedProducts), and `chinch` (the standing chinch tap's decision read fresh the same way: `{ item, note }`, or null
 * when the protocol stages no chinch product), or `{ ok: false, reason }`: disabled, invalid_assessment,
 * not_found, not_eligible, not_confirmed, not_usable. A plan or limit read that fails throws (a 500:
 * the sheet then shows no cards and works as before).
 */
async function buildLawnTreatmentGuide({ serviceId, assessmentId, knex = db, confirmedChinchNymphs, namedWeeds }) {
  if (!featureGates.lawnTreatmentGuideLive()) return { ok: false, reason: 'disabled' };
  if (!isUuid(assessmentId)) return { ok: false, reason: 'invalid_assessment' };
  const base = await resolveLawnFastEligibility(serviceId, knex);
  if (!base.ok) return { ok: false, reason: base.reason };
  const { svc, reason, visitType, readFailures } = base;
  if (reason) return { ok: false, reason: 'not_eligible' };
  const assessment = await knex('lawn_assessments').where({ id: assessmentId, service_id: svc.id, customer_id: svc.customer_id }).first();
  if (!assessment) return { ok: false, reason: 'not_found' };
  if (assessment.confirmed_by_tech !== true) return { ok: false, reason: 'not_confirmed' };
  if (!(await assessmentUsableForReport(svc, assessment, knex))) return { ok: false, reason: 'not_usable' };
  const guide = require('./lawn-treatment-guide');
  const result = (cards, weedMix = null, chinch = null, ids = {}) => ({
    ok: true, v: 1, assessmentId: assessment.id, cards, weedMix, chinch, blockedProductIds: ids.blocked || [], limitWarned: ids.limitWarned || {}, unreadableProductIds: ids.unreadable || [], unreadableNote: guide.UNREADABLE_NOTE,
    // The take-all fungicide rows of the plan as read now (an assignment or a substitution may have changed them since the sheet opened).
    takeAllProductIds: ids.takeAll || [],
  });
  // Only a recurring program visit has a plan, and so any product to suggest.
  const loaded = visitType === 'recurring' ? await loadPlan(svc, knex) : null;
  if (!loaded) return result([]);

  const structured = loaded.plan?.protocol?.structured;
  const sheet = await sheetPlanned(loaded, knex);
  const rows = require('./waveguard-plan-engine').v13ProtocolRows(structured);
  const weedMix = (await loadWeedMix({ addOns: loaded.addOns, svc, plan: loaded.plan, knex, readFailures })).weedMix || null;
  // loadWeedMix catches a defect into readFailures for the context's sake; here that would read as "no weed group".
  if (readFailures.has('weed_mix')) throw new Error('weed mix unavailable');
  const candidates = loaded.addOns.map((raw, i) => ({ raw, item: sheet.addOns[i] }));
  const { takeAllMapped, successiveHeld } = await fungicideHolds({ svc, knex });
  const chinchNymphs = confirmedChinchNymphsFrom({ confirmedChinchNymphs, assessment });
  const [offers, chinch] = await Promise.all([
    guide.addOnOffers({ candidates, rows, svc, knex, takeAllMapped, successiveHeld }),
    loaded.eligible ? chinchOffer({ svc, structured, sheetAddOns: sheet.addOns, knex, confirmedChinchNymphs: chinchNymphs }) : null,
  ]);
  // A read that throws fails the request (the sheet then follows the context's decisions); only a
  // missing run row, which a legacy assessment legitimately has, reads as no run.
  const run = (await require('./lawn-visit-runs').loadRun(assessment.id, knex)) || null;
  const guideIds = await buildGuideProductIds({ guide, candidates, rows, offers, chinch, weedMix, takeAllMapped, knex });
  return result(guide.buildCards({
    signals: guide.signalsFromAssessment(assessment, run),
    month: visitMonthOf(svc),
    offers: { ...offers, chinch },
    weeds: guide.weedOffer(weedMix, sheet.addOns),
    namedWeeds,
    // GATE_LAWN_TROUBLE_AREAS: the lawn's take-all areas on file (server-confirmed, active).
    troubleAreas: await takeAllAreasOn({ svc, knex }),
  }), weedMix, chinch, guideIds);
}

// ── completion preflight ────────────────────────────────────────────────────

// The visit identity a lawn Fast Complete submit must echo back: the `service`
// object of the context. /complete compares it to the locked row
// (recapVisitIdentityChanged) and refuses 409 visit_identity_changed when the
// customer, property, catalog service, type, date, address, callback flag or
// technician changed since the sheet opened. That comparison only checks keys the
// client sent, so the submit must send EVERY key it compares: pest-recap's list
// plus the technician. A key that is null in the context is echoed as null; the
// KEY is required, not a truthy value.
const REQUIRED_IDENTITY_KEYS = Object.freeze([...RECAP_COMPARED_IDENTITY_KEYS, 'technicianId']);
const expectedVisitIncomplete = (expectedVisit) => !expectedVisit || typeof expectedVisit !== 'object'
  || Array.isArray(expectedVisit) || REQUIRED_IDENTITY_KEYS.some((key) => !(key in expectedVisit));

const lawnFastEchoMissing = (lawnFast) => !lawnFast || typeof lawnFast !== 'object' || Array.isArray(lawnFast) || !('visitType' in lawnFast);

// The refusal for a visit type that cannot be confirmed or has changed since the sheet
// opened (see preflightLawnFastCompletion), or null.
function visitTypeRefusal(verdict, lawnFast) {
  if (verdict.readFailures.has('billing_mode')) {
    return {
      status: 503,
      payload: { error: 'Could not verify the visit type for this service. Try again in a moment.', code: 'lawn_fast_visit_type_unavailable' },
    };
  }
  if (lawnFast.visitType !== verdict.visitType) {
    return {
      status: 409,
      payload: {
        error: 'This visit changed since it was opened. Close and reopen it to review the current plan before completing.',
        code: 'visit_identity_changed',
        reason: 'visit_type_changed',
      },
    };
  }
  return null;
}

/**
 * Preflight for a /complete body carrying a `lawnFast` block. Returns
 * `{ status, payload }` (the shape preflightLawnAssessmentCompletion returns) to
 * refuse, or null to proceed. Order: gate (always, first), then an incomplete outcome
 * is exempt from the rest; otherwise visit identity echoed, visit type echoed,
 * eligible visit, visit type recomputed, confirmed assessment. The same visit-type
 * verdict is enforced again under the completion lock
 * (assertLawnFastVisitTypeUnderLock); that locked check is the authority. The photo floor is never checked here (advisory; see
 * evaluatePhotoFloor).
 *
 * It runs only on a FRESH completion attempt (the caller's claim.action ===
 * 'proceed'); a replay of a stored result and a resume of a committed completion
 * return before it, so a retry of an already-completed submit under its own
 * idempotency key never reaches it. A visit whose status is already 'completed'
 * is still let through (a fresh key on a completed visit is the main flow's
 * to answer: service_already_completed), the only status allowed.
 *
 * The submit's `lawnFast` block must echo the context's `visitType` (the sheet must
 * send `lawnFast: { visitType }` from the context it opened with): the preflight
 * recomputes it with the same strict reads and compares.
 *   block or visitType key missing                400 lawn_fast_expected_visit_required (correctable)
 *   billing read failed at submit                  503 lawn_fast_visit_type_unavailable (retry, same key)
 *   type changed since open (or echoed 'unknown')  409 visit_identity_changed, reason
 *                                                  visit_type_changed (terminal: the main flow's own
 *                                                  changed-visit code, so the hook treats it the same)
 *
 * Outcome of every reason lawnFastIneligibleReason can return at submit:
 *   profile_unavailable                          503 (retry, same key; a transient lookup failure)
 *   not_lawn, lawn_re_service, assessment_visit,
 *   project_backed, has_companions, grouped_visit,
 *   area_addon_attached (the visit carries an area add-on row),
 *   terminal_status (cancelled, skipped, no_show,
 *     incomplete, rescheduled)                   409 lawn_fast_not_eligible (terminal)
 *   terminal_status when status is 'completed'   allowed (see above)
 * cancelled / skipped / no_show / a future date are also refused earlier by the
 * main completion flow with their own codes.
 *
 * Status codes are chosen for the shared client hook (completionFailureOutcome):
 * a 409 gate/eligibility/identity refusal is terminal (the tech leaves for the
 * schedule or full form); a 400 missing/unconfirmed assessment is correctable
 * (confirm, then resubmit under a fresh key).
 *
 * With GATE_LAWN_TROUBLE_AREAS live the last check is the places a sheet from before 2026-12-26 may still send: one off the
 * closed list is refused (400 lawn_place_invalid, lawn-trouble-areas.js preflightPlaces); none is ever asked for. A yearly limit is never refused: the sheet warns and the closeout audit tells the office.
 *
 * An incomplete visit OUTCOME is not judged (nothing to confirm; the quick sheet
 * only submits completed), like the lawn assessment preflight.
 */
// The Tetrino row's rate per 1,000 sq ft in fl oz: its stated rate, else its typed amount (fl oz or gal) over its area. NaN when
// neither can be read. Only the warning above reads it.
function tetrinoRatePer1000(row) {
  const rate = Number(row?.rate);
  if (Number.isFinite(rate) && rate > 0) return rate;
  const amount = Number(row?.totalAmount);
  const area = Number(row?.areaValue);
  if (!(amount > 0) || !(area > 0) || (row?.areaUnit && row.areaUnit !== 'sqft')) return NaN;
  const unit = String(row?.amountUnit || '').toLowerCase().replace(/\s+/g, '');
  const flOz = unit === 'gal' ? amount * 128 : unit === 'floz' || unit === 'fl_oz' ? amount : NaN;
  return (flOz / area) * 1000;
}

// Why the submitted assessment cannot complete this visit, or null.
async function assessmentRefusal({ knex, svc, lawnAssessmentId }) {
  // lawn_assessments.id is a uuid column: a malformed id is not this visit's
  // assessment (and must not reach the query as a 22P02 500).
  const assessment = isUuid(lawnAssessmentId)
    ? await knex('lawn_assessments')
      .where({ id: lawnAssessmentId, service_id: svc.id, customer_id: svc.customer_id })
      .first('id', 'confirmed_by_tech')
    : null;
  if (!assessment) {
    return {
      status: 400,
      payload: {
        error: 'Analyze and confirm the lawn assessment before completing this visit.',
        code: 'lawn_fast_assessment_required',
      },
    };
  }
  if (assessment.confirmed_by_tech !== true) {
    return {
      status: 400,
      payload: {
        error: 'Confirm the lawn assessment before completing this service so it appears in the customer report.',
        code: 'lawn_assessment_unconfirmed',
        lawnAssessmentId: assessment.id,
      },
    };
  }
  // The customer report must be able to use it: the SAME property-scope verdict the
  // context reports (assessmentUsableForReport). A failed check throws, never passes.
  if (!(await assessmentUsableForReport(svc, assessment, knex))) {
    return {
      status: 400,
      payload: {
        error: 'This lawn assessment was captured for a different property than this visit. Analyze and confirm it again for this visit.',
        code: 'lawn_fast_assessment_required',
        reason: 'property_scope',
      },
    };
  }
  return null;
}

async function preflightLawnFastCompletion({ knex = db, svc, lawnAssessmentId = null, isIncompleteVisit = false, expectedVisit = null, lawnFast = null, products = null, technicianNotes } = {}) {
  // The dark gate comes FIRST: any /complete carrying a lawnFast block is refused while
  // the gate is off, whatever its outcome.
  if (!featureGates.lawnFastCompleteLive()) {
    return {
      status: 409,
      payload: { error: 'Lawn Fast Complete is not available. Use the full completion form.', code: 'lawn_fast_disabled' },
    };
  }
  // An incomplete OUTCOME records no products and has no assessment to confirm, so the
  // identity echo, the visit-type check, eligibility and the assessment checks are exempt
  // (the main flow's own checks, including its expectedVisit compare when sent, still run).
  if (isIncompleteVisit) return null;
  if (expectedVisitIncomplete(expectedVisit)) {
    return {
      status: 400,
      payload: {
        error: 'Reopen this visit from the schedule so the sheet can confirm it is still the same visit.',
        code: 'lawn_fast_expected_visit_required',
      },
    };
  }
  // The visit type the sheet opened with must be echoed too (the key, like the identity
  // keys): the planned recipe it preselected belongs to that type.
  if (lawnFastEchoMissing(lawnFast)) {
    return {
      status: 400,
      payload: {
        error: 'Reopen this visit from the schedule so the sheet can confirm it is still the same visit.',
        code: 'lawn_fast_expected_visit_required',
      },
    };
  }
  const verdict = await resolveLawnFastEligibility(svc.id, knex, { allowStatuses: ['completed'] });
  if (!verdict.ok) {
    return { status: 404, payload: { error: 'Service not found', code: 'lawn_fast_not_found' } };
  }
  if (verdict.reason === 'profile_unavailable') {
    return {
      status: 503,
      payload: { error: 'Could not verify the completion type for this service. Try again in a moment.', code: 'completion_profile_lookup_failed' },
    };
  }
  if (verdict.reason) {
    return {
      status: 409,
      payload: {
        error: 'This visit cannot be completed on the quick sheet. Use the full completion form.',
        code: 'lawn_fast_not_eligible',
        reason: verdict.reason,
      },
    };
  }
  // The visit type is recomputed with the SAME function and the SAME strict reads the
  // context used (billing lane + strict profile). If the billing read failed the type
  // cannot be known now, so nothing is accepted (503, retry). Otherwise the echoed type
  // must equal it: the office may have moved the customer to per-application billing, or
  // changed the profile's billing type, while the sheet was open, and the recipe it
  // preselected then no longer applies. An echoed 'unknown' (the context could not tell)
  // can never equal a successful recompute, so it is refused as changed too.
  const typeRefusal = visitTypeRefusal(verdict, lawnFast);
  if (typeRefusal) return typeRefusal;
  // A one-time lawn service may complete with no photos (owner 2026-12-24). An assessment that is sent is judged like any other.
  const photosOptional = verdict.profile?.findingsType === 'one_time_lawn_treatment';
  const refusal = photosOptional && !lawnAssessmentId ? null : await assessmentRefusal({ knex, svc, lawnAssessmentId });
  if (refusal) return refusal;
  const productIds = (Array.isArray(products) ? products : []).map((row) => row?.productId).filter(isUuid);
  const tetrino = productIds.length ? await knex('products_catalog').whereIn('id', productIds).where({ name: TETRINO_NAME }).first('id') : null;
  // Tetrino without the May scout record, or at the high rate without high chinch pressure: a warning in the log, never a
  // refusal (owner 2026-11-26, "everything should only be warned, never blocked from using, for now"). The sheet still asks
  // for the scout record; the visit completes either way.
  if (tetrino && await requiresTetrinoScoutEvidence(svc, knex, lawnFast?.tetrinoScout)) {
    const scout = normalizedTetrinoScout(lawnFast?.tetrinoScout);
    const decision = require('./waveguard-plan-engine').tetrinoScoutDecision(scout);
    const applied = (products || []).find((row) => String(row?.productId).toLowerCase() === String(tetrino.id).toLowerCase());
    // Tetrino is on the submitted products, so it was applied, whatever an older sheet sent as tetrinoApplied.
    if (!decision.eligible) logger.warn(`[lawn-fast] Tetrino on ${svc.id} without the scout record (warning only)`);
    // Judged on its own: a high dose with no scout record warns twice.
    if (tetrinoRatePer1000(applied) > 0.367 && !decision.highRateEligible) logger.warn(`[lawn-fast] high Tetrino rate on ${svc.id} without high chinch pressure (warning only)`);
  }
  // An empty list that claims "every planned product is held by new sod" is re-judged by the server
  // (lawn-sod-sheet.js checkNoProductNote), else the rest of the preflight:
  // GATE_LAWN_TROUBLE_AREAS: a place a sheet still sends is on the closed list (lawn-trouble-areas.js preflightPlaces).
  return require('./lawn-sod-sheet').checkNoProductNote({
    knex, svc, products, technicianNotes,
    next: () => require('./lawn-trouble-areas').preflightPlaces({ knex, svc, products }),
  });
}

// The visit type re-judged INSIDE the completion transaction, beside the main flow's
// locked-row identity compare: billing_mode is read from the LOCKED customer row
// (the existing FOR SHARE read selects it), the profile with the strict resolver on the
// transaction, and the same lawnFastVisitType result is compared with the type the
// sheet echoed. A change since the unlocked preflight (the office moved the customer
// to per-application billing, say) aborts with visit_identity_changed / visit_type_changed
// through the main flow's own error path. A failed read aborts retryably
// (lawn_fast_visit_type_unavailable, 503), never passes. A profile edit racing the commit
// is out of scope: the profile is catalog data this transaction does not lock. Nothing
// runs for a request without a lawnFast block.
async function assertLawnFastVisitTypeUnderLock({ trx, lockedCustomer, lockedSvc, lawnFast }) {
  if (lawnFast === null || lawnFast === undefined) return;
  const unavailable = () => Object.assign(new Error('lawn fast visit type unavailable'), { code: 'lawn_fast_visit_type_unavailable' });
  if (!lockedCustomer || !('billing_mode' in lockedCustomer) || !lockedSvc) throw unavailable();
  let profile;
  try {
    profile = await require('./service-completion-profiles').resolveCompletionProfileForScheduledService(lockedSvc, trx, { strict: true });
  } catch (err) {
    logger.warn(`[lawn-fast] visit type unavailable under the completion lock for ${lockedSvc.id}: ${err?.code || err?.name || 'Error'}`);
    throw unavailable();
  }
  const visitType = lawnFastVisitType(profile, lockedCustomer.billing_mode || null, lockedSvc.is_callback === true);
  if (!lawnFast || typeof lawnFast !== 'object' || lawnFast.visitType !== visitType) {
    throw Object.assign(new Error('visit type changed during completion'), { code: 'visit_identity_changed', reason: 'visit_type_changed' });
  }
}

// GATE_LAWN_REC_PREPARE (report speed plan step 4, owner 2026-11-19): start the completion's lawn recommendation call
// before the Complete tap, for the products the sheet is about to record. The answer stays in memory and the completion
// uses it only when the saved rows match (knowledge-bridge.js prepareAssessmentRecommendations). The checks are the
// treatment guide's: the visit is one the sheet can complete, and the assessment is this visit's, confirmed and usable
// for its report. Each product reads as the completion saves a sheet row: the catalog's name and category. A product
// the completion would refuse (not in the catalog, or inactive) fails the request. Writes nothing and sends nothing.
const recPrepareContextKey = () => (featureGates.lawnRecPrepareLive() ? { recPrepare: true } : {});
const MAX_PREPARE_PRODUCTS = 40;
async function prepareLawnRecommendations({ serviceId, assessmentId, productIds, knex = db }) {
  if (!featureGates.lawnRecPrepareLive()) return { ok: false, reason: 'disabled' };
  if (!isUuid(assessmentId)) return { ok: false, reason: 'invalid_assessment' };
  if (!Array.isArray(productIds) || productIds.length > MAX_PREPARE_PRODUCTS || !productIds.every(isUuid)) return { ok: false, reason: 'invalid_products' };
  const base = await resolveLawnFastEligibility(serviceId, knex, { withVisitType: false });
  if (!base.ok) return { ok: false, reason: base.reason };
  if (base.reason) return { ok: false, reason: 'not_eligible' };
  const { svc } = base;
  const assessment = await knex('lawn_assessments').where({ id: assessmentId, service_id: svc.id, customer_id: svc.customer_id }).first();
  if (!assessment) return { ok: false, reason: 'not_found' };
  if (assessment.confirmed_by_tech !== true) return { ok: false, reason: 'not_confirmed' };
  if (!(await assessmentUsableForReport(svc, assessment, knex))) return { ok: false, reason: 'not_usable' };
  const ids = [...new Set(productIds.map((id) => id.toLowerCase()))];
  const catalog = ids.length ? await knex('products_catalog').whereIn('id', ids).select('id', 'name', 'category', 'active') : [];
  // The completion's own two refusals: a product the catalog does not hold, and an inactive one.
  if (catalog.length !== ids.length || catalog.some((product) => product.active === false)) return { ok: false, reason: 'invalid_products' };
  const planned = catalog.map((product) => ({ product_name: product.name, product_category: product.category || null }));
  const { started } = await require('./knowledge-bridge').prepareAssessmentRecommendations(assessment.id, planned);
  return { ok: true, started };
}

module.exports = {
  NON_CHEMICAL_LAWN_SERVICE_KEYS,
  LEGACY_PHOTO_FLOOR,
  isUuid,
  BILLING_MODE_UNKNOWN,
  lawnFastVisitType,
  REQUIRED_IDENTITY_KEYS,
  lawnFastIneligibleReason,
  resolveLawnFastEligibility,
  evaluatePhotoFloor,
  buildLawnFastContext,
  buildLawnFastWateringPreview,
  buildLawnTreatmentGuide,
  confirmedChinchNymphsFrom,
  chinchOffer,
  prepareLawnRecommendations,
  takeAllMappedOn,
  group11PassOver,
  fungicideHolds,
  loadPlannedProducts,
  guidedProductIds,
  group11HeldContext,
  takeAllProductIdsFor,
  troubleTypeIdsFor,
  programRateFor,
  preflightLawnFastCompletion,
  normalizedTetrinoScout,
  tetrinoScoutFreeze,
  tetrinoScoutFreezeFor,
  assertLawnFastVisitTypeUnderLock,
};
