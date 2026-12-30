/** Teaching questions and audits in Agents (services/agent-board.js) on real Postgres. Needs DATABASE_URL. Made-up people only. */
const { randomUUID } = require('crypto');
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/morning-ops-agent-audit', () => ({ missedAgents: jest.fn(async () => []) }));
jest.mock('../services/agent-lines', () => ({ savedLines: jest.fn(async () => []) }));
const { missedAgents } = require('../services/morning-ops-agent-audit');
const { savedLines } = require('../services/agent-lines');

const SKIP = !process.env.DATABASE_URL;

(SKIP ? describe.skip : describe)('the board in Agents', () => {
  const db = require('../models/db');
  const Board = require('../services/agent-board');
  const owner = randomUUID();
  const now = new Date();
  const daysAgo = (days) => new Date(now.getTime() - days * 86400000);
  let conn;
  const list = () => Board.list(owner, { now, conn });
  const say = (key, answer) => Board.answer(owner, { key, answer }, { now, conn });
  const person = async (more = {}) => (await conn('customers').insert({ first_name: 'Sample', last_name: 'Harper', phone: '+15550700011', address_line1: '6200 Example Lane', city: 'Venice', state: 'FL', zip: '34285', created_at: daysAgo(1), ...more }).returning('*'))[0];
  const call = async (customer, extraction, more = {}) => (await conn('call_log').insert({ customer_id: customer.id, direction: 'inbound', from_phone: customer.phone, created_at: daysAgo(1), ai_extraction_enriched: JSON.stringify({
    property: { service_address: { street_line_1: '6200 Example Ln' } }, ...extraction }), ...more }).returning('*'))[0];
  const lead = (more = {}) => conn('leads').insert({ first_name: 'Sample', phone: '+15550700012', first_contact_channel: 'call', status: 'contacted', created_at: daysAgo(1), ...more }).returning('id').then(([row]) => row.id);
  const mine = async (kind) => (await list()).questions.filter((item) => item.kind === kind);

  // Each test runs in a transaction that is thrown away.
  beforeEach(async () => {
    conn = await db.transaction();
    await conn('technicians').insert({ id: owner, name: 'Synthetic owner', email: `owner-${owner}@synthetic.test`, role: 'admin', active: true });
  });
  afterEach(async () => { await conn.rollback(); missedAgents.mockResolvedValue([]); savedLines.mockResolvedValue([]); });
  afterAll(() => db.destroy());

  test('asks about a home saved with the phone of a caller who does not live there', async () => {
    const customer = await person();
    await call(customer, { caller: { relationship_to_property: 'other' } });
    const [item] = await mine('mixed_up_caller');
    expect(item).toMatchObject({ customer_id: customer.id, title: 'Right phone for Sample Harper?', fact: '(555) 070-0011', place: '6200 Example Lane', rows: [{ label: 'Saved phone', value: '(555) 070-0011' }, { label: 'Caller', value: 'Not the customer' }] });
    expect(item.refs).toBeUndefined();
    await conn('customers').where({ id: customer.id }).update({ phone: '+15550700099' });
    expect(await mine('mixed_up_caller')).toEqual([]);
  });

  test('asks when an unknown caller gave another person\'s number for the home', async () => {
    const other = { phone_e164: '+15550700050', role: 'other' };
    await call(await person(), { caller: { relationship_to_property: 'unknown' }, secondary_contact: other });
    expect(await mine('mixed_up_caller')).toHaveLength(1);
  });

  test('does not ask about a test call', async () => {
    await call(await person(), { caller: { relationship_to_property: 'other' } }, { source: 'voice_relay_sandbox' });
    expect(await mine('mixed_up_caller')).toEqual([]);
  });

  test.each([
    ['the owner', { caller: { relationship_to_property: 'owner' } }, {}],
    ['an unknown caller alone', { caller: { relationship_to_property: 'unknown' } }, {}],
    ['a caller naming a spouse', { caller: { relationship_to_property: 'unknown' }, secondary_contact: { phone_e164: '+15550700050', role: 'spouse_partner' } }, {}],
    ['a call about another home', { caller: { relationship_to_property: 'other' }, property: { service_address: { street_line_1: '99 Other Rd' } } }, {}],
    ['a customer from long before the call', { caller: { relationship_to_property: 'other' } }, { created_at: daysAgo(90) }],
    ['a deleted record', { caller: { relationship_to_property: 'other' } }, { deleted_at: daysAgo(0) }],
  ])('does not ask about %s', async (_who, extraction, customer) => {
    await call(await person(customer), extraction);
    expect(await mine('mixed_up_caller')).toEqual([]);
  });

  test('a question goes away by itself after two weeks', async () => {
    await call(await person({ created_at: daysAgo(15) }), { caller: { relationship_to_property: 'other' } }, { created_at: daysAgo(15) });
    expect(await mine('mixed_up_caller')).toEqual([]);
  });

  test('asks about an address another account already has, once, on the newer record', async () => {
    const home = (customer, source, days) => conn('customer_properties').insert({ customer_id: customer.id, address_line1: '12 Example Avenue', address_key: 'sample-key-12', active: true, source, created_at: daysAgo(days) });
    const first = await person({ first_name: 'Dana', last_name: 'Diaz', phone: '+15550700021' });
    const second = await person({ first_name: 'Lou', last_name: 'Lee', phone: '+15550700022' });
    await home(first, 'manual', 40);
    await home(second, 'call_pipeline', 1);
    const items = await mine('shared_address');
    expect(items).toEqual([expect.objectContaining({ customer_id: second.id, title: 'Right address for Lou Lee?', fact: '12 Example Avenue', rows: [{ label: 'Saved address', value: '12 Example Avenue' }, { label: 'Also saved for', value: 'Dana Diaz' }] })]);
    // One account is one family: the same address twice is not a mix-up.
    const [account] = await conn('customer_accounts').insert({ first_name: 'Sample' }).returning('id');
    await conn('customers').whereIn('id', [first.id, second.id]).update({ account_id: account.id });
    expect(await mine('shared_address')).toEqual([]);
  });

  test('asks about repeated leads until the extra ones are marked Duplicate', async () => {
    const one = await lead({ first_name: 'Sam', created_at: daysAgo(2) });
    expect(await mine('repeated_leads')).toEqual([]);
    await lead({ first_name: 'Tim', phone: '(555) 070-0012' });
    await lead({ first_name: 'Web', first_contact_channel: 'website' });
    expect(await mine('repeated_leads')).toEqual([expect.objectContaining({ title: 'Right to make 2 leads for one phone number?', fact: 'Sam, Tim' })]);
    await conn('leads').where({ id: one }).update({ status: 'duplicate' });
    expect(await mine('repeated_leads')).toEqual([]);
  });

  test('shows every question, however many there are', async () => {
    await conn('leads').insert(Array.from({ length: 240 }, (_, i) => ({ first_name: 'Sample', phone: `+1555071${String(Math.floor(i / 2)).padStart(4, '0')}`, first_contact_channel: 'call', status: 'contacted', created_at: daysAgo(1) })));
    expect(await mine('repeated_leads')).toHaveLength(120);
  });

  test('a tap is saved with record ids and no names, changes no record, and does not come back', async () => {
    const ids = [await lead({ created_at: daysAgo(2) }), await lead()];
    const [{ key }] = await mine('repeated_leads');
    const before = await conn('leads').whereIn('id', ids).orderBy('id');
    expect(await say(key, 'done')).toBe(false);
    expect(await say('leads:made-up', 'wrong')).toBe(false);
    expect(await say(key, 'wrong')).toBe(true);
    expect(await conn('agent_board_answers').where({ technician_id: owner })).toEqual([expect.objectContaining({ item_key: key, kind: 'repeated_leads', answer: 'wrong', refs: { lead_ids: ids } })]);
    expect(await conn('leads').whereIn('id', ids).orderBy('id')).toEqual(before);
    expect(await conn('ai_incidents').where({ evidence_type: 'owner_answer' }).pluck('incident_key')).toEqual([`lead:${ids[1]}`]);
    expect(await mine('repeated_leads')).toEqual([]);
    expect(await say(key, 'right')).toBe(false);
  });

  test('audits show only what found a problem, and one put away returns when the agent misses again', async () => {
    missedAgents.mockResolvedValue([{ job: 'sample-job', name: 'Sample agent', last: daysAgo(2) }]);
    savedLines.mockResolvedValue([{ title: 'PAY CHECK', lines: ['Two shifts have no end.'], need: 'fix' }, { title: 'ALL GOOD', lines: ['Nothing.'] }]);
    const { audits } = await list();
    expect(audits.map(({ title, fact }) => [title, fact]).sort()).toEqual([['Pay check', 'Two shifts have no end.'], ['Sample agent did not run', 'Last good run']]);
    const missed = audits.find(({ kind }) => kind === 'missed_run');
    expect(await say(missed.key, 'right')).toBe(false);
    expect(await say(missed.key, 'done')).toBe(true);
    expect((await list()).audits.map(({ title }) => title)).toEqual(['Pay check']);
    missedAgents.mockResolvedValue([{ job: 'sample-job', name: 'Sample agent', last: daysAgo(1) }]);
    expect((await list()).audits).toHaveLength(2);
  });

  test('a call shows once two models agreed it was a mistake, never on one model\'s word', async () => {
    const { id } = await call(await person(), {});
    const incident = (disposition, mode) => conn('ai_incidents').insert({ area: 'calls', evidence_type: 'call_audit_finding', evidence_id: randomUUID(), incident_key: String(id), disposition, surface: 'call_extraction', failure_mode: mode, adjudicated_at: daysAgo(1) });
    await incident('lead', 'is_spam_missed');
    await incident('confirmed_mistake', 'appointment_agreed_missed');
    expect((await list()).audits).toEqual([expect.objectContaining({ title: 'A visit agreed on a call was not saved', fact: 'Sample Harper' })]);
  });

  test('a source that cannot be read fails the read, so a broken check never looks clean', async () => {
    missedAgents.mockRejectedValue(new Error('down'));
    await expect(list()).rejects.toThrow('down');
  });
});
