/**
 * Waves never owned the Classen dethatcher or the EcoLawn top dresser (owner 2026-12-24). Both came with the starter
 * data: 20260401000073 and 20260401000098 (equipment, with care reminders), 20260401000069 (tax register, written off in full).
 * Equipment: retired, the same soft removal as DELETE /api/admin/equipment-maintenance/:id, reminders off.
 * Tax register: active = false and NOT disposed (nothing was sold), so the tax and profit reports stop reading the row.
 * Exact starter names only. Nothing is deleted; each row's old values are in audit_log.
 */
const { recordAuditEvent } = require('../../services/audit-log');

const EQUIPMENT = ['Classen TR-20H Dethatcher', 'EcoLawn ECO 250S Top Dresser', 'EcoLawn 250 TopDresser/Spreader'];
const TAX_ROWS = ['Classen TR-20H Dethatcher', 'EcoLawn ECO 250S Topdresser'];
const DEAD_STATUSES = ['retired', 'sold', 'lost'];
const TOOL_ALERT_TYPES = ['tool_missing', 'tool_damaged'];
const OPEN_ALERTS = ['new', 'acknowledged'];

const audit = (knex, resourceType, id, before, after) => recordAuditEvent({
  actor_type: 'system',
  action: 'migration:20261224191000:never_owned_lawn_machines',
  resource_type: resourceType,
  resource_id: id,
  metadata: { before, after },
  critical: true,
  trx: knex,
});

async function retireEquipment(knex) {
  if (!(await knex.schema.hasTable('equipment'))) return;
  const items = await knex('equipment').whereIn('name', EQUIPMENT).whereNotIn('status', DEAD_STATUSES).forUpdate().select('id', 'status');
  for (const { id, status } of items) {
    // An open truck check alert closes with an outcome on the Equipment page, as that route asks.
    if (await knex('maintenance_alerts').where({ equipment_id: id }).whereIn('alert_type', TOOL_ALERT_TYPES).whereIn('status', OPEN_ALERTS).first('id')) continue;
    await knex('equipment').where({ id }).update({ status: 'retired', updated_at: knex.fn.now() });
    const reminders = await knex('maintenance_schedules').where({ equipment_id: id, is_active: true })
      .update({ is_active: false, updated_at: knex.fn.now() }).returning('id');
    const alerts = await knex('maintenance_alerts').where({ equipment_id: id }).whereIn('status', OPEN_ALERTS)
      .update({ status: 'resolved', resolved_at: knex.fn.now() }).returning('id');
    await audit(knex, 'equipment', id,
      { status, active_schedule_ids: reminders.map(r => r.id), open_alert_ids: alerts.map(a => a.id) }, { status: 'retired' });
  }
}

async function dropFromTaxRegister(knex) {
  if (!(await knex.schema.hasTable('equipment_register'))) return;
  const rows = await knex('equipment_register').whereIn('name', TAX_ROWS)
    .where({ active: true, disposed: false }).whereNull('disposal_date').forUpdate()
    .select('id', 'purchase_cost', 'section_179_amount');
  for (const { id, ...money } of rows) {
    await knex('equipment_register').where({ id }).update({ active: false, updated_at: knex.fn.now() });
    await audit(knex, 'equipment_register', id, { active: true, ...money }, { active: false });
  }
}

exports.up = async function up(knex) {
  await retireEquipment(knex);
  await dropFromTaxRegister(knex);
};

// Data correction: nothing to reverse. The audit rows hold the old values.
exports.down = async function down() {};
