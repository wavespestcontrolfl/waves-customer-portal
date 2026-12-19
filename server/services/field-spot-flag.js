/**
 * Field "Spot & flag for office" cross-sell lead capture (owner 2026-12-01).
 *
 * When a technician spots another service need at closeout, creates a single
 * internal lead row (`leads` + `lead_activities`) for the office and never sends
 * anything to the customer or exposes prices to the technician. Runs inside a
 * savepoint on the completion transaction so a lead-insert glitch never fails
 * or rolls back a visit completion.
 */
const featureGates = require('../config/feature-gates');
const logger = require('./logger');
const { savepointScope } = require('../utils/savepoint-read');
const { dateOnlyString } = require('../utils/date-only');
const { isCommercialProperty } = require('./pricing-engine/commercial-helpers');
const { breaksAlertRules, cutAtWord } = require('./admin-alert-compose');
const { prepareSpotFlagDraftQuote } = require('./field-spot-flag-quote');
const {
  FIELD_FINDING_SERVICES,
  cleanObservation,
  cleanGrassNote,
  cleanPhotoId,
  buildFieldFindingPhotoKey,
  safeFieldFindingPhotoKey,
  verifyFieldFindingPhotoExists,
} = require('./field-finding-photo');

const SPOT_FLAG_NOTE_MAX = 300;
const DEDUPE_LOOKBACK_DAYS = 14;

const SPOT_FLAG_OPTIONS = FIELD_FINDING_SERVICES;

function cleanSpotFlag(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const serviceKey = typeof raw.serviceKey === 'string' ? raw.serviceKey.trim() : '';
  const label = SPOT_FLAG_OPTIONS[serviceKey];
  if (!label) return null;
  const rawNote = typeof raw.note === 'string'
    ? raw.note.replace(/\s+/g, ' ').trim().slice(0, SPOT_FLAG_NOTE_MAX)
    : '';
  const obs = cleanObservation(serviceKey, raw.observationKey);
  const grassType = cleanGrassNote(serviceKey, raw.grassType);
  const photoId = cleanPhotoId(raw.photoId);
  return {
    serviceKey,
    label,
    note: rawNote || null,
    ...(obs ? obs : {}),
    ...(grassType ? { grassType } : {}),
    ...(photoId ? { photoId } : {}),
  };
}

function resolveActorName(actor = {}) {
  const fromTech = actor?.technician?.name;
  if (typeof fromTech === 'string' && fromTech.trim()) return fromTech.trim();
  if (actor?.technicianId) return `Technician ${actor.technicianId}`;
  return 'Field technician';
}

async function findDuplicateSpotFlagLead(k, { customerId, clean, serviceId }) {
  const since = new Date(Date.now() - DEDUPE_LOOKBACK_DAYS * 86400000);
  const existing = await k('leads')
    .where({ customer_id: customerId, lead_type: 'tech_spot_flag', service_interest: clean.label })
    .whereNull('deleted_at').whereIn('status', ['new', 'contacted']).where('created_at', '>=', since).first('id');
  if (existing) return existing.id;
  if (!serviceId) return null;
  const visitDup = await k('lead_activities as la').join('leads as l', 'l.id', 'la.lead_id')
    .where('la.activity_type', 'created').where('l.lead_type', 'tech_spot_flag').whereNull('l.deleted_at')
    .whereRaw("la.metadata->>'source' = 'field_spot_flag'")
    .whereRaw("la.metadata->>'serviceId' = ?", [String(serviceId)])
    .whereRaw("la.metadata->>'serviceKey' = ?", [clean.serviceKey]).first('l.id');
  return visitDup?.id || null;
}

function buildSpotFlagExtras({ clean, completed, actor, premise }) {
  const photoKey = clean.photoId ? buildFieldFindingPhotoKey(completed.id, clean.photoId) : null;
  const serviceDate = dateOnlyString(completed.date);
  const technicianId = actor?.technicianId || null;
  return {
    ...(serviceDate ? { serviceDate } : {}),
    ...(technicianId ? { technicianId } : {}),
    ...(premise?.address ? { premise } : {}),
    ...(clean.observationKey ? { observationKey: clean.observationKey, observationLabel: clean.observationLabel } : {}),
    ...(clean.grassType ? { grassType: clean.grassType } : {}),
    ...(photoKey ? { photoId: clean.photoId, photoKey } : {}),
  };
}

function buildPremiseRecord(customerId, propertyId, line1, line2, city, zip) {
  const address = [line1, line2].filter(Boolean).join(' ').trim() || null;
  return {
    customer_id: customerId,
    ...(propertyId ? { property_id: propertyId } : {}),
    address,
    unit: line2 || null,
    city: city || null,
    zip: zip || null,
  };
}

async function readVisitPremise(k, serviceId) {
  if (!serviceId) return null;
  try {
    return (await k('scheduled_services')
      .where({ id: serviceId })
      .first('property_id', 'source_estimate_id', 'service_address_line1', 'service_address_line2', 'service_address_city', 'service_address_zip')) || null;
  } catch { return null; }
}

async function readPropertyPremise(k, customerId, propId) {
  if (!propId) return null;
  try {
    const prop = await k('customer_properties')
      .where({ id: propId, customer_id: customerId })
      .first('address_line1', 'address_line2', 'city', 'zip');
    return prop?.address_line1 ? { propertyId: propId, line1: prop.address_line1, line2: prop.address_line2, city: prop.city, zip: prop.zip } : null;
  } catch { return null; }
}

async function readEstimatePremise(k, customerId, estimateId) {
  if (!estimateId) return null;
  try {
    const est = await k('estimates').where({ id: estimateId, customer_id: customerId }).first('address');
    if (!est?.address) return null;
    const { parseDisplayAddress } = require('./lead-address-unverified');
    const p = parseDisplayAddress(est.address);
    return p.line1 ? { propertyId: null, line1: p.line1, line2: p.unit || null, city: p.city || null, zip: p.zip || null } : null;
  } catch { return null; }
}

async function readSinglePropertyFallback(k, customer) {
  if (!customer?.address_line1) return null;
  const { normalizedStampedStreet } = require('./estimate-property-linkage');
  const { customerHasOnlyPrimaryPremises } = require('./service-report/visit-property-scope');
  const primary = normalizedStampedStreet(customer.address_line1, customer.address_line2, customer.city, customer.zip);
  if (!primary) return null;
  const proven = await customerHasOnlyPrimaryPremises(k, customer.id, customer, primary, { unresolvedFails: true }).catch(() => false);
  if (!proven) return null;
  return { propertyId: null, line1: customer.address_line1, line2: customer.address_line2, city: customer.city, zip: customer.zip };
}

function visitRowPremise(visit, completed) {
  const sa = completed?.serviceAddress;
  if (sa?.line1) return { propertyId: completed.propertyId || null, line1: sa.line1, line2: sa.line2, city: sa.city, zip: sa.zip };
  if (!visit?.service_address_line1) return null;
  return {
    propertyId: visit.property_id || completed?.propertyId || null,
    line1: visit.service_address_line1,
    line2: visit.service_address_line2,
    city: visit.service_address_city,
    zip: visit.service_address_zip,
  };
}

function pickPremiseIds(visit, completed) {
  return {
    propId: visit?.property_id || completed?.propertyId || null,
    estId: visit?.source_estimate_id || completed?.sourceEstimateId || null,
  };
}

async function loadVisitAddressSource(k, customer, completed) {
  const visit = completed?.serviceAddress?.line1 ? null : await readVisitPremise(k, completed?.id);
  const direct = visitRowPremise(visit, completed);
  if (direct) return direct;
  const { propId, estId } = pickPremiseIds(visit, completed);
  if (propId) return readPropertyPremise(k, customer.id, propId);
  return estId ? readEstimatePremise(k, customer.id, estId) : readSinglePropertyFallback(k, customer);
}

function leadAddressFields(premise, customer) {
  return {
    address: premise?.address || customer.address_line1 || null,
    city: premise?.city || customer.city || null,
    zip: premise?.zip || customer.zip || null,
  };
}

async function resolveSpotFlagPremise(k, customer, completed) {
  const src = await loadVisitAddressSource(k, customer, completed);
  if (!src || !src.line1) return null;
  return buildPremiseRecord(customer.id, src.propertyId, src.line1, src.line2, src.city || customer.city, src.zip || customer.zip);
}

function buildSpotFlagActivityRow({ leadId, actorName, clean, completed, extras }) {
  const descParts = [clean.observationLabel, clean.note].filter(Boolean).join(' — ');
  return {
    lead_id: leadId,
    activity_type: 'created',
    performed_by: actorName,
    description: descParts ? `Field spot & flag by ${actorName}: ${clean.label} - ${descParts}` : `Field spot & flag by ${actorName}: ${clean.label}`,
    metadata: JSON.stringify({
      source: 'field_spot_flag', serviceId: completed.id || null, serviceKey: clean.serviceKey, ...extras,
      ...(extras.photoKey ? { showPhotoToCustomer: false } : {}),
      ...(clean.note ? { notes: clean.note } : {}),
    }),
  };
}

async function writeSpotFlagLead(k, { completed, clean, actor }) {
  const customer = await k('customers').where({ id: completed.customerId }).whereNull('deleted_at')
    .first('id', 'first_name', 'last_name', 'phone', 'email', 'address_line1', 'address_line2', 'city', 'zip', 'property_type', 'has_multi_home');
  if (!customer) return { status: 'no_customer' };

  const duplicateLeadId = await findDuplicateSpotFlagLead(k, { customerId: customer.id, clean, serviceId: completed.id });
  if (duplicateLeadId) return { status: 'duplicate', leadId: duplicateLeadId };

  const actorName = resolveActorName(actor);
  const premise = await resolveSpotFlagPremise(k, customer, completed);
  const firstName = String(customer.first_name || '').trim() || 'Customer';
  const lastName = String(customer.last_name || '').trim();
  const isCommercial = isCommercialProperty({ propertyType: customer.property_type });
  const loc = leadAddressFields(premise, customer);
  const [inserted] = await k('leads').insert({
    customer_id: customer.id, first_name: firstName, last_name: lastName,
    phone: customer.phone || null, email: customer.email || null, address: loc.address,
    city: loc.city, zip: loc.zip, lead_type: 'tech_spot_flag', service_interest: clean.label,
    urgency: 'normal', is_residential: !isCommercial, is_commercial: isCommercial,
    first_contact_at: new Date(), first_contact_channel: 'field_spot_flag', status: 'new',
  }).returning('id');

  const leadId = typeof inserted === 'object' ? inserted?.id : inserted;
  if (!leadId) return { status: 'error' };

  const extras = buildSpotFlagExtras({ clean, completed, actor, premise });
  await k('lead_activities').insert(buildSpotFlagActivityRow({ leadId, actorName, clean, completed, extras }));

  return {
    status: 'created', leadId, customerId: customer.id, customerName: [firstName, lastName].filter(Boolean).join(' '),
    phone: customer.phone || null, area: loc.city, zip: loc.zip,
    serviceKey: clean.serviceKey, service: clean.label, note: clean.note, spottedBy: actorName, ...extras,
  };
}

function parseActivityMetadata(raw) {
  if (!raw) return {};
  if (typeof raw === 'object') return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

function recoveredMetaExtras(meta, serviceId, performedBy = null) {
  const obs = meta.serviceKey ? cleanObservation(meta.serviceKey, meta.observationKey) : null;
  const grassType = meta.serviceKey ? cleanGrassNote(meta.serviceKey, meta.grassType) : null;
  const photoKey = safeFieldFindingPhotoKey(meta.photoKey, serviceId);
  return {
    ...(obs || {}),
    ...(grassType ? { grassType } : {}),
    ...(photoKey ? { photoId: cleanPhotoId(meta.photoId), photoKey } : {}),
    ...(meta.serviceDate ? { serviceDate: meta.serviceDate } : {}),
    ...(meta.technicianId ? { technicianId: meta.technicianId } : {}),
    ...(performedBy ? { spottedBy: performedBy } : {}),
  };
}

/**
 * Recover a spot-flag lead created during an earlier completion phase (e.g.
 * grouped packet `records` -> `effects`) so post-commit notifications still fire.
 * Fail-soft: returns null if no matching row exists or lookup fails.
 */
async function findSpotFlagForService(conn, serviceId) {
  if (!conn || !serviceId) return null;
  try {
    const row = await conn('lead_activities as la').join('leads as l', 'l.id', 'la.lead_id')
      .where('la.activity_type', 'created').where('l.lead_type', 'tech_spot_flag').whereNull('l.deleted_at')
      .whereRaw("la.metadata->>'source' = 'field_spot_flag'").whereRaw("la.metadata->>'serviceId' = ?", [String(serviceId)])
      .orderBy('la.created_at', 'desc')
      .first('l.id as leadId', 'l.customer_id as customerId', 'l.first_name', 'l.last_name', 'l.phone', 'l.city', 'l.zip', 'l.service_interest as service', 'la.performed_by as performedBy', 'la.metadata');
    if (!row?.leadId) return null;
    const meta = parseActivityMetadata(row.metadata);
    const rawNote = typeof meta.notes === 'string' ? meta.notes : (typeof meta.note === 'string' ? meta.note : '');
    const customerName = [row.first_name, row.last_name].map((s) => String(s || '').trim()).filter(Boolean).join(' ') || 'Customer';
    return {
      status: 'created', leadId: row.leadId, customerId: row.customerId, customerName,
      phone: row.phone || null, area: row.city || null, zip: row.zip || null,
      serviceKey: meta.serviceKey || null, service: row.service || 'Field Yard Observation',
      note: rawNote.trim() || null,
      ...recoveredMetaExtras(meta, serviceId, row.performedBy),
    };
  } catch (err) {
    logger.warn(`[completion] field spot & flag lookup failed for service ${serviceId}: ${(err && (err.code || err.name)) || 'error'}`);
    return null;
  }
}

/**
 * Record an internal lead from a technician closeout Spot & Flag submission.
 * Never throws so closeout completion is never blocked by secondary lead capture.
 */
async function recordFieldSpotFlag(trx, { completed, spotFlag, actor = {} }) {
  if (featureGates.fastCompletePhase1Live?.() !== true) return { status: 'gate_off' };
  const clean = cleanSpotFlag(spotFlag);
  if (!clean || !completed?.customerId) return { status: 'skipped' };
  try {
    return await savepointScope(trx, (k) => writeSpotFlagLead(k, { completed, clean, actor }));
  } catch (err) {
    logger.warn(`[completion] field spot & flag not stored for service ${completed?.id || 'unknown'}: ${(err && (err.code || err.name)) || 'error'}`);
    return { status: 'error' };
  }
}

function sanitizeAlertNote(raw) {
  const s = String(raw || '').replace(/[[\]!]/g, '').replace(/\b\d{4}-\d{2}-\d{2}\b/g, '').replace(/\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b/g, ' ').replace(/\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/g, ' ').replace(/\s+/g, ' ').trim();
  return s && !breaksAlertRules(s) ? cutAtWord(s, 90) : '';
}
const hasSpotFlagDraft = (d) => Boolean(d?.draftCreated === true || d?.linkedBySpotFlag === true);
const buildTechSpotFlagResponse = (spotFlag, draftOutcome = null, actor = {}) => {
  if (spotFlag?.status !== 'created' || !spotFlag.leadId) return null;
  const draftCreated = hasSpotFlagDraft(draftOutcome);
  const isAdmin = actor?.techRole === 'admin';
  return {
    status: spotFlag.status,
    leadId: spotFlag.leadId,
    draftCreated,
    ...(isAdmin && draftCreated && draftOutcome?.estimateId ? { estimateId: draftOutcome.estimateId } : {}),
  };
};
function buildSpotFlagAlertPayload(spotFlag, draftOutcome = null) {
  const draftReady = hasSpotFlagDraft(draftOutcome) && Boolean(draftOutcome?.estimateId);
  const cleanNote = sanitizeAlertNote(spotFlag.note);
  return {
    leadId: spotFlag.leadId, customerId: spotFlag.customerId, name: spotFlag.customerName, source: 'Tech Spot & Flag', area: spotFlag.area, zip: spotFlag.zip, service: spotFlag.service, phone: spotFlag.phone,
    note: draftReady ? (cleanNote ? `Draft quote ready for office review — ${cleanNote}` : 'Draft quote ready for office review') : (spotFlag.note || undefined),
    title: draftReady ? 'Field spot & flag — draft ready' : 'Field spot & flag',
    ...(draftReady ? { estimateId: draftOutcome.estimateId, link: `/admin/estimates?estimateId=${encodeURIComponent(draftOutcome.estimateId)}` } : {}),
  };
}
async function verifySpotFlagPhoto(spotFlag, deps = {}) {
  if (!spotFlag?.photoKey) return spotFlag;
  const check = deps.verifyFieldFindingPhotoExists || verifyFieldFindingPhotoExists;
  if (await check(spotFlag.photoKey).catch(() => false)) return spotFlag;
  logger.warn(`[dispatch] dropping unverified field finding photo for lead ${spotFlag.leadId}`);
  const { photoId: _p, photoKey: _k, ...rest } = spotFlag;
  return rest;
}

async function notifyAndPrepareSpotFlag(knex, spotFlag, { svc = {}, actor = {}, deps = {} } = {}) {
  const completed = { id: svc.id, customerId: svc.customer_id, propertyId: svc.property_id || null, sourceEstimateId: svc.source_estimate_id || null, date: svc.scheduled_date || spotFlag.serviceDate || null, serviceAddress: { line1: svc.service_address_line1, line2: svc.service_address_line2, city: svc.service_address_city, zip: svc.service_address_zip } };
  const verifiedFlag = await verifySpotFlagPhoto(spotFlag, deps);
  let draftOutcome = { draftQuoteStatus: 'error', draftCreated: false };
  try { draftOutcome = await (deps.prepareSpotFlagDraftQuote || prepareSpotFlagDraftQuote)(knex, verifiedFlag, { completed, actor, deps }); } catch (err) { logger.warn(`[dispatch] spot-flag draft failed for lead ${spotFlag.leadId}: ${err?.code || 'Error'}`); }
  try { await (deps.triggerNotification || require('./notification-triggers').triggerNotification)('new_lead', buildSpotFlagAlertPayload(verifiedFlag, draftOutcome), { dedupeKey: `field_spot_flag:${spotFlag.leadId}` }); } catch (e) { logger.warn(`[dispatch] triggerNotification new_lead failed for spot-flag ${spotFlag.leadId}: ${e.message}`); }
  return buildTechSpotFlagResponse(verifiedFlag, draftOutcome, actor);
}
module.exports = { SPOT_FLAG_OPTIONS, SPOT_FLAG_NOTE_MAX, DEDUPE_LOOKBACK_DAYS, cleanSpotFlag, recordFieldSpotFlag, findSpotFlagForService, prepareSpotFlagDraftQuote, buildTechSpotFlagResponse, buildSpotFlagAlertPayload, notifyAndPrepareSpotFlag };
