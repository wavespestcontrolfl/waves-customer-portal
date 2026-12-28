/**
 * The odometer reading a truck's warranty ends at, and the van's: 36,000 miles, Ford's bumper-to-bumper coverage
 * (owner approved the 1,000-mile warning 2026-12-27). It also ends by date, which waits for the date from a dealer.
 *
 * Only the van's own row, and only while no limit is on file. down() is a no-op: a limit typed since would be lost.
 */
const { recordAuditEvent } = require('../../services/audit-log');

const MIGRATION = '20261228090000_equipment_warranty_miles';
const VAN_LIMIT = 36000;

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('equipment'))) return;
  if (!(await knex.schema.hasColumn('equipment', 'warranty_miles'))) {
    await knex.schema.alterTable('equipment', (t) => t.integer('warranty_miles'));
  }
  const vans = await knex('equipment').where({ category: 'vehicle', asset_tag: 'VEH-001', make: 'Ford' }).whereRaw("name ~* 'transit'")
    .whereNull('warranty_miles').update({ warranty_miles: VAN_LIMIT }).returning('id');
  if (!vans.length) console.warn(`[${MIGRATION}] no Ford Transit VEH-001 without a limit, nothing set`);
  for (const { id } of vans) {
    await recordAuditEvent({
      actor_type: 'system', action: `migration:${MIGRATION}:set`, resource_type: 'equipment', resource_id: String(id),
      metadata: { before: { warranty_miles: null }, after: { warranty_miles: VAN_LIMIT } }, critical: true, trx: knex,
    });
  }
};

exports.down = async function down() {};
