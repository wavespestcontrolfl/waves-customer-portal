/**
 * Communications -> Voicemail tab against live Postgres: the open count
 * (inbound voicemail, last 30 days, not Done, not dead air) and Mark done /
 * Undo through the HTTP routes. Every row is synthetic, tagged with this run's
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
  const ids = { calls: [], customers: [] };
  let db;
  let server;
  let base;

  async function call(fields) {
    const [row] = await db('call_log').insert({
      direction: 'inbound',
      answered_by: 'voicemail',
      from_phone: `+1941555${String(Math.floor(Math.random() * 9000) + 1000)}`,
      transcription: `Hi, please call me back about ants (${RUN})`,
      recording_url: 'https://example.invalid/recording',
      ...fields,
    }).returning('id');
    ids.calls.push(row.id);
    return row.id;
  }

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
    if (ids.customers.length) await db('customers').whereIn('id', ids.customers).del();
  });

  test('counts open inbound voicemail, never outbound, old, done or dead air', async () => {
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
    expect(await undo.json()).toMatchObject({ id, voicemail_done_at: null, voicemail_done_by: null });
    expect(await count()).toBe(before);
  });

  test('refuses a call that is not a voicemail, an unknown id and a bad id', async () => {
    const answered = await call({ answered_by: 'human' });
    expect((await fetch(`${base}/${answered}/done`, { method: 'POST' })).status).toBe(404);
    expect((await db('call_log').where('id', answered).first()).voicemail_done_at).toBeNull();
    expect((await fetch(`${base}/${randomUUID()}/done`, { method: 'POST' })).status).toBe(404);
    expect((await fetch(`${base}/not-a-uuid/done`, { method: 'POST' })).status).toBe(400);
  });
});
