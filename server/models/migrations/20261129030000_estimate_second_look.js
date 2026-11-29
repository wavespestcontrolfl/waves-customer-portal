'use strict';

/**
 * Estimate Follow-Up 2.0 — Decision 4: Weekly Approve-First "Second-Look"
 * Expired Quote Queue (owner 2026-11-29 "do these 4", 100% DARK behind
 * GATE_ESTIMATE_SECOND_LOOK).
 *
 * 1. Creates `estimate_second_look_sends` to record atomic pre-send claims,
 *    sent audit rows, and 90-day per-estimate / per-email cooldown history,
 *    with a partial unique index `estimate_second_look_active_claim_uidx` on
 *    `(estimate_id) WHERE status = 'claimed'` so concurrent approve clicks
 *    can never double-claim the same estimate.
 * 2. Seeds the `estimate.second_look` email template, its initial active
 *    version, and its default preview fixture. Seeding active does NOT send
 *    anything on its own — sending is hard-blocked behind
 *    GATE_ESTIMATE_SECOND_LOOK=true.
 */

const SERVICE_FROM = 'contact@wavespestcontrol.com';
const SUPPORT_PHONE = '(941) 297-5749';

const SHARED_VARIABLES = [
  'first_name',
  'customer_portal_url',
  'company_phone',
  'company_email',
];

const TEMPLATE = {
  key: 'estimate.second_look',
  name: 'Estimate Second-Look — Expired Quote Check-In',
  description: 'Weekly approve-first check-in for eligible expired residential non-termite estimates. Silently reopens the quote for 14 days (zero SMS) and sends this email. Dark behind GATE_ESTIMATE_SECOND_LOOK.',
  required: ['first_name', 'service_label', 'area_label', 'quoted_date', 'estimate_url'],
  optional: [],
  subject: 'Still thinking about {{service_label}} for your home, {{first_name}}?',
  preview: 'We are in your area this week — no pressure either way.',
  blocks: [
    { type: 'paragraph', content: 'Hi {{first_name}},' },
    {
      type: 'paragraph',
      content: 'We are working routes in {{area_label}} this week and noticed your {{service_label}} estimate from {{quoted_date}} expired before we got you on the schedule.',
    },
    {
      type: 'paragraph',
      content: 'If you are still looking to get this taken care of, we reopened your quote for 14 days — no pressure either way.',
    },
    { type: 'cta', label: 'View my estimate', url_variable: 'estimate_url' },
    {
      type: 'paragraph',
      content: 'Not interested anymore? Reply "no thanks" and we will close your file.',
    },
    { type: 'signature', content: '— The Waves Team' },
  ],
  fixture: {
    first_name: 'Taylor',
    service_label: 'pest control',
    area_label: 'Sarasota',
    quoted_date: 'October 12',
    estimate_url: 'https://portal.wavespestcontrol.com/estimate/example-token',
    company_phone: SUPPORT_PHONE,
    company_email: SERVICE_FROM,
  },
};

function templateRow(t) {
  const allowed = [...new Set([...SHARED_VARIABLES, ...(t.required || []), ...(t.optional || [])])];
  const required = [...new Set(t.required || [])];
  const optional = allowed.filter((key) => !required.includes(key));
  return {
    template_key: t.key,
    name: t.name,
    description: t.description,
    mode: 'service',
    purpose: 'estimate',
    legal_classification: 'transactional_relationship',
    audience: 'customer',
    message_priority: 'normal',
    content_sensitivity: 'account',
    send_stream: 'service_operational',
    suppression_group_key: 'service_operational',
    layout_wrapper_id: 'service_default_v1',
    from_name: 'Waves Pest Control',
    from_email: SERVICE_FROM,
    reply_to: SERVICE_FROM,
    default_cta_label: null,
    default_cta_url_variable: null,
    allowed_variables: JSON.stringify(allowed),
    required_variables: JSON.stringify(required),
    optional_variables: JSON.stringify(optional),
    status: 'active',
    updated_at: new Date(),
  };
}

async function ensureServiceOperationalGroup(knex) {
  if (!(await knex.schema.hasTable('email_preference_groups'))) return;
  const existing = await knex('email_preference_groups')
    .where({ key: 'service_operational' })
    .first('key');
  if (existing) return;
  await knex('email_preference_groups').insert({
    key: 'service_operational',
    name: 'Service & estimate updates',
    description: 'Operational service updates, estimates, and scheduling notices.',
    send_stream: 'service_operational',
    user_can_unsubscribe: true,
    sort_order: 20,
    created_at: new Date(),
    updated_at: new Date(),
  });
}

async function seedSecondLookTemplate(knex) {
  if (!(await knex.schema.hasTable('email_templates'))
    || !(await knex.schema.hasTable('email_template_versions'))) {
    return;
  }
  await ensureServiceOperationalGroup(knex);

  let template = await knex('email_templates')
    .where({ template_key: TEMPLATE.key })
    .first();

  if (!template) {
    [template] = await knex('email_templates')
      .insert({ ...templateRow(TEMPLATE), created_at: new Date() })
      .returning('*');
  } else if (template.status === 'archived') {
    [template] = await knex('email_templates')
      .where({ id: template.id })
      .update({ status: 'active', updated_at: new Date() })
      .returning('*');
  }

  let version = template.active_version_id
    ? await knex('email_template_versions').where({ id: template.active_version_id }).first()
    : null;

  if (!version) {
    const latest = await knex('email_template_versions')
      .where({ template_id: template.id })
      .max('version_number as max')
      .first();
    const nextVersion = Number(latest?.max || 0) + 1;
    [version] = await knex('email_template_versions')
      .insert({
        template_id: template.id,
        version_number: nextVersion,
        status: 'active',
        subject: TEMPLATE.subject,
        preview_text: TEMPLATE.preview,
        blocks: JSON.stringify(TEMPLATE.blocks),
        text_body: null,
        published_at: new Date(),
        created_at: new Date(),
        updated_at: new Date(),
      })
      .returning('*');

    await knex('email_templates')
      .where({ id: template.id })
      .update({
        active_version_id: version.id,
        last_published_at: new Date(),
        updated_at: new Date(),
      });
  }

  if (await knex.schema.hasTable('email_template_fixtures')) {
    const existingFixture = await knex('email_template_fixtures')
      .where({ template_id: template.id, is_default: true })
      .first('id');
    if (!existingFixture) {
      await knex('email_template_fixtures').insert({
        template_id: template.id,
        name: 'Default preview',
        is_default: true,
        payload: JSON.stringify(TEMPLATE.fixture),
        created_at: new Date(),
        updated_at: new Date(),
      });
    }
  }
}

exports.up = async function up(knex) {
  if (!(await knex.schema.hasTable('estimate_second_look_sends'))) {
    await knex.schema.createTable('estimate_second_look_sends', (t) => {
      t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      t.uuid('estimate_id')
        .notNullable()
        .references('id')
        .inTable('estimates')
        .onDelete('CASCADE');
      t.text('customer_email').notNullable();
      t.text('batch_key').notNullable();
      t.text('status').notNullable();
      t.text('price_action').notNullable().defaultTo('honor_original');
      t.text('approved_by');
      t.text('email_message_id');
      t.text('error_message');
      t.timestamp('sent_at', { useTz: true });
      t.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
      t.timestamp('updated_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
      t.index(['estimate_id', 'created_at'], 'estimate_second_look_sends_est_created_idx');
    });

    await knex.raw(`
      ALTER TABLE estimate_second_look_sends
      ADD CONSTRAINT estimate_second_look_sends_status_chk
      CHECK (status IN ('claimed', 'sent', 'failed', 'released'))
    `);

    await knex.raw(`
      CREATE INDEX IF NOT EXISTS estimate_second_look_sends_email_created_idx
      ON estimate_second_look_sends (lower(customer_email), created_at)
    `);

    await knex.raw(`
      CREATE UNIQUE INDEX IF NOT EXISTS estimate_second_look_active_claim_uidx
      ON estimate_second_look_sends (estimate_id)
      WHERE status = 'claimed'
    `);
  }

  await seedSecondLookTemplate(knex);
};

exports.down = async function down(knex) {
  if (await knex.schema.hasTable('email_templates')) {
    await knex('email_templates')
      .where({ template_key: TEMPLATE.key })
      .update({ status: 'archived', updated_at: new Date() });
  }
  await knex.schema.dropTableIfExists('estimate_second_look_sends');
};

exports._TEMPLATE = TEMPLATE;
