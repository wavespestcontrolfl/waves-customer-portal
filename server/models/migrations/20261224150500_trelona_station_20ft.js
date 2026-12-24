/**
 * Trelona stations are quoted 20 ft apart (owner 2026-12-24, "do 20 feet for all"), the spacing the estimate prices (pricing-engine
 * constants TERMITE.systems.trelona.spacingFt). Two records still say 15 ft, written by 20261222190000 and 20261222110000:
 *   products_catalog "Trelona ATBS Bait Station": 1 each/15ft -> 1 each/20ft (the close-out prefills its rate from it).
 *   service_product_usage "Termite Bait": the note, words only.
 * No price reads either. Each row changes only while it still holds the exact text a migration wrote, so an office edit stays and a
 * second run changes nothing. One critical audit_log event per row. pricing_config termite_install.station_spacing_ft (10) is
 * retired and read by nothing, so it is left alone.
 *
 * down() is a documented no-op: both rows are office-editable. The audit_log events hold the values from before.
 */
const TAG = 'migration:20261224150500_trelona_station_20ft';
const NAME = 'Trelona ATBS Bait Station';
const NOTE_BEFORE = 'Loaded station (2 cartridges included) — 1 per 15 linear ft perimeter (Trelona label default; engine spacingFt). Replacement cartridges are costed per station by the pricing engine, not here.';
const NOTE_AFTER = 'Loaded station (2 cartridges included) — 1 per 20 linear ft perimeter, the label limit (engine spacingFt). Replacement cartridges are costed per station by the pricing engine, not here.';

const CHANGES = [
  { table: 'products_catalog', where: { name: NAME, active: true, default_rate: '1', default_unit: 'each/15ft' }, set: { default_unit: 'each/20ft' }, stamped: true },
  { table: 'service_product_usage', where: { service_type: 'Termite Bait', notes: NOTE_BEFORE }, set: { notes: NOTE_AFTER } },
];

async function change(knex, { table, where, set, stamped }) {
  if (!(await knex.schema.hasTable(table))) return;
  const rows = await knex(table).where(where).select('*').forUpdate();
  if (rows.length !== 1) {
    console.log(`[20261224150500] ${table}: ${rows.length} rows a migration wrote, kept`);
    return;
  }
  const [row] = rows;
  await knex(table).where({ id: row.id }).update({ ...set, ...(stamped ? { updated_at: knex.fn.now() } : {}) });
  const before = Object.fromEntries(Object.keys(set).map((key) => [key, row[key]]));
  // Critical: a lost event fails the migration instead of leaving an unrecorded change.
  await require('../../services/audit-log').recordAuditEvent({
    actor_type: 'system', action: `${TAG}:${table}`, resource_type: table, resource_id: String(row.id),
    metadata: { before, after: set }, critical: true, trx: knex,
  });
}

exports.up = async function up(knex) {
  for (const item of CHANGES) await change(knex, item);
};

// Documented no-op: see the header.
exports.down = async function down() {};
