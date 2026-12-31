/**
 * Takes back 20261231121000, which is frozen. A second tag on a product with a per-gallon catalog rate also hid that rate's label maximum
 * from the office's over-label alert (completion-label-audit.js reads it through product-use-rates.js). These rates are the ornamental
 * label's own (production on 2026-12-30: Distance 0.06 to 0.08 fl oz per gallon, as in the field guide), so one tag is right for them.
 * Conserve, Safari and Mainspring keep two: their one rate is per 1,000 sq ft, for turf on two of the three labels, and the alert reads
 * its maximum from the catalog row whatever the tags are.
 *
 * Only the products 20261231121000 wrote, by its audit rows, each to the tag it had, and only while it still has the two tags. One
 * audit_log row per record written. Down is a documented no-op (waves-db).
 */
const { recordAuditEvent } = require('../../services/audit-log');

const MIGRATION = '20261231122000_shrub_tags_single_again';
const UNDONE = 'migration:20261231121000_shrub_tags_check_label';

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('products_catalog')) || !(await knex.schema.hasTable('audit_log'))) return;
  if (!(await knex.schema.hasColumn('products_catalog', 'service_lines'))) return;
  const written = await knex('audit_log').where({ action: UNDONE, resource_type: 'products_catalog' }).select('resource_id', 'metadata');
  for (const { resource_id: id, metadata } of written) {
    const { product, before, after } = typeof metadata === 'string' ? JSON.parse(metadata) : metadata;
    const changed = await knex('products_catalog').where({ id }).whereRaw('service_lines = ?::jsonb', [JSON.stringify(after.service_lines)])
      .update({ service_lines: JSON.stringify(before.service_lines), updated_at: knex.fn.now() });
    if (!changed) continue;
    await recordAuditEvent({
      actor_type: 'system', // audit_log.actor_id is a uuid column: the migration names itself in action + metadata.
      action: `migration:${MIGRATION}`,
      resource_type: 'products_catalog',
      resource_id: String(id),
      metadata: { migration: MIGRATION, product, before: after, after: before },
      critical: true,
      trx: knex,
    });
  }
};

// Documented no-op: see the header.
exports.down = async function down() {};
