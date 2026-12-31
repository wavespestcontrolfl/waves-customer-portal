'use strict';

/**
 * Azoxy 2SC Select no longer stands in for Artavia 2 SC (owner 2026-12-30: "Yes." to taking it off the lawn card, the protocol and the
 * approved generics list, and keeping Artavia at 0.77 fl oz in 2 gallons per 1,000 sq ft).
 *
 * Its label (EPA 89442-21, 2025-08-18) caps turf sprays at 0.0025 lb of active per gallon, about 0.154 fl oz; our mix is 0.385. Artavia's
 * label (EPA 91234-74, 2026-07-01) has no such cap. off_for_price is false, so the weekly price check never brings it back. The pair and
 * the product row are kept: nothing is deleted. down() is a no-op: audit_log holds what was there.
 */
const [ARTAVIA, AZOXY] = ['Artavia 2 SC (Azoxy)', 'Azoxy 2SC Select'];

exports.up = async function up(knex) {
  const pairs = await knex('approved_product_generics').where({ product_name: ARTAVIA, generic_name: AZOXY })
    .where((q) => q.where({ active: true }).orWhere({ off_for_price: true }))
    .update({ active: false, off_for_price: false, updated_at: knex.fn.now() }).returning('id');
  for (const { id } of pairs) {
    await require('../../services/audit-log').recordAuditEvent({
      actor_type: 'system', action: 'migration:20261230080000:pair_off', resource_type: 'approved_product_generics', resource_id: String(id),
      metadata: { brand: ARTAVIA, generic: AZOXY }, critical: true, trx: knex,
    });
  }
};

exports.down = async function down() {};
