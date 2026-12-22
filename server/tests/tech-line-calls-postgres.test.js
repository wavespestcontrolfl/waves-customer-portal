/** Real Postgres: which calls a technician sees on their own number, and which voicemail they may play. */
const describeDb = process.env.DATABASE_URL ? describe : describe.skip;

describeDb('missed calls on a technician\'s own number', () => {
  let trx;
  let service;
  const OWN = '+15555550100';
  const CALLER = '+15555550111';
  let tech;
  const req = () => ({ techRole: 'technician', technicianId: tech });
  const call = async (over = {}) => (await trx('call_log').insert({
    direction: 'inbound', from_phone: CALLER, to_phone: OWN, status: 'no-answer', answered_by: 'missed',
    twilio_call_sid: `CA${Math.random().toString(16).slice(2).padEnd(32, '0')}`, created_at: new Date(Date.now() - 3600e3), ...over,
  }).returning('id'))[0].id;
  const voicemail = { status: 'completed', answered_by: 'voicemail', call_outcome: 'voicemail', recording_url: 'https://api.twilio.com/x', transcription: 'private words' };
  const list = async () => (await service.listOwnMissedCalls(req(), OWN));

  beforeEach(async () => {
    jest.resetModules();
    const real = jest.requireActual('../models/db');
    trx = await real.transaction();
    jest.doMock('../models/db', () => trx);
    service = require('../services/tech-line-calls');
    [{ id: tech }] = await trx('technicians').insert({ name: 'Line Holder', role: 'technician', created_at: new Date(Date.now() - 5 * 86400e3) }).returning('id');
    trx.realDb = real;
  });
  afterEach(async () => { const real = trx.realDb; await trx.rollback(); await real.destroy(); });

  test('lists an unanswered call and a voicemail on the number, with no call words', async () => {
    const missed = await call();
    const vm = await call(voicemail);
    const rows = await list();
    expect(rows.map((r) => r.id).sort()).toEqual([missed, vm].sort());
    expect(rows.find((r) => r.id === vm)).toMatchObject({ caller: '(555) 555-0111', customerId: null, voicemail: {} });
    expect(JSON.stringify(rows)).not.toMatch(/private words|twilio/);
  });

  test.each([
    ['a call to another number', { to_phone: '+15555550199' }],
    ['an answered call', { answered_by: 'human', status: 'completed' }],
    ['a call the AI took', { answered_by: 'unknown', call_outcome: 'ai_handled' }],
    ['a call from before this technician', { created_at: new Date(Date.now() - 6 * 86400e3) }],
    ['a voicemail the office marked Done', { ...voicemail, voicemail_done_at: new Date() }],
    ['an outbound call', { direction: 'outbound' }],
  ])('leaves out %s, and its recording', async (_, over) => {
    const id = await call({ recording_url: 'https://api.twilio.com/x', ...over });
    expect(await list()).toEqual([]);
    expect(await service.ownVoicemailUrl(req(), OWN, id)).toBeNull();
  });

  test('leaves out a call the person made again and reached someone', async () => {
    await call();
    await call({ status: 'completed', answered_by: 'human', created_at: new Date() });
    expect(await list()).toEqual([]);
  });

  test('plays only a voicemail', async () => {
    expect(await service.ownVoicemailUrl(req(), OWN, await call(voicemail))).toBe('https://api.twilio.com/x');
    expect(await service.ownVoicemailUrl(req(), OWN, await call({ recording_url: 'https://api.twilio.com/x' }))).toBeNull();
  });

  test('names a customer only when they are on the technician\'s route', async () => {
    const [{ id }] = await trx('customers').insert({ first_name: 'Avery', last_name: 'Example', phone: CALLER }).returning('id');
    await call({ customer_id: id });
    expect((await list())[0]).toMatchObject({ caller: '(555) 555-0111', customerId: null });
  });
});
