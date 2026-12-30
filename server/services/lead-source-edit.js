// Edit and delete for lead sources and the costs logged on them (admin only, server/routes/admin-leads.js).
const db = require('../models/db');
const { recordAuditEvent } = require('./audit-log');
const { dateOnlyString } = require('../utils/date-only');

class LeadSourceError extends Error {
  constructor(status, message) {
    super(message);
    this.statusCode = status;
    this.isOperational = true; // middleware/errors.js answers with the status and message
  }
}

// The types "Add source" offers. Every other type was put in by a migration.
const STAFF_TYPES = new Set(['phone_tracking', 'website_organic', 'website_paid', 'social_organic', 'social_paid', 'referral', 'direct', 'walk_in', 'marketplace', 'other']);
// Rows of those types that lead matching finds by type and channel: lead-webhook.js, lead-source-resolver.js,
// lead-webhook-intake.js, tech-field-lead.js, referral-engine.js.
const MATCHED_BY = [['marketplace', 'social_organic'], ['website_organic', 'google'], ['direct', 'field_observation'], ['referral', 'referral']];

// A source new leads are filed under by its name, type, channel or number. Changing those, or deleting it, would leave new
// leads with no source, so only its cost can be edited.
function isBuiltIn({ source_type: type, channel, name }) {
  return !STAFF_TYPES.has(type) || /facebook/i.test(name || '') || MATCHED_BY.some(([t, c]) => t === type && c === channel);
}
const COST_FIELDS = new Set(['cost_type', 'monthly_cost', 'cost_per_lead', 'setup_cost', 'notes']);

const audit = (trx, actorId, action, id, metadata) => recordAuditEvent({
  actor_type: 'admin', actor_id: actorId, action, resource_type: 'lead_source', resource_id: id, metadata, critical: true, trx,
});

async function lockSource(trx, id) {
  const source = await trx('lead_sources').where({ id }).forUpdate().first();
  if (!source) throw new LeadSourceError(404, 'Source not found');
  return source;
}

const same = (a, b) => String(a ?? '') === String(b ?? '');

async function updateSource({ id, updates, actorId }) {
  return db.transaction(async (trx) => {
    const before = await lockSource(trx, id);
    if (['name', 'source_type'].some((key) => updates[key] !== undefined && !String(updates[key] || '').trim())) throw new LeadSourceError(400, 'Enter a name and a type.');
    const changed = Object.keys(updates).filter((key) => !same(updates[key], before[key]));
    if (isBuiltIn(before) && changed.some((key) => !COST_FIELDS.has(key))) {
      throw new LeadSourceError(409, `New leads are filed under ${before.name} automatically, so only its cost can change.`);
    }
    if (!changed.length) return before;
    const values = Object.fromEntries(changed.map((key) => [key, updates[key] === '' ? null : updates[key]]));
    const [source] = await trx('lead_sources').where({ id }).update({ ...values, updated_at: new Date() }).returning('*');
    await audit(trx, actorId, 'lead_source.updated', id, { before: Object.fromEntries(changed.map((key) => [key, before[key]])), after: values });
    return source;
  });
}

const HOLDS = [['leads', 'lead'], ['marketing_campaigns', 'campaign'], ['lead_source_costs', 'logged cost']];
// Calls and web forms look a source up by these. While one is set, the next lead can land on the source at any moment.
const FINDS_LEADS = [['twilio_phone_number', 'phone number'], ['domain', 'domain']];
const counted = (count, noun) => `${count} ${noun}${count === 1 ? '' : 's'}`;

async function deleteSource({ id, actorId }) {
  return db.transaction(async (trx) => {
    const source = await lockSource(trx, id);
    if (isBuiltIn(source)) throw new LeadSourceError(409, `New leads are filed under ${source.name} automatically, so it was not deleted.`);
    const [, finder] = FINDS_LEADS.find(([key]) => source[key]) || [];
    if (finder) throw new LeadSourceError(409, `${source.name} still has a ${finder} that brings in leads. Clear the ${finder} and save, then delete it.`);
    for (const [table, noun] of HOLDS) {
      const count = Number((await trx(table).where({ lead_source_id: id }).count('* as n').first()).n);
      if (count) throw new LeadSourceError(409, `${source.name} has ${counted(count, noun)}, so it was not deleted.`);
    }
    await trx('lead_sources').where({ id }).del();
    await audit(trx, actorId, 'lead_source.deleted', id, { source });
  });
}

// Call before filing a lead, cost or campaign under a source, in the same transaction. The shared lock makes a delete of that
// source wait, then count the new row; if the delete came first, this refuses and nothing is written.
// `current`: the source a record already has. Sent back unchanged, it is not a new filing.
async function holdSource(trx, id, current) {
  if (!id || id === current) return;
  if (!(await trx('lead_sources').where({ id }).forShare().first('id'))) throw new LeadSourceError(404, 'Source not found');
}

async function fileUnderSource(id, write) {
  return db.transaction(async (trx) => {
    await holdSource(trx, id);
    return write(trx);
  });
}

const costRow = (row) => ({ ...row, month: dateOnlyString(row.month) });

async function listCosts(id) {
  return (await db('lead_source_costs').where({ lead_source_id: id }).orderBy([{ column: 'month', order: 'desc' }, 'cost_category'])).map(costRow);
}

async function lockCost(trx, { id, costId }) {
  const cost = await trx('lead_source_costs').where({ id: costId, lead_source_id: id }).forUpdate().first();
  if (!cost) throw new LeadSourceError(404, 'Cost not found');
  return costRow(cost);
}

async function updateCost({ id, costId, month, amount, category, notes, actorId }) {
  if (!/^\d{4}-(0[1-9]|1[0-2])-01$/.test(month || '')) throw new LeadSourceError(400, 'Choose a month.');
  if (String(amount ?? '').trim() === '' || !(Number(amount) >= 0)) throw new LeadSourceError(400, 'Enter the cost.');
  try {
    return await db.transaction(async (trx) => {
      const before = await lockCost(trx, { id, costId });
      const [cost] = await trx('lead_source_costs').where({ id: costId })
        .update({ month, cost_amount: amount, cost_category: category || 'monthly_fee', notes: notes || null }).returning('*');
      await audit(trx, actorId, 'lead_source.cost_updated', id, { before, after: costRow(cost) });
      return costRow(cost);
    });
  } catch (err) {
    if (err.code === '23505') throw new LeadSourceError(409, 'That month already has a cost in this category.');
    throw err;
  }
}

async function deleteCost({ id, costId, actorId }) {
  return db.transaction(async (trx) => {
    const cost = await lockCost(trx, { id, costId });
    await trx('lead_source_costs').where({ id: costId }).del();
    await audit(trx, actorId, 'lead_source.cost_deleted', id, { cost });
  });
}

module.exports = { LeadSourceError, isBuiltIn, updateSource, deleteSource, holdSource, fileUnderSource, listCosts, updateCost, deleteCost };
