jest.mock('../models/db', () => jest.fn());
jest.mock('../services/sendgrid-mail', () => ({
  newsletterGroupId: jest.fn(() => 101),
  serviceGroupId: jest.fn(() => 202),
}));

const fs = require('fs');
const path = require('path');
const EmailTemplates = require('../services/email-template-library');
const seed = require('../models/migrations/20261129220000_seed_referral_friend_credit_email');

const KEY = 'referral.referee_credit_earned';
const [definition] = seed.__private.EMAIL_TEMPLATES;

function render(payload = seed.__private.PREVIEW_PAYLOAD) {
  return EmailTemplates.renderTemplate({
    template: { id: 'tmpl-referee-credit', template_key: KEY },
    version: {
      id: 'ver-referee-credit',
      subject: definition.subject,
      preview_text: definition.preview,
      blocks: definition.blocks,
      text_body: '',
    },
    payload,
  });
}

function fakeKnex({ tables = ['email_templates', 'email_template_versions', 'email_template_fixtures', 'email_preference_groups', 'audit_log'] } = {}) {
  const store = { email_templates: [], email_template_versions: [], email_template_fixtures: [], email_preference_groups: [], audit_log: [] };
  let seq = 0;
  const knex = (table) => {
    let filter = () => true;
    const rows = () => store[table].filter(filter);
    const q = {
      where(cond) { filter = (r) => Object.entries(cond).every(([k, v]) => r[k] === v); return q; },
      first: async () => rows()[0],
      max() { return { first: async () => ({ max: rows().reduce((m, r) => Math.max(m, r.version_number), 0) || null }) }; },
      insert(row) {
        const saved = { id: `${table}-${seq += 1}`, ...row };
        store[table].push(saved);
        const done = Promise.resolve([saved]);
        done.returning = async () => [saved];
        return done;
      },
      update: async (patch) => { rows().forEach((r) => Object.assign(r, patch)); return 1; },
      del: async () => { throw new Error(`${table}: a seed never deletes`); },
    };
    return q;
  };
  knex.schema = { hasTable: async (name) => tables.includes(name) };
  knex.store = store;
  return knex;
}

describe('referral friend credit email seed (GATE_REFERRAL_CREDIT_NOTICES)', () => {
  test('renders owner-approved words cleanly with zero missing variables', () => {
    expect(definition.key).toBe(KEY);
    expect(definition.subject).toBe('Your Waves referral credit is ready');
    expect(definition.preview).toBe('{{credit_line}}');

    const rendered = render();
    expect(rendered.text).toContain('Hi Jordan,');
    expect(rendered.text).toContain('Your $25 referral credit is in your Waves account. To use it, turn on "Apply my credit to invoices automatically" in the Waves app Billing tab.');
    expect(rendered.text).toContain('https://portal.wavespestcontrol.com/?tab=billing');
    expect(rendered.text).toContain('Thank you for choosing Waves. — The Waves Team');
    expect(rendered.text).not.toMatch(/\{\{|\}\}/);
    expect(rendered.validation.ok).toBe(true);
    expect(rendered.missingPayload).toEqual([]);
  });

  test('seeds one active service_operational template idempotently with fixture and audit event', async () => {
    const knex = fakeKnex();
    await seed.up(knex);
    const snapshot = JSON.stringify(knex.store);
    await seed.up(knex);
    expect(JSON.stringify(knex.store)).toBe(snapshot);

    const [template] = knex.store.email_templates;
    const [version] = knex.store.email_template_versions;
    expect(template).toMatchObject({
      template_key: KEY,
      status: 'active',
      active_version_id: version.id,
      mode: 'service',
      purpose: 'referral',
      send_stream: 'service_operational',
      suppression_group_key: 'service_operational',
    });
    expect(JSON.parse(template.required_variables)).toEqual(['first_name', 'credit_line']);
    expect(knex.store.email_template_fixtures).toHaveLength(1);
    expect(knex.store.audit_log).toHaveLength(1);
    expect(knex.store.audit_log[0].action).toBe('email_template.seeded');
    expect(knex.store.audit_log[0].action.length).toBeLessThanOrEqual(96);
    expect(knex.store.email_preference_groups).toHaveLength(1);
  });

  test('leaves operator-edited templates untouched, handles missing tables, and down() is a safe no-op', async () => {
    const edited = fakeKnex();
    edited.store.email_templates.push({ id: 't-edited', template_key: KEY, active_version_id: 'v-edited' });
    await seed.up(edited);
    expect(edited.store.email_templates[0].active_version_id).toBe('v-edited');
    expect(edited.store.email_template_versions).toHaveLength(0);

    const bare = fakeKnex({ tables: [] });
    await expect(seed.up(bare)).resolves.toBeUndefined();
    expect(bare.store.email_templates).toHaveLength(0);

    const seeded = fakeKnex();
    await seed.up(seeded);
    await expect(seed.down(seeded)).resolves.toBeUndefined();
    expect(seeded.store.email_templates).toHaveLength(1);
  });

  test('migration file name stays within 57 characters', () => {
    const names = fs.readdirSync(path.join(__dirname, '..', 'models', 'migrations'))
      .filter((n) => /seed_referral_friend_credit_email/.test(n));
    expect(names).toHaveLength(1);
    expect(names[0].length).toBeLessThanOrEqual(57);
  });
});
