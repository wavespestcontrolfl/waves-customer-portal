/**
 * Waves never owned the Classen dethatcher or the EcoLawn top dresser (owner 2026-12-24). Both came with the starter
 * data (20260401000073 and 20260401000098, with care reminders). They retire, the same soft removal as
 * DELETE /api/admin/equipment-maintenance/:id, and their reminders stop.
 * Their tax register rows (20260401000069) stay as they are: the owner said to wait on those.
 * Exact starter names only. Nothing is deleted; each row's old values are in audit_log.
 */
const { recordAuditEvent } = require('../../services/audit-log');

const EQUIPMENT = ['Classen TR-20H Dethatcher', 'EcoLawn ECO 250S Top Dresser', 'EcoLawn 250 TopDresser/Spreader'];
const DEAD_STATUSES = ['retired', 'sold', 'lost'];
const TOOL_ALERT_TYPES = ['tool_missing', 'tool_damaged'];
const OPEN_ALERTS = ['new', 'acknowledged'];

const audit = (knex, id, before, after) => recordAuditEvent({
  actor_type: 'system',
  action: 'migration:20261224192000:retire_never_owned_lawn_machines',
  resource_type: 'equipment',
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
    await audit(knex, id,
      { status, active_schedule_ids: reminders.map(r => r.id), open_alert_ids: alerts.map(a => a.id) }, { status: 'retired' });
  }
}

exports.up = async function up(knex) {
  await retireEquipment(knex);
};

// Data correction: nothing to reverse. The audit rows hold the old values.
exports.down = async function down() {};
