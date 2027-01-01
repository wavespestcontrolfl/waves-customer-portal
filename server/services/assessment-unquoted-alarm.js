'use strict';

/**
 * 6:05 PM ET Unquoted Waves Assessment alarm ($0/mo, zero customer messages).
 *
 * Scans completed free Waves Assessments over a rolling window (yesterday + today,
 * any older date with an assessment closed out in that window, and any older open EOD assessment keys) and raises one deduped internal office
 * alert per date when completed assessments still have no delivered sent estimate
 * on file. Auto-closes any open date once every assessment from that date has a
 * delivered quote.
 */

const defaultDb = require('../models/db');
const { dateOnlyString, validDateOnly } = require('../utils/date-only');
const { etDateString, addETDays, parseETDateTime } = require('../utils/datetime-et');
const { isInternalTestCustomerId } = require('./internal-test-customers');
const { isAssessmentVisit } = require('./assessment-booking');
const { isUndeliveredSelfServe, firstDeliveryEvidenceMs } = require('./self-serve-estimates');
const { raiseAdminAlert, cutAtWord, MAX_WHY_CHARS } = require('./admin-alert-compose');
const { realName, safeName, listWords, fitAction, shortDateET } = require('./admin-alert-names');
const { completedSince } = require('./visit-completed-since');
const { closeAdminAlertKeys, openAdminAlertKeys } = require('./admin-alert-episodes');

const DEDUPE_PREFIX = 'assessment-unquoted-eod:';
const ALERT_CATEGORY = 'lead';
const ALERT_DONE_WHEN = 'assessment_quoted';
const CLOSED_LATE_DAYS = 60;
const DEAD_ASSESSMENT_STATUSES = Object.freeze(['cancelled', 'canceled', 'no_show', 'rescheduled', 'skipped']);

function dedupeKeyForDate(dateEt) {
  return `${DEDUPE_PREFIX}${dateEt}`;
}

function dateFromKey(key) {
  const raw = String(key || '').startsWith(DEDUPE_PREFIX) ? String(key).slice(DEDUPE_PREFIX.length) : '';
  return validDateOnly(raw) ? raw : null;
}

function normalizeDateEt(value) {
  return dateOnlyString(value) || '';
}

function effectiveQuoteSentMs(row) {
  return firstDeliveryEvidenceMs(row);
}

function linkedVisitIdOf(row) {
  let data = row?.estimate_data;
  if (typeof data === 'string') {
    try { data = JSON.parse(data); } catch { data = null; }
  }
  return data && data.scheduled_service_id ? String(data.scheduled_service_id) : null;
}

async function loadAssessmentsInRange(database, fromDateEt, toDateEt, narrow = () => {}) {
  const deadList = DEAD_ASSESSMENT_STATUSES.map((s) => `'${s}'`).join(', ');
  const rows = await database('scheduled_services as s')
    .leftJoin('customers as c', 'c.id', 's.customer_id')
    .leftJoin('services as svc', 'svc.id', 's.service_id')
    .where('s.scheduled_date', '>=', fromDateEt)
    .where('s.scheduled_date', '<=', toDateEt)
    .whereRaw(`COALESCE(LOWER(s.status), '') NOT IN (${deadList})`)
    .whereNotNull('s.customer_id')
    .modify(narrow)
    .select(
      's.id',
      's.customer_id',
      's.status',
      's.scheduled_date',
      's.window_start',
      's.arrived_at',
      's.en_route_at',
      's.completed_at',
      's.service_type',
      'svc.service_key as catalog_service_key',
      'svc.name as catalog_service_name',
      'c.first_name',
      'c.last_name',
    );
  return rows.filter(
    (row) => !DEAD_ASSESSMENT_STATUSES.includes(String(row.status || '').toLowerCase())
      && isAssessmentVisit(row)
      && !isInternalTestCustomerId(row.customer_id),
  );
}

async function loadCustomerEstimates(database, customerIds) {
  if (!customerIds.length) return [];
  return database('estimates')
    .whereIn('customer_id', customerIds)
    .whereNull('archived_at')
    .select('customer_id', 'status', 'source', 'created_at', 'sent_at', 'viewed_at', 'accepted_at', 'estimate_data');
}

function visitStartMsOf(visit) {
  return parseETDateTime(`${normalizeDateEt(visit.scheduled_date)}T00:00:00`).getTime();
}

function parseOptionalTimestampMs(value) {
  if (!value) return null;
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof value === 'string' && value.trim()) {
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

function visitTimeBoundary(visit) {
  const dateEt = normalizeDateEt(visit.scheduled_date);
  const startedMs = parseOptionalTimestampMs(visit.arrived_at) ?? parseOptionalTimestampMs(visit.en_route_at);
  if (startedMs != null) {
    return { dateEt, ms: startedMs, strict: true };
  }
  const win = String(visit.window_start || '').trim();
  if (/^\d{2}:\d{2}(:\d{2})?$/.test(win)) {
    const hhmmss = win.length === 5 ? `${win}:00` : win;
    return { dateEt, ms: parseETDateTime(`${dateEt}T${hhmmss}`).getTime(), strict: false };
  }
  return { dateEt, ms: visitStartMsOf(visit), strict: false };
}

function isVisitEligibleForTimestamp(boundary, eventMs, eventDateEt) {
  if (!boundary.dateEt || boundary.dateEt > eventDateEt) return false;
  return boundary.strict ? eventMs > boundary.ms : eventMs >= boundary.ms;
}

function unambiguousAssessmentForTimestamp(customerAssessments, eventMs, eventDateEt) {
  let best = [];
  let bestDate = '';
  let bestMs = -Infinity;
  for (const visit of customerAssessments || []) {
    const boundary = visitTimeBoundary(visit);
    if (!isVisitEligibleForTimestamp(boundary, eventMs, eventDateEt)) continue;
    if (!best.length || boundary.dateEt > bestDate || (boundary.dateEt === bestDate && boundary.ms > bestMs)) {
      best = [visit];
      bestDate = boundary.dateEt;
      bestMs = boundary.ms;
    } else if (boundary.dateEt === bestDate && boundary.ms === bestMs) {
      best.push(visit);
    }
  }
  return best.length === 1 ? best[0] : null;
}

function attributeDeliveredEstimate(row, deliveredMs, custVisits, nowMs, quotedVisitIds) {
  if (deliveredMs == null || deliveredMs > nowMs) return false;
  const linkedId = linkedVisitIdOf(row);
  if (linkedId) {
    const target = custVisits.find((v) => String(v.id) === linkedId);
    if (target && deliveredMs >= visitStartMsOf(target)) quotedVisitIds.add(linkedId);
    return true;
  }
  const target = unambiguousAssessmentForTimestamp(custVisits, deliveredMs, etDateString(new Date(deliveredMs)));
  if (target) quotedVisitIds.add(String(target.id));
  return true;
}

const INACTIVE_ESTIMATE_STATUSES = new Set(['declined', 'void', 'cancelled', 'canceled']);

function attributeUnquotedEstimate(row, custVisits, now, draftVisitIds, undeliveredVisitIds) {
  if (isUndeliveredSelfServe(row.source, row.estimate_data)) return;
  const status = String(row.status || '').toLowerCase();
  const isDraft = status === 'draft';
  if (!isDraft && INACTIVE_ESTIMATE_STATUSES.has(status)) return;
  const targetSet = isDraft ? draftVisitIds : undeliveredVisitIds;
  const linkedId = linkedVisitIdOf(row);
  if (linkedId) {
    if (custVisits.some((v) => String(v.id) === linkedId)) targetSet.add(linkedId);
    return;
  }
  const parsedCreated = row.created_at ? Date.parse(row.created_at) : NaN;
  const eventMs = Number.isFinite(parsedCreated) ? parsedCreated : now.getTime();
  const target = unambiguousAssessmentForTimestamp(custVisits, eventMs, etDateString(new Date(eventMs)));
  if (target) targetSet.add(String(target.id));
}

function buildQuoteSetsForAssessments(allAssessments, estimates, now) {
  const byCustomer = new Map();
  for (const visit of allAssessments || []) {
    const cid = String(visit.customer_id);
    if (!byCustomer.has(cid)) byCustomer.set(cid, []);
    byCustomer.get(cid).push(visit);
  }
  const nowMs = now.getTime();
  const quotedVisitIds = new Set();
  const draftVisitIds = new Set();
  const undeliveredVisitIds = new Set();

  for (const row of estimates || []) {
    if (row.archived_at) continue;
    const custVisits = byCustomer.get(String(row.customer_id)) || [];
    if (!custVisits.length) continue;
    const deliveredMs = effectiveQuoteSentMs(row);
    if (attributeDeliveredEstimate(row, deliveredMs, custVisits, nowMs, quotedVisitIds)) continue;
    attributeUnquotedEstimate(row, custVisits, now, draftVisitIds, undeliveredVisitIds);
  }
  return { quotedVisitIds, draftVisitIds, undeliveredVisitIds };
}

function missingEstimateTag(visitId, draftVisitIds, undeliveredVisitIds) {
  if (draftVisitIds.has(visitId)) return 'unsent draft on file';
  if (undeliveredVisitIds.has(visitId)) return 'undelivered estimate on file';
  return 'no estimate created';
}

function formatMissingLine(visit, draftVisitIds, undeliveredVisitIds) {
  const first = String(visit.first_name || '').trim() || 'Customer';
  const lastInitial = String(visit.last_name || '').trim().slice(0, 1).toUpperCase();
  const label = lastInitial ? `${first} ${lastInitial}.` : first;
  return `- ${label} (${missingEstimateTag(String(visit.id), draftVisitIds, undeliveredVisitIds)})`;
}

function unquotedAlertLink(dateEt, draftCount, count, customerIds) {
  if (draftCount === count) return '/admin/estimates?filter=drafts';
  if (customerIds.length === 1) return `/admin/customers?customerId=${encodeURIComponent(customerIds[0])}`;
  return `/admin/schedule?date=${dateEt}`;
}

async function reconcileDate({ dateEt, assessmentsForDate, quotedVisitIds, draftVisitIds, undeliveredVisitIds, openKeySet, database, now }) {
  const key = dedupeKeyForDate(dateEt);
  const unquoted = assessmentsForDate.filter((row) => !quotedVisitIds.has(String(row.id)));

  if (!unquoted.length) {
    const closed = openKeySet.has(key)
      ? await closeAdminAlertKeys(database, [key], ALERT_DONE_WHEN, {
        now,
        resolution: `Every completed Waves Assessment for ${dateEt} now has a delivered quote.`,
      })
      : 0;
    return { dateEt, totalCompleted: assessmentsForDate.length, unquotedCount: 0, draftCount: 0, raised: false, closed };
  }

  const draftCount = unquoted.filter((r) => draftVisitIds.has(String(r.id))).length;
  const undeliveredCount = unquoted.filter((r) => !draftVisitIds.has(String(r.id)) && undeliveredVisitIds.has(String(r.id))).length;
  const noQuoteCount = unquoted.length - draftCount - undeliveredCount;
  const count = unquoted.length;
  const visitIds = unquoted.map((r) => String(r.id)).sort();
  const customerIds = [...new Set(unquoted.map((r) => String(r.customer_id)))].sort();
  const summaryParts = [
    `${draftCount} in unsent draft`,
    ...(undeliveredCount > 0 ? [`${undeliveredCount} undelivered on file`] : []),
    `${noQuoteCount} with no quote started`,
  ];
  const detail = [
    `${count} completed Waves Assessment${count === 1 ? '' : 's'} on ${dateEt} finished with no delivered quote (${summaryParts.join(', ')}).`,
    ...unquoted.map((row) => formatMissingLine(row, draftVisitIds, undeliveredVisitIds)),
  ].join('\n');

  const names = [...new Set(unquoted.map((row) => safeName(realName(row))).filter(Boolean))];
  const who = names.length ? listWords(names.slice(0, 2), names.length - 2) : 'A customer';
  const singleCallButtons = customerIds.length === 1
    ? require('./alert-call-button').callButtons({ customerId: customerIds[0] })
    : null;
  const alert = await raiseAdminAlert(ALERT_CATEGORY, {
    area: 'Estimates',
    action: count === 1 ? fitAction('Estimates', who, [(name) => `send ${name} an assessment quote`, (name) => `send ${name} a quote`]) : `Send quotes for ${count} finished assessments`,
    why: cutAtWord(`${who} had a free assessment on ${shortDateET(`${dateEt}T12:00:00Z`)} and no quote was sent.`, MAX_WHY_CHARS),
    severity: 'needs-you',
    link: unquotedAlertLink(dateEt, draftCount, count, customerIds),
    subject: { type: 'check', id: key },
    doneWhen: ALERT_DONE_WHEN,
    who: 'person',
    ...(singleCallButtons ? { buttons: singleCallButtons } : {}),
  }, {
    dedupeKey: key,
    dedupeOpenOnly: true,
    refreshOnDedupe: true,
    ringOnRefresh: (_existing, existingMeta) => {
      if (Array.isArray(existingMeta?.visitIds)) {
        const priorVisits = new Set(existingMeta.visitIds.map(String));
        return visitIds.some((id) => !priorVisits.has(id));
      }
      const prior = new Set(Array.isArray(existingMeta?.customerIds) ? existingMeta.customerIds.map(String) : []);
      return customerIds.some((id) => !prior.has(id));
    },
    bellDefault: true,
    detail,
    metadata: {
      source: 'assessment-unquoted-alarm',
      dateEt,
      unquotedCount: count,
      draftCount,
      visitIds,
      customerIds,
      ...(singleCallButtons ? {} : { buttons: null }),
    },
  });

  return {
    dateEt,
    totalCompleted: assessmentsForDate.length,
    unquotedCount: count,
    draftCount,
    raised: Boolean(alert && !alert.suppressed),
    closed: 0,
  };
}

async function runAssessmentUnquotedAlarm({ now = new Date(), database = defaultDb } = {}) {
  const todayEt = etDateString(now);
  const yesterdayEt = etDateString(addETDays(parseETDateTime(`${todayEt}T12:00:00`), -1));
  const openKeys = await openAdminAlertKeys(database, DEDUPE_PREFIX);
  const openKeySet = new Set(openKeys || []);

  const closedLate = await loadAssessmentsInRange(database, etDateString(addETDays(now, -CLOSED_LATE_DAYS)), yesterdayEt,
    (q) => q.where('s.status', 'completed').where(completedSince(yesterdayEt)));
  const dates = [...new Set([
    yesterdayEt,
    todayEt,
    ...[...openKeySet].map(dateFromKey).filter((d) => d && d <= todayEt),
    ...closedLate.map((row) => normalizeDateEt(row.scheduled_date)),
  ])].sort();

  const assessments = await loadAssessmentsInRange(database, dates[0], todayEt);
  const customerIds = [...new Set(assessments.map((r) => String(r.customer_id)))];
  const estimates = await loadCustomerEstimates(database, customerIds);
  const { quotedVisitIds, draftVisitIds, undeliveredVisitIds } = buildQuoteSetsForAssessments(assessments, estimates, now);

  const byDate = new Map();
  for (const row of assessments) {
    if (String(row.status || '').toLowerCase() !== 'completed') continue;
    const d = normalizeDateEt(row.scheduled_date) || todayEt;
    if (!byDate.has(d)) byDate.set(d, []);
    byDate.get(d).push(row);
  }

  let todayResult = { dateEt: todayEt, totalCompleted: 0, unquotedCount: 0, draftCount: 0, raised: false, closed: 0 };
  let totalClosed = 0;
  let totalRaised = 0;

  for (const dateEt of dates) {
    const result = await reconcileDate({
      dateEt,
      assessmentsForDate: byDate.get(dateEt) || [],
      quotedVisitIds,
      draftVisitIds,
      undeliveredVisitIds,
      openKeySet,
      database,
      now,
    });
    totalClosed += result.closed;
    if (result.raised) totalRaised += 1;
    if (dateEt === todayEt) todayResult = result;
  }

  return {
    ...todayResult,
    closed: totalClosed,
    raisedDates: totalRaised,
    datesChecked: dates,
  };
}

module.exports = {
  DEDUPE_PREFIX,
  ALERT_CATEGORY,
  ALERT_DONE_WHEN,
  isAssessmentVisit,
  dedupeKeyForDate,
  effectiveQuoteSentMs,
  runAssessmentUnquotedAlarm,
};
