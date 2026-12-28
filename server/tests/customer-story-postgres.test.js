const SKIP = !process.env.DATABASE_URL;
// The customer story and the owner's decisions against PostgreSQL, in their own schema that is dropped after the suite.
const knex = require('knex');
const { randomUUID } = require('crypto');

const mockHolder = {};
jest.mock('../models/db', () => new Proxy(function db() {}, { apply: (_t, _this, args) => mockHolder.db(...args), get: (_t, prop) => mockHolder.db[prop] }));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
let mockHoldLive = false;
jest.mock('../services/visit-hold', () => ({ heldColumn: () => (mockHoldLive ? ['held_at'] : []), rowIsHeld: (row) => mockHoldLive && Boolean(row.held_at) }));
const mockPromises = jest.fn();
const mockHold = jest.fn();
jest.mock('../services/collections/collection-hold', () => ({ ...jest.requireActual('../services/collections/collection-hold'), messagingHeldByCollectionHold: (...args) => mockHold(...args) }));
const mockSet = jest.fn();
jest.mock('../services/customer-dunning/balance-set', () => ({ resolveDunnableSet: (...args) => mockSet(...args) }));
jest.mock('../services/visit-loops-facts', () => ({ loadCommitments: (...args) => mockPromises(...args) }));

const migration = require('../models/migrations/20261227020000_customer_decisions');
const { loadCustomerStory } = require('../services/customer-story');
const { planDecision, saveDecision, listDecisions, decisionLines } = require('../services/customer-decisions');
const { executeCustomerDecisionTool, cardLines } = require('../services/intelligence-bar/customer-decision-tools');
const { firstEligibleFireAt } = require('../services/invoice-followups');
const { noteUntrustedRead } = require('../services/intelligence-bar/owner-direct');
const { plainCard } = require('../services/intelligence-bar/plain-card');
const { recordKeys } = require('../services/intelligence-bar/multi-card');
const { etDateString, addETDays } = require('../utils/datetime-et');

// Reminders go out Tuesday to Friday.
const lately = (weekday) => [0, 1, 2, 3, 4, 5, 6].map((back) => addETDays(new Date(), -back)).find((d) => new Date(`${etDateString(d)}T12:00:00Z`).getUTCDay() === weekday);
// What an answer says without its random record ids, which can contain a test's made-up code by chance.
const textOf = (answer) => JSON.stringify(answer).replace(/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, 'id');
const goesOut = (due) => etDateString(firstEligibleFireAt(due));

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
  // As the route does it: the card's preview, then Confirm with what the card showed.
  const confirm = async (input) => decide({ ...input, confirmed: true, _verified_customer_decision_version: (await decide(input))._version });

  beforeAll(async () => {
    db = knex({ client: 'pg', connection: process.env.DATABASE_URL, searchPath: [schema], pool: { min: 0, max: 8 } });
    mockHolder.db = db;
    const id = 'id uuid PRIMARY KEY DEFAULT gen_random_uuid()';
    const owned = `${id}, customer_id uuid REFERENCES customers(id) ON DELETE CASCADE, created_at timestamptz DEFAULT now()`;
    await db.raw('CREATE SCHEMA ??', [schema]);
    for (const table of [
      `customers (${id}, first_name text, last_name text, gate_code text, deleted_at timestamptz)`,
      `customer_properties (${owned}, active boolean DEFAULT true, is_primary boolean DEFAULT false, label text, address_line1 text, address_line2 text, city text, zip text, neighborhood_id uuid)`,
      `scheduled_services (${owned}, service_address_line1 text, service_address_line2 text, service_address_city text, service_address_zip text, property_id uuid, scheduled_date date, window_start time, service_type text, status text, estimated_price numeric, notes text, internal_notes text, arrived_at timestamptz, check_in_time timestamptz, customer_confirmed boolean, held_at timestamptz)`,
      `invoices (${owned}, invoice_number text, title text, total numeric, status text, service_date date, scheduled_service_id uuid, payer_id uuid, scheduled_send_error text, sent_at timestamptz, sms_sent_at timestamptz)`,
      `estimates (${owned}, source text, estimate_data jsonb, status text, sent_at timestamptz, expires_at timestamptz, accepted_at timestamptz, declined_at timestamptz, archived_at timestamptz)`,
      `invoice_followup_sequences (${owned}, invoice_id uuid, status text, next_touch_at timestamptz, step_index int DEFAULT 0, anchor_at timestamptz)`,
      `sms_log (${owned}, direction text, status text, message_type text, metadata jsonb, admin_user_id uuid, from_phone text)`,
      `call_log (${owned}, direction text, duration_seconds int)`,
      `home_notes (${owned}, body text)`,
      `customer_dunning_schedules (${owned}, status text, next_touch_at timestamptz)`,
      `property_preference_overrides (${owned}, overrides jsonb)`,
      `customer_access_codes (${owned}, suggested_customer_id uuid, property_id uuid, kind text, code text, instructions text)`,
      `neighborhood_access (${id}, neighborhood_id uuid, code text, instructions text)`,
      `property_preferences (${owned}, neighborhood_gate_code text, property_gate_code text, garage_code text, lockbox_code text)`,
    ]) await db.raw(`CREATE TABLE ${table}`);
    await migration.up(db);
  });
  beforeEach(async () => {
    mockHoldLive = false;
    mockHold.mockReset().mockResolvedValue({ held: false });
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
    await one('property_preferences', { customer_id: jane, garage_code: 'BLUE77' });
    await visit({ internal_notes: 'Sells the house in May. Gate code 4471. Press #5582 to get in. The word is blue77.' });
    const told = textOf(await story());
    expect(told).toContain('Sells the house in May');
    for (const secret of ['CANARY-HOME', 'BOB-1', '4471', '5582', 'blue77']) expect(told).not.toContain(secret);
  });

  test('a source that cannot be read is a gap, never an empty answer', async () => {
    mockPromises.mockRejectedValue(new Error('down'));
    expect((await story()).gaps).toEqual(['Could not read open promises. Say it is unknown.']);
  });

  test('a code filed for another home, in the codes list or for the neighborhood is hidden in every free text', async () => {
    const hood = randomUUID();
    await db('customer_properties').where({ id: oak }).update({ neighborhood_id: hood });
    await one('property_preference_overrides', { customer_id: jane, overrides: { garage_code: 'BLUE77' } });
    await one('customer_access_codes', { customer_id: jane, code: '90210' });
    await one('neighborhood_access', { neighborhood_id: hood, code: '66811' });
    await visit({ notes: 'Try blue77 first' });
    mockPromises.mockResolvedValue({ weOwe: [{ description: 'Call about 90210' }], customerWaiting: [{ description: 'Told them 66811' }] });
    await db('customer_decisions').insert({ customer_id: jane, action: 'other', words: 'Use 66811', targets: '[]', decided_on: dayAt(0), source: 'test' });
    const told = textOf(await story());
    for (const secret of ['blue77', '90210', '66811']) expect(told).not.toContain(secret);
    expect(await decide({ words: 'Use 90210 there' })).toMatchObject({ code: 'a_code' });
  });

  test('a visit booked at another address than its home has now is not put at that home', async () => {
    const id = await visit({ service_address_line1: '9 Old Rd', service_address_city: 'Venice' });
    const { homes, visits_without_home: loose } = await story();
    expect(homes[0].visits).toEqual([]);
    expect(loose).toEqual([expect.objectContaining({ id, booked_at: '9 Old Rd, Venice' })]);
    expect((await decide({ action: 'keep_visit', targets: [{ type: 'visit', id }] })).about[0]).toContain('9 Old Rd, Venice');
  });

  test('a reminder that would not go out is not shown as coming', async () => {
    for (const over of [{ status: 'processing' }, { payer_id: randomUUID() }, { scheduled_send_error: 'payer_billed:x' }, { invoice_number: 'GOES' }]) {
      await one('invoice_followup_sequences', { customer_id: jane, invoice_id: await bill(over), status: 'active', next_touch_at: addETDays(new Date(), 3) });
    }
    expect((await story()).bills.filter((b) => b.reminders_start).map((b) => b.number)).toEqual(['GOES']);
    expect((await story()).bills.filter((b) => b.billed_to_someone_else)).toHaveLength(2);
    mockHold.mockResolvedValue({ held: true, reason: 'hold' });
    expect((await story()).bills.some((b) => b.reminders_start)).toBe(false);
    mockHold.mockResolvedValue({ held: true, reason: 'lookup_failed', error: new Error('down') });
    expect((await story()).gaps).toEqual(['Could not read bills. Say it is unknown.']);
  });

  test('the reminder date follows the cadence that is live, not the one that stored it', async () => {
    process.env.GATE_DUNNING_LADDER_90 = 'true';
    try {
      const { computeNextTouchAt } = require('../services/invoice-followups');
      const sent = lately(3); // Wednesday: day 7 goes out that Wednesday, day 10 the Tuesday after
      await one('invoice_followup_sequences', { customer_id: jane, invoice_id: await bill({ sent_at: sent }), status: 'active', step_index: 1, next_touch_at: addETDays(sent, 7) });
      expect((await story()).bills[0].reminders_start).toBe(goesOut(computeNextTouchAt(sent, 1)));
      expect((await story()).bills[0].reminders_start).not.toBe(goesOut(addETDays(sent, 7)));
    } finally { delete process.env.GATE_DUNNING_LADDER_90; }
  });

  test('a card is refused once a named visit moved; another customer\'s address and a code filed later stay hidden', async () => {
    const theirs = await one('customer_properties', { customer_id: bob, address_line1: '7 Bob Way' });
    const id = await visit({ property_id: theirs });
    const input = { action: 'keep_visit', words: 'Keep the 55731 one', targets: [{ type: 'visit', id }] };
    const card = await decide(input);
    expect(JSON.stringify(card)).not.toContain('7 Bob Way');
    await db('scheduled_services').where({ id }).update({ scheduled_date: dayAt(8) });
    expect(await decide({ ...input, confirmed: true, _verified_customer_decision_version: card._version })).toMatchObject({ code: 'preview_changed' });
    expect(await confirm(input)).toMatchObject({ success: true });
    await one('customer_access_codes', { customer_id: jane, code: '55731' });
    const again = await decide({ ...input, words: 'Keep it' });
    expect(again.replaced_words).toHaveLength(1);
    expect(textOf(again)).not.toContain('55731');
    // A card that reads saved words back keeps the next edits on cards too.
    const taint = {};
    noteUntrustedRead(taint, 'remember_customer_decision', again);
    expect(taint.untrustedRead).toBe(true);
  });

  test('a decision about a visit or its home also covers its bill, whose reminder is shown on a day reminders go out', async () => {
    const seen = await visit({ property_id: oak, scheduled_date: dayAt(-95), status: 'completed' }); // older than the visits shown
    const invoice_id = await bill({ invoice_number: 'OAK-1', scheduled_service_id: seen });
    const saturday = addETDays(lately(6), 7);
    await one('invoice_followup_sequences', { customer_id: jane, invoice_id, status: 'active', next_touch_at: saturday });
    expect((await story()).conflicts).toEqual([]);
    for (const target of [{ type: 'visit', id: seen }, { type: 'home', id: oak }]) {
      await db('customer_decisions').del();
      await confirm({ targets: [target] });
      expect((await story()).conflicts).toEqual([expect.stringContaining(`scheduled for ${etDateString(addETDays(saturday, 3))}`)]);
    }
    await one('customer_access_codes', { customer_id: jane, code: '90210' });
    await db('scheduled_services').where({ id: seen }).update({ service_type: 'Lockbox 90210' });
    await confirm({ targets: [{ type: 'visit', id: seen }] });
    await db('customer_properties').where({ id: oak }).update({ label: 'Rental 90210' });
    await db('invoices').where({ id: invoice_id }).update({ title: 'Gate 90210 visit' });
    expect(textOf(await story())).not.toContain('90210');
    expect(recordKeys('remember_customer_decision', { customer_id: jane, targets: [{ type: 'visit', id: seen }, { type: 'home', id: oak }] })).toEqual([`customer:${jane}`, `visit:${seen}`, `property:${oak}`]);
  });

  test('"do not go" ends an earlier "keep it" on the same visit, "keep this one" beats an earlier "stop them all", and a late reminder shows its next day', async () => {
    const id = await visit({});
    const targets = [{ type: 'visit', id }];
    await confirm({ action: 'keep_visit', words: 'Keep it', targets });
    expect((await decide({ action: 'no_visit', words: 'Do not go', targets })).replaced_words).toEqual(['Keep it']);
    expect(await confirm({ action: 'no_visit', words: 'Do not go', targets })).toMatchObject({ replaced: 1 });
    expect((await listDecisions(db, jane)).map((d) => d.words)).toEqual(['Do not go']);
    const other = await visit({ service_type: 'Lawn' });
    await confirm({ action: 'no_visit', words: 'Stop them all', targets: [...targets, { type: 'visit', id: other }] });
    await confirm({ action: 'keep_visit', words: 'Keep this one', targets });
    expect((await story()).conflicts).toEqual([expect.stringMatching(/^Lawn .*"Stop them all"/)]);
    await one('invoice_followup_sequences', { customer_id: jane, invoice_id: await bill({ sent_at: addETDays(new Date(), -16) }), status: 'active', step_index: 1, next_touch_at: addETDays(new Date(), -9) });
    expect((await story()).bills[0].reminders_start >= dayAt(0)).toBe(true); // the next step, not the day gone by
  });

  test('a quote says whether it is still open; an archived one is left out', async () => {
    await one('estimates', { customer_id: jane, status: 'declined', sent_at: addETDays(new Date(), -9), declined_at: addETDays(new Date(), -2) });
    await one('estimates', { customer_id: jane, status: 'sent', archived_at: new Date() });
    expect((await story()).quotes).toEqual([{ id: expect.any(String), status: 'declined', sent: dayAt(-9), declined: dayAt(-2) }]);
  });

  test('a quote the customer made online is not called sent until staff delivered it', async () => {
    const made = { customer_id: jane, source: 'plan_start', status: 'sent', sent_at: addETDays(new Date(), -3) };
    await one('estimates', made);
    expect((await story()).quotes).toEqual([{ id: expect.any(String), status: 'sent', made_by_customer_never_sent: true }]);
    await db('estimates').update({ estimate_data: { deliveryState: { firstDeliveredAt: addETDays(new Date(), -1).toISOString() } } });
    expect((await story()).quotes).toEqual([{ id: expect.any(String), status: 'sent', sent: dayAt(-1) }]);
  });

  test('a reminder is never shown on a day whose last run is over', async () => {
    const at = (iso) => loadCustomerStory(db, jane, { now: new Date(iso) }).then(({ bills }) => bills[0].reminders_start);
    const invoice_id = await bill({ sent_at: new Date('2027-01-01T15:00:00Z') });
    await one('customer_dunning_schedules', { customer_id: jane, status: 'active', next_touch_at: new Date('2027-01-08T15:00:00Z') });
    mockSet.mockResolvedValue({ kind: 'single', activeCount: 1, members: [{ invoice_id }] });
    expect(await at('2027-01-08T14:00:00Z')).toBe('2027-01-08'); // Friday 9 AM
    expect(await at('2027-01-08T16:00:00Z')).toBe('2027-01-12'); // Friday 11 AM: Tuesday is next
    process.env.GATE_MONEY_NOTICE_CATCHUP = 'true';
    try {
      expect(await at('2027-01-08T16:00:00Z')).toBe('2027-01-08'); // the 1:16 PM run is still to come
      expect(await at('2027-01-08T21:00:00Z')).toBe('2027-01-12');
    } finally { delete process.env.GATE_MONEY_NOTICE_CATCHUP; }
    // On its own: missed on Tuesday, it is too late by Wednesday's run, so the next step's day is the one shown.
    await db('customer_dunning_schedules').del();
    await one('invoice_followup_sequences', { customer_id: jane, invoice_id, status: 'active', step_index: 0, next_touch_at: new Date('2027-01-05T15:00:00Z') });
    expect(await at('2027-01-06T07:00:00Z') > '2027-01-06').toBe(true);
  });

  test('nothing is saved when the customer or a named record changed after the plan', async () => {
    const id = await bill({});
    const plan = await planDecision(db, { customer_id: jane, action: 'no_charge', words: 'Hold', targets: [{ type: 'invoice', id }] });
    await db('invoices').where({ id }).update({ customer_id: bob });
    expect(await saveDecision(db, plan)).toBeNull();
    await db('invoices').where({ id }).update({ customer_id: jane });
    await db('customers').where({ id: jane }).update({ deleted_at: new Date() });
    expect(await saveDecision(db, plan)).toBeNull();
    await db('customers').where({ id: jane }).update({ deleted_at: null });
    expect(await saveDecision(db, plan)).toMatchObject({ replaced: 0 });
  });

  test('an open past visit says whether we arrived', async () => {
    await visit({ scheduled_date: dayAt(-3), service_type: 'Lawn', status: 'on_site', arrived_at: new Date() });
    await visit({ scheduled_date: dayAt(-4), service_type: 'Shrub' });
    await visit({ scheduled_date: dayAt(-5), service_type: 'Termite', status: 'rescheduled' });
    const { conflicts, homes } = await story();
    expect(homes[0].visits.find((v) => v.service === 'Termite')).toMatchObject({ open: false, waiting_for_new_date: true });
    expect(conflicts.pop()).toMatch(/^Termite, set for .*no new date/);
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
    expect(await decide({ targets, confirmed: true })).toMatchObject({ code: 'preview_changed' }); // never without its card
    expect(await confirm({ targets })).toMatchObject({ success: true, replaced: 0 });
    const { decisions, conflicts } = await story();
    expect(decisions).toEqual([expect.objectContaining({ words: 'Hold these for now', about: ['invoice A-1', 'invoice A-2'], decided_on: dayAt(0) })]);
    expect(conflicts).toEqual([expect.stringMatching(/^Invoice A-1: .*"Hold these for now", and its next payment reminder is scheduled for/)]);
    // One combined schedule replaces the reminders of the bills in its set, the ones with none of their own included.
    const schedule = await one('customer_dunning_schedules', { customer_id: jane, status: 'active', next_touch_at: addETDays(new Date(), 6) });
    const dates = async () => Object.fromEntries((await story()).bills.map((b) => [b.number, b.reminders_start]));
    mockSet.mockResolvedValue({ kind: 'single', activeCount: 1, members: [{ invoice_id: second }] });
    expect(await dates()).toEqual({ 'A-1': undefined, 'A-2': goesOut(addETDays(new Date(), 6)), 'A-3': undefined });
    for (const none of [{ kind: 'hold', reason: 'member_paused', activeCount: 1 }, { kind: 'single', activeCount: 0 }]) {
      mockSet.mockResolvedValue({ ...none, members: [{ invoice_id: second }] });
      expect((await dates())['A-2']).toBeUndefined();
    }
    mockSet.mockResolvedValue({ kind: 'hold', reason: 'balance_incomplete', members: [] });
    expect((await story()).gaps).toEqual(['Could not read bills. Say it is unknown.']);
    mockSet.mockResolvedValue({ kind: 'single', activeCount: 1, members: [{ invoice_id: first }] });
    await db('customer_dunning_schedules').where({ id: schedule }).update({ status: 'paused' });
    expect((await story()).conflicts).toEqual([]);
  });

  test('a decision past its last day is no conflict, and a visit on hold is neither booked nor missed', async () => {
    const soon = await visit({ scheduled_date: dayAt(2) });
    const later = await visit({ scheduled_date: dayAt(9), service_type: 'Lawn' });
    await confirm({ action: 'no_visit', words: 'Not this week', ends_on: dayAt(5), targets: [soon, later].map((id) => ({ type: 'visit', id })) });
    expect((await story()).conflicts).toEqual([expect.stringMatching(/^Pest Control .*"Not this week", and it is still booked/)]);
    mockHoldLive = true;
    await db('scheduled_services').where({ id: soon }).update({ held_at: new Date(), scheduled_date: dayAt(-1) });
    const { conflicts, homes } = await story();
    expect(conflicts).toEqual([]);
    expect(homes[0].visits.find((v) => v.id === soon).on_hold).toBe(true);
    await db('scheduled_services').where({ id: soon }).update({ status: 'skipped' });
    expect((await story()).homes[0].visits.find((v) => v.id === soon)).not.toHaveProperty('on_hold');
  });

  test('the card tells two like visits apart by home, and by id when even that is the same', async () => {
    const [a, b, c] = [await visit({}), await visit({ property_id: oak }), await visit({})];
    const { about } = await decide({ action: 'keep_visit', targets: [a, b, c].map((id) => ({ type: 'visit', id })) });
    expect(new Set(about).size).toBe(3);
    expect(about.filter((label) => label.includes('2 Oak St'))).toHaveLength(1);
    expect(about.some((label) => label.includes(a.slice(0, 8)))).toBe(true);
  });

  test('an alert about a customer gets one plain line for each decision in force, and nobody else\'s', async () => {
    const held = await bill({ invoice_number: 'A-1' });
    const plan = await planDecision(db, { customer_id: jane, action: 'no_charge', words: 'hold these for now', targets: [{ type: 'invoice', id: held }] });
    await saveDecision(db, { ...plan, decidedOn: '2026-12-24' });
    expect([...await decisionLines(db, [jane, bob, null, jane])]).toEqual([[jane, ['Dec 24, owner said about invoice A-1: "hold these for now" (do not charge)']]]);
    expect((await decisionLines(db, [bob])).size).toBe(0);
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
    await confirm({});
    await confirm({ targets: [{ type: 'invoice', id: held }] });
    const card = await decide({ words: 'Hold until May' });
    expect(cardLines(card).map((line) => line.text)).toContain('Replaces: "Hold these for now"');
    expect(await confirm({ words: 'Hold until May' })).toMatchObject({ replaced: 1 });
    // The first card is now stale: it named another decision.
    expect(await decide({ words: 'Hold until May', confirmed: true, _verified_customer_decision_version: card._version })).toMatchObject({ code: 'preview_changed' });
    const now = await listDecisions(db, jane);
    expect(now.map((d) => d.words).sort()).toEqual(['Hold these for now', 'Hold until May']);
    expect(await db('customer_decisions')).toHaveLength(3);
    const last = now.find((d) => d.words === 'Hold until May');
    expect(await decide({ end_decision_id: last.id })).toMatchObject({ preview: true, prior_words: 'Hold until May', means: 'Do not charge' });
    // The card as it is drawn says what the button does, in both directions.
    const drawn = async (input) => { const preview = await decide(input); return plainCard({ toolName: 'remember_customer_decision', params: input, preview, contract: { effects: cardLines(preview).map(({ kind, text }) => ({ kind, label: text })) } }); };
    expect(await drawn({ end_decision_id: last.id })).toMatchObject({ title: 'Forget this decision for Jane Doe?', button: 'Forget it', quote: 'Hold until May' });
    const replacing = await drawn({ words: 'Hold until June' });
    expect(replacing).toMatchObject({ title: 'Remember this for Jane Doe?', button: 'Remember it', quote: 'Hold until June' });
    expect(JSON.stringify(replacing)).toContain('Hold until May');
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
