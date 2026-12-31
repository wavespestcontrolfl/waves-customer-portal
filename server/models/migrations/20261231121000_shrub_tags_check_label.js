/**
 * Follows 20261231120000, which is frozen. It gave 17 ornamental products the one tag "tree_shrub". Most have a catalog rate nobody has
 * reviewed by use, and with a single tag the mix calculator offers that rate as the Tree & Shrub default (product-use-rates.js): for
 * Distance, more than the field guide's 0.08 fl oz per gallon. They also get "palm", as Conserve, Safari and Mainspring did, so the
 * calculator says to check the label.
 *
 * Written only over the tag 20261231120000 wrote; anything else is an office edit, left alone. One audit_log row per record written. Down
 * is a documented no-op (waves-db): the audit rows keep every before value.
 */
const { recordAuditEvent } = require('../../services/audit-log');
const { CHANGES } = require('./20261231120000_product_service_tags');

const MIGRATION = '20261231121000_shrub_tags_check_label';
const BEFORE = ['tree_shrub'];
const AFTER = ['tree_shrub', 'palm'];
const NAMES = CHANGES.filter(({ after }) => JSON.stringify(after) === JSON.stringify(BEFORE)).map(({ name }) => name);

exports.NAMES = NAMES;
exports.AFTER = AFTER;

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('products_catalog')) || !(await knex.schema.hasTable('audit_log'))) return;
  if (!(await knex.schema.hasColumn('products_catalog', 'service_lines'))) return;
  const rows = await knex('products_catalog').whereIn('name', NAMES).whereRaw('service_lines = ?::jsonb', [JSON.stringify(BEFORE)])
    .update({ service_lines: JSON.stringify(AFTER), updated_at: knex.fn.now() }).returning(['id', 'name']);
  for (const { id, name } of rows) {
    await recordAuditEvent({
      actor_type: 'system', // audit_log.actor_id is a uuid column: the migration names itself in action + metadata.
      action: `migration:${MIGRATION}`,
      resource_type: 'products_catalog',
      resource_id: String(id),
      metadata: { migration: MIGRATION, product: name, before: { service_lines: BEFORE }, after: { service_lines: AFTER } },
      critical: true,
      trx: knex,
    });
  }
};

// Documented no-op: see the header.
exports.down = async function down() {};
