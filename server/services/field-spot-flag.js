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
const { isCommercialProperty } = require('./pricing-engine/commercial-helpers');
const { breaksAlertRules, cutAtWord } = require('./admin-alert-compose');
const { prepareSpotFlagDraftQuote } = require('./field-spot-flag-quote');

const SPOT_FLAG_NOTE_MAX = 300;
const DEDUPE_LOOKBACK_DAYS = 14;

const SPOT_FLAG_OPTIONS = Object.freeze({
  lawn_care: 'Lawn Care',
  pest_control: 'Pest Control',
  tree_shrub: 'Tree & Shrub Care',
  other: 'Field Yard Observation',
});

function cleanSpotFlag(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const serviceKey = typeof raw.serviceKey === 'string' ? raw.serviceKey.trim() : '';
  const label = SPOT_FLAG_OPTIONS[serviceKey];
  if (!label) return null;
  const rawNote = typeof raw.note === 'string'
    ? raw.note.replace(/\s+/g, ' ').trim().slice(0, SPOT_FLAG_NOTE_MAX)
    : '';
  return {
    serviceKey,
    label,
    note: rawNote || null,
  };
}

function resolveActorName(actor = {}) {
  const fromTech = actor?.technician?.name;
  if (typeof fromTech === 'string' && fromTech.trim()) return fromTech.trim();
  if (actor?.technicianId) return `Technician ${actor.technicianId}`;
  return 'Field technician';
}

async function writeSpotFlagLead(k, { completed, clean, actor }) {
  const customer = await k('customers')
    .where({ id: completed.customerId })
    .whereNull('deleted_at')
    .first('id', 'first_name', 'last_name', 'phone', 'email', 'address_line1', 'city', 'zip', 'property_type');
  if (!customer) return { status: 'no_customer' };

  const since = new Date(Date.now() - DEDUPE_LOOKBACK_DAYS * 86400000);
  const existing = await k('leads')
    .where({
      customer_id: customer.id,
      lead_type: 'tech_spot_flag',
      service_interest: clean.label,
    })
    .whereNull('deleted_at')
    .whereIn('status', ['new', 'contacted'])
    .where('created_at', '>=', since)
    .first('id');
  if (existing) return { status: 'duplicate', leadId: existing.id };

  const actorName = resolveActorName(actor);
  const firstName = String(customer.first_name || '').trim() || 'Customer';
  const lastName = String(customer.last_name || '').trim();
  const isCommercial = isCommercialProperty({ propertyType: customer.property_type });
  const [inserted] = await k('leads')
    .insert({
      customer_id: customer.id,
      first_name: firstName,
      last_name: lastName,
      phone: customer.phone || null,
      email: customer.email || null,
      address: customer.address_line1 || null,
      city: customer.city || null,
      zip: customer.zip || null,
      lead_type: 'tech_spot_flag',
      service_interest: clean.label,
      urgency: 'normal',
      is_residential: !isCommercial,
      is_commercial: isCommercial,
      first_contact_at: new Date(),
      first_contact_channel: 'field_spot_flag',
      status: 'new',
    })
    .returning('id');

  const leadId = typeof inserted === 'object' ? inserted?.id : inserted;
  if (!leadId) return { status: 'error' };

  await k('lead_activities').insert({
    lead_id: leadId,
    activity_type: 'created',
    description: clean.note
      ? `Field spot & flag by ${actorName}: ${clean.label} - ${clean.note}`
      : `Field spot & flag by ${actorName}: ${clean.label}`,
    performed_by: actorName,
    metadata: JSON.stringify({
      source: 'field_spot_flag',
      serviceId: completed.id || null,
      serviceKey: clean.serviceKey,
      ...(clean.note ? { notes: clean.note } : {}),
    }),
  });

  const customerName = [firstName, lastName].filter(Boolean).join(' ');
  return {
    status: 'created',
    leadId,
    customerId: customer.id,
    customerName,
    phone: customer.phone || null,
    area: customer.city || null,
    zip: customer.zip || null,
    serviceKey: clean.serviceKey,
    service: clean.label,
    note: clean.note,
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

/**
 * Recover a spot-flag lead created during an earlier completion phase (e.g.
 * grouped packet `records` -> `effects`) so post-commit notifications still fire.
 * Fail-soft: returns null if no matching row exists or lookup fails.
 */
async function findSpotFlagForService(conn, serviceId) {
  if (!conn || !serviceId) return null;
  try {
    const row = await conn('lead_activities as la')
      .join('leads as l', 'l.id', 'la.lead_id')
      .where('la.activity_type', 'created')
      .where('l.lead_type', 'tech_spot_flag')
      .whereNull('l.deleted_at')
      .whereRaw("la.metadata->>'source' = 'field_spot_flag'")
      .whereRaw("la.metadata->>'serviceId' = ?", [String(serviceId)])
      .orderBy('la.created_at', 'desc')
      .first(
        'l.id as leadId',
        'l.customer_id as customerId',
        'l.first_name',
        'l.last_name',
        'l.phone',
        'l.city',
        'l.zip',
        'l.service_interest as service',
        'la.metadata',
      );
    if (!row || !row.leadId) return null;
    const meta = parseActivityMetadata(row.metadata);
    const note = typeof meta.notes === 'string' && meta.notes.trim()
      ? meta.notes.trim()
      : (typeof meta.note === 'string' && meta.note.trim() ? meta.note.trim() : null);
    const customerName = [row.first_name, row.last_name]
      .map((s) => String(s || '').trim())
      .filter(Boolean)
      .join(' ') || 'Customer';
    return {
      status: 'created',
      leadId: row.leadId,
      customerId: row.customerId,
      customerName,
      phone: row.phone || null,
      area: row.city || null,
      zip: row.zip || null,
      serviceKey: meta.serviceKey || null,
      service: row.service || 'Field Yard Observation',
      note,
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
const buildTechSpotFlagResponse = (spotFlag, draftOutcome = null) => (spotFlag?.status === 'created' && spotFlag.leadId ? { status: spotFlag.status, leadId: spotFlag.leadId, draftCreated: hasSpotFlagDraft(draftOutcome) } : null);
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
async function notifyAndPrepareSpotFlag(knex, spotFlag, { svc = {}, actor = {}, deps = {} } = {}) {
  const completed = { id: svc.id, customerId: svc.customer_id, propertyId: svc.property_id || null, sourceEstimateId: svc.source_estimate_id || null, serviceAddress: { line1: svc.service_address_line1, line2: svc.service_address_line2, city: svc.service_address_city, zip: svc.service_address_zip } };
  let draftOutcome = { draftQuoteStatus: 'error', draftCreated: false };
  try { draftOutcome = await (deps.prepareSpotFlagDraftQuote || prepareSpotFlagDraftQuote)(knex, spotFlag, { completed, actor, deps }); } catch (err) { logger.warn(`[dispatch] spot-flag draft failed for lead ${spotFlag.leadId}: ${err?.code || 'Error'}`); }
  try { await (deps.triggerNotification || require('./notification-triggers').triggerNotification)('new_lead', buildSpotFlagAlertPayload(spotFlag, draftOutcome), { dedupeKey: `field_spot_flag:${spotFlag.leadId}` }); } catch (e) { logger.warn(`[dispatch] triggerNotification new_lead failed for spot-flag ${spotFlag.leadId}: ${e.message}`); }
  return buildTechSpotFlagResponse(spotFlag, draftOutcome);
}
module.exports = { SPOT_FLAG_OPTIONS, SPOT_FLAG_NOTE_MAX, DEDUPE_LOOKBACK_DAYS, cleanSpotFlag, recordFieldSpotFlag, findSpotFlagForService, prepareSpotFlagDraftQuote, buildTechSpotFlagResponse, buildSpotFlagAlertPayload, notifyAndPrepareSpotFlag };
