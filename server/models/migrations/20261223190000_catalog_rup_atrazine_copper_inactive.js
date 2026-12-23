/**
 * Two catalog switches from a check of the products off the public page against EPA's records (owner 2026-12-23).
 *
 * - Atrazine 4L (EPA 19713-11): EPA lists it as a restricted use pesticide, and no migration set restricted_use. The
 *   compliance ledger copies that column onto each new application, and the public product page leaves these products out.
 * - Southern Ag Copper Fungicide 27.15% (EPA 10465-3-829): the registration behind it, 10465-3, now 8419-1, was cancelled
 *   2026-11-13 (maintenance fee not paid). The row goes inactive and stays for history.
 *
 * Each needs exactly one row with the name and that registration. Each write is audited with its before value. Ledger rows
 * already written are not touched. down() is a no-op: these rows are edited by the office.
 */
const { recordAuditEvent } = require('../../services/audit-log');

const MIGRATION = '20261223190000_catalog_rup_atrazine_copper_inactive';

const SWITCHES = [
  { name: 'Atrazine 4L', epa: '19713-11', column: 'restricted_use', value: true },
  { name: 'Southern Ag Copper Fungicide 27.15%', epa: '10465-3-829', column: 'active', value: false },
];

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('products_catalog')) || !(await knex.schema.hasTable('audit_log'))) return;
  for (const { name, epa, column, value } of SWITCHES) {
    const rows = await knex('products_catalog').whereRaw('LOWER(name) = LOWER(?)', [name]).forUpdate()
      .select('id', 'name', 'epa_reg_number', column);
    const [row] = rows;
    if (rows.length !== 1 || String(row.epa_reg_number || '').trim() !== epa || row[column] === value) continue;
    await knex('products_catalog').where({ id: row.id }).update({ [column]: value, updated_at: knex.fn.now() });
    await recordAuditEvent({
      actor_type: 'system',
      action: `migration:${MIGRATION}`,
      resource_type: 'products_catalog',
      resource_id: String(row.id),
      metadata: { migration: MIGRATION, product: row.name, before: { [column]: row[column] }, after: { [column]: value } },
      critical: true,
      trx: knex,
    });
  }
};

exports.down = async function down() {};
