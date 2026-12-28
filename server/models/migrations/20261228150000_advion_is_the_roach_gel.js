'use strict';

/**
 * Advion Evolution is the roach gel, and Savitri comes out of Inventory (owner 2026-12-28: "Advion is the roach gel. Make sure it's in
 * inventory and remove the other one"). Steel wool is 12 pads to a bag (same day), so a bag bought adds 12.
 *
 * Savitri's row and its pair are switched off, not deleted; one that is in stock stays until it is used up. off_for_price stays false,
 * so the weekly price check never brings it back. The technicians' guide loses its name too. down() is a no-op: audit_log holds what was there.
 */
const TAG = 'migration:20261228150000';
const [ADVION, SAVITRI, WOOL] = ['Advion Evolution Cockroach Gel Bait', 'Savitri Cockroach Gel Bait', 'Rhodes American steel wool, grade #2'];
const GUIDE = ['Advion Evolution Cockroach Gel Bait (or Atticus Savitri Cockroach Gel Bait)', ADVION];

const audit = (knex, action, type, id, metadata) => require('../../services/audit-log').recordAuditEvent({
  actor_type: 'system', action: `${TAG}:${action}`, resource_type: type, resource_id: String(id), metadata, critical: true, trx: knex,
});

exports.up = async function up(knex) {
  const pairs = await knex('approved_product_generics').where({ product_name: ADVION, active: true }).whereILike('generic_name', '%savitri%')
    .update({ active: false, off_for_price: false, updated_at: knex.fn.now() }).returning('id');
  for (const { id } of pairs) await audit(knex, 'pair_off', 'approved_product_generics', id, { brand: ADVION, generic: SAVITRI });
  const off = await knex('products_catalog').where({ name: SAVITRI, active: true }).whereRaw('COALESCE(inventory_on_hand, 0) <= 0')
    .update({ active: false, updated_at: knex.fn.now() }).returning('id');
  for (const { id } of off) await audit(knex, 'product_off', 'products_catalog', id, { product: SAVITRI, before: { active: true } });
  const wool = await knex('products_catalog').where({ name: WOOL, container_size: '1 bag' }).update({ container_size: '12 pads', updated_at: knex.fn.now() }).returning('id');
  for (const { id } of wool) await audit(knex, 'size_set', 'products_catalog', id, { product: WOOL, before: '1 bag', after: '12 pads' });
  const guides = await knex('knowledge_base').where('content', 'like', `%${GUIDE[0]}%`).update({ content: knex.raw('REPLACE(content, ?, ?)', GUIDE), updated_at: knex.fn.now() }).returning('id');
  for (const { id } of guides) await audit(knex, 'guide_edit', 'knowledge_base', id, { before: GUIDE[0], after: GUIDE[1] });
};

exports.down = async function down() {};
