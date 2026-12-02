'use strict';

/**
 * 6:05 PM ET Unquoted Waves Assessment alarm ($0/mo, zero customer messages).
 *
 * Finds today's completed free Waves Assessments that still have no non-archived
 * sent estimate on file (neither drafted-and-sent nor quoted in the last 7 days)
 * and raises one deduped internal office alert linking to Draft Quotes.
 * Auto-closes if all of today's completed assessments now have a sent quote.
 */

const defaultDb = require('../models/db');
const { etDateString, addETDays, parseETDateTime } = require('../utils/datetime-et');
const { isInternalTestCustomerId } = require('./internal-test-customers');
const { raiseAdminAlert } = require('./admin-alert-compose');
const { closeAdminAlertKeys, openAdminAlertKeys } = require('./admin-alert-episodes');

const DEDUPE_PREFIX = 'assessment-unquoted-eod:';
const ALERT_CATEGORY = 'lead';
const ALERT_DONE_WHEN = 'assessment_quoted';
const LOOKBACK_DAYS = 7;

function isAssessmentVisit(row) {
  const type = String(row?.service_type || '').toLowerCase();
  const key = String(row?.service_key_snapshot || '').toLowerCase();
  return type.includes('waves assessment') || key === 'lawn_inspection';
}

function dedupeKeyForDate(dateEt) {
  return `${DEDUPE_PREFIX}${dateEt}`;
}

async function loadTodayCompletedAssessments(database, todayEt) {
  const rows = await database('scheduled_services as s')
    .leftJoin('customers as c', 'c.id', 's.customer_id')
    .where('s.scheduled_date', todayEt)
    .where('s.status', 'completed')
    .whereNotNull('s.customer_id')
    .select(
      's.id',
      's.customer_id',
      's.service_type',
      's.service_key_snapshot',
      'c.first_name',
      'c.last_name',
    );
  return rows.filter((row) => isAssessmentVisit(row) && !isInternalTestCustomerId(row.customer_id));
}

async function loadQuoteStateByCustomer(database, customerIds, { todayEt, now }) {
  if (!customerIds.length) return { sentSet: new Set(), draftSet: new Set() };
  const sinceDate = etDateString(addETDays(parseETDateTime(`${todayEt}T12:00:00`), -LOOKBACK_DAYS));
  const since = parseETDateTime(`${sinceDate}T00:00:00`);
  const rows = await database('estimates')
    .whereIn('customer_id', customerIds)
    .whereNull('archived_at')
    .where('created_at', '>=', since)
    .where('created_at', '<=', now)
    .select('customer_id', 'status', 'sent_at');

  const QUOTED_ESTIMATE_STATUSES = new Set(['sent', 'viewed', 'accepted', 'declined', 'expired', 'scheduled']);
  const sentSet = new Set();
  const draftSet = new Set();
  for (const row of rows) {
    const cid = String(row.customer_id);
    if (row.sent_at || QUOTED_ESTIMATE_STATUSES.has(row.status)) sentSet.add(cid);
    else if (row.status === 'draft') draftSet.add(cid);
  }
  return { sentSet, draftSet };
}

function formatMissingLine(visit, draftSet) {
  const first = String(visit.first_name || '').trim() || 'Customer';
  const lastInitial = String(visit.last_name || '').trim().slice(0, 1).toUpperCase();
  const label = lastInitial ? `${first} ${lastInitial}.` : first;
  const tag = draftSet.has(String(visit.customer_id)) ? 'unsent draft on file' : 'no estimate created';
  return `- ${label} (${tag})`;
}

async function runAssessmentUnquotedAlarm({ now = new Date(), database = defaultDb } = {}) {
  const todayEt = etDateString(now);
  const key = dedupeKeyForDate(todayEt);
  const assessments = await loadTodayCompletedAssessments(database, todayEt);
  const customerIds = [...new Set(assessments.map((r) => String(r.customer_id)))];
  const { sentSet, draftSet } = await loadQuoteStateByCustomer(database, customerIds, { todayEt, now });

  const unquoted = [];
  const seenCustomers = new Set();
  for (const row of assessments) {
    const cid = String(row.customer_id);
    if (seenCustomers.has(cid) || sentSet.has(cid)) continue;
    seenCustomers.add(cid);
    unquoted.push(row);
  }

  if (!unquoted.length) {
    const open = await openAdminAlertKeys(database, key);
    const closed = open.length
      ? await closeAdminAlertKeys(database, [key], ALERT_DONE_WHEN, {
        now,
        resolution: 'Every completed Waves Assessment today now has a sent quote.',
      })
      : 0;
    return { dateEt: todayEt, totalCompleted: assessments.length, unquotedCount: 0, raised: false, closed };
  }

  const draftCount = unquoted.filter((r) => draftSet.has(String(r.customer_id))).length;
  const count = unquoted.length;
  const detail = [
    `${count} completed Waves Assessment${count === 1 ? '' : 's'} finished today with no sent quote (${draftCount} in unsent draft, ${count - draftCount} with no quote started).`,
    ...unquoted.map((row) => formatMissingLine(row, draftSet)),
  ].join('\n');

  const alert = await raiseAdminAlert(ALERT_CATEGORY, {
    area: 'Estimates',
    action: count === 1 ? 'Send quote for finished assessment' : `Send quotes for ${count} finished assessments`,
    why: `${count} completed free assessment${count === 1 ? '' : 's'} still ${count === 1 ? 'has' : 'have'} no sent quote on file.`,
    severity: 'needs-you',
    link: '/admin/estimates?filter=drafts',
    subject: { type: 'check', id: key },
    doneWhen: ALERT_DONE_WHEN,
    who: 'person',
  }, {
    dedupeKey: key,
    dedupeOpenOnly: true,
    bellDefault: true,
    detail,
    metadata: {
      source: 'assessment-unquoted-alarm',
      dateEt: todayEt,
      unquotedCount: count,
      draftCount,
    },
  });

  return {
    dateEt: todayEt,
    totalCompleted: assessments.length,
    unquotedCount: count,
    draftCount,
    raised: Boolean(alert && !alert.suppressed),
    closed: 0,
  };
}

module.exports = {
  DEDUPE_PREFIX,
  ALERT_CATEGORY,
  ALERT_DONE_WHEN,
  isAssessmentVisit,
  dedupeKeyForDate,
  runAssessmentUnquotedAlarm,
};
