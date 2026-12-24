/** Real Postgres: which calls a technician sees on their own number, and which voicemail they may play. */
const SKIP = !process.env.DATABASE_URL;
const describeDb = SKIP ? describe.skip : describe;

describeDb('missed calls on a technician\'s own number', () => {
  let trx;
  let service;
  const OWN = '+15555550100';
  const CALLER = '+15555550111';
  const VM = `RE${'a'.repeat(32)}`;
  let tech;
  const req = () => ({ techRole: 'technician', technicianId: tech });
  const call = async (over = {}) => (await trx('call_log').insert({
    direction: 'inbound', from_phone: CALLER, to_phone: OWN, status: 'no-answer', answered_by: 'missed',
    twilio_call_sid: `CA${Math.random().toString(16).slice(2).padEnd(32, '0')}`, created_at: new Date(Date.now() - 3600e3), ...over,
  }).returning('id'))[0].id;
  const voicemail = { status: 'completed', answered_by: 'voicemail', call_outcome: 'voicemail', recording_url: 'https://api.twilio.com/x', recording_sid: VM, metadata: { voicemail_recording_sid: VM }, transcription: 'private words' };
  const list = async () => (await service.listOwnMissedCalls(req(), OWN));

  beforeEach(async () => {
    jest.resetModules();
    const real = jest.requireActual('../models/db');
    trx = await real.transaction();
    jest.doMock('../models/db', () => trx);
    service = require('../services/tech-line-calls');
    [{ id: tech }] = await trx('technicians').insert({ name: 'Line Holder', role: 'technician', twilio_number: OWN, created_at: new Date(Date.now() - 400 * 86400e3) }).returning('id');
    await trx('technicians').where({ id: tech }).update({ twilio_number_assigned_at: new Date(Date.now() - 5 * 86400e3) });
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
    ['a voicemail from before this technician held the number', { ...voicemail, created_at: new Date(Date.now() - 6 * 86400e3) }],
    ['an answered call the processor labeled voicemail', { ...voicemail, metadata: {} }],
    ['an accepted call, voicemail recorder or not', { ...voicemail, metadata: { voicemail_recording_sid: VM, forward_acceptance: { accepted: true } } }],
    ['a call whose recording replaced the voicemail', { ...voicemail, recording_sid: `RE${'b'.repeat(32)}` }],
    ['a call from before this technician held the number', { created_at: new Date(Date.now() - 6 * 86400e3) }],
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

  test('the voicemail recorder\'s own callback is what makes a recording playable', async () => {
    const twilioSid = `CA${'c'.repeat(32)}`;
    const id = await call({ ...voicemail, metadata: { keep: 1 }, twilio_call_sid: twilioSid });
    expect(await service.ownVoicemailUrl(req(), OWN, id)).toBeNull();
    const app = require('express')();
    app.use(require('express').urlencoded({ extended: false }), require('../routes/twilio-voice-webhook'));
    const server = await new Promise((resolve) => { const up = app.listen(0, '127.0.0.1', () => resolve(up)); });
    try {
      const res = await fetch(`http://127.0.0.1:${server.address().port}/voicemail-complete`, { method: 'POST',
        body: new URLSearchParams({ CallSid: twilioSid, RecordingUrl: `https://api.twilio.com/2010-04-01/Accounts/AC1/Recordings/${VM}` }) });
      expect(res.status).toBe(200);
    } finally { await new Promise((resolve) => { server.close(resolve); }); }
    expect(await service.ownVoicemailUrl(req(), OWN, id)).toBe('https://api.twilio.com/x');
    expect((await trx('call_log').where({ id }).first('metadata')).metadata).toEqual({ keep: 1, voicemail_recording_sid: VM });
  });

  test('a number that moves starts again for its new holder', async () => {
    await call(voicemail);
    await trx('technicians').where({ id: tech }).update({ twilio_number: null });
    await trx('technicians').where({ id: tech }).update({ twilio_number: OWN });
    expect(await list()).toEqual([]);
  });

  test('a caller who hung up before the recorder is a missed call', async () => {
    const id = await call({ answered_by: 'voicemail', call_outcome: 'voicemail' });
    expect(await list()).toEqual([expect.objectContaining({ id, voicemail: null })]);
  });

  test('names a customer only when they are on the technician\'s route', async () => {
    const [{ id }] = await trx('customers').insert({ first_name: 'Avery', last_name: 'Example', phone: CALLER }).returning('id');
    await call({ customer_id: id });
    expect((await list())[0]).toMatchObject({ caller: '(555) 555-0111', customerId: null });
  });

  describe('the alert on the technician\'s phone', () => {
    const push = jest.fn(async () => ({ sent: 1 }));
    let off;
    const gate = process.env.GATE_TECH_LINES;
    const sweep = () => require('../services/tech-line-call-alerts').sweepTechLineCalls();
    const old = { updated_at: new Date(Date.now() - 6 * 60e3) };
    const pushed = () => push.mock.calls.map(([to, { title, techAlert }]) => [to, title, techAlert]);
    beforeEach(() => {
      process.env.GATE_TECH_LINES = 'true';
      push.mockClear();
      off = false;
      jest.doMock('../services/push-notifications', () => ({ sendToAdminUser: push }));
      jest.doMock('../services/tech-line', () => ({ ...jest.requireActual('../services/tech-line'),
        technicianForLine: async () => trx('technicians').where({ id: tech }).first(), holderOffToday: async () => off }));
    });

    afterEach(() => { if (gate === undefined) delete process.env.GATE_TECH_LINES; else process.env.GATE_TECH_LINES = gate; });

    test('nothing while technician numbers are switched off', async () => {
      const id = await call(voicemail);
      delete process.env.GATE_TECH_LINES;
      await sweep();
      expect(push).not.toHaveBeenCalled();
      expect((await trx('call_log').where({ id }).first()).metadata.tech_line_alerted_at).toBeUndefined();
    });

    test('one push per missed call or voicemail, however often the sweep runs', async () => {
      await call({ ...old, duration_seconds: 20 });
      await call({ ...voicemail, from_phone: '+15555550112' });
      await sweep();
      await sweep();
      expect(pushed().sort()).toEqual([
        [tech, 'Missed call from (555) 555-0111', 'tech_line_call'],
        [tech, 'Voicemail from (555) 555-0112', 'tech_line_voicemail'],
      ]);
    });

    test.each([
      ['a call that may still turn into a voicemail', { updated_at: new Date(), duration_seconds: 20 }],
      ['a stranger who hung up at once', { ...old, duration_seconds: 4 }],
      ['a stranger sent straight to silent voicemail who left nothing', { ...old, duration_seconds: 20, metadata: { spam_route: 'silent_voicemail' } }],
      ['a call the office marked as a robocall', { ...old, duration_seconds: 20, metadata: { missed_call_spam_wave: 'screen_quiet' } }],
      ['a number the spam check knows', { ...old, duration_seconds: 20, metadata: { addons: { results: { nomorobo_spamscore: { status: 'successful', result: { score: 1 } } } } } }],
      ['a call the office answered', { ...old, answered_by: 'human', status: 'completed', duration_seconds: 90 }],
      ['a call from this morning', { ...old, duration_seconds: 20, created_at: new Date(Date.now() - 3 * 3600e3) }],
    ])('says nothing about %s', async (_, over) => {
      await call(over);
      await sweep();
      expect(push).not.toHaveBeenCalled();
    });

    test('a caller who gave up at the press-1 screen stays quiet before the office pass has marked the call; a message rings', async () => {
      const gates = require('../config/feature-gates');
      jest.spyOn(gates, 'isEnabled').mockImplementation((name) => name === 'callPreconnectScreen');
      if (gates.callPreconnectScreenLive) jest.spyOn(gates, 'callPreconnectScreenLive').mockReturnValue(true);
      const id = await call({ ...old, duration_seconds: 20, metadata: { preconnect_screen: 'abandoned' } });
      await sweep();
      expect(push).not.toHaveBeenCalled();
      await trx('call_log').where({ id }).update({ ...voicemail, metadata: JSON.stringify({ ...voicemail.metadata, preconnect_screen: 'failed' }) });
      await sweep();
      expect(pushed()).toEqual([[tech, 'Voicemail from (555) 555-0111', 'tech_line_voicemail']]);
    });

    test('a wave of robocalls never crowds out an older real call', async () => {
      const spam = { addons: { results: { nomorobo_spamscore: { status: 'successful', result: { score: 1 } } } } };
      await call({ ...old, duration_seconds: 20, created_at: new Date(Date.now() - 60 * 60e3) });
      for (let n = 0; n < 20; n += 1) await call({ ...old, duration_seconds: 20, from_phone: `+155555502${10 + n}`, metadata: spam });
      await sweep();
      expect(pushed()).toEqual([[tech, 'Missed call from (555) 555-0111', 'tech_line_call']]);
    });

    test('stays quiet on a day off, and for an admin, who gets the office alert', async () => {
      await call(voicemail);
      off = true;
      await sweep();
      off = false;
      await sweep();
      await call({ ...voicemail, from_phone: '+15555550112' });
      await trx('technicians').where({ id: tech }).update({ role: 'admin' });
      await sweep();
      expect(push).not.toHaveBeenCalled();
    });
  });
});
