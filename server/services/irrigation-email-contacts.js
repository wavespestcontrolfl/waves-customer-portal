'use strict';

const crypto = require('crypto');
const { getServiceContactSlots, firstNameFrom } = require('./customer-contact');
const { IRRIGATION_WEEKLY_CONTACT_CATEGORY } = require('../constants/email-replay-exclusions');
const { suppressionCoversEmail } = require('../utils/email-equivalence');
const { currentRestrictionPolicy } = require('../config/irrigation-restrictions');
const { samePolicy } = require('./irrigation-week-plan');

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const REDACT_EMAIL_RE = /[^\s@:<>()"']+@[^\s@:<>()"']+\.[^\s@:<>()"']+/g;
const PLAN_TEMPLATE_KEY = 'irrigation.weekly_plan';
const LIVE_CUSTOMER_COLS = [
  'id', 'email', 'active', 'deleted_at', 'irrigation_email_contacts',
  'service_contact_name', 'service_contact_email',
  'service_contact2_name', 'service_contact2_email',
  'service_contact3_name', 'service_contact3_email',
];

function sanitizeContactError(err) {
  const raw = err && (err.message || err.code || String(err));
  return String(raw || 'unknown_error').replace(REDACT_EMAIL_RE, '[redacted-email]').slice(0, 300);
}

function normalizeEmail(value) {
  const s = String(value == null ? '' : value).trim().toLowerCase();
  return EMAIL_RE.test(s) ? s : '';
}

function parseRawList(raw) {
  if (Array.isArray(raw)) return raw;
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch { return []; }
  }
  return [];
}

function normalizeIrrigationEmailContacts(raw) {
  const seen = new Set();
  const out = [];
  for (const item of parseRawList(raw)) {
    const email = normalizeEmail(item);
    if (!email || seen.has(email)) continue;
    seen.add(email);
    out.push(email);
  }
  return out;
}

function contactEmailToken(email) {
  return crypto.createHash('sha256').update(normalizeEmail(email)).digest('hex').slice(0, 16);
}

function contactTriggerEventId(customerId, weekEnding, token) {
  return `irrigation.weekly:${customerId}:${weekEnding}:contact:${token}`;
}

function contactIdempotencyKey(customerId, weekEnding, token) {
  return `irrigation.weekly:${customerId}:${weekEnding}:${token}`;
}

function optedInIrrigationContactRecipients(customer) {
  const optedIn = new Set(normalizeIrrigationEmailContacts(customer?.irrigation_email_contacts));
  if (!optedIn.size) return [];
  const primaryEmail = normalizeEmail(customer?.email);
  const seen = new Set(primaryEmail ? [primaryEmail] : []);
  const recipients = [];
  for (const slot of getServiceContactSlots(customer)) {
    const email = normalizeEmail(slot.email);
    if (!email || !optedIn.has(email) || seen.has(email)) continue;
    seen.add(email);
    recipients.push({
      email,
      name: slot.name || '',
      firstName: firstNameFrom(slot.name) || 'there',
      role: slot.role,
      token: contactEmailToken(email),
    });
  }
  return recipients;
}

function replaceTrailingName(text, oldName, newName) {
  if (typeof text !== 'string' || !text) return text;
  const suffix = `, ${oldName}`;
  return text.endsWith(suffix) ? `${text.slice(0, -suffix.length)}, ${newName}` : text;
}

function contactPayloadForWeeklyEmail(decisionPayload = {}, contact = {}) {
  const oldName = String(decisionPayload.first_name || '').trim() || 'there';
  const newName = String(contact.firstName || '').trim() || 'there';
  const out = {
    ...decisionPayload,
    first_name: newName,
    mowing_ask: '',
    mowing_ask_url: '',
  };
  if (typeof out.plan_subject === 'string') out.plan_subject = replaceTrailingName(out.plan_subject, oldName, newName);
  if (typeof out.plan_heading === 'string') out.plan_heading = replaceTrailingName(out.plan_heading, oldName, newName);
  return out;
}

async function validateOptedInContactsForSave(conn, customerRow, requested) {
  if (!Array.isArray(requested)) return { ok: false, error: 'irrigationEmailContacts must be an array of email addresses' };
  const slotEmails = new Set(getServiceContactSlots(customerRow).map((s) => normalizeEmail(s.email)).filter(Boolean));
  const cleaned = [];
  const seen = new Set();
  for (const raw of requested) {
    const email = normalizeEmail(raw);
    if (!email) return { ok: false, error: 'Invalid email address in irrigationEmailContacts' };
    if (!slotEmails.has(email)) return { ok: false, error: 'Opted-in email must match an active service contact email on this customer' };
    if (!seen.has(email)) { seen.add(email); cleaned.push(email); }
  }
  for (const email of cleaned) {
    const hit = await conn('email_suppressions')
      .where({ status: 'active' })
      .where(suppressionCoversEmail(email))
      .first('suppression_type');
    if (hit) return { ok: false, error: `Cannot opt in a suppressed email address (${hit.suppression_type || 'active'})` };
  }
  return { ok: true, emails: cleaned };
}

function liveContactStillAuthorized(liveCustomer, contactEmail) {
  if (!liveCustomer || liveCustomer.active === false || liveCustomer.deleted_at) return false;
  return optedInIrrigationContactRecipients(liveCustomer).some((r) => r.email === contactEmail);
}

function homeMovedSince(liveStamp, customerStamp, primarySentAt) {
  const toMs = (v) => (v ? new Date(v).getTime() : null);
  const liveMs = toMs(liveStamp);
  if (liveMs !== toMs(customerStamp)) return true;
  const sentMs = toMs(primarySentAt);
  return sentMs != null && liveMs != null && liveMs > sentMs;
}

function makeContactProviderHandoff({ db, customer, contact, decision, primarySentAt, planWindowOpen, tick, contactEmailDeclines, state }) {
  return (dispatch) => db.transaction(async (trx) => {
    await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?::text))', ['property-preferences', String(customer.id)]);
    const live = await trx('customers').where({ id: customer.id }).forShare().first(LIVE_CUSTOMER_COLS);
    if (!liveContactStillAuthorized(live, contact.email)) return { ok: false, reason: 'contact_not_authorized' };
    if (await contactEmailDeclines(customer.id, contact.email, { dbh: trx, requireSlot: true })) {
      state.declined = true;
      return { ok: false, reason: 'contact_declined' };
    }
    const row = await trx('property_preferences').where({ customer_id: customer.id }).first('irrigation_home_changed_at');
    if (homeMovedSince(row?.irrigation_home_changed_at, customer.irrigation_home_changed_at, primarySentAt)) {
      return { ok: false, reason: 'home_moved' };
    }
    if (decision?.weekPlan && typeof planWindowOpen === 'function' && !planWindowOpen(tick())) {
      return { ok: false, reason: 'window_closed' };
    }
    await dispatch(trx);
    return { ok: true };
  });
}

function recordContactOutcome(counts, state, res) {
  if (state.declined) counts.declined += 1;
  else if (res?.aborted) counts.aborted += 1;
  else if (res?.deduped) counts.deduped += 1;
  else if (res?.sent) counts.sent += 1;
  else if (res?.blocked) counts.blocked += 1;
  else counts.failed += 1;
}

function shouldRefundAttempt(res) {
  return Boolean((res?.deduped || res?.blocked || res?.aborted) && !res?.providerAttempted);
}

async function deliverOptedInContactEmails({
  customer, decision, weekEnding, primarySentAt = null, planWindowOpen, tick, attemptBudget = null,
  sendTemplate, contactEmailDeclines, suppressionGroup = 'service_operational', db, logger,
}) {
  const counts = { sent: 0, deduped: 0, blocked: 0, declined: 0, aborted: 0, capped: 0, failed: 0 };
  const contacts = optedInIrrigationContactRecipients(customer);
  if (!contacts.length) return counts;

  for (const contact of contacts) {
    if (attemptBudget && !attemptBudget.canTake()) { counts.capped += 1; continue; }
    if (attemptBudget) attemptBudget.take();
    const state = { declined: false };
    try {
      const res = await sendTemplate({
        templateKey: decision.templateKey,
        to: contact.email,
        payload: contactPayloadForWeeklyEmail(decision.payload, contact),
        recipientType: 'customer',
        recipientId: customer.id,
        triggerEventId: contactTriggerEventId(customer.id, weekEnding, contact.token),
        idempotencyKey: contactIdempotencyKey(customer.id, weekEnding, contact.token),
        categories: ['irrigation', 'irrigation_weekly', IRRIGATION_WEEKLY_CONTACT_CATEGORY, decision.reason || 'weekly_copy'],
        suppressionGroupKey: suppressionGroup,
        suppressProviderErrorLog: true,
        withProviderHandoff: makeContactProviderHandoff({ db, customer, contact, decision, primarySentAt, planWindowOpen, tick, contactEmailDeclines, state }),
      });
      if (attemptBudget && shouldRefundAttempt(res)) attemptBudget.refund();
      recordContactOutcome(counts, state, res);
    } catch (err) {
      counts.failed += 1;
      logger.warn(`[irrigation-weekly-email] opted-in contact send failed for customer ${customer.id}: ${sanitizeContactError(err)}`);
    }
  }
  return counts;
}

function parseJsonObject(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
    } catch { return null; }
  }
  return null;
}

async function loadValidPlanSnapshot(db, customer, weekEnding, replayWeekPlanForCustomer, now) {
  const row = await db('irrigation_week_plans')
    .where({ customer_id: customer.id, week_ending: weekEnding })
    .whereNotNull('sent_at')
    .first('week_ending', 'plan_as_of', 'weather_inputs', 'restriction_policy', 'week_plan', 'sent_at');
  const decisionInputs = parseJsonObject(row?.weather_inputs);
  if (!row || !decisionInputs) return null;
  const restriction = parseJsonObject(row.restriction_policy);
  const livePolicy = currentRestrictionPolicy(now, { county: decisionInputs.county || restriction?.county || null, horizonEnd: decisionInputs.planWeekEnd || null });
  if (!samePolicy(restriction, livePolicy)) return null;
  const snapshot = {
    weekEnding: row.week_ending,
    planAsOf: row.plan_as_of,
    decisionInputs,
    restriction,
    plan: parseJsonObject(row.week_plan),
    sentAt: row.sent_at,
  };
  return typeof replayWeekPlanForCustomer === 'function' && replayWeekPlanForCustomer(snapshot, customer) ? snapshot : null;
}

async function reconcileMissingContactCopies({
  customer, weekEnding, planWindowOpen, tick = () => new Date(), attemptBudget = null, replayWeekPlanForCustomer = null, weekPlanGateEnabled = true,
  sendTemplate, contactEmailDeclines, suppressionGroup = 'service_operational', db, logger,
}) {
  const empty = { sent: 0, deduped: 0, blocked: 0, declined: 0, aborted: 0, capped: 0, failed: 0 };
  if (!optedInIrrigationContactRecipients(customer).length) return empty;
  try {
    const primary = await db('email_messages')
      .where({ recipient_type: 'customer', recipient_id: String(customer.id), trigger_event_id: `irrigation.weekly:${customer.id}:${weekEnding}` })
      .whereNotNull('sent_at')
      .orderBy('sent_at', 'desc')
      .first('template_key', 'payload_snapshot', 'sent_at');
    const payload = parseJsonObject(primary?.payload_snapshot);
    if (!primary?.template_key || !payload) return empty;
    const isPlan = primary.template_key === PLAN_TEMPLATE_KEY;
    if (isPlan && (!weekPlanGateEnabled || !(await loadValidPlanSnapshot(db, customer, weekEnding, replayWeekPlanForCustomer, tick())))) return empty;
    return await deliverOptedInContactEmails({
      customer,
      decision: { templateKey: primary.template_key, reason: 'reconciled_copy', weekPlan: isPlan, payload },
      weekEnding, primarySentAt: primary.sent_at, planWindowOpen, tick, attemptBudget,
      sendTemplate, contactEmailDeclines, suppressionGroup, db, logger,
    });
  } catch (err) {
    logger.warn(`[irrigation-weekly-email] contact reconciliation failed for customer ${customer.id}: ${sanitizeContactError(err)}`);
    return { ...empty, failed: 1 };
  }
}

module.exports = {
  PLAN_TEMPLATE_KEY,
  sanitizeContactError,
  normalizeIrrigationEmailContacts,
  contactEmailToken,
  contactTriggerEventId,
  contactIdempotencyKey,
  optedInIrrigationContactRecipients,
  contactPayloadForWeeklyEmail,
  validateOptedInContactsForSave,
  deliverOptedInContactEmails,
  reconcileMissingContactCopies,
};
