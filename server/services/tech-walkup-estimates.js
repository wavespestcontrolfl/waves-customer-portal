/**
 * Quote QR walk-up tech intake & scoped full-estimator service (GATE_WALKUP_TECH_ESTIMATE).
 *
 * Reuses the office persistence (`admin-estimate-persistence`) and office send
 * (`routes/admin-estimates` `executeEstimateSend`) pipelines directly:
 *  - Intake ownership pins customer, lead, address, and recipient strictly to the intake row.
 *  - Phone matches only link an existing customer when identity is corroborated and unambiguous.
 *  - Non-admin saves require `pricing_authority === 'SERVER'` (else rollback / 422) and
 *    refuse all price adjustments via `assertNoOperatorPriceAdjustments`.
 *  - `estimateData.inputs` is preserved so reopening works for both tech and office.
 *  - Create + attach serializes under `tech_walkup_intakes FOR UPDATE`; concurrent
 *    office lead-draft attachments never get overwritten by walk-up saves.
 *  - Sends run through the shared office send handler (durable `manualSendAttempts`,
 *    `SEND_OUTCOME_UNCERTAIN`, status claim/release) and verify consented recipients
 *    plus durable first-delivery evidence under the `FOR UPDATE` delivery claim.
 */
const crypto = require('crypto');
const db = require('../models/db');
const logger = require('./logger');
const { normalizeLeadAddress, formatAddress } = require('../utils/address-normalizer');
const { cleanEmail, cleanText } = require('../utils/intake-normalize');
const { properCase } = require('../utils/name-case');
const { phoneIdentityKey } = require('../utils/phone');
const { etDateString } = require('../utils/datetime-et');
const { applyOpenLeadPredicate } = require('./lead-statuses');
const { findCustomersAtAddress } = require('./customer-address-match');
const { creditCreator } = require('./estimate-sold-by');
const { hasPrimaryStreetNumber } = require('./estimator-engine/unit-scope-model');
const { sameStreetAddress } = require('./estimator-engine/address-compare');
const { estimateDataForReopen } = require('./property-lookup/county-photo-lawn');
const {
  normalizeLeadWebhookPhone,
  resolveWalkupLeadSourceId,
  resolveLeadCityAndLocation,
  createLeadCustomer,
} = require('./lead-webhook-intake');
const clientEstimates = require('./tech-client-estimates');
const { ringExistingMatchAlert, ringSendFailedAlert } = require('./tech-walkup-alerts');
const {
  assertNoOperatorPriceAdjustments,
  sanitizePersistedEstimateDataForDisallowedAdjustments,
} = require('./pricing-engine/operator-price-adjustments');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const SEND_KEY_RE = /^[A-Za-z0-9_.:-]{1,100}$/;

const WALKUP_CONSENT_VERSION = 'walkup_device_v1';
const WALKUP_CONSENT_TEXT = 'By tapping Get my quote, you agree to our Terms of Service and Privacy Policy, and consent to receive automated service notifications and promotional offers via SMS and email. Consent is not a condition of purchase. Message frequency varies. Msg & data rates may apply. Text HELP for help, STOP to unsubscribe.';
const WALKUP_ACCESS_TTL_MS = 24 * 60 * 60 * 1000;
const WALKUP_MAX_SENDS = 3;
const DEFAULT_DAILY_LOOKUP_CAP = 20;
const STOP_SMS_CODES = new Set([
  'SUPPRESSED_OPT_OUT',
  'SMS_OPTED_OUT',
  'RECIPIENT_SUPPRESSED',
  'CHANNEL_EMAIL_ONLY',
]);

const ALLOWLISTED_PRICING_CONFIG_KEYS = new Set([
  'lawn_pricing_v2', 'onetime_flea', 'onetime_boracare', 'termite_rental',
  'termite_annual_plan', 'rodent_dead_animal_removal', 'rodent_bait_brackets',
  'rodent_setup_fee', 'rodent_waveguard', 'mosquito_misting_pricing', 'palm_pricing',
  'general_pest', 'mosquito', 'rodent_trapping', 'rodent_exclusion', 'termite_bait',
  'termite_liquid', 'tree_shrub', 'palm_nutrition', 'palm_injection', 'bed_bug',
  'wdo', 'pre_slab', 'fire_ant', 'flea_tick',
]);

class WalkupError extends Error {
  constructor(status, message, code = null, extra = {}) {
    super(message);
    this.status = status;
    this.statusCode = status;
    this.code = code;
    this.extra = extra;
    this.skipAttemptStamp = true;
  }
}

function isPlainObject(val) {
  return Boolean(val) && typeof val === 'object' && !Array.isArray(val);
}

function asObjOrNull(val) {
  return isPlainObject(val) ? val : null;
}

function normLower(val) {
  return String(val || '').trim().toLowerCase();
}

function firstTokenLower(val) {
  const trimmed = normLower(val);
  return trimmed ? trimmed.split(/\s+/)[0] : '';
}

function dailyLookupCap() {
  const parsed = Number(process.env.TECH_DAILY_PROPERTY_LOOKUP_CAP || DEFAULT_DAILY_LOOKUP_CAP);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : DEFAULT_DAILY_LOOKUP_CAP;
}

function walkupDraftEstimateId(intakeId) {
  const bytes = crypto.createHash('sha256').update(`walkup-intake-estimate:${intakeId}`).digest();
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.subarray(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

// The quote goes out by text or email, so a customer we cannot text needs an email.
function intakeEmail(body, { typedByTech, canText }) {
  const email = cleanEmail(body.email || '') || null;
  if (email && !EMAIL_RE.test(email)) throw new WalkupError(400, 'Valid email address is required.', 'INVALID_EMAIL');
  if (!email && typedByTech) {
    throw new WalkupError(400, 'Email is required when the technician types on the customer\'s behalf.', 'EMAIL_REQUIRED_TYPED_BY_TECH');
  }
  if (!email && !canText) {
    throw new WalkupError(400, 'We can only text US numbers. Add an email so we can send the quote.', 'EMAIL_REQUIRED_NO_TEXTS');
  }
  return email;
}

function validateIntakeContact(body) {
  const firstName = properCase(cleanText(body.firstName || '', 80));
  const lastName = properCase(cleanText(body.lastName || '', 80));
  if (!firstName || !lastName) throw new WalkupError(400, 'First and last name are required.', 'NAME_REQUIRED');
  const normalizedPhone = normalizeLeadWebhookPhone(body.phone || '');
  if (!normalizedPhone?.isSmsEligible && !normalizedPhone?.isInternational) {
    throw new WalkupError(400, 'Valid phone number is required.', 'INVALID_PHONE');
  }
  if (typeof body.typedByTech !== 'boolean') {
    throw new WalkupError(400, 'typedByTech must be an explicit boolean (true or false).', 'INVALID_TYPED_BY_TECH');
  }
  const typedByTech = body.typedByTech;
  const email = intakeEmail(body, { typedByTech, canText: normalizedPhone.isSmsEligible });
  return { firstName, lastName, rawPhone: cleanText(body.phone || '', 40), normalizedPhone, email, typedByTech };
}

function validateIntakeAddress(body) {
  const rawAddress = cleanText(body.address || '', 240);
  if (!rawAddress || rawAddress.length < 5) {
    throw new WalkupError(400, 'Home address is required.', 'ADDRESS_REQUIRED');
  }
  const unit = cleanText(body.unit || '', 40) || null;
  const normalizedAddress = normalizeLeadAddress({
    address: rawAddress,
    addressLine2: unit || '',
    city: cleanText(body.city || '', 80),
    state: cleanText(body.state || '', 16),
    zip: cleanText(body.zip || '', 16),
  });
  return {
    unit: normalizedAddress.line2 || unit,
    normalizedAddress,
    fullAddress: formatAddress(normalizedAddress) || rawAddress,
  };
}

function validateIntakeInput(body = {}) {
  const idempotencyKey = cleanText(body.idempotencyKey || '', 128);
  if (!idempotencyKey || idempotencyKey.length < 8) {
    throw new WalkupError(400, 'Valid idempotency key is required.', 'INVALID_IDEMPOTENCY_KEY');
  }
  if (body.consentTextVersion !== WALKUP_CONSENT_VERSION) {
    throw new WalkupError(400, 'Unrecognized consent text version.', 'INVALID_CONSENT_VERSION');
  }
  return { idempotencyKey, ...validateIntakeContact(body), ...validateIntakeAddress(body) };
}

async function findAddressMatchInSavepoint(trx, fullAddress, zip) {
  if (!fullAddress) return { matches: [], lookupFailed: true };
  try {
    const run = (conn) => findCustomersAtAddress(conn, fullAddress, { strict: true, zip: zip || null });
    const res = typeof trx.transaction === 'function' ? await trx.transaction(run) : await run(trx);
    return { matches: Array.isArray(res) ? res : [], lookupFailed: false };
  } catch (err) {
    logger.warn(`[tech-walkup] address match lookup failed: ${err.code || err.name || 'error'}`);
    return { matches: [], lookupFailed: true };
  }
}

function formatCandidateAddress(candidate) {
  const line1 = String(candidate?.address_line1 || candidate?.address || '').trim();
  const street = [line1, candidate?.address_line2].filter((p) => String(p || '').trim()).join(' ');
  return [street, candidate?.city, candidate?.zip].filter((p) => String(p || '').trim()).join(', ');
}

function compareIntakeAndCandidateAddress(intakeAddrRaw, candidate) {
  const intakeAddr = String(intakeAddrRaw || '').trim();
  const candAddr = formatCandidateAddress(candidate);
  const comparable = hasPrimaryStreetNumber(intakeAddr) && hasPrimaryStreetNumber(candAddr);
  if (!comparable) return { comparable: false, matches: false };
  return { comparable: true, matches: sameStreetAddress(intakeAddr, candAddr, { requireExactUnit: true }) };
}

function hasContradictingToken(a, b) {
  return Boolean(a && b && a !== b);
}

function stubNameMatches(candidate, contact, inFirst, candFirst) {
  if (!candFirst || candFirst !== inFirst) return false;
  return !hasContradictingToken(firstTokenLower(candidate.last_name), firstTokenLower(contact.lastName));
}

function isCustomerCorroboratedByContact(candidate, contact) {
  if (!candidate) return false;
  const candFirst = firstTokenLower(candidate.first_name);
  const inFirst = firstTokenLower(contact.firstName);
  const candEmail = normLower(candidate.email);
  const inEmail = normLower(contact.email);
  if (hasContradictingToken(candFirst, inFirst) || hasContradictingToken(candEmail, inEmail)) return false;
  const emailCorroborated = Boolean(candEmail && candEmail === inEmail);
  const addr = compareIntakeAndCandidateAddress(contact.address, candidate);
  const lastNameConflicts = hasContradictingToken(firstTokenLower(candidate.last_name), firstTokenLower(contact.lastName));
  if (emailCorroborated || (addr.matches && !lastNameConflicts)) return true;
  if (candEmail || addr.comparable) return false;
  return stubNameMatches(candidate, contact, inFirst, candFirst);
}

function pickCorroboratedWalkupCustomer(candidates, input) {
  if (!Array.isArray(candidates) || candidates.length === 0) {
    return { matchedCustomer: null, collidedCustomer: null, phoneConflict: false };
  }
  const contact = {
    firstName: input.firstName,
    lastName: input.lastName,
    email: input.email,
    address: input.fullAddress,
  };
  const corroborated = candidates.filter((cand) => isCustomerCorroboratedByContact(cand, contact));
  if (corroborated.length === 1) {
    return { matchedCustomer: corroborated[0], collidedCustomer: null, phoneConflict: false };
  }
  return { matchedCustomer: null, collidedCustomer: candidates[0], phoneConflict: true };
}

function normalizedPhoneWhereClause(phoneFormatted) {
  const trimmed = String(phoneFormatted || '').trim();
  const digits = trimmed.replace(/\D/g, '');
  if (!digits) return null;
  const nanp10 = trimmed.startsWith('+1') && digits.length === 11
    ? digits.slice(1)
    : (!trimmed.startsWith('+') && digits.length === 10 ? digits : null);
  if (nanp10) {
    return {
      sql: "regexp_replace(COALESCE(phone, ''), '[^0-9]', '', 'g') IN (?, ?) AND (TRIM(COALESCE(phone, '')) NOT LIKE '+%' OR TRIM(COALESCE(phone, '')) LIKE '+1%')",
      bindings: [nanp10, `1${nanp10}`],
    };
  }
  return {
    sql: "regexp_replace(COALESCE(phone, ''), '[^0-9]', '', 'g') = ?",
    bindings: [digits],
  };
}

async function findAllCustomersByPhone(trx, phoneFormatted) {
  const clause = normalizedPhoneWhereClause(phoneFormatted);
  if (!clause) return [];
  const query = trx('customers').whereRaw(clause.sql, clause.bindings).whereNull('deleted_at');
  if (typeof query.forUpdate === 'function') query.forUpdate();
  const rows = typeof query.select === 'function' ? await query.select() : [];
  return Array.isArray(rows) ? rows : [];
}

async function findOpenLeadForWalkup(trx, phoneFormatted, corroboratedCustomerId, phoneConflict) {
  if (phoneConflict) return null;
  const phone = normalizedPhoneWhereClause(phoneFormatted);
  if (!phone) return null;
  return applyOpenLeadPredicate(trx('leads').whereNull('deleted_at'))
    .where(function matchContact() {
      this.whereRaw(phone.sql, phone.bindings);
      if (corroboratedCustomerId) this.orWhere('customer_id', corroboratedCustomerId);
    })
    .orderBy('created_at', 'desc')
    .first('id', 'customer_id', 'status');
}

function buildWalkupIntakeInsert(input, resolved, tech, at) {
  return {
    technician_id: tech.id,
    customer_id: resolved.customerId,
    lead_id: resolved.leadId,
    customer_was_created: resolved.customerWasCreated,
    had_existing_customer_match: resolved.hadExistingCustomerMatch,
    had_open_lead_match: resolved.hadOpenLeadMatch,
    submitted_first_name: input.firstName,
    submitted_last_name: input.lastName,
    submitted_phone_raw: input.rawPhone,
    submitted_email: input.email,
    submitted_address: input.fullAddress,
    submitted_unit: input.unit,
    submitted_city: resolved.resolvedCity || null,
    submitted_state: input.normalizedAddress.state || 'FL',
    submitted_zip: input.normalizedAddress.zip || null,
    consent_text_version: WALKUP_CONSENT_VERSION,
    consent_text: WALKUP_CONSENT_TEXT,
    consent_source: 'captured_on_tech_device',
    consent_phone_normalized: input.normalizedPhone.phoneFormatted,
    consent_at: at,
    typed_by_tech: input.typedByTech,
    idempotency_key: input.idempotencyKey,
    expires_at: new Date(at.getTime() + WALKUP_ACCESS_TTL_MS),
    created_at: at,
    updated_at: at,
  };
}

async function resolveOrInsertWalkupLead(trx, {
  input, linkedCustomerId, phoneConflict, addressMatchUnknown, leadSource, resolvedCity, technician, at,
}) {
  const openLead = await findOpenLeadForWalkup(trx, input.normalizedPhone.phoneFormatted, linkedCustomerId, phoneConflict);
  if (openLead?.id) return { leadId: openLead.id, hadOpenLeadMatch: true };
  const leadSourceId = await resolveWalkupLeadSourceId({
    walkupTech: { id: technician.id, name: technician.name },
    utmSource: 'tech_walkup',
    leadSource,
    fallbackId: null,
    database: trx,
  });
  const [newLead] = await trx('leads').insert({
    first_name: input.firstName,
    last_name: input.lastName,
    phone: input.normalizedPhone.phoneFormatted,
    email: input.email,
    address: input.fullAddress,
    city: resolvedCity,
    zip: input.normalizedAddress.zip || null,
    lead_source_id: leadSourceId,
    lead_type: 'walkup_intake',
    extracted_data: JSON.stringify({
      stage: 'tech_walkup_intake',
      walkup_tech: { id: technician.id, name: technician.name },
      typed_by_tech: input.typedByTech,
      consent_text_version: WALKUP_CONSENT_VERSION,
      ...(phoneConflict ? { walkup_phone_identity_conflict: true } : {}),
      ...(addressMatchUnknown ? { walkup_address_match_unknown: true } : {}),
    }),
    first_contact_at: at,
    first_contact_channel: 'field_observation',
    status: 'new',
    customer_id: linkedCustomerId || null,
    is_residential: true,
    assigned_to: technician.id,
  }).returning('*');
  return { leadId: newLead?.id || null, hadOpenLeadMatch: false };
}

async function createWalkupNewCustomer(trx, { input, phoneFormatted, resolvedCity, leadSource, location, technician }) {
  const created = await createLeadCustomer({
    database: trx,
    firstName: input.firstName,
    lastName: input.lastName,
    phoneFormatted,
    email: input.email,
    addressLine1: input.normalizedAddress.line1 || input.fullAddress,
    addressLine2: input.unit,
    city: resolvedCity,
    state: input.normalizedAddress.state || 'FL',
    zip: input.normalizedAddress.zip || '',
    leadSource,
    utmData: { source: 'tech_walkup', medium: 'hand_phone', campaign: 'onsite' },
    locationId: location?.id || null,
    lastContactType: 'walkup_intake',
    interactionNote: {
      subject: 'New walk-up intake (on site)',
      body: `Walk-up form captured on site with ${technician.name || 'technician'}. Address: ${input.fullAddress}.`,
      metadata: { source: 'tech_walkup', technicianId: technician.id, typedByTech: input.typedByTech },
    },
  });
  if (created.account?.existingCustomer || created.account?.matchType || created.account?.created === false) {
    throw new WalkupError(
      409,
      'This phone number matched an existing customer account while saving. Please submit again.',
      'CONCURRENT_ACCOUNT_REUSE',
    );
  }
  return created.customer.id;
}

async function resolveOrCreateWalkupRecords(trx, { input, leadSource, resolvedCity, location, technician, at }) {
  const phoneFormatted = input.normalizedPhone.phoneFormatted;
  await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?))', ['walkup-intake-phone', phoneFormatted]);
  const phoneCandidates = await findAllCustomersByPhone(trx, phoneFormatted);
  const { matchedCustomer, collidedCustomer, phoneConflict } = pickCorroboratedWalkupCustomer(phoneCandidates, input);
  const addressLookup = await findAddressMatchInSavepoint(trx, input.fullAddress, input.normalizedAddress.zip);

  const customerWasCreated = phoneCandidates.length === 0;
  const customerId = customerWasCreated
    ? await createWalkupNewCustomer(trx, { input, phoneFormatted, resolvedCity, leadSource, location, technician })
    : (matchedCustomer?.id || collidedCustomer?.id);

  const linkedCustomerId = customerWasCreated ? customerId : (matchedCustomer?.id || null);
  const { leadId, hadOpenLeadMatch } = await resolveOrInsertWalkupLead(trx, {
    input,
    linkedCustomerId,
    phoneConflict,
    addressMatchUnknown: addressLookup.lookupFailed,
    leadSource,
    resolvedCity,
    technician,
    at,
  });

  return {
    customerId,
    leadId,
    customerWasCreated,
    hadExistingCustomerMatch: Boolean(
      phoneCandidates.length > 0 || addressLookup.matches.length > 0 || addressLookup.lookupFailed,
    ),
    hadOpenLeadMatch,
    addressMatchUnknown: addressLookup.lookupFailed,
    resolvedCity,
  };
}

function intakeMatchesIdempotentRequest(prior, input, technicianId) {
  if (String(prior.technician_id) !== String(technicianId)) return 'session';
  const sameFields = normLower(prior.submitted_first_name) === normLower(input.firstName)
    && normLower(prior.submitted_last_name) === normLower(input.lastName)
    && consentedPhoneMatches(prior.consent_phone_normalized, input.normalizedPhone.phoneFormatted)
    && normLower(prior.submitted_email) === normLower(input.email)
    && normLower(prior.submitted_address) === normLower(input.fullAddress)
    && normLower(prior.submitted_unit) === normLower(input.unit)
    && Boolean(prior.typed_by_tech) === Boolean(input.typedByTech)
    && String(prior.consent_text_version || '') === WALKUP_CONSENT_VERSION;
  return sameFields ? 'ok' : 'payload';
}

async function createWalkupIntake({ database = db, technician, body, now = () => new Date() }) {
  const input = validateIntakeInput(body);
  const at = now();
  const leadSource = { source: 'tech_walkup', detail: 'Tech walk-up intake', channel: 'field_observation', area: '' };
  const { resolvedCity, location } = resolveLeadCityAndLocation({ normalizedAddress: input.normalizedAddress, leadSource });

  const outcome = await database.transaction(async (trx) => {
    await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?))', ['walkup-intake-idem', input.idempotencyKey]);
    const prior = await trx('tech_walkup_intakes').where({ idempotency_key: input.idempotencyKey }).first();
    if (prior) {
      const verdict = intakeMatchesIdempotentRequest(prior, input, technician.id);
      if (verdict === 'session') {
        throw new WalkupError(409, 'This request key belongs to another session.', 'IDEMPOTENCY_CONFLICT');
      }
      if (verdict !== 'ok') {
        throw new WalkupError(409, 'This request key was already used for a different walk-up submission.', 'IDEMPOTENCY_PAYLOAD_MISMATCH');
      }
      return { intake: prior, replayed: true, addressMatchUnknown: false };
    }
    const resolved = await resolveOrCreateWalkupRecords(trx, { input, leadSource, resolvedCity, location, technician, at });
    const [intake] = await trx('tech_walkup_intakes')
      .insert(buildWalkupIntakeInsert(input, resolved, technician, at))
      .returning('*');
    return { intake, replayed: false, addressMatchUnknown: resolved.addressMatchUnknown };
  });

  if (!outcome.replayed && (outcome.intake.had_existing_customer_match || outcome.intake.had_open_lead_match)) {
    await ringExistingMatchAlert({
      intake: outcome.intake,
      technicianName: technician.name,
      hasExistingCustomer: outcome.intake.had_existing_customer_match,
      hasOpenLead: outcome.intake.had_open_lead_match,
      hasUnknownAddressMatch: outcome.addressMatchUnknown,
    });
  }

  return { ok: true, intakeId: outcome.intake.id, expiresAt: outcome.intake.expires_at };
}

// `onRoute`: the caller has read that this customer is on the technician's route, so whose intake it is and its 24 hours do not matter.
async function loadScopedIntake({ database = db, intakeId, technicianId, isAdmin, now = () => new Date(), forUpdate = false, onRoute }) {
  if (clientEstimates.isClientScopeId(intakeId)) {
    return clientEstimates.loadClientScope({ database, scopeId: intakeId, technicianId, isAdmin, forUpdate });
  }
  if (typeof intakeId !== 'string' || !UUID_RE.test(intakeId)) {
    throw new WalkupError(404, 'Walk-up intake not found.', 'INTAKE_NOT_FOUND');
  }
  const query = database('tech_walkup_intakes').where({ id: intakeId });
  if (forUpdate) query.forUpdate();
  const intake = await query.first();
  if (!intake) throw new WalkupError(404, 'Walk-up intake not found.', 'INTAKE_NOT_FOUND');
  if (!isAdmin && !onRoute && String(intake.technician_id) !== String(technicianId)) {
    throw new WalkupError(404, 'Walk-up intake not found.', 'INTAKE_NOT_FOUND');
  }
  if (intake.revoked_at) throw new WalkupError(410, 'This walk-up intake was revoked.', 'INTAKE_REVOKED');
  if (!onRoute && new Date(intake.expires_at).getTime() <= now().getTime()) {
    throw new WalkupError(410, 'This walk-up intake has expired (24-hour limit).', 'INTAKE_EXPIRED');
  }
  return intake;
}

function intakeCustomerName(intake) {
  return `${intake.submitted_first_name || ''} ${intake.submitted_last_name || ''}`.trim();
}

function intakeContactSnapshot(intake) {
  return {
    firstName: intake.submitted_first_name,
    lastName: intake.submitted_last_name,
    email: intake.submitted_email,
    address: intake.submitted_address,
  };
}

async function resolveIntakeCustomerBinding(intake, database = db) {
  if (!intake?.customer_id) return { effectiveCustomerId: null, identityConflict: false };
  if (intake.client_scope) return { effectiveCustomerId: intake.customer_id, identityConflict: false };
  const target = await database('customers').where({ id: intake.customer_id }).whereNull('deleted_at').first();
  if (!target || !consentedPhoneMatches(target.phone, intake.consent_phone_normalized)) {
    return { effectiveCustomerId: null, identityConflict: true };
  }
  if (intake.customer_was_created === true && intake.had_existing_customer_match !== true) {
    return { effectiveCustomerId: intake.customer_id, identityConflict: false };
  }
  const phoneRows = await findAllCustomersByPhone(database, intake.consent_phone_normalized);
  const contact = intakeContactSnapshot(intake);
  const hits = phoneRows.filter((row) => isCustomerCorroboratedByContact(row, contact));
  if (hits.length === 1 && String(hits[0].id) === String(intake.customer_id)) {
    return { effectiveCustomerId: intake.customer_id, identityConflict: false };
  }
  return { effectiveCustomerId: null, identityConflict: true };
}

function presentScopedIntake(intake) {
  const normalized = normalizeLeadWebhookPhone(intake.consent_phone_normalized);
  return {
    intakeId: intake.id,
    estimateId: intake.estimate_id || null,
    firstName: intake.submitted_first_name,
    lastName: intake.submitted_last_name,
    customerName: intakeCustomerName(intake),
    phone: intake.consent_phone_normalized,
    email: intake.submitted_email || '',
    address: intake.submitted_address,
    unit: intake.submitted_unit || '',
    city: intake.submitted_city || '',
    state: intake.submitted_state || 'FL',
    zip: intake.submitted_zip || '',
    typedByTech: intake.typed_by_tech === true,
    smsAllowed: intake.typed_by_tech !== true && Boolean(normalized?.isSmsEligible),
    emailAllowed: Boolean(intake.submitted_email),
    sendCount: Number(intake.send_count || 0),
    maxSends: WALKUP_MAX_SENDS,
    firstSentAt: intake.first_sent_at || null,
    expiresAt: intake.expires_at,
  };
}

async function resolveSafeLeadIdForWalkupCreate(database, intake, identityConflict) {
  if (identityConflict || !intake.lead_id || intake.had_open_lead_match === true) return undefined;
  const lead = await database('leads').where({ id: intake.lead_id }).first('id', 'estimate_id');
  if (!lead || lead.estimate_id) return undefined;
  return intake.lead_id;
}

const TECH_ALLOWED_ESTIMATE_DATA_KEYS = Object.freeze([
  'inputs',
  'result',
  'summary',
  'engineRequest',
  'engineInputs',
  'catalogDiscountKey',
]);

const CLIENT_NOTE_MAX = 1000;
function clientNote(raw) {
  return typeof raw === 'string' ? raw.trim().slice(0, CLIENT_NOTE_MAX) : '';
}

function sanitizeCallerEstimateData(rawEstimateData, isAdmin) {
  if (!isPlainObject(rawEstimateData)) return {};
  if (!isAdmin) {
    const clean = {};
    for (const key of TECH_ALLOWED_ESTIMATE_DATA_KEYS) {
      if (rawEstimateData[key] !== undefined) clean[key] = rawEstimateData[key];
    }
    return clean;
  }
  const adminCopy = {};
  for (const [key, val] of Object.entries(rawEstimateData)) {
    if (!key.toLowerCase().startsWith('walkup')) adminCopy[key] = val;
  }
  return adminCopy;
}

function scopedInputs(inputs, intake, { isAdmin, leadId, effectiveCustomerId }) {
  return {
    ...inputs,
    customerId: effectiveCustomerId,
    leadId,
    customerName: intakeCustomerName(intake),
    customerPhone: intake.consent_phone_normalized,
    customerEmail: intake.submitted_email || '',
    address: intake.submitted_address,
    propertyId: intake.property_id || null,
    billByInvoice: intake.bill_by_invoice === true,
    notes: isAdmin ? (inputs.notes || '') : technicianNote(intake, inputs.notes),
    ...(!isAdmin && clientEstimates.keptOfficeNote(intake) ? { clientNoteShown: false } : {}),
  };
}

// The estimate data a save starts from. On a client's estimate the technician's price terms are already settled.
function callerEstimateData(rawEstimateData, intake, isAdmin, priceTerms) {
  if (!priceTerms) return sanitizeCallerEstimateData(rawEstimateData, isAdmin);
  return require('./tech-price-terms').withTerms(asObjOrNull(rawEstimateData) || {}, clientEstimates.dataOf(intake.estimate), priceTerms);
}

function scopeEstimateDataToIntake(rawEstimateData, intake, { isAdmin, leadIdForCreate, isRevise, effectiveCustomerId, priceTerms }) {
  const ed = callerEstimateData(rawEstimateData, intake, isAdmin, priceTerms);
  if (isPlainObject(ed.engineRequest)) {
    const rawOpts = isPlainObject(ed.engineRequest.options) ? ed.engineRequest.options : {};
    ed.engineRequest = {
      ...ed.engineRequest,
      options: {
        ...rawOpts,
        address: intake.submitted_address,
        existingCustomerId: effectiveCustomerId || undefined,
        propertyId: intake.property_id || null,
        moveId: undefined,
        moveEstimateId: undefined,
        groupWithEstimateId: undefined,
        estimateGroupId: undefined,
      },
    };
  }
  if (isPlainObject(ed.engineInputs)) {
    ed.engineInputs = { ...ed.engineInputs, address: intake.submitted_address };
  }
  if (isPlainObject(ed.inputs)) {
    ed.inputs = scopedInputs(ed.inputs, intake, { isAdmin, leadId: isRevise ? null : (leadIdForCreate || null), effectiveCustomerId });
  }
  return sanitizePersistedEstimateDataForDisallowedAdjustments(ed, Boolean(isAdmin || priceTerms));
}

function assertAdjustmentPolicyForTech(raw, isAdmin) {
  if (isAdmin) return;
  try {
    assertNoOperatorPriceAdjustments(raw);
  } catch (err) {
    throw new WalkupError(err.statusCode || 403, err.message, err.code || 'TECH_PRICE_ADJUSTMENT_FORBIDDEN');
  }
}

function resolveEffectiveCustomerForScope(intake, opts) {
  if (opts.effectiveCustomerId !== undefined) return opts.effectiveCustomerId;
  return intake.customer_id ?? null;
}

// The page sends the saved note back with every change. It stays as the office wrote it, however long.
function technicianNote(intake, note) {
  const written = clientNote(note);
  const stored = intake.client_scope ? intake.estimate?.notes : '';
  if (!stored) return written;
  if (clientNote(stored) === written) return stored;
  return written;
}

function savedNote(intake, raw, isAdmin) {
  if (isAdmin) return String(raw.notes || '');
  const written = technicianNote(intake, raw.notes);
  const kept = clientEstimates.keptOfficeNote(intake, written);
  if (kept) return kept;
  // The page holds the first part of a long note, so saving a change to it would lose the rest.
  const stored = String((intake.client_scope && intake.estimate?.notes) || '').trim();
  if (written !== stored && stored.length > clientNote(stored).length) throw new WalkupError(409, 'The note on this estimate is long. Ask the office to change it.', 'OFFICE_NOTE');
  return written;
}

// All a technician's page sends beside the estimate data, when they price a client's estimate.
const CLIENT_BODY_KEYS = ['notes', 'satelliteUrl', 'showOneTimeOption', 'offerTiers', 'offerTiersDeclined', 'expectedEditVersion', 'dryRun', 'estimateData'];

// The prices a technician's save ends up with. Null for the office, and for a walk-up quote: list discounts only.
async function clientPriceTerms(database, intake, rawEstimateData, isAdmin) {
  if (isAdmin || !intake.client_scope) return null;
  return require('./tech-price-terms').settleTerms({ database, posted: asObjOrNull(rawEstimateData) || {}, saved: clientEstimates.dataOf(intake.estimate) });
}

function callerBody(rawBody, isAdmin, priceTerms) {
  const raw = isPlainObject(rawBody) ? rawBody : {};
  if (priceTerms) return Object.fromEntries(CLIENT_BODY_KEYS.filter((key) => key in raw).map((key) => [key, raw[key]]));
  assertAdjustmentPolicyForTech(raw, isAdmin);
  return raw;
}

function buildScopedEstimateBody(intake, rawBody = {}, opts = {}) {
  const { isAdmin = false, leadIdForCreate, isRevise = false, priceTerms = null } = opts;
  const effectiveCustomerId = resolveEffectiveCustomerForScope(intake, opts);
  const raw = callerBody(rawBody, isAdmin, priceTerms);
  const {
    customerId: _c, leadId: _l, customerName: _n, customerPhone: _p, customerEmail: _e,
    propertyId: _pr, groupWithEstimateId: _g, estimateGroupId: _eg, estimate_group_id: _eg2,
    moveId: _m, moveEstimateId: _m2, tierExtensionKeys: _tk, tierExtensionKeptKeys: _tkk,
    clientDraftId: _cd, confirmAddress: _ca,
    ...rest
  } = raw;
  const draftField = !isRevise && intake.id ? { clientDraftId: walkupDraftEstimateId(intake.draft_seed || intake.id) } : {};
  const adminConfirmField = isAdmin && raw.confirmAddress === true ? { confirmAddress: true } : {};
  return {
    ...rest,
    ...draftField,
    ...adminConfirmField,
    ...(priceTerms ? require('./tech-price-terms').memberPick(clientEstimates.dataOf(intake.estimate)) : {}),
    customerId: effectiveCustomerId,
    leadId: isRevise ? undefined : leadIdForCreate,
    customerName: intakeCustomerName(intake),
    customerPhone: intake.consent_phone_normalized,
    customerEmail: intake.submitted_email || '',
    address: intake.submitted_address,
    propertyId: intake.property_id || null,
    billByInvoice: intake.bill_by_invoice === true,
    notes: savedNote(intake, raw, isAdmin),
    estimateData: {
      ...scopeEstimateDataToIntake(raw.estimateData, intake, {
        isAdmin, leadIdForCreate, isRevise, effectiveCustomerId, priceTerms,
      }),
      ...clientEstimates.visitLink(intake),
    },
  };
}

function parseStoredEstimateJson(raw) {
  if (typeof raw !== 'string') return raw || {};
  try { return JSON.parse(raw); } catch { return {}; }
}

function numericColumnOrCamel(raw, snakeKey, camelKey) {
  if (raw[snakeKey] != null) return Number(raw[snakeKey]);
  return raw[camelKey] !== undefined ? raw[camelKey] : null;
}

function formatWalkupSaveResponse(estimate, persistence, opts = {}) {
  if (!estimate) return null;
  const { stripInternalMarginFieldsDeep } = require('../routes/estimate-public');
  const raw = stripInternalMarginFieldsDeep(estimate);
  const editVersion = persistence.estimateEditVersion(estimate);
  const isAdmin = opts.isAdmin === true;
  return {
    ...(opts.dryRun ? { dryRun: true } : {}),
    id: raw.id,
    token: raw.token || null, // for Preview
    status: raw.status,
    editVersion,
    monthlyTotal: numericColumnOrCamel(raw, 'monthly_total', 'monthlyTotal'),
    annualTotal: numericColumnOrCamel(raw, 'annual_total', 'annualTotal'),
    onetimeTotal: numericColumnOrCamel(raw, 'onetime_total', 'onetimeTotal'),
    pricingAuthority: raw.pricing_authority || raw.pricingAuthority || null,
    pricingDrift: raw.pricing_drift || raw.pricingDrift || null,
    memberLinkageWarning: isAdmin ? (opts.memberLinkageWarning || null) : null,
    addressUnverified: parseStoredEstimateJson(estimate.estimate_data).addressUnverified === true,
    address: raw.address,
    viewUrl: raw.token ? `/estimate/${raw.token}` : null,
    reused: opts.reused === true,
  };
}

function intakeEarnsCreatorCredit(intake) {
  return intake.customer_was_created === true
    && intake.had_existing_customer_match !== true
    && intake.had_open_lead_match !== true;
}

async function assertOwnedWalkupEstimateResult(trx, intake, saved) {
  const est = saved?.estimate;
  if (!est?.id) return;
  const expectedId = walkupDraftEstimateId(intake.draft_seed || intake.id);
  if (String(est.id) !== expectedId) {
    throw new WalkupError(409, 'Walk-up save resolved to an unrelated estimate draft.', 'UNRELATED_DRAFT_REUSE');
  }
  if (intake.client_scope) return;
  const otherIntake = await trx('tech_walkup_intakes')
    .where({ estimate_id: est.id })
    .whereNotIn('id', [intake.id])
    .first('id');
  if (otherIntake) {
    throw new WalkupError(409, 'Walk-up draft belongs to a different walk-up intake.', 'UNRELATED_DRAFT_REUSE');
  }
}

// A walk-up quote takes no price change from a technician. A client's estimate is priced as the office prices it, with the
// terms settled above; its termite terms stay the ones the office saved.
function savePermissions(isAdmin, priceTerms) {
  const prices = isAdmin || Boolean(priceTerms);
  return {
    requireServerPricing: !isAdmin,
    disallowPriceAdjustments: !prices,
    waiveSetupFeeAllowed: !isAdmin && Boolean(priceTerms),
    keepTermiteTerms: true,
    priceRaiseAllowed: prices,
  };
}

async function createWalkupEstimateInSavepoint(trx, { persistence, scopedBody, technician, isAdmin, priceTerms, now }) {
  const permissions = savePermissions(isAdmin, priceTerms);
  const run = (conn) => persistence.createOrReuseAdminEstimate({
    database: conn,
    body: scopedBody,
    technicianId: technician.id,
    technician,
    now,
    requireLivePricing: true,
    ...permissions,
    savePolicy: {
      requireServerPricing: permissions.requireServerPricing,
      disallowPriceAdjustments: permissions.disallowPriceAdjustments,
      disallowLeadDraftReuse: true,
    },
    moveAllowed: false,
  });
  return typeof trx.transaction === 'function' ? trx.transaction(run) : run(trx);
}

async function runLockedReviseSave(trx, { intake, estimateId, body, technician, isAdmin, now, persistence }) {
  if (!intake.estimate_id || String(intake.estimate_id) !== String(estimateId)) {
    throw new WalkupError(404, 'Estimate not found for this walk-up intake.', 'ESTIMATE_NOT_FOUND');
  }
  if (intake.client_scope) clientEstimates.assertClientEditable(intake, body?.expectedEditVersion);
  const dryRun = body?.dryRun === true;
  const binding = await resolveIntakeCustomerBinding(intake, trx);
  const priceTerms = await clientPriceTerms(trx, intake, body?.estimateData, isAdmin);
  const scopedBody = buildScopedEstimateBody(intake, body, {
    isAdmin,
    priceTerms,
    isRevise: true,
    effectiveCustomerId: binding.effectiveCustomerId,
    identityConflict: binding.identityConflict,
  });
  const saved = await persistence.reviseAdminEstimate({
    database: trx,
    estimateId,
    body: scopedBody,
    technicianId: technician.id,
    technician,
    now,
    dryRun,
    requireLivePricing: true,
    ...savePermissions(isAdmin, priceTerms),
  });
  await clientEstimates.finishTechnicianSave(trx, intake, { priceTerms, saved, technician, body, dryRun });
  if (!dryRun && intakeEarnsCreatorCredit(intake) && saved.estimate?.id) {
    await creditCreator(trx, saved.estimate, { technicianId: intake.technician_id, now });
  }
  return { ...saved, dryRun };
}

// The office can move the visit to another home while the page is open, and the page's sizes are for the first one.
function assertSameHome(intake, body) {
  const shown = body?.address || body?.estimateData?.inputs?.address;
  if (!intake.client_scope || !shown || require('./estimate-walkthrough-snapshot').sameHome(shown, intake.submitted_address)) return;
  throw new WalkupError(409, 'The address on this visit changed. Open it again before saving.', 'ADDRESS_CHANGED');
}

async function runLockedCreateSave(trx, { intake, body, technician, isAdmin, now, persistence }) {
  // Never answered with the other estimate: the page would take it for the quote on its screen, and send it.
  if (intake.client_scope && intake.estimate_id) throw new WalkupError(409, 'This visit already has an estimate. Open it from the visit.', 'ESTIMATE_EXISTS');
  assertSameHome(intake, body);
  if (intake.estimate_id) {
    const existing = await trx('estimates').where({ id: intake.estimate_id }).whereNull('archived_at').first();
    if (existing) return { estimate: existing, reused: true, dryRun: false };
  }
  const binding = await resolveIntakeCustomerBinding(intake, trx);
  const leadIdForCreate = await resolveSafeLeadIdForWalkupCreate(trx, intake, binding.identityConflict);
  const priceTerms = await clientPriceTerms(trx, intake, body?.estimateData, isAdmin);
  const makeScoped = (leadId) => buildScopedEstimateBody(intake, body, {
    isAdmin,
    priceTerms,
    leadIdForCreate: leadId,
    isRevise: false,
    effectiveCustomerId: binding.effectiveCustomerId,
    identityConflict: binding.identityConflict,
  });
  let saved;
  try {
    saved = await createWalkupEstimateInSavepoint(trx, {
      persistence, scopedBody: makeScoped(leadIdForCreate), technician, isAdmin, priceTerms, now,
    });
  } catch (err) {
    if (!leadIdForCreate || err?.code !== 'LEAD_ALREADY_HAS_DRAFT') throw err;
    saved = await createWalkupEstimateInSavepoint(trx, {
      persistence, scopedBody: makeScoped(undefined), technician, isAdmin, priceTerms, now,
    });
  }
  await assertOwnedWalkupEstimateResult(trx, intake, saved);
  await clientEstimates.finishTechnicianSave(trx, intake, { priceTerms, saved, technician });
  if (saved.estimate?.id && !intake.client_scope) {
    await trx('tech_walkup_intakes')
      .where({ id: intake.id })
      .update({ estimate_id: saved.estimate.id, updated_at: now() });
    if (intakeEarnsCreatorCredit(intake)) {
      await creditCreator(trx, saved.estimate, { technicianId: intake.technician_id, now });
    }
  }
  return { ...saved, dryRun: false };
}

async function saveWalkupEstimate({
  database = db,
  intakeId,
  technician,
  isAdmin = false,
  body = {},
  estimateId = null,
  now = () => new Date(),
}) {
  const persistence = require('./admin-estimate-persistence');
  try {
    const saved = await database.transaction(async (trx) => {
      const intake = await loadScopedIntake({
        database: trx, intakeId, technicianId: technician.id, isAdmin, now, forUpdate: true,
      });
      if (estimateId) {
        return runLockedReviseSave(trx, { intake, estimateId, body, technician, isAdmin, now, persistence });
      }
      return runLockedCreateSave(trx, { intake, body, technician, isAdmin, now, persistence });
    });
    return formatWalkupSaveResponse(saved.estimate, persistence, {
      reused: saved.reused === true,
      dryRun: saved.dryRun === true,
      isAdmin,
      memberLinkageWarning: saved.memberLinkageWarning || null,
    });
  } catch (err) {
    if (err instanceof WalkupError) throw err;
    if (err?.statusCode >= 400 && err?.statusCode < 500) {
      throw new WalkupError(err.statusCode, err.message, err.code || null);
    }
    throw err;
  }
}

function resolveOfferTiersAvailableForEditSource(estData) {
  try {
    const OfferTiers = require('./estimate-offer-tiers');
    const { isCommercialEstimateData } = require('./estimate-delivery-options');
    return OfferTiers.offerTiersSaveEligibility({
      estData, commercial: isCommercialEstimateData(estData),
    }).eligible === true || OfferTiers.offerTiersMarkedPestOnlyState(estData);
  } catch {
    return false;
  }
}

function formatAddressUnverifiedForEditSource(estData) {
  if (estData.addressUnverified !== true) return null;
  const flag = isPlainObject(estData.addressUnverifiedFlag) ? estData.addressUnverifiedFlag : {};
  const nearest = Array.isArray(flag.nearest_numbers) ? flag.nearest_numbers.map(String).slice(0, 5) : [];
  return {
    reason: String(flag.reason || 'County records could not confirm this house number.').slice(0, 600),
    county: flag.county || null,
    houseNumber: flag.house_number || null,
    nearestNumbers: nearest,
  };
}

// A technician sees the note only when it was written for the customer; older notes can be office text.
function editSourceNote(estimate, inputs, isAdmin) {
  return isAdmin || inputs?.clientNoteShown === true ? String(estimate.notes || '') : '';
}

function buildScopedEditSourcePayload({ intake, estimate, estData, block, editVersion, isAdmin, effectiveCustomerId }) {
  const client = intake.client_scope && !isAdmin;
  const { stripInternalMarginFieldsDeep } = require('../routes/estimate-public');
  const inputs = asObjOrNull(estData.inputs);
  const shown = isAdmin ? (value) => value : clientEstimates.forTechnician;
  const cleanResult = inputs && estData.result ? shown(stripInternalMarginFieldsDeep(estData.result)) : null;
  const rawReq = shown(asObjOrNull(estData.engineRequest));
  const engineProfile = rawReq ? asObjOrNull(rawReq.profile) : null;
  const priceRaiseAvailable = isAdmin
    ? Boolean(require('./pricing-engine/line-price-raises').isAdminPriceRaiseAvailable('admin'))
    : false;
  return {
    id: estimate.id,
    token: estimate.token || null, // for Preview
    status: estimate.status,
    editable: !block,
    editVersion,
    blockReason: block ? block.message : null,
    customerId: effectiveCustomerId,
    customerName: intakeCustomerName(intake),
    customerPhone: intake.consent_phone_normalized,
    customerEmail: intake.submitted_email || null,
    address: intake.submitted_address,
    notes: editSourceNote(estimate, inputs, isAdmin),
    serviceInterest: estimate.service_interest || null,
    showOneTimeOption: Boolean(estimate.show_one_time_option),
    offerTiersRequested: estData.offerTiersRequested === true,
    offerTiersAvailable: resolveOfferTiersAvailableForEditSource(estData),
    ...require('../config/feature-gates').lawnV2FeatureFlags(),
    priceRaiseAvailable,
    sealSpotPrice: require('./pricing-engine/seal-spot-price').savedSealSpotPrice(estimate),
    birdBoxRates: require('./pricing-engine/bird-box-prices').savedBirdBoxRates(estimate),
    billByInvoice: false,
    satelliteUrl: estimate.satellite_url || null,
    inputs,
    result: cleanResult,
    engineRequest: inputs ? rawReq : null,
    engineProfile,
    ...(intake.client_scope ? { draftRequestedServices: require('./estimate-draft-requested-services').draftRequestedServicesFromEstimate(estimate, estData, inputs) } : {}),
    ...(client ? clientEstimates.editSourceForTechnician(estimate, inputs, estData.result) : {}),
    addressUnverified: formatAddressUnverifiedForEditSource(estData),
    customer: null,
  };
}

async function loadScopedEditSource({ database = db, intakeId, estimateId, technician, isAdmin = false, now = () => new Date() }) {
  const intake = await loadScopedIntake({ database, intakeId, technicianId: technician.id, isAdmin, now });
  if (!intake.estimate_id || String(intake.estimate_id) !== String(estimateId)) {
    throw new WalkupError(404, 'Estimate not found for this walk-up intake.', 'ESTIMATE_NOT_FOUND');
  }
  // The row the checks below were made on, never a newer one.
  const estimate = intake.client_scope ? intake.estimate : await database('estimates').where({ id: estimateId }).first();
  if (!estimate) throw new WalkupError(404, 'Estimate not found.', 'ESTIMATE_NOT_FOUND');
  const binding = await resolveIntakeCustomerBinding(intake, database);
  const persistence = require('./admin-estimate-persistence');
  const estData = estimateDataForReopen(parseStoredEstimateJson(estimate.estimate_data));
  const block = persistence.estimateReviseBlock(estimate, estData, now());
  // Nothing opens in the builder, so the office's own inputs and prices stay on the server.
  if (block && intake.client_scope) return { id: estimate.id, status: estimate.status, editable: false, blockReason: block.message, editVersion: persistence.estimateEditVersion(estimate) };
  return buildScopedEditSourcePayload({
    intake,
    estimate,
    estData,
    block,
    editVersion: persistence.estimateEditVersion(estimate),
    isAdmin,
    effectiveCustomerId: binding.effectiveCustomerId,
  });
}

function validateSendChannelForIntake(intake, channel, { checkCap = true } = {}) {
  if (!['sms', 'email', 'both'].includes(channel)) {
    throw new WalkupError(400, 'Channel must be sms, email, or both.', 'INVALID_CHANNEL');
  }
  if (intake.typed_by_tech === true && channel !== 'email') {
    throw new WalkupError(
      403,
      'Estimates entered by a technician without the customer holding the phone may be sent by email only.',
      'EMAIL_ONLY_TYPED_BY_TECH',
    );
  }
  if ((channel === 'email' || channel === 'both') && !intake.submitted_email) {
    throw new WalkupError(400, 'No email address was provided for this walk-up intake.', 'EMAIL_MISSING');
  }
  if (checkCap && Number(intake.send_count || 0) >= WALKUP_MAX_SENDS) {
    throw new WalkupError(429, `Maximum ${WALKUP_MAX_SENDS} sends per walk-up intake reached.`, 'SEND_CAP_REACHED');
  }
}

function consentedPhoneMatches(estimatePhone, consentedPhone) {
  const estKey = phoneIdentityKey(estimatePhone);
  const consentKey = phoneIdentityKey(consentedPhone);
  return Boolean(estKey && consentKey && estKey === consentKey);
}

function consentedEmailMatches(estimateEmail, consentedEmail) {
  const estNorm = normLower(estimateEmail);
  const consentNorm = normLower(consentedEmail);
  return Boolean(estNorm && consentNorm && estNorm === consentNorm);
}

function estimateMatchesConsentedRecipients(estimate, sendMethod, consentedPhone, consentedEmail) {
  if (sendMethod !== 'email' && !consentedPhoneMatches(estimate?.customer_phone, consentedPhone)) {
    return false;
  }
  if (sendMethod !== 'sms' && !consentedEmailMatches(estimate?.customer_email, consentedEmail)) {
    return false;
  }
  return true;
}

async function isIdentityConflictResolvedByOffice(trx, estimate, intake, binding) {
  if (!binding.identityConflict) return true;
  const linkedCustomerId = estimate?.customer_id;
  if (!linkedCustomerId || String(linkedCustomerId) === String(intake.customer_id || '')) return false;
  const liveCustomer = await trx('customers').where({ id: linkedCustomerId }).whereNull('deleted_at').first('id');
  return Boolean(liveCustomer);
}

function lockedRowMatchesExpectedCustomer(verdictRow, expectedCustomerId) {
  return String(verdictRow?.customer_id || '') === String(expectedCustomerId || '');
}

function verifyWalkupDeliveryUnderClaim(verdictRow, data, sendMethod, options) {
  const ctx = options?.walkupTechEstimateSend;
  if (!ctx) return null;
  if (ctx.forcedReason) return ctx.forcedReason;
  if (ctx.identityConflictUnresolved) {
    return 'walkup_identity_review_required';
  }
  if (!verdictRow || !lockedRowMatchesExpectedCustomer(verdictRow, ctx.expectedCustomerId)) {
    return 'walkup_recipient_mismatch';
  }
  if (!estimateMatchesConsentedRecipients(verdictRow, sendMethod, ctx.consentedPhone, ctx.consentedEmail)) {
    return 'walkup_recipient_mismatch';
  }
  return null;
}

function throwWalkupClaimAbort(reason) {
  if (reason === 'walkup_recipient_mismatch') {
    throw Object.assign(
      new Error('Estimate recipient no longer matches the customer consent captured on this walk-up intake.'),
      { statusCode: 409, code: 'INTAKE_RECIPIENT_MISMATCH' },
    );
  }
  if (reason === 'walkup_identity_review_required') {
    throw Object.assign(
      new Error('This phone number matches an existing customer with different details. The office must confirm the customer before sending.'),
      { statusCode: 409, code: 'CUSTOMER_IDENTITY_REVIEW_REQUIRED' },
    );
  }
}

function walkupEstimateSmsOverrides(options) {
  if (!options?.walkupTechEstimateSend) return {};
  return {
    entryPoint: 'tech_walkup_estimate_send',
    consentBasis: {
      status: 'transactional_allowed',
      source: 'captured_on_tech_device',
      capturedAt: options.walkupTechEstimateSend.consentAt,
    },
  };
}

async function mutateManualAttemptOnDb(dbConn, estimateId, attempt, mutator, onLockedRow = null) {
  if (!attempt && !onLockedRow) return;
  const run = (fn) => (typeof dbConn.transaction === 'function' ? dbConn.transaction(fn) : fn(dbConn));
  await run(async (trx) => {
    const row = await trx('estimates').where({ id: estimateId }).forUpdate().first();
    const data = parseStoredEstimateJson(row?.estimate_data);
    if (onLockedRow) onLockedRow(row, data);
    if (!attempt) return;
    const current = Array.isArray(data.manualSendAttempts) ? data.manualSendAttempts : [];
    data.manualSendAttempts = mutator(current);
    await trx('estimates').where({ id: estimateId }).update({ estimate_data: JSON.stringify(data) });
  });
}

async function dispatchCustomSenderWithEmailOnlyGuard(dbConn, customSendFn, estimate, sendMethod, options) {
  if (sendMethod === 'email') return customSendFn(estimate, sendMethod, options);
  const { checkWalkupEmailOnlySms } = require('./messaging/validators/walkup-email-only');
  const verdict = await checkWalkupEmailOnlySms({
    channel: 'sms',
    audience: estimate?.customer_id ? 'customer' : 'lead',
    estimateId: estimate?.id,
    customerId: estimate?.customer_id || undefined,
    to: estimate?.customer_phone,
  }, null, null, dbConn);
  if (verdict.ok) return customSendFn(estimate, sendMethod, options);
  const smsBlock = { ok: false, blocked: true, code: verdict.code, error: verdict.reason };
  if (sendMethod === 'sms') return { sent: false, channels: { sms: smsBlock } };
  const emailOut = await customSendFn(estimate, 'email', options);
  return { ...emailOut, channels: { ...(emailOut?.channels || {}), sms: smsBlock } };
}

function wrapCustomSenderForAttempt(dbConn, customSendFn) {
  return async (estimate, sendMethod, options = {}) => {
    const attempt = options.manualAttempt;
    await mutateManualAttemptOnDb(dbConn, estimate.id, attempt, (list) => {
      const prior = list.find((e) => e.key === attempt.key);
      const started = { ...prior, ...attempt, startedAt: new Date().toISOString(), channels: {} };
      return [...list.filter((e) => e.key !== attempt.key), started].slice(-20);
    }, (row, data) => {
      const reason = verifyWalkupDeliveryUnderClaim(row, data, sendMethod, options);
      if (reason) throwWalkupClaimAbort(reason);
    });
    const result = await dispatchCustomSenderWithEmailOnlyGuard(dbConn, customSendFn, estimate, sendMethod, options);
    const uncertain = Object.values(result?.channels || {}).some((ch) => ch?.uncertain);
    const patch = uncertain
      ? { channels: result?.channels || {} }
      : { result, completedAt: new Date().toISOString() };
    await mutateManualAttemptOnDb(dbConn, estimate.id, attempt, (list) => (
      list.map((e) => (e.key === attempt.key && e.binding === attempt.binding ? { ...e, ...patch } : e))
    ));
    return uncertain ? { ...result, uncertain: true } : result;
  };
}

function resolveWalkupAttemptKey(body) {
  const raw = body?.idempotencyKey || body?.idempotency_key || body?.sendAttemptId || '';
  // The page keeps one key per send, so a retry after a lost answer never sends the quote twice.
  if (typeof raw === 'string' && SEND_KEY_RE.test(raw)) return raw;
  throw new WalkupError(400, 'Valid idempotency key is required.', 'INVALID_IDEMPOTENCY_KEY');
}

async function assertWalkupEstimateSendableForIntake(trx, intake, estimate, binding, channel) {
  const resolvedByOffice = await isIdentityConflictResolvedByOffice(trx, estimate, intake, binding);
  if (!resolvedByOffice) {
    throw new WalkupError(
      409,
      'This phone number matches an existing customer with different details. The office has been notified to confirm the customer before sending.',
      'CUSTOMER_IDENTITY_REVIEW_REQUIRED',
    );
  }
  const expectedCustomerId = binding.identityConflict ? (estimate.customer_id || null) : binding.effectiveCustomerId;
  if (String(estimate.customer_id || '') !== String(expectedCustomerId || '')) {
    throw new WalkupError(409, 'Estimate customer no longer matches this walk-up intake.', 'INTAKE_CUSTOMER_MISMATCH');
  }
  if (!estimateMatchesConsentedRecipients(estimate, channel, intake.consent_phone_normalized, intake.submitted_email)) {
    throw new WalkupError(
      409,
      'Estimate recipient no longer matches the customer consent captured on this walk-up intake.',
      'INTAKE_RECIPIENT_MISMATCH',
    );
  }
  return { expectedCustomerId, identityConflictUnresolved: !resolvedByOffice };
}

async function reserveWalkupSendSlot({ database, intakeId, technician, isAdmin, channel, attemptKey, now, at, onRoute }) {
  return database.transaction(async (trx) => {
    const intake = await loadScopedIntake({
      database: trx, intakeId, technicianId: technician.id, isAdmin, now, forUpdate: true, onRoute,
    });
    validateSendChannelForIntake(intake, channel, { checkCap: false });
    if (!intake.estimate_id) throw new WalkupError(400, 'Save an estimate before sending.', 'ESTIMATE_NOT_SAVED');
    const estimate = await trx('estimates').where({ id: intake.estimate_id }).first();
    if (!estimate || estimate.archived_at) throw new WalkupError(404, 'Estimate not found.', 'ESTIMATE_NOT_FOUND');
    if (estimate.status === 'sending') {
      throw new WalkupError(409, 'This estimate is already being sent. Wait a moment and retry.', 'ESTIMATE_ALREADY_SENDING');
    }
    const estData = parseStoredEstimateJson(estimate.estimate_data);
    const binding = await resolveIntakeCustomerBinding(intake, trx);
    const { expectedCustomerId, identityConflictUnresolved } = await assertWalkupEstimateSendableForIntake(
      trx, intake, estimate, binding, channel,
    );
    const attempts = estData?.manualSendAttempts;
    const isReplayKey = Array.isArray(attempts) && attempts.some((entry) => entry?.key === attemptKey);
    if (!isReplayKey && Number(intake.send_count || 0) >= WALKUP_MAX_SENDS) {
      throw new WalkupError(429, `Maximum ${WALKUP_MAX_SENDS} sends per walk-up intake reached.`, 'SEND_CAP_REACHED');
    }
    if (!isReplayKey) {
      await trx('tech_walkup_intakes')
        .where({ id: intake.id })
        .update({ send_count: Number(intake.send_count || 0) + 1, updated_at: at });
    }
    return { intake, estimate, expectedCustomerId, identityConflictUnresolved, incremented: !isReplayKey };
  });
}

async function refundWalkupSendSlot(database, intakeId) {
  await database('tech_walkup_intakes')
    .where({ id: intakeId })
    .where('send_count', '>', 0)
    .decrement('send_count', 1)
    .catch(() => {});
}

// What the page confirmed goes with it: the version, every home of a group, the palm count, and a flagged price they checked.
function buildOfficeHandlerSendBody(channel, attemptKey, rawBody) {
  return {
    sendMethod: channel,
    idempotencyKey: attemptKey,
    ...(rawBody?.expectedEditVersion ? { expectedEditVersion: rawBody.expectedEditVersion } : {}),
    ...(isPlainObject(rawBody?.groupVersions) ? { groupVersions: rawBody.groupVersions } : {}),
    ...(rawBody?.acknowledgeEngineReview === true ? { acknowledgeEngineReview: true } : {}),
    ...(rawBody?.confirmedPalmCount !== undefined ? { confirmedPalmCount: rawBody.confirmedPalmCount } : {}),
  };
}

function isPreDispatchRejection(reply) {
  if (!reply || reply.status < 400) return false;
  if (reply.status === 409 && reply.json?.code === 'SEND_OUTCOME_UNCERTAIN') return true;
  return !reply.json?.channels;
}

function stopEmailAnswer(json) {
  const { sent, channels } = asObjOrNull(json) || {};
  return { fallbackEmailed: sent === true || channels?.email?.ok === true, emailChannels: channels || {} };
}

// The email goes instead of the text only while the estimate still says what the technician reviewed. The text try left its
// own marks on the row, so the offer is compared, and the send then holds the row to this exact version.
async function tryStopEmailFallbackViaOfficeHandler({ executeEstimateSend, database, reserved, technician, attemptKey, body, sendEstimate, extraSendOptions, replayed }) {
  const { estimateOfferVersion } = require('./estimate-offer-version');
  const current = await database('estimates').where({ id: reserved.intake.estimate_id }).first();
  const key = `${attemptKey}:stop-email`;
  // A second tap after a lost answer: the email this send already tried says how it went.
  const earlier = (parseStoredEstimateJson(current?.estimate_data).manualSendAttempts || []).find((attempt) => attempt.key === key);
  if (earlier) return stopEmailAnswer(earlier.result || { channels: { email: { ok: false, uncertain: true } } });
  // A repeated tap that finds no email tried cannot tell what was reviewed back then, so it starts none.
  if (replayed || !current || estimateOfferVersion(current) !== estimateOfferVersion(reserved.estimate)) return { fallbackEmailed: false, emailChannels: {} };
  const expectedEditVersion = require('./admin-estimate-persistence').estimateEditVersion(current);
  const fb = await executeEstimateSend({
    database,
    estimateId: reserved.intake.estimate_id,
    technicianId: technician.id,
    sendFn: sendEstimate || null,
    body: buildOfficeHandlerSendBody('email', key, { ...body, expectedEditVersion }),
    extraSendOptions,
  });
  return stopEmailAnswer(fb.json);
}

function sendFailureReasonFromChannels(channels) {
  const sms = isPlainObject(channels.sms) ? channels.sms : {};
  const email = isPlainObject(channels.email) ? channels.email : {};
  return sms.code || sms.error || email.error || 'send failed';
}

async function finalizeWalkupSendCounters({ database, reserved, technician, at, channels, delivered, hitStop, fallbackEmailed }) {
  if (delivered) {
    await database('tech_walkup_intakes')
      .where({ id: reserved.intake.id })
      .update({ first_sent_at: reserved.intake.first_sent_at || at, last_sent_at: at, updated_at: at });
  }
  if (!hitStop && delivered) return;
  await ringSendFailedAlert({
    intake: reserved.intake,
    estimate: reserved.estimate,
    technicianName: technician.name,
    reason: sendFailureReasonFromChannels(channels),
    fallbackEmailed: fallbackEmailed || channels.email?.ok === true,
  });
}

async function throwPreDispatchRejection(database, reserved, primary) {
  if (reserved.incremented) await refundWalkupSendSlot(database, reserved.intake.id);
  const json = isPlainObject(primary.json) ? primary.json : {};
  const code = json.code || (primary.status === 409 ? 'ESTIMATE_ALREADY_SENDING' : 'SEND_REJECTED');
  const extra = json.channels ? { channels: json.channels } : {};
  const message = code === 'ENGINE_REVIEW_REQUIRED' ? clientEstimates.reviewMessage(json.error, reserved.estimate) : json.error;
  throw new WalkupError(primary.status, message || 'Estimate could not be sent.', code, extra);
}

function shouldAttemptStopEmailFallback({ primarySent, smsChannel, hitStop, channel, intake }) {
  return !primarySent && !smsChannel.uncertain && hitStop && channel === 'sms' && Boolean(intake.submitted_email);
}

function computeNextSendCount(reserved) {
  const prev = Number(reserved.intake.send_count || 0);
  if (!reserved.incremented) return prev;
  return prev + 1;
}

function normalizeWalkupSendArgs(opts) {
  return {
    database: opts.database || db,
    intakeId: opts.intakeId,
    technician: opts.technician,
    isAdmin: opts.isAdmin === true,
    channel: opts.channel || 'sms',
    body: opts.body || {},
    now: opts.now || (() => new Date()),
    sendEstimate: opts.sendEstimate || null,
    onRoute: opts.onRoute === true,
  };
}

function buildWalkupSendResponse({ delivered, uncertain, replayed, fallbackEmailed, hitStop, sendCount, channels }) {
  return {
    ok: delivered,
    sent: delivered,
    ...(uncertain ? { uncertain: true } : {}),
    ...(replayed ? { replayed: true } : {}),
    fallbackEmailed,
    stoppedSms: hitStop,
    sendCount,
    maxSends: WALKUP_MAX_SENDS,
    channels,
  };
}

async function sendWalkupEstimate(opts) {
  const { database, intakeId, technician, isAdmin, channel, body, now, sendEstimate, onRoute } = normalizeWalkupSendArgs(opts);
  const at = now();
  const attemptKey = resolveWalkupAttemptKey(body);
  if (clientEstimates.isClientScopeId(intakeId)) {
    return clientEstimates.sendClientEstimate({ database, scopeId: intakeId, technician, isAdmin, channel, attemptKey, body, sendEstimate });
  }
  const reserved = await reserveWalkupSendSlot({ database, intakeId, technician, isAdmin, channel, attemptKey, now, at, onRoute });
  const { executeEstimateSend } = require('../routes/admin-estimates');
  const extraSendOptions = {
    now,
    serverPricesOnly: onRoute,
    homesReviewed: onRoute && body.acknowledgeEngineReview === true,
    walkupTechEstimateSend: {
      intakeId: reserved.intake.id,
      consentAt: new Date(reserved.intake.consent_at).toISOString(),
      consentedPhone: reserved.intake.consent_phone_normalized,
      consentedEmail: reserved.intake.submitted_email || '',
      expectedCustomerId: reserved.expectedCustomerId,
      identityConflictUnresolved: reserved.identityConflictUnresolved,
    },
  };
  const primary = await executeEstimateSend({
    database,
    estimateId: reserved.intake.estimate_id,
    technicianId: technician.id,
    sendFn: sendEstimate,
    // A flagged price on a walk-up quote stays with the office; a client's own estimate is the technician's to check.
    body: buildOfficeHandlerSendBody(channel, attemptKey, isAdmin || onRoute ? body : { ...body, acknowledgeEngineReview: undefined }),
    extraSendOptions,
  });

  if (isPreDispatchRejection(primary)) await throwPreDispatchRejection(database, reserved, primary);

  const primaryJson = asObjOrNull(primary.json) || {};
  let channels = asObjOrNull(primaryJson.channels) || {};
  const smsChannel = asObjOrNull(channels.sms) || {};
  const hitStop = STOP_SMS_CODES.has(smsChannel.code);
  let fallbackEmailed = false;
  if (shouldAttemptStopEmailFallback({ primarySent: primaryJson.sent, smsChannel, hitStop, channel, intake: reserved.intake })) {
    const fb = await tryStopEmailFallbackViaOfficeHandler({
      executeEstimateSend, database, reserved, technician, attemptKey, body, sendEstimate, extraSendOptions, replayed: primaryJson.replayed === true,
    });
    fallbackEmailed = fb.fallbackEmailed;
    channels = { ...channels, ...fb.emailChannels };
  }

  const uncertain = Object.values(channels).some((ch) => Boolean(ch && ch.uncertain));
  const delivered = Boolean(primaryJson.sent || fallbackEmailed);

  if (primaryJson.replayed !== true) {
    await finalizeWalkupSendCounters({
      database, reserved, technician, at, channels, delivered, hitStop, fallbackEmailed,
    });
  }

  return buildWalkupSendResponse({
    delivered,
    uncertain,
    replayed: primaryJson.replayed === true,
    fallbackEmailed,
    hitStop,
    sendCount: computeNextSendCount(reserved),
    channels,
  });
}

async function consumeDailyPropertyLookupSlot({ database = db, technicianId, cap = dailyLookupCap(), now = () => new Date() }) {
  const etDate = etDateString(now());
  const rows = await database.raw(
    `INSERT INTO tech_property_lookup_daily (technician_id, et_date, lookup_count, updated_at)
     VALUES (?, ?, 1, NOW())
     ON CONFLICT (technician_id, et_date) DO UPDATE
       SET lookup_count = tech_property_lookup_daily.lookup_count + 1,
           updated_at = NOW()
       WHERE tech_property_lookup_daily.lookup_count < ?
     RETURNING lookup_count`,
    [technicianId, etDate, cap],
  );
  const count = rows?.rows?.[0]?.lookup_count;
  if (count == null) {
    throw new WalkupError(
      429,
      `Daily property lookup limit reached (${cap}/day). Ask the office to run additional lookups.`,
      'TECH_LOOKUP_CAP_REACHED',
      { cap },
    );
  }
  return { allowed: true, count: Number(count), cap };
}

module.exports = {
  WALKUP_CONSENT_VERSION,
  WALKUP_CONSENT_TEXT,
  WALKUP_ACCESS_TTL_MS,
  WALKUP_MAX_SENDS,
  DEFAULT_DAILY_LOOKUP_CAP,
  ALLOWLISTED_PRICING_CONFIG_KEYS,
  WalkupError,
  dailyLookupCap,
  walkupDraftEstimateId,
  isCustomerCorroboratedByContact,
  pickCorroboratedWalkupCustomer,
  resolveIntakeCustomerBinding,
  estimateMatchesConsentedRecipients,
  buildOfficeHandlerSendBody,
  clientPriceTerms,
  verifyWalkupDeliveryUnderClaim,
  throwWalkupClaimAbort,
  walkupEstimateSmsOverrides,
  wrapCustomSenderForAttempt,
  findAddressMatchInSavepoint,
  findAllCustomersByPhone,
  findOpenLeadForWalkup,
  validateIntakeInput,
  createWalkupIntake,
  loadScopedIntake,
  presentScopedIntake,
  buildScopedEstimateBody,
  saveWalkupEstimate,
  loadScopedEditSource,
  sendWalkupEstimate,
  consumeDailyPropertyLookupSlot,
};
