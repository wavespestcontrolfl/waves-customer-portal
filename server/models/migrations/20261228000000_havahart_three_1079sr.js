/**
 * Three Havahart 1079SR live traps and no 1085 (owner 2026-12-27). The list held two of each.
 * The 1079SR purchase date is from the owner's Amazon order: August 7, 2025.
 *
 * The 1085s retire, the same soft removal as DELETE /api/admin/equipment-maintenance/:id, and their reminders stop. Nothing is
 * deleted and the tax register is not touched. The third trap copies what its twin is, never its price, serial, truck or holder.
 * A purchase date already on file stays. Anything skipped is logged. down() is a no-op: the audit rows hold the old values.
 */
const { recordAuditEvent } = require('../../services/audit-log');

const MIGRATION = '20261228000000_havahart_three_1079sr';
const PURCHASED = '2025-08-07';
const THIRD = 'Havahart 1079SR large live trap #3';
const DEAD_STATUSES = ['retired', 'sold', 'lost'];
const TOOL_ALERT_TYPES = ['tool_missing', 'tool_damaged'];
const OPEN_ALERTS = ['new', 'acknowledged'];

const live = (knex, model) => knex('equipment').whereRaw('name ~* ?', [`havahart.*${model}`]).whereNotIn('status', DEAD_STATUSES).orderBy('name');

const audit = (knex, action, id, metadata) => recordAuditEvent({
  actor_type: 'system', action: `migration:${MIGRATION}:${action}`, resource_type: 'equipment', resource_id: String(id),
  metadata, critical: true, trx: knex,
});

async function retire(knex, { id, name, status }) {
  // An open truck check alert closes with an outcome on the Equipment page, as that route asks.
  if (await knex('maintenance_alerts').where({ equipment_id: id }).whereIn('alert_type', TOOL_ALERT_TYPES).whereIn('status', OPEN_ALERTS).first('id')) {
    console.warn(`[${MIGRATION}] ${name}: open truck check alert, left as it is`);
    return;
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

async function addThird(knex) {
  const traps = await live(knex, '1079SR').select('category', 'subcategory', 'make', 'model', 'kit_key');
  if (traps.length !== 2) {
    console.warn(`[${MIGRATION}] ${traps.length} live 1079SR traps, expected 2: none added`);
    return;
  }
  // The table's defaults (0 hours, a tax method) would be facts nobody gave.
  const [added] = await knex('equipment').insert({
    ...traps[0], name: THIRD, status: 'active', current_hours: null, depreciation_method: null, notes: `Counted by the owner; ${MIGRATION}.`,
  }).returning('id');
  await audit(knex, 'added', added.id, { name: THIRD });
}

exports.up = async function up(knex) {
  for (const table of ['equipment', 'maintenance_schedules', 'maintenance_alerts', 'audit_log']) {
    if (!(await knex.schema.hasTable(table))) return;
  }
  const extras = await live(knex, '1085').forUpdate().select('id', 'name', 'status');
  if (!extras.length) console.warn(`[${MIGRATION}] no live 1085, nothing retired`);
  for (const extra of extras) await retire(knex, extra);
  await addThird(knex);
  for (const { id, name, purchase_date: had } of await live(knex, '1079SR').select('id', 'name', 'purchase_date')) {
    if (had) {
      console.warn(`[${MIGRATION}] ${name}: already has a purchase date, left as it is`);
      continue;
    }
    await knex('equipment').where({ id }).update({ purchase_date: PURCHASED, updated_at: knex.fn.now() });
    await audit(knex, 'dated', id, { before: { purchase_date: null }, after: { purchase_date: PURCHASED } });
  }
};

exports.down = async function down() {};
