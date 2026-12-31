// 20261219024000_service_agreements_service_documentation_line (owner 2026-12-18, "ok option 1"):
// replaces the legacy Visit recap line on residential_pest and splices the owner-approved
// Service documentation paragraph after Customer responsibilities on all 7 customer service
// agreements as a new active version each, leaving older versions and FDACS builder termite
// templates untouched. First block is pure; second runs against PostgreSQL inside a rolled-back
// transaction (skips without DATABASE_URL; CI runs it).
const SKIP = !process.env.DATABASE_URL;

const knexLib = require('knex');
const migration = require('../models/migrations/20261219024000_service_agreements_service_documentation_line');

const DOC_LINE = 'Service documentation: Your technician may take photographs, record short silent exterior video clips of the work, and dictate solo closeout notes (never recording customer conversations) for your visit recap and service record.';
const OLD_RECAP = 'Visit recap: your technician may record short video clips of the work for your visit recap.';

describe('service documentation line and splice (pure)', () => {
  test('line and explicit 7 customer templates are pinned verbatim; FDACS builder templates excluded', () => {
    expect(migration.SERVICE_DOCUMENTATION_LINE).toBe(DOC_LINE);
    expect(migration.OLD_RECAP_CLIPS_LINE).toBe(OLD_RECAP);
    expect(migration.TARGET_KEYS).toEqual([
      'service_agreement.bora_care',
      'service_agreement.commercial_pest',
      'service_agreement.lawn_ornamental',
      'service_agreement.residential_pest',
      'service_agreement.rodent_exclusion_guarantee',
      'service_agreement.termite_bond_repair',
      'service_agreement.termite_bond_retreatment',
    ]);
    expect(migration.TARGET_KEYS).not.toContain('service_agreement.termite_new_construction_warranty');
    expect(migration.TARGET_KEYS).not.toContain('service_agreement.termite_annual_protection');
  });

  test('replaces exact legacy Visit recap line in place on residential_pest', () => {
    const body = `Heading\n\nCustomer responsibilities: provide access.\n\n${OLD_RECAP}\n\nCancellation: anytime.`;
    const res = migration.spliceServiceDocumentationLine(body);
    expect(res).toEqual({
      body: `Heading\n\nCustomer responsibilities: provide access.\n\n${DOC_LINE}\n\nCancellation: anytime.`,
      changed: true,
      reason: 'replaced_recap',
    });
    expect(res.body).not.toContain('Visit recap:');
  });

  test('refuses to leave conflicting clauses when Visit recap or Service documentation was customized', () => {
    const customRecap = 'Customer responsibilities: access.\n\nVisit recap: custom admin video text.\n\nTail.';
    expect(migration.spliceServiceDocumentationLine(customRecap)).toEqual({
      body: customRecap,
      changed: false,
      reason: 'custom_visit_recap_present',
    });

    const customDoc = 'Customer responsibilities: access.\n\nService documentation: No photographs or video permitted.\n\nTail.';
    expect(migration.spliceServiceDocumentationLine(customDoc)).toEqual({
      body: customDoc,
      changed: false,
      reason: 'custom_service_documentation_present',
    });

    const indentedDoc = 'Customer responsibilities: access.\n\n  SERVICE DOCUMENTATION: No photos are permitted.\n\nTail.';
    expect(migration.spliceServiceDocumentationLine(indentedDoc)).toEqual({
      body: indentedDoc,
      changed: false,
      reason: 'custom_service_documentation_present',
    });

    const indentedRecap = 'Customer responsibilities: access.\n\n  VISIT RECAP: Custom admin wording.\n\nTail.';
    expect(migration.spliceServiceDocumentationLine(indentedRecap)).toEqual({
      body: indentedRecap,
      changed: false,
      reason: 'custom_visit_recap_present',
    });

    const boldDoc = 'Customer responsibilities: access.\n\n**Service documentation: No video permitted.**\n\nTail.';
    expect(migration.spliceServiceDocumentationLine(boldDoc)).toEqual({
      body: boldDoc,
      changed: false,
      reason: 'custom_service_documentation_present',
    });

    const bulletDoc = 'Customer responsibilities: access.\n- **Service documentation:** No photos.\n\nTail.';
    expect(migration.spliceServiceDocumentationLine(bulletDoc)).toEqual({
      body: bulletDoc,
      changed: false,
      reason: 'custom_service_documentation_present',
    });

    const singleNewlineRecap = 'Customer responsibilities: access.\nVisit recap: No video.\n\nTail.';
    expect(migration.spliceServiceDocumentationLine(singleNewlineRecap)).toEqual({
      body: singleNewlineRecap,
      changed: false,
      reason: 'custom_visit_recap_present',
    });

    const spacedColonDoc = 'Customer responsibilities: access.\n\nService documentation : No video.\n\nTail.';
    expect(migration.spliceServiceDocumentationLine(spacedColonDoc)).toEqual({
      body: spacedColonDoc,
      changed: false,
      reason: 'custom_service_documentation_present',
    });

    const standaloneHeadingDoc = 'Customer responsibilities: access.\n\n## Service documentation\nNo video.\n\nTail.';
    expect(migration.spliceServiceDocumentationLine(standaloneHeadingDoc)).toEqual({
      body: standaloneHeadingDoc,
      changed: false,
      reason: 'custom_service_documentation_present',
    });

    const enDashDoc = 'Customer responsibilities: access.\n\nService documentation – No video permitted.\n\nTail.';
    expect(migration.spliceServiceDocumentationLine(enDashDoc)).toEqual({
      body: enDashDoc,
      changed: false,
      reason: 'custom_service_documentation_present',
    });

    const emDashRecap = 'Customer responsibilities: access.\n\nVisit recap—No photographs permitted.\n\nTail.';
    expect(migration.spliceServiceDocumentationLine(emDashRecap)).toEqual({
      body: emDashRecap,
      changed: false,
      reason: 'custom_visit_recap_present',
    });

    const multilineRecap = `Customer responsibilities: access.\n\n${OLD_RECAP}\nNo video inside.\n\nTail.`;
    expect(migration.spliceServiceDocumentationLine(multilineRecap)).toEqual({
      body: multilineRecap,
      changed: false,
      reason: 'custom_visit_recap_present',
    });

    const multilineAnchor = 'Intro.\n\nCustomer responsibilities:\n- Provide access.\n- Keep pets inside.\n\nTail.';
    expect(migration.spliceServiceDocumentationLine(multilineAnchor)).toEqual({
      body: `Intro.\n\nCustomer responsibilities:\n- Provide access.\n- Keep pets inside.\n\n${DOC_LINE}\n\nTail.`,
      changed: true,
      reason: 'spliced',
    });
  });

  test('splices after Customer responsibilities on middle, trailing, commercial, and CRLF bodies', () => {
    const commercial = 'Customer responsibilities: keep areas accessible.\n\nService standards: with service documentation available for audit needs.\n\nElectronic signature: x.';
    const cRes = migration.spliceServiceDocumentationLine(commercial);
    expect(cRes.changed).toBe(true);
    expect(cRes.reason).toBe('spliced');
    expect(cRes.body).toBe(`Customer responsibilities: keep areas accessible.\n\n${DOC_LINE}\n\nService standards: with service documentation available for audit needs.\n\nElectronic signature: x.`);

    const trailing = 'Intro.\n\nCustomer responsibilities: provide safe access.';
    expect(migration.spliceServiceDocumentationLine(trailing).body)
      .toBe(`Intro.\n\nCustomer responsibilities: provide safe access.\n\n${DOC_LINE}`);

    const crlf = 'Intro.\r\n\r\nCustomer responsibilities: access.\r\n\r\nElectronic signature: x.';
    expect(migration.spliceServiceDocumentationLine(crlf).body)
      .toBe(`Intro.\r\n\r\nCustomer responsibilities: access.\r\n\r\n${DOC_LINE}\r\n\r\nElectronic signature: x.`);
  });

  test('is idempotent and skips missing or duplicate Customer responsibilities anchors', () => {
    const once = migration.spliceServiceDocumentationLine('Customer responsibilities: access.\n\nTail.');
    expect(migration.spliceServiceDocumentationLine(once.body)).toEqual({
      body: once.body,
      changed: false,
      reason: 'already_present',
    });
    expect(migration.spliceServiceDocumentationLine('No anchor paragraph.')).toMatchObject({
      changed: false,
      reason: 'anchor_missing',
    });
    expect(migration.spliceServiceDocumentationLine('Customer responsibilities: a.\n\nCustomer responsibilities: b.')).toMatchObject({
      changed: false,
      reason: 'ambiguous_anchor',
    });
  });
});

const describeDb = SKIP ? describe.skip : describe;

describeDb('service documentation line migration (PostgreSQL, rolled back)', () => {
  let database;
  let trx;
  beforeAll(() => {
    database = knexLib({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } });
  });
  beforeEach(async () => {
    trx = await database.transaction();
    await restorePreMigrationState();
  });
  afterEach(async () => { await trx.rollback(); });
  afterAll(async () => { if (database) await database.destroy(); });

  async function activeOf(key) {
    const template = await trx('document_templates').where({ template_key: key }).first();
    if (!template) return { template: null, active: null };
    const active = await trx('document_template_versions').where({ id: template.active_version_id }).first();
    return { template, active };
  }

  // CI migrates all files first: restore each of the 7 target templates to its exact pre-migration text.
  async function restorePreMigrationState() {
    for (const key of migration.TARGET_KEYS) {
      const { template } = await activeOf(key);
      // The bond was reworded later with the sentence under its own heading: start from the last version that has the line.
      const active = template && await trx('document_template_versions').where({ template_id: template.id })
        .where('body', 'like', `%${DOC_LINE}%`).orderBy('version_number', 'desc').first();
      if (!active) continue;
      const priorBody = key === 'service_agreement.residential_pest'
        ? active.body.replace(DOC_LINE, OLD_RECAP)
        : active.body.replace(`\n\n${DOC_LINE}`, '');
      const top = await trx('document_template_versions').where({ template_id: template.id }).max('version_number as max').first();
      const [prior] = await trx('document_template_versions').insert({
        template_id: template.id,
        version_number: Number(top.max) + 1,
        title: active.title,
        body: priorBody,
        signer_disclosure: active.signer_disclosure,
        variables: JSON.stringify(typeof active.variables === 'string' ? JSON.parse(active.variables) : (active.variables ?? [])),
        required_fields: JSON.stringify(active.required_fields ?? ['initials', 'signedName']),
        created_by: null,
        published_at: trx.fn.now(),
      }).returning('*');
      await trx('document_templates').where({ id: template.id }).update({ active_version_id: prior.id });
    }
  }

  test('updates all 7 agreements as new active versions, keeps old versions, and is idempotent', async () => {
    const beforeMap = {};
    for (const key of migration.TARGET_KEYS) beforeMap[key] = await activeOf(key);

    await migration.up(trx);

    for (const key of migration.TARGET_KEYS) {
      const before = beforeMap[key];
      if (!before.active) continue;
      const after = await activeOf(key);
      expect(after.active.id).not.toBe(before.active.id);
      expect(after.active.body).toContain(DOC_LINE);
      expect(after.active.body.split(DOC_LINE).length - 1).toBe(1);
      expect(after.active.body).not.toContain(OLD_RECAP);
      const oldRow = await trx('document_template_versions').where({ id: before.active.id }).first();
      expect(oldRow.body).toBe(before.active.body);
    }

    const beforeCounts = {};
    for (const key of migration.TARGET_KEYS) {
      const { template } = await activeOf(key);
      if (!template) continue;
      const row = await trx('document_template_versions').where({ template_id: template.id }).count('* as n').first();
      beforeCounts[key] = Number(row.n);
    }

    await migration.up(trx);

    for (const key of migration.TARGET_KEYS) {
      const { template } = await activeOf(key);
      if (!template) continue;
      const row = await trx('document_template_versions').where({ template_id: template.id }).count('* as n').first();
      expect(Number(row.n)).toBe(beforeCounts[key]);
    }
  });
});
