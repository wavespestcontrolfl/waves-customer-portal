/**
 * Quote QR walk-up tech intake & scoped full-estimator service (GATE_WALKUP_TECH_ESTIMATE).
 *
 * Security & consent invariants (owner 2026-12-20 + Fable design attack):
 *  - Server owns consent text & version; unknown versions are rejected.
 *  - Existing-customer match NEVER overwrites stored customer fields; customer screen
 *    gets an identical response on match vs new customer.
 *  - Sold by creditCreator runs ONLY when customer_was_created && !matched && !open_lead.
 *  - typed_by_tech === true restricts estimate delivery strictly to email.
 *  - Any-hour SMS exemption applies ONLY on first send, within 2h of consent_at, to the
 *    exact consented normalized phone, and NEVER skips STOP/opt-out (prior STOP falls
 *    back to email + office alert).
 *  - Customer, estimate, and recipient ids are derived strictly from the intake row.
 *  - Tech discounts, credits, setup-fee waivers, custom lines, and downward overrides
 *    are refused server-side.
 *  - Caps: 3 sends per intake; 20 fresh property lookups per tech per ET day.
 */
const db = require('../models/db');
const logger = require('./logger');
const { normalizeLeadAddress, formatAddress } = require('../utils/address-normalizer');
const { cleanEmail, cleanText } = require('../utils/intake-normalize');
const { properCase } = require('../utils/name-case');
const { phoneIdentityKey } = require('../utils/phone');
const { etDateString } = require('../utils/datetime-et');
const { OPEN_LEAD_STATUSES } = require('./lead-statuses');
const { findCustomersAtAddress } = require('./customer-address-match');
const { creditCreator } = require('./estimate-sold-by');
const {
  normalizeLeadWebhookPhone,
  resolveWalkupLeadSourceId,
  resolveLeadCityAndLocation,
  findExistingCustomerByPhone,
  createLeadCustomer,
} = require('./lead-webhook-intake');
const { WALKUP_CONSENT_EXEMPTION_WINDOW_MS } = require('./messaging/validators/send-window');
const { ringExistingMatchAlert, ringSendFailedAlert } = require('./tech-walkup-alerts');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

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
  'lawn_pricing_v2',
  'onetime_flea',
  'onetime_boracare',
  'termite_rental',
  'termite_annual_plan',
  'rodent_dead_animal_removal',
  'rodent_bait_brackets',
  'rodent_setup_fee',
  'rodent_waveguard',
  'mosquito_misting_pricing',
  'palm_pricing',
  'general_pest',
  'mosquito',
  'rodent_trapping',
  'rodent_exclusion',
  'termite_bait',
  'termite_liquid',
  'tree_shrub',
  'palm_nutrition',
  'palm_injection',
  'bed_bug',
  'wdo',
  'pre_slab',
  'fire_ant',
  'flea_tick',
]);

class WalkupError extends Error {
  constructor(status, message, code = null, extra = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

function dailyLookupCap() {
  const parsed = Number(process.env.TECH_DAILY_PROPERTY_LOOKUP_CAP || DEFAULT_DAILY_LOOKUP_CAP);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : DEFAULT_DAILY_LOOKUP_CAP;
}

function validateIntakeContact(body) {
  const firstName = properCase(cleanText(body.firstName || '', 80));
  const lastName = properCase(cleanText(body.lastName || '', 80));
  if (!firstName || !lastName) throw new WalkupError(400, 'First and last name are required.', 'NAME_REQUIRED');
  const normalizedPhone = normalizeLeadWebhookPhone(body.phone || '');
  if (!normalizedPhone) throw new WalkupError(400, 'Valid phone number is required.', 'INVALID_PHONE');
  const typedByTech = body.typedByTech === true;
  const email = cleanEmail(body.email || '') || null;
  if (email && !EMAIL_RE.test(email)) throw new WalkupError(400, 'Valid email address is required.', 'INVALID_EMAIL');
  if (typedByTech && !email) {
    throw new WalkupError(400, 'Email is required when the technician types on the customer\'s behalf.', 'EMAIL_REQUIRED_TYPED_BY_TECH');
  }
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
  return {
    idempotencyKey,
    ...validateIntakeContact(body),
    ...validateIntakeAddress(body),
  };
}

async function findAddressMatchInSavepoint(trx, fullAddress, zip) {
  if (!fullAddress) return [];
  try {
    const run = (conn) => findCustomersAtAddress(conn, fullAddress, { zip: zip || null });
    const res = typeof trx.transaction === 'function' ? await trx.transaction(run) : await run(trx);
    return Array.isArray(res) ? res : [];
  } catch (err) {
    logger.warn(`[tech-walkup] address match lookup failed: ${err.code || err.name || 'error'}`);
    return [];
  }
}

async function findOpenLeadForWalkup(trx, phoneFormatted, existingCustomerId) {
  return trx('leads')
    .whereNull('deleted_at')
    .whereIn('status', OPEN_LEAD_STATUSES)
    .where(function matchContact() {
      this.where('phone', phoneFormatted);
      if (existingCustomerId) this.orWhere('customer_id', existingCustomerId);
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

async function resolveOrInsertWalkupLead(trx, { input, customerId, existingCustomerId, leadSource, resolvedCity, technician, at }) {
  const openLead = await findOpenLeadForWalkup(trx, input.normalizedPhone.phoneFormatted, existingCustomerId || null);
  if (openLead?.id) {
    return { leadId: openLead.id, hadOpenLeadMatch: true };
  }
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
    }),
    first_contact_at: at,
    first_contact_channel: 'field_observation',
    status: 'new',
    customer_id: customerId,
    is_residential: true,
    assigned_to: technician.id,
  }).returning('*');
  return { leadId: newLead?.id || null, hadOpenLeadMatch: false };
}

async function resolveOrCreateWalkupRecords(trx, { input, leadSource, resolvedCity, location, technician, at }) {
  const phoneFormatted = input.normalizedPhone.phoneFormatted;
  await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?))', ['walkup-intake-phone', phoneFormatted]);
  const existingCustomer = await findExistingCustomerByPhone(phoneFormatted, { database: trx, forUpdate: true });
  const addressMatches = await findAddressMatchInSavepoint(trx, input.fullAddress, input.normalizedAddress.zip);

  let customerId = existingCustomer?.id || null;
  const customerWasCreated = !existingCustomer;
  if (customerWasCreated) {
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
    customerId = created.customer.id;
  }

  const { leadId, hadOpenLeadMatch } = await resolveOrInsertWalkupLead(trx, {
    input,
    customerId,
    existingCustomerId: existingCustomer?.id || null,
    leadSource,
    resolvedCity,
    technician,
    at,
  });

  return {
    customerId,
    leadId,
    customerWasCreated,
    hadExistingCustomerMatch: Boolean(existingCustomer || addressMatches.length > 0),
    hadOpenLeadMatch,
    resolvedCity,
  };
}

/**
 * Create a walk-up intake row + new_lead customer (when no existing phone match)
 * + lead row (when no open lead match). Returns an identical neutral shape for
 * both matched and new prospects so the customer screen never leaks existing status.
 */
async function createWalkupIntake({ database = db, technician, body, now = () => new Date() }) {
  const input = validateIntakeInput(body);
  const at = now();
  const leadSource = { source: 'tech_walkup', detail: 'Tech walk-up intake', channel: 'field_observation', area: '' };
  const { resolvedCity, location } = resolveLeadCityAndLocation({ normalizedAddress: input.normalizedAddress, leadSource });

  const outcome = await database.transaction(async (trx) => {
    await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?))', ['walkup-intake-idem', input.idempotencyKey]);
    const prior = await trx('tech_walkup_intakes').where({ idempotency_key: input.idempotencyKey }).first();
    if (prior) {
      if (String(prior.technician_id) !== String(technician.id)) {
        throw new WalkupError(409, 'This request key belongs to another session.', 'IDEMPOTENCY_CONFLICT');
      }
      return { intake: prior, replayed: true };
    }

    const resolved = await resolveOrCreateWalkupRecords(trx, { input, leadSource, resolvedCity, location, technician, at });
    const [intake] = await trx('tech_walkup_intakes')
      .insert(buildWalkupIntakeInsert(input, resolved, technician, at))
      .returning('*');
    return { intake, replayed: false };
  });

  if (!outcome.replayed && (outcome.intake.had_existing_customer_match || outcome.intake.had_open_lead_match)) {
    await ringExistingMatchAlert({
      intake: outcome.intake,
      technicianName: technician.name,
      hasExistingCustomer: outcome.intake.had_existing_customer_match,
      hasOpenLead: outcome.intake.had_open_lead_match,
    });
  }

  // Identical response for matched and newly-created prospects (no existence leak).
  return { ok: true, intakeId: outcome.intake.id, expiresAt: outcome.intake.expires_at };
}

async function loadScopedIntake({ database = db, intakeId, technicianId, isAdmin = false, now = () => new Date(), forUpdate = false }) {
  if (typeof intakeId !== 'string' || !UUID_RE.test(intakeId)) {
    throw new WalkupError(404, 'Walk-up intake not found.', 'INTAKE_NOT_FOUND');
  }
  const query = database('tech_walkup_intakes').where({ id: intakeId });
  if (forUpdate) query.forUpdate();
  const intake = await query.first();
  if (!intake) throw new WalkupError(404, 'Walk-up intake not found.', 'INTAKE_NOT_FOUND');
  if (!isAdmin && String(intake.technician_id) !== String(technicianId)) {
    throw new WalkupError(404, 'Walk-up intake not found.', 'INTAKE_NOT_FOUND');
  }
  if (intake.revoked_at) {
    throw new WalkupError(410, 'This walk-up intake was revoked.', 'INTAKE_REVOKED');
  }
  if (new Date(intake.expires_at).getTime() <= now().getTime()) {
    throw new WalkupError(410, 'This walk-up intake has expired (24-hour limit).', 'INTAKE_EXPIRED');
  }
  return intake;
}

function presentScopedIntake(intake, { canRaiseEstimatePrices = false } = {}) {
  const normalized = normalizeLeadWebhookPhone(intake.consent_phone_normalized);
  const smsEligible = Boolean(normalized?.isSmsEligible);
  return {
    intakeId: intake.id,
    estimateId: intake.estimate_id || null,
    firstName: intake.submitted_first_name,
    lastName: intake.submitted_last_name,
    customerName: `${intake.submitted_first_name} ${intake.submitted_last_name}`.trim(),
    phone: intake.consent_phone_normalized,
    email: intake.submitted_email || '',
    address: intake.submitted_address,
    unit: intake.submitted_unit || '',
    city: intake.submitted_city || '',
    state: intake.submitted_state || 'FL',
    zip: intake.submitted_zip || '',
    typedByTech: intake.typed_by_tech === true,
    smsAllowed: intake.typed_by_tech !== true && smsEligible,
    emailAllowed: Boolean(intake.submitted_email),
    sendCount: Number(intake.send_count || 0),
    maxSends: WALKUP_MAX_SENDS,
    firstSentAt: intake.first_sent_at || null,
    expiresAt: intake.expires_at,
    canRaiseEstimatePrices,
  };
}

const FORBIDDEN_TECH_BODY_KEYS = [
  'discount',
  'discounts',
  'manualDiscount',
  'manual_discount',
  'manualDiscountType',
  'manualDiscountValue',
  'manualDiscountPreset',
  'manualDiscountLabel',
  'manualDiscountInternalReason',
  'discountPct',
  'discountCode',
  'appliedDiscounts',
  'serviceSpecificDiscountKeys',
  'serviceSpecificDiscounts',
  'serviceSpecificCredits',
  'serviceCredits',
  'operatorPriceAdjustment',
  'linePriceOverrides',
  'firstVisitDiscount',
  'firstVisitDiscountAmount',
  'operatorFirstVisitDiscount',
  'waiveWaveGuardSetupFee',
  'waiveSetupFee',
  'operatorSetupFeeWaiver',
  'credits',
  'customLines',
  'customLineItems',
  'priceOverride',
  'groupWithEstimateId',
  'estimateGroupId',
  'estimate_group_id',
  'moveId',
  'moveEstimateId',
];

function isEmptyManualDiscountObj(value) {
  const type = String(value.type || '').trim().toUpperCase();
  const num = Number(value.value || 0);
  const amount = Number(value.amount || 0);
  return (!type || type === 'NONE') && num <= 0 && amount <= 0 && !value.preset && !value.discount_key;
}

function hasNonEmptyAdjustment(key, value) {
  if (value == null || value === false || value === 0 || value === '') return false;
  if (key === 'manualDiscountType' && String(value).trim().toUpperCase() === 'NONE') return false;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === 'object') {
    if (Object.keys(value).length === 0) return false;
    if ((key === 'manualDiscount' || key === 'manual_discount') && isEmptyManualDiscountObj(value)) return false;
    return true;
  }
  return true;
}

function collectPricingContainers(body) {
  const ed = body.estimateData && typeof body.estimateData === 'object' ? body.estimateData : null;
  const er = ed?.engineRequest && typeof ed.engineRequest === 'object' ? ed.engineRequest : null;
  return [
    body,
    body.options,
    body.inputs,
    body.engineInputs,
    body.engineRequest,
    body.engineRequest?.options,
    body.engineRequest?.inputs,
    ed,
    ed?.inputs,
    ed?.options,
    ed?.engineInputs,
    ed?.result,
    er,
    er?.options,
    er?.inputs,
  ];
}

function assertNoForbiddenTechPricingAdjustments(body = {}) {
  if (!body || typeof body !== 'object') return;
  for (const box of collectPricingContainers(body)) {
    if (!box || typeof box !== 'object') continue;
    for (const key of FORBIDDEN_TECH_BODY_KEYS) {
      if (hasNonEmptyAdjustment(key, box[key])) {
        throw new WalkupError(
          403,
          'Technicians cannot apply discounts, credits, fee waivers, custom lines, or price overrides.',
          'TECH_PRICING_ADJUSTMENT_FORBIDDEN',
        );
      }
    }
  }
}

async function resolveSafeLeadIdForWalkupCreate(database, intake) {
  // Never pass a pre-existing matched lead (or any lead that already owns an estimate)
  // into createOrReuseAdminEstimate: its linked-draft branch would overwrite/grant access
  // to an office or other-tech draft on that lead.
  if (!intake.lead_id || intake.had_open_lead_match === true) return undefined;
  const lead = await database('leads').where({ id: intake.lead_id }).first('id', 'estimate_id');
  if (!lead || lead.estimate_id) return undefined;
  return intake.lead_id;
}

function buildScopedEstimateBody(intake, rawBody = {}, { leadIdForCreate = undefined } = {}) {
  const {
    customerId: _c, leadId: _l, customerName: _n, customerPhone: _p, customerEmail: _e,
    groupWithEstimateId: _g, estimateGroupId: _eg, estimate_group_id: _eg2,
    moveId: _m, moveEstimateId: _m2, operatorSetupFeeWaiver: _w, operatorFirstVisitDiscount: _f,
    ...rest
  } = rawBody;
  return {
    ...rest,
    customerId: intake.customer_id,
    leadId: leadIdForCreate,
    customerName: `${intake.submitted_first_name} ${intake.submitted_last_name}`.trim(),
    customerPhone: intake.consent_phone_normalized,
    customerEmail: intake.submitted_email || '',
    address: intake.submitted_address,
    billByInvoice: false,
  };
}

function stripScopedEstimateResponse(estimate) {
  if (!estimate) return null;
  const { stripInternalMarginFieldsDeep } = require('../routes/estimate-public');
  const raw = typeof stripInternalMarginFieldsDeep === 'function'
    ? stripInternalMarginFieldsDeep(estimate)
    : { ...estimate };
  return {
    id: raw.id,
    status: raw.status,
    editVersion: raw.editVersion || null,
    monthlyTotal: raw.monthly_total ?? raw.monthlyTotal ?? null,
    annualTotal: raw.annual_total ?? raw.annualTotal ?? null,
    onetimeTotal: raw.onetime_total ?? raw.onetimeTotal ?? null,
    address: raw.address,
    viewUrl: raw.token ? `/estimate/${raw.token}` : null,
  };
}

function intakeEarnsCreatorCredit(intake) {
  return intake.customer_was_created === true
    && intake.had_existing_customer_match !== true
    && intake.had_open_lead_match !== true;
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
  if (!isAdmin) assertNoForbiddenTechPricingAdjustments(body);
  const intake = await loadScopedIntake({ database, intakeId, technicianId: technician.id, isAdmin, now });
  const persistence = require('./admin-estimate-persistence');
  const priceRaiseAllowed = isAdmin || technician.can_raise_estimate_prices === true;

  let saved;
  if (estimateId) {
    if (!intake.estimate_id || String(intake.estimate_id) !== String(estimateId)) {
      throw new WalkupError(404, 'Estimate not found for this walk-up intake.', 'ESTIMATE_NOT_FOUND');
    }
    const scopedBody = buildScopedEstimateBody(intake, body);
    saved = await persistence.reviseAdminEstimate({
      database,
      estimateId,
      body: scopedBody,
      technicianId: technician.id,
      technician,
      now,
      requireLivePricing: true,
      waiveSetupFeeAllowed: false,
      priceRaiseAllowed,
    });
  } else {
    if (intake.estimate_id) {
      throw new WalkupError(409, 'This walk-up intake already has a saved estimate. Revise it instead.', 'INTAKE_ESTIMATE_EXISTS');
    }
    const leadIdForCreate = await resolveSafeLeadIdForWalkupCreate(database, intake);
    const scopedBody = buildScopedEstimateBody(intake, body, { leadIdForCreate });
    saved = await persistence.createOrReuseAdminEstimate({
      database,
      body: scopedBody,
      technicianId: technician.id,
      technician,
      now,
      requireLivePricing: true,
      moveAllowed: false,
      waiveSetupFeeAllowed: false,
      priceRaiseAllowed,
    });
  }

  const estimate = saved.estimate;
  await database.transaction(async (trx) => {
    if (!intake.estimate_id && estimate?.id) {
      await trx('tech_walkup_intakes')
        .where({ id: intake.id })
        .update({ estimate_id: estimate.id, updated_at: now() });
    }
    if (intakeEarnsCreatorCredit(intake) && estimate?.id) {
      await creditCreator(trx, estimate, { technicianId: intake.technician_id, now });
    }
  });

  const { estimateEditVersion } = persistence;
  return {
    ...stripScopedEstimateResponse(estimate),
    editVersion: typeof estimateEditVersion === 'function' ? estimateEditVersion(estimate) : null,
    reused: saved.reused === true,
  };
}

function parseStoredEstimateJson(raw) {
  if (typeof raw !== 'string') return raw || {};
  try { return JSON.parse(raw); } catch { return {}; }
}

function buildScopedEditSourcePayload({ intake, estimate, estData, block, editVersion, canRaise }) {
  const { stripInternalMarginFieldsDeep } = require('../routes/estimate-public');
  const cleanResult = estData.inputs && estData.result ? stripInternalMarginFieldsDeep(estData.result) : null;
  return {
    id: estimate.id,
    status: estimate.status,
    editable: !block,
    editVersion,
    blockReason: block ? block.message : null,
    customerId: intake.customer_id,
    customerName: `${intake.submitted_first_name} ${intake.submitted_last_name}`.trim(),
    customerPhone: intake.consent_phone_normalized,
    customerEmail: intake.submitted_email || null,
    address: intake.submitted_address,
    notes: '',
    serviceInterest: estimate.service_interest || null,
    showOneTimeOption: !!estimate.show_one_time_option,
    ...require('../config/feature-gates').lawnV2FeatureFlags(),
    priceRaiseAvailable: canRaise,
    billByInvoice: false,
    satelliteUrl: estimate.satellite_url || null,
    inputs: estData.inputs || null,
    result: cleanResult,
    engineProfile: estData.engineRequest?.profile || null,
    customer: null,
  };
}

async function loadScopedEditSource({ database = db, intakeId, estimateId, technician, isAdmin = false, now = () => new Date() }) {
  const intake = await loadScopedIntake({ database, intakeId, technicianId: technician.id, isAdmin, now });
  if (!intake.estimate_id || String(intake.estimate_id) !== String(estimateId)) {
    throw new WalkupError(404, 'Estimate not found for this walk-up intake.', 'ESTIMATE_NOT_FOUND');
  }
  const estimate = await database('estimates').where({ id: estimateId }).first();
  if (!estimate) throw new WalkupError(404, 'Estimate not found.', 'ESTIMATE_NOT_FOUND');
  const persistence = require('./admin-estimate-persistence');
  const estData = parseStoredEstimateJson(estimate.estimate_data);
  const block = persistence.estimateReviseBlock(estimate, estData, now());
  return buildScopedEditSourcePayload({
    intake,
    estimate,
    estData,
    block,
    editVersion: persistence.estimateEditVersion(estimate),
    canRaise: isAdmin || technician.can_raise_estimate_prices === true,
  });
}

function buildWalkupSendExemption(intake, estimate, at) {
  if (intake.typed_by_tech === true) return null;
  if (Number(intake.send_count || 0) !== 0) return null;
  const consentMs = new Date(intake.consent_at).getTime();
  if (!Number.isFinite(consentMs) || at.getTime() < consentMs) return null;
  if (at.getTime() - consentMs > WALKUP_CONSENT_EXEMPTION_WINDOW_MS) return null;
  const estPhoneKey = phoneIdentityKey(estimate.customer_phone);
  const consentPhoneKey = phoneIdentityKey(intake.consent_phone_normalized);
  if (!estPhoneKey || !consentPhoneKey || estPhoneKey !== consentPhoneKey) return null;
  return {
    intakeId: intake.id,
    consentAt: new Date(intake.consent_at).toISOString(),
    consentedPhone: intake.consent_phone_normalized,
    firstSendOnly: true,
    typedByTech: false,
  };
}

function validateSendChannelForIntake(intake, channel) {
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
  if (Number(intake.send_count || 0) >= WALKUP_MAX_SENDS) {
    throw new WalkupError(429, `Maximum ${WALKUP_MAX_SENDS} sends per walk-up intake reached.`, 'SEND_CAP_REACHED');
  }
}

const NON_SENDABLE_ESTIMATE_STATUSES = new Set(['accepted', 'declined', 'expired', 'archived']);

async function claimIntakeForSend({ database, intakeId, technician, isAdmin, channel, now, at }) {
  return database.transaction(async (trx) => {
    const intake = await loadScopedIntake({ database: trx, intakeId, technicianId: technician.id, isAdmin, now, forUpdate: true });
    validateSendChannelForIntake(intake, channel);
    if (!intake.estimate_id) throw new WalkupError(400, 'Save an estimate before sending.', 'ESTIMATE_NOT_SAVED');
    const estimate = await trx('estimates').where({ id: intake.estimate_id }).forUpdate().first();
    if (!estimate || estimate.archived_at) throw new WalkupError(404, 'Estimate not found.', 'ESTIMATE_NOT_FOUND');
    if (estimate.status === 'sending') {
      throw new WalkupError(409, 'This estimate is already being sent. Wait a moment and retry.', 'ESTIMATE_ALREADY_SENDING');
    }
    if (NON_SENDABLE_ESTIMATE_STATUSES.has(estimate.status)) {
      throw new WalkupError(409, 'This estimate can no longer be sent.', 'ESTIMATE_NOT_SENDABLE');
    }
    const priorStatus = estimate.status || 'draft';
    const claimedRows = await trx('estimates')
      .where({ id: estimate.id, status: priorStatus })
      .whereNull('archived_at')
      .update({ status: 'sending', updated_at: at });
    if (!claimedRows) {
      throw new WalkupError(409, 'This estimate is already being sent. Wait a moment and retry.', 'ESTIMATE_ALREADY_SENDING');
    }
    const exemption = buildWalkupSendExemption(intake, estimate, at);
    await trx('tech_walkup_intakes')
      .where({ id: intake.id })
      .update({ send_count: Number(intake.send_count || 0) + 1, updated_at: at });
    return {
      intake,
      estimate: { ...estimate, status: 'sending' },
      priorStatus,
      exemption,
    };
  });
}

async function releaseWalkupSendClaim({ database, estimateId, priorStatus, at }) {
  await database('estimates')
    .where({ id: estimateId, status: 'sending' })
    .update({ status: priorStatus || 'draft', updated_at: at })
    .catch((err) => {
      logger.warn(`[tech-walkup] failed to release sending claim for estimate ${estimateId}: ${err.message}`);
    });
}

async function tryStopEmailFallback(sender, scopedEstimate, sendOpts, intakeId) {
  try {
    const emailRes = await sender(scopedEstimate, 'email', sendOpts);
    const emailed = Boolean(emailRes?.channels?.email?.ok || emailRes?.sent);
    return { fallbackEmailed: emailed, emailRes };
  } catch (emailErr) {
    logger.warn(`[tech-walkup] STOP email fallback failed for intake ${intakeId}: ${emailErr.code || emailErr.name || 'error'}`);
    return { fallbackEmailed: false, emailRes: null };
  }
}

async function dispatchWalkupSend(sender, claimed, channel, now) {
  // Recipient always comes from the intake row, never the request body.
  const scopedEstimate = {
    ...claimed.estimate,
    status: 'sending',
    customer_id: claimed.intake.customer_id,
    customer_phone: claimed.intake.consent_phone_normalized,
    customer_email: claimed.intake.submitted_email || null,
  };
  const sendOpts = {
    now,
    claimState: { anchorClaimed: true },
    walkupTechEstimateSend: {
      intakeId: claimed.intake.id,
      consentAt: new Date(claimed.intake.consent_at).toISOString(),
      walkupConsentExemption: claimed.exemption,
    },
  };
  let result = null;
  let sendErr = null;
  try {
    result = await sender(scopedEstimate, channel, sendOpts);
  } catch (err) {
    sendErr = err;
  }
  const smsCode = result?.channels?.sms?.code;
  const hitStop = Boolean(smsCode && STOP_SMS_CODES.has(smsCode));
  let fallbackEmailed = false;
  if (hitStop && channel === 'sms' && claimed.intake.submitted_email) {
    const fb = await tryStopEmailFallback(sender, scopedEstimate, sendOpts, claimed.intake.id);
    fallbackEmailed = fb.fallbackEmailed;
    if (fallbackEmailed) result = { ...result, sent: true, fallbackEmailed: true, emailFallback: fb.emailRes };
  }
  return { result, sendErr, smsCode, hitStop, fallbackEmailed };
}

function failureReasonForSend({ sendErr, smsCode, result }) {
  return sendErr?.message || smsCode || result?.channels?.email?.error || 'send failed';
}

async function persistSendCounters({ database, intake, at, delivered, refundedHold }) {
  if (delivered) {
    await database('tech_walkup_intakes')
      .where({ id: intake.id })
      .update({ first_sent_at: intake.first_sent_at || at, last_sent_at: at, updated_at: at });
    return;
  }
  if (refundedHold) {
    await database('tech_walkup_intakes')
      .where({ id: intake.id })
      .where('send_count', '>', 0)
      .decrement('send_count', 1)
      .catch(() => {});
  }
}

function toSendError(sendErr) {
  return new WalkupError(sendErr.statusCode || 502, sendErr.message || 'Estimate send failed.', sendErr.code || 'SEND_FAILED');
}

async function settleWalkupSendOutcome({ database, claimed, channel, technician, at, outcome }) {
  const { result, sendErr, smsCode, hitStop, fallbackEmailed } = outcome;
  const delivered = !sendErr && Boolean(result?.sent || fallbackEmailed);
  const refundedHold = !delivered && smsCode === 'QUIET_HOURS_HOLD' && channel === 'sms';

  if (!delivered) {
    await releaseWalkupSendClaim({
      database,
      estimateId: claimed.estimate.id,
      priorStatus: claimed.priorStatus,
      at,
    });
  }
  await persistSendCounters({ database, intake: claimed.intake, at, delivered, refundedHold });

  if (hitStop || !delivered) {
    await ringSendFailedAlert({
      intake: claimed.intake,
      estimate: claimed.estimate,
      technicianName: technician.name,
      reason: failureReasonForSend(outcome),
      fallbackEmailed,
    });
  }
  if (sendErr) throw toSendError(sendErr);
  const prevCount = Number(claimed.intake.send_count || 0);
  return {
    ok: delivered,
    sent: delivered,
    fallbackEmailed,
    stoppedSms: hitStop,
    sendCount: refundedHold ? prevCount : prevCount + 1,
    maxSends: WALKUP_MAX_SENDS,
    channels: result?.channels || {},
  };
}

async function sendWalkupEstimate({
  database = db,
  intakeId,
  technician,
  isAdmin = false,
  channel = 'sms',
  now = () => new Date(),
  sendEstimate = null,
}) {
  const at = now();
  const claimed = await claimIntakeForSend({ database, intakeId, technician, isAdmin, channel, now, at });
  const sender = sendEstimate || require('../routes/admin-estimates').sendEstimateNow;
  const outcome = await dispatchWalkupSend(sender, claimed, channel, now);
  return settleWalkupSendOutcome({ database, claimed, channel, technician, at, outcome });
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
  validateIntakeInput,
  createWalkupIntake,
  loadScopedIntake,
  presentScopedIntake,
  assertNoForbiddenTechPricingAdjustments,
  buildWalkupSendExemption,
  saveWalkupEstimate,
  loadScopedEditSource,
  sendWalkupEstimate,
  consumeDailyPropertyLookupSlot,
};
