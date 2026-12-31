/**
 * Clears the old WordPress app passwords (owner "yes" 2026-12-26). 15 rows of fleet_sites, last changed 2026-04-06, held
 * them unencrypted. Every one of those sites runs on Astro now, so there is no WordPress left to sign in to, and no code
 * reads the column. Only the values go; the column stays. The count is in audit_log, never a value.
 *
 * down() CANNOT bring them back: they are not copied anywhere.
 */
const { recordAuditEvent } = require('../../services/audit-log');

const MIGRATION = '20261227010000_clear_wordpress_passwords';

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('fleet_sites')) || !(await knex.schema.hasColumn('fleet_sites', 'wp_app_password'))) return;
  const cleared = await knex('fleet_sites').whereNotNull('wp_app_password').update({ wp_app_password: null });
  if (!cleared) return;
  await recordAuditEvent({
    actor_type: 'system', action: `migration:${MIGRATION}`, resource_type: 'fleet_sites', metadata: { cleared }, critical: true, trx: knex,
  });
};

exports.down = async function down() {};
