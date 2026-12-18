/**
 * Google Data Manager API conversion uploads.
 *
 * This is intentionally upload-safe by default: admin-triggered calls validate
 * only unless GOOGLE_DATA_MANAGER_ALLOW_UPLOADS=true and validateOnly=false.
 *
 * Docs:
 * - https://developers.google.com/data-manager/api/devguides/events/google-ads/offline
 * - https://developers.google.com/data-manager/api/devguides/events/send-events
 */

const crypto = require('crypto');
const db = require('../../models/db');
const logger = require('../logger');
const { etDateString, addETDays } = require('../../utils/datetime-et');
const { dateOnlyString } = require('../../utils/date-only');
const { runExclusive } = require('../../utils/cron-lock');
const { loadMarketingSuppression, normPhone: consentNormPhone } = require('./ad-audience-consent');
const matchFields = require('./ad-match-fields');
const { isInternalTestContact } = require('../internal-test-customers');
const { NON_ENGAGED_LEAD_STATUSES } = require('../lead-statuses');

let _googleapis;
function getGoogle() {
  if (!_googleapis) {
    try { _googleapis = require('googleapis').google; } catch { _googleapis = null; }
  }
  return _googleapis;
}

const DATA_MANAGER_SCOPE = 'https://www.googleapis.com/auth/datamanager';
const INGEST_URL = 'https://datamanager.googleapis.com/v1/events:ingest';
const REQUEST_STATUS_URL = 'https://datamanager.googleapis.com/v1/requestStatus:retrieve';
const DEFAULT_CURRENCY = 'USD';
const MAX_EVENTS_PER_REQUEST = 2000;
const MAX_LIMIT = 500;
const LIVE_UPLOAD_PENDING_STATUS = 'pending';
const LIVE_UPLOAD_SENT_STATUS = 'sent';

const CONVERSIONS = {
  qualified_lead: {
    label: 'Qualified Lead',
    sourceTable: 'leads',
    eventNameEnv: 'GOOGLE_ADS_DM_QUALIFIED_LEAD_EVENT_NAME',
    defaultEventName: 'Waves - Qualified Lead',
    destinationEnv: 'GOOGLE_ADS_DM_QUALIFIED_LEAD_CONVERSION_ACTION_ID',
    legacyDestinationEnv: 'GOOGLE_ADS_DATA_MANAGER_QUALIFIED_LEAD_CONVERSION_ACTION_ID',
  },
  completed_job_revenue: {
    label: 'Completed Job Revenue',
    sourceTable: 'estimate_actuals',
    eventNameEnv: 'GOOGLE_ADS_DM_COMPLETED_JOB_EVENT_NAME',
    defaultEventName: 'Waves - Completed Job Revenue',
    destinationEnv: 'GOOGLE_ADS_DM_COMPLETED_JOB_CONVERSION_ACTION_ID',
    legacyDestinationEnv: 'GOOGLE_ADS_DATA_MANAGER_COMPLETED_JOB_CONVERSION_ACTION_ID',
  },
};

// Lead statuses that are never a real conversion: the shared non-engaged set
// (lead-statuses.js: cancelled, spam, duplicate, handled) plus disqualified. A
// lead later marked one of these must not go out even though is_qualified is sticky.
const JUNK_LEAD_STATUSES = [...NON_ENGAGED_LEAD_STATUSES, 'disqualified'];

function boolEnv(name, defaultValue = false) {
  const raw = process.env[name];
  if (raw == null || raw === '') return defaultValue;
  return ['1', 'true', 'yes', 'on'].includes(String(raw).toLowerCase());
}

function number(value) {
  const n = Number(value || 0);
  return Number.isFinite(n) ? n : 0;
}

function cleanNumericId(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  const conversionMatch = raw.match(/conversionActions\/(\d+)/i);
  if (conversionMatch) return conversionMatch[1];
  return raw.replace(/[^\d]/g, '');
}

function addDateStringDays(value, days) {
  const d = new Date(`${String(value || '').slice(0, 10)}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return value;
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().split('T')[0];
}

function dateRange(periodDays = 30) {
  const days = Math.min(Math.max(parseInt(periodDays, 10) || 30, 1), 365);
  const since = etDateString(addETDays(new Date(), -days));
  const endDate = etDateString(addETDays(new Date(), -1));
  return { days, since, endDate };
}

function parseJsonObject(value) {
  if (!value) return {};
  if (typeof value === 'object' && !Array.isArray(value)) return value;
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function toRfc3339(value) {
  if (!value) return null;
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value.toISOString();
  const raw = String(value).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return `${raw}T16:00:00Z`;
  const d = new Date(raw);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function normalizeEmail(value) {
  const email = String(value || '').trim().replace(/\s+/g, '').toLowerCase();
  return email && email.includes('@') ? email : null;
}

function normalizePhone(value) {
  const raw = String(value || '').trim();
  if (!raw) return null;
  const digits = raw.replace(/\D/g, '');
  if (raw.startsWith('+') && digits.length >= 8 && digits.length <= 15) return `+${digits}`;
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith('1')) return `+${digits}`;
  return null;
}

function sha256Hex(value) {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

const googleAddressParts = (src) => matchFields.googleAddressParts(src, sha256Hex);

function hashedUserData({ email, phone, firstName, lastName, city, state, zip }) {
  const identifiers = [];
  const normalizedEmail = normalizeEmail(email);
  const normalizedPhone = normalizePhone(phone);
  if (normalizedEmail) identifiers.push({ emailAddress: sha256Hex(normalizedEmail) });
  if (normalizedPhone) identifiers.push({ phoneNumber: sha256Hex(normalizedPhone) });
  const address = googleAddressParts({ firstName, lastName, city, state, zip });
  if (address) identifiers.push({ address });
  return identifiers.length ? { userIdentifiers: identifiers.slice(0, 10) } : null;
}

function eventNameFor(conversionType) {
  const config = CONVERSIONS[conversionType];
  return process.env[config.eventNameEnv] || config.defaultEventName;
}

function conversionValueForQualifiedLead() {
  const value = number(process.env.GOOGLE_ADS_DM_QUALIFIED_LEAD_VALUE);
  return value > 0 ? value : null;
}

function destinationIdFor(conversionType) {
  const config = CONVERSIONS[conversionType];
  return cleanNumericId(process.env[config.destinationEnv] || process.env[config.legacyDestinationEnv]);
}

function destinationFor(conversionType) {
  const customerId = cleanNumericId(
    process.env.GOOGLE_ADS_DATA_MANAGER_CUSTOMER_ID || process.env.GOOGLE_ADS_CUSTOMER_ID
  );
  const loginId = cleanNumericId(
    process.env.GOOGLE_ADS_DATA_MANAGER_LOGIN_CUSTOMER_ID || process.env.GOOGLE_ADS_LOGIN_CUSTOMER_ID
  );
  const productDestinationId = destinationIdFor(conversionType);

  if (!customerId || !productDestinationId) return null;

  const destination = {
    operatingAccount: { accountType: 'GOOGLE_ADS', accountId: customerId },
    productDestinationId,
  };
  if (loginId) {
    destination.loginAccount = { accountType: 'GOOGLE_ADS', accountId: loginId };
  }
  return destination;
}

function credentialsJson() {
  const raw = process.env.GOOGLE_ADS_DATA_MANAGER_SERVICE_ACCOUNT_JSON
    || process.env.GOOGLE_SERVICE_ACCOUNT_JSON;
  if (!raw) return null;
  let jsonStr = raw.trim();
  if (jsonStr.startsWith('{') && !jsonStr.endsWith('}')) jsonStr += '\n}';
  return JSON.parse(jsonStr);
}

function configurationFor(conversionType) {
  const destination = destinationFor(conversionType);
  const credentialsConfigured = !!(
    process.env.GOOGLE_ADS_DATA_MANAGER_SERVICE_ACCOUNT_JSON || process.env.GOOGLE_SERVICE_ACCOUNT_JSON
  );
  const customerId = cleanNumericId(
    process.env.GOOGLE_ADS_DATA_MANAGER_CUSTOMER_ID || process.env.GOOGLE_ADS_CUSTOMER_ID
  );
  const conversionActionId = destinationIdFor(conversionType);
  const liveUploadsAllowed = boolEnv('GOOGLE_DATA_MANAGER_ALLOW_UPLOADS', false);
  const forceValidateOnly = boolEnv('GOOGLE_DATA_MANAGER_VALIDATE_ONLY', true);

  return {
    conversionType,
    eventName: eventNameFor(conversionType),
    credentialsConfigured,
    customerIdConfigured: !!customerId,
    conversionActionIdConfigured: !!conversionActionId,
    destinationConfigured: !!destination,
    configured: credentialsConfigured && !!destination,
    liveUploadsAllowed,
    forceValidateOnly,
    destination: destination ? {
      operatingAccount: destination.operatingAccount,
      productDestinationId: destination.productDestinationId,
      hasLoginAccount: !!destination.loginAccount,
    } : null,
    missing: [
      ...(!credentialsConfigured ? ['GOOGLE_ADS_DATA_MANAGER_SERVICE_ACCOUNT_JSON or GOOGLE_SERVICE_ACCOUNT_JSON'] : []),
      ...(!customerId ? ['GOOGLE_ADS_DATA_MANAGER_CUSTOMER_ID or GOOGLE_ADS_CUSTOMER_ID'] : []),
      ...(!conversionActionId ? [CONVERSIONS[conversionType].destinationEnv] : []),
    ],
  };
}

async function getAccessToken() {
  const g = getGoogle();
  if (!g) throw new Error('googleapis is not installed');
  const auth = new g.auth.GoogleAuth({
    credentials: credentialsJson(),
    scopes: [DATA_MANAGER_SCOPE],
  });
  const client = await auth.getClient();
  const token = await client.getAccessToken();
  const accessToken = typeof token === 'string' ? token : token?.token;
  if (!accessToken) throw new Error('Unable to obtain Google Data Manager access token');
  return accessToken;
}

function candidateHasClickId(candidate) {
  return !!(candidate.gclid || candidate.wbraid || candidate.gbraid);
}

function candidateHasUserData(candidate) {
  return !!(normalizeEmail(candidate.email) || normalizePhone(candidate.phone));
}

// Candidates that must never reach an ad platform, whatever else is true of
// them. Computed from the source row BEFORE consent stripping, so the flags
// survive. Shared with the Meta lane.
function exclusionReason(candidate) {
  if (candidate.internalTest) return 'internal_test';
  if (candidate.recurringRepeatVisit) return 'recurring_repeat_visit';
  return null;
}

function skipReason(candidate) {
  const excluded = exclusionReason(candidate);
  if (excluded) return excluded;
  if (candidate.conversionType === 'qualified_lead' && candidate.callOriginated) {
    return 'call_originated_lead';
  }
  if (!candidate.eventTimestamp) return 'missing_event_timestamp';
  if (!candidateHasClickId(candidate) && !candidateHasUserData(candidate)) {
    // Distinguish "we stripped the identifiers for consent" from "the source
    // row never had match keys" — the counts mean different things.
    return candidate.consentSuppressed ? 'consent_suppressed' : 'missing_match_keys';
  }
  if (candidate.conversionType === 'completed_job_revenue' && !(number(candidate.conversionValue) > 0)) {
    return 'missing_conversion_value';
  }
  return null;
}

function adIdentifiers(candidate) {
  const ids = {};
  for (const key of ['gclid', 'wbraid', 'gbraid']) {
    if (candidate[key]) ids[key] = String(candidate[key]);
  }
  return Object.keys(ids).length ? ids : null;
}

function buildEvent(candidate) {
  const event = {
    eventName: candidate.eventName || eventNameFor(candidate.conversionType),
    eventTimestamp: candidate.eventTimestamp,
    eventSource: candidate.eventSource || 'WEB',
    transactionId: candidate.transactionId,
    conversionCount: 1,
    currency: candidate.currency || DEFAULT_CURRENCY,
  };
  const value = number(candidate.conversionValue);
  if (value > 0) event.conversionValue = Math.round(value * 100) / 100;
  const ads = adIdentifiers(candidate);
  if (ads) event.adIdentifiers = ads;
  const userData = hashedUserData(candidate);
  if (userData) event.userData = userData;
  return event;
}

function matchKeys(candidate, event = null) {
  const userData = event?.userData || hashedUserData(candidate);
  return {
    gclid: !!candidate.gclid,
    wbraid: !!candidate.wbraid,
    gbraid: !!candidate.gbraid,
    email: !!normalizeEmail(candidate.email),
    phone: !!normalizePhone(candidate.phone),
    address: !!(userData?.userIdentifiers || []).some((u) => u.address),
    userIdentifiers: userData?.userIdentifiers?.length || 0,
  };
}

function redactedEventSummary(candidate, event) {
  return {
    eventName: event.eventName,
    eventTimestamp: event.eventTimestamp,
    eventSource: event.eventSource,
    transactionId: event.transactionId,
    conversionValue: event.conversionValue || null,
    currency: event.currency,
    ...(candidate?.metadata?.valueSource ? { valueSource: candidate.metadata.valueSource } : {}),
    hasAdIdentifiers: !!event.adIdentifiers,
    matchKeys: matchKeys(candidate, event),
    source: {
      sourceTable: candidate.sourceTable,
      sourceId: candidate.sourceId,
      leadId: candidate.leadId,
      estimateId: candidate.estimateId,
      customerId: candidate.customerId,
      invoiceId: candidate.invoiceId,
      serviceRecordId: candidate.serviceRecordId,
      scheduledServiceId: candidate.scheduledServiceId,
    },
  };
}

function candidateMatchScore(candidate) {
  let score = 0;
  if (candidate.gclid) score += 8;
  if (candidate.wbraid || candidate.gbraid) score += 6;
  if (normalizeEmail(candidate.email)) score += 4;
  if (normalizePhone(candidate.phone)) score += 4;
  if (number(candidate.conversionValue) > 0) score += 2;
  if (candidate.eventTimestamp) score += 1;
  if (candidate.leadId) score += 1;
  return score;
}

const CLICK_KEY_FIELDS = ['gclid', 'wbraid', 'gbraid', 'fbclid', 'fbc', 'fbp'];

// Duplicates of one transaction are the same person's conversion seen through
// different join rows — their click identifiers all attribute that one event.
// The dedupe winner therefore carries the UNION of every sibling's click keys:
// no lane can lose its click ID to the dedupe (the winner keeps gclid even
// when a Meta-keyed sibling loses, and fbc/fbp even when the Google-keyed row
// wins), and a consent-stripped winner still measures click-only. PII is
// NEVER merged across siblings — consent stripping nulled it for a reason,
// and the scorer already prefers the row whose own PII survived.
function mergeClickKeys(into, from) {
  let out = into;
  for (const key of CLICK_KEY_FIELDS) {
    if (!out[key] && from[key]) {
      if (out === into) out = { ...into };
      out[key] = from[key];
    }
  }
  return out;
}

function mergeExclusions(winner, a, b) {
  const internalTest = !!(a.internalTest || b.internalTest);
  const recurringRepeatVisit = !!(a.recurringRepeatVisit || b.recurringRepeatVisit);
  if (!!winner.internalTest === internalTest && !!winner.recurringRepeatVisit === recurringRepeatVisit) {
    return winner;
  }
  return { ...winner, internalTest, recurringRepeatVisit };
}

function dedupeCandidatesByTransaction(candidates = []) {
  const byTransaction = new Map();
  const order = [];

  for (const candidate of candidates) {
    const transactionId = candidate?.transactionId;
    if (!transactionId) {
      order.push({ candidate });
      continue;
    }

    if (!byTransaction.has(transactionId)) {
      byTransaction.set(transactionId, candidate);
      order.push({ transactionId });
      continue;
    }

    const existing = byTransaction.get(transactionId);
    const winner = candidateMatchScore(candidate) > candidateMatchScore(existing)
      ? mergeClickKeys(candidate, existing)
      : mergeClickKeys(existing, candidate);
    // An exclusion on ANY sibling excludes the transaction: siblings are one
    // person's conversion seen through different join rows.
    byTransaction.set(transactionId, mergeExclusions(winner, existing, candidate));
  }

  return order.map((entry) => (
    entry.transactionId ? byTransaction.get(entry.transactionId) : entry.candidate
  ));
}

// Name/address for a conversion: the row's own person first, the linked
// customer as fallback only when it is the same person as the uploaded
// contact (see ad-match-fields.identityForContact). Lead rows have no state
// column, so state only ever comes from the linked customer.
function leadIdentitySources(row) {
  return [
    { email: row.email, phone: row.phone, firstName: row.first_name, lastName: row.last_name, city: row.city, zip: row.zip },
    { email: row.customer_email, phone: row.customer_phone, firstName: row.customer_first_name, lastName: row.customer_last_name, city: row.customer_city, state: row.customer_state, zip: row.customer_zip },
  ];
}
function leadIdentity(row) {
  return matchFields.identityForContact({ email: row.email, phone: row.phone }, ...leadIdentitySources(row));
}

function leadIsInternalTest(row) {
  return isInternalTestContact({
    customerId: row.customer_id, firstName: row.first_name, lastName: row.last_name, email: row.email, phone: row.phone,
  }) || isInternalTestContact({
    customerId: row.customer_id,
    firstName: row.customer_first_name,
    lastName: row.customer_last_name,
    email: row.customer_email,
    phone: row.customer_phone,
  });
}

const CALL_ORIGINATED_LEAD_TYPES = new Set(['inbound_call', 'voicemail']);

// Calls (120s+) already upload as Primary `Calls Conversions (Google Ads)`.
// Keep Google's Qualified Lead Primary stream strictly web-form/quote so a
// single phone lead never double-counts across both Primary actions.
function isCallOriginatedLead(row) {
  if (!row) return false;
  if (String(row.first_contact_channel || '').trim().toLowerCase() === 'call') return true;
  if (String(row.twilio_call_sid || '').trim()) return true;
  return CALL_ORIGINATED_LEAD_TYPES.has(String(row.lead_type || '').trim().toLowerCase());
}

function leadMetadata(row) {
  return {
    leadSource: row.source_name || null,
    sourceType: row.source_type || null,
    channel: row.channel || null,
    firstContactChannel: row.first_contact_channel || null,
    leadType: row.lead_type || null,
    status: row.status || null,
  };
}

function mapLeadCandidate(row) {
  const eventTimestamp = toRfc3339(row.converted_at || row.first_contact_at || row.created_at);
  return {
    ...leadIdentity(row),
    internalTest: leadIsInternalTest(row),
    callOriginated: isCallOriginatedLead(row),
    // Both name/address sources, so consent cleaning can re-pick the identity
    // if it swaps a phone. Stripped before upload; never sent.
    identitySources: leadIdentitySources(row),
    // Meta external_id: lead:<id>, the same value the later Purchase carries.
    externalId: matchFields.externalIdFor({ customerId: row.customer_id, leadId: row.id }),
    conversionType: 'qualified_lead',
    sourceTable: 'leads',
    sourceId: row.id,
    leadId: row.id,
    estimateId: row.estimate_id || null,
    customerId: row.customer_id || null,
    eventName: eventNameFor('qualified_lead'),
    eventTimestamp,
    eventSource: 'WEB',
    transactionId: `waves_qualified_lead:${row.id}`,
    conversionValue: conversionValueForQualifiedLead(),
    currency: DEFAULT_CURRENCY,
    gclid: row.gclid || null,
    wbraid: row.wbraid || null,
    gbraid: row.gbraid || null,
    // Meta match keys (ignored by the Google upload; used by meta-data-manager).
    fbclid: row.fbclid || null,
    fbc: row.fbc || null,
    fbp: row.fbp || null,
    email: row.email || null,
    phone: row.phone || null,
    // EVERY linked contact identifier, for person-level consent checks —
    // same contract as mapCompletedJobCandidate. Never uploaded itself.
    consentIdentifiers: [
      { email: row.email || null, phone: row.phone || null },
      { email: row.customer_email || null, phone: row.customer_phone || null },
    ],
    metadata: leadMetadata(row),
  };
}

function estimateLeadId(estimateData) {
  const parsed = parseJsonObject(estimateData);
  return parsed.lead_id ? String(parsed.lead_id) : null;
}

// Test records never go out. Lead status is NOT checked for a completed job: a
// paid job is real revenue even if its lead was later merged as a duplicate.
// The lead joins by estimate, so it can belong to another customer: that
// customer counts too, by its id and its own contact.
function jobIsInternalTest(row) {
  return isInternalTestContact({
    customerId: row.customer_id, firstName: row.customer_first_name, lastName: row.customer_last_name, email: row.customer_email, phone: row.customer_phone,
  }) || isInternalTestContact({
    customerId: row.lead_customer_id, firstName: row.lead_first_name, lastName: row.lead_last_name, email: row.lead_email, phone: row.lead_phone,
  }) || isInternalTestContact({
    customerId: row.lead_customer_id, firstName: row.lead_customer_first_name, lastName: row.lead_customer_last_name,
    email: row.lead_customer_email, phone: row.lead_customer_phone,
  });
}

function roundMoney(value) {
  return Math.round(value * 100) / 100;
}

// Year-1 Annual Contract Value (ACV) for recurring plan wins (owner 2026-12-02).
// Recurring estimates with show_one_time_option=true carry the unaccepted
// one-time price in onetime_total, so ACV reads annual_total (or monthly_total * 12)
// only and never adds onetime_total. Legacy rows where accepted_service_mode is
// null AND show_one_time_option=true are ambiguous and fail closed to invoice_total.
function recurringYear1ContractValue(row) {
  const mode = String(row.estimate_accepted_service_mode || '').trim().toLowerCase();
  if (mode === 'one_time') return 0;
  if (!mode && row.estimate_show_one_time_option === true) return 0;
  const annualTotal = number(row.estimate_annual_total);
  if (annualTotal > 0) return roundMoney(annualTotal);
  const monthlyTotal = number(row.estimate_monthly_total);
  if (monthlyTotal > 0) return roundMoney(monthlyTotal * 12);
  return 0;
}

function completedJobConversionValue(row) {
  const invoiceTotal = roundMoney(number(row.invoice_total));
  const recurringYear1 = recurringYear1ContractValue(row);
  if (recurringYear1 > 0) {
    if (row.is_first_estimate_actual === false) {
      return {
        conversionValue: null,
        valueSource: 'recurring_repeat_visit',
        recurringRepeatVisit: true,
        recurringYear1Value: recurringYear1,
      };
    }
    if (invoiceTotal <= 0 && row.has_voided_invoice === true) {
      return {
        conversionValue: null,
        valueSource: 'voided_invoice',
        recurringRepeatVisit: false,
        recurringYear1Value: recurringYear1,
      };
    }
    return {
      conversionValue: roundMoney(Math.max(recurringYear1, invoiceTotal)),
      valueSource: 'recurring_year1_acv',
      recurringRepeatVisit: false,
      recurringYear1Value: recurringYear1,
    };
  }
  return {
    conversionValue: invoiceTotal > 0 ? invoiceTotal : null,
    valueSource: invoiceTotal > 0 ? 'invoice_total' : 'missing_invoice_total',
    recurringRepeatVisit: false,
    recurringYear1Value: 0,
  };
}

function completedJobMetadata(row, valueDecision) {
  return {
    invoiceStatus: row.invoice_status || null,
    serviceLine: row.service_line || null,
    valueSource: valueDecision.valueSource,
    ...(valueDecision.recurringYear1Value > 0 ? { recurringYear1Value: valueDecision.recurringYear1Value } : {}),
  };
}

function completedJobClickKeys(row) {
  return {
    gclid: row.gclid || null,
    wbraid: row.wbraid || null,
    gbraid: row.gbraid || null,
    // Meta match keys (from the lead; ignored by the Google upload).
    fbclid: row.fbclid || null,
    fbc: row.fbc || null,
    fbp: row.fbp || null,
  };
}

function completedJobContact(row) {
  const leadEmail = row.lead_email || null;
  const leadPhone = row.lead_phone || null;
  const customerEmail = row.customer_email || null;
  const customerPhone = row.customer_phone || null;
  const identitySources = [
    { email: customerEmail, phone: customerPhone, firstName: row.customer_first_name, lastName: row.customer_last_name, city: row.customer_city, state: row.customer_state, zip: row.customer_zip },
    { email: leadEmail, phone: leadPhone, firstName: row.lead_first_name, lastName: row.lead_last_name, city: row.lead_city, zip: row.lead_zip },
  ];
  return {
    ...matchFields.identityForContact({ email: leadEmail || customerEmail, phone: leadPhone || customerPhone }, ...identitySources),
    identitySources,
    email: leadEmail || customerEmail || null,
    phone: leadPhone || customerPhone || null,
    consentIdentifiers: [
      { email: leadEmail, phone: leadPhone },
      { email: customerEmail, phone: customerPhone },
    ],
    suppressionIdentifiers: [{ email: row.lead_customer_email, phone: row.lead_customer_phone }],
  };
}

function resolveCompletedJobTimestamp(row) {
  const explicit = toRfc3339(row.service_ended_at || row.scheduled_completed_at || row.completed_at);
  if (explicit) return explicit;
  const serviceDate = dateOnlyString(row.service_date);
  const createdIso = toRfc3339(row.service_created_at || row.created_at);
  if (serviceDate && createdIso && etDateString(new Date(createdIso)) === serviceDate) {
    return createdIso;
  }
  return toRfc3339(row.service_date) || createdIso || toRfc3339(row.updated_at);
}

function mapCompletedJobCandidate(row) {
  const valueDecision = completedJobConversionValue(row);
  const eventTimestamp = resolveCompletedJobTimestamp(row);
  return {
    internalTest: jobIsInternalTest(row),
    recurringRepeatVisit: valueDecision.recurringRepeatVisit,
    // The customer record is canonical for a completed job and the lead the
    // fallback, but only a source that is the same person as the uploaded
    // email/phone may supply the name/address. Consent checks read every
    // linked identifier (lead, customer, and lead's customer).
    ...completedJobContact(row),
    // Only the LIVE joined lead (row.lead_id) keys external_id: a mirrored
    // estimate lead_id may point at a deleted lead no Lead event shares.
    externalId: matchFields.externalIdFor({ customerId: row.customer_id, leadId: row.lead_id }),
    conversionType: 'completed_job_revenue',
    sourceTable: 'estimate_actuals',
    sourceId: row.id,
    leadId: row.lead_id || estimateLeadId(row.estimate_data),
    estimateId: row.estimate_id || null,
    customerId: row.customer_id || null,
    // The estimate lead can belong to another customer: consent reads that
    // customer's merge family contacts too. Never uploaded.
    leadCustomerId: row.lead_customer_id,
    invoiceId: row.invoice_id || null,
    serviceRecordId: row.service_record_id || null,
    scheduledServiceId: row.scheduled_service_id || null,
    eventName: eventNameFor('completed_job_revenue'),
    eventTimestamp,
    eventSource: 'WEB',
    transactionId: `waves_completed_job:${row.service_record_id || row.id}`,
    conversionValue: valueDecision.conversionValue,
    currency: DEFAULT_CURRENCY,
    ...completedJobClickKeys(row),
    metadata: completedJobMetadata(row, valueDecision),
  };
}

async function collectQualifiedLeadCandidates({ since, endDate, limit = MAX_LIMIT } = {}) {
  const cap = Math.min(Math.max(parseInt(limit, 10) || MAX_LIMIT, 1), MAX_LIMIT);
  const eventTimestampSql = 'COALESCE(l.converted_at, l.first_contact_at, l.created_at)';
  const rows = await db('leads as l')
    .leftJoin('lead_sources as ls', 'l.lead_source_id', 'ls.id')
    // Linked customer's CURRENT identifiers ride along for consent checks —
    // an opt-out under the customer record must suppress the lead's (possibly
    // stale) contact data too. See consentIdentifiers on the mappers.
    .leftJoin('customers as c', 'l.customer_id', 'c.id')
    .whereNull('l.deleted_at')
    .whereRaw(`${eventTimestampSql} >= ?::timestamptz`, [since])
    .whereRaw(`${eventTimestampSql} < ?::timestamptz`, [addDateStringDays(endDate, 1)])
    .where((q) => {
      q.where('l.is_qualified', true)
        .orWhereRaw("LOWER(COALESCE(l.status, '')) IN ('qualified', 'booked', 'converted', 'won')");
    })
    // is_qualified is sticky, so a lead later marked junk or non-engaged still
    // matches above. It is dropped here, before the limit, so junk never takes
    // an upload slot from an older real lead.
    .whereRaw(`LOWER(TRIM(COALESCE(l.status, ''))) NOT IN (${JUNK_LEAD_STATUSES.map(() => '?').join(', ')})`, JUNK_LEAD_STATUSES)
    .select(
      'l.id',
      'l.estimate_id',
      'l.customer_id',
      'l.first_contact_at',
      'l.first_contact_channel',
      'l.twilio_call_sid',
      'l.lead_type',
      'l.converted_at',
      'l.created_at',
      'l.status',
      'l.email',
      'l.phone',
      'l.first_name',
      'l.last_name',
      'l.city',
      'l.zip',
      'l.gclid',
      'l.wbraid',
      'l.gbraid',
      'l.fbclid',
      'l.fbc',
      'l.fbp',
      'c.email as customer_email',
      'c.phone as customer_phone',
      'c.first_name as customer_first_name',
      'c.last_name as customer_last_name',
      'c.city as customer_city',
      'c.state as customer_state',
      'c.zip as customer_zip',
      'ls.name as source_name',
      'ls.source_type',
      'ls.channel',
    )
    .orderByRaw(`${eventTimestampSql} DESC NULLS LAST`)
    .limit(cap);

  return applyMarketingConsent('qualified_lead', rows.map(mapLeadCandidate));
}

const VOIDED_INVOICE_STATUSES = ['void', 'refunded', 'canceled', 'cancelled'];
const VOIDED_INVOICE_LIST = VOIDED_INVOICE_STATUSES.map((s) => `'${s}'`).join(', ');

const HAS_VOIDED_INVOICE_SQL = `EXISTS (
  SELECT 1 FROM invoices iv
  WHERE iv.service_record_id = ea.service_record_id
    AND iv.status IN (${VOIDED_INVOICE_LIST})
) as has_voided_invoice`;

// First non-voided completed visit per estimate earns the Year-1 ACV upload;
// later visits on the same recurring estimate are skipped so ad platforms never
// double-count recurring renewals or bundled multi-service visits.
const IS_FIRST_ESTIMATE_ACTUAL_SQL = `NOT EXISTS (
  SELECT 1 FROM estimate_actuals ea_prev
  WHERE ea_prev.estimate_id = ea.estimate_id
    AND (
      ea_prev.service_date < ea.service_date
      OR (ea_prev.service_date = ea.service_date AND (
        ea_prev.created_at < ea.created_at
        OR (ea_prev.created_at = ea.created_at AND ea_prev.id < ea.id)
      ))
    )
    AND NOT (
      EXISTS (
        SELECT 1 FROM invoices iv_v
        WHERE iv_v.service_record_id = ea_prev.service_record_id
          AND iv_v.status IN (${VOIDED_INVOICE_LIST})
      )
      AND NOT EXISTS (
        SELECT 1 FROM invoices iv_a
        WHERE iv_a.service_record_id = ea_prev.service_record_id
          AND iv_a.status NOT IN (${VOIDED_INVOICE_LIST})
      )
    )
) as is_first_estimate_actual`;

function invoiceRollupSubquery() {
  const invoiceOrder = 'updated_at DESC NULLS LAST, created_at DESC NULLS LAST, id DESC';
  return db('invoices')
    .whereNotIn('status', VOIDED_INVOICE_STATUSES)
    .whereNotNull('service_record_id')
    .select(
      'service_record_id',
      db.raw(`(ARRAY_AGG(id ORDER BY ${invoiceOrder}))[1] as invoice_id`),
      db.raw(`(ARRAY_AGG(status ORDER BY ${invoiceOrder}))[1] as invoice_status`),
      db.raw(`(ARRAY_AGG(total ORDER BY ${invoiceOrder}))[1] as invoice_total`),
    )
    .groupBy('service_record_id')
    .as('inv');
}

async function collectCompletedJobCandidates({ since, endDate, limit = MAX_LIMIT } = {}) {
  const cap = Math.min(Math.max(parseInt(limit, 10) || MAX_LIMIT, 1), MAX_LIMIT);
  const invoiceRollup = invoiceRollupSubquery();
  // The limit counts jobs, then every lead joined to a picked job is read: a
  // limit over the joined rows could keep a job's ordinary lead and cut the
  // lead that marks it a test record (the dedupe excludes on ANY sibling).
  const jobIds = db('estimate_actuals as ea')
    .join('estimates as e', 'e.id', 'ea.estimate_id')
    .where('ea.service_date', '>=', since)
    .where('ea.service_date', '<', addDateStringDays(endDate, 1))
    .select('ea.id')
    .orderBy('ea.service_date', 'desc')
    .limit(cap);

  const rows = await db('estimate_actuals as ea')
    .join('estimates as e', 'e.id', 'ea.estimate_id')
    .leftJoin('service_records as sr', 'sr.id', 'ea.service_record_id')
    .leftJoin('scheduled_services as ss', 'ss.id', 'ea.scheduled_service_id')
    .leftJoin(invoiceRollup, 'inv.service_record_id', 'ea.service_record_id')
    .leftJoin('customers as c', 'c.id', 'ea.customer_id')
    .leftJoin('leads as l', function joinLeads() {
      // An operator-removed (soft-deleted) lead's contact/click IDs must not
      // feed offline-conversion uploads; the LEFT join keeps the job row.
      this.on(db.raw('l.deleted_at IS NULL'))
        .andOn(function eitherLink() {
          this.on('l.estimate_id', '=', 'e.id')
            .orOn(db.raw("e.estimate_data->>'lead_id' = l.id::text"));
        });
    })
    // The lead's own customer (it can differ from the job's): its current contact
    // joins the opt-out and test-record checks, archived or not.
    .leftJoin('customers as lc', 'lc.id', 'l.customer_id')
    .whereIn('ea.id', jobIds)
    .select(
      'ea.id',
      'ea.estimate_id',
      'ea.customer_id',
      'ea.service_record_id',
      'ea.scheduled_service_id',
      'ea.service_line',
      'ea.service_date',
      'ea.created_at',
      'ea.updated_at',
      'e.estimate_data',
      'e.annual_total as estimate_annual_total',
      'e.monthly_total as estimate_monthly_total',
      'e.accepted_service_mode as estimate_accepted_service_mode',
      'e.show_one_time_option as estimate_show_one_time_option',
      db.raw(HAS_VOIDED_INVOICE_SQL),
      db.raw(IS_FIRST_ESTIMATE_ACTUAL_SQL),
      'l.id as lead_id',
      'l.customer_id as lead_customer_id',
      'lc.email as lead_customer_email',
      'lc.phone as lead_customer_phone',
      'lc.first_name as lead_customer_first_name',
      'lc.last_name as lead_customer_last_name',
      'l.email as lead_email',
      'l.phone as lead_phone',
      'l.first_name as lead_first_name',
      'l.last_name as lead_last_name',
      'l.city as lead_city',
      'l.zip as lead_zip',
      'l.gclid',
      'l.wbraid',
      'l.gbraid',
      'l.fbclid',
      'l.fbc',
      'l.fbp',
      'c.email as customer_email',
      'c.phone as customer_phone',
      'c.first_name as customer_first_name',
      'c.last_name as customer_last_name',
      'c.city as customer_city',
      'c.state as customer_state',
      'c.zip as customer_zip',
      'inv.invoice_id',
      'inv.invoice_total',
      'inv.invoice_status',
      'sr.ended_at as service_ended_at',
      'ss.completed_at as scheduled_completed_at',
      'sr.created_at as service_created_at',
    )
    .orderBy('ea.service_date', 'desc');

  // Consent must run BEFORE this dedupe (see the invariant on collectCandidates).
  return dedupeCandidatesByTransaction(
    await applyMarketingConsent('completed_job_revenue', rows.map(mapCompletedJobCandidate))
  );
}

// `family` = each start id with every customer an active merge joined to it, in
// either direction (customer_merge_journal keeps the retired id). An undone
// merge joins nothing, and nor does a lead moved between two live customers.
const MERGE_FAMILY_CTE = `
  WITH RECURSIVE family(start_id, id) AS (
    SELECT x, x FROM unnest(?::uuid[]) AS x
    UNION
    SELECT f.start_id, CASE WHEN j.loser_customer_id = f.id THEN j.winner_customer_id ELSE j.loser_customer_id END
    FROM family f
    JOIN customer_merge_journal j ON f.id IN (j.loser_customer_id, j.winner_customer_id) AND j.undone_at IS NULL
  )`;

// Each customer id with the id, name, email and phone of every customer in its
// merge family: each one's CURRENT row, and each retired one's as the merge
// left it (loser_snapshot: the merge clears them from the retired row). The
// person's opt-out, or a test record's mark, may sit on any of them. The
// current rows also cover a merge that commits after the run read its
// candidates: a candidate that still names the retired customer reaches the
// survivor's current contact here.
async function mergeFamilyContacts(customerIds) {
  const ids = [...new Set(customerIds.filter(Boolean).map(String))];
  const contacts = new Map(ids.map((id) => [id, []]));
  if (!ids.length) return contacts;
  const { rows } = await db.raw(`${MERGE_FAMILY_CTE}
    SELECT f.start_id, j.loser_customer_id AS customer_id, j.loser_snapshot->>'first_name' AS first_name,
      j.loser_snapshot->>'last_name' AS last_name, j.loser_snapshot->>'email' AS email, j.loser_snapshot->>'phone' AS phone
    FROM family f JOIN customer_merge_journal j ON j.loser_customer_id = f.id AND j.undone_at IS NULL
    UNION ALL
    SELECT f.start_id, c.id, c.first_name, c.last_name, c.email, c.phone
    FROM family f JOIN customers c ON c.id = f.id`, [ids]);
  for (const r of rows) {
    contacts.get(String(r.start_id)).push({
      customerId: String(r.customer_id), firstName: r.first_name, lastName: r.last_name, email: r.email || null, phone: r.phone || null,
    });
  }
  return contacts;
}

// Consent-clean conversion candidates before either lane (Google Data Manager
// or Meta CAPI — both build their events from these candidates) hashes any
// identifier. A marketing opt-out means the person's CRM identifiers
// (email/phone) never upload to an ad platform. The conversion itself can
// still measure through the platform's OWN click identifier (gclid / wbraid /
// gbraid / fbc / fbp / fbclid) — that came from the ad-click session, not our
// CRM, so keeping it costs no privacy. Candidates left with no match key at
// all are skipped downstream as 'consent_suppressed'. wrong_number phones
// belong to a STRANGER and are stripped unconditionally (the person's email
// remains usable — mirrors the audience lanes).
//
// Fail-closed: a suppression-load error propagates and aborts the whole
// upload run (retried next cron) rather than uploading an unverified set.
async function applyMarketingConsent(conversionType, candidates) {
  if (!Array.isArray(candidates) || candidates.length === 0) return candidates || [];
  const sup = await loadMarketingSuppression();
  const family = await mergeFamilyContacts(candidates.flatMap((c) => [c.customerId, c.leadCustomerId]));
  const familyOf = (candidate) => [family.get(String(candidate.customerId)), family.get(String(candidate.leadCustomerId))]
    .filter(Array.isArray).flat();
  let suppressed = 0;
  let strippedPhones = 0;
  // Person-level check: the collapsed email/phone pick PLUS every linked
  // identifier the mapper carried (consentIdentifiers) — an opt-out on the
  // customer's current email opts the person out even when a stale lead
  // email won the collapsed pick. suppressionIdentifiers (a completed job's
  // estimate-lead customer) and the merge family's contacts (of the
  // candidate's customer and of that estimate-lead customer: every family
  // customer's current contact and every contact a merge cleared) count here
  // only: never promoted below, never uploaded.
  const personSuppressed = (candidate) => sup.isSuppressed(candidate)
    || [candidate.consentIdentifiers, candidate.suppressionIdentifiers, familyOf(candidate)]
      .some((ids) => Array.isArray(ids) && ids.some((id) => sup.isSuppressed(id)));
  // ...and the opt-out propagates across TRANSACTION SIBLINGS: duplicate join
  // rows of one transaction are the same person seen through different links
  // (lead vs customer). If ANY sibling matches an opt-out, every sibling's
  // CRM identifiers must strip — otherwise a sibling carrying different
  // stale contact data (absent from the suppression lists) survives, wins
  // the dedupe on its intact PII score, and uploads that person's PII.
  const flags = candidates.map(personSuppressed);
  const suppressedTransactions = new Set();
  candidates.forEach((candidate, i) => {
    if (flags[i] && candidate.transactionId) suppressedTransactions.add(candidate.transactionId);
  });
  const cleaned = candidates.map((candidate, i) => {
    if (flags[i] || (candidate.transactionId && suppressedTransactions.has(candidate.transactionId))) {
      suppressed += 1;
      // Name/ZIP/city/state/external_id identify the same person, so they go
      // with email/phone — an opted-out person is never matchable through them.
      return {
        ...candidate, email: null, phone: null, ...matchFields.nullIdentityFields(), consentSuppressed: true,
      };
    }
    const ph = consentNormPhone(candidate.phone);
    if (ph && sup.invalidPhones.has(ph)) {
      strippedPhones += 1;
      // The invalid number reaches a STRANGER — but a different clean linked
      // phone (e.g. the customer's, when the lead's was the wrong number)
      // still identifies this person, so promote the first clean alternative
      // instead of dropping match coverage. Person-level opt-out was ruled
      // out above, so every linked identifier here is consent-clean.
      let promoted = null;
      for (const id of candidate.consentIdentifiers || []) {
        const altPh = consentNormPhone(id.phone);
        if (altPh && altPh !== ph && !sup.invalidPhones.has(altPh)) { promoted = id.phone; break; }
      }
      // The phone changed, so the name/address must be re-picked for the
      // contact actually uploaded (a promoted account-holder phone must not
      // ride with a different caller's name). A wrong number never shows that
      // two sources are one person, so it is blanked in the sources too.
      const usable = (src) => (sup.invalidPhones.has(consentNormPhone(src.phone)) ? { ...src, phone: null } : src);
      const reIdentity = Array.isArray(candidate.identitySources)
        ? matchFields.identityForContact({ email: candidate.email, phone: promoted }, ...candidate.identitySources.map(usable))
        : {};
      return { ...candidate, phone: promoted, ...reIdentity };
    }
    return candidate;
  })
    // Raw sources never leave this step. A candidate whose merge family holds a
    // test record (a family customer's current row, or a retired one's id and
    // cleared contact, which survive only in the journal) is a test record too.
    .map(({ identitySources, suppressionIdentifiers, ...rest }) => (
      familyOf(rest).some((r) => isInternalTestContact(r)) ? { ...rest, internalTest: true } : rest));
  if (suppressed || strippedPhones) {
    logger.info(`[ad-consent] ${conversionType} conversions: stripped identifiers from ${suppressed} opted-out contacts, ${strippedPhones} invalid phones`);
  }
  return cleaned;
}

// INVARIANT: consent stripping runs before EVERY dedupeCandidatesByTransaction
// call, which is why applyMarketingConsent lives inside each collector (the
// completed-job collector dedupes internally before capping). The dedupe picks
// the duplicate with the richest match keys — scored on PRE-consent keys, an
// opted-out email/phone row can beat a sibling that carries only a click ID,
// then get stripped to nothing and skipped, silently discarding the
// click-ID-only fallback that sibling could still have measured with.
// Stripping first makes the scorer choose among post-consent keys, so that
// fallback actually survives. A new collector (or a new dedupe site) must
// keep this ordering.
async function collectCandidates(conversionType, options = {}) {
  if (conversionType === 'qualified_lead') {
    return dedupeCandidatesByTransaction(await collectQualifiedLeadCandidates(options));
  }
  if (conversionType === 'completed_job_revenue') {
    return dedupeCandidatesByTransaction(await collectCompletedJobCandidates(options));
  }
  throw new Error(`Unsupported conversion type: ${conversionType}`);
}

function priorUploadSkipReason(prior) {
  if (!prior) return null;
  if (prior.status === LIVE_UPLOAD_SENT_STATUS) return 'already_sent';
  if (prior.status === LIVE_UPLOAD_PENDING_STATUS) return 'upload_pending';
  // PARTIAL_SUCCESS returns only aggregate error counts — we can't tell which
  // transactions in the batch failed, so re-uploading would duplicate the ones
  // that succeeded. Treat it as terminal (skip) and surface error_message for
  // manual review rather than blindly retrying the whole batch.
  if (prior.status === 'partial_success') return 'partial_success';
  return null;
}

function summarizeCandidates(candidates, existingByTransaction = new Map()) {
  const counts = {
    total: candidates.length,
    eligible: 0,
    alreadySent: 0,
    pending: 0,
    callOriginatedLead: 0,
    missingMatchKeys: 0,
    missingConversionValue: 0,
    missingEventTimestamp: 0,
    consentSuppressed: 0,
    internalTest: 0,
    recurringRepeatVisit: 0,
    skipped: 0,
  };
  const rows = candidates.map((candidate) => {
    const reason = skipReason(candidate);
    const existing = existingByTransaction.get(candidate.transactionId);
    const priorReason = priorUploadSkipReason(existing);
    if (priorReason === 'already_sent') counts.alreadySent += 1;
    if (priorReason === 'upload_pending') counts.pending += 1;
    if (reason === 'call_originated_lead') counts.callOriginatedLead += 1;
    if (reason === 'consent_suppressed') counts.consentSuppressed += 1;
    if (reason === 'missing_match_keys') counts.missingMatchKeys += 1;
    if (reason === 'missing_conversion_value') counts.missingConversionValue += 1;
    if (reason === 'missing_event_timestamp') counts.missingEventTimestamp += 1;
    if (reason === 'internal_test') counts.internalTest += 1;
    if (reason === 'recurring_repeat_visit') counts.recurringRepeatVisit += 1;
    if (!reason && !priorReason) counts.eligible += 1;
    if (reason || priorReason) counts.skipped += 1;
    return {
      transactionId: candidate.transactionId,
      conversionType: candidate.conversionType,
      eventTimestamp: candidate.eventTimestamp,
      conversionValue: candidate.conversionValue,
      skipReason: priorReason || reason,
      matchKeys: matchKeys(candidate),
      source: {
        leadId: candidate.leadId,
        estimateId: candidate.estimateId,
        customerId: candidate.customerId,
        invoiceId: candidate.invoiceId,
        serviceRecordId: candidate.serviceRecordId,
      },
    };
  });
  return { counts, rows };
}

async function existingUploads(conversionType, transactionIds) {
  if (!transactionIds.length) return new Map();
  const rows = await db('google_ads_conversion_uploads')
    .where({ conversion_type: conversionType })
    .whereIn('transaction_id', transactionIds)
    .select('transaction_id', 'status', 'request_id', 'updated_at');
  return new Map(rows.map((row) => [row.transaction_id, row]));
}

async function buildReadiness({ periodDays = 30, limit = MAX_LIMIT } = {}) {
  const range = dateRange(periodDays);
  const warnings = [];
  const conversions = {};

  for (const conversionType of Object.keys(CONVERSIONS)) {
    const config = configurationFor(conversionType);
    try {
      const candidates = await collectCandidates(conversionType, { ...range, limit });
      const existing = await existingUploads(conversionType, candidates.map((c) => c.transactionId));
      const summary = summarizeCandidates(candidates, existing);
      conversions[conversionType] = {
        ...config,
        label: CONVERSIONS[conversionType].label,
        candidates: summary.counts,
        preview: summary.rows.slice(0, 10),
      };
    } catch (err) {
      warnings.push({ source: conversionType, message: err.message });
      conversions[conversionType] = {
        ...config,
        label: CONVERSIONS[conversionType].label,
        candidates: null,
        preview: [],
        error: err.message,
      };
    }
  }

  return {
    period: range,
    endpoint: 'Data Manager API events:ingest',
    validateOnlyDefault: boolEnv('GOOGLE_DATA_MANAGER_VALIDATE_ONLY', true),
    liveUploadsAllowed: boolEnv('GOOGLE_DATA_MANAGER_ALLOW_UPLOADS', false),
    conversions,
    warnings,
  };
}

function buildIngestRequest({ conversionType, candidates, validateOnly }) {
  const destination = destinationFor(conversionType);
  if (!destination) {
    throw new Error(`Data Manager destination is not configured for ${conversionType}`);
  }
  const events = candidates.map(buildEvent);
  return {
    destinations: [destination],
    events,
    validateOnly,
    encoding: 'HEX',
  };
}

async function sendIngestRequest(payload, { fetchImpl = global.fetch, accessToken } = {}) {
  if (!fetchImpl) throw new Error('fetch is not available');
  const token = accessToken || await getAccessToken();
  const response = await fetchImpl(INGEST_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const message = data?.error?.message || data?.error || `${response.status} ${response.statusText}`;
    const err = new Error(message);
    err.status = response.status;
    err.response = data;
    throw err;
  }
  return data;
}

async function upsertUploadLog(candidate, {
  status,
  validateOnly,
  requestId = null,
  errorMessage = null,
  event,
  attemptedAt = new Date().toISOString(),
}) {
  const summary = redactedEventSummary(candidate, event || buildEvent(candidate));
  if (!validateOnly) {
    summary.liveAttemptedAt = attemptedAt;
  }
  const row = {
    conversion_type: candidate.conversionType,
    transaction_id: candidate.transactionId,
    event_name: candidate.eventName,
    event_timestamp: candidate.eventTimestamp,
    conversion_value: candidate.conversionValue,
    currency: candidate.currency || DEFAULT_CURRENCY,
    source_table: candidate.sourceTable || CONVERSIONS[candidate.conversionType]?.sourceTable || null,
    source_id: candidate.sourceId || null,
    lead_id: candidate.leadId || null,
    estimate_id: candidate.estimateId || null,
    customer_id: candidate.customerId || null,
    invoice_id: candidate.invoiceId || null,
    service_record_id: candidate.serviceRecordId || null,
    scheduled_service_id: candidate.scheduledServiceId || null,
    status,
    validate_only: !!validateOnly,
    request_id: requestId,
    error_message: errorMessage,
    match_keys: JSON.stringify(summary.matchKeys),
    payload_summary: JSON.stringify(summary),
    sent_at: status === 'sent' || status === 'validated' ? db.fn.now() : null,
    updated_at: db.fn.now(),
  };

  await db('google_ads_conversion_uploads')
    .insert({ ...row, created_at: db.fn.now() })
    .onConflict(['conversion_type', 'transaction_id'])
    .merge(row);
}

function uploadLogStatusForIngest(effectiveValidateOnly) {
  return effectiveValidateOnly ? 'validated' : LIVE_UPLOAD_PENDING_STATUS;
}

function uploadValidateOnly(requestedValidateOnly) {
  const forceValidateOnly = boolEnv('GOOGLE_DATA_MANAGER_VALIDATE_ONLY', true);
  const liveUploadsAllowed = boolEnv('GOOGLE_DATA_MANAGER_ALLOW_UPLOADS', false);
  if (forceValidateOnly || !liveUploadsAllowed) return true;
  return requestedValidateOnly !== false;
}

// Public entry point. Wraps the upload in a Postgres advisory lock keyed by
// conversion type so the daily cron AND the admin /data-manager/upload endpoint
// (and overlapping instances) can't both read the upload log before either
// writes it and send the same transaction IDs twice. Non-blocking: a concurrent
// caller is skipped (the holder's sweep covers the same candidates).
async function uploadConversions(opts = {}) {
  const conversionType = opts.conversionType || 'completed_job_revenue';
  if (!CONVERSIONS[conversionType]) throw new Error(`Unsupported conversion type: ${conversionType}`);
  return runExclusive(`data-manager-upload:${conversionType}`, () => uploadConversionsLocked({ ...opts, conversionType }));
}

async function uploadConversionsLocked({
  conversionType = 'completed_job_revenue',
  periodDays = 30,
  limit = 100,
  validateOnly = true,
  force = false,
  fetchImpl,
  accessToken,
} = {}) {
  if (!CONVERSIONS[conversionType]) throw new Error(`Unsupported conversion type: ${conversionType}`);
  const range = dateRange(periodDays);
  const cappedLimit = Math.min(Math.max(parseInt(limit, 10) || 100, 1), MAX_EVENTS_PER_REQUEST, MAX_LIMIT);
  const effectiveValidateOnly = uploadValidateOnly(validateOnly);
  const config = configurationFor(conversionType);
  const candidates = dedupeCandidatesByTransaction(
    await collectCandidates(conversionType, { ...range, limit: cappedLimit })
  );
  const existing = await existingUploads(conversionType, candidates.map((c) => c.transactionId));
  const skipped = [];
  const uploadable = [];

  for (const candidate of candidates) {
    const reason = skipReason(candidate);
    const prior = existing.get(candidate.transactionId);
    const priorReason = priorUploadSkipReason(prior);
    if (reason) {
      skipped.push({ transactionId: candidate.transactionId, reason });
      continue;
    }
    if (!force && priorReason) {
      skipped.push({ transactionId: candidate.transactionId, reason: priorReason });
      continue;
    }
    uploadable.push(candidate);
  }

  if (!config.configured) {
    return {
      synced: false,
      configured: false,
      conversionType,
      period: range,
      config,
      candidates: candidates.length,
      uploadable: uploadable.length,
      skipped,
      error: `Data Manager is missing required config: ${config.missing.join(', ')}`,
    };
  }

  if (!uploadable.length) {
    return {
      synced: true,
      configured: true,
      conversionType,
      period: range,
      validateOnly: effectiveValidateOnly,
      requestId: null,
      sent: 0,
      candidates: candidates.length,
      skipped,
    };
  }

  const request = buildIngestRequest({ conversionType, candidates: uploadable, validateOnly: effectiveValidateOnly });
  const eventPairs = uploadable.map((candidate, index) => ({ candidate, event: request.events[index] }));

  try {
    const response = await sendIngestRequest(request, { fetchImpl, accessToken });
    const status = uploadLogStatusForIngest(effectiveValidateOnly);
    await Promise.all(eventPairs.map(({ candidate, event }) => (
      upsertUploadLog(candidate, {
        status,
        validateOnly: effectiveValidateOnly,
        requestId: response.requestId || null,
        event,
      })
    )));
    return {
      synced: true,
      configured: true,
      conversionType,
      period: range,
      validateOnly: effectiveValidateOnly,
      forcedValidateOnly: effectiveValidateOnly && validateOnly === false,
      requestId: response.requestId || null,
      sent: effectiveValidateOnly ? uploadable.length : 0,
      accepted: uploadable.length,
      pending: effectiveValidateOnly ? 0 : uploadable.length,
      candidates: candidates.length,
      skipped,
      preview: eventPairs.slice(0, 5).map(({ candidate, event }) => redactedEventSummary(candidate, event)),
    };
  } catch (err) {
    logger.error('[data-manager] upload failed', { conversionType, error: err.message });
    await Promise.all(eventPairs.map(({ candidate, event }) => (
      upsertUploadLog(candidate, {
        status: 'failed',
        validateOnly: effectiveValidateOnly,
        errorMessage: err.message,
        event,
      }).catch((logErr) => logger.warn('[data-manager] failed upload log write failed', { error: logErr.message }))
    )));
    return {
      synced: false,
      configured: true,
      conversionType,
      period: range,
      validateOnly: effectiveValidateOnly,
      sent: 0,
      candidates: candidates.length,
      uploadable: uploadable.length,
      skipped,
      error: err.message,
      response: err.response || null,
    };
  }
}

function dataManagerRequestStatuses(data) {
  return (data?.requestStatusPerDestination || [])
    .map((item) => String(item?.requestStatus || '').toUpperCase())
    .filter(Boolean);
}

function uploadStatusFromRequestStatus(data) {
  const statuses = dataManagerRequestStatuses(data);
  if (!statuses.length) return LIVE_UPLOAD_PENDING_STATUS;
  if (statuses.some((status) => status === 'PROCESSING' || status === 'REQUEST_STATUS_UNKNOWN')) {
    return LIVE_UPLOAD_PENDING_STATUS;
  }
  if (statuses.some((status) => status === 'FAILED')) return 'failed';
  if (statuses.some((status) => status === 'PARTIAL_SUCCESS')) return 'partial_success';
  if (statuses.every((status) => status === 'SUCCESS')) return LIVE_UPLOAD_SENT_STATUS;
  return LIVE_UPLOAD_PENDING_STATUS;
}

function requestStatusMessage(data) {
  const details = (data?.requestStatusPerDestination || []).map((destinationStatus) => ({
    requestStatus: destinationStatus.requestStatus || null,
    errorInfo: destinationStatus.errorInfo || null,
    warningInfo: destinationStatus.warningInfo || null,
  }));
  if (!details.some((detail) => detail.errorInfo || detail.warningInfo)) return null;
  return JSON.stringify(details).slice(0, 4000);
}

async function updateUploadLogsForRequestStatus(requestId, data) {
  const status = uploadStatusFromRequestStatus(data);
  const patch = {
    status,
    error_message: ['failed', 'partial_success'].includes(status) ? requestStatusMessage(data) : null,
    updated_at: db.fn.now(),
  };
  if (status === LIVE_UPLOAD_SENT_STATUS) {
    patch.sent_at = db.fn.now();
  } else if (status === 'failed' || status === 'partial_success') {
    patch.sent_at = null;
  }

  const updated = await db('google_ads_conversion_uploads')
    .where({ request_id: requestId })
    .andWhere('validate_only', false)
    .update(patch);

  return { status, updated };
}

async function retrieveRequestStatus(requestId, { fetchImpl = global.fetch, accessToken } = {}) {
  if (!requestId) throw new Error('requestId is required');
  const token = accessToken || await getAccessToken();
  const url = `${REQUEST_STATUS_URL}?requestId=${encodeURIComponent(requestId)}`;
  const response = await fetchImpl(url, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const message = data?.error?.message || data?.error || `${response.status} ${response.statusText}`;
    const err = new Error(message);
    err.status = response.status;
    err.response = data;
    throw err;
  }
  const uploadStatus = await updateUploadLogsForRequestStatus(requestId, data);
  return { ...data, uploadStatus: uploadStatus.status, uploadsUpdated: uploadStatus.updated };
}

/**
 * Resolve still-pending live upload requests by polling Data Manager request
 * status and updating the upload log. Without this, a request that later fails or
 * partially succeeds stays 'pending' forever (and future scans skip its
 * transactions as upload_pending) — so the automated cron would never retry it.
 * Reconciling flips failed/partial rows out of 'pending', making them retryable
 * on the next upload run, and confirms successes.
 */
async function reconcilePendingRequests({ limit = 100 } = {}) {
  const rows = await db('google_ads_conversion_uploads')
    .where({ status: LIVE_UPLOAD_PENDING_STATUS, validate_only: false })
    .whereNotNull('request_id')
    .distinct('request_id')
    .limit(Math.min(Math.max(parseInt(limit, 10) || 100, 1), 500));

  const results = [];
  for (const row of rows) {
    const requestId = row.request_id;
    if (!requestId) continue;
    try {
      const r = await retrieveRequestStatus(requestId);
      results.push({ requestId, status: r.uploadStatus, updated: r.uploadsUpdated });
    } catch (err) {
      logger.warn('[data-manager] reconcile failed', { requestId, error: err.message });
      results.push({ requestId, error: err.message });
    }
  }
  return results;
}

module.exports = {
  buildReadiness,
  uploadConversions,
  retrieveRequestStatus,
  reconcilePendingRequests,
  _private: {
    adIdentifiers,
    buildEvent,
    buildIngestRequest,
    applyMarketingConsent,
    collectCandidates,
    candidateHasClickId,
    candidateHasUserData,
    cleanNumericId,
    configurationFor,
    dedupeCandidatesByTransaction,
    destinationFor,
    exclusionReason,
    mergeFamilyContacts,
    JUNK_LEAD_STATUSES,
    googleAddressParts,
    hashedUserData,
    isCallOriginatedLead,
    mapCompletedJobCandidate,
    mapLeadCandidate,
    matchKeys,
    normalizeEmail,
    normalizePhone,
    redactedEventSummary,
    sha256Hex,
    skipReason,
    summarizeCandidates,
    toRfc3339,
    updateUploadLogsForRequestStatus,
    uploadLogStatusForIngest,
    uploadStatusFromRequestStatus,
    uploadValidateOnly,
    upsertUploadLog,
  },
};
