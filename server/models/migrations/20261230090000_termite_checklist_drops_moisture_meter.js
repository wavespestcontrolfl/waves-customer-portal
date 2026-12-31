'use strict';

/**
 * The termite checklist required a moisture meter. We do not own one and do not want one (owner 2026-12-30), so every
 * termite visit was listed as missing a tool. Only the seeded item goes: one the office reworded or re-keyed stays.
 * An audit row keeps the list as it was. down() is a documented no-op: the checklist is the office's to edit.
 */
const MIGRATION = '20261230090000_termite_checklist_drops_moisture_meter';
const isSeededMeter = (item) => item?.item === 'Moisture meter' && item.kit_key === 'moisture_meter';

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('equipment_checklists'))) return;
  for (const row of await knex('equipment_checklists').where({ service_line: 'termite' })) {
    const before = typeof row.checklist_items === 'string' ? JSON.parse(row.checklist_items) : row.checklist_items;
    if (!Array.isArray(before) || !before.some((group) => group?.items?.some?.(isSeededMeter))) continue;
    const after = before.map((group) => (Array.isArray(group?.items) ? { ...group, items: group.items.filter((item) => !isSeededMeter(item)) } : group));
    await knex('equipment_checklists').where({ id: row.id }).update({ checklist_items: JSON.stringify(after), updated_at: knex.fn.now() });
    if (!(await knex.schema.hasTable('audit_log'))) continue;
    const { recordAuditEvent } = require('../../services/audit-log');
    await recordAuditEvent({ actor_type: 'system', action: 'truck_kit_key_seed', resource_type: 'equipment_checklists',
      resource_id: row.id, metadata: { migration: MIGRATION, before, after }, critical: true, trx: knex });
  }
};

exports.down = async function down() {};
