/**
 * Armada 50 WDG comes off the old Bermuda program's February step (owner 2026-12-26). With both fall sprays a third would pass the
 * label's 3.3 oz per 1,000 sq ft a year, and spring dead spot, what February had it for, is not on the label (EPA 101563-142).
 * This is the program GATE_LAWN_V13 replaced, kept behind that switch; the one program for every grass has no Armada.
 *
 * A row a finished visit points at stays. The removed row is kept whole in lawn_protocol_audit_log.
 * down() is a documented no-op.
 */
const NAME = 'Armada 50 WDG';
const WINDOW = 'feb_greenup_n1';
const ACTION = 'armada_off_february';

exports.up = async function up(knex) {
  const rows = await knex('lawn_protocol_products as p')
    .join('lawn_protocol_windows as w', 'w.id', 'p.lawn_protocol_window_id')
    .join('lawn_protocols as l', 'l.id', 'w.lawn_protocol_id')
    .where({ 'p.product_name': NAME, 'w.window_key': WINDOW, 'l.grass_track': 'bermuda' })
    .whereNotExists(knex('lawn_protocol_product_actuals as a').whereRaw('a.protocol_product_id = p.id').select(knex.raw('1')))
    .select('p.*', 'l.id as protocol_id');
  for (const { protocol_id: protocolId, ...row } of rows) {
    await knex('lawn_protocol_audit_log').insert({
      lawn_protocol_id: protocolId, actor_name: 'migration 20261226190200', entity_type: 'product', entity_id: row.id, action: ACTION,
      changed_fields: JSON.stringify(['removed']), before_snapshot: JSON.stringify(row), after_snapshot: JSON.stringify({}),
      metadata: JSON.stringify({ migration: '20261226190200_armada_off_february' }),
    });
    await knex('lawn_protocol_products').where({ id: row.id }).del();
  }
};

// Documented no-op: see the header.
exports.down = async function down() {};

Object.assign(exports, { NAME, WINDOW, ACTION });
