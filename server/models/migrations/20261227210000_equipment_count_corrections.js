/**
 * What we really have (owner 2026-12-27): no folding hand truck and no Victron inverter, the Oakley Meta glasses are going back,
 * two GopherHawk sets instead of three, one LESCO 80 lb spreader instead of two, and a second full-face mask and Mister Duster.
 *
 * Removed items retire, the same soft removal as DELETE /api/admin/equipment-maintenance/:id, and their reminders stop. Nothing is
 * deleted and the tax register is not touched. An added item copies what its twin is, never its price, serial, truck or holder.
 * Exact names only; anything skipped is logged. down() is a no-op: the audit rows hold the old values.
 */
const { recordAuditEvent } = require('../../services/audit-log');

const MIGRATION = '20261227210000_equipment_count_corrections';
const RETIRE = [
  'Voipvvii folding hand truck (500 lb, 6 wheels)',
  'Victron 500VA inverter (truck)',
  'Oakley Meta HSTN camera glasses (Clear / Transitions Grey)',
  'GopherHawk gopher + mole trap set #3',
  'LESCO 80 lb broadcast spreader (stainless) #2',
];
const ADD_SECOND = [
  'Full-face gas mask (reusable respirator)',
  'Invatech Italia Mister Duster backpack mist sprayer (2-cycle)',
];
const DEAD_STATUSES = ['retired', 'sold', 'lost'];
const TOOL_ALERT_TYPES = ['tool_missing', 'tool_damaged'];
const OPEN_ALERTS = ['new', 'acknowledged'];

const audit = (knex, action, id, metadata) => recordAuditEvent({
  actor_type: 'system', action: `migration:${MIGRATION}:${action}`, resource_type: 'equipment', resource_id: String(id),
  metadata, critical: true, trx: knex,
});

async function retire(knex, name) {
  const items = await knex('equipment').where({ name }).whereNotIn('status', DEAD_STATUSES).forUpdate().select('id', 'status');
  if (!items.length) console.warn(`[${MIGRATION}] ${name}: no live row, nothing retired`);
  for (const { id, status } of items) {
    // An open truck check alert closes with an outcome on the Equipment page, as that route asks.
    if (await knex('maintenance_alerts').where({ equipment_id: id }).whereIn('alert_type', TOOL_ALERT_TYPES).whereIn('status', OPEN_ALERTS).first('id')) {
      console.warn(`[${MIGRATION}] ${name}: open truck check alert, left as it is`);
      continue;
    }
    await knex('equipment').where({ id }).update({ status: 'retired', updated_at: knex.fn.now() });
    const reminders = await knex('maintenance_schedules').where({ equipment_id: id, is_active: true })
      .update({ is_active: false, updated_at: knex.fn.now() }).returning('id');
    const alerts = await knex('maintenance_alerts').where({ equipment_id: id }).whereIn('status', OPEN_ALERTS)
      .update({ status: 'resolved', resolved_at: knex.fn.now() }).returning('id');
    await audit(knex, 'retired', id, {
      before: { status, active_schedule_ids: reminders.map((r) => r.id), open_alert_ids: alerts.map((a) => a.id) }, after: { status: 'retired' },
    });
  }
}

async function addSecond(knex, name) {
  const second = `${name} #2`;
  if (await knex('equipment').where({ name: second }).first('id')) return;
  const twin = await knex('equipment').where({ name }).whereNotIn('status', DEAD_STATUSES).first('category', 'subcategory', 'make', 'model', 'kit_key');
  if (!twin) {
    console.warn(`[${MIGRATION}] ${name}: no live row to copy, no second one added`);
    return;
  }
  // The table's defaults (0 hours, a tax method) would be facts nobody gave.
  const [added] = await knex('equipment').insert({
    ...twin, name: second, status: 'active', current_hours: null, depreciation_method: null, notes: `Counted by the owner; ${MIGRATION}.`,
  }).returning('id');
  await audit(knex, 'added', added.id, { name: second });
}

exports.up = async function up(knex) {
  for (const table of ['equipment', 'maintenance_schedules', 'maintenance_alerts', 'audit_log']) {
    if (!(await knex.schema.hasTable(table))) return;
  }
  for (const name of RETIRE) await retire(knex, name);
  for (const name of ADD_SECOND) await addSecond(knex, name);
};

exports.down = async function down() {};
