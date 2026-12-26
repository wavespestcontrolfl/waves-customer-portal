/**
 * Web form vs website price tool, by person (services/lead-quote-paths.js), on
 * real migrated PostgreSQL. Synthetic records only, in one rolled-back
 * transaction; each case reads the change from the counts already there.
 */
jest.setTimeout(60000);

const SKIP = !process.env.DATABASE_URL;
const describeOrSkip = SKIP ? describe.skip : describe;
const { randomUUID } = require('node:crypto');

const DAY = 86400000;
const NOW = new Date();
const daysAgo = (n) => new Date(NOW.getTime() - n * DAY);

describeOrSkip('lead quote paths', () => {
  let db; let trx; let paths; let seq = 0;

  beforeAll(() => {
    db = require('../models/db');
    paths = require('../services/lead-quote-paths');
  });
  beforeEach(async () => { trx = await db.transaction(); });
  afterEach(async () => { await trx.rollback(); });
  afterAll(async () => { await db.destroy(); });

  const contact = () => {
    seq += 1;
    return { phone: `+1941555${String(1000 + seq)}`, email: `synthetic-${randomUUID()}@example.com` };
  };
  const addLead = async (type, askedAt, who, extra = {}) => (await trx('leads').insert({
    lead_type: type, first_name: 'Synthetic', last_name: 'Person', status: 'new', first_contact_at: askedAt, created_at: askedAt, ...who, ...extra,
  }).returning('*'))[0];
  const pathsOf = async (leads) => (await paths.withQuotePath(leads, trx)).map((lead) => lead.quote_path);

  test('a form and a wizard run by one person are both, even with a new phone', async () => {
    const who = contact();
    const form = await addLead('form_submission', daysAgo(40), who);
    const wizard = await addLead('quote_wizard', daysAgo(39), { phone: contact().phone, email: who.email.toUpperCase() });
    const call = await addLead('inbound_call', daysAgo(5), who);
    const labelled = await paths.withQuotePath([form, wizard, call], trx);
    expect(labelled.map((lead) => lead.quote_path_label)).toEqual(['Quote request + wizard', 'Quote request + wizard', undefined]);
  });

  test.each(['property_lookup_started', 'property_lookup_complete', 'quote_calculated'])('a quiz lead that went on into the wizard (%s) is both, on its one row', async (stage) => {
    const lead = await addLead('form_submission', daysAgo(40), contact(), { extracted_data: JSON.stringify({ stage }) });
    const form = await addLead('form_submission', daysAgo(40), contact(), { extracted_data: JSON.stringify({ stage: 'lead_webhook_received' }) });
    expect(await pathsOf([lead, form])).toEqual(['both', 'form']);
  });

  test('the same international phone joins two leads; one that only shares the last ten digits does not', async () => {
    const form = await addLead('form_submission', daysAgo(25), { phone: '+442079460010', email: null });
    const wizard = await addLead('quote_wizard', daysAgo(24), { phone: '+442079460010', email: null });
    const other = await addLead('quote_wizard', daysAgo(24), { phone: '+492079460010', email: null });
    expect(await pathsOf([form, wizard, other])).toEqual(['both', 'both', 'wizard']);
  });

  test('the label never rewrites lead_type', async () => {
    const lead = await addLead('form_submission', daysAgo(2), contact());
    const [labelled] = await paths.withQuotePath([lead], trx);
    expect(labelled).toMatchObject({ lead_type: 'form_submission', quote_path_label: 'Quote request' });
    expect(await trx('leads').where({ id: lead.id }).first('lead_type')).toEqual({ lead_type: 'form_submission' });
  });

  test('a failed label read leaves the leads list as it was', async () => {
    const leads = [{ id: randomUUID(), lead_type: 'quote_wizard' }];
    const broken = () => { throw new Error('down'); };
    expect(await paths.withQuotePath(leads, broken)).toBe(leads);
  });
});
