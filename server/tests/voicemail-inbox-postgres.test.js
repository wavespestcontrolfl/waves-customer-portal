/**
 * Communications -> Voicemail tab against live Postgres: the open count
 * (inbound voicemail, last 30 days, not Done, not returned, not dead air),
 * a call back or text back counting as done, and Mark done / Undo / Reopen
 * through the HTTP routes. Every row is synthetic, tagged with this run's
 * id, and removed afterwards. It refuses any database but a private QA one or CI's.
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || 'voicemail-inbox-postgres-only';

const { randomUUID } = require('crypto');

const SKIP = !process.env.DATABASE_URL;
const maybeDescribe = SKIP ? describe.skip : describe;

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
const mockActor = randomUUID();
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, res, next) => { req.technicianId = mockActor; req.techRole = 'admin'; next(); },
  requireAdmin: (req, res, next) => next(),
}));

afterAll(async () => { if (!SKIP) await require('../models/db').destroy(); });

maybeDescribe('voicemail inbox (live Postgres)', () => {
  const RUN = randomUUID().slice(0, 8);
  const DAY = 24 * 60 * 60 * 1000;
  const ago = (ms) => new Date(Date.now() - ms);
  const ids = { calls: [], customers: [], sms: [], emails: [] };
  let db;
  let server;
  let base;

  // No number twice in a run: a call back closes every open voicemail from its number, so a repeat changes the count.
  let nextPhone = 1000 + Math.floor(Math.random() * 1000);
  const phone = () => `+1941555${nextPhone++}`;

  async function call(fields) {
    const [row] = await db('call_log').insert({
      direction: 'inbound',
      answered_by: 'voicemail',
      from_phone: phone(),
      transcription: `Hi, please call me back about ants (${RUN})`,
      recording_url: 'https://example.invalid/recording',
      ...fields,
    }).returning('id');
    ids.calls.push(row.id);
    return row.id;
  }

  // A staff call back that reached the person (staff-contact.js personCallBack).
  const reachedCall = (to, fields = {}) => call({
    direction: 'outbound', answered_by: 'human', to_phone: to, from_phone: '+19412975749', source: 'admin-callback',
    v2_extraction_status: 'valid', ai_extraction_enriched: { meta: { is_voicemail: false } }, ...fields,
  });
  async function text(to, fields = {}) {
    const [row] = await db('sms_log').insert({
      direction: 'outbound', from_phone: '+19412975749', to_phone: to, message_body: `Returning your call (${RUN})`,
      status: 'delivered', metadata: { human_authored: 'true' }, ...fields,
    }).returning('id');
    ids.sms.push(row.id);
  }
  const madeCustomer = async (fields = {}) => {
    const [row] = await db('customers').insert({ first_name: 'Pat', last_name: `Synthetic${RUN}`, phone: phone(), email: `vm-${randomUUID()}@example.invalid`, ...fields }).returning(['id', 'email']);
    ids.customers.push(row.id);
    return row;
  };
  async function email(to, fields = {}) {
    const [row] = await db('emails').insert({ gmail_id: randomUUID(), gmail_thread_id: randomUUID(), from_address: 'office@wavespestcontrol.com',
      to_address: `Pat Synthetic <${to}>`, cc_address: '', bcc_address: '', label_ids: JSON.stringify(['SENT']), received_at: new Date(), ...fields }).returning(['id', 'gmail_id', 'gmail_thread_id']);
    ids.emails.push(row.id);
    return row;
  }
  async function portalMessage(customerId, fields = {}) {
    const thread = await db('conversations').where({ customer_id: customerId, channel: 'portal' }).first('id')
      || (await db('conversations').insert({ customer_id: customerId, channel: 'portal', our_endpoint_id: 'portal' }).returning('id'))[0];
    await db('messages').insert({ conversation_id: thread.id, channel: 'portal', direction: 'outbound', author_type: 'admin', body: 'Hello', ...fields });
  }
  const returnedFor = async (list) => (await (await fetch(`${base}/returned?ids=${list.join(',')}`)).json()).returned;

  // The count is company-wide; compare against the count before this run's rows.
  const count = async () => (await (await fetch(`${base}/summary`)).json()).count;

  beforeAll(async () => {
    const target = new URL(process.env.DATABASE_URL);
    const privateQa = /^\/waves_qa_[a-f0-9]{32}$/.test(target.pathname);
    const ci = process.env.CI === 'true' && ['localhost', '127.0.0.1'].includes(target.hostname) && target.pathname === '/waves_test';
    if (!privateQa && !ci) throw new Error('Use a private QA or isolated CI database');
    db = require('../models/db');
    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/api/admin/voicemail', require('../routes/admin-voicemail'));
    app.use((err, _req, res, _next) => res.status(500).json({ error: err.message }));
    server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    base = `http://127.0.0.1:${server.address().port}/api/admin/voicemail`;
  });

  afterAll(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    if (ids.calls.length) await db('call_log').whereIn('id', ids.calls).del();
    if (ids.sms.length) await db('sms_log').whereIn('id', ids.sms).del();
    if (ids.emails.length) await db('emails').whereIn('id', ids.emails).del();
    if (ids.customers.length) await db('customers').whereIn('id', ids.customers).del();
  });

  test('counts open inbound voicemail, never outbound, old, done, dead air or a sandbox test call', async () => {
    const before = await count();
    const [customer] = await db('customers').insert({ first_name: 'Pat', last_name: `Synthetic${RUN}`, phone: '+19415550199' }).returning('id');
    ids.customers.push(customer.id);
    await call({});
    await call({ answered_by: null, call_outcome: 'voicemail' });
    // A known customer's silent voicemail is never dead air.
    await call({ customer_id: customer.id, transcription: '[NO SPEECH]', recording_url: null });
    // A fresh hang-up still inside the 10-minute grace is not dead air yet.
    await call({ transcription: null, recording_url: null, created_at: ago(60 * 1000) });
    expect(await count()).toBe(before + 4);

    await call({ direction: 'outbound' });
    await call({ created_at: ago(31 * DAY) });
    await call({ voicemail_done_at: new Date() });
    await call({ answered_by: 'human' });
    await call({ transcription: '[NO SPEECH]' });
    await call({ source: require('../services/voice-agent/relay-protocol').VOICE_RELAY_SANDBOX_SOURCE });
    await call({ transcription: '[Recording had no usable speech: silence]' });
    await call({ transcription: '  ', recording_url: null, created_at: ago(11 * 60 * 1000) });
    expect(await count()).toBe(before + 4);
  });

  test('Mark done leaves the count and stamps the actor; Undo brings it back', async () => {
    const id = await call({});
    const before = await count();

    const done = await fetch(`${base}/${id}/done`, { method: 'POST' });
    expect(done.status).toBe(200);
    const body = await done.json();
    expect(body.id).toBe(id);
    expect(body.voicemail_done_at).toBeTruthy();
    expect(body.voicemail_done_by).toBe(mockActor);
    expect(await count()).toBe(before - 1);

    const undo = await fetch(`${base}/${id}/done`, { method: 'DELETE' });
    expect(undo.status).toBe(200);
    const undone = await undo.json();
    expect(undone).toMatchObject({ id, voicemail_done_at: null, voicemail_done_by: null });
    // The Voicemail tab compares this stamp with its reloaded list.
    expect(undone.voicemail_reopened_at).toBeTruthy();
    expect(await count()).toBe(before);
  });

  test('the Voicemail tab list (?voicemail=1) is voicemail only; without it the calls list is unchanged', async () => {
    const { whereVoicemailList } = require('../services/voicemail-inbox');
    const vm = await call({});
    const outcome = await call({ answered_by: 'human', call_outcome: 'voicemail' });
    const answered = await call({ answered_by: 'human' });
    const mine = [vm, outcome, answered];
    const read = (query) => db('call_log as cl').leftJoin('customers as c', 'cl.customer_id', 'c.id')
      .whereIn('cl.id', mine).modify(whereVoicemailList, query).pluck('cl.id');
    expect((await read({ voicemail: '1' })).sort()).toEqual([vm, outcome].sort());
    expect((await read({})).sort()).toEqual([...mine].sort());
  });

  test('a call back that reached the caller, or a delivered staff text, counts as done', async () => {
    const before = await count();
    const [calledPhone, textedPhone, rangOutPhone, botPhone, earlyPhone] = [phone(), phone(), phone(), phone(), phone()];
    const called = await call({ from_phone: calledPhone, created_at: ago(60 * 60 * 1000) });
    const texted = await call({ from_phone: textedPhone, created_at: ago(60 * 60 * 1000) });
    const rangOut = await call({ from_phone: rangOutPhone, created_at: ago(60 * 60 * 1000) });
    const bot = await call({ from_phone: botPhone, created_at: ago(60 * 60 * 1000) });
    const early = await call({ from_phone: earlyPhone, created_at: ago(60 * 60 * 1000) });
    expect(await count()).toBe(before + 5);

    await reachedCall(calledPhone.replace('+1', ''));
    await text(textedPhone);
    // Not a return: a call that hit their voicemail, an automated text, outreach before the voicemail.
    await reachedCall(rangOutPhone, { ai_extraction_enriched: { meta: { is_voicemail: true } } });
    await text(botPhone, { metadata: {} });
    await reachedCall(earlyPhone, { created_at: ago(2 * 60 * 60 * 1000) });

    expect(await count()).toBe(before + 3);
    const answered = await returnedFor([called, texted, rangOut, bot, early]);
    expect(answered.map(({ id, via }) => ({ id, via })).sort((a, b) => a.via.localeCompare(b.via)))
      .toEqual([{ id: called, via: 'call' }, { id: texted, via: 'text' }]);

    // Reopen: the earlier return no longer counts; a new one does.
    expect((await fetch(`${base}/${called}/done`, { method: 'DELETE' })).status).toBe(200);
    expect(await count()).toBe(before + 4);
    expect(await returnedFor([called])).toEqual([]);
    await reachedCall(calledPhone);
    expect(await count()).toBe(before + 3);
  });

  test('an email or a portal message a person sent the caller counts as done (owner 2026-12-28); an automatic one, the Waves AI, one to somebody else too, or one from before does not', async () => {
    const before = await count();
    const left = async (fields = {}) => {
      const customer = await madeCustomer(fields);
      return { ...customer, vm: await call({ customer_id: customer.id, created_at: ago(60 * 60 * 1000) }) };
    };
    const earlier = ago(2 * 60 * 60 * 1000);
    const [emailed, messaged, auto, ai, early, shared, uncaptured] = [await left(), await left(), await left(), await left(), await left(), await left(), await left()];
    const other = await madeCustomer();
    await email(emailed.email);
    await portalMessage(messaged.id);

    const sent = await email(auto.email);
    ids.emails.push((await db('emails').insert({ gmail_id: randomUUID(), gmail_thread_id: sent.gmail_thread_id, from_address: auto.email,
      label_ids: JSON.stringify(['INBOX']), draft_gmail_id: `auto_sent:${sent.gmail_id}`, received_at: earlier }).returning('id'))[0].id);
    await portalMessage(ai.id, { author_type: 'agent' });
    await portalMessage(early.id, { created_at: earlier });
    await email(early.email, { received_at: earlier });
    await email(shared.email, { cc_address: other.email });
    await email(uncaptured.email, { cc_address: null });

    expect(await count()).toBe(before + 5);
    expect((await returnedFor([emailed, messaged, auto, ai, early, shared, uncaptured].map((c) => c.vm))).map(({ id, via }) => ({ id, via }))
      .sort((a, b) => a.via.localeCompare(b.via))).toEqual([{ id: emailed.vm, via: 'email' }, { id: messaged.vm, via: 'portal' }]);
  });

  test('a customer address in a display name or a comment is no email to them; quoted and grouped real recipients are', async () => {
    const before = await count();
    const office = 'office@wavespestcontrol.com';
    const left = async () => { const c = await madeCustomer(); return { ...c, vm: await call({ customer_id: c.id, from_phone: c.phone, created_at: ago(60 * 60 * 1000) }) }; };
    const named = [(to) => `"${to}" <${office}>`, (to) => `${to} <${office}>`, (to) => `"Pat, \\"${to}\\"" <${office}>`, (to) => `<${office}> (${to})`];
    const reached = [(to) => `"Synthetic, Pat" <${to}>`, (to) => `<${office}>, ${to}`, (to) => `${office}, "Pat" <${to}>`];
    const callers = [];
    for (const header of [...named, ...reached]) {
      const customer = await left();
      callers.push(customer.vm);
      await email(customer.email, { to_address: header(customer.email) });
    }
    expect(await count()).toBe(before + named.length);
    expect((await returnedFor(callers)).map(({ id }) => id).sort()).toEqual(callers.slice(named.length).sort());
  });

  test('their later call that a person or the AI answered counts as done; a missed one, or one that asked for a callback itself, does not', async () => {
    const before = await count();
    const [answeredPhone, aiPhone, missedPhone, failedPhone] = [phone(), phone(), phone(), phone()];
    const answered = await call({ from_phone: answeredPhone, created_at: ago(60 * 60 * 1000) });
    const ai = await call({ from_phone: aiPhone, created_at: ago(60 * 60 * 1000) });
    const missed = await call({ from_phone: missedPhone, created_at: ago(60 * 60 * 1000) });
    const failed = await call({ from_phone: failedPhone, created_at: ago(60 * 60 * 1000) });
    const callIn = (from, fields = {}) => call({ from_phone: from, to_phone: '+19412975749', status: 'completed', answered_by: 'human',
      transcription: null, recording_url: null, ...fields });
    await callIn(answeredPhone);
    await callIn(aiPhone, { answered_by: 'ai_agent' });
    await callIn(missedPhone, { status: 'no-answer', answered_by: 'missed' });
    // The AI could not finish and filed the office a callback for that call (relay-conversation.js _fileFailureCallback).
    await callIn(failedPhone, { answered_by: 'ai_agent', voicemail_callback_alerted_at: new Date() });

    expect(await count()).toBe(before + 2);
    expect((await returnedFor([answered, ai, missed, failed])).map(({ id, via }) => ({ id, via })).sort((x, y) => x.via.localeCompare(y.via)))
      .toEqual([{ id: ai, via: 'ai_answered' }, { id: answered, via: 'answered' }]);
  });

  test('?waiting=1 lists every call still to return: voicemail and missed calls, one per caller, until Done or returned', async () => {
    const { whereVoicemailList } = require('../services/voicemail-inbox');
    const waiting = async (list) => (await db('call_log as cl').whereIn('cl.id', list).orderBy('cl.created_at')
      .modify(whereVoicemailList, { waiting: '1' }).pluck('cl.id'));
    // Numbers no other test here draws: a shared one would be the same caller.
    let last = 1000;
    const caller = () => `+1941556${last += 1}`;
    const HOUR = 60 * 60 * 1000;
    const missedCall = (fields = {}) => call({ answered_by: 'missed', status: 'no-answer', from_phone: caller(), transcription: null, recording_url: null, created_at: ago(HOUR), ...fields });
    const open = [await call({ from_phone: caller(), created_at: ago(3 * HOUR) }), await missedCall({ created_at: ago(2 * HOUR) }), await missedCall({ answered_by: null })];
    // Not waiting: an answered call, one still ringing, a robocall stopped at the screen, dead air, one made by us, and one with a recording.
    const never = [await call({ from_phone: caller(), answered_by: 'human' }), await missedCall({ answered_by: null, status: 'ringing', created_at: ago(1000) }),
      await missedCall({ metadata: { preconnect_screen: 'gated' } }), await call({ from_phone: caller(), transcription: '[NO SPEECH]' }),
      await missedCall({ direction: 'outbound' }), await missedCall({ recording_url: 'https://example.invalid/recording' })];
    expect(await waiting([...open, ...never])).toEqual(open);

    // The same caller tried twice: the later try stands for both, and Done on it leaves neither.
    const twice = caller();
    const [first, second] = [await missedCall({ from_phone: twice, created_at: ago(2 * HOUR) }), await missedCall({ from_phone: twice })];
    expect(await waiting([first, second])).toEqual([second]);
    const done = await fetch(`${base}/${second}/done`, { method: 'POST' });
    expect((await done.json()).voicemail_done_by).toBe(mockActor);
    expect(await waiting([first, second])).toEqual([]);
    await fetch(`${base}/${second}/done`, { method: 'DELETE' });
    expect(await waiting([first, second])).toEqual([second]);

    // A voicemail keeps its own row beside a later missed call, and a call back settles both.
    const both = caller();
    const [message, after] = [await call({ from_phone: both, created_at: ago(2 * HOUR) }), await missedCall({ from_phone: both })];
    expect(await waiting([message, after])).toEqual([message, after]);
    await reachedCall(both);
    expect(await waiting([message, after])).toEqual([]);
  });

  test('?promised=1 lists the calls with an open callback promise of ours', async () => {
    const { whereVoicemailList } = require('../services/voicemail-inbox');
    const promise = async (fields) => {
      const id = await call({ answered_by: 'human', created_at: ago(90 * DAY) });
      await db('call_commitments').insert({ call_log_id: id, commitment_key: 'k', party: 'waves', kind: 'callback', description: 'Call back', ...fields });
      return id;
    };
    const open = await promise({});
    const others = [await promise({ status: 'dismissed' }), await promise({ party: 'customer' }), await promise({ kind: 'other' }), await call({ answered_by: 'human' })];
    expect(await db('call_log as cl').whereIn('cl.id', [open, ...others]).modify(whereVoicemailList, { promised: '1' }).pluck('cl.id')).toEqual([open]);
  });

  test('refuses a call that is not a voicemail, an unknown id and a bad id', async () => {
    const answered = await call({ answered_by: 'human' });
    expect((await fetch(`${base}/${answered}/done`, { method: 'POST' })).status).toBe(404);
    expect((await db('call_log').where('id', answered).first()).voicemail_done_at).toBeNull();
    expect((await fetch(`${base}/${randomUUID()}/done`, { method: 'POST' })).status).toBe(404);
    expect((await fetch(`${base}/not-a-uuid/done`, { method: 'POST' })).status).toBe(400);
    expect((await fetch(`${base}/returned?ids=not-a-uuid`)).status).toBe(400);
  });
});
