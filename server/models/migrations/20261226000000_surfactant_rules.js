/**
 * Surfactant facts from the product labels (read 2026-12-26; owner "Yes" the same day).
 *
 * 1. products_catalog: requires_surfactant / allows_surfactant, filled only where nobody has set them. Dismiss NXT's
 *    "required" came from the first seed and its label (EPA 101563-315) says the opposite, so that pair is corrected.
 * 2. lawn_protocol_products: "SpeedZone Southern + NIS" is "SpeedZone Southern". Its label (EPA 2217-1031) does not
 *    recommend a surfactant. The rows keep their product, rate and gates.
 *
 * Every catalog change is audited. down() keeps the data: a revert would erase later office edits.
 */
const TAG = 'migration:20261226000000';

const NEEDS = { requires_surfactant: true, allows_surfactant: true };
const AVOID = { requires_surfactant: false, allows_surfactant: false };
const FACTS = [
  ['Certainty Turf Herbicide', NEEDS],
  ['Atticus Sertay', NEEDS],
  ['Sedgehammer Halosulfuron-methyl 75% Post Emergent Soluble Herbicide', NEEDS],
  ['Halo 75WDG Select', NEEDS],
  ['Recognition Post Emergent Herbicide', NEEDS],
  ['Fusilade II Post Emergent Liquid Herbicide', NEEDS],
  ['Blindside Herbicide', AVOID],
  ['Dismiss 64 oz', AVOID],
  ['Albaugh Sulfentrazone 4SC Select', AVOID],
  ['Sulfentrazone 4SC Select', AVOID],
  ['SpeedZone Southern', AVOID],
  ['SpeedZone Southern EW', AVOID],
];
const DISMISS_NXT = 'Dismiss NXT';
const OLD_LINE = 'SpeedZone Southern + NIS';
const NEW_LINE = 'SpeedZone Southern';

async function patchProduct(knex, row, patch) {
  if (!Object.keys(patch).length) return;
  const { recordAuditEvent } = require('../../services/audit-log');
  await knex('products_catalog').where({ id: row.id }).update({ ...patch, updated_at: knex.fn.now() });
  await recordAuditEvent({
    actor_type: 'system', action: `${TAG}:surfactant`, resource_type: 'products_catalog', resource_id: String(row.id),
    metadata: { product: row.name, before: { requires_surfactant: row.requires_surfactant, allows_surfactant: row.allows_surfactant }, after: patch },
    critical: true, trx: knex,
  });
}

const rowsNamed = (knex, name) => knex('products_catalog').where({ name }).forUpdate()
  .select('id', 'name', 'requires_surfactant', 'allows_surfactant');

exports.up = async function up(knex) {
  if (await knex.schema.hasColumn('products_catalog', 'allows_surfactant')) {
    for (const [name, facts] of FACTS) {
      for (const row of await rowsNamed(knex, name)) {
        await patchProduct(knex, row, Object.fromEntries(Object.entries(facts).filter(([column]) => row[column] == null)));
      }
    }
    for (const row of await rowsNamed(knex, DISMISS_NXT)) {
      if (row.requires_surfactant !== false || row.allows_surfactant !== false) await patchProduct(knex, row, AVOID);
    }
  }
  if (await knex.schema.hasTable('lawn_protocol_products')) {
    await knex('lawn_protocol_products').where({ product_name: OLD_LINE }).update({ product_name: NEW_LINE, updated_at: knex.fn.now() });
  }
};

exports.down = async function down() {};

Object.assign(exports, { FACTS, AVOID, DISMISS_NXT, OLD_LINE, NEW_LINE });
