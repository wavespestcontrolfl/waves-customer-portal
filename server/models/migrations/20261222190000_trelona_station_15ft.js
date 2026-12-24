// Trelona stations go in 15 ft apart (owner 2026-12-22, "stay at 15"), the spacing the estimate prices (pricing-engine constants
// TERMITE.systems.trelona.spacingFt). The catalog row carried the label MAXIMUM, 1 each/20ft (20260816000010), and the close-out
// prefills its rate from that row (client/src/lib/product-rate-prefill.js), so a tech was shown fewer stations than were quoted.
// The label maximum stays 20 ft: label_source_note is not touched. Advance (legacy, not sold) is not touched.
//
// The row is locked and written only while it is the one active row of that name and still holds 1 each/20ft, so an admin edit made
// first wins and a second run changes nothing. No price reads this row's rate. One critical audit_log event has the before and after.
//
// down() is a documented no-op: the row is admin-editable. To undo by hand, read the audit_log event
// "migration:20261222190000_trelona_station_15ft:catalog_row".

const NAME = 'Trelona ATBS Bait Station';
const BEFORE = { default_rate: '1', default_unit: 'each/20ft' };
const UNIT_AFTER = 'each/15ft';
const MIGRATION = '20261222190000_trelona_station_15ft';
const LOG = '[20261222190000]';

exports.up = async function up(knex) {
  for (const table of ['products_catalog', 'audit_log']) if (!(await knex.schema.hasTable(table))) return;
  const rows = await knex('products_catalog').where({ name: NAME, active: true }).select('id', 'default_rate', 'default_unit').forUpdate();
  const [row] = rows;
  if (rows.length !== 1 || String(row.default_rate) !== BEFORE.default_rate || row.default_unit !== BEFORE.default_unit) {
    console.log(`${LOG} ${rows.length} active "${NAME}" row(s)${rows.length === 1 ? ` at ${row.default_rate} ${row.default_unit}` : ''}: kept`);
    return;
  }
  await knex('products_catalog').where({ id: row.id }).update({ default_unit: UNIT_AFTER, updated_at: knex.fn.now() });
  const { recordAuditEvent } = require('../../services/audit-log');
  // Critical: a lost event fails the migration (and rolls its transaction back) instead of leaving an unrecorded catalog change.
  await recordAuditEvent({
    actor_type: 'system', action: `migration:${MIGRATION}:catalog_row`,
    resource_type: 'products_catalog', resource_id: String(row.id),
    metadata: { migration: MIGRATION, name: NAME, before: BEFORE, after: { ...BEFORE, default_unit: UNIT_AFTER } },
    critical: true, trx: knex,
  });
  console.log(`${LOG} "${NAME}" default_unit -> ${UNIT_AFTER}`);
};

// A documented no-op: see the header.
exports.down = async function down() {};
