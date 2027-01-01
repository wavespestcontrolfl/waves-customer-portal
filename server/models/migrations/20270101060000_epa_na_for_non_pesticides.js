'use strict';

/**
 * Five products that are not pesticides had a blank EPA number, which reads as one still to be found (owner 2027-01-01: "let's work on
 * the pictures, EPA numbers, and safety sheets"). They now read N/A, like the other fertilizers, surfactants and cleaners.
 *
 * A dye and surfactant, a termite monitor with no active, a root fungus, and two plant oils we do not use for pest control
 * (20261223170000). Only a blank is filled, so a number the office added wins. down() is a no-op: N/A is the right value.
 */
const { recordAuditEvent } = require('../../services/audit-log');

const MIGRATION = '20270101060000_epa_na_for_non_pesticides';
const NAMES = [
  '4X Surfactant + Spray Pattern Indicator',
  'Advance Termite Inspection Cartridge (TIC)',
  'DYNOMYCO Mycorrhizae (granular)',
  'GreenHealth Peppermint Essential Oil (Mentha arvensis)',
  'Verdana Organic Cold-Pressed Neem Oil',
];

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('products_catalog')) || !(await knex.schema.hasTable('audit_log'))) return;
  const rows = await knex('products_catalog').whereIn('name', NAMES)
    .whereRaw("BTRIM(COALESCE(epa_reg_number, '')) = ''").forUpdate().select('id', 'name', 'epa_reg_number');
  for (const row of rows) {
    await knex('products_catalog').where({ id: row.id }).update({ epa_reg_number: 'N/A', updated_at: knex.fn.now() });
    await recordAuditEvent({
      actor_type: 'system',
      action: `migration:${MIGRATION}`,
      resource_type: 'products_catalog',
      resource_id: String(row.id),
      metadata: { migration: MIGRATION, product: row.name, before: { epa_reg_number: row.epa_reg_number }, after: { epa_reg_number: 'N/A' } },
      critical: true,
      trx: knex,
    });
  }
};

exports.down = async function down() {};

exports.NAMES = NAMES;
