/**
 * Field "Spot & flag for office" cross-sell lead capture (owner 2026-12-01).
 *
 * When a technician spots another service need at closeout, creates a single
 * internal lead row (`leads` + `lead_activities`) for the office and never sends
 * anything to the customer or exposes prices to the technician. Runs inside a
 * savepoint on the completion transaction so a lead-insert glitch never fails
 * or rolls back a visit completion.
 */
const logger = require('./logger');
const { savepointScope } = require('../utils/savepoint-read');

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
    .first('id', 'first_name', 'last_name', 'phone', 'email', 'address', 'city', 'zip', 'is_commercial');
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
  const [inserted] = await k('leads')
    .insert({
      customer_id: customer.id,
      first_name: firstName,
      last_name: lastName,
      phone: customer.phone || null,
      email: customer.email || null,
      address: customer.address || null,
      city: customer.city || null,
      zip: customer.zip || null,
      lead_type: 'tech_spot_flag',
      service_interest: clean.label,
      urgency: 'normal',
      is_residential: customer.is_commercial !== true,
      is_commercial: customer.is_commercial === true,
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
    description: `Field spot & flag by ${actorName}: ${clean.label}`,
    performed_by: actorName,
    metadata: JSON.stringify({
      source: 'field_spot_flag',
      serviceId: completed.id || null,
      serviceKey: clean.serviceKey,
      ...(clean.note ? { note: clean.note } : {}),
    }),
  });

  const customerName = [firstName, lastName].filter(Boolean).join(' ') || 'Customer';
  return {
    status: 'created',
    leadId,
    customerId: customer.id,
    customerName,
    phone: customer.phone || null,
    area: customer.city || null,
    zip: customer.zip || null,
    service: clean.label,
    note: clean.note,
  };
}

/**
 * Record an internal lead from a technician closeout Spot & Flag submission.
 * Never throws so closeout completion is never blocked by secondary lead capture.
 */
async function recordFieldSpotFlag(trx, { completed, spotFlag, actor = {} }) {
  const clean = cleanSpotFlag(spotFlag);
  if (!clean || !completed?.customerId) return { status: 'skipped' };
  try {
    return await savepointScope(trx, (k) => writeSpotFlagLead(k, { completed, clean, actor }));
  } catch (err) {
    logger.warn(`[completion] field spot & flag not stored for service ${completed?.id || 'unknown'}: ${(err && (err.code || err.name)) || 'error'}`);
    return { status: 'error' };
  }
}

module.exports = {
  SPOT_FLAG_OPTIONS,
  SPOT_FLAG_NOTE_MAX,
  DEDUPE_LOOKBACK_DAYS,
  cleanSpotFlag,
  recordFieldSpotFlag,
};
