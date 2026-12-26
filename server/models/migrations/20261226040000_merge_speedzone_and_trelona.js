/**
 * The two pairs 20261226010000 left in the list (owner 2026-12-26: "Yes" to moving the SpeedZone protocol and the Trelona price
 * over to the kept copies, then merging both pairs).
 *
 * - SpeedZone Southern EW: the lawn protocol rows on it take the kept product. Rate, role and timing stay as they are.
 * - Trelona ATBS Annual Bait Station: its vendor prices the kept product has no row for move over, with their vendor item map.
 *
 * A pair moves and merges as one step, or not at all. It stays in the list, with its reasons logged and audited, when anything
 * else still lives on the duplicate, when a lawn visit already lists the kept product, or when the move would change the kept
 * product's cost: station cost feeds termite quotes, and a price change is the owner's own decision.
 */
const { recordAuditEvent } = require('../../services/audit-log');
const { eligibleVendorPricing } = require('../../services/vendor-pricing-eligibility');

const MIGRATION = '20261226040000_merge_speedzone_and_trelona';
const PAIRS = [
  { keep: 'SpeedZone Southern', duplicate: 'SpeedZone Southern EW', epa: '2217-1031', move: moveLawnProtocolRows },
  { keep: 'Trelona ATBS Bait Station', duplicate: 'Trelona ATBS Annual Bait Station', epa: '499-557', move: moveVendorPrices },
];
const COST_COLUMNS = ['best_price', 'best_vendor', 'best_vendor_pricing_id', 'best_price_status', 'needs_pricing', 'cost_per_unit', 'cost_unit'];
const LEFT_ON_DUPLICATE = [
  ['an open order', 'product_restock_requests', (q) => q.whereIn('status', ['open', 'ordered'])],
  ['a price waiting for approval', 'price_approvals', (q) => q.where({ status: 'pending' })],
  ['a vendor price waiting for approval', 'price_approval_events', (q) => q.where({ approval_status: 'pending' })],
  ['a service that uses it', 'service_product_usage', () => {}],
  ['a protocol that uses it', 'protocol_template_products', () => {}],
  ['a lawn protocol that uses it', 'lawn_protocol_products', () => {}],
];

class PairLeft extends Error {
  constructor(problems) { super(problems.join('; ')); this.problems = problems; }
}

async function moveLawnProtocolRows(trx, keep, duplicate) {
  const rows = await trx('lawn_protocol_products').where({ product_id: duplicate.id }).orderBy('id').forUpdate();
  const windowIds = rows.map((row) => row.lawn_protocol_window_id);
  if (await trx('lawn_protocol_products').where({ product_id: keep.id }).whereIn('lawn_protocol_window_id', windowIds).first('id')) {
    throw new PairLeft(['a lawn visit already lists the kept product']);
  }
  const windows = await trx('lawn_protocol_windows').whereIn('id', windowIds).select('id', 'lawn_protocol_id');
  for (const row of rows) {
    const after = { product_id: keep.id, product_name: row.product_name === duplicate.name ? keep.name : row.product_name };
    await trx('lawn_protocol_products').where({ id: row.id }).update({ ...after, updated_at: trx.fn.now() });
    await trx('lawn_protocol_audit_log').insert({
      lawn_protocol_id: windows.find((window) => window.id === row.lawn_protocol_window_id).lawn_protocol_id,
      actor_name: `migration ${MIGRATION}`.slice(0, 160), entity_type: 'product', entity_id: row.id, action: 'merge_duplicate_product',
      changed_fields: JSON.stringify(['product_id', 'product_name']),
      before_snapshot: JSON.stringify({ product_id: row.product_id, product_name: row.product_name }),
      after_snapshot: JSON.stringify(after), metadata: JSON.stringify({ migration: MIGRATION }),
    });
  }
  return { lawnProtocolRows: rows.map((row) => row.id) };
}

async function moveVendorPrices(trx, keep, duplicate) {
  const rows = await trx('vendor_pricing').where({ product_id: duplicate.id, is_active: true })
    .whereRaw('COALESCE(price_amount, price) > 0')
    .whereNotIn('vendor_id', trx('vendor_pricing').where({ product_id: keep.id }).select('vendor_id')).orderBy('id').forUpdate();
  const ids = rows.map((row) => row.id);
  const mapIds = rows.map((row) => row.distributor_product_map_id).filter(Boolean);
  await trx('vendor_pricing').whereIn('id', ids).update({ product_id: keep.id, updated_at: trx.fn.now() });
  await trx('distributor_product_map').whereIn('id', mapIds).update({ product_id: keep.id, updated_at: trx.fn.now() });

  const { recalcBestPrice } = require('../../routes/admin-inventory');
  const cost = () => trx('products_catalog').where({ id: keep.id }).first(COST_COLUMNS);
  const before = await cost();
  await recalcBestPrice(keep.id, trx);
  const after = await cost();
  const changed = COST_COLUMNS.filter((column) => before[column] !== after[column])
    .map((column) => `${column} ${before[column]} to ${after[column]}`);
  if (changed.length) throw new PairLeft([`moving the price would change the kept product's cost: ${changed.join(', ')}`]);
  await recalcBestPrice(duplicate.id, trx);
  return { vendorPrices: ids, vendorItemMaps: mapIds };
}

async function leftOnDuplicate(trx, keep, duplicate) {
  const stock = Number(duplicate.inventory_on_hand || 0);
  const found = stock ? [`stock on the duplicate: ${stock} ${duplicate.inventory_unit || ''}`.trim()] : [];
  for (const [label, table, only] of LEFT_ON_DUPLICATE) {
    if (await trx(table).where({ product_id: duplicate.id }).modify(only).first('id')) found.push(label);
  }
  const active = (id) => trx('vendor_pricing').where({ product_id: id, is_active: true }).whereRaw('COALESCE(price_amount, price) > 0');
  const usable = (id) => eligibleVendorPricing(trx('vendor_pricing').where({ product_id: id }));
  for (const prices of [active, usable]) {
    if (!(await prices(duplicate.id).whereNotIn('vendor_id', prices(keep.id).select('vendor_id')).first('id'))) continue;
    found.push('a vendor price the kept product does not have');
    break;
  }
  return found;
}

function notOnePair(pair, kept, duplicates) {
  if (kept.length !== 1 || duplicates.length !== 1) return [`${kept.length} kept and ${duplicates.length} duplicate products by these names`];
  const problems = [];
  if (kept[0].active === false) problems.push('the kept product is inactive');
  if (duplicates[0].active !== false) problems.push('the duplicate is still active');
  for (const row of [kept[0], duplicates[0]]) {
    const [epa] = String(row.epa_reg_number || '').match(/\b\d+-\d+(?:-\d+)?\b/) || [];
    if (epa !== pair.epa) problems.push(`${row.name} has EPA number ${epa || 'none'}, not ${pair.epa}`);
  }
  return problems;
}

async function mergePair(knex, pair) {
  const named = (name) => knex('products_catalog').whereRaw('LOWER(name) = LOWER(?)', [name]).orderBy('id');
  // Price writers take this lock before the catalog row, so it comes first here too.
  for (const { id } of [...await named(pair.keep), ...await named(pair.duplicate)].sort((a, b) => (a.id < b.id ? -1 : 1))) {
    await knex.raw('SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?))', ['inventory.best_price', String(id)]);
  }
  const kept = await named(pair.keep).forUpdate();
  const duplicates = await named(pair.duplicate).forUpdate();
  if (!duplicates.length || (duplicates.length === 1 && duplicates[0].merged_into_id)) return;
  const [keep] = kept;
  const [duplicate] = duplicates;

  let problems = notOnePair(pair, kept, duplicates);
  let moved = {};
  if (!problems.length) {
    try {
      // A savepoint: a pair that cannot merge keeps everything where it was.
      moved = await knex.transaction(async (trx) => {
        const what = await pair.move(trx, keep, duplicate);
        const left = await leftOnDuplicate(trx, keep, duplicate);
        if (left.length) throw new PairLeft(left);
        await trx('products_catalog').where({ id: duplicate.id }).update({ merged_into_id: keep.id, updated_at: trx.fn.now() });
        return what;
      });
    } catch (error) {
      if (!(error instanceof PairLeft)) throw error;
      problems = error.problems;
    }
  }
  const merged = problems.length === 0;
  await recordAuditEvent({
    actor_type: 'system', action: `migration:${MIGRATION}:${merged ? 'merged' : 'left'}`,
    resource_type: 'products_catalog', resource_id: String(duplicate.id),
    metadata: { duplicate: pair.duplicate, kept: pair.keep, keptId: keep?.id || null, moved, problems }, critical: true, trx: knex,
  });
  console.info(`[${MIGRATION}] ${pair.duplicate}: ${merged ? `merged into ${pair.keep}, moved ${JSON.stringify(moved)}` : `left in the list (${problems.join('; ')})`}`);
}

exports.up = async function up(knex) {
  if (!(await knex.schema.hasColumn('products_catalog', 'merged_into_id'))) return;
  for (const pair of PAIRS) await mergePair(knex, pair);
};

// Data correction: the audit rows name every row that moved, and moving them back would undo later edits.
exports.down = async function down() {};
