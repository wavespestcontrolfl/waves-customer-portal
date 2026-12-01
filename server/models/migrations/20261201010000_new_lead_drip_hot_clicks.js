'use strict';

/**
 * Tracks click-driven hot-lead jumps from new_lead drip emails
 * (owner 2026-11-29 /grill-me Decisions 6-8 & 11-12; dark behind GATE_NEW_LEAD_DRIP_EXTENDED).
 *
 * One row per claimed drip CTA short code (short_code_id UNIQUE), idempotent
 * across every-15-min watcher ticks. Feeds both the +24h smart follow-up email
 * and PR 2's ranked Admin -> Leads -> Follow-Up workspace.
 */

exports.up = async function up(knex) {
  if (await knex.schema.hasTable('new_lead_drip_hot_clicks')) return;

  await knex.schema.createTable('new_lead_drip_hot_clicks', (t) => {
    t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
    t.uuid('enrollment_id')
      .notNullable()
      .references('id')
      .inTable('automation_enrollments')
      .onDelete('CASCADE');
    t.uuid('lead_id')
      .nullable()
      .references('id')
      .inTable('leads')
      .onDelete('SET NULL');
    t.uuid('customer_id')
      .nullable()
      .references('id')
      .inTable('customers')
      .onDelete('SET NULL');
    t.uuid('step_send_id')
      .nullable()
      .references('id')
      .inTable('automation_step_sends')
      .onDelete('SET NULL');
    t.uuid('short_code_id')
      .notNullable()
      .unique()
      .references('id')
      .inTable('short_codes')
      .onDelete('CASCADE');
    t.string('cta_kind', 40).notNullable(); // 'quote' | 'assessment'
    t.timestamp('clicked_at', { useTz: true }).notNullable();
    t.timestamp('alert_raised_at', { useTz: true }).nullable();
    t.timestamp('nudge_scheduled_for', { useTz: true }).nullable();
    t.timestamp('nudge_sent_at', { useTz: true }).nullable();
    t.timestamp('resolved_at', { useTz: true }).nullable();
    t.string('resolved_reason', 64).nullable();
    t.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
    t.timestamp('updated_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());

    t.index(['lead_id', 'clicked_at'], 'idx_new_lead_drip_hot_clicks_lead_clicked');
    t.index(['enrollment_id', 'resolved_at'], 'idx_new_lead_drip_hot_clicks_enroll_open');
  });
};

exports.down = async function down(knex) {
  await knex.schema.dropTableIfExists('new_lead_drip_hot_clicks');
};
