'use strict';

/**
 * What an Unbooked caller did after the call that put them on the list (owner 2026-12-28: a reminder knows about later
 * calls, texts, emails and the app). The row says it; it never hides the row: which visit a cancel covers is the
 * office's call (call-cancel-guard.js, #7152).
 *
 * contactSince(conn, calls) -> Map of call id -> { kind, at }, absent when nothing came in since. A cancel comes first
 * (`canceled` on a call, `asked_to_cancel` in the app or by the office), else the newest `texted`, `called` or `emailed`.
 * People are matched by the call's customer, and texts and calls (a cancel included) also by the call's own number. Read-only.
 */
const logger = require('./logger');
const { excludeUnresolvedSendReservations } = require('./messaging/review-ask-reservation');
const { whereNotSandboxCall } = require('./voice-agent/relay-protocol');

const CLOSED_REQUESTS = ['resolved', 'closed', 'cancelled', 'canceled'];
// The other side's number, or null: withheld numbers all read "anonymous" and name nobody.
const callerPhone = (call) => {
  const phone = String((String(call.direction || '').startsWith('outbound') ? call.to_phone : call.from_phone) || '');
  return /^\+\d{8,15}$/.test(phone) ? phone : null;
};
const newest = (events) => events.reduce((a, b) => (!a || new Date(b.at) > new Date(a.at) ? b : a), null);

// Every inbound contact and cancel request from these people since `from`: [{ kind, at, customer_id, phone }].
async function loadEvents(conn, { customerIds, phones, from }) {
  const theirs = (query) => query.where({ direction: 'inbound' }).where('created_at', '>', from)
    .where((q) => q.whereIn('customer_id', customerIds).orWhereIn('from_phone', phones))
    .select('customer_id', 'from_phone as phone', 'created_at as at');
  const [texts, calls, mail, requests] = await Promise.all([
    theirs(excludeUnresolvedSendReservations(conn('sms_log'))),
    theirs(whereNotSandboxCall(conn('call_log'))),
    // The mailbox's own link: it never credits a customer with one of our addresses (email-sync.js upsertEmail).
    conn('emails').whereIn('customer_id', customerIds).where('received_at', '>', from).select('customer_id', 'received_at as at'),
    conn('service_requests').whereIn('customer_id', customerIds).where({ category: 'cancellation' }).where('created_at', '>', from)
      .where((q) => q.whereNull('status').orWhereNotIn('status', CLOSED_REQUESTS)).select('customer_id', 'created_at as at'),
  ]);
  const as = (kind, rows) => rows.map((row) => ({ ...row, kind }));
  return { contacts: [...as('texted', texts), ...as('called', calls), ...as('emailed', mail)], requests: as('asked_to_cancel', requests) };
}

async function contactSince(conn, calls) {
  const out = new Map();
  if (!calls.length) return out;
  try {
    const { latestCancelCalls } = require('./call-cancel-guard');
    const [{ contacts, requests }, canceled] = await Promise.all([
      loadEvents(conn, {
        customerIds: [...new Set(calls.map((call) => call.customer_id).filter(Boolean))],
        phones: [...new Set(calls.map(callerPhone).filter(Boolean))],
        from: new Date(Math.min(...calls.map((call) => new Date(call.created_at).getTime()))),
      }),
      latestCancelCalls(calls.map((call) => ({ customerId: call.customer_id, phone: callerPhone(call) }))),
    ]);
    for (const [i, call] of calls.entries()) {
      const later = (event) => new Date(event.at) > new Date(call.created_at)
        && ((call.customer_id && event.customer_id === call.customer_id) || (event.phone && event.phone === callerPhone(call)));
      const cancel = canceled[i] && new Date(canceled[i].at) > new Date(call.created_at) ? [{ kind: 'canceled', at: canceled[i].at }] : [];
      const event = newest([...requests.filter(later), ...cancel]) || newest(contacts.filter(later));
      if (event) out.set(call.id, { kind: event.kind, at: new Date(event.at).toISOString() });
    }
  } catch (err) {
    // The list stands without it. Never err.message: a Knex error carries the SQL with its bindings.
    logger.warn(`[call-contact-since] read failed (${err?.code || 'no code'})`);
  }
  return out;
}

module.exports = { contactSince };
