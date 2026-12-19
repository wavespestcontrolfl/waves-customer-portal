/**
 * Link leads to cooperative Referral Partners (mowing crews, pool routes,
 * landscapers, etc.) with a hard automated-comms hold until direct homeowner
 * opt-in (owner ruling 2026-12-18 "ok do tehse"; Fable 5.2 + Astra 6.3).
 *
 * Additive columns only:
 *  - leads.referral_partner_id -> referral_partners.id (ON DELETE SET NULL)
 *  - leads.partner_comms_hold  -> durable boolean (survives partner deletion so
 *                                 deleting a partner can never release a TCPA hold)
 *  - leads.partner_referral_meta -> JSONB consent/boundary flags (no PII)
 */

exports.up = async function up(knex) {
  const hasPartnerId = await knex.schema.hasColumn('leads', 'referral_partner_id');
  const hasHold = await knex.schema.hasColumn('leads', 'partner_comms_hold');
  const hasMeta = await knex.schema.hasColumn('leads', 'partner_referral_meta');
  if (!hasPartnerId || !hasHold || !hasMeta) {
    await knex.schema.alterTable('leads', (t) => {
      if (!hasPartnerId) {
        t.integer('referral_partner_id')
          .nullable()
          .references('id')
          .inTable('referral_partners')
          .onDelete('SET NULL');
      }
      if (!hasHold) {
        t.boolean('partner_comms_hold').notNullable().defaultTo(false);
      }
      if (!hasMeta) {
        t.jsonb('partner_referral_meta').nullable();
      }
    });
  }
  await knex.raw(
    'CREATE INDEX IF NOT EXISTS leads_referral_partner_id_idx ON leads (referral_partner_id) WHERE referral_partner_id IS NOT NULL',
  );
  await knex.raw(
    'CREATE INDEX IF NOT EXISTS leads_partner_comms_hold_idx ON leads (id) WHERE referral_partner_id IS NOT NULL OR partner_comms_hold = true',
  );
};

exports.down = async function down(knex) {
  await knex.raw('DROP INDEX IF EXISTS leads_partner_comms_hold_idx');
  await knex.raw('DROP INDEX IF EXISTS leads_referral_partner_id_idx');
  const hasMeta = await knex.schema.hasColumn('leads', 'partner_referral_meta');
  const hasHold = await knex.schema.hasColumn('leads', 'partner_comms_hold');
  const hasPartnerId = await knex.schema.hasColumn('leads', 'referral_partner_id');
  if (hasMeta || hasHold || hasPartnerId) {
    await knex.schema.alterTable('leads', (t) => {
      if (hasMeta) t.dropColumn('partner_referral_meta');
      if (hasHold) t.dropColumn('partner_comms_hold');
      if (hasPartnerId) t.dropColumn('referral_partner_id');
    });
  }
};
