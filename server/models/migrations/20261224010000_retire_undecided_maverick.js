/**
 * The second truck is undecided (owner 2026-12-24: "Remove Maverick"): the Ford Maverick row on the
 * Equipment page retires, the same soft removal as DELETE /api/admin/equipment-maintenance/:id.
 * A Maverick that tools ride on, or with an open truck check alert, is left alone, as that route does.
 */
const { recordAuditEvent } = require('../../services/audit-log');

const NAME = 'Ford Maverick XL 2.5L Hybrid FWD';
const TOOL_ALERT_TYPES = ['tool_missing', 'tool_damaged'];
const DEAD_STATUSES = ['retired', 'sold', 'lost'];

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('equipment'))) return;
  const trucks = await knex('equipment')
    .where({ name: NAME, category: 'vehicle' })
    .whereNotIn('status', DEAD_STATUSES)
    .forUpdate()
    .select('id', 'status');
  for (const { id, status } of trucks) {
    const inUse = await knex('equipment').where({ assigned_vehicle_id: id }).first('id')
      || await knex('maintenance_alerts').where({ equipment_id: id }).whereIn('alert_type', TOOL_ALERT_TYPES).whereIn('status', ['new', 'acknowledged']).first('id');
    if (inUse) continue;
    await knex('equipment').where({ id }).update({ status: 'retired', updated_at: knex.fn.now() });
    await recordAuditEvent({
      actor_type: 'system',
      action: 'migration:20261224010000:retire_undecided_maverick',
      resource_type: 'equipment',
      resource_id: id,
      metadata: { before: { status }, after: { status: 'retired' } },
      critical: true,
      trx: knex,
    });
  }
};

// Data correction: nothing to reverse. Edit on the Equipment page sets the truck active again.
exports.down = async function down() {};
