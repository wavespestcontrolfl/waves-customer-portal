'use strict';

// PostgreSQL integration proof for Estimate Follow-Up 2.0 Decision 4
// (20261129030000_estimate_second_look): migration up/down/re-up, partial
// unique claim index `estimate_second_look_active_claim_uidx`, status CHECK
// constraint, CASCADE delete, and `estimate.second_look` template + version +
// fixture seed rendering. All records are synthetic and live inside an isolated
// temporary schema dropped in afterAll.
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

postgres('estimate second-look migration, partial unique index, and template seed (PostgreSQL)', () => {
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

  test('migration up creates table, indexes, partial unique active-claim guard, and template seed; down reverses cleanly', async () => {
    // 1. Run migration up inside the isolated schema
    await migration.up(scoped);
    expect(await scoped.schema.hasTable('estimate_second_look_sends')).toBe(true);

    // 2. Verify indexes exist including partial unique claim index
    const indexes = await scoped('pg_indexes')
      .where({ schemaname: schema, tablename: 'estimate_second_look_sends' })
      .select('indexname', 'indexdef');
    const byName = Object.fromEntries(indexes.map((row) => [row.indexname, row.indexdef]));
    expect(byName.estimate_second_look_sends_est_created_idx).toBeDefined();
    expect(byName.estimate_second_look_sends_email_created_idx).toMatch(/lower\(customer_email\)/i);
    expect(byName.estimate_second_look_active_claim_uidx).toMatch(/UNIQUE INDEX/i);
    expect(byName.estimate_second_look_active_claim_uidx).toMatch(/WHERE \(\(status = 'claimed'::text\)\)|WHERE \(status = 'claimed'::text\)/i);

    // 3. Insert synthetic expired estimate and verify partial unique claim index
    const estimateId = randomUUID();
    await scoped('estimates').insert({
      id: estimateId,
      status: 'expired',
      customer_name: 'Synthetic Homeowner',
      customer_email: 'synthetic-home@example.invalid',
      token: `tok-${estimateId.slice(0, 12)}`,
    });

    const [firstClaim] = await scoped('estimate_second_look_sends')
      .insert({
        estimate_id: estimateId,
        customer_email: 'synthetic-home@example.invalid',
        batch_key: 'batch-pg-1',
        status: 'claimed',
        approved_by: 'admin@wavespestcontrol.com',
      })
      .returning('*');
    expect(firstClaim.price_action).toBe('honor_original');

    // Second concurrent 'claimed' row for the same estimate MUST fail with 23505
    await expect(
      scoped('estimate_second_look_sends').insert({
        estimate_id: estimateId,
        customer_email: 'synthetic-home@example.invalid',
        batch_key: 'batch-pg-2',
        status: 'claimed',
      }),
    ).rejects.toMatchObject({ code: '23505' });

    // Invalid status violates CHECK constraint (23514)
    await expect(
      scoped('estimate_second_look_sends').insert({
        estimate_id: estimateId,
        customer_email: 'synthetic-home@example.invalid',
        batch_key: 'batch-pg-bad',
        status: 'bogus_status',
      }),
    ).rejects.toMatchObject({ code: '23514' });

    // Releasing the first claim allows a subsequent claim row
    await scoped('estimate_second_look_sends')
      .where({ id: firstClaim.id })
      .update({ status: 'released', error_message: 'pre-handoff abort' });

    const [secondClaim] = await scoped('estimate_second_look_sends')
      .insert({
        estimate_id: estimateId,
        customer_email: 'synthetic-home@example.invalid',
        batch_key: 'batch-pg-3',
        status: 'claimed',
      })
      .returning('*');
    expect(secondClaim.id).not.toBe(firstClaim.id);

    // Deleting the parent estimate cascades to estimate_second_look_sends
    await scoped('estimates').where({ id: estimateId }).del();
    const remaining = await scoped('estimate_second_look_sends').where({ estimate_id: estimateId });
    expect(remaining).toHaveLength(0);

    // 4. Verify estimate.second_look template, active version, and default fixture
    const template = await scoped('email_templates')
      .where({ template_key: 'estimate.second_look' })
      .first();
    expect(template).toBeTruthy();
    expect(template.status).toBe('active');
    expect(template.send_stream).toBe('service_operational');
    expect(template.active_version_id).toBeTruthy();

    const version = await scoped('email_template_versions')
      .where({ id: template.active_version_id })
      .first();
    expect(version).toBeTruthy();
    expect(version.subject).toBe('Still thinking about {{service_label}} for your home, {{first_name}}?');

    const fixture = await scoped('email_template_fixtures')
      .where({ template_id: template.id, is_default: true })
      .first();
    expect(fixture).toBeTruthy();

    const payload = typeof fixture.payload === 'string' ? JSON.parse(fixture.payload) : fixture.payload;
    const validation = EmailTemplateLibrary.validationFor(template, version);
    expect(validation.ok).toBe(true);

    const rendered = EmailTemplateLibrary.renderTemplate({ template, version, payload });
    expect(rendered.subject).toBe('Still thinking about pest control for your home, Taylor?');
    expect(rendered.text).toContain('reopened your quote for 14 days');
    expect(rendered.text).toContain('— The Waves Team');
    expect(rendered.html).toContain('View my estimate');

    // 5. Migration down reverses cleanly, and re-running up restores cleanly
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
