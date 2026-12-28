/**
 * QP MSM 60DF Turf Herbicide carries the EPA number printed on the owner's bottle, 53883-430 (his label video, 2026-12-27).
 *
 * It is the same product under a newer number: EPA lists both 53883-430 and the old 66222-146 as MSM Turf Herbicide, metsulfuron-methyl
 * 60%, now held by Control Solutions. The lawn rates on its current label (2021-01-08) are the ones already on the row: 0.25 to 1 oz an
 * acre on St. Augustine and Bermuda. Only the number, the label link and an empty bottle size change. Past visits keep their number.
 *
 * Only a row that still has the old number. down() is a no-op: the audit row holds the old values.
 */
const MIGRATION = '20261227235800_msm_turf_current_epa_number';
const EPA = '53883-430';
const LABEL = 'https://www3.epa.gov/pesticides/chem_search/ppls/053883-00430-20210108.pdf';

exports.up = async function up(knex) {
  for (const table of ['products_catalog', 'audit_log']) {
    if (!(await knex.schema.hasTable(table))) return;
  }
  const rows = await knex('products_catalog').whereILike('name', '%MSM%').where((q) => q.where({ epa_reg_number: '66222-146' }).orWhereLike('epa_reg_number', '66222-146-%'))
    .forUpdate().select('id', 'name', 'epa_reg_number', 'label_url', 'container_size');
  if (!rows.length) console.warn(`[${MIGRATION}] no MSM row with the old number, nothing changed`);
  for (const { id, name, ...before } of rows) {
    const after = { epa_reg_number: EPA, label_url: LABEL, container_size: before.container_size || '8 oz' };
    await knex('products_catalog').where({ id }).update({ ...after, updated_at: knex.fn.now() });
    await require('../../services/audit-log').recordAuditEvent({
      actor_type: 'system', action: `migration:${MIGRATION}:number`, resource_type: 'products_catalog', resource_id: String(id),
      metadata: { migration: MIGRATION, product: name, before, after }, critical: true, trx: knex,
    });
  }
};

exports.down = async function down() {};
