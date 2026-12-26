/**
 * Merge the duplicate products (owner 2026-12-26: "duplicates need to be merged ... just make sure 100% correct on them").
 *
 * 20260712000051 and 20260907000018 turned these duplicates off and moved their names to the product we keep, but the rows
 * still show in Inventory. merged_into_id says which product a duplicate became, and the Inventory list leaves merged rows out.
 * Nothing is deleted or moved: past visits keep the product they logged.
 *
 * A pair merges only when the live rows prove it: one row of each name, the kept one on and the duplicate off, the expected EPA
 * number or ingredient, and nothing on the duplicate that still needs a person (stock, an open order, a price waiting for
 * approval, a protocol or service that uses it, a vendor price the kept product lacks). Any other pair stays in the list
 * as it was, and its reasons are logged and audited.
 *
 * Left for the owner's label pictures: roach gel, LESCO 24-0-11, Chelated Iron Plus and Stonewall 0-0-7.
 */
const { recordAuditEvent } = require('../../services/audit-log');

const MIGRATION = '20261226010000_merge_duplicate_products';
// epa/ingredient: what each row must show. Fertilizers and Hydretain have no EPA number; their names carry the same analysis.
const PAIRS = [
  { keep: 'Demand CS', duplicate: 'Demand CS Insecticide', epa: '100-1066', ingredient: 'cyhalothrin' },
  { keep: 'Trelona ATBS Bait Station', duplicate: 'Trelona ATBS Annual Bait Station', epa: '499-557', ingredient: 'novaluron' },
  { keep: 'Heritage TL', duplicate: 'Heritage TL Fungicide', epa: '100-1191', ingredient: 'azoxystrobin' },
  { keep: 'Primo Maxx Plant Growth Regulator for Turf', duplicate: 'Primo Maxx', epa: '100-937', ingredient: 'trinexapac' },
  { keep: 'Fusilade II Post Emergent Liquid Herbicide', duplicate: 'Fusilade II Fluazifop-P-Butyl 24.5% Post Emergent Liquid Herbicide', epa: '100-1084', ingredient: 'fluazifop' },
  { keep: 'Tenacity Herbicide', duplicate: 'Tenacity Post Emergent Liquid Herbicide', epa: '100-1267', ingredient: 'mesotrione' },
  { keep: 'Certainty Turf Herbicide', duplicate: 'Certainty Turf Post Emergent Dry Herbicide', epa: '59639-226', ingredient: 'sulfosulfuron' },
  { keep: 'Drive XLR8 Post Emergent Liquid Herbicide', duplicate: 'Drive XLR8 Herbicide Crabgrass Killer', epa: '7969-272', ingredient: 'quinclorac' },
  { keep: 'SpeedZone Southern', duplicate: 'SpeedZone Southern EW', epa: '2217-1031', ingredient: 'carfentrazone' },
  { keep: 'LESCO K-Flow 0-0-25 17% S Turfgrass Liquid Fertilizer', duplicate: 'LESCO K-Flow 0-0-25' },
  { keep: 'LESCO Green Flo 6-0-0 10% Ca', duplicate: 'LESCO Green Flo 6-0-0 10% Ca Turfgrass Liquid Fertilizer' },
  { keep: 'LESCO High Manganese Combo AM 1% Mg 5.75% S 3% Fe 4% Mn Chelated Micronutrient Liquid Fertilizer',
    duplicate: 'LESCO High Manganese Combo Chelated Micronutrients AM 1% Mg 5.75% S 3% Fe 4% Mn Micronutrient Liquid Soil Amendment' },
  { keep: 'LESCO CarbonPro-L w/ MobilEX Biostimulant Liquid Soil Amendment', duplicate: 'LESCO CarbonPro-L w/ MobilE' },
  { keep: 'Hydretain Liquid', duplicate: 'Hydretain Liquid Humectant' },
];

const epaOf = (row) => (String(row.epa_reg_number || '').match(/\b\d+-\d+(?:-\d+)?\b/) || [null])[0];

function identityProblems(pair, row, label) {
  const epa = epaOf(row);
  if (!pair.epa) return epa ? [`${label} has EPA number ${epa}, none expected`] : [];
  if (epa) return epa === pair.epa ? [] : [`${label} has EPA number ${epa}, not ${pair.epa}`];
  return String(row.active_ingredient || '').toLowerCase().includes(pair.ingredient)
    ? [] : [`${label} has no EPA number and does not name ${pair.ingredient}`];
}

// Whatever still lives on the duplicate and would drop out of sight with it.
const LEFT_ON_DUPLICATE = [
  ['an open order', (knex, id) => knex('product_restock_requests').where({ product_id: id }).whereIn('status', ['open', 'ordered'])],
  ['a price waiting for approval', (knex, id) => knex('price_approvals').where({ product_id: id, status: 'pending' })],
  ['a vendor price waiting for approval', (knex, id) => knex('price_approval_events').where({ product_id: id, approval_status: 'pending' })],
  ['a service that uses it', (knex, id) => knex('service_product_usage').where({ product_id: id })],
  ['a protocol that uses it', (knex, id) => knex('protocol_template_products').where({ product_id: id })],
  ['a lawn protocol that uses it', (knex, id) => knex('lawn_protocol_products').where({ product_id: id })],
];

async function leftOnDuplicate(knex, keep, duplicate) {
  const found = Number(duplicate.inventory_on_hand || 0) !== 0
    ? [`stock on the duplicate: ${Number(duplicate.inventory_on_hand)} ${duplicate.inventory_unit || ''}`.trim()] : [];
  for (const [label, query] of LEFT_ON_DUPLICATE) {
    if (await query(knex, duplicate.id).first('id')) found.push(label);
  }
  const priced = (id) => knex('vendor_pricing').where({ product_id: id, is_active: true })
    .whereRaw('COALESCE(price_amount, price) > 0');
  const missing = await priced(duplicate.id).whereNotIn('vendor_id', priced(keep.id).select('vendor_id')).first('id');
  if (missing) found.push('a vendor price the kept product does not have');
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
    if (keep.active === false) problems.push('the kept product is inactive');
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
  if (!(await knex.schema.hasTable('products_catalog'))) return;
  if (!(await knex.schema.hasColumn('products_catalog', 'merged_into_id'))) {
    await knex.schema.alterTable('products_catalog', (t) => {
      t.uuid('merged_into_id').nullable().references('id').inTable('products_catalog').onDelete('SET NULL');
    });
  }
  for (const pair of PAIRS) await mergePair(knex, pair);
};

// Dropping the column puts every merged row back in the list; no other data changed.
exports.down = async function down(knex) {
  if (!(await knex.schema.hasColumn('products_catalog', 'merged_into_id'))) return;
  await knex.schema.alterTable('products_catalog', (t) => t.dropColumn('merged_into_id'));
};

exports.PAIRS = PAIRS;
