/**
 * The Milwaukee items in the owner's video (owner 2026-12-28: "Add these"): the INKZALL marker, read off its barrel as 48-22-3100, the
 * right angle drill adapter, and the nut driver with its bit holder. The last two should be on the list already, by these names.
 *
 * An item is added only when no equipment row, in use or not, already looks like it; otherwise it is logged and left alone. No price,
 * purchase date or truck is given, so none is written. down() is a no-op: a row can hold history or edits by then.
 */
const { recordAuditEvent } = require('../../services/audit-log');

const MIGRATION = '20261228013500_owner_video_milwaukee_items';
// `same`: a name matching this pattern, in any letter case, is the same item.
const ITEMS = [
  { name: 'Milwaukee INKZALL marker, black, fine point', model: '48-22-3100', same: 'inkzall|milwaukee.*marker' },
  { name: 'Milwaukee Shockwave right angle drill adapter', same: 'right.?angle' },
  { name: 'Milwaukee magnetic nut driver with bit holder', same: 'nut.?driver' },
];

exports.up = async function up(knex) {
  for (const table of ['equipment', 'audit_log']) {
    if (!(await knex.schema.hasTable(table))) return;
  }
  for (const { same, ...item } of ITEMS) {
    const listed = await knex('equipment').whereRaw('name ~* ?', [same]).first('name', 'status');
    if (listed) {
      console.log(`[${MIGRATION}] ${item.name}: already listed as "${listed.name}" (${listed.status})`);
      continue;
    }
    // The table's defaults (0 hours, a tax method) would be facts nobody gave.
    const [added] = await knex('equipment').insert({
      ...item, category: 'tool', make: 'Milwaukee', status: 'active', current_hours: null, depreciation_method: null,
      notes: `Seen in the owner's video; ${MIGRATION}.`,
    }).returning('id');
    await recordAuditEvent({
      actor_type: 'system', action: `migration:${MIGRATION}:added`, resource_type: 'equipment', resource_id: String(added.id),
      metadata: { migration: MIGRATION, name: item.name }, critical: true, trx: knex,
    });
    console.log(`[${MIGRATION}] ${item.name}: added`);
  }
};

exports.down = async function down() {};
