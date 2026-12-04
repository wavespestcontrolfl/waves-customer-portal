/**
 * LSA lead feedback (`lsa_lead_feedback` table + tracking columns on `lsa_leads`).
 *
 * Stores deterministic lead-quality feedback decisions for Google Local Services
 * Ads (owner 2026-12-03, "build"). In `shadow` mode (default launch), decisions
 * are recorded for audit without calling `LocalServicesLeadService.ProvideLeadFeedback`.
 *
 * `lsa_leads.consumer_phone_hash` preserves a SHA-256 identity hash so 30-day
 * duplicate detection keeps working even if Google wipes `contact_details` later.
 */
exports.up = async function up(knex) {
  if (await knex.schema.hasTable('lsa_leads')) {
    const addSubmitted = !(await knex.schema.hasColumn('lsa_leads', 'google_feedback_submitted'));
    const addPhoneHash = !(await knex.schema.hasColumn('lsa_leads', 'consumer_phone_hash'));
    if (addSubmitted || addPhoneHash) {
      await knex.schema.alterTable('lsa_leads', (t) => {
        if (addSubmitted) t.boolean('google_feedback_submitted');
        if (addPhoneHash) t.text('consumer_phone_hash');
      });
    }
    await knex.raw('CREATE INDEX IF NOT EXISTS lsa_leads_phone_hash_created_idx ON lsa_leads (consumer_phone_hash, lead_created_at)');
  }

  if (await knex.schema.hasTable('lsa_lead_feedback')) return;
  await knex.schema.createTable('lsa_lead_feedback', (t) => {
    t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
    t.uuid('lsa_lead_id').notNullable().unique().references('id').inTable('lsa_leads').onDelete('CASCADE');
    t.text('google_lead_id').notNullable().unique();
    t.text('mode').notNullable(); // shadow | live
    t.text('status').notNullable(); // decided | sending | sent | failed | skipped_already_submitted
    t.text('survey_answer').notNullable(); // VERY_SATISFIED | VERY_DISSATISFIED
    t.text('survey_reason').notNullable(); // BOOKED_CUSTOMER | DUPLICATE | GEO_MISMATCH
    t.text('rule_id').notNullable();
    t.integer('rule_version').notNullable().defaultTo(1);
    t.jsonb('evidence').notNullable().defaultTo('{}');
    t.text('credit_issuance_decision');
    t.text('error_message');
    t.timestamp('decided_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
    t.timestamp('sent_at', { useTz: true });
    t.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
    t.timestamp('updated_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
    t.index(['status', 'decided_at']);
    t.index('sent_at');
  });

  await knex.raw("ALTER TABLE lsa_lead_feedback ADD CONSTRAINT lsa_lead_feedback_mode_check CHECK (mode IN ('shadow', 'live'))");
  await knex.raw("ALTER TABLE lsa_lead_feedback ADD CONSTRAINT lsa_lead_feedback_status_check CHECK (status IN ('decided', 'sending', 'sent', 'failed', 'skipped_already_submitted'))");
  await knex.raw("ALTER TABLE lsa_lead_feedback ADD CONSTRAINT lsa_lead_feedback_answer_check CHECK (survey_answer IN ('VERY_SATISFIED', 'VERY_DISSATISFIED'))");
  await knex.raw("ALTER TABLE lsa_lead_feedback ADD CONSTRAINT lsa_lead_feedback_reason_check CHECK (survey_reason IN ('BOOKED_CUSTOMER', 'DUPLICATE', 'GEO_MISMATCH'))");
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists('lsa_lead_feedback');
  if (await knex.schema.hasTable('lsa_leads')) {
    await knex.raw('DROP INDEX IF EXISTS lsa_leads_phone_hash_created_idx');
    const dropSubmitted = await knex.schema.hasColumn('lsa_leads', 'google_feedback_submitted');
    const dropPhoneHash = await knex.schema.hasColumn('lsa_leads', 'consumer_phone_hash');
    if (dropSubmitted || dropPhoneHash) {
      await knex.schema.alterTable('lsa_leads', (t) => {
        if (dropSubmitted) t.dropColumn('google_feedback_submitted');
        if (dropPhoneHash) t.dropColumn('consumer_phone_hash');
      });
    }
  }
};
