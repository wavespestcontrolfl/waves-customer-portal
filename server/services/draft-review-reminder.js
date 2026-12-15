'use strict';

/**
 * Held AI estimate draft 30-minute reminder banner (owner 2026-12-14 "ok do your rec").
 *
 * An OPEN `lead` admin bell raised by estimator_engine with an `estimateId` that
 * is still unsent (`status = 'draft'`, `sent_at IS NULL`, not archived/accepted/declined)
 * after 30 business minutes (Mon-Sat, 8:00 AM to 6:00 PM ET) sends ONE admin-only
 * phone banner via the shared lead-reminder-sweep mechanism.
 *
 * Sends nothing to a lead or customer. Never throws into the sweep.
 */

const db = require('../models/db');
const logger = require('./logger');
const { etParts, etDateString, parseETDateTime } = require('../utils/datetime-et');
const sweep = require('./lead-reminder-sweep');

const LABEL = 'draft-review-reminder';
const STAMP = 'draftReviewReminderAt';
const REMINDER_PREFIX = '30-min reminder: held quote draft is still unsent.';
const PUSH_AFTER_MINUTES = 30;
const PUSH_LATE_MINUTES = 180;
const WINDOW_MS = 48 * 60 * 60 * 1000;
const OPEN_HOUR = 8;
const CLOSE_HOUR = 18;
const OFFICE = Object.freeze({
  start: '08:00',
  end: '18:00',
  closed: { has: (date) => new Date(`${date}T12:00:00Z`).getUTCDay() === 0 },
});
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const relevance = () => require('./admin-alert-relevance');

const uuidOrNull = (value) => {
  const text = value == null ? '' : String(value).trim();
  return UUID_RE.test(text) ? text.toLowerCase() : null;
};

function inBusinessHours(date) {
  const { hour, dayOfWeek } = etParts(date);
  return dayOfWeek !== 0 && hour >= OPEN_HOUR && hour < CLOSE_HOUR;
}

const businessDueAt = (from, minutes) => require('./callback-cards').staffedDeadline(from, OFFICE, minutes);
const businessDayClose = (date) => parseETDateTime(`${etDateString(date)}T${OFFICE.end}`);

function pushWindow(askedAt) {
  const dueAt = businessDueAt(askedAt, PUSH_AFTER_MINUTES);
  return { dueAt, expiresAt: businessDueAt(dueAt, PUSH_LATE_MINUTES) };
}

const KIND = { stamp: STAMP, match: [{ categories: ['lead'] }] };

function parseIsoDate(raw) {
  if (!raw) return null;
  const d = new Date(raw);
  return Number.isFinite(d.getTime()) ? d : null;
}

function dueItems(rows, now) {
  const { bellEventAt, parseMeta } = relevance();
  const floor = now.getTime() - WINDOW_MS;
  const items = [];
  for (const row of rows) {
    const meta = parseMeta(row.metadata);
    if (meta.estimator_engine !== true) continue;
    const estimateId = uuidOrNull(meta.estimateId);
    if (!estimateId) continue;
    // Measure from the advertised draft's own queued timestamp so replacement
    // drafts start a fresh 30-business-minute clock instead of inheriting an
    // earlier bell's timestamp.
    const askedAt = parseIsoDate(meta.draftQueuedAt) || bellEventAt(row);
    if (!askedAt || askedAt.getTime() <= floor) continue;
    const { dueAt, expiresAt } = pushWindow(askedAt);
    if (!dueAt || dueAt.getTime() > now.getTime()) continue;
    if (expiresAt && expiresAt.getTime() <= now.getTime()) continue;
    items.push({ row, meta, askedAt, expiresAt, estimateId });
  }
  return items;
}

function isEstimateStillUnsentDraft(est) {
  if (!est) return false;
  return est.status === 'draft'
    && est.sent_at == null
    && est.archived_at == null
    && est.accepted_at == null
    && est.declined_at == null;
}

async function stillWaiting(items) {
  if (!items.length) return [];
  const ids = [...new Set(items.map((item) => item.estimateId))];
  const rows = await db('estimates')
    .whereIn('id', ids)
    .select('id', 'status', 'sent_at', 'archived_at', 'accepted_at', 'declined_at');
  const byId = new Map(rows.map((r) => [String(r.id).toLowerCase(), r]));
  return items.filter((item) => isEstimateStillUnsentDraft(byId.get(item.estimateId)));
}

async function runDraftReviewReminder({ now = new Date(), pageSize, clock } = {}) {
  if (!inBusinessHours(now)) return { skipped: true, reason: 'quiet_hours' };
  const out = await sweep.runSweep({
    ...KIND,
    label: LABEL,
    windowMs: WINDOW_MS,
    reminderPrefix: REMINDER_PREFIX,
    dueItems,
    waiting: stillWaiting,
    inHours: inBusinessHours,
    closesAt: businessDayClose,
  }, { now, pageSize, clock });
  if (out.sent) logger.info(`[${LABEL}] queued ${out.sent} reminder banner(s): held quote draft still unsent after 30 business minutes`);
  return { skipped: false, due: out.due, reminded: out.sent, sends: out.sends };
}

const _private = {
  LABEL,
  STAMP,
  REMINDER_PREFIX,
  PUSH_AFTER_MINUTES,
  inBusinessHours,
  pushWindow,
  dueItems,
  stillWaiting,
  isEstimateStillUnsentDraft,
};

module.exports = {
  runDraftReviewReminder,
  _private,
  __private: _private,
};
