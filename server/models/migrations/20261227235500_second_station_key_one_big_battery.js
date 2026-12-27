/**
 * Two red termite station keys, and one big M18 battery instead of two (owner 2026-12-27: a photo of both keys, and "1 of the M18
 * batteries ... attached to the Milwaukee blower").
 *
 * The second key copies what the first one is, never its price, serial, truck or holder. The battery kit keeps its row and history;
 * only its name changes. Exact names only; anything skipped is logged. down() is a no-op: the audit rows hold the old values.
 */
const { recordAuditEvent } = require('../../services/audit-log');

const MIGRATION = '20261227235500_second_station_key_one_big_battery';
const KEY = 'Trelona bait station key';
const KIT = 'Milwaukee M18 High Output battery kit (two 6.0 Ah + charger)';
const KIT_NOW = 'Milwaukee M18 High Output battery kit (one 6.0 Ah + charger)';
const DEAD_STATUSES = ['retired', 'sold', 'lost'];

const audit = (knex, action, id, metadata) => recordAuditEvent({
  actor_type: 'system', action: `migration:${MIGRATION}:${action}`, resource_type: 'equipment', resource_id: String(id), metadata, critical: true, trx: knex,
});

exports.up = async function up(knex) {
  for (const table of ['equipment', 'audit_log']) {
    if (!(await knex.schema.hasTable(table))) return;
  }
  const live = (name) => knex('equipment').where({ name }).whereNotIn('status', DEAD_STATUSES);
  const second = `${KEY} #2`;
  const twin = await live(KEY).first('category', 'subcategory', 'make', 'model', 'kit_key');
  if (twin && !(await knex('equipment').where({ name: second }).first('id'))) {
    // The table's defaults (0 hours, a tax method) would be facts nobody gave.
    const [added] = await knex('equipment').insert({
      ...twin, name: second, status: 'active', current_hours: null, depreciation_method: null, notes: `Counted by the owner; ${MIGRATION}.`,
    }).returning('id');
    await audit(knex, 'added', added.id, { name: second });
  } else console.warn(`[${MIGRATION}] ${second}: not added (${twin ? 'already listed' : 'no live first key'})`);

  const kits = await live(KIT).update({ name: KIT_NOW, updated_at: knex.fn.now() }).returning('id');
  if (!kits.length) console.warn(`[${MIGRATION}] ${KIT}: no live row, nothing renamed`);
  for (const { id } of kits) await audit(knex, 'renamed', id, { before: { name: KIT }, after: { name: KIT_NOW } });
};

exports.down = async function down() {};
