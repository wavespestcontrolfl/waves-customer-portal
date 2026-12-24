// The feet around a home, as a technician tapped them on the close-out (owner 2026-12-24): saved on the visit's own property and read
// first from then on (closeout-dosage-hints.js). Only ever from a tap, never from a plan or a guess.
const db = require('../models/db');
const { resolveVisitContext } = require('./closeout-dosage-hints');
const { recordAuditEvent } = require('./audit-log');

const MIN_FEET = 40;
const MAX_FEET = 2000;

async function saveHomeFeet(serviceId, feet, { actorId = null, knex = db } = {}) {
  if (!Number.isInteger(feet) || feet < MIN_FEET || feet > MAX_FEET) return { ok: false, status: 400, error: `Feet must be a whole number from ${MIN_FEET} to ${MAX_FEET}` };
  const visit = await knex('scheduled_services').where({ id: serviceId }).first();
  const ctx = visit ? await resolveVisitContext(knex, visit) : null;
  // A visit whose home is not certain saves nothing: the size would land on the wrong house.
  if (!ctx || ctx.ambiguous || !ctx.property?.id) return { ok: false, status: 409, error: 'This visit has no single home on file' };
  await knex.transaction(async (trx) => {
    const row = await trx('customer_properties').where({ id: ctx.property.id, customer_id: ctx.customer.id }).forUpdate().first('id', 'linear_ft_perimeter');
    if (!row || Number(row.linear_ft_perimeter) === feet) return;
    await trx('customer_properties').where({ id: row.id }).update({ linear_ft_perimeter: feet, updated_at: trx.fn.now() });
    await recordAuditEvent({
      actor_type: actorId ? 'technician' : 'system', actor_id: actorId, action: 'property.home_feet_saved', resource_type: 'customer_properties', resource_id: String(row.id),
      metadata: { before: row.linear_ft_perimeter ?? null, after: feet, service_id: String(serviceId) }, critical: true, trx,
    });
  });
  return { ok: true, feet };
}

module.exports = { saveHomeFeet };
