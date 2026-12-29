/**
 * One row per product where only the size differed (owner 2026-12-29: "Yes" to keeping NUTRIROOT 1 gal, Dominion 2L 27.5 oz and
 * the QuikPRO Dry 6.8 lb jug, with the other sizes merged into them and nothing deleted).
 *
 * The rules of 20261226010000: the other size is switched off and points at the kept row through merged_into_id, so past visits keep
 * the product they logged and a search for the old name finds the kept one. A pair with any doubt stays as it was, still on, with its
 * reasons logged and audited.
 *
 * Names on receipts (product_aliases) stay on the merged size on purpose. Receipts fill in a missing size from the product's
 * container, so a moved name would count a gallon as a 27.5 oz bottle. Unmatched, the receipt waits for a person.
 *
 * Arbor OTC is left out: the palm injection card and the lethal bronzing protocol use the 5 oz row, not the 1 oz he was shown.
 */
const { recordAuditEvent } = require('../../services/audit-log');
const { eligibleVendorPricing } = require('../../services/vendor-pricing-eligibility');

const MIGRATION = '20261229030000_merge_product_sizes';
const PAIRS = [
  { keep: 'Arborjet NUTRIROOT 1 gal', size: 'Arborjet NUTRIROOT 1 qt', epa: null },
  { keep: 'Arborjet NUTRIROOT 1 gal', size: 'Arborjet NUTRIROOT 2.5 gal', epa: null },
  { keep: 'Dominion 2L 27.5 oz', size: 'Dominion 2L 1 gal', epa: '53883-229' },
  { keep: 'Roundup QuikPRO Dry', size: 'Roundup QuikPRO Dry Dose Pak (15 x 1.5 oz)', epa: '524-535' },
];

// Whatever still lives on the merged size and would drop out of sight with it.
const LEFT_ON_SIZE = [
  ['an open order', 'product_restock_requests', (q) => q.whereIn('status', ['open', 'ordered'])],
  ['a price waiting for approval', 'price_approvals', (q) => q.where({ status: 'pending' })],
  ['a vendor price waiting for approval', 'price_approval_events', (q) => q.where({ approval_status: 'pending' })],
  ['a service that uses it', 'service_product_usage', () => {}],
  ['a protocol that uses it', 'protocol_template_products', () => {}],
  ['a lawn protocol that uses it', 'lawn_protocol_products', () => {}],
];

async function leftOnSize(knex, keep, size) {
  const stock = Number(size.inventory_on_hand || 0);
  const found = stock ? [`stock on it: ${stock} ${size.inventory_unit || ''}`.trim()] : [];
  for (const [label, table, only] of LEFT_ON_SIZE) {
    if (await knex(table).where({ product_id: size.id }).modify(only).first('id')) found.push(label);
  }
  const usable = (id) => eligibleVendorPricing(knex('vendor_pricing').where({ product_id: id }));
  if (await usable(size.id).whereNotIn('vendor_id', usable(keep.id).select('vendor_id')).first('id')) {
    found.push('a vendor price the kept product does not have');
  }
  return found;
}

function identityProblems(pair, keep, size) {
  const problems = [];
  if (keep.active === false) problems.push('the kept product is inactive');
  for (const row of [keep, size]) {
    const [epa = null] = String(row.epa_reg_number || '').match(/\b\d+-\d+(?:-\d+)?\b/) || [];
    if (epa !== pair.epa) problems.push(`${row.name} has EPA number ${epa || 'none'}, not ${pair.epa || 'none'}`);
  }
  const ingredient = (row) => String(row.active_ingredient || '').trim().toLowerCase();
  if (ingredient(keep) !== ingredient(size)) problems.push('the two sizes name different ingredients');
  return problems;
}

async function mergePair(knex, pair) {
  const named = (name) => knex('products_catalog').whereRaw('LOWER(name) = LOWER(?)', [name]).orderBy('id').forUpdate();
  const kept = await named(pair.keep);
  const sizes = await named(pair.size);
  if (!sizes.length || (sizes.length === 1 && sizes[0].merged_into_id)) return;
  const [keep] = kept;
  const [size] = sizes;
  const problems = kept.length !== 1 || sizes.length !== 1
    ? [`${kept.length} products named "${pair.keep}" and ${sizes.length} named "${pair.size}"`]
    : [...identityProblems(pair, keep, size), ...await leftOnSize(knex, keep, size)];
  const merged = problems.length === 0;
  if (merged) {
    await knex('products_catalog').where({ id: size.id }).update({ merged_into_id: keep.id, active: false, updated_at: knex.fn.now() });
  }
  await recordAuditEvent({
    actor_type: 'system', action: `migration:${MIGRATION}:${merged ? 'merged' : 'left'}`,
    resource_type: 'products_catalog', resource_id: String(size.id),
    metadata: { size: pair.size, kept: pair.keep, keptId: keep?.id || null, wasActive: size.active, problems }, critical: true, trx: knex,
  });
  console.info(`[${MIGRATION}] ${pair.size}: ${merged ? `merged into ${pair.keep}` : `left in the list (${problems.join('; ')})`}`);
}

exports.up = async function up(knex) {
  if (!(await knex.schema.hasColumn('products_catalog', 'merged_into_id'))) return;
  for (const pair of PAIRS) await mergePair(knex, pair);
};

// Data correction: the audit rows name every row that changed, and undoing them would undo later office edits.
exports.down = async function down() {};
