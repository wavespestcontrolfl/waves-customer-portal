/**
 * Shop supplies and tools the owner filmed on the shelf (owner 2026-12-26) that the catalog did not hold.
 *
 * - Counts, prices and reorder levels stay blank: the video shows the items, not a count or a receipt.
 * - Liquids are stocked in fluid ounces, the unit a completed visit records. Pieces and sealed oil quarts are counted.
 * - The two low-splash bleaches are different products: 121 fl oz (blue label) and a concentrated 81 fl oz (purple label). CDC
 *   says splashless bleach is not appropriate for disinfection, so neither gets a sanitation rate.
 * - The Great Value bleach and vinegar are their own rows. The catalog's 12.5% liquid chlorine and Harris 30% vinegar are
 *   stronger products, and the rodent cleanup mix is written for the 12.5% one, so neither may stand in for the other.
 * - Category "supplies" keeps them out of treatment lists, reports and recaps.
 *
 * An item is added only when no row, active or not, already looks like it; otherwise it is logged and left alone.
 * down() is a no-op: a row can hold stock, orders or edits by then.
 */
const MIGRATION = '20261226020000_shelf_video_supplies_and_tools';

// `like`: every pattern must match a name for that row to count as the same item.
const SUPPLIES = [
  { name: 'Kirkland Signature 5W-30 Full Synthetic Motor Oil', manufacturer: 'Kirkland Signature', container_size: '1 qt', like: ['%5w%30%', '%oil%'] },
  { name: 'Great Value Low-Splash Bleach 121 fl oz (blue label)', manufacturer: 'Great Value', container_size: '121 fl oz', unit: 'fl_oz', like: ['%splash%', '%bleach%'] },
  { name: 'Great Value Low-Splash Bleach 81 fl oz concentrated (purple label)', manufacturer: 'Great Value', container_size: '81 fl oz', unit: 'fl_oz', like: ['%splash%', '%bleach%', '%81%'] },
  { name: 'Great Value Distilled White Vinegar', manufacturer: 'Great Value', container_size: '1 gal', unit: 'fl_oz', like: ['%white%', '%vinegar%'] },
  { name: 'Swan 70% Isopropyl Alcohol', manufacturer: 'Swan', container_size: '32 fl oz', unit: 'fl_oz', like: ['%isopropyl%'] },
  { name: 'Empty trigger spray bottle', container_size: '1 bottle', label_source_note: "Bought at Lowe's.", like: ['%spray bottle%'] },
];
const TOOLS = [
  { name: 'Shoulder Vac Pro commercial backpack vacuum', model: 'Shoulder Vac Pro', like: ['%shoulder%vac%'] },
  { name: 'Zircon stud finder', make: 'Zircon', like: ['%stud finder%'] },
  { name: 'Johnson steel framing square', make: 'Johnson', like: ['%framing square%'] },
  { name: 'Black+Decker 10 ft tape measure', make: 'Black+Decker', like: ['%tape measure%'] },
];

async function addMissing(knex, table, { like, ...row }) {
  const same = await like.reduce((query, pattern) => query.whereILike('name', pattern), knex(table)).first('id', 'name');
  if (same) {
    console.log(`[${MIGRATION}] ${row.name}: already listed as "${same.name}"`);
    return;
  }
  const [added] = await knex(table).insert(row).returning('id');
  await require('../../services/audit-log').recordAuditEvent({
    actor_type: 'system', action: `migration:${MIGRATION}:added`, resource_type: table, resource_id: String(added.id),
    metadata: { migration: MIGRATION, name: row.name }, critical: true, trx: knex,
  });
}

exports.up = async function up(knex) {
  for (const table of ['products_catalog', 'equipment', 'audit_log']) {
    if (!(await knex.schema.hasTable(table))) return;
  }
  for (const { unit = 'each', ...item } of SUPPLIES) {
    await addMissing(knex, 'products_catalog', {
      ...item, category: 'supplies', inventory_unit: unit, default_unit: unit, active: true, needs_pricing: true, customer_visibility: 'internal_only',
    });
  }
  // The seeds' defaults (0 hours, a tax method) would be facts nobody gave.
  for (const tool of TOOLS) {
    await addMissing(knex, 'equipment', {
      ...tool, category: 'tool', status: 'active', current_hours: null, depreciation_method: null, notes: `Seen in the owner's shelf video; ${MIGRATION}.`,
    });
  }
};

exports.down = async function down() {};
