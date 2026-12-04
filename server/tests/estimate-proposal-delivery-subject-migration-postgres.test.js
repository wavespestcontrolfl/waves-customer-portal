// Opt-in PostgreSQL regression. Every write stays inside a disposable schema.
//
// 20261201020000 publishes ONE new active version of estimate.proposal_delivery
// updating the subject from "Your pest control proposal from Waves" to
// "Your service proposal from Waves" (owner approved 2026-11-30, "wording ok").
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const knex = require('knex');
const { randomUUID } = require('node:crypto');

jest.setTimeout(90000);

const connection = process.env.APP_TEST_DATABASE_URL;
const postgres = connection ? describe : describe.skip;
const schema = `proposal_delivery_subj_${randomUUID().replaceAll('-', '')}`;
const copyMigration = require('../models/migrations/20261024140000_estimate_proposal_delivery_copy');
const migration = require('../models/migrations/20261201020000_estimate_proposal_delivery_subject');

const { KEY, MARKER, OLD_SUBJECT, NEW_SUBJECT } = migration._private;
const { NEW: PRIOR_COPY, NEXT_STEP } = copyMigration._private;

const PAYLOAD = {
  first_name: 'Taylor',
  estimate_url: 'https://example.test/estimate/sample',
  service_summary: 'Commercial lawn care',
  property_address: '100 Example Rd, Sample City, FL 34200',
  price_summary: '$1,450/mo',
  next_step_summary: NEXT_STEP,
};

let admin;
let db;
let library;
let publicTemplate;

async function seedTemplate({ subject = OLD_SUBJECT, preview = PRIOR_COPY.preview, blocks = PRIOR_COPY.blocks, textBody = null } = {}) {
  const templateId = randomUUID();
  const versionId = randomUUID();
  const { id: _i, active_version_id: _a, ...cols } = publicTemplate;
  for (const col of ['allowed_variables', 'optional_variables', 'required_variables']) cols[col] = JSON.stringify(cols[col] ?? []);
  await db('email_templates').insert({ ...cols, id: templateId, active_version_id: null, default_cta_label: PRIOR_COPY.ctaLabel });
  await db('email_template_versions').insert({
    id: versionId,
    template_id: templateId,
    version_number: 2,
    status: 'active',
    subject,
    preview_text: preview,
    blocks: JSON.stringify(blocks),
    text_body: textBody,
    published_at: new Date(),
  });
  await db('email_templates').where({ id: templateId }).update({ active_version_id: versionId });
  return { templateId, versionId };
}

const activeOf = async () => {
  const template = await db('email_templates').where({ template_key: KEY }).first();
  const version = await db('email_template_versions').where({ id: template.active_version_id }).first();
  return { template, version };
};

async function clearSchema() {
  await db('email_template_fixtures').del();
  await db('email_template_versions').del();
  await db('email_templates').del();
  await db('audit_log').del();
}

describe('estimate proposal delivery subject migration (pure)', () => {
  test('uses the owner-approved service-neutral subject and fits audit_log.action varchar(96)', () => {
    expect(KEY).toBe('estimate.proposal_delivery');
    expect(OLD_SUBJECT).toBe('Your pest control proposal from Waves');
    expect(NEW_SUBJECT).toBe('Your service proposal from Waves');
    expect(`${MARKER}:publish`.length).toBeLessThanOrEqual(96);
  });
});

postgres('estimate proposal delivery subject migration (PostgreSQL)', () => {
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
    library = jest.requireActual('../services/email-template-library');
    publicTemplate = await admin('email_templates').where({ template_key: KEY }).first();
    if (!publicTemplate) throw new Error(`Template ${KEY} is not in the migrated public schema`);
    const noPrice = (await admin('email_template_versions').where({ template_id: publicTemplate.id }))
      .find((v) => v.validation_snapshot?.source === 'migration:20261204033000');
    if (noPrice?.validation_snapshot) {
      publicTemplate = {
        ...publicTemplate,
        allowed_variables: noPrice.validation_snapshot.prior_allowed ?? publicTemplate.allowed_variables,
        optional_variables: noPrice.validation_snapshot.prior_optional ?? publicTemplate.optional_variables,
        required_variables: noPrice.validation_snapshot.prior_required ?? publicTemplate.required_variables,
      };
    }
  }, 60000);

  afterAll(async () => {
    await db?.destroy();
    if (admin) {
      await admin.schema.dropSchemaIfExists(schema, true);
      await admin.destroy();
    }
  });

  beforeEach(async () => { await clearSchema(); jest.restoreAllMocks(); });

  test('publishes one new active version with the service-neutral subject and carries blocks and preview verbatim', async () => {
    const { templateId } = await seedTemplate();
    await migration.up(db);

    const { template, version } = await activeOf();
    const versions = await db('email_template_versions').where({ template_id: templateId }).orderBy('version_number');
    expect(versions).toHaveLength(2);
    expect(versions[0]).toMatchObject({ version_number: 2, status: 'archived', subject: OLD_SUBJECT });
    expect(versions[1]).toMatchObject({ id: version.id, version_number: 3, status: 'active', subject: NEW_SUBJECT });
    expect(template.active_version_id).toBe(version.id);
    expect(version.preview_text).toBe(PRIOR_COPY.preview);
    expect(version.blocks).toEqual(PRIOR_COPY.blocks);
    expect(version.text_body).toBeNull();
    expect(version.validation_snapshot).toMatchObject({ ok: true, source: MARKER, supersedes_version: 2 });
    expect(library.validationFor(template, version).ok).toBe(true);
    expect(await db('audit_log').where({ action: `${MARKER}:publish` })).toHaveLength(1);

    const rendered = library.renderTemplate({ template, version, payload: PAYLOAD });
    expect(rendered.subject).toBe('Your service proposal from Waves');
    expect(rendered.html).toContain('Commercial lawn care');
  });

  test('is idempotent when re-run after publishing', async () => {
    const { templateId } = await seedTemplate();
    await migration.up(db);
    await migration.up(db);

    const versions = await db('email_template_versions').where({ template_id: templateId }).orderBy('version_number');
    expect(versions).toHaveLength(2);
    expect(versions[1]).toMatchObject({ status: 'active', subject: NEW_SUBJECT });
  });

  test('leaves an admin-edited subject untouched and logs a warning', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const { templateId } = await seedTemplate({ subject: 'Custom HOA proposal from Waves' });
    await migration.up(db);

    const versions = await db('email_template_versions').where({ template_id: templateId }).orderBy('version_number');
    expect(versions).toHaveLength(1);
    expect(versions[0]).toMatchObject({ status: 'active', subject: 'Custom HOA proposal from Waves' });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('active subject was edited by an admin'));
  });

  test('preserves a custom plain-text body verbatim when updating only the subject', async () => {
    await seedTemplate({ textBody: 'Custom plain text proposal body.' });
    await migration.up(db);

    const { version } = await activeOf();
    expect(version.subject).toBe(NEW_SUBJECT);
    expect(version.text_body).toBe('Custom plain text proposal body.');
  });
});
