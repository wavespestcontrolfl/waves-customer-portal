const crypto = require('crypto');
const db = require('../../models/db');
const logger = require('../logger');
const { lsaLeadFeedbackMode } = require('../../config/feature-gates');
const { phoneIdentityKey } = require('../../utils/phone');
const { zipToCity } = require('../../utils/zip-to-city');
const { etDateString } = require('../../utils/datetime-et');
const { dateOnlyString } = require('../../utils/date-only');
const { isInternalTestContact } = require('../internal-test-customers');
const { namesExcludedPlace, namesSharedZipWithoutCity } = require('../service-area');
const { isExcludedZip } = require('../excluded-localities');
const { errorText } = require('./google-ads-config');
const { STATUSES: AV_STATUSES } = require('../address-validation');
const { customerVisibleBookingWhere, isUnreviewedDispatchOwned } = require('../call-booking-source-actions');
const { excludeHeld } = require('../visit-hold');

const RESOLVED_AV_STATUSES = new Set([AV_STATUSES.VALIDATED_ACCEPT, AV_STATUSES.CORRECTED, AV_STATUSES.OUT_OF_SERVICE_AREA]);
const CONFIRMED_VISIT_STATUSES = ['confirmed', 'en_route', 'on_site', 'completed'];

const HOUR_MS = 3600 * 1000;
const DAY_MS = 24 * HOUR_MS;
const MAX_SENDS_PER_RUN = 5;
const MAX_SENDS_PER_DAY = 20;
const MAX_LEAD_AGE_DAYS = 30;
const MAX_PRE_SUBMIT_RETRIES = 3;
const POSITIVE_SETTLE_MS = 2 * HOUR_MS;
const DUPLICATE_SETTLE_MS = 24 * HOUR_MS;
const GEO_SETTLE_MS = 72 * HOUR_MS;
const STALE_SENDING_MS = 10 * 60 * 1000;
const DEFAULT_SANDBOX_LAST10 = '9412412993';
const VOIDED_INVOICE_STATUSES = ['void', 'refunded', 'canceled', 'cancelled'];
const OPEN_ESTIMATE_STATUSES = ['draft', 'scheduled', 'sending', 'sent', 'viewed', 'send_failed'];
const ELIGIBLE_UNCREDITED_STATES = new Set([null, undefined, 0, 'UNSPECIFIED', 4, 'NOT_CHARGED']);
const CREDIT_ISSUANCE_DECISION = {
  0: 'UNSPECIFIED',
  1: 'UNKNOWN',
  2: 'SUCCESS_NOT_REACHED_THRESHOLD',
  3: 'SUCCESS_REACHED_THRESHOLD',
  4: 'FAIL_OVER_THRESHOLD',
  5: 'FAIL_NOT_ELIGIBLE',
};

function hashPhoneIdentity(phone) {
  const key = phoneIdentityKey(phone);
  return key ? crypto.createHash('sha256').update(key).digest('hex') : null;
}

function sandboxLast10() {
  const digits = String(process.env.VOICE_RELAY_SANDBOX_NUMBER || DEFAULT_SANDBOX_LAST10).replace(/\D/g, '');
  return digits.length >= 10 ? digits.slice(-10) : DEFAULT_SANDBOX_LAST10;
}

function matchesSandboxPhone(phone) {
  const digits = String(phone || '').replace(/\D/g, '');
  return digits.length >= 10 && digits.slice(-10) === sandboxLast10();
}

function isSandboxOrTestContact(lead, contacts = []) {
  const candidates = [{ customerId: lead?.customer_id, phone: lead?.consumer_phone }, ...contacts];
  if (candidates.some((c) => c && (isInternalTestContact(c) || matchesSandboxPhone(c.phone)))) return true;
  const sandboxHash = hashPhoneIdentity(sandboxLast10());
  if (lead?.consumer_phone_hash && sandboxHash && lead.consumer_phone_hash === sandboxHash) return true;
  if (lead?.consumer_name) {
    const parts = String(lead.consumer_name).trim().split(/\s+/);
    if (isInternalTestContact({ firstName: parts[0], lastName: parts.slice(1).join(' ') })) return true;
  }
  return false;
}

function normalizeFiveDigitZip(raw) {
  const m = /^(\d{5})(?:-\d{4})?$/.exec(String(raw || '').trim());
  return m ? m[1] : null;
}

function buildPositiveEvidence(b) {
  const ev = {};
  if (b?.scheduledServiceId) ev.scheduled_service_id = b.scheduledServiceId;
  if (b?.acceptedEstimateId) ev.estimate_id = b.acceptedEstimateId;
  if (b?.paidInvoiceId) ev.invoice_id = b.paidInvoiceId;
  return ev;
}

function isEligibleBase(lead, now, testContacts = []) {
  if (!lead || lead.lead_type !== 'calls' || lead.match_basis !== 'phone_time') return false;
  if (lead.google_feedback_submitted === true || !lead.lead_created_at) return false;
  const ageMs = now.getTime() - new Date(lead.lead_created_at).getTime();
  if (!Number.isFinite(ageMs) || ageMs < 0 || ageMs > MAX_LEAD_AGE_DAYS * DAY_MS) return false;
  return !isSandboxOrTestContact(lead, testContacts);
}

function evaluatePositive(ageMs, windowIsClosed, booking) {
  const ev = buildPositiveEvidence(booking);
  if (ageMs < POSITIVE_SETTLE_MS || !windowIsClosed || !Object.keys(ev).length) return null;
  return { survey_answer: 'VERY_SATISFIED', survey_reason: 'BOOKED_CUSTOMER', rule_id: 'booked_customer_v1', rule_version: 1, evidence: ev };
}

function evaluateNegative(lead, ageMs, duplicatePrior, geoInfo) {
  // Defer negative ratings until customer_id is linked and credit state is resolved.
  if (!lead.customer_id || lead.charged !== true || !ELIGIBLE_UNCREDITED_STATES.has(lead.credit_state)) return null;
  if (ageMs >= DUPLICATE_SETTLE_MS && duplicatePrior?.id) {
    return { survey_answer: 'VERY_DISSATISFIED', survey_reason: 'DUPLICATE', rule_id: 'duplicate_30d_v1', rule_version: 1, evidence: { prior_lsa_lead_id: duplicatePrior.id } };
  }
  if (ageMs >= GEO_SETTLE_MS && !geoInfo?.hasOpenEstimate && geoInfo?.confirmedOutOfArea && geoInfo?.evidence?.service_zip) {
    return { survey_answer: 'VERY_DISSATISFIED', survey_reason: 'GEO_MISMATCH', rule_id: 'geo_mismatch_v1', rule_version: 1, evidence: geoInfo.evidence };
  }
  return null;
}

/**
 * Pure deterministic decision function for one LSA call lead.
 * Positive booking always wins over negative rules; requires affirmative call-owned ZIP proof for GEO_MISMATCH.
 */
function evaluateLeadFeedback({ lead, now = new Date(), windowIsClosed = true, hasPriorRelationship = false, booking = null, bookingAmbiguous = false, duplicatePrior = null, geoInfo = null, testContacts = [] }) {
  if (!isEligibleBase(lead, now, testContacts) || hasPriorRelationship || bookingAmbiguous) return null;
  const ageMs = now.getTime() - new Date(lead.lead_created_at).getTime();
  return evaluatePositive(ageMs, windowIsClosed, booking) || evaluateNegative(lead, ageMs, duplicatePrior, geoInfo);
}

function buildProvideLeadFeedbackRequest(row) {
  const base = { resource_name: row.google_lead_id, survey_answer: row.survey_answer };
  return row.survey_answer === 'VERY_SATISFIED'
    ? { ...base, survey_satisfied: { survey_satisfied_reason: row.survey_reason } }
    : { ...base, survey_dissatisfied: { survey_dissatisfied_reason: row.survey_reason } };
}

function formatCreditDecision(value) {
  return CREDIT_ISSUANCE_DECISION[value] || (typeof value === 'string' && value.trim() ? value.trim() : null);
}

async function fetchTestContacts(lead) {
  const contacts = [];
  if (lead.customer_id) {
    const c = await db('customers').where({ id: lead.customer_id }).first('id', 'first_name', 'last_name', 'email', 'phone');
    if (c) contacts.push({ customerId: c.id, firstName: c.first_name, lastName: c.last_name, email: c.email, phone: c.phone });
  }
  if (lead.lead_id) {
    const l = await db('leads').where({ id: lead.lead_id }).first('customer_id', 'first_name', 'last_name', 'email', 'phone');
    if (l) contacts.push({ customerId: l.customer_id, firstName: l.first_name, lastName: l.last_name, email: l.email, phone: l.phone });
  }
  return contacts;
}

async function fetchPriorRelationship(customerId, leadCreatedAt) {
  if (!customerId) return false;
  const customer = await db('customers').where({ id: customerId }).whereNull('deleted_at').first('customer_since', 'member_since');
  const leadEtDate = etDateString(leadCreatedAt);
  const sinceDate = dateOnlyString(customer?.customer_since);
  const memberDate = dateOnlyString(customer?.member_since);
  if ((sinceDate && sinceDate < leadEtDate) || (memberDate && memberDate < leadEtDate)) return true;
  const [priorVisit, priorEst, priorInv] = await Promise.all([
    db('scheduled_services').where({ customer_id: customerId }).where('created_at', '<', leadCreatedAt).whereNot('status', 'cancelled').first('id'),
    db('estimates').where({ customer_id: customerId, status: 'accepted' }).whereNull('archived_at').whereRaw('COALESCE(accepted_at, created_at) < ?', [leadCreatedAt]).first('id'),
    db('invoices').where({ customer_id: customerId }).whereNull('archived_at').whereNotIn('status', VOIDED_INVOICE_STATUSES).where('created_at', '<', leadCreatedAt).first('id'),
  ]);
  return Boolean(priorVisit || priorEst || priorInv);
}

function isConfirmedVisit(visit) {
  if (!visit || isUnreviewedDispatchOwned(visit)) return false;
  return !visit.status || CONFIRMED_VISIT_STATUSES.includes(String(visit.status).toLowerCase());
}

function classifyVisitAttribution(rawVisit, callId) {
  if (!isConfirmedVisit(rawVisit)) return { visit: null, explicitVisit: false };
  if (!rawVisit.source_call_log_id) return { visit: rawVisit, explicitVisit: false };
  if (!callId || String(rawVisit.source_call_log_id) !== callId) return { visit: null, explicitVisit: false };
  return { visit: rawVisit, explicitVisit: true };
}

function resolveOwnedVisit(ownedVisit, rawVisit, callId) {
  if (ownedVisit?.id && isConfirmedVisit(ownedVisit)) return { visit: ownedVisit, explicitVisit: true };
  return classifyVisitAttribution(rawVisit, callId);
}

function resolveOwnedEstimate(ownedEstimate, estimate, portalLead) {
  if (ownedEstimate?.id) return { effEstimate: ownedEstimate, explicitEst: true };
  const explicitEst = Boolean(estimate?.id && portalLead?.estimate_id && String(estimate.id) === String(portalLead.estimate_id));
  return { effEstimate: estimate, explicitEst };
}

function classifyInvoiceAttribution(invoice, invoiceVisit, callId) {
  if (!invoice) return { invoice: null, explicitInv: false };
  const ownerCallId = invoiceVisit?.source_call_log_id ? String(invoiceVisit.source_call_log_id) : null;
  if (ownerCallId && (!callId || ownerCallId !== callId)) return { invoice: null, explicitInv: false };
  return { invoice, explicitInv: Boolean(ownerCallId && callId && ownerCallId === callId) };
}

function resolveBookingAttribution({ lead, callId, ownedVisit, rawVisit, ownedEstimate, estimate, invoice, invoiceVisit, siblingRow, portalLead }) {
  const { visit, explicitVisit } = resolveOwnedVisit(ownedVisit, rawVisit, callId);
  const { effEstimate, explicitEst } = resolveOwnedEstimate(ownedEstimate, estimate, portalLead);
  const { invoice: validInvoice, explicitInv } = classifyInvoiceAttribution(invoice, invoiceVisit, callId);
  if (!visit && !effEstimate && !validInvoice) return { booking: null, bookingAmbiguous: false };
  const siblingExists = Boolean(siblingRow && String(siblingRow.id) !== String(lead.id));
  if (siblingExists && !explicitVisit && !explicitEst && !explicitInv) return { booking: null, bookingAmbiguous: true };
  return {
    bookingAmbiguous: false,
    booking: { scheduledServiceId: visit?.id || null, acceptedEstimateId: effEstimate?.id || null, paidInvoiceId: validInvoice?.id || null },
  };
}

function confirmedVisitQuery(customerId, leadCreatedAt, callId = null) {
  const filter = callId ? { customer_id: customerId, source_call_log_id: callId } : { customer_id: customerId };
  return excludeHeld(
    db('scheduled_services')
      .where(filter)
      .whereIn('status', CONFIRMED_VISIT_STATUSES)
      .whereNull('cancelled_at')
      .where(customerVisibleBookingWhere)
      .where('created_at', '>=', leadCreatedAt)
      .orderBy('created_at', 'asc'),
    'scheduled_services',
  ).first('id', 'status', 'source_action', 'customer_confirmed', 'source_call_log_id', 'created_at');
}

async function fetchPostLeadBooking(lead, leadCreatedAt) {
  const customerId = lead?.customer_id;
  if (!customerId) return { booking: null, bookingAmbiguous: false };
  const lookbackStart = new Date(leadCreatedAt.getTime() - MAX_LEAD_AGE_DAYS * DAY_MS);
  const callId = lead.call_log_id ? String(lead.call_log_id) : null;
  const portalLead = lead.lead_id ? await db('leads').where({ id: lead.lead_id }).whereNull('deleted_at').first('id', 'estimate_id') : null;
  const [ownedVisit, rawVisit, ownedEstimate, estimate, invoice, siblingRow] = await Promise.all([
    callId ? confirmedVisitQuery(customerId, leadCreatedAt, callId) : null,
    confirmedVisitQuery(customerId, leadCreatedAt),
    portalLead?.estimate_id ? db('estimates').where({ id: portalLead.estimate_id, customer_id: customerId, status: 'accepted' }).whereNull('archived_at').whereRaw('COALESCE(accepted_at, created_at) >= ?', [leadCreatedAt]).first('id', 'created_at', 'accepted_at') : null,
    db('estimates').where({ customer_id: customerId, status: 'accepted' }).whereNull('archived_at').whereRaw('COALESCE(accepted_at, created_at) >= ?', [leadCreatedAt]).orderBy('created_at', 'asc').first('id', 'created_at', 'accepted_at'),
    db('invoices').where({ customer_id: customerId, status: 'paid' }).whereNull('archived_at').whereNotIn('status', VOIDED_INVOICE_STATUSES).whereRaw('COALESCE(paid_at, created_at) >= ?', [leadCreatedAt]).orderBy('created_at', 'asc').first('id', 'scheduled_service_id', 'created_at'),
    db('lsa_leads').where({ account_id: lead.account_id, customer_id: customerId }).whereNot('id', lead.id).where('lead_created_at', '>=', lookbackStart).first('id', 'lead_created_at'),
  ]);
  const invoiceVisit = invoice?.scheduled_service_id
    ? await db('scheduled_services').where({ id: invoice.scheduled_service_id }).first('id', 'source_call_log_id')
    : null;
  return resolveBookingAttribution({ lead, callId, ownedVisit, rawVisit, ownedEstimate, estimate, invoice, invoiceVisit, siblingRow, portalLead });
}

async function backfillMissingPhoneHashes(account, lookbackStart) {
  const rows = await db('lsa_leads').where({ account_id: String(account) }).whereNull('consumer_phone_hash').whereNotNull('consumer_phone').where('lead_created_at', '>=', lookbackStart).select('id', 'consumer_phone');
  for (const r of rows) {
    const hash = hashPhoneIdentity(r.consumer_phone);
    if (hash) await db('lsa_leads').where({ id: r.id }).whereNull('consumer_phone_hash').update({ consumer_phone_hash: hash });
  }
}

async function fetchDuplicatePrior(lead) {
  const hash = lead.consumer_phone_hash || hashPhoneIdentity(lead.consumer_phone);
  if (!hash || !lead.lead_created_at) return null;
  const lookbackStart = new Date(new Date(lead.lead_created_at).getTime() - MAX_LEAD_AGE_DAYS * DAY_MS);
  const hashedMatch = await db('lsa_leads').where({ account_id: lead.account_id, charged: true, consumer_phone_hash: hash }).whereNot('id', lead.id)
    .where('lead_created_at', '>=', lookbackStart).where('lead_created_at', '<', lead.lead_created_at).orderBy('lead_created_at', 'asc').first('id');
  if (hashedMatch) return hashedMatch;
  const unhashed = await db('lsa_leads').where({ account_id: lead.account_id, charged: true }).whereNull('consumer_phone_hash').whereNotNull('consumer_phone').whereNot('id', lead.id)
    .where('lead_created_at', '>=', lookbackStart).where('lead_created_at', '<', lead.lead_created_at).orderBy('lead_created_at', 'asc').select('id', 'consumer_phone');
  return unhashed.find((r) => hashPhoneIdentity(r.consumer_phone) === hash) || null;
}

function parseJsonObject(val) {
  if (val && typeof val === 'object') return val;
  if (typeof val !== 'string') return {};
  try { return JSON.parse(val) || {}; } catch { return {}; }
}

function sameJsonValue(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) return a.length === b.length && a.every((v, i) => sameJsonValue(v, b[i]));
  const keysA = Object.keys(a);
  return keysA.length === Object.keys(b).length
    && keysA.every((k) => Object.prototype.hasOwnProperty.call(b, k) && sameJsonValue(a[k], b[k]));
}

async function loadCallOwnedLead(lead, twilioCallSid) {
  if (!lead.lead_id || !twilioCallSid) return null;
  const l = await db('leads').where({ id: lead.lead_id }).whereNull('deleted_at').first('twilio_call_sid', 'city', 'zip', 'address');
  return l?.twilio_call_sid === twilioCallSid ? l : null;
}

function confirmedAddressValidation(av) {
  return av && RESOLVED_AV_STATUSES.has(av.status) && av.hasUnconfirmed !== true ? av : null;
}

function placeFromConfirmedAv(confirmedAv) {
  const norm = confirmedAv.normalized || {};
  const zip = normalizeFiveDigitZip(norm.postal_code || confirmedAv.zip);
  if (!zip) return null;
  const fallbackText = [norm.street_line_1, norm.city, norm.state, zip].filter(Boolean).join(', ');
  return { zip, city: norm.city || null, text: norm.formattedAddress || fallbackText || null, inArea: confirmedAv.inServiceArea };
}

function placeFromCallLead(leadData) {
  const zip = normalizeFiveDigitZip(leadData.zip);
  return zip ? { zip, city: leadData.city || null, text: leadData.address || null } : null;
}

function resolveConfirmedOutOfAreaZip(call, av, callLead) {
  if (av && av.hasUnconfirmed === true) return null;
  const confirmedAv = confirmedAddressValidation(av);
  const leadData = callLead || {};
  const leadPlace = placeFromCallLead(leadData);
  const place = confirmedAv ? placeFromConfirmedAv(confirmedAv) : leadPlace;
  if (!place || namesSharedZipWithoutCity(place) || zipToCity(place.zip)) return null;
  if (confirmedAv && leadPlace && leadPlace.zip !== place.zip) return null;
  if (confirmedAv && place.inArea === true) return null;
  if (isExcludedZip(place.zip) || namesExcludedPlace(place)) return place.zip;
  const outSignal = (confirmedAv && place.inArea === false)
    || (call.invalid_reason === 'out_of_area' && Boolean(leadPlace));
  return outSignal ? place.zip : null;
}

async function fetchCallGeoInfo(lead) {
  if (!lead.call_log_id) return { confirmedOutOfArea: false, hasOpenEstimate: false, evidence: null };
  const [call, openEst] = await Promise.all([
    db('call_log').where({ id: lead.call_log_id }).first('id', 'twilio_call_sid', 'invalid_reason', 'ai_address_validation'),
    lead.customer_id ? db('estimates').where({ customer_id: lead.customer_id }).whereNull('archived_at').whereIn('status', OPEN_ESTIMATE_STATUSES).first('id') : null,
  ]);
  const hasOpenEstimate = Boolean(openEst);
  if (!call) return { confirmedOutOfArea: false, hasOpenEstimate, evidence: null };
  const av = parseJsonObject(call.ai_address_validation);
  const callLead = await loadCallOwnedLead(lead, call.twilio_call_sid);
  const zip = resolveConfirmedOutOfAreaZip(call, av, callLead);
  return zip
    ? { confirmedOutOfArea: true, hasOpenEstimate, evidence: { call_log_id: call.id, service_zip: zip } }
    : { confirmedOutOfArea: false, hasOpenEstimate, evidence: null };
}

async function hasConsistentCustomerLink(lead) {
  if (!lead?.customer_id) return true;
  const expected = String(lead.customer_id);
  const [call, portalLead] = await Promise.all([
    lead.call_log_id ? db('call_log').where({ id: lead.call_log_id }).first('customer_id') : null,
    lead.lead_id ? db('leads').where({ id: lead.lead_id }).whereNull('deleted_at').first('customer_id') : null,
  ]);
  const callCid = call?.customer_id ? String(call.customer_id) : null;
  const leadCid = portalLead?.customer_id ? String(portalLead.customer_id) : null;
  if ((callCid && callCid !== expected) || (leadCid && leadCid !== expected)) return false;
  return callCid === expected || leadCid === expected;
}

async function evaluateLeadRow(lead, now) {
  if (!(await hasConsistentCustomerLink(lead))) return null;
  const { windowClosed } = require('./google-lsa-leads')._private;
  const leadAt = new Date(lead.lead_created_at);
  const [testContacts, hasPriorRelationship, bookingState, duplicatePrior, geoInfo] = await Promise.all([
    fetchTestContacts(lead),
    fetchPriorRelationship(lead.customer_id, leadAt),
    fetchPostLeadBooking(lead, leadAt),
    fetchDuplicatePrior(lead),
    fetchCallGeoInfo(lead),
  ]);
  return evaluateLeadFeedback({
    lead,
    now,
    windowIsClosed: windowClosed(lead, now),
    hasPriorRelationship,
    booking: bookingState.booking,
    bookingAmbiguous: bookingState.bookingAmbiguous,
    duplicatePrior,
    geoInfo,
    testContacts,
  });
}

async function syncRowDecision(row, decision, mode, now) {
  if (!row.existing_fb_id) {
    if (!decision) return 'skipped';
    const inserted = await db('lsa_lead_feedback')
      .insert({ lsa_lead_id: row.id, google_lead_id: row.google_lead_id, mode, status: 'decided', ...decision, decided_at: now, created_at: now, updated_at: now })
      .onConflict('lsa_lead_id').ignore().returning('id');
    return inserted?.length ? 'decided' : 'skipped';
  }
  if (!decision) {
    await db('lsa_lead_feedback').where({ id: row.existing_fb_id, status: 'decided' }).delete();
    return 'skipped';
  }
  const oldEv = parseJsonObject(row.existing_evidence);
  const nextEv = oldEv.pre_submit_retries
    ? { ...decision.evidence, pre_submit_retries: oldEv.pre_submit_retries }
    : decision.evidence;
  const same = decision.survey_answer === row.existing_answer && decision.survey_reason === row.existing_reason
    && sameJsonValue(nextEv, oldEv);
  if (!same) {
    await db('lsa_lead_feedback').where({ id: row.existing_fb_id, status: 'decided' }).update({ ...decision, evidence: nextEv, mode, decided_at: now, updated_at: now });
  }
  return same ? 'skipped' : 'decided';
}

async function evaluateAndRecordPending(account, now) {
  const since = new Date(now.getTime() - MAX_LEAD_AGE_DAYS * DAY_MS);
  await backfillMissingPhoneHashes(account, new Date(since.getTime() - MAX_LEAD_AGE_DAYS * DAY_MS));
  await db('lsa_lead_feedback')
    .where({ status: 'decided' })
    .whereIn('lsa_lead_id', db('lsa_leads').where({ account_id: String(account), google_feedback_submitted: true }).select('id'))
    .update({ status: 'skipped_already_submitted', updated_at: now });
  const candidates = await db('lsa_leads as ll').leftJoin('lsa_lead_feedback as fb', 'fb.lsa_lead_id', 'll.id')
    .where((q) => q.whereNull('fb.id').orWhere('fb.status', 'decided'))
    .where('ll.account_id', String(account)).where({ 'll.lead_type': 'calls', 'll.match_basis': 'phone_time' })
    .whereRaw('COALESCE(ll.google_feedback_submitted, false) = false').where('ll.lead_created_at', '>=', since)
    .orderBy('ll.lead_created_at', 'asc')
    .select('ll.*', 'fb.id as existing_fb_id', 'fb.survey_answer as existing_answer', 'fb.survey_reason as existing_reason', 'fb.evidence as existing_evidence');

  let decided = 0;
  let skipped = 0;
  const mode = lsaLeadFeedbackMode();
  for (const row of candidates) {
    const decision = await evaluateLeadRow(row, now);
    const outcome = await syncRowDecision(row, decision, mode, now);
    if (outcome === 'decided') decided += 1;
    else skipped += 1;
  }
  return { evaluated: candidates.length, decided, skipped };
}

async function readSingleLeadState(customer, googleLeadId) {
  const escaped = String(googleLeadId).replace(/'/g, "\\'");
  const rows = await customer.query(`
    SELECT local_services_lead.resource_name, local_services_lead.lead_charged,
           local_services_lead.credit_details.credit_state, local_services_lead.lead_feedback_submitted
    FROM local_services_lead WHERE local_services_lead.resource_name = '${escaped}' LIMIT 1
  `);
  return rows?.[0]?.local_services_lead || null;
}

async function reconcileStaleSending(customer, now, account) {
  const cutoff = new Date(now.getTime() - STALE_SENDING_MS);
  const stale = await db('lsa_lead_feedback as fb').join('lsa_leads as ll', 'll.id', 'fb.lsa_lead_id')
    .where({ 'fb.status': 'sending', 'll.account_id': String(account) }).where('fb.updated_at', '<', cutoff)
    .select('fb.id', 'fb.lsa_lead_id', 'fb.google_lead_id', 'fb.evidence');
  for (const row of stale) {
    const fresh = await readSingleLeadState(customer, row.google_lead_id);
    if (fresh?.lead_feedback_submitted === true) {
      const ev = parseJsonObject(row.evidence);
      const status = ev.submit_attempted ? 'sent' : 'skipped_already_submitted';
      const patch = status === 'sent' ? { status, sent_at: now, updated_at: now } : { status, updated_at: now };
      await db('lsa_lead_feedback').where({ id: row.id }).update(patch);
      await db('lsa_leads').where({ id: row.lsa_lead_id }).update({ google_feedback_submitted: true, updated_at: now });
    } else if (!parseJsonObject(row.evidence).submit_attempted) {
      await requeuePreSubmitTransient(row, new Error('reconciled_pre_submit_interrupted'), now);
    } else {
      await db('lsa_lead_feedback').where({ id: row.id }).update({ status: 'failed', error_message: 'reconciled_not_submitted', updated_at: now });
    }
  }
}

async function claimNextDecided(now, account) {
  const cutoff = new Date(now.getTime() - MAX_LEAD_AGE_DAYS * DAY_MS);
  const todayEt = etDateString(now);
  // Serializes daily-cap checks across workers via an account-scoped advisory lock and reserves a slot atomically.
  const res = await db.transaction(async (trx) => {
    await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [`lsa_lead_feedback_daily:${account}`]);
    return trx.raw(`
      WITH cap AS (
        SELECT COUNT(*) FILTER (WHERE fb.status = 'sending' OR (fb.status = 'sent' AND (fb.sent_at AT TIME ZONE 'America/New_York')::date = ?)) AS used
        FROM lsa_lead_feedback fb JOIN lsa_leads ll ON ll.id = fb.lsa_lead_id WHERE ll.account_id = ?
      ), next_row AS (
        SELECT fb.id FROM lsa_lead_feedback fb JOIN lsa_leads ll ON ll.id = fb.lsa_lead_id, cap
        WHERE fb.status = 'decided' AND ll.account_id = ? AND ll.lead_created_at >= ? AND cap.used < ?
        ORDER BY fb.decided_at ASC LIMIT 1
      )
      UPDATE lsa_lead_feedback fb SET status = 'sending', mode = 'live', updated_at = ?
      FROM next_row WHERE fb.id = next_row.id AND fb.status = 'decided' RETURNING fb.*
    `, [todayEt, String(account), String(account), cutoff, MAX_SENDS_PER_DAY, now]);
  });
  return res?.rows?.[0] || null;
}

async function markFeedbackResult(row, fields, now) {
  await db('lsa_lead_feedback').where({ id: row.id }).update({ ...fields, updated_at: now });
}

async function requeuePreSubmitTransient(row, err, now) {
  const ev = parseJsonObject(row.evidence);
  const retries = (Number(ev.pre_submit_retries) || 0) + 1;
  const status = retries >= MAX_PRE_SUBMIT_RETRIES ? 'failed' : 'decided';
  await markFeedbackResult(row, { status, evidence: { ...ev, pre_submit_retries: retries }, error_message: errorText(err) }, now);
}

async function refreshQueuedDecision(row, fresh, now) {
  const lsaLead = await db('lsa_leads').where({ id: row.lsa_lead_id }).first('*');
  if (!lsaLead) return { skipReason: 'lsa_lead_missing' };
  const rawCredit = fresh.credit_details?.credit_state;
  const creditState = ELIGIBLE_UNCREDITED_STATES.has(rawCredit) ? null : (rawCredit ?? 'UNKNOWN');
  const hydrated = { ...lsaLead, charged: fresh.lead_charged, credit_state: creditState, google_feedback_submitted: fresh.lead_feedback_submitted };
  const decision = await evaluateLeadRow(hydrated, now);
  if (!decision) return { skipReason: 'evidence_stale' };
  const oldEv = parseJsonObject(row.evidence);
  const nextEv = oldEv.pre_submit_retries ? { ...decision.evidence, pre_submit_retries: oldEv.pre_submit_retries } : decision.evidence;
  if (decision.survey_answer !== row.survey_answer || decision.survey_reason !== row.survey_reason || !sameJsonValue(nextEv, oldEv)) {
    const patch = { ...decision, evidence: nextEv };
    await markFeedbackResult(row, patch, now);
    return { row: { ...row, ...patch } };
  }
  return { row };
}

async function verifyAndSendOne(customer, row, now) {
  let fresh;
  let refreshed;
  try {
    fresh = await readSingleLeadState(customer, row.google_lead_id);
    if (!fresh) {
      await markFeedbackResult(row, { status: 'failed', error_message: 'lead_not_found_in_google' }, now);
      return { outcome: 'failed', stopRun: true };
    }
    if (fresh.lead_feedback_submitted === true) {
      await markFeedbackResult(row, { status: 'skipped_already_submitted' }, now);
      await db('lsa_leads').where({ id: row.lsa_lead_id }).update({ google_feedback_submitted: true, updated_at: now });
      return { outcome: 'skipped', stopRun: false };
    }
    refreshed = await refreshQueuedDecision(row, fresh, now);
  } catch (err) {
    await requeuePreSubmitTransient(row, err, now);
    return { outcome: 'failed', stopRun: true };
  }
  if (refreshed.skipReason) {
    // Delete stale unsubmitted rows so later replacement bookings within 30 days remain eligible.
    if (refreshed.skipReason === 'evidence_stale') await db('lsa_lead_feedback').where({ id: row.id, status: 'sending' }).delete();
    else await markFeedbackResult(row, { status: 'failed', error_message: refreshed.skipReason }, now);
    return { outcome: 'skipped', stopRun: false };
  }
  try {
    const ev = parseJsonObject(refreshed.row.evidence);
    await markFeedbackResult(row, { evidence: { ...ev, submit_attempted: true } }, now);
  } catch (err) {
    await requeuePreSubmitTransient(refreshed.row, err, now);
    return { outcome: 'failed', stopRun: true };
  }
  try {
    const response = await customer.localsLeadServices.provideLeadFeedback(buildProvideLeadFeedbackRequest(refreshed.row));
    await markFeedbackResult(row, { status: 'sent', sent_at: now, credit_issuance_decision: formatCreditDecision(response?.credit_issuance_decision) }, now);
    await db('lsa_leads').where({ id: row.lsa_lead_id }).update({ google_feedback_submitted: true, updated_at: now });
    return { outcome: 'sent', stopRun: false };
  } catch (err) {
    // Submission already began; preserve status='sending' and submit_attempted=true for reconcileStaleSending.
    await markFeedbackResult(row, { error_message: errorText(err) }, now);
    return { outcome: 'failed', stopRun: true };
  }
}

async function sendPendingLive(customer, now, account) {
  if (lsaLeadFeedbackMode() !== 'live' || !account) return { sent: 0, skipped: 0, failed: 0 };
  if (typeof customer?.localsLeadServices?.provideLeadFeedback !== 'function') {
    logger.error('[google-lsa-feedback] live mode missing customer.localsLeadServices.provideLeadFeedback');
    return { sent: 0, skipped: 0, failed: 1 };
  }
  try {
    await reconcileStaleSending(customer, now, account);
  } catch (err) {
    logger.warn(`[google-lsa-feedback] stale reconcile stopped run: ${errorText(err)}`);
    return { sent: 0, skipped: 0, failed: 1 };
  }
  const counts = { sent: 0, skipped: 0, failed: 0 };
  for (let i = 0; i < MAX_SENDS_PER_RUN; i += 1) {
    const row = await claimNextDecided(now, account);
    if (!row) break;
    const res = await verifyAndSendOne(customer, row, now);
    counts[res.outcome] += 1;
    if (res.stopRun) break;
  }
  return counts;
}

/**
 * Entry point called after `google-lsa-leads` commits its sync batch.
 * Never throws when `off`; in `shadow` mode, never touches `provideLeadFeedback`.
 */
async function runLeadFeedback({ account, customer, now = new Date() } = {}) {
  const mode = lsaLeadFeedbackMode();
  if (mode === 'off' || !account) return { mode, evaluated: 0, decided: 0, sent: 0, skipped: 0, failed: 0 };
  const evalCounts = await evaluateAndRecordPending(account, now);
  if (mode !== 'live') return { mode, ...evalCounts, sent: 0, failed: 0 };
  const liveCounts = await sendPendingLive(customer, now, account);
  return { mode, evaluated: evalCounts.evaluated, decided: evalCounts.decided, sent: liveCounts.sent, skipped: evalCounts.skipped + liveCounts.skipped, failed: liveCounts.failed };
}

module.exports = {
  runLeadFeedback,
  hashPhoneIdentity,
  _private: {
    evaluateLeadFeedback,
    evaluateLeadRow,
    fetchPriorRelationship,
    hasConsistentCustomerLink,
    resolveConfirmedOutOfAreaZip,
    syncRowDecision,
    buildProvideLeadFeedbackRequest,
    isSandboxOrTestContact,
    normalizeFiveDigitZip,
    formatCreditDecision,
    sendPendingLive,
    reconcileStaleSending,
    verifyAndSendOne,
    MAX_SENDS_PER_RUN,
    MAX_SENDS_PER_DAY,
    MAX_LEAD_AGE_DAYS,
    POSITIVE_SETTLE_MS,
    DUPLICATE_SETTLE_MS,
    GEO_SETTLE_MS,
  },
};
