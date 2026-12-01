'use strict';

/**
 * PR 2 — Admin -> Leads -> Follow-Up workspace & Approve-First 90-day Win-Back
 * (owner 2026-11-29 /grill-me Decisions 10-12; 100% DARK behind GATE_NEW_LEAD_FOLLOWUP_WINBACK).
 *
 * 1. Creates `lead_followup_winback_sends` with status CHECK constraint, cooldown indexes,
 *    and TWO partial unique active-claim indexes (`lead_id` and `lower(recipient_email)` WHERE
 *    status = 'claimed') so concurrent approve clicks can never double-send.
 * 2. Creates `lead_followup_dismissals` keyed uniquely on `(lead_id, bucket)` so operators
 *    can clear handled items from the ranked Follow-Up tab.
 * 3. Seeds `lead.followup_winback` email template under `commercial_marketing` / `marketing_nurture`
 *    (service chrome pinned via `service_pinned_v1`, zero discounts, Waves Pest Control signature).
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
  key: 'lead.followup_winback',
  name: 'Lead Follow-Up — 90-Day Quiet Lead Check-In',
  description: 'Approve-first weekly check-in for quiet unquoted or unsent-draft residential leads (last 90 days, Tech #2 pest ranked first, commercial & termite/WDO excluded). Dark behind GATE_NEW_LEAD_FOLLOWUP_WINBACK.',
  required: ['first_name', 'service_label', 'quote_url'],
  optional: [],
  subject: 'Still need a hand with {{service_label}}?',
  preview: 'Quick check-in from Waves Pest Control — exact pricing online or a free Waves Assessment.',
  blocks: [
    { type: 'paragraph', content: 'Hi {{first_name}},' },
    {
      type: 'paragraph',
      content: 'You reached out to Waves Pest Control about {{service_label}} recently, and we wanted to make sure you got everything you needed.',
    },
    {
      type: 'paragraph',
      content: 'If you are still looking for help, you can pull up your exact price online below or reply with your address and a good time for a free Waves Assessment — no long contracts and no pressure either way.',
    },
    { type: 'cta', label: 'Get My Exact Price', url_variable: 'quote_url' },
    {
      type: 'paragraph',
      content: 'Already took care of it? Just reply "no thanks" and we will close out your file.',
    },
    { type: 'signature', content: '— The Waves Pest Control team' },
  ],
  fixture: {
    first_name: 'Pat',
    service_label: 'pest control',
    quote_url: 'https://portal.wavespestcontrol.com/quote',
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
    purpose: 'nurture',
    legal_classification: 'commercial_marketing',
    audience: 'customer',
    message_priority: 'normal',
    content_sensitivity: 'normal',
    send_stream: 'marketing_nurture',
    suppression_group_key: 'marketing_nurture',
    layout_wrapper_id: 'service_pinned_v1',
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

async function ensureMarketingNurtureGroup(knex) {
  if (!(await knex.schema.hasTable('email_preference_groups'))) return;
  const existing = await knex('email_preference_groups').where({ key: 'marketing_nurture' }).first('key');
  if (existing) return;
  await knex('email_preference_groups').insert({
    key: 'marketing_nurture',
    name: 'Follow-ups & offers',
    description: 'Estimate check-ins, seasonal follow-ups, and service offers.',
    send_stream: 'marketing_nurture',
    user_can_unsubscribe: true,
    sort_order: 40,
    created_at: new Date(),
    updated_at: new Date(),
  });
}

async function seedWinbackTemplate(knex) {
  if (!(await knex.schema.hasTable('email_templates'))
    || !(await knex.schema.hasTable('email_template_versions'))) {
    return;
  }
  await ensureMarketingNurtureGroup(knex);

  let template = await knex('email_templates').where({ template_key: TEMPLATE.key }).first();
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
      .update({ active_version_id: version.id, last_published_at: new Date(), updated_at: new Date() });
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
  if (!(await knex.schema.hasTable('lead_followup_winback_sends'))) {
    await knex.schema.createTable('lead_followup_winback_sends', (t) => {
      t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      t.uuid('lead_id').notNullable().references('id').inTable('leads').onDelete('CASCADE');
      t.uuid('customer_id').nullable().references('id').inTable('customers').onDelete('SET NULL');
      t.text('recipient_email').notNullable();
      t.string('service_track', 32).notNullable().defaultTo('pest');
      t.text('batch_key').notNullable();
      t.text('status').notNullable();
      t.text('approved_by');
      t.text('email_message_id');
      t.text('error_message');
      t.timestamp('sent_at', { useTz: true });
      t.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
      t.timestamp('updated_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
      t.index(['lead_id', 'created_at'], 'lead_followup_winback_lead_created_idx');
    });

    await knex.raw(`
      ALTER TABLE lead_followup_winback_sends
      ADD CONSTRAINT lead_followup_winback_sends_status_chk
      CHECK (status IN ('claimed', 'sent', 'failed', 'failed_retryable', 'released'))
    `);

    await knex.raw(`
      CREATE INDEX IF NOT EXISTS lead_followup_winback_email_created_idx
      ON lead_followup_winback_sends (lower(recipient_email), created_at)
    `);

    await knex.raw(`
      CREATE UNIQUE INDEX IF NOT EXISTS lead_followup_winback_active_lead_uidx
      ON lead_followup_winback_sends (lead_id)
      WHERE status = 'claimed'
    `);

    await knex.raw(`
      CREATE UNIQUE INDEX IF NOT EXISTS lead_followup_winback_active_email_uidx
      ON lead_followup_winback_sends (lower(recipient_email))
      WHERE status = 'claimed'
    `);
  }

  if (!(await knex.schema.hasTable('lead_followup_dismissals'))) {
    await knex.schema.createTable('lead_followup_dismissals', (t) => {
      t.uuid('id').primary().defaultTo(knex.raw('gen_random_uuid()'));
      t.uuid('lead_id').notNullable().references('id').inTable('leads').onDelete('CASCADE');
      t.string('bucket', 32).notNullable();
      t.text('dismissed_by');
      t.string('reason', 96);
      t.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
      t.unique(['lead_id', 'bucket'], { indexName: 'lead_followup_dismissals_lead_bucket_uidx' });
    });
  }

  await seedWinbackTemplate(knex);
};

exports.down = async function down(knex) {
  if (await knex.schema.hasTable('email_templates')) {
    await knex('email_templates')
      .where({ template_key: TEMPLATE.key })
      .update({ status: 'archived', updated_at: new Date() });
  }
  await knex.schema.dropTableIfExists('lead_followup_dismissals');
  await knex.schema.dropTableIfExists('lead_followup_winback_sends');
};

exports._TEMPLATE = TEMPLATE;
