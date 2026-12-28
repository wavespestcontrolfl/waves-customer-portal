/**
 * Rodent exclusion, from the owner on 2026-12-28.
 *
 * - The two rodent guides: pest block foam is no longer a covered material (it only ever goes behind mesh or flashing), and the final
 *   check needs 7 clear days in a row. Each edit replaces one exact phrase, so office edits stay. A phrase that is not there is logged,
 *   and so is every line that still names foam, because the live guides differ from the seeded ones.
 * - Steel wool as counted from the owner's videos: 6 bags of #3, 6 of #2, 2 of #0000 and 8 loose pads. A row is counted only while it
 *   has no count; a grade that is not listed is added.
 *
 * down() is a no-op: the office may have edited the guides, and stock may have moved.
 */
const { recordAuditEvent } = require('../../services/audit-log');

const MIGRATION = '20261228150000_rodent_exclusion_foam_rule_and_steel_wool';
const COUNTED_AT = '2026-12-28T03:00:00.000Z';

const GUIDE_EDITS = {
  'protocols/rodent-guarantee-sop.md': [
    ['(copper mesh, pest-block foam, caulk, minor hardware cloth patches)', '(copper mesh, steel wool, sealant, minor hardware cloth patches)'],
    ['the final trap check shows no activity.', 'the final trap check shows 7 days in a row with no catches and no fresh signs.'],
  ],
  'protocols/rodent-service-phases.md': [
    ['Final check about a week after sealing: no catches and no fresh signs, count out and remove every trap. Otherwise rebait and leave them in.',
      'Final check about a week after sealing: 7 days in a row with no catches and no fresh signs, count out and remove every trap. Otherwise rebait, leave them in and check again 7 days later.'],
  ],
};

const STEEL_WOOL = [
  ['Rhodes American steel wool, grade #3', '1 bag', 6],
  ['Rhodes American steel wool, grade #2', '1 bag', 6],
  ['Rhodes American steel wool, grade #0000', '1 bag', 2],
  ['Steel wool pads, loose', '1 pad', 8],
];

async function updateGuide(knex, [path, edits]) {
  const row = await knex('knowledge_base').where({ path }).forUpdate().first();
  if (!row) return console.warn(`[${MIGRATION}] ${path}: not found`);
  let content = String(row.content || '');
  for (const [from, to] of edits) {
    if (content.includes(from)) content = content.replace(from, () => to);
    else if (!content.includes(to)) console.warn(`[${MIGRATION}] ${path}: left alone, phrase not found: ${from.slice(0, 60)}`);
  }
  for (const line of content.split('\n').filter((text) => /foam/i.test(text))) console.warn(`[${MIGRATION}] ${path}: still names foam: ${line.slice(0, 300)}`);
  if (content === row.content) return undefined;
  return knex('knowledge_base').where({ id: row.id }).update({
    content, word_count: content.split(/\s+/).filter(Boolean).length, version: (Number(row.version) || 1) + 1, updated_at: knex.fn.now(),
  });
}

async function countSteelWool(knex, [name, containerSize, count]) {
  let row = await knex('products_catalog').whereRaw('LOWER(name) = LOWER(?)', [name]).forUpdate().first();
  if (!row) {
    [row] = await knex('products_catalog').insert({
      name, manufacturer: name.startsWith('Rhodes') ? 'Rhodes American' : null, container_size: containerSize, category: 'supplies',
      inventory_unit: 'each', default_unit: 'each', active: true, needs_pricing: true, customer_visibility: 'internal_only',
    }).returning('*');
  }
  if (!row.active || row.inventory_on_hand != null || row.inventory_unit !== 'each') {
    console.warn(`[${MIGRATION}] ${name}: count not set (active ${row.active}, on hand ${row.inventory_on_hand} ${row.inventory_unit})`);
    return;
  }
  await knex('products_catalog').where({ id: row.id }).update({ inventory_on_hand: count, updated_at: knex.fn.now() });
  await knex('product_inventory_movements').insert({
    product_id: row.id, movement_type: 'correction', quantity: count, unit: 'each', stock_before: null, stock_after: count,
    metadata: { source: 'owner_count_via_claude', reason: "Counted from the owner's videos", setTotal: count, delta: count, countedAt: COUNTED_AT },
  });
  await recordAuditEvent({
    actor_type: 'system', action: `migration:${MIGRATION}:count`, resource_type: 'products_catalog', resource_id: String(row.id),
    metadata: { migration: MIGRATION, product: name, before: null, after: count, unit: 'each' }, critical: true, trx: knex,
  });
}

exports.up = async function up(knex) {
  if (await knex.schema.hasTable('knowledge_base')) for (const guide of Object.entries(GUIDE_EDITS)) await updateGuide(knex, guide);
  for (const table of ['products_catalog', 'product_inventory_movements', 'audit_log']) {
    if (!(await knex.schema.hasTable(table))) return;
  }
  for (const item of STEEL_WOOL) await countSteelWool(knex, item);
};

exports.down = async function down() {};
