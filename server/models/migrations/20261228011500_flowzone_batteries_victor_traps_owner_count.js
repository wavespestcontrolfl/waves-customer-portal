/**
 * Four FlowZone batteries and six Victor rat traps, as the owner counted them (owner 2026-12-28: "I think we have 4 flow zone
 * batteries, and we only have 6 Victor rodent traps left").
 *
 * Batteries are one equipment row each, as the FlowZone chargers are: only the missing ones are added, with no price, serial, truck or
 * holder. More than four listed, or a battery listed under wording this file does not know, is logged and left for the office.
 * The trap is the rat trap that trapping visits take from stock, not the mouse trap. Its count is set only on the one active product of
 * that name, stocked by the piece, when the company's stock has not moved since he counted. A truck count or a transfer between trucks
 * does not move it. down() is a no-op: the audit rows hold the values from before.
 */
const { recordAuditEvent } = require('../../services/audit-log');

const MIGRATION = '20261228011500_flowzone_batteries_victor_traps_owner_count';
const COUNTED_AT = '2026-12-28T01:15:00.000Z';
const BATTERY = 'FlowZone 18V battery';
const BATTERIES = 4;
const KNOWN_BATTERY = /^flowzone (18v )?battery( #\d+)?$/i;
const TRAP = 'Victor Expanded Trigger Rat Snap Trap';
const TRAPS = 6;
const DEAD_STATUSES = ['retired', 'sold', 'lost'];

const audit = (knex, action, type, id, metadata) => recordAuditEvent({
  actor_type: 'system', action: `migration:${MIGRATION}:${action}`, resource_type: type, resource_id: String(id),
  metadata: { migration: MIGRATION, ...metadata }, critical: true, trx: knex,
});

async function addBatteries(knex) {
  // "Battery powered" is a sprayer and "battery charger" a charger, never a battery.
  const listed = await knex('equipment').whereRaw('name ~* ? AND name !~* ?', ['flow ?zone.*batter', 'charger|powered|sprayer']).select('name', 'status');
  const live = listed.filter((row) => !DEAD_STATUSES.includes(row.status));
  if (live.length >= BATTERIES || live.some((row) => !KNOWN_BATTERY.test(row.name))) {
    console.warn(`[${MIGRATION}] batteries: none added, ${live.length} listed (${live.map((row) => row.name).join(', ')})`);
    return;
  }
  const taken = new Set(listed.map((row) => Number(row.name.match(/#(\d+)$/)?.[1] || 1)));
  let number = 1;
  for (let missing = BATTERIES - live.length; missing > 0; number += 1) {
    if (taken.has(number)) continue;
    const name = `${BATTERY} #${number}`;
    // The table's defaults (0 hours, a tax method) would be facts nobody gave.
    const [added] = await knex('equipment').insert({
      name, category: 'tool', make: 'FlowZone', status: 'active', current_hours: null, depreciation_method: null, notes: `Counted by the owner; ${MIGRATION}.`,
    }).returning('id');
    await audit(knex, 'added', 'equipment', added.id, { name });
    missing -= 1;
  }
  console.log(`[${MIGRATION}] batteries: ${live.length} to ${BATTERIES}`);
}

async function setTraps(knex) {
  const rows = await knex('products_catalog').where({ name: TRAP, active: true }).forUpdate();
  const [product] = rows;
  const unit = product?.inventory_unit || 'each';
  const moved = product && await knex('product_inventory_movements').where({ product_id: product.id }).where('created_at', '>=', COUNTED_AT)
    .whereNotIn('movement_type', ['truck_count', 'tech_transfer']).first('id');
  if (rows.length !== 1 || unit !== 'each' || moved) {
    console.warn(`[${MIGRATION}] ${TRAP}: count not set (${rows.length} active, stocked in ${unit}, ${moved ? 'stock moved since' : 'no later movement'})`);
    return;
  }
  const before = product.inventory_on_hand == null ? null : Number(product.inventory_on_hand);
  const change = TRAPS - (before || 0);
  await knex('products_catalog').where({ id: product.id }).update({ inventory_on_hand: TRAPS, inventory_unit: unit, updated_at: knex.fn.now() });
  await knex('product_inventory_movements').insert({
    product_id: product.id, movement_type: 'correction', quantity: change, unit, stock_before: before, stock_after: TRAPS,
    metadata: { source: 'owner_count_via_claude', reason: 'Physical count by the owner: 6 left', setTotal: TRAPS, delta: change, countedAt: COUNTED_AT },
  });
  await audit(knex, 'count', 'products_catalog', product.id, { product: TRAP, before, unitBefore: product.inventory_unit, after: TRAPS, unit });
  console.log(`[${MIGRATION}] ${TRAP}: ${before} to ${TRAPS} ${unit}`);
}

exports.up = async function up(knex) {
  for (const table of ['equipment', 'products_catalog', 'product_inventory_movements', 'audit_log']) {
    if (!(await knex.schema.hasTable(table))) return;
  }
  await addBatteries(knex);
  await setTraps(knex);
};

exports.down = async function down() {};
