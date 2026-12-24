/**
 * What a person picked for an alert on the notification settings (owner 2026-12-24): ring, list or off for one alert,
 * all or off for a group ('category:<name>').
 *
 * NULL = never picked. The page used to store every switch on one Save, untouched ones too, so an older row says nothing
 * about a choice; it keeps working through its three flags, which a pick also sets.
 *
 * Groups used to be shared: one admin's switch opened or silenced a category in everyone's bell. They are per person now,
 * so what holds today is written down as every active admin's own pick, and nobody's bell changes on deploy.
 */
// As of this migration: the groups that ring by default, and the alerts that were off unless their category was opened.
const ON_BY_DEFAULT = ['email_digest', 'email_rescue_review', 'estimate_change_request', 'customer_landline_from_call', 'visit_prep_photos',
  'typed_decisions', 'llm_cost', 'review_low_rating', 'truck_kit', 'access_codes', 'payroll', 'estimate_stuck', 'schedule_conflict',
  'truck_photo_check', 'dispute'];
const OPENED_BY_CATEGORY = {
  job_application: ['job_interview_booked', 'job_applicant_reply', 'job_application_withdrawn'],
  estimate: ['one_tap_purchase_completed', 'estimate_expired'],
  billing: ['card_spend_alert', 'card_spend_daily_digest'],
  system: ['service_report_pdf_failed', 'service_report_token_mint_failed', 'seo_sync_failed', 'property_lookup_canary_failed'],
  credential: ['credential_expiring_soon'],
  newsletter: ['newsletter_autopilot_draft', 'newsletter_proof_blocked', 'newsletter_proof_sent', 'newsletter_proof_approved',
    'newsletter_autopilot_skipped', 'event_sources_unhealthy'],
};

// Categories whose rows follow one alert's own switch: closing one closed that alert.
const ONE_ALERT = { customer_landline_from_call: 'customer_landline_from_call', estimate_stuck: 'estimate_stuck', dispute: 'dispute_opened' };
const OFF = { push_enabled: false, bell_enabled: false, sound_enabled: false };

async function writeForEveryAdmin(knex, admins, triggerKey, level, flags) {
  for (const id of admins) {
    await knex('notification_preferences').insert({ admin_user_id: id, trigger_key: triggerKey, push_enabled: true, sound_enabled: true, ...flags, level })
      .onConflict(['admin_user_id', 'trigger_key']).merge({ ...flags, level });
  }
}

async function keepSharedGroups(knex) {
  const admins = await knex('technicians').where({ role: 'admin', active: true }).pluck('id');
  const shared = await knex('notification_preferences').whereIn('admin_user_id', admins).where('trigger_key', 'like', 'category:%')
    .groupBy('trigger_key').select('trigger_key', knex.raw('bool_or(bell_enabled) AS open'));
  for (const { trigger_key: key, open } of shared) {
    const category = key.slice('category:'.length);
    if (open === ON_BY_DEFAULT.includes(category)) continue; // what everyone gets anyway
    await writeForEveryAdmin(knex, admins, key, open ? 'all' : 'off', { bell_enabled: open });
    if (!open && ONE_ALERT[category]) await writeForEveryAdmin(knex, admins, ONE_ALERT[category], 'off', OFF);
    for (const alert of (open && OPENED_BY_CATEGORY[category]) || []) {
      const muted = await knex('notification_preferences').whereIn('admin_user_id', admins).where({ trigger_key: alert, push_enabled: false }).pluck('admin_user_id');
      await writeForEveryAdmin(knex, admins.filter((id) => !muted.includes(id)), alert, 'ring', { bell_enabled: true });
      await writeForEveryAdmin(knex, muted, alert, 'list', { bell_enabled: true });
    }
  }
}

exports.up = async function up(knex) {
  await knex.schema.alterTable('notification_preferences', (t) => { t.string('level', 8); });
  await knex.raw(`ALTER TABLE notification_preferences ADD CONSTRAINT notification_preferences_level_check
    CHECK (level IS NULL OR level IN ('ring', 'list', 'off', 'all'))`);
  await keepSharedGroups(knex);
};

exports.down = async function down(knex) {
  await knex.raw('ALTER TABLE notification_preferences DROP CONSTRAINT IF EXISTS notification_preferences_level_check');
  await knex.schema.alterTable('notification_preferences', (t) => { t.dropColumn('level'); });
};

exports._keepSharedGroups = keepSharedGroups;
