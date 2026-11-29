'use strict';

// PostgreSQL integration proof for Estimate Follow-Up 2.0 Decision 4
// (20261129030000_estimate_second_look): migration up/down/re-up, BOTH partial
// unique active-claim indexes (`estimate_second_look_active_claim_uidx` AND
// `estimate_second_look_active_email_uidx`), `extended_at`, `'failed_retryable'`
// + CHECK constraint, CASCADE delete, and `estimate.second_look` marketing_nurture
// template + version + fixture rendering with unsubscribe footer.
// All records are synthetic and live inside an isolated temporary schema.
// CI runs a DB suite only when it carries this exact line (tests.yml greps for it).
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;

const knex = require('knex');
const { randomUUID } = require('crypto');
const migration = require('../models/migrations/20261129030000_estimate_second_look');

const CLONED_TABLES = [
  'estimates',
  'email_preference_groups',
  'email_templates',
  'email_template_versions',
  'email_template_fixtures',
];

postgres('estimate second-look migration, partial unique indexes, and marketing_nurture template seed (PostgreSQL)', () => {
  jest.setTimeout(60000);

  const schema = `est_second_look_${randomUUID().replace(/-/g, '')}`;
  let admin;
  let scoped;
  let EmailTemplateLibrary;

  beforeAll(async () => {
    const target = new URL(process.env.DATABASE_URL);
    const privateQa = /^\/waves_qa_[a-f0-9]{32}$/.test(target.pathname);
    const ci = process.env.CI === 'true'
      && ['localhost', '127.0.0.1'].includes(target.hostname)
      && target.pathname === '/waves_test';
    if (!privateQa && !ci) {
      throw new Error('Use a private QA or isolated CI database');
    }

    EmailTemplateLibrary = require('../services/email-template-library');
    admin = knex({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } });
    await admin.schema.createSchema(schema);
    for (const table of CLONED_TABLES) {
      await admin.raw('CREATE TABLE ??.?? (LIKE public.?? INCLUDING ALL)', [schema, table, table]);
    }
    scoped = knex({
      client: 'pg',
      connection: process.env.DATABASE_URL,
      searchPath: [schema],
      pool: { min: 0, max: 3 },
    });
  });

  afterAll(async () => {
    if (scoped) await scoped.destroy();
    if (admin) {
      await admin.schema.dropSchemaIfExists(schema, true);
      await admin.destroy();
    }
    const appDb = require('../models/db');
    if (appDb && typeof appDb.destroy === 'function') await appDb.destroy();
  });

  test('migration up creates table, both partial unique active-claim indexes, extended_at, failed_retryable, and marketing_nurture template; down reverses cleanly', async () => {
    await migration.up(scoped);
    expect(await scoped.schema.hasTable('estimate_second_look_sends')).toBe(true);
    expect(await scoped.schema.hasColumn('estimate_second_look_sends', 'extended_at')).toBe(true);

    // Verify all 4 indexes including BOTH partial unique active-claim guards
    const indexes = await scoped('pg_indexes')
      .where({ schemaname: schema, tablename: 'estimate_second_look_sends' })
      .select('indexname', 'indexdef');
    const byName = Object.fromEntries(indexes.map((row) => [row.indexname, row.indexdef]));
    expect(byName.estimate_second_look_sends_est_created_idx).toBeDefined();
    expect(byName.estimate_second_look_sends_email_created_idx).toMatch(/lower\(customer_email\)/i);
    expect(byName.estimate_second_look_active_claim_uidx).toMatch(/UNIQUE INDEX/i);
    expect(byName.estimate_second_look_active_claim_uidx).toMatch(/status = 'claimed'::text/i);
    expect(byName.estimate_second_look_active_email_uidx).toMatch(/UNIQUE INDEX/i);
    expect(byName.estimate_second_look_active_email_uidx).toMatch(/lower\(customer_email\)/i);
    expect(byName.estimate_second_look_active_email_uidx).toMatch(/status = 'claimed'::text/i);

    const est1 = randomUUID();
    const est2 = randomUUID();
    await scoped('estimates').insert([
      {
        id: est1,
        status: 'expired',
        customer_name: 'Synthetic Homeowner',
        customer_email: 'synthetic-home@example.invalid',
        token: `tok-${est1.slice(0, 12)}`,
      },
      {
        id: est2,
        status: 'expired',
        customer_name: 'Synthetic Homeowner',
        customer_email: 'SYNTHETIC-HOME@example.invalid',
        token: `tok-${est2.slice(0, 12)}`,
      },
    ]);

    const [firstClaim] = await scoped('estimate_second_look_sends')
      .insert({
        estimate_id: est1,
        customer_email: 'synthetic-home@example.invalid',
        batch_key: 'batch-pg-1',
        status: 'claimed',
        approved_by: 'admin@wavespestcontrol.com',
      })
      .returning('*');
    expect(firstClaim.price_action).toBe('honor_original');

    // Concurrent claim on SAME estimate fails with 23505
    await expect(
      scoped('estimate_second_look_sends').insert({
        estimate_id: est1,
        customer_email: 'other@example.invalid',
        batch_key: 'batch-pg-2',
        status: 'claimed',
      }),
    ).rejects.toMatchObject({ code: '23505' });

    // Concurrent claim on DIFFERENT estimate with SAME lowercase email fails with 23505
    await expect(
      scoped('estimate_second_look_sends').insert({
        estimate_id: est2,
        customer_email: 'SYNTHETIC-HOME@example.invalid',
        batch_key: 'batch-pg-3',
        status: 'claimed',
      }),
    ).rejects.toMatchObject({ code: '23505' });

    // Invalid status violates CHECK constraint (23514)
    await expect(
      scoped('estimate_second_look_sends').insert({
        estimate_id: est2,
        customer_email: 'another@example.invalid',
        batch_key: 'batch-pg-bad',
        status: 'bogus_status',
      }),
    ).rejects.toMatchObject({ code: '23514' });

    // Moving first claim to 'failed_retryable' with extended_at frees active claim locks
    const extendedAt = new Date();
    await scoped('estimate_second_look_sends')
      .where({ id: firstClaim.id })
      .update({ status: 'failed_retryable', extended_at: extendedAt, error_message: 'definite provider error' });

    const [retryClaim] = await scoped('estimate_second_look_sends')
      .insert({
        estimate_id: est1,
        customer_email: 'synthetic-home@example.invalid',
        batch_key: 'batch-pg-4',
        status: 'claimed',
        extended_at: extendedAt,
      })
      .returning('*');
    expect(retryClaim.id).not.toBe(firstClaim.id);
    expect(retryClaim.extended_at).toBeTruthy();

    // Deleting parent estimate cascades to estimate_second_look_sends
    await scoped('estimates').where({ id: est1 }).del();
    const remaining = await scoped('estimate_second_look_sends').where({ estimate_id: est1 });
    expect(remaining).toHaveLength(0);

    // Verify estimate.second_look template is configured under marketing_nurture / commercial_marketing
    const template = await scoped('email_templates')
      .where({ template_key: 'estimate.second_look' })
      .first();
    expect(template).toBeTruthy();
    expect(template.status).toBe('active');
    expect(template.legal_classification).toBe('commercial_marketing');
    expect(template.send_stream).toBe('marketing_nurture');
    expect(template.suppression_group_key).toBe('marketing_nurture');
    expect(template.layout_wrapper_id).toBe('service_pinned_v1');
    expect(template.active_version_id).toBeTruthy();

    const version = await scoped('email_template_versions')
      .where({ id: template.active_version_id })
      .first();
    expect(version.subject).toBe('Still thinking about {{service_label}} for your home, {{first_name}}?');
    expect(version.preview_text).toBe('Your estimate is open again for 14 days — no pressure either way.');

    const fixture = await scoped('email_template_fixtures')
      .where({ template_id: template.id, is_default: true })
      .first();
    const payload = typeof fixture.payload === 'string' ? JSON.parse(fixture.payload) : fixture.payload;
    expect(EmailTemplateLibrary.validationFor(template, version).ok).toBe(true);

    const rendered = EmailTemplateLibrary.renderTemplate({
      template,
      version,
      payload,
      unsubscribeUrl: 'https://portal.wavespestcontrol.com/unsubscribe/example',
      modeOverride: 'service',
    });
    expect(rendered.subject).toBe('Still thinking about pest control for your home, Taylor?');
    expect(rendered.text).not.toMatch(/working routes/i);
    expect(rendered.text).toContain('reopened your quote for 14 days');
    expect(rendered.text).toContain('— The Waves Team');
    expect(rendered.text).toContain('Unsubscribe:');
    expect(rendered.html).toContain('View my estimate');

    // Reversible down() and clean re-up()
    await migration.down(scoped);
    expect(await scoped.schema.hasTable('estimate_second_look_sends')).toBe(false);
    const archivedTemplate = await scoped('email_templates')
      .where({ template_key: 'estimate.second_look' })
      .first();
    expect(archivedTemplate.status).toBe('archived');

    await migration.up(scoped);
    expect(await scoped.schema.hasTable('estimate_second_look_sends')).toBe(true);
    const restoredTemplate = await scoped('email_templates')
      .where({ template_key: 'estimate.second_look' })
      .first();
    expect(restoredTemplate.status).toBe('active');
  });
});
