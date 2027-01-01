/**
 * Puts back a list that 20270101093000 replaced although the office had changed it. That one compared only the product, the amount and
 * the unit, so a changed amount per 1,000 sq ft, a [usage:...] marker, the main product or a note was lost. A migration that has run on a
 * preview is never edited, so this one runs after it: it reads the rows from before in that migration's audit event, and restores them
 * unless every field was exactly what was on file on 2027-01-01 or in a new database. A list changed since then stays as it is now.
 *
 * down() is a documented no-op: the rows are office-editable, and the audit_log events hold them.
 */
const REPLACED = 'migration:20270101093000:usage';
const TAG = 'migration:20270101103000:usage';
const LOG = '[20270101103000]';
const ANTAPEX = 'Atticus Antapex WSG';
const TEKKO_NOTE = '[usage:once_per_package] Growth regulator: 2 fl oz per gallon at 1 gallon per 1,000 sq ft (2 fl oz per 1,000 sq ft), once per job (lasts 6 months)';

// Rows as [product, amount, unit, amount per 1,000 sq ft, main product, note].
const roach = (antapexNote, gelNote) => [
  [ANTAPEX, 10, 'g', null, true, antapexNote],
  ['Advion Evolution Cockroach Gel Bait', 1, 'tube', null, true, gelNote],
  ['JT Eaton Double Jeopardy Glue Board (72-pack)', 4, 'boards', null, false, '4 glue boards: kitchen, bath(s), laundry'],
  ['Tekko Pro IGR', 2, 'fl_oz', 2, false, TEKKO_NOTE],
];
const KNOWN = {
  'Rodent Bait': [
    [['Contrac Blox', 448, 'g', null, true, '4 blocks x 28 g per station, 4 stations per house (16 blocks)']],
    [['Contrac Blox', 4, 'blocks', null, true, '2-4 blocks per tamper-resistant station']],
    [['Tomcat Bait Chunx with Bromethalin', 6, 'blocks', null, true, 'Homes: per station. Label maximum for rats is 6']],
  ],
  'Cockroach Treatment': [roach('Crack & crevice treatment (1 x 10 g label dose)', 'Gel bait — kitchen, bath, utility areas')],
  'German Roach Cleanout': [roach('Non-repellent crack-and-crevice support treatment. (1 x 10 g label dose)', 'Gel bait placement in hinges, cracks, appliances, and plumbing voids.')],
};

const num = (value) => (value == null ? null : Number(value));
const key = (list) => JSON.stringify(list.map((row) => JSON.stringify(row)).sort());
const shape = (rows) => key(rows.map((row) => [row.name, num(row.usage_amount), row.usage_unit, num(row.usage_per_1000sf), row.is_primary === true, row.notes]));
const withIds = (rows) => key(rows.map((row) => [row.id, row.product_id, num(row.usage_amount), row.usage_unit, num(row.usage_per_1000sf), row.is_primary === true, row.notes]));

const read = (knex, serviceType) => knex('service_product_usage as spu').join('products_catalog as pc', 'pc.id', 'spu.product_id')
  .where('spu.service_type', serviceType).select('spu.*', 'pc.name');

async function restore(knex, { service_type: serviceType, before, after }) {
  if ((KNOWN[serviceType] || []).some((list) => key(list) === shape(before))) return;
  const now = await read(knex, serviceType);
  if (withIds(now) !== withIds(after)) {
    console.warn(`${LOG} ${serviceType}: changed since it was replaced, so it stays. Its rows from before are in the audit log`);
    return;
  }
  await knex('service_product_usage').whereIn('id', now.map(({ id }) => id)).del();
  await knex('service_product_usage').insert(before.map(({ name, ...row }) => row));
  console.warn(`${LOG} ${serviceType}: the office had changed this list, so it is back as it was`);
  await require('../../services/audit-log').recordAuditEvent({
    actor_type: 'system', action: TAG, resource_type: 'service_product_usage', resource_id: String(before[0].id),
    metadata: { service_type: serviceType, before: after, after: before }, critical: true, trx: knex,
  });
}

exports.up = async function up(knex) {
  for (const table of ['service_product_usage', 'audit_log']) if (!(await knex.schema.hasTable(table))) return;
  await knex.raw('LOCK TABLE service_product_usage IN SHARE ROW EXCLUSIVE MODE');
  for (const { metadata } of await knex('audit_log').where({ action: REPLACED }).select('metadata')) await restore(knex, metadata);
};

// Documented no-op: see the header.
exports.down = async function down() {};
