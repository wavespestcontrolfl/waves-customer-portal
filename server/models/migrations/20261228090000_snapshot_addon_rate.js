/**
 * The bed pre-emergent add-on puts Snapshot 2.5TG down at 3.4 lb per 1,000 sq ft, not 3.45 (owner 2026-12-28: "Yes, lower the
 * add-on to 3.4 too, same price"). Four rounds of 3.45 lb are 13.8 lb, just over the label's 600 lb an acre (13.77 lb) in 12 months.
 *
 * Two saved copies of the old rate, each moved only while it still holds the old value: the add-on's lawn_protocol_products row
 * and the staff note on its services row. config/protocols.json changes in the same PR. pricing_config is not touched: no price moves.
 *
 * down() is a documented no-op (a data correction's rollback is never destructive): the audit row keeps the old rate.
 */
const MIGRATION = '20261228090000_snapshot_addon_rate';
const SERVICE_KEY = 'area_addon_bed_pre_emergent';
const PRODUCT = 'Snapshot 2.5TG';
const OLD_RATE = 3.45;
const NEW_RATE = 3.4;
const OLD_NOTE = '4 applications of 3.45 lb/1,000 sq ft';
const NEW_NOTE = '4 applications of 3.4 lb/1,000 sq ft';

async function moveProtocolRow(knex) {
  const rows = await knex('lawn_protocol_products as p')
    .join('lawn_protocol_windows as w', 'p.lawn_protocol_window_id', 'w.id')
    .where({ 'w.window_key': SERVICE_KEY, 'p.product_name': PRODUCT })
    .select('p.id', 'p.rate_per_1000', 'p.rate_unit', 'w.lawn_protocol_id').forUpdate('p');
  for (const row of rows) {
    if (Number(row.rate_per_1000) !== OLD_RATE || row.rate_unit !== 'lb') {
      console.warn(`[${MIGRATION}] protocol row ${row.id} left at ${row.rate_per_1000} ${row.rate_unit}`);
      continue;
    }
    await knex('lawn_protocol_products').where({ id: row.id }).update({ rate_per_1000: NEW_RATE, updated_at: knex.fn.now() });
    await knex('lawn_protocol_audit_log').insert({
      lawn_protocol_id: row.lawn_protocol_id, actor_name: 'migration 20261228090000', entity_type: 'product', entity_id: row.id,
      action: 'snapshot_addon_rate', changed_fields: JSON.stringify(['rate_per_1000']),
      before_snapshot: JSON.stringify({ rate_per_1000: OLD_RATE }), after_snapshot: JSON.stringify({ rate_per_1000: NEW_RATE }),
      metadata: JSON.stringify({ migration: MIGRATION }),
    });
  }
}

async function moveNote(knex) {
  const row = await knex('services').where({ service_key: SERVICE_KEY }).forUpdate().first('id', 'internal_notes');
  if (!row) return;
  if (!String(row.internal_notes || '').includes(OLD_NOTE)) {
    console.warn(`[${MIGRATION}] staff note of ${SERVICE_KEY} left as it is`);
    return;
  }
  await knex('services').where({ id: row.id }).update({ internal_notes: row.internal_notes.replace(OLD_NOTE, NEW_NOTE), updated_at: knex.fn.now() });
}

exports.SERVICE_KEY = SERVICE_KEY;
exports.NEW_RATE = NEW_RATE;

exports.up = async function up(knex) {
  for (const table of ['lawn_protocol_products', 'lawn_protocol_windows', 'lawn_protocol_audit_log', 'services']) {
    if (!(await knex.schema.hasTable(table))) return;
  }
  await moveProtocolRow(knex);
  await moveNote(knex);
};

exports.down = async function down() {};
