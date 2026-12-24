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

// The figure is named only when the pay page shows this one bill.
function owed({ link }) {
  const bill = link?.balance?.count === 1 ? `Your ${money(link.balance.total)} invoice` : 'Your balance';
  return `${bill} is past due.${seeIt(link?.url, 'You can view and pay it here')}`;
}

// Row kind (dedupe key prefix, or the trigger that raised it) -> the link its text carries and its words.
const KINDS = {
  'estimate-viewed': { link: 'estimate', words: ({ work, link }) => `Do you have any questions about your estimate${forWork(work)}?${seeIt(link?.url, 'You can approve it here')}` },
  'estimate-expiring': { link: 'estimate', words: ({ work, link }) => `Your estimate${forWork(work)} expires soon.${seeIt(link?.url, 'You can approve it here')}` },
  'estimate-declined': { words: ({ work }) => `Thanks for letting us know about your estimate${forWork(work)}. Is there anything we can change to make it work for you?` },
  estimate_accepted: { words: ({ work }) => `Thanks for approving your estimate${forWork(work)}. What day works best for your first visit?` },
  'needs-estimate': { words: () => 'Thanks for reaching out. When is a good time to call you about your estimate?' },
  'invoice-overdue': { link: 'pay', words: owed },
  payment_failed: { link: 'pay', words: ({ link }) => `Your last payment did not go through.${seeIt(link?.url, 'You can pay here')}` },
  'visit-overdue': { words: ({ work }) => `We still need to finish your ${work || 'service'} visit. What day works for you?` },
  'may-cancel': { words: () => 'We want to make sure you are happy with your service. Is there anything we can do better?' },
};
const SEND_ESTIMATE = 'estimate-unsent';

function kindOf(row) {
  const meta = parseMeta(row?.metadata);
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

const read = (table, where, columns) => db(table).where(where).first(columns);

async function recordsOf({ customerId, estimateId, visitId, leadId }) {
  const leadWhere = leadId ? { id: leadId } : { estimate_id: estimateId };
  const [customer, estimate, visit, lead] = await Promise.all([
    customerId && read('customers', { id: customerId, deleted_at: null }, ['id', 'first_name', 'phone']),
    estimateId && read('estimates', { id: estimateId }, ['id', 'customer_name', 'service_interest']),
    visitId && read('scheduled_services', { id: visitId }, ['service_type']),
    (leadId || estimateId) && read('leads', { ...leadWhere, deleted_at: null }, ['id', 'first_name', 'phone', 'estimate_id']),
  ]);
  return { customer, estimate, visit, lead };
}

async function linkFor(which, { customer, estimate, lead }, to) {
  const links = require('./composer-customer-links');
  if (which === 'pay') return customer ? links.buildPayBalanceLink([customer.id]) : null;
  if (which !== 'estimate' || !estimate) return null;
  if (customer) return links.buildLatestEstimateLink([customer.id], { estimateId: estimate.id });
  return lead ? links.buildLeadEstimateLink(lead, to.slice(-10), { estimateId: estimate.id, rawPhone: to }) : null;
}

function firstNameOf({ customer, lead, estimate }) {
  return String(customer?.first_name || lead?.first_name || estimate?.customer_name || '').trim().split(/\s+/)[0];
}

/** { to, customerId, body } for one open row, or { error } in words the bell can show. */
async function textDraftFor(notificationId) {
  const row = await db('notifications').where({ id: notificationId, recipient_type: 'admin' }).whereNull('done_at').first();
  const kind = KINDS[kindOf(row)];
  if (!kind) return { error: 'This one has no text to send.' };
  const refs = alertRecordRefs(row);
  const { to } = (await callBody({ customerId: refs.customerId, leadId: refs.leadId, estimateId: refs.estimateId })) || {};
  if (!to) return { error: 'No phone number to text.' };

  const records = await recordsOf(refs);
  const built = await linkFor(kind.link, records, to);
  const link = built?.url ? { url: stripSmsUrlScheme(built.url), balance: built.balance } : null;
  const work = String(records.visit?.service_type || records.estimate?.service_interest || '').trim().toLowerCase();
  const first = firstNameOf(records);
  const { customer } = records;
  return {
    to,
    // The send refuses a customer whose own number is not the one texted.
    customerId: customer && normalizePhone(customer.phone) === to ? customer.id : null,
    body: `Hi${first ? ` ${first}` : ''}, this is Waves Pest Control. ${kind.words({ work, link })}`,
  };
}

module.exports = { textDraftFor, withTextKinds };
