'use strict';

/**
 * What the call move reader is shown: the customer's homes, visits, recent
 * texts, notes and earlier calls. Read only.
 *
 * With `asOf` (the replay of old calls) the visits are put back to how they
 * stood at that moment, from reschedule_log and job_status_history, and the
 * notes are left out: they carry no date, so they could give the answer away.
 */

const { addDateOnlyDays, dateOnlyString } = require('../utils/date-only');
const { etDateString } = require('../utils/datetime-et');
const { addressKey } = require('./customer-properties');
const { excludeUnresolvedSendReservations } = require('./messaging/review-ask-reservation');
const { whereNotSandboxCall } = require('./voice-agent/relay-protocol');

const DAYS_BACK = 30;
const DAYS_AHEAD = 100;
const TEXT_DAYS = 14;
const CALL_DAYS = 60;
const MAX_TEXTS = 15;
const MAX_CALLS = 3;
const MAX_LINE = 400;
const SHOWN_STATUSES = new Set(['pending', 'confirmed', 'rescheduled', 'completed']);

const clip = (text) => String(text || '').replace(/\s+/g, ' ').trim().slice(0, MAX_LINE);
const dayBefore = (at, days) => new Date(at.getTime() - days * 86400000);

function firstPerVisit(rows, key) {
  const first = new Map();
  for (const row of rows) if (!first.has(row[key])) first.set(row[key], row);
  return first;
}

// Some closings write no history row: a visit cancelled or finished after
// `asOf` was still open then.
function statusBefore(visit, asOf) {
  const closedAt = visit.status === 'cancelled' ? visit.cancelled_at : visit.completed_at;
  return closedAt && new Date(closedAt) > asOf && ['cancelled', 'completed'].includes(visit.status) ? 'confirmed' : visit.status;
}

// The visits as they stood at `asOf`: the first move and the first status
// change logged after it say what each visit was before. A move logged with no
// old time leaves the time unknown: today's would give the answer away.
async function rewindVisits(conn, visits, asOf) {
  const existing = visits.filter((visit) => new Date(visit.created_at) <= asOf);
  const ids = existing.map((visit) => visit.id);
  if (!ids.length) return [];
  const [moves, changes] = await Promise.all([
    conn('reschedule_log').whereIn('scheduled_service_id', ids).where('created_at', '>', asOf).whereNotNull('original_date')
      .orderBy('created_at', 'asc').select('scheduled_service_id', 'original_date', 'original_window'),
    conn('job_status_history').whereIn('job_id', ids).where('transitioned_at', '>', asOf).whereNotNull('from_status')
      .orderBy('transitioned_at', 'asc').select('job_id', 'from_status'),
  ]);
  const move = firstPerVisit(moves, 'scheduled_service_id');
  const change = firstPerVisit(changes, 'job_id');
  return existing.map((visit) => {
    const was = move.get(visit.id);
    return {
      ...visit,
      status: change.get(visit.id)?.from_status || statusBefore(visit, asOf),
      ...(was ? { scheduled_date: was.original_date, window_start: was.original_window ? was.original_window.split('-')[0] : null } : {}),
    };
  });
}

function homeOf(visit, propertyById, customer) {
  const property = visit.property_id && propertyById.get(String(visit.property_id));
  if (property) return property;
  if (!visit.service_address_line1) return customer;
  return { address_line1: visit.service_address_line1, address_line2: visit.service_address_line2, city: visit.service_address_city, zip: visit.service_address_zip };
}

// One label per home, so two spellings of one address stay one home.
function homeLabels() {
  const labels = new Map();
  return (home) => {
    if (!home?.address_line1) return '';
    const key = addressKey(home);
    if (!labels.has(key)) labels.set(key, [home.address_line1, home.address_line2, home.city].filter(Boolean).join(', '));
    return labels.get(key);
  };
}

async function loadVisits(conn, customer, properties, at, asOf) {
  const rows = await conn('scheduled_services').where({ 'scheduled_services.customer_id': customer.id })
    .leftJoin('services', 'services.id', 'scheduled_services.service_id')
    .orderBy('scheduled_services.scheduled_date', 'asc')
    .select('scheduled_services.id', 'scheduled_services.created_at', 'scheduled_services.scheduled_date', 'scheduled_services.window_start',
      'scheduled_services.status', 'scheduled_services.cancelled_at', 'scheduled_services.completed_at', 'scheduled_services.visit_id', 'scheduled_services.is_recurring', 'scheduled_services.service_type',
      'scheduled_services.property_id', 'scheduled_services.service_address_line1', 'scheduled_services.service_address_line2',
      'scheduled_services.service_address_city', 'scheduled_services.service_address_zip', 'services.name as service_name');
  const visits = asOf ? await rewindVisits(conn, rows, asOf) : rows;
  const today = etDateString(at);
  const from = addDateOnlyDays(today, -DAYS_BACK);
  const to = addDateOnlyDays(today, DAYS_AHEAD);
  const byId = new Map(properties.map((property) => [String(property.id), property]));
  const label = homeLabels();
  const day = (visit) => dateOnlyString(visit.scheduled_date);
  const shown = visits.filter((visit) => SHOWN_STATUSES.has(visit.status) && day(visit) >= from && day(visit) <= to)
    .sort((a, b) => day(a).localeCompare(day(b)))
    .map((visit) => ({ ...visit, address: label(homeOf(visit, byId, customer)) }));
  return { visits: shown, homes: [...new Set([customer, ...properties].map(label).filter(Boolean))] };
}

async function loadTexts(conn, customerId, at) {
  const rows = await excludeUnresolvedSendReservations(conn('sms_log').where({ customer_id: customerId }))
    .where('created_at', '<', at).where('created_at', '>', dayBefore(at, TEXT_DAYS))
    .orderBy('created_at', 'desc').limit(MAX_TEXTS).select('direction', 'message_body', 'created_at');
  return rows.reverse().filter((row) => row.message_body)
    .map((row) => `${etDateString(new Date(row.created_at))} ${row.direction === 'inbound' ? 'customer' : 'Waves'}: ${clip(row.message_body)}`);
}

async function loadPastCalls(conn, call, customerId, at) {
  const rows = await conn('call_log').where({ customer_id: customerId }).whereNot({ id: call.id })
    .modify((query) => whereNotSandboxCall(query))
    .where('created_at', '<', at).where('created_at', '>', dayBefore(at, CALL_DAYS)).whereNotNull('call_summary')
    .orderBy('created_at', 'desc').limit(MAX_CALLS).select('call_summary', 'created_at');
  return rows.reverse().map((row) => `earlier call ${etDateString(new Date(row.created_at))}: ${clip(row.call_summary)}`);
}

async function loadCallMoveContext(conn, { call, callAt, asOf = null }) {
  const at = asOf || new Date(callAt);
  const customer = await conn('customers').where({ id: call.customer_id }).first();
  if (!customer) return null;
  const properties = await conn('customer_properties').where({ customer_id: customer.id, active: true }).select('*');
  const [calendar, messages, pastCalls] = await Promise.all([
    loadVisits(conn, customer, properties, at, asOf),
    loadTexts(conn, customer.id, at),
    loadPastCalls(conn, call, customer.id, at),
  ]);
  const notes = asOf ? [] : [customer.crm_notes, customer.internal_notes].filter(Boolean).map((note) => `on the account: ${clip(note)}`);
  return {
    ...calendar, messages, notes: [...notes, ...pastCalls], customer, properties,
    customerName: [customer.first_name, customer.last_name].filter(Boolean).join(' ') || null,
  };
}

module.exports = { loadCallMoveContext };
