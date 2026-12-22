/**
 * Shared lead-intake persistence & normalization service extracted from
 * routes/lead-webhook.js so public web-form intake and tech walk-up intake
 * share one phone normalizer, one existing-customer lookup, one new-lead
 * customer creation path, and one walk-up attribution resolver.
 */
const db = require('../models/db');
const PipelineManager = require('./pipeline-manager');
const { createDefaultCustomerRows } = require('./customer-default-rows');
const { resolveLocationFromCandidates, isOfficeCity } = require('../config/locations');
const logger = require('./logger');
const { quizName } = require('./lead-quiz');
const { etDateString } = require('../utils/datetime-et');
const { isValidNanpNumber } = require('../utils/phone');
const { inferredLeadZipCity } = require('./lead-service-area-guard');
const { printSourceByKey } = require('./print-lead-sources');

const WALKUP_TECH_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const WALKUP_PRESERVE_NON_PRINT_SOURCES = new Set([
  'google_ads', 'facebook', 'google_business',
]);

// Pipeline stages a row holds before it is a customer (the stageMap in
// services/pipeline-manager.js). Any other stage, or none, is a customer.
const LEAD_PIPELINE_STAGES = ['new_lead', 'contacted', 'estimate_sent', 'estimate_viewed', 'follow_up', 'lost'];
// The intake states our lead text opens; lead-intake.js answers the lead's
// next text from them.
const OPEN_INTAKE_STATUSES = ['awaiting_service', 'awaiting_address'];

const REFERRAL_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function generateLeadReferralCode() {
  return 'WAVES-' + Array.from({ length: 4 }, () => REFERRAL_ALPHABET[Math.floor(Math.random() * 32)]).join('');
}

function classifyExplicitIntlDigits(intlDigits) {
  const phoneFormatted = `+${intlDigits}`;
  const isUsNanp = /^1\d{10}$/.test(intlDigits);
  return {
    phoneFormatted,
    isSmsEligible: isUsNanp && isValidNanpNumber(phoneFormatted),
    isInternational: !isUsNanp,
  };
}

function classifyNanpPhone(phoneFormatted) {
  return {
    phoneFormatted,
    isSmsEligible: isValidNanpNumber(phoneFormatted),
    isInternational: false,
  };
}

// Normalize a website/walk-up lead phone without blindly forcing non-US numbers
// into "+1". Overseas vacation-home owners submit numbers in "+44 7700 900123",
// "0044 7700 900123", "44 7700 900123", or trunk-zero ("07700 900123") form.
// Taking the last 10 digits and prepending "+1" turns those into impossible US
// numbers that fail Twilio with 21211. Store them cleanly, accept the lead,
// and set isSmsEligible=false so US 10DLC automation skips SMS and falls back
// to email + admin alert.
function normalizeLeadWebhookPhone(rawValue) {
  const trimmed = String(rawValue || '').trim();
  const digits = trimmed.replace(/\D/g, '');
  if (!digits) return null;

  if (trimmed.startsWith('+')) {
    return /^\d{8,15}$/.test(digits) ? classifyExplicitIntlDigits(digits) : null;
  }
  if (trimmed.startsWith('00') && /^00[1-9]\d{7,14}$/.test(digits)) {
    return classifyExplicitIntlDigits(digits.slice(2));
  }
  if (/^[1-9]\d{9}$/.test(digits)) return classifyNanpPhone(`+1${digits}`);
  if (/^1\d{10}$/.test(digits)) return classifyNanpPhone(`+${digits}`);
  if (!/^\d{10,15}$/.test(digits)) return null;
  if (/^[2-9]\d{10,14}$/.test(digits)) {
    return { phoneFormatted: `+${digits}`, isSmsEligible: false, isInternational: true };
  }
  return { phoneFormatted: digits, isSmsEligible: false, isInternational: digits[0] === '0' };
}

function buildSmsUnavailableNote({ isSmsEligible, isInternational, email }) {
  if (isSmsEligible) return null;
  const reason = isInternational ? 'Non-US phone (SMS skipped)' : 'Invalid US phone for SMS (SMS skipped)';
  const action = email ? 'follow up by email on lead record' : 'check phone on lead record';
  return `${reason} — ${action}`;
}

function formatSmsUnavailableSentence(note) {
  return note ? ` ${note}.` : '';
}

function normalizeWalkupTechId(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return WALKUP_TECH_UUID_RE.test(trimmed) ? trimmed.toLowerCase() : null;
}

// Isolate best-effort lookups inside a savepoint when running on a caller's
// transaction so a query error never aborts the outer Postgres transaction.
async function runOptionalLookup(database, queryFn) {
  if (database !== db && typeof database.transaction === 'function') {
    return database.transaction((sp) => queryFn(sp));
  }
  return queryFn(database);
}

async function resolveWalkupTech(techId, { database = db } = {}) {
  if (!techId) return null;
  try {
    const row = await runOptionalLookup(database, (conn) => conn('technicians')
      .where({ id: techId, active: true })
      .first('id', 'name', 'role'));
    return row ? { id: row.id, name: row.name, role: row.role } : null;
  } catch (err) {
    logger.warn(`[lead-webhook] walkup tech lookup failed: ${err.message}`);
    return null;
  }
}

// The technician behind a form: the one whose code was scanned, else, on the walk-up page only, the one whose phone
// texted this number the link. A scanned code always wins, also an unreadable one, one of someone who left, or an office
// login's, which names nobody (the form then only says it came from a QR).
async function resolveFormTech({ walkupCode, walkupTechId, formSource, utmMedium, rawPhone }, { database = db, receivedAt } = {}) {
  if (walkupCode) return resolveWalkupTech(walkupTechId, { database });
  if (formSource !== 'astro-walkup' || utmMedium === 'qr') return null;
  return require('./walkup-link-text').technicianOfLinkText(normalizeLeadWebhookPhone(rawPhone)?.phoneFormatted, { database, receivedAt });
}

async function resolveWalkupLeadSourceId({ walkupTech, utmSource, leadSource, fallbackId, database = db }) {
  const isWalkup = Boolean(walkupTech) || String(utmSource || '').trim().toLowerCase() === 'tech_walkup';
  const sourceKey = leadSource?.source;
  const preserveExisting = WALKUP_PRESERVE_NON_PRINT_SOURCES.has(sourceKey) || Boolean(printSourceByKey(sourceKey));
  if (!isWalkup || preserveExisting) return fallbackId;
  try {
    const row = await runOptionalLookup(database, (conn) => conn('lead_sources')
      .where({ channel: 'field_observation', is_active: true })
      .first('id'));
    return row?.id || fallbackId;
  } catch (err) {
    logger.warn(`[lead-webhook] walkup lead source lookup failed: ${err.message}`);
    return fallbackId;
  }
}

function walkupBellSource({ walkupTech, quiz, leadSource }) {
  const qName = quizName(quiz);
  if (qName) return qName;
  if (walkupTech) {
    const first = String(walkupTech.name || '').trim().split(/\s+/)[0] || 'tech';
    return `${walkupTech.via === 'text' ? 'Texted quote link' : 'Walk-up QR'} (${first})`;
  }
  return leadSource.detail || leadSource.source;
}

// Order: parsed city → a *routable* source area → ZIP city → raw area. A
// non-city source area ("SW Florida" for the brand-wide lawn domain, or
// arbitrary Google Ads utm_content) must lose to the ZIP city — storing it
// would mislabel the city and break downstream city-based routing.
function resolveLeadCityAndLocation({ normalizedAddress = {}, leadSource = {} }) {
  const zipCity = inferredLeadZipCity(normalizedAddress.zip);
  const resolvedCity = normalizedAddress.city
    || (isOfficeCity(leadSource.area) ? leadSource.area : '')
    || zipCity
    || leadSource.area
    || '';
  // Resolve the office from the best routable signal: the structured city,
  // then the source area, then the ZIP-derived city — skipping any that
  // aren't a known office city. Falls back to the Bradenton default.
  const location = resolveLocationFromCandidates([normalizedAddress.city, leadSource.area, zipCity]);
  return { zipCity, resolvedCity, location };
}

// Archived (soft-deleted) rows keep their phone, so they must not match: an
// archived customer's submission has to take the new-lead path instead of
// writing onto a row no admin list shows. Same filter as findAccountByContact
// and attachOpenCallLeadByPhone.
function findExistingCustomerByPhone(phoneFormatted, { database = db, forUpdate = false } = {}) {
  const query = database('customers').where({ phone: phoneFormatted }).whereNull('deleted_at');
  if (forUpdate) query.forUpdate();
  return query.first();
}

// Owner 2026-10-24, "A: both parts": a form whose phone matches a row that is
// still a lead comes from that same lead, whose texts still answer our lead
// text.
function isRepeatFormFromLead(existing) {
  return LEAD_PIPELINE_STAGES.includes(existing?.pipeline_stage);
}

// Updates for an EXISTING customers row matched by the public lead webhook.
// The match is by submitted phone alone from an unauthenticated form — NO
// proven identity — so contact and location fields (email, address lines,
// city/state/zip) are never backfilled here: anyone who knows a customer's
// phone could otherwise point that customer's email at their own inbox and
// receive invoices, pay links and reports. Only attribution / last-contact /
// intake-status fields land. Existing customers return before the leads
// insert, so the submitted contact details reach staff via the 'Form
// submission (existing customer)' interaction note's metadata instead.
// Same rule as /public/quote/calculate.
function buildExistingCustomerLeadUpdates({ existing, leadSource }) {
  const updates = { last_contact_date: new Date(), last_contact_type: 'form_submission' };
  if (!existing.lead_source) updates.lead_source = leadSource.source;
  if (!existing.lead_source_detail) updates.lead_source_detail = leadSource.detail;
  // A repeat form from a lead keeps an open intake state: clearing it dropped
  // the lead's next CALL / TEXT note and its draft quote (2026-10-15: a lead
  // sent the form again 29 s before replying TEXT).
  const keepsIntake = isRepeatFormFromLead(existing) && OPEN_INTAKE_STATUSES.includes(existing.lead_intake_status);
  if (existing.lead_intake_status && !keepsIntake) updates.lead_intake_status = null;
  return updates;
}

function nullableString(value) {
  return value || null;
}

function serializeJsonField(value) {
  return typeof value === 'string' ? value : JSON.stringify(value || {});
}

function buildNewLeadCustomerRow(params, account, now) {
  const leadSource = params.leadSource || {};
  return {
    account_id: account.accountId,
    is_primary_profile: !account.existingCustomer,
    profile_label: account.existingCustomer ? 'Additional property' : 'Primary',
    first_name: params.firstName,
    last_name: params.lastName,
    phone: params.phoneFormatted,
    email: nullableString(params.email),
    address_line1: params.addressLine1 || '',
    address_line2: nullableString(params.addressLine2),
    city: params.city || '',
    state: params.state || 'FL',
    zip: params.zip || '',
    referral_code: generateLeadReferralCode(),
    lead_source: nullableString(leadSource.source),
    lead_source_detail: nullableString(leadSource.detail),
    lead_source_channel: nullableString(leadSource.channel),
    lead_source_area: nullableString(leadSource.area),
    utm_data: serializeJsonField(params.utmData),
    landing_page_url: nullableString(params.landingPageUrl),
    form_id: nullableString(params.formId),
    nearest_location_id: params.locationId ?? null,
    pipeline_stage: 'new_lead',
    pipeline_stage_changed_at: now,
    last_contact_date: now,
    last_contact_type: params.lastContactType || 'form_submission',
    member_since: etDateString(),
    waveguard_tier: null,
  };
}

/**
 * Create a new customer row at pipeline_stage='new_lead' with its account link,
 * default customer rows, optional interaction note, and lead_created pipeline
 * event. Accepts an optional knex transaction via `database`.
 */
async function createLeadCustomer(params) {
  const {
    database = db,
    firstName,
    lastName,
    phoneFormatted,
    email = null,
    interactionNote = null,
    runPipelineEvent = true,
  } = params;
  // Account layer: attach-or-create so the new lead profile is
  // login-complete (portal refresh sessions FK customer_accounts).
  // Lazy require: admin-customers is a route module (load-cycle risk).
  const { ensureCustomerAccount } = require('../routes/admin-customers');
  const account = await ensureCustomerAccount(database, {
    firstName,
    lastName,
    phone: phoneFormatted,
    email: nullableString(email),
    exactUsPhone: true,
  });
  const [customer] = await database('customers')
    .insert({
      account_id: account.accountId,
      ...buildNewLeadCustomerRow(params, account, new Date()),
    })
    .returning('*');

  await createDefaultCustomerRows(database, customer.id);

  if (interactionNote) {
    await database('customer_interactions').insert({
      customer_id: customer.id,
      interaction_type: interactionNote.interaction_type || 'note',
      subject: interactionNote.subject,
      body: interactionNote.body,
      metadata: serializeJsonField(interactionNote.metadata),
    });
  }

  if (runPipelineEvent) {
    if (database === db) await PipelineManager.onEvent(customer.id, 'lead_created');
    else await PipelineManager.onEvent(customer.id, 'lead_created', {}, { database });
  }

  return { customer, account };
}

module.exports = {
  WALKUP_TECH_UUID_RE,
  WALKUP_PRESERVE_NON_PRINT_SOURCES,
  LEAD_PIPELINE_STAGES,
  OPEN_INTAKE_STATUSES,
  generateLeadReferralCode,
  normalizeLeadWebhookPhone,
  buildSmsUnavailableNote,
  formatSmsUnavailableSentence,
  normalizeWalkupTechId,
  resolveWalkupTech,
  resolveFormTech,
  resolveWalkupLeadSourceId,
  walkupBellSource,
  resolveLeadCityAndLocation,
  findExistingCustomerByPhone,
  isRepeatFormFromLead,
  buildExistingCustomerLeadUpdates,
  createLeadCustomer,
};
