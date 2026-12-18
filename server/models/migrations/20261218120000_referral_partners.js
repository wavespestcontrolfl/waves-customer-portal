/**
 * Referral Partners — local service providers Waves refers homeowners to
 * (mowing, irrigation, wildlife removal, pool service, etc.), surfaced inside
 * the admin Quick Links picker and managed under Settings ▸ Link Library.
 *
 * Consumers: services/referral-partners.js, routes/admin-communications.js,
 * routes/twilio-webhook.js (inbound partner-reply guard so replies stay in the
 * inbox without creating a fake customer lead or waking the quote AI bot).
 */

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('referral_partners'))) {
    await knex.schema.createTable('referral_partners', (t) => {
      t.increments('id').primary();
      t.string('business_name', 120).notNullable();
      t.string('contact_name', 80);
      t.string('trade', 60).notNullable();
      t.string('phone', 30).notNullable();
      t.string('phone_e164', 20).notNullable();
      t.text('google_profile_url');
      t.text('website_url');
      t.string('service_area', 160);
      t.string('notes', 300);
      t.boolean('active').notNullable().defaultTo(true);
      t.boolean('notify_sms_enabled').notNullable().defaultTo(false);
      t.timestamp('created_at').notNullable().defaultTo(knex.fn.now());
      t.timestamp('updated_at').notNullable().defaultTo(knex.fn.now());
    });
    await knex.raw(
      'CREATE UNIQUE INDEX IF NOT EXISTS referral_partners_phone_e164_unique ON referral_partners (phone_e164)',
    );
  }
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists('referral_partners');
};
