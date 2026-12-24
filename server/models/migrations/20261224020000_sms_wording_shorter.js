/**
 * Shorter wording for 12 customer texts (owner 2026-12-24, "Yes do all", from a
 * page that showed each text now and new). Same house layout as 20261006220000:
 * "Hi {first_name},", the fact first, then the action.
 *
 * Unchanged on purpose: every placeholder, every "Reply STOP to opt out." line
 * (docs/sms-stop-line-policy.md), "Waves" once, GSM-7 characters only.
 *
 * Left out of the approved 22, because the page showed an out-of-date "now":
 *   - already rewritten on 2026-10-06 / 10-07 and better than the draft:
 *     reminder_24h, appointment_rescheduled, payment_failed,
 *     invoice_sent_upfront, invoice_sent_annual_prepay;
 *   - ach_retry_notice, ach_card_fallback, ach_suspended: off by owner ruling
 *     2026-09-28, and the drafts repeated promises 20260717090000 removed;
 *   - lead_auto_reply_biz, current_customer_quote_text: the opener is the
 *     owner's own wording (2026-10-14).
 *
 * Exact-body compare-and-swap on sms_templates and sms_template_variants: a
 * row an administrator has edited is left alone. is_active is never touched.
 */
const SWAPS = [
  [
    'estimate_followup_unviewed',
    "Hello {first_name}! Just making sure you saw your Waves estimate: {estimate_url}\n\nQuestions or requests? Reply here.\n\nReply STOP to opt out.",
    "Hi {first_name}, did you get your Waves estimate? {estimate_url}\n\nQuestions? Reply here.\n\nReply STOP to opt out.",
  ],
  [
    'estimate_followup_viewed',
    "Hello {first_name}! Saw you opened your Waves estimate. Any questions we can answer? {estimate_url}\n\nReply here and we'll help.\n\nReply STOP to opt out.",
    "Hi {first_name}, any questions on your Waves estimate? Reply here.\n\n{estimate_url}\n\nReply STOP to opt out.",
  ],
  [
    'estimate_followup_expiring',
    "Hello {first_name}! Heads up: your Waves estimate expires on {expires_at}. {estimate_url}\n\nReply here if you'd like to move forward.\n\nReply STOP to opt out.",
    "Hi {first_name}, your Waves estimate expires {expires_at}: {estimate_url}\n\nQuestions? Reply here.\n\nReply STOP to opt out.",
  ],
  [
    'estimate_followup_final',
    "Hello {first_name}! One last check-in. Your Waves estimate is still available: {estimate_url}\n\nNo pressure - reply here if you have questions.\n\nReply STOP to opt out.",
    "Hi {first_name}, your Waves estimate is still open: {estimate_url}\n\nQuestions? Reply here.\n\nReply STOP to opt out.",
  ],
  [
    'invoice_followup_3day',
    "Hi {first_name}, your Waves invoice for {invoice_title} has an open balance of ${amount}.\n\nPay here: {pay_url}\n\nSomething look off? Reply here.",
    "Hi {first_name}, your Waves invoice for {invoice_title} is open: ${amount}.\n\nPay here: {pay_url}\n\nQuestions? Reply here.",
  ],
  [
    'invoice_followup_combined_17day',
    "Hi {first_name}, checking in on your {invoice_count} open Waves invoices (${total_due} total).\n\nPay here: {pay_url}\n\nSomething holding it up? Reply here.",
    "Hi {first_name}, checking in on your {invoice_count} open Waves invoices (${total_due} total).\n\nPay here: {pay_url}\n\nQuestions? Reply here.",
  ],
  [
    'service_complete_annual_prepay',
    "Hi {first_name}, your {service_type} is done. Your Waves annual plan covers it, so nothing is due today.\n\nReport: {portal_url}",
    "Hi {first_name}, your {service_type} is done and covered by your Waves annual plan. Nothing due today.\n\nReport: {portal_url}",
  ],
  [
    'moving_address_reminder',
    "Hi {first_name}, you move out on {move_out_date}. We pause your Waves visits after that until we have your new address.\n\nAdd it here: {moving_link}",
    "Hi {first_name}, you move out {move_out_date}. Your Waves visits then pause until we have your new address.\n\nAdd it here: {moving_link}",
  ],
  [
    'annual_prepay_payment_reminder',
    "Hello {first_name}, your Waves annual prepay invoice{amount_text} is still open, and your first visit is {first_visit_date}. If it isn't paid by then, we'll bill that visit on its own instead.\n\nPay here: {pay_link}",
    "Hi {first_name}, your Waves annual plan invoice{amount_text} is still open. If it isn't paid by your first visit on {first_visit_date}, we'll bill that visit on its own.\n\nPay here: {pay_link}",
  ],
  [
    'bank_verification_incomplete',
    "Hello {first_name}! Your bank account verification isn't finished. Complete it here so your payment can go through: {billing_url}",
    "Hi {first_name}, your bank account isn't verified yet, so Waves can't process your payment.\n\nFinish here: {billing_url}",
  ],
  [
    'bank_verification_failed',
    "Hello {first_name}! We could not verify your bank account. Try again or use a card here: {billing_url}",
    "Hi {first_name}, Waves couldn't verify your bank account.\n\nTry again or use a card: {billing_url}",
  ],
  [
    'seasonal_reactivation',
    "Hello {first_name}! {hook_text}. We'd love to get you back on the schedule{address_clause}. Reply YES to book. - Waves\n\nReply STOP to opt out.",
    "Hi {first_name}, it's Waves. {hook_text}. We'd love to get you back on the schedule{address_clause}. Reply YES to book.\n\nReply STOP to opt out.",
  ],
];

const MIGRATION = '20261224020000_sms_wording_shorter';

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('sms_templates'))) return;
  const hasAudit = await knex.schema.hasTable('audit_log');
  const tables = ['sms_templates'];
  if (await knex.schema.hasTable('sms_template_variants')) tables.push('sms_template_variants');
  for (const table of tables) {
    for (const [templateKey, before, after] of SWAPS) {
      const changed = await knex(table)
        .where({ template_key: templateKey, body: before })
        .update({ body: after, updated_at: knex.fn.now() })
        .returning('id');
      if (!hasAudit) continue;
      const { recordAuditEvent } = require('../../services/audit-log');
      for (const { id } of changed) {
        await recordAuditEvent({
          actor_type: 'system', action: 'sms_template.delivery_copy_updated',
          resource_type: table, resource_id: String(id),
          metadata: { migration: MIGRATION, template_key: templateKey, before },
          critical: true, trx: knex,
        });
      }
    }
  }
};

exports.down = async function down() {
  // Intentionally no-op: up() preserves admin edits, and a body matching this
  // copy may be an administrator's own (waves-db data-correction rule). The
  // earlier wording is in audit_log.
};

exports._SWAPS = SWAPS;
