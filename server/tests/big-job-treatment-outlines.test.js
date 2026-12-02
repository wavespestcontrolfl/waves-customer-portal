'use strict';

const {
  DEFAULT_TEMPLATES,
  SEEDED_BORACARE_BODY,
  UPDATED_BORACARE_BODY,
  MIGRATION_NAME,
  AUDIT_ACTION,
  up,
  down,
} = require('../models/migrations/20261202080000_seed_big_job_treatment_outlines');
const {
  assertTreatmentOutlineCopy,
  lockActiveVersionForIssue,
  validateTemplatePayload,
  validateVersionPayload,
  canDisableTemplateSignature,
  renderDocumentTemplate,
  buildCustomerDocumentContext,
} = require('../services/document-template-library');
const { documentRequiresSignature } = require('../services/contracts');
const { customerCopyViolations } = require('../services/service-report/technician-report-copy');

const EXPECTED_KEYS = [
  'treatment_outline.drywood_termite_foam',
  'treatment_outline.termite_trenching',
  'treatment_outline.termite_bait',
  'treatment_outline.pre_slab_termite',
  'treatment_outline.rodent_exclusion',
  'treatment_outline.bed_bug',
];

function extractVars(text) {
  return [...new Set([...String(text || '').matchAll(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g)].map((m) => m[1]))].sort();
}

function makeFakeKnex({ initialTemplates = [], initialVersions = [], hasAuditLog = true } = {}) {
  const state = {
    templates: initialTemplates.map((row) => ({ ...row })),
    versions: initialVersions.map((row) => ({ ...row })),
    auditLogs: [],
  };
  let seq = 1;

  function applyWhere(rows, criteria) {
    return rows.filter((row) => Object.entries(criteria || {}).every(([k, v]) => row[k] === v));
  }

  const knex = (table) => {
    const query = {
      _where: {},
      where(criteria) {
        Object.assign(query._where, criteria);
        return query;
      },
      forUpdate() {
        return query;
      },
      async select() {
        const list = state[table === 'document_templates' ? 'templates' : 'versions'] || [];
        return applyWhere(list, query._where);
      },
      async first() {
        const list = state[table === 'document_templates' ? 'templates' : 'versions'] || [];
        return applyWhere(list, query._where)[0] || null;
      },
      insert(payload) {
        const rows = Array.isArray(payload) ? payload : [payload];
        const inserted = rows.map((row) => {
          const item = { id: `${table}-${seq++}`, ...row };
          if (table === 'document_templates') state.templates.push(item);
          else if (table === 'document_template_versions') state.versions.push(item);
          else if (table === 'audit_log') state.auditLogs.push(item);
          return item;
        });
        return {
          returning: async () => inserted,
        };
      },
      async update(patch) {
        if (table !== 'document_templates') return 0;
        let count = 0;
        for (const row of state.templates) {
          if (Object.entries(query._where).every(([k, v]) => row[k] === v)) {
            Object.assign(row, patch);
            count += 1;
          }
        }
        return count;
      },
      async columnInfo() {
        if (table === 'document_templates') {
          return {
            audience: {},
            default_delivery_channel: {},
            reminder_schedule_days: {},
            expire_after_days: {},
          };
        }
        return {};
      },
      async del() {
        throw new Error(`Unexpected delete on ${table}`);
      },
    };
    return query;
  };

  knex.schema = {
    async hasTable(table) {
      if (table === 'audit_log') return hasAuditLog;
      return table === 'document_templates' || table === 'document_template_versions';
    },
  };
  knex.fn = { now: () => '2026-12-02T08:00:00Z' };
  knex._state = state;
  return knex;
}

describe('big-job treatment outlines migration and content', () => {
  test('seeds exactly the 6 expected view-only treatment outlines', () => {
    const keys = DEFAULT_TEMPLATES.map((t) => t.template_key);
    expect(keys).toEqual(EXPECTED_KEYS);
    expect(new Set(keys).size).toBe(6);
    expect(AUDIT_ACTION.length).toBeLessThanOrEqual(96);
    expect(MIGRATION_NAME).toBe('20261202080000_seed_big_job_treatment_outlines');
  });

  test.each(DEFAULT_TEMPLATES)('$template_key validates, renders cleanly, and passes customer copy checks', (seed) => {
    const tplPayload = validateTemplatePayload({
      templateKey: seed.template_key,
      name: seed.name,
      category: seed.category,
      documentType: seed.document_type,
      status: 'active',
      description: seed.description,
      requiresSignature: seed.requires_signature,
      variables: seed.variables,
      tags: seed.tags,
      defaultDeliveryChannel: seed.default_delivery_channel,
      reminderScheduleDays: seed.reminder_schedule_days,
      expireAfterDays: seed.expire_after_days,
    });
    expect(canDisableTemplateSignature(tplPayload)).toBe(true);
    expect(tplPayload.requires_signature).toBe(false);
    expect(tplPayload.reminder_schedule_days).toEqual([]);

    const versionPayload = validateVersionPayload({
      title: seed.title,
      body: seed.body,
      signerDisclosure: '',
      variables: seed.variables,
      requiredFields: [],
    });
    expect(versionPayload.title).toBe(seed.title);

    const usedVars = [...new Set([...extractVars(seed.title), ...extractVars(seed.body)])].sort();
    expect([...seed.variables].sort()).toEqual(usedVars);
    expect(usedVars).toEqual(['customer.address', 'customer.name']);

    const context = buildCustomerDocumentContext({
      first_name: 'Jordan',
      last_name: 'Example',
      address_line1: '100 Sample Test Ave',
      city: 'Bradenton',
      state: 'FL',
      zip: '34211',
    });
    const rendered = renderDocumentTemplate({
      template: seed,
      version: { id: 'v1', version_number: 1, title: seed.title, body: seed.body },
      context,
    });
    expect(rendered.unresolvedVariables).toEqual([]);
    expect(rendered.body).not.toContain('{{');
    expect(rendered.body).toContain('Jordan Example');
    expect(rendered.body).toContain('100 Sample Test Ave, Bradenton FL 34211');

    expect(
      documentRequiresSignature({
        contract_type: 'document_template',
        requires_signature_snapshot: seed.requires_signature,
      }),
    ).toBe(false);

    expect(customerCopyViolations(rendered.title)).toEqual([]);
    expect(customerCopyViolations(rendered.body)).toEqual([]);
  });

  test('enforces Waves termite, drywood, pre-slab, rodent, and bed bug policy constraints', () => {
    const byKey = Object.fromEntries(DEFAULT_TEMPLATES.map((t) => [t.template_key, t]));

    expect(byKey['treatment_outline.drywood_termite_foam'].body).toMatch(/does not perform tent fumigation/i);
    expect(byKey['treatment_outline.drywood_termite_foam'].body).toMatch(/It does not cover repair of termite or structural damage/i);

    expect(byKey['treatment_outline.termite_bait'].body).toMatch(/monitoring and baiting only/i);
    expect(byKey['treatment_outline.termite_bait'].body).toMatch(/separate written termite retreatment bond/i);

    for (const key of EXPECTED_KEYS.filter((k) => k.includes('termite'))) {
      expect(byKey[key].body).toMatch(/no repair|no damage repair|not cover repair/i);
      expect(byKey[key].body).not.toMatch(/damage repair coverage|repairs? new termite damage/i);
    }

    expect(byKey['treatment_outline.pre_slab_termite'].body).toContain('5E-14.106');
    expect(byKey['treatment_outline.pre_slab_termite'].body).toContain('5E-14.105');
    expect(byKey['treatment_outline.pre_slab_termite'].body).toContain('482.226(5)');
    expect(byKey['treatment_outline.pre_slab_termite'].body).toContain('FDACS-13692');

    expect(byKey['treatment_outline.rodent_exclusion'].body).toMatch(/up to 8 attic snap traps/i);
    expect(byKey['treatment_outline.rodent_exclusion'].body).toMatch(/when you report a catch, sound, or odor/i);
    expect(byKey['treatment_outline.rodent_exclusion'].body).toMatch(/separate renewable rodent exclusion agreement/i);
    expect(byKey['treatment_outline.rodent_exclusion'].body).toMatch(/complete both trapping and exclusion/i);
    expect(byKey['treatment_outline.rodent_exclusion'].body).toMatch(/up to 4 callback visits within 12 months/i);

    expect(byKey['treatment_outline.bed_bug'].body).toContain('Bed Bug Prep Guide');
    expect(byKey['treatment_outline.bed_bug'].body).toContain('Bed Bug Heat Prep Guide');
    expect(byKey['treatment_outline.bed_bug'].body).toMatch(/first follow-up/i);
    expect(byKey['treatment_outline.bed_bug'].body).toMatch(/purchased (?:treatment )?package and activity severity/i);
    expect(byKey['treatment_outline.bed_bug'].body).toMatch(/technician.?s on-site clearance/i);
  });

  test('up() inserts 6 templates with audit logs, stays idempotent on rerun, and down() is a no-op', async () => {
    const knex = makeFakeKnex();

    await up(knex);
    expect(knex._state.templates).toHaveLength(6);
    expect(knex._state.versions).toHaveLength(6);
    expect(knex._state.auditLogs).toHaveLength(6);
    for (const template of knex._state.templates) {
      expect(template.active_version_id).toBeTruthy();
      expect(template.requires_signature).toBe(false);
    }
    for (const log of knex._state.auditLogs) {
      expect(log.action).toBe(AUDIT_ACTION);
      expect(log.resource_type).toBe('document_template');
      expect(log.metadata.template_key).toMatch(/^treatment_outline\./);
    }

    // Simulate admin editing a template and verify re-running up() does not overwrite it or log duplicates.
    knex._state.templates[0].name = 'Custom Admin Title';
    await up(knex);
    expect(knex._state.templates).toHaveLength(6);
    expect(knex._state.versions).toHaveLength(6);
    expect(knex._state.auditLogs).toHaveLength(6);
    expect(knex._state.templates[0].name).toBe('Custom Admin Title');

    await down(knex);
    expect(knex._state.templates).toHaveLength(6);
    expect(knex._state.versions).toHaveLength(6);
  });

  test('enforces customerCopyViolations when rendering or validating edited outlines without false-positive on address', () => {
    const template = DEFAULT_TEMPLATES[0];
    expect(() => assertTreatmentOutlineCopy(template, {
      title: template.title,
      body: 'Provide safe access and wait 30 minutes before re-entry.',
    })).toThrow(/prohibited customer copy/i);

    let err;
    try {
      renderDocumentTemplate({
        template,
        version: {
          id: 'v2',
          version_number: 2,
          title: template.title,
          body: 'Guaranteed elimination for {{customer.name}}.',
        },
        context: buildCustomerDocumentContext({ first_name: 'Jordan', last_name: 'Example' }),
      });
    } catch (caught) {
      err = caught;
    }
    expect(err).toBeDefined();
    expect(err.status).toBe(400);
    expect(err.violations.length).toBeGreaterThan(0);

    const rendered = renderDocumentTemplate({
      template,
      version: { id: 'v1', version_number: 1, title: template.title, body: template.body },
      context: buildCustomerDocumentContext({
        first_name: 'Jordan',
        last_name: 'Example',
        address_line1: '100 Safe Harbor Ln',
        city: 'Bradenton',
        state: 'FL',
        zip: '34211',
      }),
    });
    expect(rendered.body).toContain('100 Safe Harbor Ln');

    // Merge values from staff (such as service.notes) are also screened.
    expect(() => renderDocumentTemplate({
      template,
      version: {
        id: 'v3',
        version_number: 3,
        title: template.title,
        body: 'Prepared for {{customer.name}} at {{customer.address}}. Notes: {{service.notes}}',
      },
      context: buildCustomerDocumentContext({
        first_name: 'Jordan',
        last_name: 'Example',
        address_line1: '100 Safe Harbor Ln',
        city: 'Bradenton',
        state: 'FL',
        zip: '34211',
      }, {
        service: { notes: 'Safe to enter after 30 minutes; gate code is 4417.' },
      }),
    })).toThrow(/prohibited customer copy/i);

    // Signer disclosures and propertyAddress access codes are also screened.
    expect(() => renderDocumentTemplate({
      template: { ...template, requires_signature: true },
      version: {
        id: 'v4',
        version_number: 4,
        title: template.title,
        body: template.body,
        signer_disclosure: 'This treatment is guaranteed safe to enter.',
      },
      context: buildCustomerDocumentContext({ first_name: 'Jordan', last_name: 'Example', address_line1: '100 Safe Harbor Ln' }),
    })).toThrow(/prohibited customer copy/i);

    let codeErr;
    try {
      renderDocumentTemplate({
        template,
        version: { id: 'v1', version_number: 1, title: template.title, body: template.body },
        context: buildCustomerDocumentContext({
          first_name: 'Jordan',
          last_name: 'Example',
          address_line1: '100 Test Way (gate code 4417)',
          city: 'Bradenton',
          state: 'FL',
          zip: '34211',
        }),
      });
    } catch (caught) {
      codeErr = caught;
    }
    expect(codeErr).toBeDefined();
    expect(codeErr.status).toBe(400);
    expect(codeErr.violations).toEqual(['access_code']);
  });

  test('upgrades untouched seeded Bora-Care outline to remove safe-access wording while preserving admin edits', async () => {
    const knexUntouched = makeFakeKnex({
      initialTemplates: [
        {
          id: 'bora-tpl',
          template_key: 'treatment_outline.bora_care',
          category: 'treatment_outline',
          document_type: 'treatment_outline',
          active_version_id: 'bora-v1',
        },
      ],
      initialVersions: [
        {
          id: 'bora-v1',
          template_id: 'bora-tpl',
          version_number: 1,
          title: 'Bora-Care Wood Treatment — Treatment Outline',
          body: SEEDED_BORACARE_BODY,
          signer_disclosure: null,
          variables: JSON.stringify(['customer.name', 'customer.address', 'service.date']),
          required_fields: JSON.stringify([]),
        },
      ],
    });

    await up(knexUntouched);
    expect(knexUntouched._state.versions.filter((v) => v.template_id === 'bora-tpl')).toHaveLength(2);
    const updatedTpl = knexUntouched._state.templates.find((t) => t.id === 'bora-tpl');
    const v2 = knexUntouched._state.versions.find((v) => v.id === updatedTpl.active_version_id);
    expect(v2.version_number).toBe(2);
    expect(v2.body).toBe(UPDATED_BORACARE_BODY);
    expect(customerCopyViolations(v2.body)).toEqual([]);

    const knexEdited = makeFakeKnex({
      initialTemplates: [
        {
          id: 'bora-tpl',
          template_key: 'treatment_outline.bora_care',
          category: 'treatment_outline',
          document_type: 'treatment_outline',
          active_version_id: 'bora-v1',
        },
      ],
      initialVersions: [
        {
          id: 'bora-v1',
          template_id: 'bora-tpl',
          version_number: 1,
          title: 'Bora-Care Wood Treatment — Treatment Outline',
          body: `${SEEDED_BORACARE_BODY}\n`,
          signer_disclosure: null,
          variables: JSON.stringify(['customer.name', 'customer.address', 'service.date']),
          required_fields: JSON.stringify([]),
        },
      ],
    });

    await up(knexEdited);
    expect(knexEdited._state.versions.filter((v) => v.template_id === 'bora-tpl')).toHaveLength(1);
    expect(knexEdited._state.auditLogs.filter((a) => a.resource_id === 'bora-tpl')).toHaveLength(0);
  });

  test('lockActiveVersionForIssue returns 409 when category or document_type changed concurrently under the lock', async () => {
    const fakeTrx = (liveRow) => () => {
      const q = {
        where: () => q,
        forUpdate: () => q,
        first: async () => liveRow,
      };
      return q;
    };

    const loaded = {
      template: { id: 'tpl-1', category: 'service_agreement', document_type: 'service_agreement' },
      activeVersion: { id: 'ver-1' },
    };

    await expect(lockActiveVersionForIssue(fakeTrx({
      active_version_id: 'ver-1',
      status: 'active',
      template_key: 'service_agreement.custom',
      category: 'treatment_outline',
      document_type: 'treatment_outline',
    }), loaded)).rejects.toMatchObject({ status: 409, code: 'DOCUMENT_TEMPLATE_CHANGED' });

    await expect(lockActiveVersionForIssue(fakeTrx({
      active_version_id: 'ver-1',
      status: 'active',
      template_key: 'service_agreement.custom',
      category: 'service_agreement',
      document_type: 'service_agreement',
    }), loaded)).resolves.toMatchObject({ active_version_id: 'ver-1' });
  });
});
