const db = require('../models/db');
const { createHash } = require('node:crypto');
const { etDateString, parseETDateTime, addETDays, etParts, etNthWeekdayOfMonth } = require('../utils/datetime-et');
const { yieldToLoop } = require('../utils/yield-to-loop');
const { LAWN_ROUNDS_9, ROUNDS_PER_YEAR, lawnRoundDate, roundOf, roundOrdinal, roundStart, roundEnd } = require('./lawn-rounds');

// Minimum plausible gap in DAYS between two visits of a series, per
// recurring_pattern: ~70% of the nominal interval (a month counts 21 days).
// The too-close checks flag gaps SMALLER than this; a longer gap is never an
// anomaly here. Patterns absent from this map (and `custom` rows without an
// interval) are excluded from the audit — the month-only map used to drop
// `every_6_weeks` (48 future visits) and every `custom` series (94, at 14
// or 42 days) silently (ops-inbox triage 2026-09-05 lane 4).
const MIN_GAP_DAYS_BY_PATTERN = {
  monthly_nth_weekday: 21,
  monthly: 21,
  // Seasonal mosquito (9x Feb–Oct): monthly spacing IN season, so the 1-month
  // threshold applies; the Oct→Feb winter gap is longer than any threshold
  // and can never false-positive.
  seasonal_feb_oct: 21,
  // Lawn 9x rounds: a visit moves anywhere inside its 40-day round, so a
  // legitimate neighbour pair can sit closer than the 35-49 day cadence. This
  // only catches two visits crowded together; a visit outside its round is
  // hasAcceptedScheduleSpacingGap's finding.
  [LAWN_ROUNDS_9]: 14,
  every_6_weeks: 29,
  bimonthly: 42,
  quarterly: 63,
  triannual: 84,
  semiannual: 126,
  biannual: 126,
  annual: 252,
  yearly: 252,
};
// `custom` carries its own recurring_interval_days: same 70% rule.
const CUSTOM_MIN_GAP_SQL = `CASE WHEN COALESCE(p.recurring_interval_days, s.recurring_interval_days) > 0
            THEN round(COALESCE(p.recurring_interval_days, s.recurring_interval_days) * 0.7)::integer END`;

function normalizeLimit(value) {
  const parsed = parseInt(value, 10);
  if (!Number.isInteger(parsed)) return 100;
  return Math.min(Math.max(parsed, 1), 500);
}

function formatDateOnly(value) {
  if (!value) return null;
  if (value instanceof Date) return value.toISOString().split('T')[0];
  return String(value).split('T')[0];
}

function buildRecurringScheduleAnomalySql({ includeCompleted = false, limit = 100 } = {}) {
  const terminalStatuses = includeCompleted
    ? ['cancelled', 'rescheduled', 'skipped']
    : ['cancelled', 'rescheduled', 'completed', 'skipped'];
  const statusPlaceholders = terminalStatuses.map(() => '?').join(', ');
  const intervalsValues = Object.entries(MIN_GAP_DAYS_BY_PATTERN)
    .map(() => '(?::text, ?::integer)')
    .join(', ');
  const intervalBindings = Object.entries(MIN_GAP_DAYS_BY_PATTERN)
    .flatMap(([pattern, minGapDays]) => [pattern, minGapDays]);

  return {
    sql: `
      WITH intervals(pattern, min_gap_days) AS (
        VALUES ${intervalsValues}
      ),
      series_rows AS (
        SELECT
          s.id,
          s.customer_id,
          concat_ws(' ', c.first_name, c.last_name) AS customer_name,
          s.service_type,
          s.scheduled_date::date AS scheduled_date,
          s.status,
          s.recurring_parent_id,
          COALESCE(p.recurring_pattern, s.recurring_pattern) AS pattern,
          COALESCE(i.min_gap_days, CASE WHEN COALESCE(p.recurring_pattern, s.recurring_pattern) = 'custom'
            THEN ${CUSTOM_MIN_GAP_SQL} END) AS min_gap_days,
          COALESCE(p.scheduled_date, s.scheduled_date)::date AS parent_date,
          COALESCE(p.skip_weekends, s.skip_weekends) AS skip_weekends,
          COALESCE(p.weekend_shift, s.weekend_shift) AS weekend_shift
        FROM scheduled_services s
        LEFT JOIN scheduled_services p ON p.id = s.recurring_parent_id
        LEFT JOIN customers c ON c.id = s.customer_id
        LEFT JOIN intervals i ON i.pattern = COALESCE(p.recurring_pattern, s.recurring_pattern)
        WHERE s.is_recurring = true
          AND s.status NOT IN (${statusPlaceholders})
          -- A cancel replacement placed INSIDE its plan year (cancel-reseed
          -- in-term placement) sits in the gap the cancel left, off the
          -- cadence by design; checking it against its neighbours would flag
          -- every one. Its neighbours are still checked against each other.
          -- Only while it still sits where the reseed put it: any later move
          -- re-stamps date_exception_source, and the row is audited again.
          AND NOT (
            COALESCE(s.date_exception_source, '') = 'cancel_reseed'
            AND EXISTS (
            SELECT 1 FROM activity_log al
            WHERE al.customer_id = s.customer_id
              AND al.action = 'recurring_cancel_reseed'
              AND al.metadata->>'placement' = 'in_term'
              AND al.metadata->'added_service_ids' @> to_jsonb(s.id::text)
            )
          )
      ),
      active_series AS (
        SELECT * FROM series_rows WHERE min_gap_days IS NOT NULL
      ),
      child_anomalies AS (
        SELECT
          'child_anchor' AS check_type,
          a.customer_name,
          a.customer_id,
          a.id AS appointment_id,
          a.recurring_parent_id,
          a.service_type,
          a.status,
          a.pattern,
          a.parent_date AS reference_date,
          a.scheduled_date,
          (a.scheduled_date - a.parent_date) AS diff_days,
          a.skip_weekends,
          a.weekend_shift,
          CASE
            WHEN a.scheduled_date <= a.parent_date THEN 'child_on_or_before_parent'
            WHEN (a.scheduled_date - a.parent_date) < a.min_gap_days THEN 'child_too_close_to_parent'
          END AS issue
        FROM active_series a
        WHERE a.recurring_parent_id IS NOT NULL
          AND (
            a.scheduled_date <= a.parent_date
            OR ((a.scheduled_date - a.parent_date) > 0 AND (a.scheduled_date - a.parent_date) < a.min_gap_days)
          )
      ),
      sequenced AS (
        SELECT
          a.*,
          lag(a.scheduled_date) OVER (
            PARTITION BY COALESCE(a.recurring_parent_id, a.id)
            ORDER BY a.scheduled_date, a.id
          ) AS prev_date
        FROM active_series a
      ),
      consecutive_anomalies AS (
        SELECT
          'consecutive' AS check_type,
          s.customer_name,
          s.customer_id,
          s.id AS appointment_id,
          s.recurring_parent_id,
          s.service_type,
          s.status,
          s.pattern,
          s.prev_date AS reference_date,
          s.scheduled_date,
          (s.scheduled_date - s.prev_date) AS diff_days,
          s.skip_weekends,
          s.weekend_shift,
          'consecutive_too_close' AS issue
        FROM sequenced s
        WHERE s.prev_date IS NOT NULL
          AND (s.scheduled_date - s.prev_date) > 0
          AND (s.scheduled_date - s.prev_date) < s.min_gap_days
      )
      SELECT * FROM child_anomalies
      UNION ALL
      SELECT * FROM consecutive_anomalies
      ORDER BY customer_name, check_type, scheduled_date
      LIMIT ?
    `,
    bindings: [...intervalBindings, ...terminalStatuses, normalizeLimit(limit)],
  };
}

function formatAnomaly(row) {
  return {
    checkType: row.check_type,
    issue: row.issue,
    customerId: row.customer_id,
    customerName: row.customer_name || null,
    appointmentId: row.appointment_id,
    recurringParentId: row.recurring_parent_id || null,
    serviceType: row.service_type || null,
    status: row.status || null,
    pattern: row.pattern || null,
    referenceDate: formatDateOnly(row.reference_date),
    scheduledDate: formatDateOnly(row.scheduled_date),
    diffDays: row.diff_days != null ? Number(row.diff_days) : null,
    skipWeekends: !!row.skip_weekends,
    weekendShift: row.weekend_shift || null,
  };
}

async function auditRecurringScheduleAnomalies(options = {}, conn = db) {
  const includeCompleted = options.includeCompleted === true;
  const limit = normalizeLimit(options.limit);
  const { sql, bindings } = buildRecurringScheduleAnomalySql({ includeCompleted, limit });
  const result = await conn.raw(sql, bindings);
  const rows = Array.isArray(result?.rows) ? result.rows : [];
  const anomalies = rows.map(formatAnomaly);
  return {
    checkedAt: new Date().toISOString(),
    status: anomalies.length > 0 ? 'attention' : 'ok',
    includeCompleted,
    limit,
    anomalyCount: anomalies.length,
    anomalies,
  };
}

// Coverage is a measurement of stored visits, not permission to create or move
// one. Keep calendar-month/seasonal/nth-weekday rules in the existing seeder.
function recurringCadenceDate(row = {}) {
  if (row.date_exception) return formatDateOnly(row.date_exception_cadence_date);
  return formatDateOnly(row.recurring_dispatch_due_date || row.scheduled_date);
}

function nextCoverageDate(template, row, ordinal = 0, blackoutDates = null) {
  const seeder = require('./recurring-appointment-seeder');
  const pattern = seeder.normalizeRecurringPattern(template.recurring_pattern);
  const baseDate = recurringCadenceDate(template);
  const previousDate = recurringCadenceDate(row);
  if (!baseDate || !previousDate || !pattern || (pattern === 'custom' && !(Number(template.recurring_interval_days) > 0))) return null;
  let position = 0;
  for (const candidate of seeder.recurringDateCandidates(baseDate, pattern, {
    recurrenceOptions: { nth: template.recurring_nth, weekday: template.recurring_weekday, intervalDays: template.recurring_interval_days },
    skipWeekends: !!template.skip_weekends, weekendShift: template.weekend_shift, blackoutDates,
    maxAttempts: Math.max(ordinal + 1, seeder.etDateDiffDays(baseDate, previousDate) + 1) * 4 + 30,
  })) {
    position++;
    if (position > ordinal && candidate > previousDate) return candidate;
  }
  return null;
}

function measureRecurringSeries(template, visits, { todayET = etDateString(), decision = null, holds = [], blackoutDates = null } = {}) {
  const { etDateDiffDays } = require('./recurring-appointment-seeder');
  const retained = visits.filter(row => row.is_recurring && !row.is_callback && !row.followup_included
    && !['cancelled', 'skipped', 'no_show'].includes(row.status));
  // A parked reschedule remains owed work. Its date is the abandoned slot,
  // so it cannot establish future placement or actual visit spacing.
  const awaitingPlacement = retained.filter(row => row.status === 'rescheduled');
  const live = retained.filter(row => row.status !== 'rescheduled')
    .sort((a, b) => formatDateOnly(a.scheduled_date).localeCompare(formatDateOnly(b.scheduled_date))
      || String(a.id).localeCompare(String(b.id)));
  const upcoming = live.filter(row => row.status !== 'completed' && formatDateOnly(row.scheduled_date) >= todayET);
  const overdue = live.filter(row => row.status !== 'completed' && formatDateOnly(row.scheduled_date) < todayET);
  const completed = live.filter(row => row.status === 'completed');
  // Compare cadence positions independently of actual appointment order: an
  // exception can move past the following application. Unknown legacy
  // positions keep their spacing measurements without erasing the known
  // positions of other visits in the same series.
  const cadenceOrder = live.filter(row => recurringCadenceDate(row))
    .sort((a, b) => recurringCadenceDate(a).localeCompare(recurringCadenceDate(b)));
  const followingDates = new Map(cadenceOrder.map((row, index) => [row.id, nextCoverageDate(template, row, index, blackoutDates)]));
  const expectedDates = new Map(cadenceOrder.slice(1).map((row, index) => [row.id, followingDates.get(cadenceOrder[index].id)]));
  const paused = holds.some(hold => hold.status === 'active' && formatDateOnly(hold.starts_on) <= todayET && formatDateOnly(hold.resume_on) > todayET);
  const stopped = decision === 'cancel_series' || (decision === 'let_lapse' && upcoming.length === 0 && awaitingPlacement.length === 0);
  const intervals = live.slice(1).map((row, index) => {
    const previous = live[index];
    const from = formatDateOnly(previous.scheduled_date);
    const to = formatDateOnly(row.scheduled_date);
    const expected = expectedDates.get(row.id) ?? null;
    const cadenceDate = recurringCadenceDate(row);
    return {
      previousAppointmentId: previous.id, appointmentId: row.id,
      previousDate: from, scheduledDate: to, intervalDays: etDateDiffDays(from, to),
      expectedDate: expected,
      // Actual spacing remains visible for an exception; cadence drift uses
      // its original slot, so an agreed move does not rewrite the plan.
      cadenceDate, driftDays: expected && cadenceDate ? etDateDiffDays(expected, cadenceDate) : null,
      dateException: !!(previous.date_exception || row.date_exception),
      overlapsHold: holds.some(hold => formatDateOnly(hold.starts_on) <= to && formatDateOnly(hold.resume_on) > from),
      basis: previous.status === 'completed' && row.status === 'completed' ? 'completed_visit_dates' : 'scheduled_visit_dates',
    };
  });
  const lastCompleted = completed.at(-1);
  const next = upcoming[0];
  const nextExpectedDate = lastCompleted
    ? (recurringCadenceDate(lastCompleted) && followingDates.get(cadenceOrder.filter(row => row.status === 'completed').at(-1)?.id)) || null
    : recurringCadenceDate(live[0] || template);
  const issues = stopped || paused ? [] : Object.entries({
    ongoing_plan_has_no_future_visit: template.recurring_ongoing && upcoming.length === 0,
    overdue_uncompleted_visits: overdue.length > 0,
    rescheduled_visits_awaiting_placement: awaitingPlacement.length > 0,
  }).filter(([, present]) => present).map(([issue]) => issue);
  return {
    parentId: template.id, customerId: template.customer_id, propertyId: template.property_id || null,
    serviceType: template.service_type, pattern: template.recurring_pattern,
    ongoing: !!template.recurring_ongoing,
    paused, stopped,
    issues, lastCompletedScheduledDate: formatDateOnly(lastCompleted?.scheduled_date), nextExpectedDate,
    nextRecordedDate: formatDateOnly(next?.scheduled_date),
    nextTimedVisitDate: formatDateOnly(upcoming.find(row => row.window_start)?.scheduled_date),
    continuationDueDate: template.recurring_ongoing && recurringCadenceDate(live.at(-1)) ? followingDates.get(cadenceOrder.at(-1)?.id) || null : null,
    upcomingVisits: upcoming.length, untimedUpcomingVisits: upcoming.filter(row => !row.window_start).length,
    overdueVisits: overdue.length,
    awaitingPlacementVisits: awaitingPlacement.length,
    daysSinceLastCompletedVisit: etDateDiffDays(formatDateOnly(lastCompleted?.scheduled_date), todayET),
    intervals,
  };
}

async function auditRecurringScheduleCoverage({ now = new Date(), limit = 100, offset = 0, customerId } = {}, conn = db) {
  const { FORMER_CUSTOMER_STAGES } = require('./customer-stages');
  const { seedingFamilyKey, comboRouteFamiliesFromCatalogKey } = require('./estimate-converter');
  const { overlayRecurringTemplateOverrides } = require('./recurring-template-overrides');
  const { preferenceRowBlocksWeekends } = require('./recurring-appointment-seeder');
  const pageSize = normalizeLimit(limit);
  const pageOffset = Math.max(0, parseInt(offset, 10) || 0);
  const roots = await conn('scheduled_services as s').join('customers as c', 'c.id', 's.customer_id')
    .where('s.is_recurring', true).whereNull('s.recurring_parent_id')
    .where('c.active', true).whereNull('c.deleted_at')
    .where(q => q.whereNull('c.pipeline_stage').orWhereNotIn('c.pipeline_stage', FORMER_CUSTOMER_STAGES))
    .modify(q => { if (customerId) q.where('s.customer_id', customerId); })
    .select('s.*')
    .orderBy('s.id').limit(pageSize + 1).offset(pageOffset);
  const selected = roots.slice(0, pageSize);
  const templates = selected.map(root => overlayRecurringTemplateOverrides(root, { recurring_template_overrides: true }));
  const serviceIds = [...new Set(templates.map(row => row.service_id).filter(Boolean))];
  const catalogRows = serviceIds.length ? await conn('services').whereIn('id', serviceIds)
    .select('id', 'service_key', 'billing_type') : [];
  const catalog = new Map(catalogRows.map(row => [row.id, row]));
  const eligible = templates.filter(root => root.recurring_pattern !== 'one_time'
    && catalog.get(root.service_id)?.billing_type !== 'one_time');
  const rootIds = selected.map(row => row.id);
  const customerIds = [...new Set(selected.map(row => row.customer_id))];
  const preferences = customerIds.length ? await conn('property_preferences').whereIn('customer_id', customerIds)
    .select('customer_id', 'preferred_day') : [];
  const noWeekends = new Set(preferences.filter(preferenceRowBlocksWeekends).map(row => row.customer_id));
  const children = rootIds.length ? await conn('scheduled_services')
    .whereIn('recurring_parent_id', rootIds).whereIn('customer_id', customerIds).select('*') : [];
  // Include the next projected occurrence plus the canonical nudge search.
  // Current closure rules are shared with generation; a read failure cannot
  // certify an expected date on an assumed-open day.
  const horizonDates = [...selected, ...children].map(recurringCadenceDate).filter(Boolean);
  for (const template of eligible) {
    const rows = [template, ...children.filter(row => row.recurring_parent_id === template.id)]
      .filter(row => recurringCadenceDate(row)).sort((a, b) => recurringCadenceDate(a).localeCompare(recurringCadenceDate(b)));
    const next = nextCoverageDate(template, rows.at(-1), rows.length - 1);
    if (next) horizonDates.push(next);
  }
  horizonDates.sort();
  const blackoutDates = horizonDates.length ? await require('./scheduling/blackout-dates').getBlackoutLayers(
    horizonDates[0], etDateString(addETDays(parseETDateTime(`${horizonDates.at(-1)}T12:00`), 75)), conn,
  ) : null;
  const decisions = rootIds.length ? await conn('recurring_plan_alerts')
    .whereIn('recurring_parent_id', rootIds).whereIn('customer_id', customerIds)
    .whereNotNull('resolved_at').orderBy('resolved_at', 'desc').orderBy('id', 'desc')
    .select('recurring_parent_id', 'customer_id', 'resolved_action') : [];
  const holds = customerIds.length ? await conn('plan_holds').whereIn('customer_id', customerIds)
    .whereNot('status', 'cancelled').select('customer_id', 'family_key', 'starts_on', 'resume_on', 'status') : [];
  const todayET = etDateString(now);
  const series = eligible.map(root => {
    const identity = catalog.get(root.service_id)?.service_key || root.service_key_snapshot;
    const combo = comboRouteFamiliesFromCatalogKey(identity);
    const families = combo.length ? combo : [seedingFamilyKey({ service: identity, name: root.service_type })];
    const historicalRoot = selected.find(row => row.id === root.id);
    const effectiveTemplate = { ...root, skip_weekends: root.skip_weekends || noWeekends.has(root.customer_id) };
    return measureRecurringSeries(effectiveTemplate, [historicalRoot, ...children.filter(row => row.recurring_parent_id === root.id && row.customer_id === root.customer_id)], {
      todayET,
      blackoutDates,
      decision: decisions.find(row => row.recurring_parent_id === root.id && row.customer_id === root.customer_id)?.resolved_action,
      holds: holds.filter(row => row.customer_id === root.customer_id && families.includes(row.family_key)),
    });
  });
  return {
    asOfDate: todayET, limit: pageSize, offset: pageOffset, hasMore: roots.length > pageSize,
    scannedSeries: selected.length, excludedOneTimeSeries: selected.length - eligible.length,
    measuredSeries: series.length, seriesWithIssues: series.filter(row => row.issues.length).length,
    // This is scheduled-date evidence, not measured elapsed field time. Signed
    // drift is displayed without inventing a new global warning tolerance.
    basis: 'stored_visit_dates', series,
  };
}

// This check starts at ACCEPTANCE, including reservations that never acquired
// is_recurring. It only reports evidence for staff review: a later manual
// amendment can legitimately differ from the accepted snapshot.
// `skippedFamilies` (a Set) collects the families left unjudged here (an
// active plan hold, every matching row on a stopped series); `onHoldFamilies`
// (a Set) the subset skipped for an active plan hold, the one temporary reason.
function acceptedScheduleFindings(estimate, visits, stoppedRoots = new Set(), { todayET = etDateString(), heldFamilies = new Set(), skippedFamilies = new Set(), onHoldFamilies = new Set() } = {}) {
  const converter = require('./estimate-converter');
  const seeder = require('./recurring-appointment-seeder');
  const { inferFrequencyKeyFromEstimateData } = require('./billing-cadence');
  const data = typeof estimate.estimate_data === 'string'
    ? JSON.parse(estimate.estimate_data) : (estimate.estimate_data || {});
  if (estimate.accepted_service_mode === 'one_time') return [];
  const services = require('./plan-rate-ledger').acceptedRecurringBillingLines(data);
  if (converter.shouldSuppressRecurringConversion({
    monthlyRate: estimate.monthly_total, annualTotal: estimate.annual_total,
    oneTimeTotal: estimate.onetime_total, recurringServices: services, estimateData: data,
  })) return [];
  const acceptedFrequency = data.customerSelection?.frequency || null;
  const fallback = acceptedFrequency || inferFrequencyKeyFromEstimateData(data);
  const { remaining, combos, standalone } = converter.combineRecurringServicesForScheduling(services, {
    acceptFrequency: acceptedFrequency,
    supplementalCompanions: converter.supplementalCompanionLines(data),
  });
  // Keep the combiner's resolved cadence/count while checking each covered
  // family. Bond riders share the bait family and must not become extra visits.
  const units = [
    ...[...remaining, ...standalone.map((unit) => unit.service)]
      .map((service) => ({ service, family: converter.seedingFamilyKey(service) })),
    ...combos.flatMap((combo) => [...new Set(combo.combinedFrom.map((line) => converter.seedingFamilyKey(line)))]
      .map((family) => ({ service: combo.service, family }))),
  ];
  const findings = [];
  for (const { service, family } of units) {
    if (heldFamilies.has(family)) { skippedFamilies.add(family); onHoldFamilies.add(family); continue; }
    const pattern = converter.converterFollowUpSeedingPattern(service, {}, fallback, acceptedFrequency);
    // Commercial, billing riders and contradictory custom terms already use
    // office scheduling. Do not invent a cadence for them from today's prices.
    if (!pattern) continue;
    const matching = visits.filter((row) => {
      if (row.catalog_billing_type === 'one_time') return false;
      const identity = row.catalog_service_key || row.service_key_snapshot;
      const families = converter.comboRouteFamiliesFromCatalogKey(identity);
      const matches = families.length ? families.includes(family)
        : converter.seedingFamilyKey({ service: identity, name: row.service_type }) === family;
      return matches && !row.is_callback && !row.followup_included && !isBoosterVisit(row);
    });
    if (matching.length && matching.every((row) => stoppedRoots.has(row.recurring_parent_id || row.id))) {
      skippedFamilies.add(family);
      continue;
    }
    const rows = matching.filter((row) => !stoppedRoots.has(row.recurring_parent_id || row.id));
    const finding = classifyAcceptedSchedule({ estimate, family, pattern, rows, todayET, seeder });
    if (finding) findings.push(finding);
  }
  return findings;
}

// Booster months are deliberately non-recurring rows that hang off a recurring
// root (is_recurring:false + recurring_parent_id): paid extras, not part of the
// accepted cadence. Auditing them as plan visits would call a complete series
// missing recurrence (and flag their off-cadence spacing). The contract is an
// explicit false: is_recurring is nullable, and a legacy / malformed child
// whose flag is NULL is still a plan visit the classifier must report. A root
// reservation that never acquired is_recurring has no parent and is audited.
function isBoosterVisit(row) {
  return row.is_recurring === false && !!row.recurring_parent_id;
}

// An adopted upcoming appointment is recorded as the acceptance's reservation.
// If it already carries recurrence (or rides a recurring root) it is a real
// plan visit and stays audited; only a standalone reservation that never
// acquired recurrence is dropped. Shared by the scheduled reader and the
// converter's immediate check so the two audits cannot diverge.
function isStandaloneReservation(row, reservations) {
  return reservations.has(row.id) && !row.is_recurring && !row.recurring_parent_id;
}

function addOneCalendarYear(dateStr) {
  const { validCalendarDate } = require('../utils/datetime-et');
  if (!validCalendarDate(dateStr)) return null;
  const [y, month, day] = String(dateStr).split('-').map(Number);
  const year = y + 1;
  const maxDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return `${year}-${String(month).padStart(2, '0')}-${String(Math.min(day, maxDay)).padStart(2, '0')}`;
}

function canonicalAuditDate(row) {
  return formatDateOnly(row?.date_exception && row?.date_exception_cadence_date ? row.date_exception_cadence_date : row?.scheduled_date);
}

// Year-1 live visits within the 12-month term starting at the series' original
// cadence anchor (including skipped visits so skipping the opening visit does
// not push the cutoff forward and pull Year-2 top-ups into Year-1).
function planYearLiveRows(live, anchorRows = live) {
  const anchors = (anchorRows || []).map((row) => canonicalAuditDate(row)).filter(Boolean).sort();
  if (!anchors.length) return live;
  const yearEnd = addOneCalendarYear(anchors[0]);
  if (!yearEnd) return live;
  return live.filter((row) => {
    const date = canonicalAuditDate(row);
    return !date || date < yearEnd;
  });
}

function estimateCustomerName(estimate) {
  const joined = [estimate?.first_name, estimate?.last_name].filter(Boolean).join(' ').trim();
  const fallback = String(estimate?.customer_name || '').trim();
  return joined || fallback || null;
}

function classifyAcceptedSchedule({ estimate, family, pattern, rows, todayET, seeder }) {
  const live = rows.filter((row) => !['cancelled', 'rescheduled', 'skipped', 'no_show'].includes(row.status));
  // A skipped visit is a decision, not a gap (the office's Skip, visit-skip.js, or a plan hold's away dates): it
  // keeps its place in the plan. The application count and the spacing walk read it as a visit, so a skip does not
  // page as a missing application or as a double-length interval. Every other check reads the live rows only.
  const placed = rows.filter((row) => !['cancelled', 'rescheduled', 'no_show'].includes(row.status));
  const expectedVisits = seeder.plannedVisitCountForPattern(pattern);
  const yearOneLive = planYearLiveRows(live, placed);
  const recordedVisits = yearOneLive.length;
  const issues = [];
  let missedRound = null;
  if (!rows.length) issues.push('missing_schedule');
  else if (!live.length) issues.push('cancelled_schedule_needs_review');
  else {
    if (live.some((row) => !row.is_recurring || !row.recurring_pattern)) issues.push('missing_recurrence');
    if (live.some((row) => {
      const stored = seeder.normalizeRecurringPattern(row.recurring_pattern);
      const sameInterval = (stored === 'custom' && Number(row.recurring_interval_days) === 42 && pattern === 'every_6_weeks')
        || (stored === LAWN_ROUNDS_9 && pattern === 'every_6_weeks')
        || (stored === 'monthly_nth_weekday' && pattern === 'monthly');
      return row.recurring_pattern && stored !== pattern && !sameInterval;
    })) {
      issues.push('cadence_differs_from_acceptance');
    }
    if (placed.length < expectedVisits) issues.push('missing_applications');
    // A rounds series (the same 9x plan as every_6_weeks) is dated by its fixed
    // rounds, so its spacing is checked against them, not the acceptance's 42-day walk.
    const spacingPattern = live.some((row) => seeder.normalizeRecurringPattern(row.recurring_pattern) === LAWN_ROUNDS_9)
      ? LAWN_ROUNDS_9 : pattern;
    if (hasAcceptedScheduleSpacingGap(placed, spacingPattern, seeder)) issues.push('application_spacing_needs_review');
    // A rounds series whose latest ended round passed with no completed visit never took that round's step (owner 2026-10-29).
    if (spacingPattern === LAWN_ROUNDS_9) missedRound = missedLawnRound(rows, todayET);
    if (missedRound) issues.push(missedRound.issue);
    const upcoming = live.filter((row) => formatDateOnly(row.scheduled_date) >= todayET && row.status !== 'completed');
    if (!upcoming.length && live.some((row) => row.recurring_ongoing)) issues.push('ongoing_plan_has_no_future_visit');
    if (estimate.property_id && live.some((row) => row.property_id !== estimate.property_id)) issues.push('property_link_needs_review');
  }
  if (!issues.length) return null;
  // The watchdog dedupes forever. Include the offending row state so a new
  // schedule regression after repair can ring again without ringing daily.
  const evidenceKey = createHash('sha256').update(JSON.stringify({
    issues, pattern, expectedVisits, ...(missedRound ? { missedRound: missedRound.ordinal } : {}),
    rows: rows.map((row) => [row.id, row.status, row.recurring_pattern, row.is_recurring,
      row.recurring_interval_days, row.recurring_ongoing, row.date_exception, formatDateOnly(row.date_exception_cadence_date),
      row.recurring_nth, row.recurring_weekday, row.skip_weekends, row.weekend_shift,
      // A correction followed by the SAME bad state must be a new incident.
      row.row_revision, row.property_id, formatDateOnly(row.scheduled_date)]).sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
  })).digest('hex').slice(0, 20);
  // The finding alone, what the bell says: the issues, the accepted pattern and the planned and
  // recorded Year-1 application counts. No row revision or date, so a routine edit to a visit
  // (or Year-2 top-up seeding) leaves it as it was. The watchdog versions its bell with it.
  // A missed round carries its round ordinal (the program year's round on the continuous timeline), so a NEW missed round rings as a change
  // while the same one stays a standing bell; the key of every other finding is as it was.
  const findingKey = createHash('sha256').update(JSON.stringify({ issues, pattern, expectedVisits, recordedVisits, ...(missedRound ? { missedRound: missedRound.ordinal } : {}) }))
    .digest('hex').slice(0, 20);
  const customerName = estimateCustomerName(estimate);
  return { estimateId: estimate.id, customerId: estimate.customer_id, ...(customerName ? { customerName } : {}), serviceFamily: family,
    pattern, expectedVisits, recordedVisits, issues, evidenceKey, findingKey,
    appointmentIds: rows.map((row) => row.id) };
}

const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const roundDay = (dateStr) => `${MONTH_NAMES[Number(dateStr.slice(5, 7)) - 1]} ${Number(dateStr.slice(8, 10))}`;

// Lawn rounds: the MOST RECENTLY ENDED round (it ended before today ET) of a rounds series that has no completed or skipped plan visit. A booster
// never counts: it sits on top of the plan. Only a round from the round of the series' first visit through the round of its last row (a
// series not yet started or already past its term has no missed round), and only the latest one, so the finding clears itself once the
// next round ends with a completed visit. Returns { ordinal, issue } or null. `rows` are the family's visits in any status.
function missedLawnRound(rows, todayET) {
  const plan = rows.filter((row) => !isBoosterVisit(row));
  const ordinals = plan.map((row) => roundOrdinal(formatDateOnly(row.scheduled_date))).filter((ordinal) => ordinal != null);
  const today = roundOrdinal(todayET);
  if (!ordinals.length || today == null) return null;
  const ended = today - 1;
  if (ended < Math.min(...ordinals) || ended > Math.max(...ordinals)) return null;
  // A completed visit took the round's step; a skipped one is the decision not to (the office's Skip or a plan hold),
  // already known to the office, so neither is a missed round.
  if (plan.some((row) => ['completed', 'skipped'].includes(row.status) && roundOrdinal(formatDateOnly(row.scheduled_date)) === ended)) return null;
  const programYear = Math.floor(ended / ROUNDS_PER_YEAR);
  const round = (ended % ROUNDS_PER_YEAR) + 1;
  return {
    ordinal: ended,
    issue: `Round ${round} (${roundDay(roundStart(programYear, round))}-${roundDay(roundEnd(programYear, round))}) passed with no completed visit; that round's step was not applied.`,
  };
}

// The weekend day the seeder walked to before it shifted a follow-up. A
// series anchored on a Saturday or Sunday (stored recurring_nth and
// recurring_weekday 6 or 0) places each follow-up on that nth weekend day of
// its month, then shiftPastWeekend moves it to the Monday after (or the
// Friday before, weekend_shift 'back'). Near a month end the shift crosses
// into another month (Sat Feb 27 -> Mon Mar 1), and a month walk from the
// shifted date lands a month off. Only a follow-up on exactly that shifted
// slot is walked back. A root is never shifted: the seeder walks from its
// own date, even a weekday one with an office-set weekend anchor.
function weekendShiftBaseDate(row, dateStr, seeder) {
  const weekday = Number.parseInt(row.recurring_weekday, 10);
  const nth = Number.parseInt(row.recurring_nth, 10);
  if (!row.recurring_parent_id || (weekday !== 0 && weekday !== 6) || !(nth > 0)) return dateStr;
  const at = parseETDateTime(`${dateStr}T12:00`);
  for (const offset of [-2, -1, 1, 2]) {
    const { year, month } = etParts(addETDays(at, offset));
    const slot = etDateString(etNthWeekdayOfMonth(year, month, nth, weekday));
    if (seeder.shiftPastWeekend(slot, true, row.weekend_shift || undefined) === dateStr) return slot;
  }
  return dateStr;
}

// Lawn rounds: the k-th visit after the series anchor belongs in the round of
// lawnRoundDate(anchor, k). A visit may sit anywhere inside that round (a
// move or a weekend shift is not drift); outside it is the finding, and so is
// a round with no visit or a doubled round, which shifts every later visit one
// round. A visit with status `skipped` holds its round: the caller passes it in.
function lawnRoundsOutOfRound(sorted) {
  let anchor = null;
  let k = 0;
  return sorted.some((row) => {
    // An exception with no recorded cadence position breaks the count; the
    // run after it is anchored on its own first visit (as the spacing walk
    // below does).
    if (row.date_exception) { anchor = null; return false; }
    const date = formatDateOnly(row.scheduled_date);
    if (!anchor) { anchor = date; k = 0; return false; }
    k += 1;
    const round = roundOf(lawnRoundDate(anchor, k));
    return !round || date < round.start || date > round.end;
  });
}

// True when a row's stored (recurring_nth, recurring_weekday) still matches its own date.
// A later series move updates the root template's nth/weekday for future seeding while leaving
// already-completed historical dates intact; applying that overwritten anchor to the old date
// would synthesize a false jump on the very next visit.
function rowMatchesNthAnchor(row, dateStr, seeder) {
  const nth = Number.parseInt(row?.recurring_nth, 10);
  const weekday = Number.parseInt(row?.recurring_weekday, 10);
  if (!(nth > 0) || !Number.isInteger(weekday) || weekday < 0 || weekday > 6) return true;
  const base = weekendShiftBaseDate(row, dateStr, seeder);
  const { year, month } = etParts(parseETDateTime(`${base}T12:00`));
  const expected = etDateString(etNthWeekdayOfMonth(year, month, nth, weekday));
  if (base === expected) return true;
  return seeder.shiftPastWeekend(expected, !!row.skip_weekends, row.weekend_shift || undefined) === dateStr;
}

function walkSeedRow(row, dateStr, seeder) {
  const base = weekendShiftBaseDate(row, dateStr, seeder);
  if (row.status === 'completed' && !rowMatchesNthAnchor(row, dateStr, seeder)) {
    return { ...row, scheduled_date: dateStr, recurring_nth: null, recurring_weekday: null };
  }
  return { ...row, scheduled_date: base };
}

function withinSpacingTolerance(actualDate, expectedDate) {
  const expected = parseETDateTime(`${expectedDate}T12:00`);
  const earliest = etDateString(addETDays(expected, -14));
  const latest = etDateString(addETDays(expected, 14));
  return actualDate >= earliest && actualDate <= latest;
}

// A series move after an office date-exception shifts future visits onto a new (nth, weekday)
// cadence anchored on the moved visit's actual date. Reset the spacing walk there ONLY when
// the anchor actually changed AND the next visit sits on-cadence from the moved visit's actual date.
function isReanchoredSeriesMove(previous, current, pattern, seeder) {
  if (!previous?._wasDateException || !previous?._actualDate || current?.date_exception) return false;
  const anchorChanged = previous.recurring_nth !== current.recurring_nth
    || previous.recurring_weekday !== current.recurring_weekday;
  if (!anchorChanged) return false;
  const [nextFromActual] = seeder.buildRecurringFollowUpRows(
    { ...previous, scheduled_date: previous._actualDate, recurring_nth: null, recurring_weekday: null },
    { pattern, plannedCount: 2 },
  );
  return Boolean(nextFromActual && withinSpacingTolerance(formatDateOnly(current.scheduled_date), nextFromActual.scheduled_date));
}

function hasAcceptedScheduleSpacingGap(rows, pattern, seeder) {
  // Rebooker's stored cadence position keeps an exception in its original
  // slot even if the actual appointment moved past another application.
  const sorted = rows.map((row) => row.date_exception && row.date_exception_cadence_date
    ? {
      ...row,
      _wasDateException: true,
      _actualDate: formatDateOnly(row.scheduled_date),
      scheduled_date: formatDateOnly(row.date_exception_cadence_date),
      date_exception: false,
    }
    : row).sort((a, b) => formatDateOnly(a.scheduled_date).localeCompare(formatDateOnly(b.scheduled_date)));
  if (pattern === LAWN_ROUNDS_9) return lawnRoundsOutOfRound(sorted);
  let anchorIndex = 0;
  let expectedTerm = [];
  return sorted.some((row, index) => {
    // Older exceptions may lack their canonical position. Break only at
    // that unknown position; the following known run still gets span checks.
    if (row.date_exception) {
      anchorIndex = index + 1;
      return false;
    }
    if (index === anchorIndex) {
      expectedTerm = seeder.buildRecurringFollowUpRows(
        walkSeedRow(row, formatDateOnly(row.scheduled_date), seeder),
        { pattern, plannedCount: sorted.length - index },
      );
      return false;
    }
    const previous = sorted[index - 1];
    const previousDate = formatDateOnly(previous.scheduled_date);
    const currentDate = formatDateOnly(row.scheduled_date);
    if (currentDate <= previousDate) return true;
    if (isReanchoredSeriesMove(previous, row, pattern, seeder)) {
      anchorIndex = index;
      expectedTerm = seeder.buildRecurringFollowUpRows(
        walkSeedRow(row, currentDate, seeder),
        { pattern, plannedCount: sorted.length - index },
      );
      return false;
    }
    // Walk from where the seeder placed the previous visit, as it does:
    // a weekend shift never becomes the base for the next occurrence.
    const [next] = seeder.buildRecurringFollowUpRows(walkSeedRow(previous, previousDate, seeder), { pattern, plannedCount: 2 });
    if (!next) return false;
    // Ordinary rescheduling/weekend drift has room; a monthly plan with
    // quarterly dates still pages even if all its stored patterns say monthly.
    const expectedDates = [next.scheduled_date];
    // Small delays cannot accumulate into an 18-month "year" of service.
    const anchored = expectedTerm[index - anchorIndex - 1];
    if (anchored) expectedDates.push(anchored.scheduled_date);
    return expectedDates.some((date) => !withinSpacingTolerance(currentDate, date));
  });
}

function readActiveFamilyHolds(conn, customerIds, todayET) {
  return conn('plan_holds').whereIn('customer_id', customerIds).where('status', 'active')
    .where('starts_on', '<=', todayET).where('resume_on', '>', todayET).select('customer_id', 'family_key');
}

async function readStoppedRecurringRoots(conn, customerIds) {
  const decisions = await conn('recurring_plan_alerts').whereIn('customer_id', customerIds)
    .whereNotNull('resolved_at').orderBy('resolved_at', 'desc')
    .select('recurring_parent_id', 'resolved_action');
  // Query is newest-first; Map's last value wins after reversing it.
  const latestDecision = new Map(decisions.map((row) => [row.recurring_parent_id, row.resolved_action]).reverse());
  return new Set([...latestDecision].filter(([, action]) => ['cancel_series', 'let_lapse'].includes(action)).map(([id]) => id));
}

async function findAcceptedRecurringScheduleGaps({ now = new Date() } = {}, conn = db) {
  // Let the accept/conversion transaction settle before paging. A real Date
  // binds a timestamptz cutoff independently of Railway's UTC process zone.
  return acceptedRecurringScheduleGaps(conn, {
    now, cutoff: new Date(now.getTime() - 24 * 60 * 60 * 1000), estimateIds: null, coverage: new Map(),
  });
}

// The classifier over accepted estimates. The watchdog asks about every
// estimate accepted before its 24h cutoff (findAcceptedRecurringScheduleGaps);
// the combined-booking check asks about specific just-accepted estimates
// (`estimateIds`, cutoff = now) and reads `coverage`, which receives, per
// estimate id the classifier actually judged, { skipped, onHold }: the Set of
// families it skipped, and the subset skipped for an active plan hold.
async function acceptedRecurringScheduleGaps(conn, { now, cutoff, estimateIds, coverage }) {
  const { FORMER_CUSTOMER_STAGES } = require('./customer-stages');
  const estimates = await conn('estimates as e')
    .join('customers as c', 'c.id', 'e.customer_id')
    .where('e.status', 'accepted').whereNull('e.archived_at')
    .where('e.accepted_at', '<=', cutoff).where('c.active', true)
    .whereNull('c.deleted_at')
    .modify((query) => { if (estimateIds) query.whereIn('e.id', estimateIds); })
    .where(function includeUnconvertedStage() {
      this.whereNotIn('c.pipeline_stage', FORMER_CUSTOMER_STAGES).orWhereNull('c.pipeline_stage');
    })
    .select('e.id', 'e.customer_id', 'e.property_id', 'e.estimate_data', 'e.accepted_service_mode', 'e.accepted_at',
      'e.monthly_total', 'e.annual_total', 'e.onetime_total', 'c.first_name', 'c.last_name')
    .orderBy('e.accepted_at', 'desc');
  if (!estimates.length) return [];
  const customerIds = [...new Set(estimates.map((row) => row.customer_id))];
  // Include children with no source_estimate_id: maintenance/seeding can link
  // them only through their parent. Never borrow another customer's series.
  const visits = await conn('scheduled_services as s')
    .leftJoin('services as catalog', 'catalog.id', 's.service_id')
    .whereIn('s.customer_id', customerIds)
    .select('s.id', 's.customer_id', 's.property_id', 's.source_estimate_id', 's.recurring_parent_id',
      's.service_type', 's.service_key_snapshot', 's.is_callback', 's.followup_included',
      's.status', 's.is_recurring', 's.recurring_pattern', 's.recurring_ongoing',
      's.date_exception', 's.recurring_nth', 's.recurring_weekday', 's.recurring_interval_days', 's.skip_weekends', 's.weekend_shift',
      'catalog.service_key as catalog_service_key', 'catalog.billing_type as catalog_billing_type',
      // Some existing writers omit updated_at. xmin tracks the actual tuple
      // transaction, so a later repair/regression gets fresh alert evidence.
      conn.raw('s.xmin::text as row_revision'),
      conn.raw("to_char(s.date_exception_cadence_date, 'YYYY-MM-DD') as date_exception_cadence_date"),
      conn.raw("to_char(s.scheduled_date, 'YYYY-MM-DD') as scheduled_date"));
  const retainedSeries = await conn('activity_log').whereIn('customer_id', customerIds)
    .where('action', 'recurring_series_skipped').select('customer_id', 'metadata');
  const todayET = etDateString(now);
  const holds = await readActiveFamilyHolds(conn, customerIds, todayET);
  const stopped = await readStoppedRecurringRoots(conn, customerIds);
  // Index history once: each estimate only walks its explicitly linked roots.
  const customers = new Map(customerIds.map((id) => [id, { roots: new Map(), holds: new Set() }]));
  const estimatesById = new Map(estimates.map((estimate) => [estimate.id, {
    estimate, roots: new Set(), retainedRoots: new Set(), reservations: new Set(),
  }]));
  for (const row of visits) {
    const root = row.recurring_parent_id || row.id;
    const series = customers.get(row.customer_id).roots;
    if (!series.has(root)) series.set(root, []);
    series.get(root).push(row);
    const target = estimatesById.get(row.source_estimate_id);
    if (target?.estimate.customer_id === row.customer_id) target.roots.add(root);
  }
  for (const event of retainedSeries) {
    const metadata = typeof event.metadata === 'string' ? JSON.parse(event.metadata) : event.metadata;
    const target = estimatesById.get(metadata?.estimateId);
    if (target?.estimate.customer_id !== event.customer_id) continue;
    const retained = customers.get(event.customer_id).roots.get(metadata.existingParentId);
    if (!retained) continue;
    target.roots.add(metadata.existingParentId);
    target.retainedRoots.add(metadata.existingParentId);
    // The converter intentionally keeps the customer's selected reservation
    // without seeding another series. Only explicit, same-customer retained
    // series evidence can exempt that standalone row from recurrence checks.
    target.reservations.add(metadata.reservedServiceId);
  }
  for (const hold of holds) customers.get(hold.customer_id).holds.add(hold.family_key);
  const findings = [];
  for (const { estimate, roots, retainedRoots, reservations } of estimatesById.values()) {
    // Pre-mode acceptances and pre-lineage schedules were never backfilled.
    // Without either evidence, "no link" cannot establish "no schedule".
    if (!estimate.accepted_service_mode && !roots.size) continue;
    const customer = customers.get(estimate.customer_id);
    const acceptedDay = etDateString(estimate.accepted_at);
    // Retaining a series does not carry its prior term's applications into
    // the new acceptance. Keep stopped roots as evidence for the classifier's
    // cancellation exemption; they never contribute to working visit counts.
    const linkedRows = [...roots].flatMap((root) => (customer.roots.get(root) || [])
      .filter((row) => stopped.has(root) || !retainedRoots.has(root) || row.scheduled_date >= acceptedDay))
      .filter((row) => !isStandaloneReservation(row, reservations));
    const skippedFamilies = new Set();
    const onHoldFamilies = new Set();
    findings.push(...acceptedScheduleFindings(estimate, linkedRows, stopped, {
      todayET, heldFamilies: customer.holds, skippedFamilies, onHoldFamilies,
    }));
    coverage.set(String(estimate.id), { skipped: skippedFamilies, onHold: onHoldFamilies });
    await yieldToLoop();
  }
  return findings;
}

module.exports = {
  MIN_GAP_DAYS_BY_PATTERN,
  lawnRoundsOutOfRound,
  hasAcceptedScheduleSpacingGap,
  auditRecurringScheduleAnomalies,
  buildRecurringScheduleAnomalySql,
  formatAnomaly,
  formatDateOnly,
  normalizeLimit,
  acceptedScheduleFindings,
  acceptedRecurringScheduleGaps,
  isStandaloneReservation,
  readActiveFamilyHolds,
  readStoppedRecurringRoots,
  findAcceptedRecurringScheduleGaps,
  auditRecurringScheduleCoverage,
  measureRecurringSeries,
};
