'use strict';

// No zip ties on the rodent kit checklist (owner 2026-12-29: "We don't use zip ties"). Only the exact item is renamed, so an office
// edit stays. down() is a documented no-op: it would undo office edits made since.

const FROM = 'Zip ties / screws & cordless driver';
const TO = 'Screws, washers & cordless driver';

const renamed = (group) => ({ ...group, items: (group.items || []).map((entry) => (entry.item === FROM ? { ...entry, item: TO } : entry)) });

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('equipment_checklists'))) return;
  const rows = await knex('equipment_checklists').where({ service_line: 'rodent' }).forUpdate();
  for (const row of rows) {
    const groups = Array.isArray(row.checklist_items) ? row.checklist_items : [];
    if (!groups.some((group) => group.items?.some(({ item }) => item === FROM))) continue;
    await knex('equipment_checklists').where({ id: row.id }).update({ checklist_items: JSON.stringify(groups.map(renamed)), updated_at: knex.fn.now() });
  }
};

exports.down = async function down() {};
