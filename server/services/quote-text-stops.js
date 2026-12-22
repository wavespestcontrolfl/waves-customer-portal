/**
 * Who must not get a text with a quote link (owner 2026-12-21: "why would they
 * get this ... if they booked an appt? or added a card, etc?"). The text is for
 * a person who saw a price and left. Asked by the quote tool's text
 * (quote-tool-text.js).
 *
 * The window starts a day before the quote: someone already talking with us
 * then is with a person, not lost. A query that fails throws, and every caller
 * reads that as "no text".
 *
 * Every way to reach us that names the person is here: text, call, email, the
 * portal's messages and chat, the quote page, a form. Not here, because nothing
 * ties them to a phone: Messenger, and the website chat before contact details.
 */

const { createHash } = require('crypto');
const { ADDRESS_UNVERIFIED_ABSENT_SQL } = require('../utils/estimate-claim-sql');
const { toE164 } = require('../utils/phone');
const { KEY_PREFIX: FIRST_VISIT_KEY_PREFIX } = require('./estimate-first-visit-request');
const { establishedContactLinkedDraft } = require('./booking-contact-linked-handoff');
const { wizardDraftSelfServeBookable } = require('./booking-pay-at-visit');
const { callVetoesForNumber, deliveredTexts } = require('./messaging/auto-text-holds');
const { recipientStillCurrent } = require('./lead-auto-reply');
const { whereNotSandboxCall } = require('./voice-agent/relay-protocol');

const WINDOW_MS = 24 * 60 * 60 * 1000;
// Statuses our own automation gives a web lead; any other is a person's doing.
const UNWORKED_LEAD_STATUSES = ['new', 'duplicate', 'estimate_sent', 'estimate_viewed'];
const CONTACT_ACTIVITIES = ['note', 'updated', 'status_change', 'first_response', 'callback_scheduled', 'sms_sent', 'email_sent'];

// The standard answer to a web request. Any other text from us, by a person, the lead
// agent or a later step (a follow-up, a reminder), means they are not a lost visitor.
const FIRST_ANSWER_TEXTS = ['auto_reply', 'internal_alert'];

// What a person does alone on the website; any other lead means contact with us.
const SELF_SERVE_LEADS = ['form_submission', 'quote_wizard', 'lawn_diagnostic', 'pest_identifier'];

const digitsOf = (value) => String(value || '').replace(/\D/g, '').slice(-10);
const last10Is = (column) => `RIGHT(regexp_replace(COALESCE(${column}, ''), '[^0-9]', '', 'g'), 10) = ?`;

async function leadStop(conn, leadId, phoneDigits) {
  const lead = await conn('leads').where({ id: leadId }).first('phone', conn.raw("extracted_data->>'address_unverified' AS address_flag"));
  if (digitsOf(lead?.phone) !== phoneDigits) return 'phone_changed';
  // A county flag kept only on the lead: booking refuses that address.
  return lead.address_flag ? 'quote_closed' : null;
}

// Is the link still theirs and still live? The office can correct a phone on the
// lead or the customer and not on the quote: this number may then be a stranger's.
// A draft's link is a booking link: a later run or an edit can end that.
async function linkStop(conn, estimate, { leadId, phoneDigits, openStatuses }) {
  if (!estimate || estimate.archived_at || estimate.accepted_at || estimate.declined_at || !estimate.address_ok
    || !openStatuses.includes(estimate.status) || digitsOf(estimate.customer_phone) !== phoneDigits) return 'quote_closed';
  // Booking refuses a draft linked to an established customer (booking-contact-linked-handoff.js).
  if (estimate.status === 'draft' && (!wizardDraftSelfServeBookable(estimate) || await establishedContactLinkedDraft(conn, estimate.id))) return 'not_bookable';
  if (estimate.staff_at) return 'staff_contact';
  const lead = await leadStop(conn, leadId, phoneDigits);
  if (lead) return lead;
  // A number taken off the customer counts as changed too.
  return !estimate.customer_id || (await recipientStillCurrent(estimate.customer_id, phoneDigits, conn)).ok ? null : 'phone_changed';
}

/**
 * The first reason this quote's text must not go, or null.
 * @param {string[]} openStatuses the statuses in which this link is still live
 */
async function quoteTextStop(conn, { estimateId, leadId, phoneDigits, openStatuses }) {
  const estimate = await conn('estimates').where({ id: estimateId })
    .first('id', 'source', 'service_interest', 'estimate_data', 'customer_id', 'customer_phone', 'customer_email', 'status',
      'archived_at', 'accepted_at', 'declined_at', 'created_at', 'estimate_group_id', conn.raw(`(${ADDRESS_UNVERIFIED_ABSENT_SQL}) AS address_ok`),
      // A logged follow-up, or staff delivered the quote (admin-estimates.js), an email-only resend included.
      conn.raw("COALESCE(last_follow_up_at::text, estimate_data #>> '{deliveryState,lastDeliveredAt}') AS staff_at"));
  const closed = await linkStop(conn, estimate, { leadId, phoneDigits, openStatuses });
  if (closed) return closed;

  const since = new Date(new Date(estimate.created_at).getTime() - WINDOW_MS);
  const byPhone = (query, column) => query.whereRaw(last10Is(column), [phoneDigits]);
  const recent = (table, column = 'created_at') => conn(table).where(`${table}.${column}`, '>=', since);
  const customers = await byPhone(conn('customers'), 'phone').select('id', 'email');
  const customerIds = [estimate.customer_id, ...customers.map((c) => c.id)].filter(Boolean);
  const leads = await byPhone(recent('leads'), 'phone').select('email');
  const addresses = [estimate, ...customers, ...leads].map((r) => String(r.customer_email || r.email || '').trim().toLowerCase()).filter(Boolean);
  const leadIds = byPhone(conn('leads'), 'phone').select('id');
  const theirs = (table) => recent(table).whereIn('customer_id', customerIds);

  const checks = [
    // A cancelled visit counts too: they booked, so they did not leave at the price.
    ['booked', () => recent('scheduled_services')
      .where((q) => q.whereIn('customer_id', customerIds).orWhere({ source_estimate_id: estimateId }))
      // Only a held time runs out; a visit with a customer on it is booked, whatever the old stamp says.
      .where((q) => q.whereNotNull('customer_id').orWhereNull('reservation_expires_at').orWhereRaw('reservation_expires_at > now()'))],
    ['checkout_started', () => conn('estimate_checkout_events').where({ estimate_id: estimateId })],
    ['checkout_started', () => recent('booking_intents', 'last_activity_at')
      .where((q) => byPhone(q, 'phone').orWhere({ pricing_estimate_id: estimateId }))],
    ['card_added', () => theirs('payment_methods')],
    ['card_added', () => conn('estimate_card_holds').where({ estimate_id: estimateId })],
    ['paid', () => theirs('payments').whereIn('status', ['processing', 'paid'])],
    ['paid', () => conn('estimate_deposits').where({ estimate_id: estimateId })],
    ['opted_out', () => conn('messaging_suppression').where({ active: true, phone: toE164(phoneDigits) })],
    // Asked here by customer: the sender finds the customer by exact phone text only.
    ['opted_out', () => conn('notification_prefs').whereIn('customer_id', customerIds).where({ sms_enabled: false })],
    ['they_texted', () => byPhone(deliveredTexts(conn).where({ direction: 'inbound' }).where('created_at', '>=', since), 'from_phone')],
    // Our mailbox, both ways: their email, or a reply a person sent them (automated email does not go through it).
    ['emailed', () => recent('emails', 'received_at').where((q) => q.whereIn('customer_id', customerIds)
      .orWhereRaw('LOWER(TRIM(from_address)) = ANY(?)', [addresses])
      .orWhereRaw("EXISTS (SELECT 1 FROM unnest(?::text[]) a WHERE strpos(LOWER(COALESCE(to_address, '')), a) > 0)", [addresses]))],
    ['they_messaged', () => recent('messages').join('conversations as c', 'c.id', 'messages.conversation_id')
      .where('messages.direction', 'inbound').whereNotIn('messages.channel', ['sms', 'voice'])
      .where((q) => q.whereIn('c.customer_id', customerIds).orWhereRaw(last10Is('c.contact_phone'), [phoneDigits]))],
    ['they_messaged', () => theirs('portal_chat_requests')],
    // A form sent after the price, or a request that came in another way.
    ['they_asked', () => byPhone(recent('leads'), 'phone').whereRaw(
      "((lead_type = ANY(?)) IS NOT TRUE OR (lead_type = 'form_submission' AND created_at > ?))", [SELF_SERVE_LEADS, estimate.created_at],
    )],
    // An existing customer's form makes no lead, only a note on the customer (lead-webhook.js).
    ['they_asked', () => theirs('customer_interactions').where('created_at', '>', estimate.created_at).where('subject', 'like', 'Form submission%')],
    // On the quote page or in the portal: a change or a callback, a new measurement, another service.
    ['they_asked', () => recent('service_requests').where((q) => q.whereIn('customer_id', customerIds).orWhere({ estimate_id: estimateId }))],
    ['they_asked', () => conn('activity_log').where({ estimate_id: estimateId, action: 'estimate_customer_still_deciding' })],
    ['they_asked', () => conn('notifications').where({ recipient_type: 'admin' })
      .whereRaw("metadata->>'dedupeKey' = ?", [`${FIRST_VISIT_KEY_PREFIX}${estimateId}`])],
    ['called', () => whereNotSandboxCall(recent('call_log'))
      .where((q) => q.whereRaw(last10Is('from_phone'), [phoneDigits]).orWhereRaw(last10Is('to_phone'), [phoneDigits]))],
    // Scheduled and in-flight texts count.
    ['staff_contact', () => byPhone(recent('sms_log').where({ direction: 'outbound' })
      .whereRaw('(message_type = ANY(?)) IS NOT TRUE', [FIRST_ANSWER_TEXTS]), 'to_phone')],
    ['staff_contact', () => byPhone(recent('leads'), 'phone')
      .where((q) => q.whereNotNull('assigned_to').orWhereNotNull('deleted_at').orWhereNotIn('status', UNWORKED_LEAD_STATUSES))],
    ['staff_contact', () => recent('lead_activities').whereIn('activity_type', CONTACT_ACTIVITIES)
      .whereRaw("COALESCE(performed_by, '') <> 'system'")
      .whereIn('lead_id', leadIds)],
    // The same text, sent at once before the switch was on.
    ['already_texted', () => recent('messaging_audit_log').where({ entry_point: 'public_quote_booking_sms' }).whereNotNull('sent_at')
      // By the number it went to as well: the lead's phone may have been corrected since.
      .where((q) => q.whereIn('lead_id', leadIds).orWhere({ to_hash: createHash('sha256').update(toE164(phoneDigits)).digest('hex') }))],
    // The form's own unsent draft is not a quote they have.
    ['other_quote', () => byPhone(conn('estimates'), 'customer_phone').whereNot({ id: estimateId }).whereNull('archived_at')
      .where((q) => q.where('created_at', '>=', estimate.created_at).orWhere('sent_at', '>=', estimate.created_at).orWhere({ status: 'sending' }))
      .whereRaw("NOT (source = 'lead_webhook' AND status = 'draft')")],
  ];
  for (const [reason, query] of checks) {
    if (await query().first(conn.raw('1 AS hit'))) return reason;
  }
  // The shared rule for a quote with several properties on one page, and for a held time
  // that just ran out and can still be confirmed.
  const { estimateMidCheckout } = require('./estimate-follow-up')._private;
  if (await estimateMidCheckout(estimateId, { conn, groupId: estimate.estimate_group_id, throwOnError: true })) return 'checkout_started';
  // "Do not contact me" or "no texts", said on any call with or about this number.
  const said = await callVetoesForNumber(toE164(phoneDigits), { dbi: conn });
  return said.doNotContact || said.smsDeclined ? 'opted_out' : null;
}

module.exports = { quoteTextStop };
