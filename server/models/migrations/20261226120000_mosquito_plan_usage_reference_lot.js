/**
 * The mosquito plan lists (20261226090000, 20261226110000) hold only an amount per 1,000 sq ft of lot, so the inventory page, which
 * has no lot, shows them without a cost, and a quote saved without a lot size costs $0. Each row also gets its amount for a
 * 10,000 sq ft lot, which usageAmountForArea reads only when there is no area. Rows the office gave an amount are left alone.
 *
 * Cost list only: no customer price reads this table. down() is a documented no-op.
 */
const PLAN_LISTS = ['Mosquito Treatment - Monthly Plan', 'Mosquito Treatment - Seasonal Plan'];

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('service_product_usage'))) return;
  const after = await knex('service_product_usage').whereIn('service_type', PLAN_LISTS).whereNull('usage_amount').whereNotNull('usage_per_1000sf')
    .update({ usage_amount: knex.raw('usage_per_1000sf * 10'), notes: knex.raw("concat(notes, '. The amount shown is for a 10,000 sq ft lot')") })
    .returning('*');
  if (!after.length) return;
  await require('../../services/audit-log').recordAuditEvent({
    actor_type: 'system', action: 'migration:20261226120000:usage', resource_type: 'service_product_usage', resource_id: String(after[0].id),
    metadata: { service_types: PLAN_LISTS, before: { usage_amount: null }, after }, critical: true, trx: knex,
  });
};

// Documented no-op: see the header.
exports.down = async function down() {};
