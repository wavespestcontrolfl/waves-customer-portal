/**
 * The duplicates 20261226010000 left for label checks (owner 2026-12-26: "Yes" to merging the Stonewall, Chelated Iron and old
 * Advion roach gel duplicates "with the same safety checks").
 *
 * - Stonewall 0-0-7: both rows are the 0.43% prodiamine product, EPA 10404-89.
 * - Chelated Iron Plus: every row is the 12-0-0 with 6% iron and 2% manganese.
 * - Advion Cockroach Gel and Advion Cockroach Gel Bait are one product, both switched off. Advion Evolution shares their EPA
 *   number but is another bait formula, so it is not touched.
 * LESCO 24-0-11 still waits: its rows may be different bags.
 *
 * The same rules as 20261226010000 and 20261226011000: merged_into_id only, nothing deleted or moved, and a pair with any doubt
 * stays in the list with its reasons logged and audited.
 */
const { recordAuditEvent } = require('../../services/audit-log');
const { eligibleVendorPricing } = require('../../services/vendor-pricing-eligibility');

const MIGRATION = '20261226030000_merge_duplicate_products_round_2';
const IRON = 'LESCO Chelated Iron Plus';
const PAIRS = [
  { keep: 'LESCO Stonewall 0-0-7', duplicate: 'LESCO Stonewall 0.43% 0-0-7', epa: '10404-89', ingredient: 'prodiamine' },
  { keep: IRON, duplicate: 'LESCO 12-0-0 Chelated Iron Plus' },
  { keep: IRON, duplicate: 'LESCO Chelated Iron Plus 12-0-0 2% Mn 6% Fe 4% S All Purpose Liquid Fertilizer' },
  { keep: IRON, duplicate: 'LESCO Chelated Iron Plus 12-0-0 6%Fe 2%Mn' },
  { keep: IRON, duplicate: 'LESCO Chelated Iron Plus 12-0-0 6% Fe 2% Mn All Purpose Liquid Fertilizer' },
  { keep: 'Advion Cockroach Gel Bait', duplicate: 'Advion Cockroach Gel', epa: '100-1484', ingredient: 'indoxacarb', keptMayBeOff: true },
];

function identityProblems(pair, row, label) {
  const [epa] = String(row.epa_reg_number || '').match(/\b\d+-\d+(?:-\d+)?\b/) || [];
  if (epa) return epa === pair.epa ? [] : [`${label} has EPA number ${epa}, not ${pair.epa || 'none'}`];
  if (!pair.epa || String(row.active_ingredient || '').toLowerCase().includes(pair.ingredient)) return [];
  return [`${label} has no EPA number and does not name ${pair.ingredient}`];
}

// Whatever still lives on the duplicate and would drop out of sight with it.
const LEFT_ON_DUPLICATE = [
  ['an open order', 'product_restock_requests', (q) => q.whereIn('status', ['open', 'ordered'])],
  ['a price waiting for approval', 'price_approvals', (q) => q.where({ status: 'pending' })],
  ['a vendor price waiting for approval', 'price_approval_events', (q) => q.where({ approval_status: 'pending' })],
  ['a service that uses it', 'service_product_usage', () => {}],
  ['a protocol that uses it', 'protocol_template_products', () => {}],
  ['a lawn protocol that uses it', 'lawn_protocol_products', () => {}],
];

async function leftOnDuplicate(knex, keep, duplicate) {
  const stock = Number(duplicate.inventory_on_hand || 0);
  const found = stock ? [`stock on the duplicate: ${stock} ${duplicate.inventory_unit || ''}`.trim()] : [];
  for (const [label, table, only] of LEFT_ON_DUPLICATE) {
    if (await knex(table).where({ product_id: duplicate.id }).modify(only).first('id')) found.push(label);
  }
  // A price from a vendor the kept product lacks, or the only usable one from a vendor both have.
  const active = (id) => knex('vendor_pricing').where({ product_id: id, is_active: true }).whereRaw('COALESCE(price_amount, price) > 0');
  const usable = (id) => eligibleVendorPricing(knex('vendor_pricing').where({ product_id: id }));
  for (const prices of [active, usable]) {
    if (!(await prices(duplicate.id).whereNotIn('vendor_id', prices(keep.id).select('vendor_id')).first('id'))) continue;
    found.push('a vendor price the kept product does not have');
    break;
  }
  return found;
}

async function mergePair(knex, pair) {
  const named = (name) => knex('products_catalog').whereRaw('LOWER(name) = LOWER(?)', [name]).orderBy('id').forUpdate();
  const kept = await named(pair.keep);
  const duplicates = await named(pair.duplicate);
  if (!duplicates.length) return;
  const [keep] = kept;
  const [duplicate] = duplicates;
  if (duplicates.length === 1 && duplicate.merged_into_id) return;

  const problems = [];
  if (kept.length !== 1) problems.push(`${kept.length} products named "${pair.keep}"`);
  if (duplicates.length !== 1) problems.push(`${duplicates.length} products named "${pair.duplicate}"`);
  if (!problems.length) {
    if (keep.active === false && !pair.keptMayBeOff) problems.push('the kept product is inactive');
    if (duplicate.active !== false) problems.push('the duplicate is still active');
    problems.push(...identityProblems(pair, keep, 'the kept product'), ...identityProblems(pair, duplicate, 'the duplicate'));
    problems.push(...await leftOnDuplicate(knex, keep, duplicate));
  }
  const merged = problems.length === 0;
  if (merged) await knex('products_catalog').where({ id: duplicate.id }).update({ merged_into_id: keep.id, updated_at: knex.fn.now() });
  await recordAuditEvent({
    actor_type: 'system', action: `migration:${MIGRATION}:${merged ? 'merged' : 'left'}`,
    resource_type: 'products_catalog', resource_id: String(duplicate.id),
    metadata: { duplicate: pair.duplicate, kept: pair.keep, keptId: keep?.id || null, problems }, critical: true, trx: knex,
  });
  console.info(`[${MIGRATION}] ${pair.duplicate}: ${merged ? `merged into ${pair.keep}` : `left in the list (${problems.join('; ')})`}`);
}

exports.up = async function up(knex) {
  if (!(await knex.schema.hasColumn('products_catalog', 'merged_into_id'))) return;
  for (const pair of PAIRS) await mergePair(knex, pair);
};

// The audit rows name what merged; 20261226010000's down() drops the column and puts every merged row back in the list.
exports.down = async function down() {};
