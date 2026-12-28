/**
 * The Airofog we have is the red ULV 120 Flex cold fogger, not the Airo Pro 1 gal sprayer (owner 2026-12-27, with its shop page).
 * The sprayer retires, the same soft removal as DELETE /api/admin/equipment-maintenance/:id, and its reminders stop. The fogger is a
 * new row, so nothing recorded for the sprayer lands on it. The tax register is not touched.
 * down() is a no-op: the audit rows hold the old values.
 */
const { recordAuditEvent } = require('../../services/audit-log');

const MIGRATION = '20261227211000_airofog_is_the_fogger';
const SPRAYER = 'Airofog Airo Pro%';
const FOGGER = 'Airofog ULV 120 Flex cold fogger';
const DEAD_STATUSES = ['retired', 'sold', 'lost'];
const TOOL_ALERT_TYPES = ['tool_missing', 'tool_damaged'];
const OPEN_ALERTS = ['new', 'acknowledged'];

const audit = (knex, action, id, metadata) => recordAuditEvent({
  actor_type: 'system', action: `migration:${MIGRATION}:${action}`, resource_type: 'equipment', resource_id: String(id),
  metadata, critical: true, trx: knex,
});

async function retireSprayer(knex) {
  const items = await knex('equipment').whereILike('name', SPRAYER).whereNotIn('status', DEAD_STATUSES).forUpdate().select('id', 'name', 'status');
  if (!items.length) console.warn(`[${MIGRATION}] no live Airo Pro sprayer, nothing retired`);
  for (const { id, name, status } of items) {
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

async function addFogger(knex) {
  const same = await knex('equipment').whereILike('name', '%airofog%ulv%').first('name');
  if (same) {
    console.log(`[${MIGRATION}] ${FOGGER}: already listed as "${same.name}"`);
    return;
  }
  // The table's defaults (0 hours, a tax method) would be facts nobody gave.
  const [added] = await knex('equipment').insert({
    name: FOGGER, make: 'Airofog', model: 'ULV 120 Flex', category: 'sprayer', status: 'active', current_hours: null, depreciation_method: null,
    notes: `Named by the owner; ${MIGRATION}.`,
  }).returning('id');
  await audit(knex, 'added', added.id, { name: FOGGER });
}

exports.up = async function up(knex) {
  for (const table of ['equipment', 'maintenance_schedules', 'maintenance_alerts', 'audit_log']) {
    if (!(await knex.schema.hasTable(table))) return;
  }
  await retireSprayer(knex);
  await addFogger(knex);
};

exports.down = async function down() {};
