/**
 * The pest cost lists hold what a visit sprays since 2026-12-23 (docs/design/decisions/2026-12-23-pest-job-tab-two-tanks.md): a home
 * 240 ft around takes 0.292 fl oz of Taurus SC in its own tank, then 1.25 fl oz of Crosscheck with 0.125 fl oz of surfactant.
 * They were 1.6, 2.5 and 0.25, one shared 4 gal tank. Antapex stays 1 g.
 *
 * Cost list only: no customer price reads this table. A service type changes only while its rows are exactly the ones 20261222020000
 * and 20261222050000 wrote, notes and main product marks included, so an office edit stays; a list that is kept is logged.
 * down() is a documented no-op: the rows are office-editable. The audit_log events hold every row from before.
 */
const TAG = 'migration:20261224120000';
const LOG = '[20261224120000]';
const NOTE = 'Regular pest visit (2026-12-23, two tanks, home 240 ft around): ';
// Amount before and after, in fl oz, by product name.
const AMOUNTS = {
  'Taurus SC': [1.6, 0.292],
  'LESCO Crosscheck Plus': [2.5, 1.25],
  'LESCO 90/10 Nonionic Surfactant': [0.25, 0.125],
};
const EVERY_VISIT = ['Atticus Antapex WSG', 'LESCO 90/10 Nonionic Surfactant', 'LESCO Crosscheck Plus'];
const VISIT_NOTE = 'Regular pest visit (owner 2026-12-22): Crosscheck 2.5 fl oz + Surfactant 0.25 fl oz + Antapex 1 g. Taurus SC is on Quarterly only.';
const QUARTERLY_NOTE = 'Regular quarterly pest COGS recipe (owner 2026-12-21): Taurus SC 1.6 fl oz (0.03% label rate per 4 gal) + Crosscheck 2.5 fl oz + Antapex 1 g + Surfactant 0.25 fl oz.';
// Its products, and the note a migration left on each of its rows.
const LISTS = {
  'Quarterly Pest Control': { names: [...EVERY_VISIT, 'Taurus SC'], noteBefore: QUARTERLY_NOTE },
  'Bi-Monthly Pest Control': { names: EVERY_VISIT, noteBefore: VISIT_NOTE },
  'Monthly Pest Control': { names: EVERY_VISIT, noteBefore: VISIT_NOTE },
};

const amountBefore = (name) => (AMOUNTS[name] ? `${AMOUNTS[name][0]} fl_oz` : '1 g');
const isBefore = (noteBefore) => (row) => row.usage_per_1000sf == null
  && `${Number(row.usage_amount)} ${row.usage_unit}` === amountBefore(row.name)
  && row.is_primary === (row.name !== 'LESCO 90/10 Nonionic Surfactant')
  && row.notes === noteBefore;

const read = (knex, serviceType) => knex('service_product_usage as spu')
  .join('products_catalog as pc', 'pc.id', 'spu.product_id')
  .where('spu.service_type', serviceType)
  .select('spu.*', 'pc.name');

async function change(knex, serviceType, { names, noteBefore }) {
  const before = await read(knex, serviceType);
  if (before.map((row) => row.name).sort().join() !== names.join() || !before.every(isBefore(noteBefore))) {
    console.log(`${LOG} ${serviceType}: not the list a migration wrote, kept`);
    return;
  }
  const notes = `${NOTE}${names.map((name) => (AMOUNTS[name] ? `${name} ${AMOUNTS[name][1]} fl oz` : `${name} 1 g`)).join(' + ')}.`;
  for (const row of before) {
    await knex('service_product_usage').where({ id: row.id })
      .update({ usage_amount: AMOUNTS[row.name]?.[1] ?? row.usage_amount, notes, updated_at: knex.fn.now() });
  }
  await require('../../services/audit-log').recordAuditEvent({
    actor_type: 'system', action: `${TAG}:usage`, resource_type: 'service_product_usage', resource_id: String(before[0].id),
    metadata: { service_type: serviceType, before, after: await read(knex, serviceType) }, critical: true, trx: knex,
  });
}

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('service_product_usage'))) return;
  await knex.raw('LOCK TABLE service_product_usage IN SHARE ROW EXCLUSIVE MODE');
  for (const [serviceType, expected] of Object.entries(LISTS)) await change(knex, serviceType, expected);
};

// Documented no-op: see the header.
exports.down = async function down() {};
