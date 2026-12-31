// Two ringing in-app office alerts from the public reschedule page (owner 2026-12-21, "ok build"): a plan customer who
// opened the page and left without moving the visit, and the words a customer sent from "None of these work". Neither
// sends a text or an email, and neither changes the visit.
const crypto = require('crypto');
const db = require('../models/db');
const logger = require('./logger');
const { rescheduleRequestBoxLive } = require('../config/feature-gates');
const { cutAtWord } = require('./admin-alert-compose');
const { recordOwnerAlert } = require('./owner-alerts');
const { dayAndTime } = require('./reschedule-failed-confirm');
const { ADMIN_RESCHEDULE_INITIATORS } = require('./no-show-tracking-rules');
const { etDateString } = require('../utils/datetime-et');

const LEFT = 'reschedule-left';
const REQUEST = 'reschedule-request';
const LEFT_AFTER = "interval '2 hours'";
const LOOKBACK = "interval '24 hours'";
const MAX_MESSAGE = 500;
const REQUESTS_PER_DAY = 3;
const RETRY_WINDOW_MS = 10 * 60 * 1000;
// The office moved it, by any of its paths. The overnight planner is not an answer to the customer.
const OFFICE_MOVERS = [...ADMIN_RESCHEDULE_INITIATORS, 'tech'];

const nameOf = (svc) => [svc.cust_first_name, svc.cust_last_name].filter(Boolean).join(' ') || 'A customer';

function alertFields(svc) {
  return {
    subject: { type: 'visit', id: String(svc.id) },
    link: `/admin/customers?customerId=${encodeURIComponent(svc.customer_id)}`,
    metadata: { customerId: svc.customer_id },
  };
}

// Plan visits still ahead whose reschedule page a customer last opened 2 to 24 hours ago, not moved by the customer or
// the office since that first open, and not already in front of the office (an alert from this page on this visit).
async function customersWhoLeft(database = db) {
  const { rows } = await database.raw(`
    WITH opened AS (
      SELECT subject_id, min(viewed_at) AS first_open, max(viewed_at) AS last_open
      FROM customer_page_views
      WHERE page = 'reschedule' AND subject_type = 'scheduled_service' AND viewed_at > now() - ${LOOKBACK}
      GROUP BY subject_id
      HAVING max(viewed_at) <= now() - ${LEFT_AFTER}
    )
    SELECT s.id, s.customer_id, s.service_type, s.scheduled_date::text AS scheduled_date, s.window_start::text AS window_start,
      c.first_name AS cust_first_name, c.last_name AS cust_last_name
    FROM opened o
    JOIN scheduled_services s ON s.id::text = o.subject_id
    JOIN customers c ON c.id = s.customer_id AND c.active AND c.deleted_at IS NULL
    WHERE (s.is_recurring OR s.recurring_parent_id IS NOT NULL)
      AND s.status IN ('pending', 'confirmed')
      AND (s.scheduled_date + COALESCE(s.window_start, time '23:59')) AT TIME ZONE 'America/New_York' > now()
      AND NOT EXISTS (
        SELECT 1 FROM reschedule_log r
        WHERE r.scheduled_service_id = s.id AND r.created_at >= o.first_open
          AND (r.initiated_by LIKE 'customer%' OR r.initiated_by = ANY(?))
      )
      AND NOT EXISTS (
        SELECT 1 FROM notifications n
        WHERE n.metadata->>'ownerAlert' IN ('${LEFT}', '${REQUEST}', 'reschedule-failed')
          AND n.metadata->'subject'->>'id' = s.id::text
          AND n.created_at > now() - interval '7 days'
      )
    ORDER BY s.scheduled_date
    LIMIT 25`, [OFFICE_MOVERS]);
  return rows;
}

async function runRescheduleLeftSweep() {
  const visits = await customersWhoLeft();
  for (const svc of visits) {
    await recordOwnerAlert(LEFT, {
      ...alertFields(svc),
      action: 'call a customer who did not finish moving a visit',
      why: `${cutAtWord(nameOf(svc), 40)} opened the reschedule page and left without moving the visit.`,
      text: [
        `${nameOf(svc)} opened the reschedule page more than 2 hours ago and did not move the visit.`,
        svc.service_type || 'service',
        `Still on the schedule: ${dayAndTime(svc.scheduled_date, svc.window_start)}`,
        'A quick call can find a time that works.',
      ].join('\n'),
      // The query above holds repeats for 7 days; the day in the key lets a later visit to the page ring again.
      dedupeKey: `owner-alert:${LEFT}:${svc.id}:${etDateString()}`,
      itemKeys: [String(svc.id)],
    });
  }
  if (visits.length) logger.info(`[reschedule-follow-up] ${visits.length} customer(s) left without moving a visit`);
  return { alerted: visits.length };
}

// A visit the customer can still ask about: one the page can move, or one only the office can.
const canAsk = (elig) => rescheduleRequestBoxLive()
  && (Boolean(elig?.ok) || ['past', 'not_available', 'self_serve_notice', 'move_limit'].includes(elig?.reason));

// { ok } | { ok: false, status, error }. The office must have the words before the customer reads "sent".
async function recordRequest(svc, message) {
  const [{ count }] = await db('notifications')
    .whereRaw("metadata->>'ownerAlert' = ? AND metadata->'subject'->>'id' = ? AND created_at > now() - interval '1 day'", [REQUEST, String(svc.id)])
    .count({ count: '*' });
  if (Number(count) >= REQUESTS_PER_DAY) {
    return { ok: false, status: 429, error: 'We already have your messages for this visit. Please text or call us and we\'ll sort it out.' };
  }
  // A retry of the same words within minutes is one alert; the same words later are a new request.
  const id = `${svc.id}:${Math.floor(Date.now() / RETRY_WINDOW_MS)}:${crypto.createHash('sha256').update(message).digest('hex').slice(0, 16)}`;
  const result = await recordOwnerAlert(REQUEST, {
    ...alertFields(svc),
    action: 'answer a request from the reschedule page',
    why: `${cutAtWord(nameOf(svc), 40)} found no time that works and wrote to the office.`,
    text: [
      `${nameOf(svc)} wrote from the reschedule page:`,
      `"${message}"`,
      svc.service_type || 'service',
      `On the schedule: ${dayAndTime(svc.scheduled_date, svc.window_start)}`,
      'Nothing was changed. The page said our team will call or text them.',
    ].join('\n'),
    dedupeKey: `owner-alert:${REQUEST}:${id}`,
    itemKeys: [id],
  });
  if (result?.ok) return { ok: true };
  return { ok: false, status: 503, error: 'We couldn\'t send that just now. Please text or call us and we\'ll help.' };
}

// When the customer or the office last gave each of these visits a new day or start (never the overnight planner, never a
// new technician alone, nor a rain-out's placeholder day while the customer picks), by visit id. The alert closer (admin-alert-schedule-relevance.js) reads it to settle this file's
// two alerts. A day typed straight into the appointment's edit form writes no log row: that alert waits for a contact.
async function lastMovedByPerson(conn, visitIds) {
  const { PERSON_MOVERS } = require('./schedule-visit-proof');
  const { placementSql } = require('./auto-dispatch/eligibility');
  const { PICK_LOG_MARKER } = require('./rain-out');
  const rows = await conn('reschedule_log').whereIn('scheduled_service_id', visitIds)
    .whereRaw('notes IS DISTINCT FROM ?', [PICK_LOG_MARKER]).whereIn('initiated_by', PERSON_MOVERS).whereNotNull('new_date').whereRaw(placementSql())
    .groupBy('scheduled_service_id').select('scheduled_service_id').max('created_at as moved_at');
  return new Map(rows.map((row) => [String(row.scheduled_service_id), row.moved_at]));
}

module.exports = { lastMovedByPerson, runRescheduleLeftSweep, customersWhoLeft, recordRequest, canAsk, MAX_MESSAGE };
