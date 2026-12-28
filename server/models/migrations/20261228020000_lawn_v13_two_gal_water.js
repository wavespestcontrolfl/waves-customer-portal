/**
 * Lawn protocol v13: 2 gal of water per 1,000 sq ft for Tetrino, the Dimension 2EW row the spring catch-up reads, Blindside and
 * Dispatch (owner 2026-12-28, "2 gal per 1,000 sq ft for all nine products"). Their staged rows held 1; Artavia, Velista, Acelepryn
 * and Dismiss are at 2 already, and Celsius keeps its own two (1 alone, 2 in the Certainty mix: 20261201180000).
 *
 * Labels: Tetrino (EPA 101563-196) charts 1 to 3 gal, Dimension 2EW (62719-542) at least 0.5, Blindside (279-3411) 0.5 to 4; the
 * Dispatch label states none. The rate per 1,000 sq ft does not change, only the water it goes out in.
 *
 * Only a live row of a v13 protocol still at 1 changes. A retired row, or one holding another number, is left and logged. Each
 * protocol gets one lawn_protocol_audit_log row. A second run writes nothing. down() is a documented no-op (a correction's rollback
 * is never destructive; the audit rows keep each old value).
 */
const { V13_VERSION, NAMES: N } = require('./20261005120000_lawn_protocol_v13_staged');

const MIGRATION = '20261228020000_lawn_v13_two_gal_water';
const ACTION = 'v13_two_gal_water';
const OLD = 1;
const NEW = 2;
const PRODUCTS = Object.freeze([N.TET, N.DIM, 'Blindside Herbicide', N.DSP]);
const TABLES = ['lawn_protocols', 'lawn_protocol_windows', 'lawn_protocol_products', 'lawn_protocol_audit_log'];
const LOG = '[lawn-v13-two-gal-water]';

async function liveRows(knex) {
  const ids = await knex('lawn_protocol_products as p')
    .join('lawn_protocol_windows as w', 'p.lawn_protocol_window_id', 'w.id')
    .join('lawn_protocols as l', 'w.lawn_protocol_id', 'l.id')
    .where('l.version', V13_VERSION)
    .whereIn('p.product_name', PRODUCTS)
    .whereRaw("coalesce(p.gates->>'retired', '') <> 'true'")
    .select('p.id', 'w.window_key', 'l.id as protocol_id');
  const locked = await knex('lawn_protocol_products').whereIn('id', ids.map(({ id }) => id)).forUpdate().select('id', 'product_name', 'carrier_gal_per_1000');
  return ids.map((row) => ({ ...row, ...locked.find(({ id }) => id === row.id) }));
}

const snapshot = (rows, gallons) => JSON.stringify({ rows: rows.map((row) => ({ rowId: row.id, windowKey: row.window_key, productName: row.product_name, carrier_gal_per_1000: gallons })) });

exports.up = async function up(knex) {
  for (const table of TABLES) if (!(await knex.schema.hasTable(table))) return;
  const rows = await liveRows(knex);
  const changed = rows.filter((row) => Number(row.carrier_gal_per_1000) === OLD);
  for (const row of rows.filter(({ carrier_gal_per_1000: gallons }) => ![OLD, NEW].includes(Number(gallons)))) {
    console.log(`${LOG} ${row.product_name} in ${row.window_key} holds ${row.carrier_gal_per_1000}, kept`);
  }
  await knex('lawn_protocol_products').whereIn('id', changed.map(({ id }) => id)).update({ carrier_gal_per_1000: NEW, updated_at: knex.fn.now() });
  for (const protocolId of new Set(changed.map((row) => row.protocol_id))) {
    const own = changed.filter((row) => row.protocol_id === protocolId);
    await knex('lawn_protocol_audit_log').insert({
      lawn_protocol_id: protocolId,
      actor_name: 'migration 20261228020000',
      entity_type: 'protocol',
      entity_id: protocolId,
      action: ACTION,
      changed_fields: JSON.stringify(['carrier_gal_per_1000']),
      before_snapshot: snapshot(own, OLD),
      after_snapshot: snapshot(own, NEW),
      metadata: JSON.stringify({ migration: MIGRATION }),
    });
  }
  console.log(`${LOG} ${PRODUCTS.map((name) => `${name}: ${changed.filter((row) => row.product_name === name).length}`).join('; ')} changed`);
};

exports.down = async function down() {};

exports.ACTION = ACTION;
exports.PRODUCTS = PRODUCTS;
