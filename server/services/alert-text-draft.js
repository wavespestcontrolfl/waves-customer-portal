'use strict';

/**
 * The text a person can send from an admin bell row (owner 2026-12-24): already written, changed if they like, then
 * sent by their own press through POST /api/admin/communications/sms with every check that send has. This module sends
 * nothing. It reads who the row is about and writes the words for its kind.
 *
 * An estimate that was never sent has no draft here: its text is the estimate's own send (GET /estimates/:id/send-preview).
 */

const db = require('../models/db');
const { stripSmsUrlScheme } = require('./messaging/sms-link-policy');
const { normalizePhone } = require('../utils/phone');
const { parseMeta } = require('./admin-alert-relevance');
const { alertRecordRefs } = require('./admin-alert-customer');
const { callBody } = require('./alert-call-button');

const money = (value) => `$${Number(value).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const forWork = (work) => (work ? ` for ${work}` : '');
const seeIt = (url, words) => (url ? ` ${words}: ${url}` : '');

// The figure is named only when this customer owes one bill, so the bill the link opens is the late one.
function owed({ link }) {
  const bill = link?.balance?.count === 1 && link.onlyBill ? `Your ${money(link.balance.total)} invoice` : 'Your balance';
  return `${bill} is past due.${seeIt(link?.url, 'You can view and pay it here')}`;
}

// Row kind (dedupe key prefix, or the trigger that raised it) -> the link its text carries and its words.
const KINDS = {
  'estimate-viewed': { link: 'estimate', words: ({ work, link }) => `Do you have any questions about your estimate${forWork(work)}?${seeIt(link?.url, 'You can approve it here')}` },
  'estimate-expiring': { link: 'estimate', words: ({ work, link }) => `Your estimate${forWork(work)} expires soon.${seeIt(link?.url, 'You can approve it here')}` },
  'estimate-declined': { words: ({ work }) => `Thanks for letting us know about your estimate${forWork(work)}. Is there anything we can change to make it work for you?` },
  estimate_accepted: { words: ({ work, booked }) => `Thanks for approving your estimate${forWork(work)}. ${booked ? 'Do you have any questions for us?' : 'What day works best for your first visit?'}` },
  'needs-estimate': { words: () => 'Thanks for reaching out. When is a good time to call you about your estimate?' },
  'invoice-overdue': { link: 'pay', needsLink: true, words: owed },
  payment_failed: { link: 'pay', words: ({ link }) => `Your last payment did not go through.${seeIt(link?.url, 'You can pay here')}` },
  'visit-overdue': { words: ({ work }) => `We still need to finish your ${work || 'service'} visit. What day works for you?` },
  'may-cancel': { words: () => 'We want to make sure you are happy with your service. Is there anything we can do better?' },
};
// A customer's text (owner 2026-12-24, reply in place): an empty box to the number that texted.
const REPLY = 'sms_reply';
const SETTLED = 'This is already taken care of, so there is nothing to text.';
const SEND_ESTIMATE = 'estimate-unsent';

function kindOf(row) {
  const meta = parseMeta(row?.metadata);
  if (meta.triggerKey === REPLY) return meta.payload?.threadId && meta.payload.fromPhone ? REPLY : null;
  return [String(meta.dedupeKey || '').split(':')[0], meta.triggerKey]
    .find((name) => name === SEND_ESTIMATE || (name && Object.hasOwn(KINDS, name))) || null;
}

/** The bell list with `text` on each row a person can text from: 'draft' (this module) or 'estimate' (its own send). */
function withTextKinds(rows, { role } = {}) {
  if (role !== 'admin' || !Array.isArray(rows)) return rows;
  return rows.map((row) => {
    const kind = kindOf(row);
    return kind ? { ...row, text: kind === SEND_ESTIMATE ? 'estimate' : 'draft' } : row;
  });
}

const ESTIMATE_COLUMNS = ['id', 'customer_name', 'service_interest', 'status', 'archived_at', 'accepted_at', 'created_at', 'customer_id', 'estimate_data'];
const read = (table, where, columns) => db(table).where(where).first(columns);

async function recordsOf({ customerId, estimateId, visitId, leadId }) {
  const leadWhere = leadId ? { id: leadId } : { estimate_id: estimateId };
  const [customer, estimate, visit, lead] = await Promise.all([
    customerId && read('customers', { id: customerId, deleted_at: null }, ['id', 'first_name', 'phone']),
    estimateId && read('estimates', { id: estimateId }, ESTIMATE_COLUMNS),
    visitId && read('scheduled_services', { id: visitId }, ['service_type']),
    (leadId || estimateId) && read('leads', { ...leadWhere, deleted_at: null }, ['id', 'first_name', 'phone', 'estimate_id']),
  ]);
  return { customer, estimate, visit, lead };
}

async function linkFor(which, { customer, estimate, lead }, to) {
  const links = require('./composer-customer-links');
  if (which === 'pay') return payLink(customer);
  if (which !== 'estimate' || !estimate) return null;
  if (customer) return links.buildLatestEstimateLink([customer.id], { estimateId: estimate.id });
  return lead ? links.buildLeadEstimateLink(lead, to.slice(-10), { estimateId: estimate.id, rawPhone: to }) : null;
}

// The record can be settled minutes before its bell closes: paid, accepted, visited. Nobody is texted about that.
async function alreadyDone(row, kindName) {
  if (kindName === 'payment_failed') return require('./payment-failed-alert-close').failedPaymentSettled(row);
  return Boolean(await require('./attention-bells').settledNow(parseMeta(row.metadata).dedupeKey));
}

// The accept can put the first visit on the books: then there is no day left to ask for.
async function firstVisitBooked(estimate) {
  if (String(estimate?.status) !== 'accepted') return true;
  const { findAcceptedUnscheduledIds } = require('./accepted-unscheduled-estimates');
  return !(await findAcceptedUnscheduledIds(db, [estimate])).has(String(estimate.id));
}

async function payLink(customer) {
  if (!customer) return null;
  const built = await require('./composer-customer-links').buildPayBalanceLink([customer.id]);
  const { count, complete } = await require('./open-balance').openBalanceSummary(customer.id);
  return { ...built, onlyBill: complete && count === 1 };
}

// What the words say about these records: the work, the link when one was built, and whether a visit is booked.
async function bodyFor(kindName, { customer, lead, estimate, visit }, built) {
  const facts = {
    work: String(visit?.service_type || estimate?.service_interest || '').trim().toLowerCase(),
    link: built?.url ? { ...built, url: stripSmsUrlScheme(built.url) } : null,
    booked: kindName === 'estimate_accepted' && await firstVisitBooked(estimate),
  };
  const first = String(customer?.first_name || lead?.first_name || estimate?.customer_name || '').trim().split(/\s+/)[0];
  return `Hi${first ? ` ${first}` : ''}, this is Waves. ${KINDS[kindName].words(facts)}`;
}

// The office lines stand in for each other, and the send picks one. A text to any other line (a technician's, a tracking
// number) is answered from that line, as in Messages.
async function replyLine(messageSid) {
  const numbers = require('../config/twilio-numbers');
  const text = messageSid ? await read('sms_log', { twilio_sid: messageSid, direction: 'inbound' }, ['to_phone']) : null;
  const line = normalizePhone(text?.to_phone);
  const office = [numbers.mainLine, ...Object.values(numbers.locations)].map((entry) => entry.number);
  return line && !office.includes(line) && numbers.findByNumber(line) ? line : null;
}

async function replyDraft({ payload }) {
  const to = normalizePhone(payload.fromPhone);
  const customer = await read('customers', { id: payload.threadId, deleted_at: null }, ['id', 'phone']);
  if (!to || !customer) return { error: 'Open the conversation to answer this one.' };
  const fromNumber = await replyLine(payload.twilioSid);
  return { to, customerId: normalizePhone(customer.phone) === to ? customer.id : null, body: '', ...(fromNumber && { fromNumber }) };
}

/** { to, customerId, body } for one open row, or { error } in words the bell can show. */
async function textDraftFor(notificationId) {
  const row = await db('notifications').where({ id: notificationId, recipient_type: 'admin' }).whereNull('done_at').first();
  const kindName = kindOf(row);
  if (kindName === REPLY) return replyDraft(parseMeta(row.metadata));
  const kind = KINDS[kindName];
  if (!kind) return { error: 'This one has no text to send.' };
  if (await alreadyDone(row, kindName)) return { error: SETTLED };
  const refs = alertRecordRefs(row);
  const { to } = (await callBody({ customerId: refs.customerId, leadId: refs.leadId, estimateId: refs.estimateId })) || {};
  if (!to) return { error: 'No phone number to text.' };

  const records = await recordsOf(refs);
  const built = await linkFor(kind.link, records, to);
  if (kind.needsLink && !built?.url) return { error: 'There is no open balance to text about.' };
  const { customer } = records;
  return {
    to,
    // The send refuses a customer whose own number is not the one texted.
    customerId: customer && normalizePhone(customer.phone) === to ? customer.id : null,
    body: await bodyFor(kindName, records, built),
  };
}

module.exports = { textDraftFor, withTextKinds };
