/**
 * Did this customer just reach out to us, or talk with us? (owner 2026-12-26:
 * "if the customer reaches out to us in any way, shape, or form, email, text,
 * call, portal ... at any time, we should be able to respond", and automations
 * "have the green light if we just talk to the customer and we make a change").
 *
 * The tie-in for the 8 AM-8 PM send window (validators/send-window.js): the
 * notice of a booking, a move, a cancellation or a started plan goes at any
 * hour when the customer was in touch within ENGAGED_HOURS. Texts nobody asked
 * for (reminders, dunning, review asks, marketing) are never on these lists,
 * so contact never opens the night to them.
 *
 * It opens the night only for the person who was in touch: the number that
 * texted or called, the added contact who wrote in the portal, or the
 * account's own number when the holder emailed or wrote in the portal. An unreadable record reads as "no
 * contact", so the text waits for morning. Logs carry no phone or address.
 */
const db = require('../../models/db');
const logger = require('../logger');
const { personCallBackSql } = require('../staff-contact');
const { personSentFilter } = require('../email/email-customer-link');
const { whereNotSandboxCall } = require('../voice-agent/relay-protocol');
const { phoneIdentityKey } = require('../../utils/phone');
const { phoneFingerprint } = require('../service-contact-events');

// A working day: a change made in the evening still answers that morning's call.
const ENGAGED_HOURS = 12;

const CHANGE_NOTICE_TYPES = new Set([
  'confirmation',
  'appointment_rescheduled',
  'appointment_cancelled',
  'appointment_series_cancelled',
  'reschedule_link_promise',
]);
const CHANGE_NOTICE_ENTRY_POINTS = new Set([
  'admin_make_recurring',
  'admin_recurring_appointment_created',
  'annual_prepay_activation',
  'appointment_tagger_welcome',
  'estimate_converter_welcome',
  'wizard_series_activation_welcome',
]);

function isChangeNotice(input) {
  return CHANGE_NOTICE_TYPES.has(input.metadata?.original_message_type) || CHANGE_NOTICE_ENTRY_POINTS.has(input.entryPoint);
}

// The stored number as phoneIdentityKey reads it: a US number in any format is its ten digits, and a foreign one ('+' with
// another country code) is NULL, so it can never match a US number that shares its last ten digits.
const usNumberSql = (column) => `CASE WHEN REGEXP_REPLACE(${column}, '[^0-9]', '', 'g') ~ '^1[0-9]{10}$'
    OR (TRIM(${column}) NOT LIKE '+%' AND REGEXP_REPLACE(${column}, '[^0-9]', '', 'g') ~ '^[0-9]{10}$')
  THEN RIGHT(REGEXP_REPLACE(${column}, '[^0-9]', '', 'g'), 10) END`;

// The number itself texted us, called us, or spoke with a person who called it.
function phoneContact(conn, last10, since) {
  return [
    conn('sms_log').where({ direction: 'inbound' }).where('created_at', '>=', since)
      .whereRaw("COALESCE(message_type, '') NOT LIKE 'job\\_%'")
      .whereRaw(`${usNumberSql('from_phone')} = ?`, [last10]),
    conn('call_log').where({ direction: 'inbound' }).where('created_at', '>=', since)
      .modify((q) => whereNotSandboxCall(q)).whereRaw(`${usNumberSql('from_phone')} = ?`, [last10]),
    conn('call_log').where({ direction: 'outbound' }).where('created_at', '>=', since)
      .whereRaw(personCallBackSql('call_log')).modify((q) => whereNotSandboxCall(q)).whereRaw(`${usNumberSql('to_phone')} = ?`, [last10]),
  ];
}

// Portal requests the customer makes outside the request form: the reschedule button, the moving page, the portal chat.
const PORTAL_REQUEST_SOURCES = ['customer_portal_reschedule', 'moving_page', 'portal_chat'];

// An email from the account's own address.
function emailContact(conn, customer, since) {
  return conn('emails as em').where('em.customer_id', customer.id).where('em.received_at', '>=', since)
    .whereRaw('LOWER(em.from_address) = LOWER(TRIM(?))', [customer.email || ''])
    .whereRaw(`NOT COALESCE((${personSentFilter('em')}), FALSE)`)
    .whereRaw("NOT COALESCE(jsonb_exists(em.label_ids::jsonb, 'SPAM'), FALSE)").whereNull('em.quarantined_at');
}

// A portal message or a portal request from the person at this number: an added contact's carries their number's
// fingerprint (contactSenderOf), the account holder's carries none.
function portalContact(conn, { customerId, last10, isHolder, since }) {
  const wroteIt = (column) => (q) => (isHolder
    ? q.whereRaw(`${column}->'contactSender' IS NULL`)
    : q.whereRaw(`${column}->'contactSender'->>'phoneFingerprint' = ?`, [phoneFingerprint(last10)]));
  return [
    conn('messages as m').join('conversations as cv', 'cv.id', 'm.conversation_id').modify(wroteIt('m.metadata'))
      .where({ 'cv.customer_id': customerId, 'm.channel': 'portal', 'm.direction': 'inbound' }).where('m.created_at', '>=', since),
    conn('service_requests').where({ customer_id: customerId }).where('created_at', '>=', since).modify(wroteIt('metadata'))
      .where((q) => q.whereIn('source', PORTAL_REQUEST_SOURCES)
        .orWhereRaw("(metadata->>'writer' IN ('portal_form', 'portal_flow') OR jsonb_exists(metadata, 'cancelSubmission'))")),
  ];
}

async function anyContact(conn, { customerId, phone, now }) {
  const last10 = phoneIdentityKey(phone);
  if (!/^\d{10}$/.test(last10 || '')) return false; // US numbers only: a foreign one is never matched by its ending
  const since = new Date(now.getTime() - ENGAGED_HOURS * 60 * 60 * 1000);
  const queries = phoneContact(conn, last10, since);
  const customer = customerId ? await conn('customers').where({ id: customerId }).first('id', 'phone', 'email') : null;
  const isHolder = phoneIdentityKey(customer?.phone) === last10;
  if (customer) queries.push(...portalContact(conn, { customerId, last10, isHolder, since }));
  if (isHolder) queries.push(emailContact(conn, customer, since));
  const { rows } = await conn.raw(
    `SELECT (${queries.map(() => 'EXISTS (?)').join(' OR ')}) AS engaged`,
    queries.map((q) => q.select(conn.raw('1'))),
  );
  return rows[0].engaged === true;
}

/** True when the person at `phone` was in touch with us within ENGAGED_HOURS. Never throws. */
async function customerJustEngaged({ customerId = null, phone, now = new Date() }, conn = db) {
  try {
    return await anyContact(conn, { customerId, phone, now });
  } catch (err) {
    logger.warn(`[recent-engagement] contact record unreadable, the text keeps the send window (${err?.code || err?.name || 'error'})`);
    return false;
  }
}

/** The shared sender's question: is this text the notice of a change, to someone who was just in touch? */
async function changeNoticeAfterContact(input) {
  return isChangeNotice(input) && customerJustEngaged({ customerId: input.customerId, phone: input.to });
}

module.exports = { ENGAGED_HOURS, customerJustEngaged, changeNoticeAfterContact };
