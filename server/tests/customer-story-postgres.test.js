const SKIP = !process.env.DATABASE_URL;
// The customer story and the owner's decisions against PostgreSQL, in their own schema that is dropped after the suite.
const knex = require('knex');
const { randomUUID } = require('crypto');

const mockHolder = {};
jest.mock('../models/db', () => new Proxy(function db() {}, { apply: (_t, _this, args) => mockHolder.db(...args), get: (_t, prop) => mockHolder.db[prop] }));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
const mockPromises = jest.fn();
jest.mock('../services/visit-loops-facts', () => ({ loadCommitments: (...args) => mockPromises(...args) }));

const migration = require('../models/migrations/20261227020000_customer_decisions');
const { loadCustomerStory } = require('../services/customer-story');
const { planDecision, saveDecision, listDecisions } = require('../services/customer-decisions');
const { executeCustomerDecisionTool, cardLines } = require('../services/intelligence-bar/customer-decision-tools');
const { etDateString, addETDays } = require('../utils/datetime-et');

jest.setTimeout(30000);
(SKIP ? describe.skip : describe)('the customer story on PostgreSQL', () => {
  const schema = `customer_story_${randomUUID().replaceAll('-', '')}`;
  let db; let jane; let bob; let elm; let oak;
  const dayAt = (offset) => etDateString(addETDays(new Date(), offset));
  const one = async (table, row) => (await db(table).insert(row).returning('id'))[0].id;
  const visit = (row) => one('scheduled_services', { customer_id: jane, property_id: elm, service_type: 'Pest Control', status: 'confirmed', scheduled_date: dayAt(3), ...row });
  const bill = (row) => one('invoices', { customer_id: jane, invoice_number: `T-${randomUUID().slice(0, 6)}`, total: 50, status: 'sent', ...row });
  const story = () => loadCustomerStory(db, jane);
  const owner = { fullAccess: true, isAdmin: true };
  const decide = (input, context = owner) => executeCustomerDecisionTool('remember_customer_decision', { customer_id: jane, action: 'no_charge', words: 'Hold these for now', ...input }, context);

  beforeAll(async () => {
    db = knex({ client: 'pg', connection: process.env.DATABASE_URL, searchPath: [schema], pool: { min: 0, max: 8 } });
    mockHolder.db = db;
    const id = 'id uuid PRIMARY KEY DEFAULT gen_random_uuid()';
    const owned = `${id}, customer_id uuid REFERENCES customers(id) ON DELETE CASCADE, created_at timestamptz DEFAULT now()`;
    await db.raw('CREATE SCHEMA ??', [schema]);
    for (const table of [
      `customers (${id}, first_name text, last_name text, deleted_at timestamptz)`,
      `customer_properties (${owned}, active boolean DEFAULT true, is_primary boolean DEFAULT false, label text, address_line1 text, address_line2 text, city text)`,
      `scheduled_services (${owned}, property_id uuid, scheduled_date date, window_start time, service_type text, status text, estimated_price numeric, notes text, internal_notes text, arrived_at timestamptz, check_in_time timestamptz, customer_confirmed boolean)`,
      `invoices (${owned}, invoice_number text, title text, total numeric, status text, service_date date, payer_id uuid)`,
      `invoice_followup_sequences (${owned}, invoice_id uuid, status text, next_touch_at timestamptz)`,
      `sms_log (${owned}, direction text, status text, message_type text, metadata jsonb, admin_user_id uuid, from_phone text)`,
      `call_log (${owned}, direction text, duration_seconds int)`,
      `home_notes (${owned}, body text)`,
    ]) await db.raw(`CREATE TABLE ${table}`);
    await migration.up(db);
  });
  beforeEach(async () => {
    mockPromises.mockReset().mockResolvedValue({ weOwe: [], customerWaiting: [] });
    jane = await one('customers', { first_name: 'Jane', last_name: 'Doe' });
    bob = await one('customers', { first_name: 'Bob', last_name: 'Roe' });
    elm = await one('customer_properties', { customer_id: jane, address_line1: '1 Elm St', is_primary: true });
    oak = await one('customer_properties', { customer_id: jane, address_line1: '2 Oak St' });
  });
  afterEach(() => db('customers').del());
  afterAll(async () => { await db.raw('DROP SCHEMA ?? CASCADE', [schema]); await db.destroy(); });

  test('each visit sits under its own home, and one with no home is said to have none', async () => {
    await visit({ property_id: elm, status: 'completed', scheduled_date: dayAt(-2), service_type: 'Rodent' });
    await visit({ property_id: oak, service_type: 'Lawn' });
    await visit({ property_id: null, service_type: 'Termite' });
    const { homes, visits_without_home: loose } = await story();
    expect(homes.map((home) => [home.address, home.visits.map((v) => v.service)])).toEqual([['1 Elm St', ['Rodent']], ['2 Oak St', ['Lawn']]]);
    expect(loose.map((v) => v.service)).toEqual(['Termite']);
  });

  test('another customer, the house note and an access code never come through; office notes do', async () => {
    await one('home_notes', { customer_id: jane, body: 'CANARY-HOME' });
    await bill({ customer_id: bob, invoice_number: 'BOB-1' });
    await visit({ internal_notes: 'Sells the house in May. Gate code 4471.' });
    const told = JSON.stringify(await story());
    expect(told).toContain('Sells the house in May');
    for (const secret of ['CANARY-HOME', 'BOB-1', '4471']) expect(told).not.toContain(secret);
  });

  test('a source that cannot be read is a gap, never an empty answer', async () => {
    mockPromises.mockRejectedValue(new Error('down'));
    expect((await story()).gaps).toEqual(['Could not read open promises. Say it is unknown.']);
  });

  test('an open past visit says whether we arrived', async () => {
    await visit({ scheduled_date: dayAt(-3), service_type: 'Lawn', status: 'on_site', arrived_at: new Date() });
    await visit({ scheduled_date: dayAt(-4), service_type: 'Shrub' });
    const { conflicts } = await story();
    expect(conflicts).toEqual([expect.stringMatching(/^Lawn .*we arrived, and the visit was never closed/), expect.stringMatching(/^Shrub .*nobody marked an arrival.*check before calling it missed/)]);
  });

  test('one decision holds several bills, and a held bill about to be chased is a conflict', async () => {
    const [first, second, free] = [await bill({ invoice_number: 'A-1' }), await bill({ invoice_number: 'A-2' }), await bill({ invoice_number: 'A-3' })];
    for (const invoice_id of [first, free]) await one('invoice_followup_sequences', { customer_id: jane, invoice_id, status: 'active', next_touch_at: addETDays(new Date(), 3) });
    const targets = [first, second].map((id) => ({ type: 'invoice', id }));
    const preview = await decide({ targets });
    expect(preview).toMatchObject({ preview: true, customer_name: 'Jane Doe' });
    expect(cardLines(preview).map((line) => line.text)).toEqual(['Remembers for Jane Doe: Do not charge. "Hold these for now"', 'About: invoice A-1; invoice A-2', 'Only saves the words. No charge, reminder, text or visit changes']);
    expect(await db('customer_decisions')).toHaveLength(0);
    expect(await decide({ targets, confirmed: true })).toMatchObject({ success: true, replaced: 0 });
    const { decisions, conflicts } = await story();
    expect(decisions).toEqual([expect.objectContaining({ words: 'Hold these for now', about: ['invoice A-1', 'invoice A-2'], decided_on: dayAt(0) })]);
    expect(conflicts).toEqual([expect.stringMatching(/^Invoice A-1: .*"Hold these for now", and payment reminders are set to go out/)]);
  });

  test('only the owner login saves one, and never on a record that is not this customer\'s, or a code', async () => {
    const theirs = await bill({ customer_id: bob });
    expect(await decide({ confirmed: true }, { isAdmin: true })).toMatchObject({ code: 'permission_denied' });
    expect(await decide({ confirmed: true, targets: [{ type: 'invoice', id: theirs }] })).toMatchObject({ code: 'not_theirs' });
    expect(await decide({ confirmed: true, words: 'Gate code 4471, keep going' })).toMatchObject({ code: 'a_code' });
    expect(await db('customer_decisions')).toHaveLength(0);
  });

  test('the same decision again replaces the first; another scope stays; taking one back ends it', async () => {
    const held = await bill({});
    await decide({ confirmed: true });
    await decide({ confirmed: true, targets: [{ type: 'invoice', id: held }] });
    expect(await decide({ confirmed: true, words: 'Hold until May' })).toMatchObject({ replaced: 1 });
    const now = await listDecisions(db, jane);
    expect(now.map((d) => d.words).sort()).toEqual(['Hold these for now', 'Hold until May']);
    expect(await db('customer_decisions')).toHaveLength(3);
    const last = now.find((d) => d.words === 'Hold until May');
    expect(await decide({ end_decision_id: last.id })).toMatchObject({ preview: true, ends: 'Hold until May' });
    expect(await decide({ end_decision_id: last.id, confirmed: true })).toMatchObject({ success: true });
    expect((await listDecisions(db, jane)).map((d) => d.words)).toEqual(['Hold these for now']);
  });

  test('a look back shows what was known then: not one saved later, still one ended later, and none past its last day', async () => {
    const plan = await planDecision(db, { customer_id: jane, action: 'keep_visit', words: 'Keep it', ends_on: dayAt(1) });
    const { id } = await saveDecision(db, plan);
    await db('customer_decisions').where({ id }).update({ recorded_at: addETDays(new Date(), -5), ended_at: addETDays(new Date(), -1) });
    const at = async (offset) => (await listDecisions(db, jane, { asOf: addETDays(new Date(), offset) })).length;
    expect([await at(-6), await at(-3), await at(0)]).toEqual([0, 1, 0]);
    await db('customer_decisions').where({ id }).update({ ended_at: null });
    expect([await at(1), await at(2)]).toEqual([1, 0]);
  });
});
