/** Call review cards in Agents, Waiting (services/call-cards-waiting.js) on real Postgres. Needs DATABASE_URL. Made-up people only. */
const { randomUUID } = require('crypto');
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/call-prepay-choice', () => ({ ...jest.requireActual('../services/call-prepay-choice'), tapStateOf: jest.fn() }));
jest.mock('../services/call-phone-yes-accept', () => ({ ...jest.requireActual('../services/call-phone-yes-accept'), tapStateOf: jest.fn() }));
const prepay = require('../services/call-prepay-choice');
const phoneYes = require('../services/call-phone-yes-accept');

const SKIP = !process.env.DATABASE_URL;

(SKIP ? describe.skip : describe)('call cards in Waiting', () => {
  const db = require('../models/db');
  const CallCards = require('../services/call-cards-waiting');
  const closeCard = require('../routes/admin-triage').transitionCore;
  const owner = randomUUID();
  const GATES = ['GATE_CALL_PREPAY_CHOICE', 'GATE_CALL_PHONE_YES_ACCEPT'];
  const before = GATES.map((name) => process.env[name]);
  let conn;
  let phone = 20;
  const person = async (more = {}) => (await conn('customers').insert({ first_name: 'Sample', last_name: 'Harper', phone: `+155507000${phone += 1}`, address_line1: '6200 Example Lane', city: 'Venice', state: 'FL', zip: '34285', ...more }).returning('*'))[0];
  async function card(reason, customer, { at = '2026-12-20T15:00:00Z', name = null, source = null, ...more } = {}) {
    const [call] = await conn('call_log').insert({ customer_id: customer?.id || null, direction: 'inbound', from_phone: '+15550700011', created_at: at, source, review_status: 'open', ai_extraction_enriched: JSON.stringify({ caller: { name_full: name } }) }).returning('id');
    const [row] = await conn('triage_items').insert({ call_log_id: call.id, reason_code: reason, severity: 'advisory', category: 'other', status: 'open', summary: `Said on ${at}`, payload: JSON.stringify({}), created_at: at, updated_at: at, ...more }).returning('*');
    return row;
  }
  // The database may hold other tests' cards, so each test reads only its own.
  const mine = async (...cards) => { const calls = cards.map((one) => one.call_log_id); return (await CallCards.waiting(conn)).filter((item) => calls.includes(item.call_id)); };
  // One accept card as he opens it.
  const opened = async (row) => CallCards.card((await mine(row))[0].key, conn);
  const say = (key, answer) => CallCards.answer(owner, { key, answer }, { conn, closeCard });
  const statusOf = async (row) => (await conn('triage_items').where({ id: row.id }).first('status')).status;

  beforeEach(async () => {
    GATES.forEach((name) => { process.env[name] = 'true'; });
    conn = await db.transaction();
    await conn('technicians').insert({ id: owner, name: 'Synthetic owner', email: `owner-${owner}@synthetic.test`, role: 'admin', active: true });
  });
  afterEach(async () => { await conn.rollback(); jest.clearAllMocks(); });
  afterAll(() => {
    GATES.forEach((name, i) => { if (before[i] === undefined) delete process.env[name]; else process.env[name] = before[i]; });
    return db.destroy();
  });

  test('asks once about a customer however many calls complained, in the newest call\'s words, and Done closes them all', async () => {
    const customer = await person();
    const older = await card('prior_complaint_unresolved', customer, { at: '2026-12-18T15:00:00Z' });
    const newer = await card('prior_complaint_unresolved', customer, { at: '2026-12-21T15:00:00Z' });
    const other = await card('prior_complaint_unresolved', await person({ first_name: 'Dana' }));
    const [item, ...rest] = await mine(older, newer);
    expect(rest).toEqual([]);
    expect(item).toMatchObject({ title: "Is Sample Harper's complaint settled?", fact: '2 calls, last Dec 21', quote: 'Said on 2026-12-21T15:00:00Z', customer_id: customer.id, call_id: newer.call_log_id });
    expect(await say(item.key, 'done')).toBe(true);
    expect([await statusOf(older), await statusOf(newer), await statusOf(other)]).toEqual(['resolved', 'resolved', 'open']);
    expect(await conn('triage_items').where({ id: newer.id }).first('resolution_source', 'assigned_to')).toEqual({ resolution_source: 'human', assigned_to: owner });
    expect(await conn('call_log').where({ id: newer.call_log_id }).first('review_status')).toEqual({ review_status: 'resolved' });
    expect(await say(item.key, 'done')).toBe(false);
  });

  test('a new call about it since he looked closes nothing: he reads the new one first', async () => {
    const customer = await person();
    const seen = await card('cancellation_request', customer);
    const [item] = await mine(seen);
    expect(item.title).toBe("Is Sample Harper's cancellation done?");
    const since = await card('cancellation_request', customer, { at: '2026-12-22T15:00:00Z' });
    expect(await say(item.key, 'done')).toBe(false);
    expect([await statusOf(seen), await statusOf(since)]).toEqual(['open', 'open']);
  });

  test('Not needed dismisses, and an answer it does not take changes nothing', async () => {
    const row = await card('do_not_contact_requested', null, { name: 'Lou Lee' });
    const [item] = await mine(row);
    expect(item).toMatchObject({ title: 'Is Lou Lee off our contact list?', fact: 'Call on Dec 20', customer_id: null });
    expect(await say(item.key, 'right')).toBe(false);
    expect(await statusOf(row)).toBe('open');
    expect(await say(item.key, 'not_needed')).toBe(true);
    expect(await statusOf(row)).toBe('dismissed');
  });

  test('leaves out a cancellation that Promises settles, a test call and every other kind of card', async () => {
    const customer = await person();
    const rows = [
      await card('cancellation_request', customer, { payload: JSON.stringify({ cancel_proposal: { visit: 1 } }) }),
      await card('prior_complaint_unresolved', customer, { source: 'voice_relay_sandbox' }),
      await card('quote_promised', customer),
    ];
    expect(await mine(...rows)).toEqual([]);
  });

  test('an annual prepay card shows the terms its tap covers, and only Accept or keeping the estimate open ends it', async () => {
    prepay.tapStateOf.mockResolvedValue({ can_accept: true, amount: 472, preview_token: 'seen', message: null, plan: { service_type: 'Quarterly Pest Control Service', cadence: 'quarterly', covered_visits: 4, first_visit_date: '2027-01-12' } });
    const row = await card('call_prepay_choice', await person());
    expect(await mine(row)).toEqual([expect.objectContaining({ title: "Accept Sample Harper's annual prepay?", fact: 'Call on Dec 20' })]);
    // The list reads no estimate, however many cards wait.
    expect(prepay.tapStateOf).not.toHaveBeenCalled();
    const item = await opened(row);
    expect(item).toMatchObject({
      title: "Accept Sample Harper's annual prepay?", warnings: [],
      rows: expect.arrayContaining([{ label: 'Draft invoice', value: '$472' }, { label: 'First visit', value: 'Jan 12' }]),
      accept: { id: row.id, expected_updated_at: row.updated_at, preview_token: 'seen' },
    });
    expect(await say(item.key, 'done')).toBe(false);
    expect(await say(item.key, 'not_needed')).toBe(true);
    expect(await statusOf(row)).toBe('dismissed');
  });

  test('a tap that cannot run says why and offers no Accept, and a switched-off kind is not asked', async () => {
    prepay.tapStateOf.mockResolvedValue({ can_accept: false, amount: 472, message: 'The customer already has a plan.' });
    const row = await card('call_prepay_choice', await person());
    const item = await opened(row);
    expect(item).toMatchObject({ accept: null, warnings: ['The customer already has a plan.'] });
    process.env.GATE_CALL_PREPAY_CHOICE = 'false';
    expect(await CallCards.card(item.key, conn)).toBeNull();
    expect(await mine(row)).toEqual([]);
  });

  test('an estimate with no yes on the call says so above Accept, and names the email the customer gets', async () => {
    phoneYes.tapStateOf.mockResolvedValue({ can_accept: true, preview_token: 'seen', plan: 'Quarterly', per_visit: 118, visit_date: '2027-01-12', terms_note: null, fee_note: null, message: null });
    const silent = await opened(await card('call_phone_yes', await person(), { payload: JSON.stringify({ yes_heard: false }) }));
    expect(silent).toMatchObject({ title: "Accept Sample Harper's estimate?", quote: null, warnings: ['No yes was heard on the call.'], lines: ['The customer gets the membership email.'] });
    const said = await opened(await card('call_phone_yes', await person(), { payload: JSON.stringify({ yes_heard: true, caller_words: 'Yes, go ahead' }) }));
    expect(said).toMatchObject({ quote: 'Yes, go ahead', warnings: [], accept: { preview_token: 'seen' } });
    const later = await opened(await card('call_phone_yes', await person(), { payload: JSON.stringify({ yes_heard: false, no_yes_reason: 'annual_choice', no_yes_message: 'The caller chose annual prepay.' }) }));
    expect(later.warnings).toEqual(['No yes was heard. The caller chose annual prepay.']);
  });

  test('an answer about one customer never closes a card whose call now belongs to another', async () => {
    const row = await card('do_not_contact_requested', await person());
    const [item] = await mine(row);
    await conn('call_log').where({ id: row.call_log_id }).update({ customer_id: (await person({ first_name: 'Dana' })).id });
    expect(await say(item.key, 'done')).toBe(false);
    // The same when the relink lands between the read and the lock.
    const [now] = await mine(row);
    const other = await person({ first_name: 'Lou' });
    const racing = new Proxy(conn, { get: (target, name) => (name === 'transaction' ? async (work) => { await target('call_log').where({ id: row.call_log_id }).update({ customer_id: other.id }); return target.transaction(work); } : target[name]) });
    expect(await CallCards.answer(owner, { key: now.key, answer: 'done' }, { conn: racing, closeCard })).toBe(false);
    expect(await statusOf(row)).toBe('open');
  });
});
