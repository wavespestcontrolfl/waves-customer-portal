/**
 * Certainty goes back to the amount it had before 20261228101000 set it to zero (owner 2026-12-28: "I thought certainty was accurate.
 * We've had like 1.5 or 1.75 of those small little jars"). That zero was a misread of his message. Heritage G stays at zero.
 *
 * The amount comes from the stock entry that zero wrote, so nothing is guessed. Restored only while that entry is still the last thing
 * that moved the company's stock (a truck count or a transfer between trucks does not). Anything else is logged and left for the
 * office. down() is a no-op: stock may have moved by then.
 */
const MIGRATION = '20261228102000_certainty_count_restored';
const NAME = 'Certainty Turf Herbicide';
const ZEROED = { source: 'owner_count_via_claude', reason: 'The owner said it is used up' };

exports.up = async function up(knex) {
  for (const table of ['products_catalog', 'product_inventory_movements', 'audit_log']) {
    if (!(await knex.schema.hasTable(table))) return;
  }
  const rows = await knex('products_catalog').where({ name: NAME, active: true }).forUpdate();
  const [product] = rows;
  const last = product && await knex('product_inventory_movements').where({ product_id: product.id })
    .whereNotIn('movement_type', ['truck_count', 'tech_transfer']).orderBy('created_at', 'desc').first();
  const zeroed = last?.metadata?.source === ZEROED.source && last.metadata.reason === ZEROED.reason && Number(product.inventory_on_hand) === 0;
  const amount = Number(last?.stock_before);
  if (rows.length !== 1 || !zeroed || !(amount > 0)) {
    console.warn(`[${MIGRATION}] ${NAME}: not restored (${rows.length} active, ${product?.inventory_on_hand} on hand, ${zeroed ? 'no earlier amount' : 'the zero is not the last entry'})`);
    return;
  }
  const unit = product.inventory_unit;
  await knex('products_catalog').where({ id: product.id }).update({ inventory_on_hand: amount, updated_at: knex.fn.now() });
  await knex('product_inventory_movements').insert({
    product_id: product.id, movement_type: 'correction', quantity: amount, unit, stock_before: 0, stock_after: amount,
    metadata: { source: 'owner_count_via_claude', reason: 'Set to zero by mistake; the count before it was right', setTotal: amount, delta: amount },
  });
  await require('../../services/audit-log').recordAuditEvent({
    actor_type: 'system', action: `migration:${MIGRATION}:count`, resource_type: 'products_catalog', resource_id: String(product.id),
    metadata: { migration: MIGRATION, product: NAME, before: 0, after: amount, unit }, critical: true, trx: knex,
  });
  console.log(`[${MIGRATION}] ${NAME}: 0 to ${amount} ${unit}`);
};

exports.down = async function down() {};
