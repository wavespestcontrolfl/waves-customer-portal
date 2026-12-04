// Opt-in PostgreSQL regression. Every write stays inside a disposable schema.
//
// Proves migration 20261204033000 against PostgreSQL: removes price_summary &
// estimate_average_note across all 8 open-estimate templates, adds optional
// scope_summary to the 3 delivery templates, rewrites "fits your home" ->
// "fits your property" on delivery & updated_delivery, leaves
// estimate.deposit_abandoned untouched, is idempotent, and reverts cleanly on down().
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const knex = require('knex');
const { randomUUID } = require('node:crypto');

jest.setTimeout(90000);

const connection = process.env.APP_TEST_DATABASE_URL;
const postgres = connection ? describe : describe.skip;
const schema = `estimate_no_price_${randomUUID().replaceAll('-', '')}`;

let admin;
let db;
let migration;
let library;
let seedTemplates; // pre-migration baseline read from public or synthesized if already migrated

postgres('estimate emails no-price & scope migration (PostgreSQL)', () => {
  beforeAll(async () => {
    const target = new URL(connection);
    const privateQa = /^\/waves_qa_[a-f0-9]{32}$/.test(target.pathname);
    const ci = process.env.CI === 'true'
      && ['localhost', '127.0.0.1'].includes(target.hostname)
      && target.pathname === '/waves_test';
    if (!privateQa && !ci) throw new Error('Use a verified private QA database or the isolated CI database');

    admin = knex({ client: 'pg', connection, pool: { min: 0, max: 1 } });
    await admin.schema.createSchema(schema);
    db = knex({ client: 'pg', connection, searchPath: [schema], pool: { min: 0, max: 2 } });
    for (const table of ['email_templates', 'email_template_versions', 'email_template_fixtures', 'audit_log']) {
      await db.raw('CREATE TABLE ?? (LIKE ?? INCLUDING ALL)', [table, `public.${table}`]);
    }
    await db.raw('ALTER TABLE email_template_versions ADD CONSTRAINT v_tpl_fk FOREIGN KEY (template_id) REFERENCES email_templates(id) ON DELETE CASCADE');
    await db.raw('ALTER TABLE email_template_fixtures ADD CONSTRAINT f_tpl_fk FOREIGN KEY (template_id) REFERENCES email_templates(id) ON DELETE CASCADE');

    migration = require('../models/migrations/20261204033000_estimate_emails_no_price_and_scope');
    library = jest.requireActual('../services/email-template-library');

    seedTemplates = [];
    for (const key of [...migration._private.TARGET_KEYS, 'estimate.deposit_abandoned']) {
      const tpl = await admin('email_templates').where({ template_key: key }).first();
      if (!tpl) continue;
      let ver = await admin('email_template_versions').where({ id: tpl.active_version_id }).first();
      const published = (await admin('email_template_versions').where({ template_id: tpl.id }))
        .find((v) => v.validation_snapshot?.source === migration._private.MARKER);
      if (published?.validation_snapshot?.prior_version_id) {
        ver = await admin('email_template_versions').where({ id: published.validation_snapshot.prior_version_id }).first();
      }
      const fixtures = await admin('email_template_fixtures').where({ template_id: tpl.id });
      seedTemplates.push({ tpl, ver, published, fixtures });
    }
  }, 60000);

  afterAll(async () => {
    await db?.destroy();
    if (admin) {
      await admin.schema.dropSchemaIfExists(schema, true);
      await admin.destroy();
    }
  });

  beforeEach(async () => {
    await db('email_template_fixtures').del();
    await db('email_template_versions').del();
    await db('email_templates').del();
    await db('audit_log').del();

    for (const { tpl, ver, published, fixtures } of seedTemplates) {
      const templateId = randomUUID();
      const versionId = randomUUID();
      const allowed = published?.validation_snapshot?.prior_allowed ?? tpl.allowed_variables ?? [];
      const optional = published?.validation_snapshot?.prior_optional ?? tpl.optional_variables ?? [];
      const required = published?.validation_snapshot?.prior_required ?? tpl.required_variables ?? [];
      const { id: _id, active_version_id: _av, ...rest } = tpl;
      await db('email_templates').insert({
        ...rest,
        id: templateId,
        active_version_id: null,
        allowed_variables: JSON.stringify(allowed),
        optional_variables: JSON.stringify(optional),
        required_variables: JSON.stringify(required),
      });
      await db('email_template_versions').insert({
        id: versionId,
        template_id: templateId,
        version_number: ver.version_number,
        status: 'active',
        subject: ver.subject,
        preview_text: ver.preview_text,
        blocks: JSON.stringify(ver.blocks),
        text_body: ver.text_body,
        published_at: new Date(),
      });
      await db('email_templates').where({ id: templateId }).update({ active_version_id: versionId });
      for (const f of fixtures) {
        await db('email_template_fixtures').insert({
          template_id: templateId,
          name: f.name,
          payload: JSON.stringify(f.payload || {}),
          is_default: f.is_default ?? false,
        });
      }
    }
  });

  test('removes pricing from all 8 templates, adds scope_summary to delivery, leaves deposit_abandoned whole, and is idempotent', async () => {
    await migration.up(db);

    for (const key of migration._private.TARGET_KEYS) {
      const tpl = await db('email_templates').where({ template_key: key }).first();
      const ver = await db('email_template_versions').where({ id: tpl.active_version_id }).first();
      expect(tpl.allowed_variables).not.toContain('price_summary');
      expect(tpl.optional_variables).not.toContain('price_summary');
      expect(tpl.allowed_variables).not.toContain('estimate_average_note');
      expect(tpl.optional_variables).not.toContain('estimate_average_note');
      expect(JSON.stringify(ver.blocks)).not.toMatch(/price_summary|estimate_average_note/);
      expect(library.validationFor(tpl, ver).ok).toBe(true);

      if (migration._private.DELIVERY_KEYS.has(key)) {
        expect(tpl.optional_variables).toContain('scope_summary');
        expect(JSON.stringify(ver.blocks)).toContain('{{scope_summary}}');
      }
      if (key === 'estimate.delivery' || key === 'estimate.updated_delivery') {
        expect(JSON.stringify(ver.blocks)).not.toMatch(/\bfits your home\b/);
      }
    }

    const deposit = await db('email_templates').where({ template_key: 'estimate.deposit_abandoned' }).first();
    if (deposit) {
      const depositVer = await db('email_template_versions').where({ id: deposit.active_version_id }).first();
      expect(depositVer.validation_snapshot?.source).not.toBe(migration._private.MARKER);
    }

    const audits = await db('audit_log').where({ action: migration._private.AUDIT_PUBLISH_ACTION });
    expect(audits).toHaveLength(1);
    expect(migration._private.AUDIT_PUBLISH_ACTION.length).toBeLessThanOrEqual(96);

    // Second up() run is an idempotent no-op.
    const countsBefore = await db('email_template_versions').count('* as c').first();
    await migration.up(db);
    const countsAfter = await db('email_template_versions').count('* as c').first();
    expect(countsAfter.c).toBe(countsBefore.c);
  });

  test('down() restores prior active versions and variable lists cleanly', async () => {
    await migration.up(db);
    await migration.down(db);

    for (const { tpl: baseline, ver: baselineVer } of seedTemplates) {
      if (!migration._private.TARGET_KEYS.includes(baseline.template_key)) continue;
      const tpl = await db('email_templates').where({ template_key: baseline.template_key }).first();
      const ver = await db('email_template_versions').where({ id: tpl.active_version_id }).first();
      expect(ver.version_number).toBe(baselineVer.version_number);
      expect(ver.status).toBe('active');
    }

    const revertAudits = await db('audit_log').where({ action: migration._private.AUDIT_REVERT_ACTION });
    expect(revertAudits).toHaveLength(1);

    // Original fixtures (including removed keys) are restored cleanly on down().
    for (const { tpl: baseline, fixtures } of seedTemplates) {
      if (!migration._private.TARGET_KEYS.includes(baseline.template_key) || !fixtures.length) continue;
      const tpl = await db('email_templates').where({ template_key: baseline.template_key }).first();
      const restored = await db('email_template_fixtures').where({ template_id: tpl.id }).orderBy('name');
      expect(restored.map((f) => f.payload)).toEqual(
        [...fixtures].sort((a, b) => a.name.localeCompare(b.name)).map((f) => f.payload || {}),
      );
    }
  });

  test('down() preserves post-migration staff fixture edits while reverting migration-owned fields', async () => {
    const tpl = await db('email_templates').where({ template_key: 'estimate.delivery' }).first();
    const origFixtures = await db('email_template_fixtures').where({ template_id: tpl.id }).orderBy('name');
    if (!origFixtures.length) return;
    await migration.up(db);

    const targetFixture = (await db('email_template_fixtures').where({ template_id: tpl.id }).orderBy('name'))[0];
    await db('email_template_fixtures').where({ id: targetFixture.id }).update({
      payload: JSON.stringify({ ...targetFixture.payload, first_name: 'StaffEditedName', scope_summary: 'Custom staff scope' }),
    });

    await migration.down(db);

    const afterDown = await db('email_template_fixtures').where({ id: targetFixture.id }).first();
    expect(afterDown.payload.first_name).toBe('StaffEditedName');
    expect(afterDown.payload.scope_summary).toBe('Custom staff scope');
    if (Object.hasOwn(origFixtures[0].payload || {}, 'price_summary')) {
      expect(afterDown.payload.price_summary).toBe(origFixtures[0].payload.price_summary);
    }
  });

  test('variable-only changes record a marked version and revert cleanly on down()', async () => {
    const tpl = await db('email_templates').where({ template_key: 'estimate.delivery' }).first();
    const ver = await db('email_template_versions').where({ id: tpl.active_version_id }).first();
    const cleanBlocks = migration._private.transformBlocks('estimate.delivery', ver.blocks);
    await db('email_template_versions').where({ id: ver.id }).update({
      blocks: JSON.stringify(cleanBlocks),
      preview_text: 'Review your estimate',
    });

    await migration.up(db);
    const updatedTpl = await db('email_templates').where({ id: tpl.id }).first();
    expect(updatedTpl.active_version_id).not.toBe(ver.id);
    expect(updatedTpl.allowed_variables).not.toContain('price_summary');
    expect(updatedTpl.optional_variables).toContain('scope_summary');

    await migration.down(db);
    const revertedTpl = await db('email_templates').where({ id: tpl.id }).first();
    expect(revertedTpl.active_version_id).toBe(ver.id);
    expect(revertedTpl.allowed_variables).toContain('price_summary');
  });

  test('skipped template (custom text_body) keeps fixtures untouched', async () => {
    const first = seedTemplates.find((s) => s.tpl.template_key === 'estimate.delivery' && s.fixtures.length);
    if (!first) return;
    const tpl = await db('email_templates').where({ template_key: 'estimate.delivery' }).first();
    await db('email_template_versions').where({ id: tpl.active_version_id }).update({ text_body: 'Custom plain text {{price_summary}}' });
    const before = await db('email_template_fixtures').where({ template_id: tpl.id }).orderBy('name');

    await migration.up(db);

    const after = await db('email_template_fixtures').where({ template_id: tpl.id }).orderBy('name');
    expect(after.map((f) => f.payload)).toEqual(before.map((f) => f.payload));
  });
});
