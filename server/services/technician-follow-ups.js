'use strict';

/**
 * What a technician still has to settle on their own visits, for Follow-ups on Schedule (owner 2026-12-27): visits whose day
 * is over and that are still open, visits on hold, and visits that need another one. The rows have the shape of the office's
 * lists, with no price, invoice or phone number. Read-only.
 */
const db = require('../models/db');
const { applyStaleVisitEligibility } = require('./stale-visit-sweep');
const { listHeldVisits } = require('./visit-hold');
const { withFollowupState } = require('./followup-due-alerts');
const { techAccessCutoff, redactFreeTextAccessCodes, TECH_ACCESS_WINDOW_DAYS } = require('./technician-visit-scope');
const { INTERNAL_TEST_CUSTOMER_IDS } = require('./internal-test-customers');
const { dateOnlyString } = require('../utils/date-only');
const { etDateString } = require('../utils/datetime-et');

const TO_BOOK = ['follow_up_needed', 'visit_incomplete'];
// What the closeout said about the visit that is needed. A payload can hold more: it stays with the office.
const SAID = ['incompleteReason', 'note', 'followupPolicy', 'source', 'suggestedFollowupDate'];

const nameOf = (row) => [row.first_name, row.last_name].filter(Boolean).join(' ') || null;
const visitLink = (id, day) => `/admin/dispatch?tab=schedule&date=${day}&appointment=${id}`;

// A technician may open and close a visit for as many days as techAccessCutoff allows. After that it is the office's.
async function openVisits(conn, technicianId) {
  const rows = await applyStaleVisitEligibility(conn('scheduled_services as s'), etDateString(), 's')
    .where('s.technician_id', technicianId).where('s.scheduled_date', '>=', techAccessCutoff())
    .leftJoin('customers as c', 's.customer_id', 'c.id')
    .orderBy([{ column: 's.scheduled_date', order: 'desc' }, 's.id'])
    .select('s.id', 's.customer_id', 's.service_type', 's.scheduled_date', 's.status', 's.arrived_at', 'c.first_name', 'c.last_name');
  return rows.map((row) => {
    const scheduledDate = dateOnlyString(row.scheduled_date);
    return {
      sourceRecordId: row.id, href: visitLink(row.id, scheduledDate), customer: { id: row.customer_id, name: nameOf(row) },
      metadata: { serviceType: row.service_type, scheduledDate, status: row.status, arrived: Boolean(row.arrived_at) || row.status === 'on_site' },
    };
  });
}

async function heldVisits(conn, technicianId) {
  return (await listHeldVisits({ conn, technicianId })).map((visit) => ({
    id: visit.id, customerName: visit.customerName, serviceType: visit.serviceType, scheduledDate: visit.scheduledDate,
    holdNote: redactFreeTextAccessCodes(visit.holdNote), daysOnHold: visit.daysOnHold,
  }));
}

function saidBy(payload) {
  const said = typeof payload === 'string' ? JSON.parse(payload) : payload || {};
  return Object.fromEntries(SAID.filter((key) => said[key] != null)
    .map((key) => [key, ['note', 'incompleteReason'].includes(key) ? redactFreeTextAccessCodes(said[key]) : said[key]]));
}

async function visitsToBook(conn, technicianId) {
  const rows = await conn('dispatch_alerts as a').join('scheduled_services as s', 'a.job_id', 's.id').leftJoin('customers as c', 's.customer_id', 'c.id')
    .whereNull('a.resolved_at').whereIn('a.type', TO_BOOK).where('s.technician_id', technicianId)
    .where((q) => q.whereNull('s.customer_id').orWhereNotIn('s.customer_id', INTERNAL_TEST_CUSTOMER_IDS))
    .orderBy(['a.created_at', 'a.id'])
    .select('a.id', 'a.type', 'a.severity', 'a.job_id', 'a.payload', 'a.created_at', 'a.resolved_at', 's.customer_id', 's.property_id',
      's.status as job_status', 's.service_type', 's.scheduled_date', 'c.first_name', 'c.last_name');
  const cutoff = techAccessCutoff();
  return (await withFollowupState(rows, { database: conn })).map(({ first_name: first, last_name: last, payload, scheduled_date: date, ...alert }) => {
    const day = dateOnlyString(date);
    return { ...alert, scheduled_date: day, customer_first_name: first, customer_last_name: last, payload: saidBy(payload), closed_to_tech: !(day >= cutoff) };
  });
}

/** Every list of one technician. */
async function technicianFollowUps(technicianId, { conn = db } = {}) {
  const [visits, held, alerts] = await Promise.all([openVisits(conn, technicianId), heldVisits(conn, technicianId), visitsToBook(conn, technicianId)]);
  return { visits, held, alerts, reviewWindowDays: TECH_ACCESS_WINDOW_DAYS };
}

module.exports = { technicianFollowUps };
