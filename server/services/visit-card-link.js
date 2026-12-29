/**
 * The card screen (owner 2026-12-29, GATE_IN_PERSON_CARD): the QR code staff show a customer so they save a card, after
 * a booking or from the red card on any visit, on site included. One rule picks the page behind the code:
 *
 *   pays per visit                      the visit's own card page; once the visit is under way, done or has no price,
 *                                       the customer's Auto Pay page
 *   annual prepay, monthly, one-time    the save-only page (save-only-card-link.js). The visit's page still comes first
 *                                       while the estimate booked with it needs its terms.
 *
 * A customer's page shown for a visit whose estimate still needs its terms carries them (in-person-handoff.js).
 *
 * Nobody is asked when someone else pays the bill. Technicians use it for visits of their own (the route checks), text
 * only when GATE_TECH_QUICK_LINK_TEXTS is on, and never turn on Auto Pay from a card saved earlier.
 */
const db = require('../models/db');
const logger = require('./logger');
const { portalUrl } = require('../utils/portal-url');
const { stripSmsUrlScheme } = require('./messaging/sms-link-policy');

const TEMPLATE_KEY = 'save_card_link';
const UUID_RE = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const RESEND_AFTER_MS = 60 * 1000;
const tokenOf = (secureUrl) => secureUrl.split('/').pop();
const skip = (reason) => ({ action: 'skipped', reason });

// The visit's own page can no longer be used, so the customer's page takes over.
const VISIT_PAGE_IS_OVER = /^(visit_not_live|visit_in_past|unpriced_visit|zero_price_visit|request_exists)/;

async function someoneElsePays(visit) {
  try {
    const { payerId, billingHold } = await require('./appointment-card-request')
      .resolveVisitPayerOrHold({ customerId: visit.customer_id, scheduledServiceId: visit.id, visit });
    return payerId ? 'payer_billed' : billingHold;
  } catch (err) {
    logger.warn(`[visit-card-link] payer check failed for visit ${visit.id}: ${err.message}`);
    return 'payer_check_uncertain';
  }
}

async function visitPage(visit, { technician }) {
  const result = await require('./appointment-card-request').requestCardForAppointment({
    scheduledServiceId: visit.id, trigger: 'admin', delivery: 'inline', inPerson: true, skipAutoSecure: technician,
  });
  if (result.action !== 'link_created') return result;
  // An estimate staff just accepted may still need its terms: the page asks for them and holds the card save. A
  // refused mark (the customer already chose on their own phone) hands out no page.
  const mark = await require('./in-person-handoff').markTermsRequired(visit.id);
  if (mark.refused) return skip('customer_already_chose');
  return { action: 'link_created', reason: result.reason, secureUrl: result.secureUrl, page: 'visit', saveOnly: false };
}

async function autopayPage(customerId, { technician }) {
  const result = await require('./autopay-setup-link')
    .requestAutopaySetupLink({ customerId, delivery: 'inline', trigger: 'admin', allowAutoSecure: !technician, inPerson: true });
  if (result.action !== 'link_created') return result;
  return { action: 'link_created', reason: result.reason, secureUrl: result.secureUrl, page: 'customer', saveOnly: false };
}

async function saveOnlyPage(visit) {
  const minted = await require('./autopay-setup-link').mintOrReuseRequest({ customerId: visit.customer_id, trigger: 'admin', saveOnly: true });
  if (minted.final) return minted.final;
  // The page asks who pays for this visit. A link that holds for another visit's terms keeps that visit.
  await db('appointment_card_requests').where({ id: minted.request.id, status: 'pending', in_person_terms_required: false }).update({ opened_visit_id: visit.id });
  if (minted.request.status === 'completing') return skip('completion_in_progress');
  return { action: 'link_created', reason: 'created', secureUrl: portalUrl(`/secure/${minted.request.token}`), page: 'customer', saveOnly: true };
}

async function pageForVisit(visit, options) {
  const customer = await db('customers').where({ id: visit.customer_id }).whereNull('deleted_at').first();
  if (!customer) return skip('customer_not_found');
  const paid = await someoneElsePays(visit);
  if (paid) return skip(paid);
  const autopay = require('./autopay-setup-link').billingLaneSupported(customer);
  const { visitNeedsTerms, markCustomerLinkTerms } = require('./in-person-handoff');
  const terms = await visitNeedsTerms(visit.id);
  if (autopay || terms) {
    const own = await visitPage(visit, options);
    // The customer is saving a card on it right now: never a second page.
    if (own.status === 'completing') return skip('completion_in_progress');
    if (own.action === 'link_created' || !VISIT_PAGE_IS_OVER.test(String(own.reason || ''))) return own;
  }
  const link = await (autopay ? autopayPage(customer.id, options) : saveOnlyPage(visit));
  // The customer's page takes over the terms with it: it shows them and holds the card save until they are accepted.
  if (terms && link.action === 'link_created' && !await markCustomerLinkTerms(tokenOf(link.secureUrl), visit.id)) return skip('completion_in_progress');
  return link;
}

const requestFor = (secureUrl) => db('appointment_card_requests')
  .where({ token: tokenOf(secureUrl) }).first('id', 'customer_id', 'sent_at');

const mayText = (technician) => !technician || require('../config/feature-gates').techQuickLinkTextsLive();

// What the screen shows: the link behind the code, or why there is none.
async function cardLinkForVisit(visit, { technician = false } = {}) {
  const result = await pageForVisit(visit, { technician });
  if (result.action !== 'link_created') return { action: result.action, reason: result.reason };
  const request = await requestFor(result.secureUrl);
  return { ...result, requestId: request.id, canText: mayText(technician) };
}

// Has the customer finished the link this screen shows?
async function cardLinkSaved(visit, requestId) {
  if (!UUID_RE.test(String(requestId))) return false;
  const request = await db('appointment_card_requests').where({ id: requestId, customer_id: visit.customer_id }).first('status');
  return request?.status === 'completed';
}

// One text a minute per link, so a double tap sends one.
async function claimText(requestId, now) {
  return db('appointment_card_requests').where({ id: requestId, status: 'pending' })
    .where((q) => q.whereNull('sent_at').orWhere('sent_at', '<', new Date(now.getTime() - RESEND_AFTER_MS)))
    .update({ sent_at: now });
}

const cardText = (customer, secureUrl) => require('./appointment-card-request').renderTemplate(
  { first_name: customer.first_name || 'there', secure_link: secureUrl }, TEMPLATE_KEY, { requiredVars: ['secure_link'] },
);

// A provider error comes back as an unknown outcome: the text may have gone out.
async function sendCardText({ customer, body, requestId }) {
  const { sendCustomerMessage, classifyDeliveryCertainty } = require('./messaging/send-customer-message');
  try {
    const result = await sendCustomerMessage({
      to: customer.phone, body, channel: 'sms', audience: 'customer', purpose: 'card_request', customerId: customer.id,
      identityTrustLevel: 'phone_matches_customer', operatorInitiated: true,
      metadata: { card_request_id: requestId, trigger: 'admin', original_message_type: TEMPLATE_KEY },
    });
    if (result.sent) return { sent: true };
    return { reason: result.reason, unknown: classifyDeliveryCertainty(result) === 'unknown' };
  } catch (err) {
    // The message can carry the number and the link: log the code only.
    logger.error(`[visit-card-link] send outcome uncertain for request ${requestId}: ${String(err?.code || err?.name)}`);
    return { unknown: true };
  }
}

async function textCustomerPage(secureUrl) {
  const request = await requestFor(secureUrl);
  const customer = await db('customers').where({ id: request.customer_id }).first('id', 'first_name', 'phone');
  if (!customer.phone) return skip('no_customer_phone');
  const body = await cardText(customer, secureUrl);
  if (!body?.includes(stripSmsUrlScheme(secureUrl))) return skip('template_inactive');
  if (await claimText(request.id, new Date()) !== 1) return skip('link_already_sent');
  const outcome = await sendCardText({ customer, body, requestId: request.id });
  if (outcome.sent) return { action: 'sent', reason: 'sent' };
  if (outcome.unknown) return skip('send_outcome_uncertain');
  // Not sent: the next tap may try again at once.
  await db('appointment_card_requests').where({ id: request.id }).update({ sent_at: request.sent_at });
  return skip(outcome.reason || 'send_blocked');
}

// "Text the link": the same page the code shows, to the visit's customer. A visit's page goes out in its own text,
// once per visit, as it always has.
async function textCardLinkForVisit(visit, { technician = false } = {}) {
  if (!mayText(technician)) return skip('technician_texts_off');
  const link = await pageForVisit(visit, { technician });
  if (link.action !== 'link_created') return { action: link.action, reason: link.reason };
  if (link.page === 'customer') return textCustomerPage(link.secureUrl);
  const { action, reason } = await require('./appointment-card-request')
    .requestCardForAppointment({ scheduledServiceId: visit.id, trigger: 'admin', inPerson: true, skipAutoSecure: technician });
  return { action, reason };
}

module.exports = { TEMPLATE_KEY, cardLinkForVisit, cardLinkSaved, textCardLinkForVisit };
