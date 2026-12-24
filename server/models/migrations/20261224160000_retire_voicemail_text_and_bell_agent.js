/**
 * Two switched-off features left the code (owner 2026-12-24). This removes the
 * rows only they read:
 *  - the four outbound_voicemail_* text templates;
 *  - the alert-clear-agent job_health row.
 * alert_clear_verdicts and every text already sent (sms_log) stay as they are.
 *
 * down() puts back the four templates as production had them on 2026-12-24.
 */
'use strict';

const RETIRED_JOBS = ['alert-clear-agent'];

const TAIL = 'Call or text back anytime{callback_clause}.{optout_clause}';
const TEMPLATES = [
  ['outbound_voicemail_missed_you', 'Outbound Call — Voicemail Text (generic)', `Hi {first_name}, it's Waves. Sorry we missed you. ${TAIL}`, 29],
  ['outbound_voicemail_quote_request', 'Outbound Call — Voicemail Text (quote request)', `Hi {first_name}, it's Waves. We got your quote request and tried to reach you. ${TAIL}`, 30],
  ['outbound_voicemail_returning_call', 'Outbound Call — Voicemail Text (returning your call)', `Hi {first_name}, it's Waves, returning your call. Sorry we missed you. ${TAIL}`, 31],
  ['outbound_voicemail_saw_text', 'Outbound Call — Voicemail Text (saw your text)', `Hi {first_name}, it's Waves. Saw your text and tried to reach you. ${TAIL}`, 32],
].map(([template_key, name, body, sort_order]) => ({
  template_key, name, body, sort_order, category: 'leads', variables: ['first_name', 'callback_clause', 'optout_clause'],
}));

exports.RETIRED_JOBS = RETIRED_JOBS;
exports.TEMPLATES = TEMPLATES;

exports.up = async function up(knex) {
  if (await knex.schema.hasTable('sms_templates')) {
    await knex('sms_templates').whereIn('template_key', TEMPLATES.map((t) => t.template_key)).del();
  }
  if (await knex.schema.hasTable('job_health')) {
    await knex('job_health').whereIn('job_name', RETIRED_JOBS).del();
  }
};

exports.down = async function down(knex) {
  // The job_health row is a run log and is not rebuilt.
  if (!(await knex.schema.hasTable('sms_templates'))) return;
  await knex('sms_templates')
    .insert(TEMPLATES.map((t) => ({ ...t, variables: JSON.stringify(t.variables), is_active: true, is_internal: false })))
    .onConflict('template_key').ignore();
};
