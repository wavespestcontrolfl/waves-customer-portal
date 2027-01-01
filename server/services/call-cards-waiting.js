'use strict';

/**
 * Call review cards that are the owner's to decide, in Agents, Waiting (owner "Yes, go ahead with those three steps" 2027-01-01):
 *   call_prepay_choice, call_phone_yes - one tap accepts the estimate, on the card's own route (routes/admin-triage.js),
 *     which checks everything again. What the tap can do is read live, as the card's own service decides it.
 *   do_not_contact_requested, cancellation_request, prior_complaint_unresolved - a person settles these. One question for
 *     each customer and kind, however many calls said it: Done resolves every card in it, Not needed dismisses them.
 * A cancellation with a staged visit change is settled in Promises, so it is not asked here. Nothing here writes to a
 * customer, and the cards stay triage_items: the nightly sweep still closes one that settled itself.
 */
const crypto = require('crypto');
const db = require('../models/db');
const gates = require('../config/feature-gates');
const { fullName, shortDateET } = require('./admin-alert-names');
const { isInternalTestCustomerId } = require('./internal-test-customers');
const { VOICE_RELAY_SANDBOX_SOURCE, TECH_VOICE_SOURCE } = require('./voice-agent/relay-protocol');
const { lockTriageCall } = require('../utils/triage-locks');

const OPEN = ['open', 'in_progress'];
const CLOSES = { done: 'resolved', not_needed: 'dismissed' };
// The owner's three kinds a person settles, in the order he sees them.
const SETTLE = {
  do_not_contact_requested: (who) => `Is ${who} off our contact list?`,
  cancellation_request: (who) => `Is ${who}'s cancellation done?`,
  prior_complaint_unresolved: (who) => `Is ${who}'s complaint settled?`,
};
// The two kinds one tap accepts. `live`: its switch. `read`: what the tap can do now.
const ACCEPT = {
  call_prepay_choice: { live: () => gates.callPrepayChoiceLive(), read: (card) => require('./call-prepay-choice').tapStateOf(card), card: prepayCard },
  call_phone_yes: { live: () => gates.callPhoneYesAcceptLive(), read: (card) => require('./call-phone-yes-accept').tapStateOf(card), card: phoneYesCard },
};
const KINDS = [...Object.keys(ACCEPT), ...Object.keys(SETTLE)];

const money = (value) => Number(value).toLocaleString('en-US', { style: 'currency', currency: 'USD' }).replace(/\.00$/, '');
// A date with no time keeps its day: noon UTC is the same day in Florida.
const dateOnly = (value) => shortDateET(`${value}T12:00:00Z`);
const rowsOf = (pairs) => pairs.filter(([, value]) => value).map(([label, value]) => ({ label, value }));
const whoOf = (card) => fullName(card) || card.caller_name || 'this caller';
const keyOf = (cards) => `card:${crypto.createHash('md5').update(cards.map((c) => `${c.id}@${new Date(c.updated_at).getTime()}`).sort().join()).digest('hex')}`;

function prepayCard(who, { can_accept: can, amount, plan, message }) {
  return {
    title: `Accept ${who}'s annual prepay?`,
    fact: [amount && money(amount), plan && `first visit ${dateOnly(plan.first_visit_date)}`].filter(Boolean).join(', '),
    rows: rowsOf([
      ['Plan', plan && plan.service_type], ['Visits a year', plan && plan.covered_visits],
      ['First visit', plan && dateOnly(plan.first_visit_date)], ['Draft invoice', amount && money(amount)],
    ]),
    lines: can ? ['Nothing is sent to the customer.'] : [],
    warnings: can ? [] : [message],
  };
}

function phoneYesCard(who, tap, { payload }) {
  const heard = payload?.yes_heard === true;
  return {
    title: `Accept ${who}'s estimate?`,
    fact: [tap.per_visit && `${money(tap.per_visit)} a visit`, tap.visit_date && `first visit ${dateOnly(tap.visit_date)}`].filter(Boolean).join(', '),
    quote: heard ? payload.caller_words : null,
    rows: rowsOf([['Plan', tap.plan], ['Each visit', tap.per_visit && money(tap.per_visit)], ['First visit', tap.visit_date && dateOnly(tap.visit_date)]]),
    // The same accept as Mark accepted, so the same email.
    lines: tap.can_accept ? ['The customer gets the membership email.', tap.terms_note, tap.fee_note].filter(Boolean) : [],
    warnings: [!heard && 'No yes was heard on the call.', tap.message].filter(Boolean),
  };
}

/** Every open card of these kinds, with the customer it is about, newest first. */
async function openCards(conn) {
  const cards = await conn('triage_items as t')
    .leftJoin('call_log as cl', 'cl.id', 't.call_log_id')
    .leftJoin('sms_log as sl', 'sl.id', 't.sms_log_id')
    .joinRaw('LEFT JOIN customers c ON c.id = coalesce(cl.customer_id, sl.customer_id, t.related_customer_id)')
    .whereIn('t.status', OPEN).whereIn('t.reason_code', KINDS)
    .whereRaw("coalesce(cl.source, '') <> ALL(?)", [[VOICE_RELAY_SANDBOX_SOURCE, TECH_VOICE_SOURCE]])
    .whereRaw("(t.payload->'cancel_proposal') IS NULL AND (t.payload->'reschedule_proposal') IS NULL")
    .orderBy([{ column: 't.created_at', order: 'desc' }, 't.id'])
    .select('t.id', 't.call_log_id', 't.reason_code', 't.summary', 't.payload', 't.updated_at', 't.created_at', 't.related_customer_id', 't.related_estimate_id',
      'c.id as customer_id', 'c.first_name', 'c.last_name', conn.raw('coalesce(cl.created_at, t.created_at) as at'), conn.raw("cl.ai_extraction_enriched->'caller'->>'name_full' as caller_name"));
  return cards.filter((card) => !card.customer_id || !isInternalTestCustomerId(card.customer_id));
}

// One question for each customer and kind. A call with no customer stands alone.
function settleGroups(cards) {
  const groups = new Map();
  for (const card of cards.filter(({ reason_code: kind }) => SETTLE[kind])) {
    const key = `${card.reason_code}:${card.customer_id || card.id}`;
    groups.set(key, [...(groups.get(key) || []), card]);
  }
  return [...groups.values()].sort(([a], [b]) => KINDS.indexOf(a.reason_code) - KINDS.indexOf(b.reason_code));
}

function settleItem(cards) {
  const [newest] = cards;
  const calls = cards.length > 1 ? `${cards.length} calls, last ${shortDateET(newest.at)}` : `${newest.call_log_id ? 'Call' : 'Text'} on ${shortDateET(newest.at)}`;
  return {
    key: keyOf(cards), kind: newest.reason_code, title: SETTLE[newest.reason_code](whoOf(newest)), fact: calls, place: calls,
    quote: newest.summary, customer_id: newest.customer_id, call_id: newest.call_log_id,
  };
}

async function acceptItem(card) {
  const { read, card: words } = ACCEPT[card.reason_code];
  const tap = await read(card);
  return {
    key: keyOf([card]), kind: card.reason_code, ...words(whoOf(card), tap, card), customer_id: card.customer_id, call_id: card.call_log_id,
    accept: tap.can_accept ? { id: card.id, expected_updated_at: card.updated_at, preview_token: tap.preview_token } : null,
  };
}

/** What the owner has to decide. A kind whose switch is off is not asked. */
async function waiting(conn = db) {
  const cards = await openCards(conn);
  const taps = cards.filter(({ reason_code: kind }) => ACCEPT[kind]?.live());
  return [...await Promise.all(taps.map(acceptItem)), ...settleGroups(cards).map(settleItem)];
}

/**
 * Closes every card of one question, or none. The key names the cards and their versions, so a card that changed, or a
 * new call about the same thing, since he looked makes it false: he reads the new one first.
 * `closeCard`: admin-triage.js transitionCore, the one way a person closes a card.
 */
async function answer(technicianId, { key, answer: said }, { closeCard, conn = db }) {
  const status = CLOSES[said];
  if (!status) return false;
  const cards = await openCards(conn);
  const group = [...settleGroups(cards), ...cards.filter(({ reason_code: kind }) => ACCEPT[kind]).map((card) => [card])].find((one) => keyOf(one) === key);
  // An accept card is done only by its accept.
  if (!group || (said === 'done' && ACCEPT[group[0].reason_code])) return false;
  const changed = new Error('card changed');
  try {
    await conn.transaction(async (trx) => {
      // Every call's lock before any card row, in one order (waves-db lock order).
      for (const callId of [...new Set(group.map((card) => card.call_log_id).filter(Boolean))].sort()) await lockTriageCall(trx, callId);
      for (const card of group) {
        const { outcome } = await closeCard({ id: card.id, nextStatus: status, note: null, assignedTo: technicianId, expectedUpdatedAt: card.updated_at, requireVersion: true, conn: trx });
        if (outcome !== 'ok') throw changed;
      }
    });
  } catch (err) {
    if (err === changed) return false;
    throw err;
  }
  return true;
}

module.exports = { waiting, answer };
