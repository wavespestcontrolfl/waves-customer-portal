/**
 * Armada in the old Bermuda program's October and November steps goes down only where there is large patch (owner 2026-12-26), as
 * protocols.json has it. The rows were on every plan, for spring dead spot, which is not on the label (EPA 101563-142); a visit pinned to
 * the archived program would have lost its product list, because the plan no longer picks Armada by itself.
 *
 * A row moves only while it still holds the seeded flag. Each row as it was is kept in lawn_protocol_audit_log.
 * down() is a documented no-op.
 */
const NAME = 'Armada 50 WDG';
const WINDOWS = ['oct_final_n_sds_prevent', 'nov_sds_prevent_2_k'];
const ACTION = 'armada_only_for_large_patch';
const TRIGGER = 'large_patch_active';

exports.up = async function up(knex) {
  const rows = await knex('lawn_protocol_products as p')
    .join('lawn_protocol_windows as w', 'w.id', 'p.lawn_protocol_window_id')
    .join('lawn_protocols as l', 'l.id', 'w.lawn_protocol_id')
    .where({ 'p.product_name': NAME, 'p.default_in_plan': true, 'l.grass_track': 'bermuda' })
    .whereIn('w.window_key', WINDOWS).whereRaw("p.gates->>'sdsPreventive' = 'true'")
    .select('p.id', 'p.default_in_plan', 'p.gates', 'l.id as protocol_id');
  for (const row of rows) {
    const { sdsPreventive: _sdsPreventive, ...rest } = row.gates;
    const after = { default_in_plan: false, gates: { ...rest, trigger: TRIGGER } };
    await knex('lawn_protocol_products').where({ id: row.id }).update({ ...after, gates: JSON.stringify(after.gates), updated_at: knex.fn.now() });
    await knex('lawn_protocol_audit_log').insert({
      lawn_protocol_id: row.protocol_id, actor_name: 'migration 20261226190300', entity_type: 'product', entity_id: row.id, action: ACTION,
      changed_fields: JSON.stringify(['default_in_plan', 'gates']), before_snapshot: JSON.stringify({ default_in_plan: true, gates: row.gates }),
      after_snapshot: JSON.stringify(after), metadata: JSON.stringify({ migration: '20261226190300_armada_only_for_large_patch' }),
    });
  }
};

// Documented no-op: see the header.
exports.down = async function down() {};

Object.assign(exports, { NAME, WINDOWS, ACTION, TRIGGER });
