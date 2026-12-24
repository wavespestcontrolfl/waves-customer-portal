/** Shorter wording for 12 texts (migration 20261224020000). Real PostgreSQL for the swap, always rolled back. Synthetic data only. */
const knexFactory = require('knex');
const migration = require('../models/migrations/20261224020000_sms_wording_shorter');
const { detectEncoding, countSegments } = require('../services/messaging/segment-counter');
const { REQUIRED_TEMPLATE_PLACEHOLDERS } = jest.requireActual('../routes/admin-sms-templates');

const SWAPS = migration._SWAPS;
const STOP = 'Reply STOP to opt out.';
const SAMPLE = {
  first_name: 'Christopher', service_type: 'Quarterly Pest Control', invoice_title: 'Quarterly Pest Control',
  invoice_count: '2', total_due: '258.00', amount: '129.00', amount_text: ' of $129.00', expires_at: 'September 15',
  first_visit_date: 'September 15', move_out_date: 'September 15', hook_text: 'Mosquito season is here', address_clause: '',
};
const LINK = 'portal.wavespestcontrol.com/l/k3j9m2x7qp';
const placeholders = (body) => [...new Set(body.match(/\{\w+\}/g))].sort();
const render = (body) => body.replace(/\{(\w+)\}/g, (_, key) => SAMPLE[key] ?? LINK);

describe('the new wording', () => {
  test.each(SWAPS)('%s keeps its placeholders and STOP line, and gets no longer', (key, before, after) => {
    expect(placeholders(after)).toEqual(placeholders(before));
    expect(after.includes(STOP)).toBe(before.includes(STOP));
    expect((REQUIRED_TEMPLATE_PLACEHOLDERS[key] || []).every((name) => after.includes(`{${name}}`))).toBe(true);
    expect(after).toMatch(/^Hi \{first_name\}, /);
    expect(after.match(/Waves/g)).toHaveLength(1);
    expect(detectEncoding(after).encoding).toBe('GSM_7');
    expect(countSegments(render(after)).segmentCount).toBeLessThanOrEqual(countSegments(render(before)).segmentCount);
    expect(countSegments(render(after)).segmentCount).toBe(key === 'annual_prepay_payment_reminder' ? 2 : 1);
  });
});

// CI's DB-gated step selects suites by this exact line (.github/workflows/tests.yml).
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
jest.setTimeout(30000);

postgres('the swap', () => {
  let knex;
  let trx;
  beforeAll(() => { knex = knexFactory({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } }); });
  afterAll(async () => { await knex.destroy(); });
  beforeEach(async () => { trx = await knex.transaction(); });
  afterEach(async () => { await trx.rollback(); });

  test('rewrites the known wording only: an office edit and the on/off switch stay', async () => {
    const [[known, before, after], [edited]] = SWAPS;
    await trx('sms_templates').whereIn('template_key', [known, edited]).del();
    await trx('sms_templates').insert([
      { template_key: known, name: 'Known', category: 'estimates', body: before, is_active: false },
      { template_key: edited, name: 'Edited', category: 'estimates', body: 'Office wording {first_name}', is_active: true },
    ]);
    await migration.up(trx);
    await migration.up(trx);
    const row = (template_key) => trx('sms_templates').where({ template_key }).first('body', 'is_active');
    expect(await row(known)).toEqual({ body: after, is_active: false });
    expect(await row(edited)).toEqual({ body: 'Office wording {first_name}', is_active: true });
    // This row only: on a migrated database the deploy's own run is logged too.
    const { id } = await trx('sms_templates').where({ template_key: known }).first('id');
    const audits = await trx('audit_log').where({ action: 'sms_template.delivery_copy_updated', resource_id: String(id) });
    expect(audits).toHaveLength(1);
    expect(audits[0].metadata.before).toBe(before);
  });
});
