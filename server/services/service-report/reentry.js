const db = require('../../models/db');
const { lateLinesOut } = require('../lawn-weed-mix');
const { DEFAULT_TIME_ZONE, formatReadyTime, normalizeDate } = require('./time-format');
const { normalizeAdvisoryForTreatmentScope, parseJsonObject, resolveTracedExteriorZone } = require('./report-data');
const { isSprayApplicationMethod } = require('./service-line-configs');
const { typedTreatmentEvidenceForRecord } = require('./activity-indicators');
const { frozenReentryForRecord, reentryCondition } = require('./lawn-report-facts');
const { reentrySetByHand } = require('../reentry-label-seed');

function addMinutes(date, minutes) {
  return new Date(date.getTime() + (minutes * 60 * 1000));
}

function numericMinutes(value) {
  if (value === null || value === undefined || value === '') return 0;
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(0, Math.round(n)) : 0;
}

function latestDate(values) {
  return values
    .map(normalizeDate)
    .filter(Boolean)
    .sort((a, b) => b.getTime() - a.getTime())[0] || null;
}

const UNTIL_DRY = 'until_dry';

function buildTarget(key, label, anchorDate, durationMin, now) {
  // The labels say until dry (reentry_until_dry, reentry-label-seed.js): no time, and never "ready" by the clock.
  if (durationMin === UNTIL_DRY) return { key, label, untilDry: true, statusAtGeneratedAt: 'pending' };
  const readyAt = addMinutes(anchorDate, durationMin);
  return {
    key,
    label,
    durationMin,
    readyAt: readyAt.toISOString(),
    statusAtGeneratedAt: readyAt.getTime() <= now.getTime() ? 'ready' : 'pending',
  };
}

function buildIrrigationReadyAt(anchorDate, irrigationHoldHr) {
  const hours = Number(irrigationHoldHr);
  if (!Number.isFinite(hours) || hours <= 0) return undefined;
  return addMinutes(anchorDate, Math.round(hours * 60)).toISOString();
}

function buildReentrySummary(targets, now, timeZone = DEFAULT_TIME_ZONE) {
  const pending = targets.filter((target) => target.untilDry || Date.parse(target.readyAt) > now.getTime());
  if (!pending.length) return 'Treated areas are ready for normal use.';
  if (pending.length > 1 && pending.every((target) => target.untilDry)) return `${pending[0].label} and ${pending[1].label.toLowerCase()} ready once dry.`;
  return pending
    .map((target) => (target.untilDry ? `${target.label} ready once dry` : `${target.label} ready at ${formatReadyTime(target.readyAt, timeZone)}`))
    .join('. ') + '.';
}

// Read-time application verdict for the dynamic context — the same rule the
// report payload publishes as applicationMade. A caller may hand it in
// (record.treatmentEvidence); otherwise it is derived from the loaded product
// rows: a spray-class method is evidence, a failed load or product rows with
// only non-spray methods (bait, station, injection — product identity is not
// loaded here) leave it unknown, and no rows at all means none (codex P1 r11
// #3701). Unknown never zeroes anything.
// Methods with no dry-down concept whose identity needs no product lookup:
// a bait placement or trunk injection is definitely not spray evidence. A
// station_check row is left unknown here — a registered liquid recorded under
// the client's defaulted station_check counts as an application, and this
// path does not load product identity (local audit P1 on #3701).
const DEFINITE_NON_DRY_DOWN_METHODS = new Set(['bait_placement', 'trunk_injection']);

function reentryTreatmentEvidence(record, applications) {
  if (record?.treatmentEvidence !== undefined) return record.treatmentEvidence;
  const methods = applications.map((app) => String(app.application_method || app.method || app.applicationMethod || '').toLowerCase());
  if (methods.some((method) => isSprayApplicationMethod(method))) return true;
  // Typed closeouts record dry-down-capable work in the frozen snapshot with
  // no product row required — the same primary + companion evidence the
  // report payload uses (codex P1 r14 #3701).
  if (typedTreatmentEvidenceForRecord(record).dryDown) return true;
  if (record?.applicationsLoadFailed) return undefined;
  if (!applications.length) return false;
  return methods.every((method) => DEFINITE_NON_DRY_DOWN_METHODS.has(method)) ? false : undefined;
}

// A lawn visit whose re-entry rule was frozen at completion (GATE_LAWN_REPORT_FACTS, lawn-report-facts.js)
// reads as a CONDITION from the products applied, never a clock: no targets, no ready-at time, no
// countdown. Rendered only from the record, whatever any gate says. A record with no frozen rule (or the
// marked 'default'), or one an admin corrected afterwards (reentry_adjusted, the minutes then stand), takes
// the clock path below exactly as before.
function frozenConditionContext(record, anchorDate, now) {
  const rule = frozenReentryForRecord(record);
  if (!rule) return undefined;
  const displayTimezone = record?.timezone || record?.property_timezone || DEFAULT_TIME_ZONE;
  const condition = reentryCondition(rule);
  if (!condition) return undefined;
  return {
    ...(anchorDate ? { anchorAppliedAt: anchorDate.toISOString() } : {}),
    generatedAt: now.toISOString(),
    displayTimezone,
    targets: [],
    condition,
    petAdvisory: condition.pets,
    customerSummary: condition.text,
  };
}

function buildReentryContextFromRecord(record, now = new Date()) {
  const applications = Array.isArray(record?.applications) ? record.applications : [];
  // The anchor must be a real clock time: date-only service_date parses to
  // UTC midnight, which would fabricate ready-at times (and often an instant
  // 'ready') for records with no true timestamp. No clock anchor → no
  // re-entry context, and the page honestly shows no ready times.
  const anchorDate = latestDate(applications.map((app) => app.appliedAt || app.applied_at || app.created_at))
    || normalizeDate(record?.ended_at)
    || normalizeDate(record?.started_at);

  return frozenConditionContext(record, anchorDate, now) || buildClockContextFromRecord(record, applications, anchorDate, now);
}

function buildClockContextFromRecord(record, applications, anchorDate, now) {
  if (!anchorDate) return undefined;

  const advisory = normalizeAdvisoryForTreatmentScope(
    parseJsonObject(record?.advisory),
    {
      service: record,
      applications,
      // Read-time mirror of the completion-path trace evidence: a
      // technician-traced treatment zone is explicit exterior scope, so a
      // legacy record with a stored exterior timer and a trace keeps it
      // under the explicit-exterior rule (codex P1 #3007 r5).
      zones: record?.tracedExteriorZone ? [{ label: 'Traced exterior treatment zone' }] : [],
      treatmentEvidence: reentryTreatmentEvidence(record, applications),
    },
  );
  const exteriorMin = numericMinutes(advisory.exterior_reentry_min);
  const interiorMin = numericMinutes(advisory.interior_reentry_min);
  const targets = [];

  const waitFor = (side, minutes) => (advisory.reentry_until_dry === true && !reentrySetByHand(advisory.reentry_adjusted, side) ? UNTIL_DRY : minutes);
  if (exteriorMin > 0) targets.push(buildTarget('exterior', 'Exterior', anchorDate, waitFor('exterior', exteriorMin), now));
  if (interiorMin > 0) targets.push(buildTarget('interior', 'Interior', anchorDate, waitFor('interior', interiorMin), now));
  if (!targets.length) return undefined;

  const displayTimezone = record?.timezone || record?.property_timezone || DEFAULT_TIME_ZONE;
  return {
    anchorAppliedAt: anchorDate.toISOString(),
    generatedAt: now.toISOString(),
    displayTimezone,
    targets,
    petAdvisory: advisory.pet_advisory || undefined,
    irrigationReadyAt: buildIrrigationReadyAt(anchorDate, advisory.irrigation_hold_hr),
    customerSummary: buildReentrySummary(targets, now, displayTimezone),
  };
}

async function buildReentryContext({ record, now = new Date(), knex = db } = {}) {
  if (!record?.id) return undefined;
  let applications = Array.isArray(record.applications) ? record.applications : null;
  let applicationsLoadFailed = record.applicationsLoadFailed === true;
  if (!applications) {
    applications = await knex('service_products')
      .where({ service_record_id: record.id })
      .select('id', 'applied_at', 'created_at', 'application_area', 'application_method', 'targets', 'product_id', 'area_addon_key')
      .then(lateLinesOut(knex, record))
      .catch(() => { applicationsLoadFailed = true; return []; });
  }
  const tracedExteriorZone = record.tracedExteriorZone !== undefined
    ? record.tracedExteriorZone
    : await resolveTracedExteriorZone(record, knex);
  return buildReentryContextFromRecord({ ...record, applications, applicationsLoadFailed, tracedExteriorZone }, now);
}

module.exports = {
  buildReentryContext,
  buildReentryContextFromRecord,
  buildReentrySummary,
  resolveTracedExteriorZone,
};
