'use strict';

// "What is this alert?" (ask bar step 1, item 4; owner 2026-12-23, "ok build steps"). One read for one bell: what it
// says, who it is about, whether it is still true NOW, and what can be done on it. Read-only, no model call: every
// verdict comes from the row, the relevance sweep's own rules (admin-alert-relevance.js) or the dashboard's live count.
// When none of those can judge the alert the verdict is `cannot_tell`, never a guess.
const db = require('../models/db');
const logger = require('./logger');
const { mapAlertRow, mapStanding, openAlertRows } = require('./needs-me');
const { computeDashboardAlerts } = require('./dashboard-alerts');
const { classify, loadSubjects, subjectFor, judge } = require('./admin-alert-relevance');
const { alertRecordRefs, customersForAlerts } = require('./admin-alert-customer');
const { withAlertButtons } = require('./admin-alert-buttons');
const { etDateString } = require('../utils/datetime-et');
const { dateOnlyString } = require('../utils/date-only');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LIVE_RE = /^live:([a-z0-9_-]{1,80})$/i;
const COLUMNS = ['id', 'category', 'title', 'body', 'detail', 'link', 'metadata', 'created_at', 'read_at', 'done_at', 'done_by', 'resolution'];
const MAX_OTHERS = 4;

// The record an alert names, as it stands now. Statuses and dates only.
const RECORDS = [
  ['visitId', 'visit', 'scheduled_services', ['status', 'service_type', 'scheduled_date', 'window_start']],
  ['invoiceId', 'invoice', 'invoices', ['status', 'invoice_number', 'total', 'amount_paid', 'due_date', 'paid_at']],
  ['estimateId', 'estimate', 'estimates', ['status', 'sent_at', 'accepted_at']],
  ['leadId', 'lead', 'leads', ['status', 'deleted_at']],
];

const plain = (value, key) => (/_date$/.test(key) ? dateOnlyString(value) : value);

async function recordNow(row) {
  const refs = alertRecordRefs(row);
  const found = RECORDS.find(([key]) => refs[key]);
  if (!found) return null;
  const [key, type, table, columns] = found;
  try {
    const record = await db(table).where({ id: refs[key] }).first(columns);
    if (!record) return { type, now: 'It is no longer in the portal.' };
    return { type, now: Object.fromEntries(columns.map((c) => [c, plain(record[c], c)]).filter(([, v]) => v != null)) };
  } catch (err) {
    logger.warn(`[alert-explain] ${type} read failed (${err.code || err.name})`);
    return { type, now: 'It could not be read just now.' };
  }
}

/** Is it still true? `no` and `yes` only from a rule that judged the live record; anything else is `cannot_tell`. */
async function stillTrue(row) {
  const meta = row.metadata && typeof row.metadata === 'object' ? row.metadata : {};
  if (row.done_at || meta.resolved === true || meta.resolved === 'true') {
    return { verdict: 'no', because: row.resolution || 'It was closed. No reason was saved.', closed_at: row.done_at || null };
  }
  const cls = classify(row);
  if (!cls) return { verdict: 'cannot_tell', because: 'The portal has no live check for this kind of alert. Compare what it says with the record below, if there is one.' };
  try {
    const subject = subjectFor(row, await loadSubjects([row]), etDateString(new Date()));
    const { reason } = judge(cls, subject);
    if (reason) return { verdict: 'no', because: reason };
    if (subject.contactUnknown || subject.callQuoteUnknown || subject.smsQuoteUnknown) {
      return { verdict: 'cannot_tell', because: 'The live records could not all be read just now.' };
    }
    return { verdict: 'yes', because: 'The portal just checked the live records for this kind of alert and found nothing that settles it.' };
  } catch (err) {
    logger.warn(`[alert-explain] live check failed (${err.code || err.name})`);
    return { verdict: 'cannot_tell', because: 'The live check failed just now.' };
  }
}

async function explainStanding(id, now) {
  const { alerts = [], failures = [] } = await computeDashboardAlerts();
  const alert = alerts.find((a) => String(a.id) === id);
  if (alert) {
    const item = mapStanding(alert, now);
    return {
      alert: { headline: item.headline, area: item.area, count: item.count, amount: item.amount },
      still_true: { verdict: 'yes', because: 'This is a live count, read just now. It clears itself at zero.' },
      next_step: { open: item.link, buttons: [] },
    };
  }
  const failed = failures.some((f) => String(f.id) === id || (f.alertIds || []).map(String).includes(id));
  return {
    alert: { headline: null },
    still_true: failed
      ? { verdict: 'cannot_tell', because: 'The live count could not be read just now.' }
      : { verdict: 'no', because: 'The live count is zero now, so this alert has cleared.' },
    next_step: { open: null, buttons: [] },
  };
}

async function explainRow(row, now) {
  const item = mapAlertRow(row, now);
  const [customers, [served], record, verdict] = await Promise.all([
    customersForAlerts(db, [row]), withAlertButtons([row], { role: 'admin' }), recordNow(row), stillTrue(row),
  ]);
  return {
    alert: {
      headline: item.headline, says: item.why, detail: item.detail === item.why ? null : item.detail,
      area: item.area, raised_at: item.createdAt, who_acts: item.who, clears_when: item.doneWhen,
    },
    about: { customer: customers.get(String(row.id)) || null, record },
    still_true: verdict,
    // The buttons are on the bell itself; this read presses nothing.
    next_step: { open: item.link, buttons: (served.actions || []).map((a) => a.label) },
  };
}

const wordsOf = (text) => new Set((String(text || '').toLowerCase().match(/[a-z0-9]{3,}/g) || []));

/** Open alerts whose title or customer shares the most asked words, newest first; with no words, simply the newest. */
async function findOpen(words, fullAccess) {
  const rows = await openAlertRows('admin', null, fullAccess);
  const asked = [...wordsOf(words)];
  if (!asked.length) return rows;
  const customers = await customersForAlerts(db, rows);
  const scored = rows.map((row) => {
    const text = wordsOf(`${row.title} ${customers.get(String(row.id))?.name || ''}`);
    return { row, hits: asked.filter((w) => text.has(w)).length };
  });
  const most = Math.max(0, ...scored.map((s) => s.hits));
  return most ? scored.filter((s) => s.hits === most).map((s) => s.row) : [];
}

const readRow = (id, fullAccess) => {
  const query = db('notifications').where({ id, recipient_type: 'admin' });
  if (!fullAccess) query.whereRaw("COALESCE(metadata->>'ownerOnly', '') <> 'true'");
  return query.first(COLUMNS);
};

async function explainAlert({ alertId = null, words = '', fullAccess = false, now = new Date() } = {}) {
  const live = LIVE_RE.exec(String(alertId || ''));
  if (live) return explainStanding(live[1], now);
  if (alertId && !UUID_RE.test(alertId)) return { error: 'That is not an alert id.' };
  const found = alertId ? [{ id: alertId }] : await findOpen(words, fullAccess);
  if (!found.length) return { error: 'No open alert matches those words. It may already be closed.' };
  const row = await readRow(found[0].id, fullAccess);
  if (!row) return { error: 'That alert is no longer in the portal.' };
  return {
    ...(await explainRow(row, now)),
    ...(found.length > 1 ? { other_matches: found.slice(1, 1 + MAX_OTHERS).map((r) => ({ id: r.id, headline: r.title })) } : {}),
  };
}

module.exports = { explainAlert };
