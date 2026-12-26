/**
 * What rides on the truck for a lawn care visit (owner 2026-12-26): sprinkler gauges, not the soil probe and thermometer.
 *
 * - The lawn checklist keeps both soil tools as optional, so Truck and the readiness check stop asking for them on lawn care. The
 *   lawn assessment still does (truck-kit.js PROMOTED_KITS).
 * - The gauges join inventory as a supply, counted one by one. No count or price was given, so both stay blank.
 * - The lawn gun's yellow tip joins Equipment. LESCO part 009510 is the 2 gpm tip for this gun, 007433.
 *
 * An item is added only when no row, active or not, already looks like it. The old checklist is in audit_log.
 * down() is a no-op: a row can hold stock, orders or edits by then.
 */
const { recordAuditEvent } = require('../../services/audit-log');

const MIGRATION = '20261226234000_lawn_sprinkler_gauges_not_soil_tools';
const SOIL_KEYS = new Set(['soil_probe', 'soil_thermometer']);
const isRequiredSoilTool = (item) => SOIL_KEYS.has(item?.kit_key) && item.required !== false;

const GAUGES = {
  name: 'NYKKOLA sprinkler gauge', manufacturer: 'NYKKOLA', container_size: '10 pack', label_source_note: 'Rain and sprinkler gauge, 1.5 in, yellow.',
  category: 'supplies', inventory_unit: 'each', default_unit: 'each', active: true, needs_pricing: true, customer_visibility: 'internal_only',
};
const TIP = {
  name: 'LESCO yellow 2 gpm lawn gun tip', make: 'LESCO', model: '009510', category: 'tool', status: 'active', current_hours: null, depreciation_method: null,
  notes: 'Screw-on tip for the LESCO Lawn Spray Gun (007433).',
};

/** Pure: the checklist groups with the soil tools optional, or null when none is required. */
function withSoilToolsOptional(groups) {
  if (!Array.isArray(groups) || !groups.some((group) => Array.isArray(group?.items) && group.items.some(isRequiredSoilTool))) return null;
  return groups.map((group) => (Array.isArray(group?.items)
    ? { ...group, items: group.items.map((item) => (isRequiredSoilTool(item) ? { ...item, required: false } : item)) } : group));
}

const audit = (knex, step, resourceType, resourceId, metadata) => recordAuditEvent({
  actor_type: 'system', action: `migration:${MIGRATION}:${step}`, resource_type: resourceType, resource_id: String(resourceId),
  metadata: { migration: MIGRATION, ...metadata }, critical: true, trx: knex,
});

async function relaxLawnChecklist(knex) {
  const rows = await knex('equipment_checklists').where({ service_line: 'lawn' }).forUpdate().select('id', 'checklist_items');
  for (const { id, checklist_items: stored } of rows) {
    const before = typeof stored === 'string' ? JSON.parse(stored) : stored;
    const after = withSoilToolsOptional(before);
    if (!after) continue;
    await knex('equipment_checklists').where({ id }).update({ checklist_items: JSON.stringify(after), updated_at: knex.fn.now() });
    await audit(knex, 'soil_tools_optional', 'equipment_checklists', id, { before, after });
  }
}

exports.up = async function up(knex) {
  for (const table of ['equipment_checklists', 'products_catalog', 'equipment', 'audit_log']) {
    if (!(await knex.schema.hasTable(table))) return;
  }
  await relaxLawnChecklist(knex);
  if (!(await knex('products_catalog').whereRaw("name ~* '(sprinkler|rain).*gauge'").first('id'))) {
    const [{ id }] = await knex('products_catalog').insert(GAUGES).returning('id');
    await audit(knex, 'added', 'products_catalog', id, { name: GAUGES.name });
  }
  if (!(await knex('equipment').where((q) => q.whereRaw("name ~* 'yellow.*(tip|nozzle)'").orWhere({ model: TIP.model })).first('id'))) {
    const [{ id }] = await knex('equipment').insert(TIP).returning('id');
    await audit(knex, 'added', 'equipment', id, { name: TIP.name });
  }
};

exports.down = async function down() {};

exports.withSoilToolsOptional = withSoilToolsOptional;
