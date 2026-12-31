/**
 * The Tree & Shrub checklist without the 110 gal tank (owner 2026-12-26: "no tank").
 *
 * - The backpack line says which ones: FlowZone #2 or #3, never #1 (weed killer).
 * - The root feeder needs Tank #2, so the soil line keeps only the FlowZone soil injector kit.
 * - The Pulmic 16.4 ft wand (TOOL-001, already in Equipment) joins as optional.
 *
 * Only lines still worded as below change; the old checklist is in audit_log. down() is a no-op: the office may have edited it since.
 */
const { recordAuditEvent } = require('../../services/audit-log');

const MIGRATION = '20261226235500_shrub_checklist_no_tank';
const RENAMES = {
  'FlowZone backpack — charged (#1 herbicide-dedicated; #2/#3 non-herbicide)': 'FlowZone backpack #2 or #3, charged (never #1, the weed killer one)',
  'FlowZone soil injector / root feeder (soil drench visits)': 'FlowZone soil injector kit (soil drench visits)',
};
const WAND = { item: 'Pulmic 16.4 ft wand (high leaves and palm crowns, if it is fitted to the FlowZone)', required: false };
const hasWand = (group) => (group?.items || []).some(({ item }) => /pulmic/i.test(item || ''));

/** Pure: the checklist groups as above, or null when nothing changes. */
function withoutTank(groups) {
  if (!Array.isArray(groups)) return null;
  const after = groups.map((group) => (Array.isArray(group?.items)
    ? { ...group, items: group.items.map((item) => (RENAMES[item?.item] ? { ...item, item: RENAMES[item.item] } : item)) } : group));
  const spray = after.find((group) => group?.category === 'Spray' && Array.isArray(group.items));
  if (spray && !after.some(hasWand)) spray.items = [...spray.items, WAND];
  return JSON.stringify(after) === JSON.stringify(groups) ? null : after;
}

exports.up = async function up(knex) {
  for (const table of ['equipment_checklists', 'audit_log']) {
    if (!(await knex.schema.hasTable(table))) return;
  }
  const rows = await knex('equipment_checklists').where({ service_line: 'tree_shrub' }).forUpdate().select('id', 'checklist_items');
  for (const { id, checklist_items: stored } of rows) {
    const before = typeof stored === 'string' ? JSON.parse(stored) : stored;
    const after = withoutTank(before);
    if (!after) continue;
    await knex('equipment_checklists').where({ id }).update({ checklist_items: JSON.stringify(after), updated_at: knex.fn.now() });
    await recordAuditEvent({
      actor_type: 'system', action: `migration:${MIGRATION}`, resource_type: 'equipment_checklists', resource_id: String(id),
      metadata: { migration: MIGRATION, before, after }, critical: true, trx: knex,
    });
  }
};

exports.down = async function down() {};

exports.withoutTank = withoutTank;
