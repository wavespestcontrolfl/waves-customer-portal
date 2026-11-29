/**
 * Extend data_hygiene_proposals.resource_type CHECK constraint to support
 * Phase 2 safe auto-fixes (owner 2026-11-28 "ok go"):
 *   - 'customer_reminder_contact' (phone_e164 normalization with dedupe guard)
 *   - 'scheduled_service' (100%-matched property_id link, $0 included follow-up reset)
 */
const ORIGINAL_RESOURCE_TYPES = [
  'customer',
  'customer_account',
  'property_preferences',
  'conversation',
  'call_log',
];

const EXTENDED_RESOURCE_TYPES = [
  ...ORIGINAL_RESOURCE_TYPES,
  'customer_reminder_contact',
  'scheduled_service',
];

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('data_hygiene_proposals'))) return;
  const list = EXTENDED_RESOURCE_TYPES.map((t) => `'${t}'`).join(',');
  await knex.raw(`
    ALTER TABLE data_hygiene_proposals
      DROP CONSTRAINT IF EXISTS data_hygiene_proposals_resource_type_check;
    ALTER TABLE data_hygiene_proposals
      ADD CONSTRAINT data_hygiene_proposals_resource_type_check
      CHECK (resource_type IN (${list}));
  `);
};

exports.down = async function down(knex) {
  if (!(await knex.schema.hasTable('data_hygiene_proposals'))) return;
  const list = ORIGINAL_RESOURCE_TYPES.map((t) => `'${t}'`).join(',');
  await knex.raw(`
    ALTER TABLE data_hygiene_proposals
      DROP CONSTRAINT IF EXISTS data_hygiene_proposals_resource_type_check;
    ALTER TABLE data_hygiene_proposals
      ADD CONSTRAINT data_hygiene_proposals_resource_type_check
      CHECK (resource_type IN (${list})) NOT VALID;
  `);
};
