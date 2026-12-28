/**
 * Lawn protocol v13, round 2 of the 9-visit plan: Dimension 0.21% 18-0-10 goes from 2.78 to 4.04 lb per 1,000 sq ft (owner 2026-12-28).
 * 4.04 is the label's rate (EPA 10404-87, Table 1, Coastal South, high-cut turf) to stop crabgrass before it comes up; 2.78 was sized
 * from 0.5 lb N and sat at the rate for states north of us. Nitrogen on that visit goes from 0.5 to 0.73 lb, and the 9-visit year
 * from 2.98 to 3.21 lb, under the 4 lb a year in every ordinance row.
 *
 * The staged row takes the form of October's 4.04 lb bag: a stated rate in lb, with its N and K2O in the gates. Only a row still
 * exactly as it was (no stated rate, 0.5 lb N) changes; another one is left and logged. Each protocol gets one lawn_protocol_audit_log
 * row holding the old values. A second run writes nothing. down() is a documented no-op, as in 20261228020000.
 */
const { V13_VERSION } = require('./20261005120000_lawn_protocol_v13_staged');
const { DIMENSION, APRIL_WINDOW } = require('./20261006150000_lawn_v13_april_9x_branch');

const ACTION = 'v13_round2_dimension_label_rate';
const LOG = '[lawn-v13-round2-dimension]';
const RATE = 4.04;
const OLD_N = '0.5 lb N/1000';
const NEW_GATES = { targetN: '0.73 lb N/1000', targetK2O: '0.4 lb K2O/1000' };
const TABLES = ['lawn_protocols', 'lawn_protocol_windows', 'lawn_protocol_products', 'lawn_protocol_audit_log'];

const isNew = (row) => row.rate_unit === 'lb' && Number(row.rate_per_1000) === RATE;
const isOld = (row) => row.rate_unit === 'lb_n' && row.rate_per_1000 == null && row.gates?.targetN === OLD_N;
const snapshot = (id, { rate_per_1000, rate_unit, gates }) => JSON.stringify({ rowId: id, rate_per_1000, rate_unit, gates });

async function raise(knex, row, protocolId) {
  const next = { rate_per_1000: RATE, rate_unit: 'lb', gates: { ...row.gates, ...NEW_GATES } };
  await knex('lawn_protocol_products').where({ id: row.id }).update({ ...next, gates: JSON.stringify(next.gates), updated_at: knex.fn.now() });
  await knex('lawn_protocol_audit_log').insert({
    lawn_protocol_id: protocolId,
    actor_name: 'migration 20261228070000',
    entity_type: 'protocol',
    entity_id: protocolId,
    action: ACTION,
    changed_fields: JSON.stringify(['rate_per_1000', 'rate_unit', 'gates']),
    before_snapshot: snapshot(row.id, row),
    after_snapshot: snapshot(row.id, next),
    metadata: JSON.stringify({ migration: '20261228070000_lawn_v13_round2_dimension_label_rate' }),
  });
}

exports.up = async function up(knex) {
  for (const table of TABLES) if (!(await knex.schema.hasTable(table))) return;
  const found = await knex('lawn_protocol_products as p')
    .join('lawn_protocol_windows as w', 'p.lawn_protocol_window_id', 'w.id')
    .join('lawn_protocols as l', 'w.lawn_protocol_id', 'l.id')
    .where({ 'l.version': V13_VERSION, 'w.window_key': APRIL_WINDOW, 'p.product_name': DIMENSION })
    .orderBy('p.id').select('p.id', 'l.id as protocol_id');
  let changed = 0;
  for (const { id, protocol_id: protocolId } of found) {
    const row = await knex('lawn_protocol_products').where({ id }).forUpdate().first();
    if (isOld(row)) {
      await raise(knex, row, protocolId);
      changed += 1;
    } else if (!isNew(row)) console.log(`${LOG} kept ${snapshot(id, row)}`);
  }
  console.log(`${LOG} ${changed} of ${found.length} rows changed`);
};

exports.down = async function down() {};

exports.ACTION = ACTION;
