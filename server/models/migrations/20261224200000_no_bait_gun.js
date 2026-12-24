/**
 * Waves has no bait gun (owner 2026-12-24). The pest checklist asked for one, so the Truck page and the readiness check
 * (truck-kit.js) could call it missing on a pest visit. It leaves the checklist; every other line stays as it is.
 * Nothing else is deleted; the old list is in audit_log.
 */
const { recordAuditEvent } = require('../../services/audit-log');

const isBaitGun = (item) => item?.kit_key === 'bait_gun' || /^bait gun$/i.test(String(item?.item || '').trim());

/** Pure: the checklist groups without the bait gun, or null when there is none to take out. */
function withoutBaitGun(groups) {
  if (!Array.isArray(groups) || !groups.some((group) => Array.isArray(group?.items) && group.items.some(isBaitGun))) return null;
  return groups.map((group) => (Array.isArray(group?.items) ? { ...group, items: group.items.filter((item) => !isBaitGun(item)) } : group));
}

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('equipment_checklists'))) return;
  const rows = await knex('equipment_checklists').where({ service_line: 'pest' }).forUpdate().select('id', 'checklist_items');
  for (const { id, checklist_items: stored } of rows) {
    const before = typeof stored === 'string' ? JSON.parse(stored) : stored;
    const after = withoutBaitGun(before);
    if (!after) continue;
    await knex('equipment_checklists').where({ id }).update({ checklist_items: JSON.stringify(after), updated_at: knex.fn.now() });
    await recordAuditEvent({
      actor_type: 'system',
      action: 'migration:20261224200000:no_bait_gun',
      resource_type: 'equipment_checklists',
      resource_id: id,
      metadata: { before, after },
      critical: true,
      trx: knex,
    });
  }
};

// Data correction: nothing to reverse. The audit rows hold the old list.
exports.down = async function down() {};

exports.withoutBaitGun = withoutBaitGun;
