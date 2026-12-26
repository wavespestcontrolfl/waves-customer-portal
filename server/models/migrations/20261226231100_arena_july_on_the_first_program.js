/**
 * Arena 50 WDG is 6.2 g (0.2203 oz) per 1,000 sq ft everywhere (owner 2026-12-26: "for everything"). 20261226110000 moved the v13
 * programs and the spot treatment; the July row of the first St. Augustine program still held 0.29 oz, and a visit pinned to that
 * program reads it. It moves only from 0.29 oz, with what it was in the audit log.
 *
 * down() is a documented no-op (a data correction's rollback is never destructive).
 */
const WHERE = { 'l.version': '2026.05', 'w.window_key': 'jul_blackout_survival', 'p.product_name': 'Arena 50 WDG', 'p.rate_unit': 'oz' };
const OLD_RATE = 0.29;
const NEW_RATE = 0.2203;
const ACTION = 'arena_first_program_rate';

exports.up = async function up(knex) {
  const rows = await knex('lawn_protocol_products as p')
    .join('lawn_protocol_windows as w', 'p.lawn_protocol_window_id', 'w.id')
    .join('lawn_protocols as l', 'w.lawn_protocol_id', 'l.id')
    .where({ ...WHERE, 'p.rate_per_1000': OLD_RATE })
    .select('p.id', 'l.id as protocol_id');
  for (const row of rows) {
    await knex('lawn_protocol_products').where({ id: row.id }).update({ rate_per_1000: NEW_RATE, updated_at: knex.fn.now() });
    await knex('lawn_protocol_audit_log').insert({
      lawn_protocol_id: row.protocol_id, actor_name: 'migration 20261226231100', entity_type: 'product', entity_id: row.id, action: ACTION,
      changed_fields: JSON.stringify(['rate_per_1000']), before_snapshot: JSON.stringify({ rate_per_1000: OLD_RATE }), after_snapshot: JSON.stringify({ rate_per_1000: NEW_RATE }),
      metadata: JSON.stringify({ migration: '20261226231100_arena_july_on_the_first_program' }),
    });
  }
};

// Documented no-op: see the header.
exports.down = async function down() {};

Object.assign(exports, { WHERE, OLD_RATE, NEW_RATE, ACTION });
