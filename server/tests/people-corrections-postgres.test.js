/** What people correct about a call's records reaches the correction loop, on real Postgres. Needs DATABASE_URL. Made-up people only. */
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const SKIP = !process.env.DATABASE_URL;

(SKIP ? describe.skip : describe)('people correcting what a call saved', () => {
  const db = require('../models/db');
  const { recordOwnerAnswer, recordCustomerFix, recordRepeatedLead } = require('../services/ai-incidents/people-corrections');
  const { proposeFromIncidents } = require('../services/ai-incidents/fix-proposals');
  const now = new Date();
  const daysAgo = (days) => new Date(now.getTime() - days * 86400000);
  let conn;
  const incidents = () => conn('ai_incidents').where({ surface: 'call_records' }).orderBy('failure_mode');
  const modes = async () => (await incidents()).map((row) => row.failure_mode);
  const lead = async (more = {}) => (await conn('leads').insert({ first_name: 'Sample', phone: '+15550700012', first_contact_channel: 'call', status: 'contacted', created_at: daysAgo(1), ...more }).returning('*'))[0];
  // A customer the way the call pipeline leaves one: the call names the customer it created.
  const fromCall = async (made = true, days = 1) => {
    const [customer] = await conn('customers').insert({ first_name: 'Sample', last_name: 'Harper', phone: '+15550700011', address_line1: '6200 Example Lane', city: 'Venice', state: 'FL', zip: '34285', created_at: daysAgo(days) }).returning('*');
    const [call] = await conn('call_log').insert({ customer_id: customer.id, direction: 'inbound', from_phone: customer.phone, created_at: daysAgo(days), metadata: JSON.stringify(made ? { created_customer_id: customer.id } : {}) }).returning('*');
    return { customer, call };
  };
  const fix = (customer, changes) => recordCustomerFix({ before: customer, after: { ...customer, ...changes }, now, conn });

  beforeEach(async () => { conn = await db.transaction(); });
  afterEach(() => conn.rollback());
  afterAll(() => db.destroy());

  test('a phone, name and address staff changed are three mistakes of that call, with no names kept', async () => {
    const { customer, call } = await fromCall();
    await fix(customer, { phone: '(555) 070-0099', first_name: 'Dana', address_line1: '12 Sample Ave' });
    expect(await modes()).toEqual(['wrong_address', 'wrong_name', 'wrong_phone']);
    const rows = await incidents();
    expect(rows.every((row) => row.incident_key === String(call.id) && row.disposition === 'confirmed_mistake')).toBe(true);
    expect(JSON.stringify(rows)).not.toMatch(/Dana|Harper|0700099|Sample Ave/);
  });

  test('the same words written another way, a filled blank and an untouched record teach nothing', async () => {
    const { customer } = await fromCall();
    await fix(customer, { phone: '555-070-0011', first_name: 'SAMPLE ', address_line1: '6200 Example Lane.' });
    await fix({ ...customer, last_name: null }, { last_name: 'Diaz' });
    expect(await incidents()).toEqual([]);
  });

  test.each([['address_line2', 'Apt 4', '#4', 'Unit 5'], ['city', 'Venice', 'VENICE ', 'Nokomis'], ['zip', '34285', '34285-1234', '34275']])('a corrected %s is a wrong address; the same one written another way is not', async (field, saved, sameThing, corrected) => {
    const customer = { ...(await fromCall()).customer, [field]: saved };
    await fix(customer, { [field]: sameThing });
    expect(await modes()).toEqual([]);
    await fix(customer, { [field]: corrected });
    expect(await modes()).toEqual(['wrong_address']);
  });

  test.each([['staff made the customer', false, 1], ['the customer is older than a month', true, 31]])('does not count when %s', async (_why, made, days) => {
    const { customer } = await fromCall(made, days);
    await fix(customer, { phone: '+15550700099' });
    expect(await incidents()).toEqual([]);
  });

  test('a mistake the owner and staff both report counts once, even when a later call raised the question', async () => {
    const { customer } = await fromCall();
    const [later] = await conn('call_log').insert({ customer_id: customer.id, direction: 'inbound', from_phone: customer.phone }).returning('id');
    await recordOwnerAnswer(conn, { key: `caller:${customer.id}`, kind: 'mixed_up_caller', refs: { customer_id: customer.id, call_id: later.id }, answer: 'wrong' });
    await fix(customer, { phone: '+15550700099' });
    await fix({ ...customer, phone: '+15550700099' }, { phone: '+15550700098' });
    expect(await modes()).toEqual(['wrong_phone']);
  });

  test('Duplicate counts only when another call from that number has a lead', async () => {
    const first = await lead({ status: 'duplicate', created_at: daysAgo(2) });
    await recordRepeatedLead({ lead: first, now, conn });
    expect(await incidents()).toEqual([]);
    const second = await lead({ phone: '(555) 070-0012', status: 'duplicate' });
    await recordRepeatedLead({ lead: { ...second, status: 'lost' }, now, conn });
    expect(await incidents()).toEqual([]);
    await recordRepeatedLead({ lead: second, now, conn });
    await recordRepeatedLead({ lead: { ...second, first_contact_channel: 'website' }, now, conn });
    await recordOwnerAnswer(conn, { key: 'leads:x', kind: 'repeated_leads', refs: { lead_ids: [first.id, second.id] }, answer: 'wrong' });
    expect((await incidents()).map((row) => row.incident_key)).toEqual([`lead:${first.id}`]);
  });

  test('one caller with extra leads is one mistake, whichever lead staff keep', async () => {
    const older = await lead({ status: 'duplicate', created_at: daysAgo(3) });
    const newer = await lead({ created_at: daysAgo(2) });
    await recordOwnerAnswer(conn, { key: 'leads:y', kind: 'repeated_leads', refs: { lead_ids: [older.id, newer.id] }, answer: 'wrong' });
    await recordRepeatedLead({ lead: older, now, conn });
    expect(await modes()).toEqual(['repeated_leads']);
  });

  test('Right is kept, and is never counted as a mistake', async () => {
    await recordOwnerAnswer(conn, { key: 'address:1', kind: 'shared_address', refs: { property_id: 'p-1' }, answer: 'right' });
    expect((await incidents()).map((row) => row.disposition)).toEqual(['not_a_mistake']);
  });

  test('five corrections of one kind become a proposal that says people confirmed it', async () => {
    for (let i = 0; i < 5; i += 1) await fix((await fromCall()).customer, { phone: `+1555070010${i}` });
    await proposeFromIncidents({ dbi: conn, area: 'calls', promptVersion: null, minEvidence: 5, now: new Date(Date.now() + 1000) });
    const [proposal] = await conn('ai_fix_proposals').where({ surface: 'call_records', failure_mode: 'wrong_phone' });
    expect(proposal).toMatchObject({ failure_mode: 'wrong_phone', fix_kind: 'tool', evidence_count: 5 });
    expect(proposal.proposal).toContain('Confirmed by the owner or staff.');
  });

  test('a record that cannot be written never reaches the save staff made', async () => {
    const { customer } = await fromCall();
    await expect(recordCustomerFix({ before: customer, after: { ...customer, phone: '+15550700099' }, now, conn: () => { throw new Error('down'); } })).resolves.toBeUndefined();
  });
});
