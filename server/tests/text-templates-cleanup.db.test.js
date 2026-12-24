/**
 * Text template cleanup (migration 20261224010000) and the "Needs fixing" read behind Messages > Templates > Text.
 * Real PostgreSQL: the migration runs inside a transaction that is always rolled back. Synthetic data only.
 */
const fs = require('fs');
const path = require('path');
const express = require('express');
const knexFactory = require('knex');

let mockDb;
jest.mock('../models/db', () => new Proxy(function db() {}, {
  apply: (_target, _self, args) => mockDb(...args),
  get: (_target, key) => (typeof mockDb[key] === 'function' ? mockDb[key].bind(mockDb) : mockDb[key]),
}));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../middleware/admin-auth', () => {
  const pass = (_req, _res, next) => next();
  return { adminAuthenticate: pass, requireTechOrAdmin: pass, requireAdmin: pass };
});

const migration = require('../models/migrations/20261224010000_text_templates_cleanup');
const router = require('../routes/admin-sms-templates');

const { REMOVED_KEYS, groupFor } = migration._test;

// CI's DB-gated step selects suites by this exact line (.github/workflows/tests.yml).
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
jest.setTimeout(30000);

describe('what the cleanup removes and where the rest goes', () => {
  // A missing row reads as ACTIVE (isTemplateActive), so removing a key a sender still names would switch a text on.
  test('no server code outside history lists names a removed template', () => {
    const HISTORY = new Set(['services/reply-training-capture.js', 'services/tech-visit-texts.js']);
    const root = path.join(__dirname, '..');
    const files = ['services', 'routes', 'config', 'utils'].flatMap((dir) => fs.readdirSync(path.join(root, dir), { recursive: true })
      .filter((name) => name.endsWith('.js')).map((name) => path.join(dir, name)));
    const named = files.filter((file) => !HISTORY.has(file)).flatMap((file) => {
      const source = fs.readFileSync(path.join(root, file), 'utf8');
      return REMOVED_KEYS.filter((key) => source.includes(`'${key}'`) || source.includes(`"${key}"`) || source.includes(`\`${key}\``))
        .map((key) => `${file}: ${key}`);
    });
    expect(named).toEqual([]);
  });

  test.each([
    ['missed_call_text_back', 'service', 'leads'],
    ['rain_out_moved_v4', 'service', 'appointments'],
    ['lawn_watering_instruction', 'service', 'visits'],
    ['service_complete_paid_receipt', 'billing', 'visits'],
    ['ach_retry_notice', 'autopay', 'billing'],
    ['upsell_add_service', 'retention', 'marketing'],
    ['renewal_reminder', 'retention', 'plans'],
    ['reminder_note', 'custom', 'custom'],
    ['waveguard_upsell', 'system', 'system'],
  ])('%s moves from %s to %s', (template_key, category, group) => {
    expect(groupFor({ template_key, category })).toBe(group);
  });
});

postgres('on a real database', () => {
  let knex;
  let trx;
  beforeAll(() => { knex = knexFactory({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } }); });
  afterAll(async () => { await knex.destroy(); });
  beforeEach(async () => { trx = await knex.transaction(); mockDb = trx; });
  afterEach(async () => { await trx.rollback(); });

  const seed = async (template_key, extra = {}) => {
    await trx('sms_templates').where({ template_key }).del();
    await trx('sms_templates').insert({ template_key, name: template_key, category: 'billing', body: 'Synthetic {first_name}',
      variables: JSON.stringify(['first_name']), is_active: true, ...extra });
  };

  test('removes unused templates with their variants, regroups the rest, and down() restores both', async () => {
    await seed('late_payment_7d', { category: 'late-payments', body: 'Office wording {first_name}', is_active: false });
    await trx('sms_template_variants').insert({ template_key: 'late_payment_7d', variant_key: 'b', body: 'Variant wording' });
    await seed('invoice_sent', { category: 'invoices' });
    const before = await trx('sms_templates').where({ template_key: 'late_payment_7d' }).first();
    const edited = (await trx('sms_templates').where({ template_key: 'invoice_sent' }).first()).updated_at;

    await migration.up(trx);
    await migration.up(trx);
    expect(await trx('sms_templates').whereIn('template_key', REMOVED_KEYS)).toEqual([]);
    expect(await trx('sms_template_variants').where({ template_key: 'late_payment_7d' })).toEqual([]);
    expect(await trx('sms_templates').where({ template_key: 'invoice_sent' }).first()).toMatchObject({ category: 'billing', updated_at: edited });

    await migration.down(trx);
    expect(await trx('sms_templates').where({ template_key: 'late_payment_7d' }).first()).toEqual(before);
    expect(await trx('sms_template_variants').where({ template_key: 'late_payment_7d' })).toMatchObject([{ variant_key: 'b', body: 'Variant wording' }]);
    expect(await trx('sms_templates').where({ template_key: 'invoice_sent' }).first()).toMatchObject({ category: 'invoices' });
  });

  test('GET /issues lists each real, recent, unanswered failure once', async () => {
    const day = 24 * 60 * 60 * 1000;
    const ago = (days) => new Date(Date.now() - days * day);
    const fail = (template_key, days, event_type = 'unresolved_placeholders') => trx('audit_log').insert({
      actor_type: 'system', action: 'notification_template.sms.render_issue', created_at: ago(days),
      metadata: JSON.stringify({ template_key, event_type }),
    });
    for (const key of ['zz_real', 'zz_off', 'zz_old', 'zz_fixed']) await seed(key, { updated_at: ago(60) });
    await trx('sms_templates').where({ template_key: 'zz_fixed' }).update({ updated_at: ago(1) });
    await fail('zz_real', 3);
    await fail('zz_real', 2, 'render_error');
    await fail('zz_off', 2, 'inactive_template');
    await fail('zz_old', 40);
    await fail('zz_fixed', 2);
    await fail('zz_gone', 1, 'missing_template');

    const app = express().use('/', router);
    const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    try {
      const res = await fetch(`http://127.0.0.1:${server.address().port}/issues?limit=100`);
      const { issues } = await res.json();
      expect(issues.filter((i) => i.metadata.template_key.startsWith('zz_')).map((i) => [i.metadata.template_key, i.metadata.event_type, i.template_name]))
        .toEqual([['zz_gone', 'missing_template', null], ['zz_real', 'render_error', 'zz_real']]);
    } finally { await new Promise((resolve) => server.close(resolve)); }
  });
});
