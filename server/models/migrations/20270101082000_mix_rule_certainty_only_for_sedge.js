/**
 * The Celsius and Certainty mixing rule says when Certainty goes in: only where sedge, kyllinga or crowfootgrass is seen (owner
 * 2027-01-01). Written only while it still holds the seeded reason, so an edit on Services, Mixing wins and a second run changes nothing.
 * down() puts the old reason back under the same check.
 */
const { recordAuditEvent } = require('../../services/audit-log');

const MIGRATION = '20270101082000_mix_rule_certainty_only_for_sedge';
const PAIR = ['Celsius WG', 'Certainty Turf Herbicide'];
const BEFORE = 'Approved weed mix. In February and June to September, spray Celsius alone: no Certainty.';
const AFTER = 'Add Certainty only where you see sedge, kyllinga or crowfootgrass. In February and June to September, spray Celsius alone: no Certainty.';

async function move(knex, from, to) {
  for (const table of ['products_catalog', 'product_mix_rules', 'audit_log']) if (!(await knex.schema.hasTable(table))) return;
  const ids = await knex('products_catalog').whereIn('name', PAIR).pluck('id');
  const wrote = await knex('product_mix_rules').whereIn('product_a_id', ids).whereIn('product_b_id', ids).where({ verdict: 'caution', reason: from })
    .update({ reason: to, version: knex.raw('version + 1'), updated_at: knex.fn.now() }).returning('id');
  for (const { id } of wrote) {
    await recordAuditEvent({
      actor_type: 'system', action: 'product_mix_rules.certainty_only_for_sedge', resource_type: 'product_mix_rules', resource_id: String(id),
      metadata: { migration: MIGRATION, products: PAIR, before: from, after: to }, critical: true, trx: knex,
    });
  }
}

exports.up = (knex) => move(knex, BEFORE, AFTER);
exports.down = (knex) => move(knex, AFTER, BEFORE);
Object.assign(exports, { PAIR, BEFORE, AFTER });
