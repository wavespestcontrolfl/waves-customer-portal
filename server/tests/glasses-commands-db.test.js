/** Commands from the glasses (GATE_GLASSES_COMMANDS) against real Postgres: the real pass, door, login, card store and
 * Intelligence Bar. Only the model and Apple's push are scripted. Run with IB_TEST_DATABASE_URL naming an isolated
 * waves_ib_platform_* database (CI: waves_test). Made-up people only. */
const crypto = require('crypto');
const { testPhone } = require('./helpers/test-phone');
const mockModel = jest.fn();
const mockPush = jest.fn(async () => ({ ok: true }));
jest.mock('@anthropic-ai/sdk', () => jest.fn().mockImplementation(() => ({ messages: { create: mockModel } })));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
const mockS3 = jest.fn(async () => ({}));
jest.mock('@aws-sdk/client-s3', () => {
  const actual = jest.requireActual('@aws-sdk/client-s3');
  return { ...actual, S3Client: jest.fn(() => ({ send: (...args) => mockS3(...args) })) };
});
jest.mock('../services/apns', () => ({ ...jest.requireActual('../services/apns'), send: (...args) => mockPush(...args) }));

const databaseUrl = process.env.IB_TEST_DATABASE_URL;
const suite = databaseUrl ? describe : describe.skip;

suite('commands from the glasses', () => {
  let db, jwt, server, origin, owner, sid, staff, pass, MODELS, VoiceFast, addDays;
  const made = { customers: [], visits: [] };
  const originalEnv = { ...process.env };
  const tag = crypto.randomUUID().slice(0, 6).replace(/\d/g, (d) => 'ghijklmnop'[d]);
  const name = `Glassfix${tag}`;
  const uuid = () => crypto.randomUUID();

  const empty = () => Object.fromEntries(Object.entries(VoiceFast.SCHEMA.properties).map(([k, v]) => [k, v.type === 'number' ? 0 : v.type === 'boolean' ? false : '']));
  const heard = (fields) => ({ stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify({ ...empty(), ...fields }) }], usage: { input_tokens: 1800, output_tokens: 200 } });
  const unknown = () => heard({ action: 'none' });
  const words = (text, usage = { input_tokens: 10000, output_tokens: 100 }) => ({ stop_reason: 'end_turn', content: [{ type: 'text', text }], usage });
  const uses = (tool, input) => ({ stop_reason: 'tool_use', content: [{ type: 'tool_use', id: uuid(), name: tool, input }], usage: { input_tokens: 10000, output_tokens: 100 } });
  const longCalls = () => mockModel.mock.calls.map(([params]) => params).filter((params) => params.model !== MODELS.VOICE_COMMAND);

  const send = async (method, path, token, body, signal) => {
    const response = await fetch(`${origin}${path}`, { method, signal, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
    const text = await response.text();
    let parsed = null;
    try { parsed = JSON.parse(text); } catch { /* not every refusal is JSON */ }
    return { status: response.status, body: parsed };
  };
  const say = (text, over = {}, token = pass) => send('POST', '/api/glasses/command', token, { id: uuid(), words: text, at: Date.now(), ...over });
  const press = ({ cardId, cardHash }, token = pass) => send('POST', '/api/glasses/press', token, { cardId, cardHash });
  const signIn = (over = {}) => jwt.sign({ type: 'access', tokenVersion: 1, technicianId: owner, role: 'admin', sid, jti: uuid(), ...over }, process.env.JWT_SECRET, { expiresIn: '1h' });
  const turnOn = async (token = staff) => (await send('POST', '/api/admin/glasses/pass', token, { on: true })).body.pass;
  const rows = () => db('glasses_commands').orderBy('seq', 'desc');
  const visitDay = async (id) => (await db('scheduled_services').where({ id }).first(db.raw("to_char(scheduled_date, 'YYYY-MM-DD') AS day"))).day;

  async function visitFor(first, days = 3) {
    const id = uuid(); const visitId = uuid();
    made.customers.push(id); made.visits.push(visitId);
    await db('customers').insert({ id, first_name: first, last_name: name, phone: testPhone(), address_line1: `${100 + made.customers.length} Example Street`, city: 'Bradenton', state: 'FL', zip: '34202', active: true });
    await db('scheduled_services').insert({ id: visitId, customer_id: id, scheduled_date: addDays(days), window_start: '09:00', window_end: '10:00', service_type: 'Quarterly Pest Control Service', status: 'confirmed', is_recurring: false });
    return { id, visitId };
  }
  const moveOf = (first) => heard({ action: 'move_visit', person: `${first} ${name}`, day: addDays(1), time: '15:00' });
  async function moveCard(first) {
    const { visitId } = await visitFor(first);
    mockModel.mockResolvedValueOnce(moveOf(first));
    const { body } = await say(`Move ${first} ${name} to tomorrow at three`);
    expect(body).toMatchObject({ cardId: expect.any(String) });
    return { visitId, ...body };
  }

  beforeAll(async () => {
    const parsed = new URL(databaseUrl);
    const ci = process.env.CI === 'true' && parsed.hostname === 'localhost' && parsed.pathname === '/waves_test';
    if (!ci && !/^\/waves_ib_platform_[a-z0-9_]+$/.test(parsed.pathname)) throw new Error('An isolated IB development database is required');
    Object.assign(process.env, { DATABASE_URL: databaseUrl, NODE_ENV: 'test', JWT_SECRET: crypto.randomBytes(32).toString('hex'), ANTHROPIC_API_KEY: 'scripted-model-only',
      GATE_IB_PLATFORM: 'true', GATE_IB_THREADS: 'true', GATE_IB_WRITES_DISABLED: 'false', GATE_IB_OWNER_DIRECT: 'true', GATE_IB_VOICE_FAST: 'true', GATE_GLASSES_COMMANDS: 'true' });
    db = require('../models/db');
    jwt = require('jsonwebtoken');
    MODELS = require('../config/models');
    VoiceFast = require('../services/intelligence-bar/voice-fast');
    const { etDateString, addETDays } = require('../utils/datetime-et');
    addDays = (n) => etDateString(addETDays(new Date(), n));
    owner = uuid();
    process.env.IB_FULL_ACCESS_EMAILS = `owner-${owner.slice(0, 8)}@synthetic.test`;
    await db('technicians').insert({ id: owner, name: 'Synthetic glasses owner', email: process.env.IB_FULL_ACCESS_EMAILS, role: 'admin', active: true, auth_token_version: 1 });
    for (const [model, input, output, write] of [[MODELS.VOICE_COMMAND, 0.1, 0.5, 0.2], [MODELS.FLAGSHIP, 5, 25, 10], [MODELS.WORKHORSE, 3, 15, 6]]) {
      await db('llm_model_prices').insert({ model_key: model, provider: 'anthropic', source: 'test', source_model_id: model, input_per_mtok: input, output_per_mtok: output, cache_write_per_mtok: write, fetched_at: db.fn.now() }).onConflict('model_key').merge();
    }
    const express = require('express');
    const app = express();
    const door = require('../routes/glasses-commands');
    app.use('/api/glasses', ...door.glassesDarkGuard, ...door.glassesPreParsers);
    app.use(express.json());
    app.use('/api/glasses', door);
    app.use('/api/admin/glasses', require('../routes/admin-glasses'));
    app.use('/api/admin/intelligence-bar', require('../routes/admin-intelligence-bar'));
    app.use('/api/admin/customers', require('../routes/admin-customers'));
    app.use('/api/admin/invoices', require('../routes/admin-invoices'));
    app.use('/api/admin/payments', require('../routes/admin-payments-reconcile'));
    app.use('/api/stripe/terminal', require('../routes/stripe-terminal'));
    app.use('/api/customer-only', require('../middleware/auth').authenticate, (req, res) => res.json({ in: true }));
    app.use((err, req, res, next) => res.status(500).json({ error: err.message }));
    server = await new Promise((resolve) => { const running = app.listen(0, '127.0.0.1', () => resolve(running)); });
    origin = `http://127.0.0.1:${server.address().port}`;
  }, 60000);
  beforeEach(async () => {
    mockModel.mockReset();
    mockPush.mockClear();
    process.env.GATE_GLASSES_COMMANDS = 'true';
    await db('voice_command_log').del();
    await db('technicians').where({ id: owner }).update({ auth_token_version: 1, employment_status: 'active', role: 'admin' });
    sid = uuid();
    staff = signIn();
    pass = await turnOn();
  });
  afterAll(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    try {
      await db('voice_command_log').del();
      await db('llm_model_prices').whereIn('model_key', [MODELS.VOICE_COMMAND, MODELS.FLAGSHIP, MODELS.WORKHORSE]).where({ source: 'test' }).del();
      await db('push_subscriptions').where({ admin_user_id: owner }).del();
      await db('glasses_passes').where({ technician_id: owner }).del();
      await db('scheduled_service_photo_staging').whereIn('scheduled_service_id', made.visits).del();
      await db('reschedule_log').whereIn('scheduled_service_id', made.visits).del();
      await db('scheduled_services').whereIn('id', made.visits).del();
      await db('customers').whereIn('id', made.customers).update({ deleted_at: db.fn.now(), active: false });
      await db('technicians').where({ id: owner }).update({ active: false });
    } finally {
      if (db) await db.destroy(); // an open pool keeps jest, and its machine-wide test slot, forever
    }
    for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key];
    Object.assign(process.env, originalEnv);
  }, 30000);

  describe('the pass', () => {
    test('a staff sign-in, a changed pass or an MCP key does not open the door', async () => {
      const forged = jwt.sign(jwt.decode(pass), 'another-secret');
      const { signMcpAdminKey } = require('../services/mcp-admin-key');
      for (const token of [staff, forged, `${pass}x`, signMcpAdminKey({ technicianId: owner, tokenVersion: 1, jti: uuid() }, process.env.JWT_SECRET)]) {
        expect(await say('hello', {}, token)).toMatchObject({ status: 401, body: { say: 'Commands are off. Open Waves on your phone and turn them on.' } });
      }
      expect(mockModel).not.toHaveBeenCalled();
    });

    test.each([
      ['a sign-out', () => require('../services/staff-token-revocation').revokeStaffToken({ jti: sid, technicianId: owner, expiresAt: new Date(Date.now() + 3600e3) })],
      ['a password change', () => db('technicians').where({ id: owner }).update({ auth_token_version: 2 })],
      ['the account switched off', () => db('technicians').where({ id: owner }).update({ employment_status: 'inactive' })],
      ['the login no longer an admin', () => db('technicians').where({ id: owner }).update({ role: 'technician' })],
      ['turning it off on this iPhone', () => send('DELETE', '/api/admin/glasses/pass', staff)],
      ['a week without the page', () => db('glasses_passes').where({ session_sid: sid }).update({ expires_at: db.raw("now() - interval '1 second'") })],
    ])('ends with %s, for a command and for a press', async (_label, stop) => {
      mockModel.mockResolvedValueOnce(heard({ action: 'move_visit', person: 'Nobody Known' }));
      expect((await say('Move nobody')).status).toBe(200);
      await stop();
      mockModel.mockClear();
      expect((await say('Move nobody')).status).toBe(401);
      expect((await press({ cardId: uuid(), cardHash: 'a'.repeat(64) })).status).toBe(401);
      expect(mockModel).not.toHaveBeenCalled();
    });

    test('with the switch off there is no door', async () => {
      process.env.GATE_GLASSES_COMMANDS = 'false';
      expect(await say('hello')).toMatchObject({ status: 404, body: { error: 'Not found' } });
      expect((await press({ cardId: uuid(), cardHash: 'a'.repeat(64) })).status).toBe(404);
    });
  });

  // Owner "Yes, add 3 through 8." 2026-12-28. A made-up technician and this test database only: nothing leaves it.
  describe('a spoken SOS', () => {
    const bell = () => db('notifications').whereRaw("metadata->>'ownerAlert' = 'tech-sos' AND metadata->>'technicianId' = ?", [owner]).orderBy('created_at', 'desc');
    const SOS_GATES = ['GATE_GLASSES_SOS', 'GATE_OPS_DIGESTS_IN_APP', 'GATE_AGENT_ACTIVITY'];
    beforeEach(async () => {
      for (const gate of SOS_GATES) process.env[gate] = 'true';
      await db('technicians').where({ id: owner }).update({ name: 'Ada' });
    });
    afterEach(async () => {
      for (const gate of SOS_GATES) delete process.env[gate];
      await bell().clearOrder().del();
      await db('technicians').where({ id: owner }).update({ name: 'Synthetic glasses owner' });
    });

    test('rings the office bell once with the visit and what happened, and asks no model, spends nothing, texts nobody', async () => {
      const [id, visitId] = [uuid(), uuid()];
      const first = await say('S.O.S. I got stung and I feel dizzy.', { id, visitId });
      expect(first).toEqual({ status: 200, body: { ends: null, say: 'If this is an emergency, call 911 yourself now. An SOS is in the office bell, with this visit. Nobody may have seen it yet.' } });
      expect(await say('S.O.S. I got stung and I feel dizzy.', { id, visitId })).toEqual(first);
      const alerts = await bell();
      expect(alerts).toHaveLength(1);
      expect(alerts[0]).toMatchObject({ recipient_type: 'admin', done_at: null, link: `/admin/schedule?appointment=${visitId}`, metadata: expect.objectContaining({ severity: 'needs-you', audience: 'owner', from: 'glasses', serviceId: visitId }) });
      expect(alerts[0].metadata.feed).not.toBe('activity');
      expect(alerts[0].body).toContain('I got stung and I feel dizzy');
      expect(mockModel).not.toHaveBeenCalled();
      expect(mockPush).not.toHaveBeenCalled();
      expect(await db('voice_command_log')).toHaveLength(0);
      const [row] = await rows();
      expect(row).toMatchObject({ request_id: id, outcome: 'sos', card_id: null });
      expect(JSON.stringify(row)).not.toContain('stung');
    });

    test('without a visit it says that nobody knows where he is', async () => {
      expect((await say('Emergency')).body.say).toBe('If this is an emergency, call 911 yourself now. An SOS is in the office bell. It does not say where you are. Nobody may have seen it yet.');
    });

    test('with where the iPhone was, the alert has it and he hears so; a bad position never holds the alert back', async () => {
      const place = { lat: 27.3364, lng: -82.5307, accuracy: 8, at: Date.now() - 60000 };
      expect((await say('SOS, I fell', { place })).body.say).toBe('If this is an emergency, call 911 yourself now. An SOS is in the office bell, with the last known location of your phone. Nobody may have seen it yet.');
      const [alert] = await bell();
      expect(alert.metadata.place).toEqual({ ...place, at: new Date(place.at).toISOString() });
      expect(alert.detail).toMatch(/Phone was here at \d{1,2}:\d{2} [AP]M, within 26 ft: https:\/\/www\.google\.com\/maps\/search\/\?api=1&query=27\.3364,-82\.5307/);
      const [audit] = await db('audit_log').where({ actor_id: owner, action: 'tech_sos_alert', resource_id: alert.metadata.incidentId });
      expect(audit.metadata).toMatchObject({ hasPlace: true });
      expect(JSON.stringify(audit)).not.toContain('27.3364');
      expect((await say('SOS', { place: { lat: 'x' } })).body.say).toContain('It does not say where you are.');
      expect((await bell())[0].metadata.place).toBeUndefined();
    });

    test('when no row reaches the bell he hears that the office was not alerted', async () => {
      process.env.GATE_OPS_DIGESTS_IN_APP = 'false';
      expect((await say('SOS')).body.say).toBe('The office was not alerted. If this is an emergency, call 911 yourself now.');
      expect(await bell()).toHaveLength(0);
    });

    test('a false alarm closes what he raised by voice, and never an SOS from the phone button', async () => {
      const { raiseTechSos } = require('../services/tech-sos-alert');
      await raiseTechSos({ technicianId: owner, techName: 'Ada', category: 'general', incidentId: uuid(), note: '', serviceId: null, occurredAt: new Date().toISOString() });
      await say('SOS');
      expect((await say('False alarm.')).body.say).toBe('I closed your SOS in the office bell. Someone may have seen it, so tell the office you are safe.');
      const alerts = await bell();
      expect(alerts.filter((alert) => alert.done_at)).toEqual([expect.objectContaining({ done_by: owner, resolution: 'Ada stood this SOS down through the glasses.' })]);
      expect(alerts.filter((alert) => !alert.done_at).map((alert) => alert.metadata.from)).toEqual([undefined]);
      expect((await say('Cancel the SOS')).body.say).toBe('No SOS from your glasses is open.');
      expect(mockModel).not.toHaveBeenCalled();
      expect(await db('audit_log').where({ actor_id: owner, action: 'tech_sos_stood_down' }).pluck('resource_id')).toEqual([alerts.find((alert) => alert.done_at).metadata.incidentId]);
    });

    test('the same "false alarm" sent again closes no SOS he raised since', async () => {
      const id = uuid();
      await say('SOS');
      await say('False alarm', { id });
      await say('SOS, I fell');
      expect((await say('False alarm', { id })).body.say).toBe('I have that one already. Look at your phone.');
      expect((await bell()).filter((alert) => !alert.done_at)).toEqual([expect.objectContaining({ body: expect.stringContaining('I fell') })]);
    });

    test('a name too long for the headline is cut, and the alert still goes out', async () => {
      const { raiseTechSos } = require('../services/tech-sos-alert');
      process.env.NODE_ENV = 'production'; // a broken wording rule throws in tests only
      try {
        const alert = await raiseTechSos({ technicianId: owner, techName: 'Ada Longname-Example', category: 'general', incidentId: uuid(), note: 'SOS', serviceId: null, occurredAt: new Date().toISOString(), fromGlasses: true });
        expect(alert).toMatchObject({ ok: true, channel: 'in_app', id: expect.any(String) });
      } finally { process.env.NODE_ENV = 'test'; }
      expect((await bell())[0].title).toContain('Ada Longname-Example triggered SOS');
    });

    test('with its own switch off the words go to the bar like any other', async () => {
      process.env.GATE_GLASSES_SOS = 'false';
      mockModel.mockResolvedValueOnce(unknown()).mockResolvedValueOnce(words('What happened?'));
      await say('SOS');
      expect(mockModel).toHaveBeenCalled();
      expect(await bell()).toHaveLength(0);
    });

    test('an iPhone that stopped waiting gets the sentence itself, with a sound', async () => {
      await db('push_subscriptions').where({ admin_user_id: owner }).del();
      await db('push_subscriptions').insert({ admin_user_id: owner, role: 'admin', platform: 'ios', device_token: uuid(), active: true, staff_token_version: 1,
        subscription_data: JSON.stringify({ topic: require('../services/apns').STAFF_APP_BUNDLE_ID, environment: 'production', session_sid: sid, session_exp: Math.floor(Date.now() / 1000) + 3600 }) });
      const gone = new AbortController();
      const wait = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
      await db.transaction(async (trx) => {
        await trx.raw('LOCK TABLE notifications IN EXCLUSIVE MODE'); // the bell is slow
        const asked = send('POST', '/api/glasses/command', pass, { id: uuid(), words: 'SOS', at: Date.now() }, gone.signal).catch(() => 'gone');
        await wait(500);
        gone.abort();
        expect(await asked).toBe('gone');
        await wait(100);
      });
      for (let i = 0; i < 100 && !mockPush.mock.calls.length; i += 1) await wait(50);
      expect(mockPush.mock.calls.map(([, notice]) => notice)).toEqual([expect.objectContaining({ silent: false, body: expect.stringContaining('call 911 yourself now. An SOS is in the office bell.') })]);
    }, 30000);

    test('a press after an SOS confirms no older card', async () => {
      const { visitId, cardId, cardHash } = await moveCard('Sos');
      await db('glasses_commands').where({ card_id: cardId }).update({ ends: 'press', press_until: db.raw("now() + interval '60 seconds'") });
      await say('SOS');
      expect((await press({ cardId, cardHash })).body.done).toBe(false);
      expect(await visitDay(visitId)).toBe(addDays(3));
    }, 30000);
  });

  describe('a command', () => {
    test('a spoken move makes one card, moves nothing, and is logged without his words', async () => {
      const { visitId, say: said, ends, cardId, cardHash } = await moveCard('Ada');
      expect(said).toMatch(new RegExp(`^Move Ada ${name}.* at 3 PM\\..*It waits on your phone\\.$`));
      expect(ends).toBe('phone');
      expect(await visitDay(visitId)).toBe(addDays(3));
      const card = await db('ib_pending_actions').where({ id: cardId }).first();
      expect(card).toMatchObject({ tool_name: 'reschedule_appointment', status: 'pending' });
      const [row] = await rows();
      expect(row).toMatchObject({ outcome: 'card', action: 'reschedule_appointment', card_id: cardId, card_hash: cardHash, ends: 'phone' });
      expect(row.total_ms).toBeGreaterThan(0);
      expect(JSON.stringify(row)).not.toContain(name);
      expect(Number((await db('voice_command_log').where({ task_id: row.task_id }).first()).spent_usd)).toBeCloseTo(0.00028, 6);
    }, 30000);

    // Owner 2026-12-24: spoken words always show a card. In owner-direct mode the full bar saves a typed edit with none.
    test('the server marks the words as spoken itself: the full bar makes a card, whatever the phone sends', async () => {
      const { id } = await visitFor('Bea');
      mockModel.mockResolvedValueOnce(unknown())
        .mockResolvedValueOnce(uses('discover_capabilities', { query: 'update customer fields' }))
        .mockResolvedValueOnce(uses('update_customer', { customer_id: id, updates: { notes: 'Spoken note' } }))
        .mockResolvedValueOnce(words('Done.'));
      const { body } = await say(`update Bea ${name} notes`, { dictation_used: false });
      expect((await db('customers').where({ id }).first('crm_notes')).crm_notes).toBeNull();
      expect(body).toMatchObject({ ends: 'phone', cardId: expect.any(String) });
      expect(body.say).toMatch(/It waits on your phone\.$/);
    }, 30000);

    test('the same id runs once', async () => {
      const id = uuid();
      await visitFor('Cal');
      mockModel.mockResolvedValue(moveOf('Cal'));
      const both = await Promise.all([say(`Move Cal ${name} to tomorrow at three`, { id }), say(`Move Cal ${name} to tomorrow at three`, { id })]);
      expect(both.map(({ body }) => body)).toContainEqual(expect.objectContaining({ cardId: expect.any(String) }));
      expect(both.filter(({ body }) => body.say === 'I have that one already. Look at your phone.')).toHaveLength(1);
      expect(mockModel).toHaveBeenCalledTimes(1);
      expect(await rows().where({ request_id: id })).toHaveLength(1);
    }, 30000);

    test.each([['words two minutes old', { at: Date.now() - 200000 }, 409], ['no time', { at: undefined }, 409], ['no words', { words: ' ' }, 400], ['an id that is no UUID', { id: '1' }, 400], ['a visit that is no UUID', { visitId: 'x' }, 400], ['an id in a list', { id: [uuid()] }, 400], ['a visit in a list', { visitId: [uuid()] }, 400]])('%s never reach the bar', async (_label, over, status) => {
      expect((await say('hello', over)).status).toBe(status);
      expect(mockModel).not.toHaveBeenCalled();
    });

    describe('said with no signal and sent later', () => {
      const LATER = 5000; // said just before, so a run after midnight still has the same day
      const late = (text, over = {}) => say(text, { late: true, at: Date.now() - LATER, ...over });
      beforeEach(() => { process.env.GATE_GLASSES_LATE_COMMANDS = 'true'; process.env.GATE_GLASSES_SOS = 'true'; });
      afterEach(() => { delete process.env.GATE_GLASSES_LATE_COMMANDS; delete process.env.GATE_GLASSES_SOS; });

      const note = (id) => uses('add_house_note', { customer_id: id, note: 'The gate sticks' });
      const waiting = async () => Number((await db('ib_pending_actions').where({ requested_by: owner, status: 'pending' }).count('* as n').first()).n);

      test('a house note makes a card, says from when it is, and the same id runs once', async () => {
        const { id: customer } = await visitFor('Ida');
        const id = uuid(), text = `House note for Ida ${name}: the gate sticks`;
        mockModel.mockResolvedValueOnce(uses('discover_capabilities', { query: 'house note' })).mockResolvedValueOnce(note(customer)).mockResolvedValueOnce(words('It waits on the card.'));
        const { body } = await late(text, { id });
        expect(body).toMatchObject({ cardId: expect.any(String), ends: 'phone', keep: true, say: expect.stringMatching(/^From \d+:\d\d [AP]M, with no signal\. .*It waits on your phone\.$/) });
        const asked = mockModel.mock.calls.length;
        expect((await late(text, { id })).body.say).toMatch(/I have that one already\. Look at your phone\.$/);
        expect(mockModel).toHaveBeenCalledTimes(asked);
      }, 30000);

      test.each([['first', true], ['after the card', false]])('whatever the model makes of allowed words, another change, asked for %s, is refused, the card beside it is taken back, and he says it again', async (_order, isFirst) => {
        const { id: customer, visitId } = await visitFor('Ivy');
        const text = `House note for Ivy ${name}: the gate sticks, and Friday fits better`;
        const before = await waiting();
        const find = (query) => uses('discover_capabilities', { query });
        const other = uses('assign_technician', { service_ids: [visitId], technician_name: 'Synthetic glasses owner' });
        mockModel.mockResolvedValueOnce(find('house note')).mockResolvedValueOnce(find('assign technician'));
        for (const step of isFirst ? [other, note(customer)] : [note(customer), other]) mockModel.mockResolvedValueOnce(step);
        mockModel.mockResolvedValue(words('Both wait on the card.'));
        const { body } = await late(text);
        mockModel.mockReset();
        expect(body).toMatchObject({ again: true, ends: null, say: expect.stringContaining('Nothing was done.') });
        expect(body).not.toHaveProperty('cardId');
        expect(await waiting()).toBe(before);
        expect((await rows())[0]).toMatchObject({ outcome: 'say_again' });
      }, 30000);

      test('the answer "say it again" was lost on its way: the same id gets it once more and runs nothing', async () => {
        const id = uuid(), text = 'Email Ida that I finished the treatment';
        const { body } = await late(text, { id });
        expect(body).toMatchObject({ again: true });
        expect((await late(text, { id })).body).toMatchObject({ again: true, ends: null, say: expect.stringContaining(`You said: ${text}. Nothing was done.`) });
        expect(mockModel).not.toHaveBeenCalled();
      });

      test('a late command that needs an answer is said again: his next words are for now', async () => {
        mockModel.mockResolvedValueOnce(words('Which house do you mean?'));
        expect((await late('Add a house note, the gate sticks')).body).toMatchObject({ again: true, ends: null });
        mockModel.mockResolvedValueOnce(unknown()).mockResolvedValueOnce(words('Which one?'));
        await say('Text her');
        expect(JSON.stringify(longCalls().at(-1).messages)).not.toContain('gate sticks');
      }, 30000);

      test.each([
        ['words that point at the moment', 'What is my next stop?', {}],
        ['a message', 'Email Ida that I finished the treatment', {}],
        ['a change that is not on the list', 'Move Ida to Friday', {}],
        ['words from another day', 'What did we use for Ida', { at: Date.now() - 26 * 60 * 60 * 1000 }],
        ['words that point at a place, with no visit open', 'Finish this visit', {}],
        ['a call for help', 'SOS', {}],
        ['the end of one', 'Cancel the SOS', {}],
        ['an undo', 'Undo', {}],
      ])('%s run nothing: he hears them again', async (_label, text, over) => {
        const { status, body } = await late(text, over);
        expect(status).toBe(200);
        expect(body).toMatchObject({ again: true, ends: null, say: expect.stringContaining(`You said: ${text.replace(/\?$/, '')}. Nothing was done.`) });
        expect(body).not.toHaveProperty('cardId');
        expect(mockModel).not.toHaveBeenCalled();
        expect((await rows())[0]).toMatchObject({ outcome: 'say_again', task_id: null });
      });

      test('it is not told of a question asked since, nor of the stop he is at now: only the visit of the moment he spoke', async () => {
        const { visitId } = await visitFor('Jan', 0);
        await db('scheduled_services').where({ id: visitId }).update({ technician_id: owner, status: 'on_site' });
        mockModel.mockResolvedValueOnce(unknown()).mockResolvedValueOnce(words('Which product do you mean?'));
        expect((await say('How much is there?')).body.say).toBe('Which product do you mean?');
        const told = async (ask, over) => {
          mockModel.mockReset();
          if (ask === say) mockModel.mockResolvedValueOnce(unknown());
          mockModel.mockResolvedValueOnce(words('It is on the list below.'));
          await ask('What is the gate like', over);
          return JSON.stringify(longCalls().at(-1).messages);
        };
        expect(await told(say)).toContain('current_stop_hint');
        expect(await told(late)).not.toMatch(new RegExp(`current_stop_hint|${visitId}|Which product`));
        expect(await told(late, { visitId })).toContain(visitId);
        await db('scheduled_services').where({ id: visitId }).update({ technician_id: null });
      }, 30000);

      test.each([['the switch off', () => { delete process.env.GATE_GLASSES_LATE_COMMANDS; }, {}], ['no `late` mark', () => {}, { late: undefined }], ['a time in the future', () => {}, { at: Date.now() + 600000 }],
        ['a time before any pass', () => {}, { at: Date.now() - 8 * 24 * 60 * 60 * 1000 }]])('%s: old words are refused as before', async (_label, change, over) => {
        change();
        const { status, body } = await late('Move Ida to Friday', { at: Date.now() - 200000, ...over });
        expect([status, body.say]).toEqual([409, 'That came too late. Say it again.']);
        expect(mockModel).not.toHaveBeenCalled();
      });

      test('the switch off: a kept command is refused also when it is only seconds old, never taken for one said now', async () => {
        delete process.env.GATE_GLASSES_LATE_COMMANDS;
        const { status, body } = await late('Text the customer I am on my way');
        expect([status, body.say]).toEqual([409, 'That came too late. Say it again.']);
        expect(mockModel).not.toHaveBeenCalled();
      });

      test('the iPhone is told it may keep words only while the switch is on', async () => {
        const answer = async () => { mockModel.mockResolvedValueOnce(unknown()).mockResolvedValueOnce(words('Which one?')); return (await say('Order it')).body; };
        expect(await answer()).toMatchObject({ keep: true });
        delete process.env.GATE_GLASSES_LATE_COMMANDS;
        expect(await answer()).not.toHaveProperty('keep');
      }, 30000);
    });

    test('every body is read as JSON of at most 16kb, whatever type it says', async () => {
      const raw = (type, body) => fetch(`${origin}/api/glasses/command`, { method: 'POST', headers: { Authorization: `Bearer ${pass}`, 'Content-Type': type }, body }).then((response) => response.status);
      expect(await raw('application/json', '{"id":')).toBe(400);
      expect(await raw('application/x-www-form-urlencoded', 'words=hello')).toBe(400);
      expect(await raw('application/x-www-form-urlencoded', `words=${'x'.repeat(20000)}`)).toBe(413);
      expect(await raw('application/json', JSON.stringify({ words: 'x'.repeat(20000) }))).toBe(413);
    });

    test('a full answer: only its first line, only from marked tools', async () => {
      mockModel.mockResolvedValueOnce(unknown()).mockResolvedValueOnce(uses('query_stock', {})).mockResolvedValueOnce(words('Two products are low.\n\n- Fixol'));
      expect((await say('what is low on stock')).body).toEqual({ say: 'Two products are low.', ends: null });
      expect(JSON.stringify(longCalls()[0].system)).toContain('SPOKEN THROUGH GLASSES');
      const { id } = await visitFor('Dee');
      mockModel.mockResolvedValueOnce(unknown()).mockResolvedValueOnce(uses('get_customer_detail', { customer_id: id })).mockResolvedValueOnce(words('Dee owes $120.'));
      expect((await say(`what does Dee ${name} owe`)).body).toEqual({ say: "It's on your phone.", ends: 'phone' });
    }, 30000);

    describe('answers about a stop, in sentences made by code', () => {
      const LOOKUPS = ['get_my_route', 'get_stop_details', 'get_service_history'];
      const ask = async (tool, input) => {
        mockModel.mockResolvedValueOnce(unknown()).mockResolvedValueOnce(uses(tool, input)).mockResolvedValueOnce(words('The gate code is 4821 and she owes $120.'));
        return (await say('tell me about it')).body;
      };
      const offered = () => longCalls()[0].tools.map((tool) => tool.name).filter((tool) => LOOKUPS.includes(tool)).sort();
      beforeEach(() => { process.env.GATE_GLASSES_ANSWERS = 'true'; });
      afterEach(() => { delete process.env.GATE_GLASSES_ANSWERS; });

      test('his next stop is his own, not another technician\'s earlier one', async () => {
        const other = await visitFor('Abe', 0);
        await db('scheduled_services').where({ id: other.visitId }).update({ window_start: '07:00' });
        const { visitId } = await visitFor('Bea', 0);
        await db('scheduled_services').where({ id: visitId }).update({ technician_id: owner });
        const { say: heardText, ends } = await ask('get_my_route', {});
        expect(heardText).toMatch(new RegExp(`^Your next stop is Bea ${name} at 9 AM, Quarterly Pest Control Service, \\d+ Example Street\\. It is your last one today\\.$`));
        expect(ends).toBeNull();
        expect((await rows())[0]).toMatchObject({ outcome: 'answered', action: 'get_my_route' });
        expect(offered()).toEqual(LOOKUPS.slice().sort());
        await db('scheduled_services').where({ id: visitId }).update({ status: 'cancelled' });
        expect((await ask('get_my_route', {})).say).toBe('You have no more stops today.');
      }, 30000);

      test('a visit on hold is no next stop, and asked for by name it is called on hold', async () => {
        const [held, open] = [await visitFor('Oona', 0), await visitFor('Pia', 0)];
        await db('scheduled_services').whereIn('id', [held.visitId, open.visitId]).update({ technician_id: owner });
        await db('scheduled_services').where({ id: held.visitId }).update({ window_start: '07:00', held_at: new Date() });
        process.env.GATE_VISIT_HOLD = 'true';
        try {
          expect((await ask('get_my_route', {})).say).toMatch(new RegExp(`^Your next stop is Pia ${name} .* It is your last one today\\.$`));
          expect((await ask('get_stop_details', { customer_id: held.id })).say).toBe(`Oona ${name}, Quarterly Pest Control Service today at 7 AM, on hold.`);
        } finally {
          delete process.env.GATE_VISIT_HOLD;
          await db('scheduled_services').whereIn('id', [held.visitId, open.visitId]).update({ status: 'cancelled' });
        }
      }, 30000);

      test('a stop: pets and access aloud, the code and the notes only on the phone', async () => {
        const { id, visitId } = await visitFor('Cal', 0);
        await db('scheduled_services').where({ id: visitId }).update({ notes: 'Unhappy about the last bill' });
        await db('property_preferences').insert({ customer_id: id, property_gate_code: '4821', pet_details: 'Two dogs in the yard', access_notes: 'Side gate, code 4821' });
        const answer = await ask('get_stop_details', { customer_id: id });
        expect(answer).toEqual({ say: `Cal ${name}, Quarterly Pest Control Service today at 9 AM. On your phone: a gate or door code and notes. Pets: Two dogs in the yard.`, ends: 'phone' });
        await db('property_preferences').where({ customer_id: id }).del();
      }, 30000);

      test('the last visit and what was used', async () => {
        const { id } = await visitFor('Deb');
        const [record] = await db('service_records').insert({ customer_id: id, technician_id: owner, service_type: 'Lawn Care', service_date: '2026-11-30', status: 'completed' }).returning('id');
        await db('service_products').insert({ service_record_id: record.id, product_name: 'Fixture Barrier', total_amount: 6, amount_unit: 'fl_oz' });
        expect(await ask('get_service_history', { customer_id: id })).toEqual({ ends: null,
          say: `The last report for Deb ${name} is from Monday, November 30, Lawn Care, by Synthetic glasses owner. Used 6 fluid ounces of Fixture Barrier.` });
        await db('service_products').where({ service_record_id: record.id }).del();
        await db('service_records').where({ id: record.id }).del();
      }, 30000);

      test('switched off, nothing of it is said or offered', async () => {
        delete process.env.GATE_GLASSES_ANSWERS;
        const { id } = await visitFor('Wyn', 0);
        expect(await ask('get_stop_details', { customer_id: id })).toEqual({ say: "It's on your phone.", ends: 'phone' });
        expect(offered()).toEqual([]);
        expect(JSON.stringify(longCalls()[0].system)).not.toContain('get_service_history');
      }, 30000);
    });

    test('a question he heard may be answered by the next command; any other command starts new', async () => {
      mockModel.mockResolvedValueOnce(unknown()).mockResolvedValueOnce(words('Which product do you mean?'));
      expect((await say('how much do we have')).body.say).toBe('Which product do you mean?');
      mockModel.mockResolvedValueOnce(unknown()).mockResolvedValueOnce(words('It is fine.'));
      await say('the first one');
      expect(JSON.stringify(longCalls().at(-1).messages)).toContain('Which product do you mean?');
      mockModel.mockResolvedValueOnce(unknown()).mockResolvedValueOnce(words('It is fine.'));
      await say('something else');
      expect(JSON.stringify(longCalls().at(-1).messages)).not.toContain('Which product do you mean?');
    }, 30000);

    test('the choices he heard are in the conversation his answer goes with, in the same order', async () => {
      await visitFor('Ida');
      await visitFor('Ida');
      mockModel.mockResolvedValueOnce(moveOf('Ida'));
      const { body } = await say(`Move Ida ${name} to tomorrow at three`);
      expect(body.say).toMatch(/\?.*; or .*\?$/);
      mockModel.mockResolvedValueOnce(unknown()).mockResolvedValueOnce(words('It is fine.'));
      await say('and what about the second one');
      const turn = longCalls().at(-1).messages.map((m) => JSON.stringify(m.content)).find((content) => content.includes('; or '));
      expect(turn).toContain(JSON.stringify(body.say).slice(1, -1));
    }, 30000);

    test('when the phone is gone, the work still ends and that iPhone gets one quiet notification with no name in it', async () => {
      const { STAFF_APP_BUNDLE_ID } = require('../services/apns');
      const device = (sessionSid, token) => ({ admin_user_id: owner, role: 'admin', platform: 'ios', active: true, device_token: token, staff_token_version: 1,
        subscription_data: JSON.stringify({ topic: STAFF_APP_BUNDLE_ID, environment: 'production', session_sid: sessionSid, session_exp: Math.floor(Date.now() / 1000) - 3600 }) }); // the page was open yesterday; the pass still stands
      await db('push_subscriptions').insert([device(sid, `this-${tag}`), device(uuid(), `other-${tag}`)]);
      await visitFor('Eve');
      let answer;
      mockModel.mockImplementationOnce(() => new Promise((resolve) => { answer = () => resolve(moveOf('Eve')); }));
      const gone = new AbortController();
      const id = uuid();
      const asked = send('POST', '/api/glasses/command', pass, { id, words: `Move Eve ${name} to tomorrow at three`, at: Date.now() }, gone.signal).catch(() => 'gone');
      const until = async (check) => { for (let i = 0; i < 200 && !check(); i += 1) await new Promise((resolve) => { setTimeout(resolve, 25); }); };
      await until(() => answer);
      gone.abort();
      expect(await asked).toBe('gone');
      await new Promise((resolve) => { setTimeout(resolve, 100); });
      answer();
      await until(() => mockPush.mock.calls.length);
      expect(mockPush).toHaveBeenCalledTimes(1);
      const [token, notice, route] = mockPush.mock.calls[0];
      expect(token).toBe(`this-${tag}`);
      expect(notice).toMatchObject({ silent: true, body: 'Your answer is ready.', url: `/admin/schedule?spoken=${id}` });
      expect(JSON.stringify(notice)).not.toContain(name);
      expect(route).toEqual({ topic: STAFF_APP_BUNDLE_ID, production: true });
      const holder = await require('../services/glasses-pass').holderOf(pass);
      await send('DELETE', '/api/admin/glasses/pass', staff);
      await require('../services/glasses-commands').tellPhone(holder, id);
      expect(mockPush).toHaveBeenCalledTimes(1); // turned off meanwhile: that iPhone hears nothing more
    }, 30000);

    test('a question he never heard is not answered by his next command', async () => {
      const Commands = require('../services/glasses-commands');
      const holder = await require('../services/glasses-pass').holderOf(pass);
      const question = () => mockModel.mockResolvedValueOnce(unknown()).mockResolvedValueOnce(words('Which product do you mean?'));
      question();
      const done = await Commands.run(holder, { id: uuid(), words: 'how much do we have' }); // saved, and the 24 seconds end before the answer goes out
      expect(done.answer.say).toBe('Which product do you mean?');
      expect((await rows())[0]).toMatchObject({ outcome: 'answered', asked_aloud: false });
      question();
      expect((await say('how much do we have')).body.say).toBe('Which product do you mean?');
      expect((await rows())[0]).toMatchObject({ outcome: 'answered', asked_aloud: true });
    }, 30000);

    test('the page gets the newest command with the session it ran in, so it can open what waits on the phone', async () => {
      const { cardId } = await moveCard('Rufus');
      const [row] = await rows();
      const { body } = await send('GET', '/api/admin/glasses/last', staff);
      expect(body.last).toMatchObject({ taskId: row.task_id, sessionId: jwt.decode(pass).passId, cardId, outcome: 'card' });
      const task = await send('GET', `/api/admin/intelligence-bar/tasks/${body.last.taskId}?session_id=${body.last.sessionId}`, staff);
      expect([task.status, JSON.stringify(task.body).includes(cardId)]).toEqual([200, true]);
      expect((await send('GET', '/api/admin/glasses/last', pass)).status).toBe(401);
      // A newer command without a task of its own (it runs still, or it failed at once) never shows the older card.
      const [newer] = await db('glasses_commands').insert({ pass_id: row.pass_id, request_id: uuid() }).returning('seq');
      expect((await send('GET', '/api/admin/glasses/last', staff)).body).toEqual({ last: null, running: true });
      // The notification of the older one opens the older one.
      expect((await send('GET', `/api/admin/glasses/last?command=${row.request_id}`, staff)).body.last).toMatchObject({ taskId: row.task_id, cardId });
      expect((await send('GET', `/api/admin/glasses/last?command=${uuid()}`, staff)).body).toEqual({ last: null, running: false });
      expect((await send('GET', '/api/admin/glasses/last?command=x', staff)).status).toBe(400);
      await db('glasses_commands').where({ seq: newer.seq }).update({ outcome: 'failed' });
      expect((await send('GET', '/api/admin/glasses/last', staff)).body).toEqual({ last: null, running: false });
    }, 30000);
  });

  // Owner 2026-12-30: "they should have access to the glasses".
  describe('a technician', () => {
    let tech, techStaff, techPass;
    const openLast = async (token = techStaff) => {
      const { last } = (await send('GET', '/api/admin/glasses/last', token)).body;
      return { last, task: last && await send('GET', `/api/admin/intelligence-bar/tasks/${last.taskId}?session_id=${last.sessionId}`, token) };
    };
    beforeEach(async () => {
      process.env.GATE_OFFICE_CHAT = 'true';
      tech = uuid();
      await db('technicians').insert({ id: tech, name: 'Bo', email: `tech-${tech.slice(0, 8)}@synthetic.test`, role: 'technician', active: true, auth_token_version: 1 });
      techStaff = signIn({ technicianId: tech, role: 'technician', sid: uuid() });
      techPass = await turnOn(techStaff);
    });
    afterEach(async () => {
      delete process.env.GATE_OFFICE_CHAT;
      await db('glasses_passes').where({ technician_id: tech }).del();
      await db('technicians').where({ id: tech }).update({ active: false, employment_status: 'inactive' });
    });

    test('is offered only a technician\'s tools, and the change waits on their own phone, never on a press', async () => {
      mockModel.mockResolvedValueOnce(uses('message_office', { message: 'The sprayer is leaking' })).mockResolvedValueOnce(words('It waits for your tap.'));
      const { body } = await say('Tell the office the sprayer is leaking', {}, techPass);
      expect(body).toMatchObject({ ends: 'phone', cardId: expect.any(String) });
      const { TECH_TOOLS } = require('../services/intelligence-bar/tech-tools');
      const { TECH_ACTION_TOOLS } = require('../services/intelligence-bar/tech-action-tools');
      const theirs = [...TECH_TOOLS, ...TECH_ACTION_TOOLS].map((tool) => tool.name);
      expect(longCalls()[0].tools.map((tool) => tool.name).filter((tool) => !theirs.includes(tool))).toEqual([]);
      expect((await press(body, techPass)).body).toMatchObject({ done: false });
      expect((await db('ib_pending_actions').where({ id: body.cardId }).first()).status).toBe('pending');

      const { last, task } = await openLast();
      expect(last).toMatchObject({ cardId: body.cardId, outcome: 'card' });
      expect([task.status, task.body.canContinue, task.body.pendingActions.map(({ id }) => id)]).toEqual([200, false, [body.cardId]]);
      const [card] = task.body.pendingActions;
      const confirmed = await send('POST', '/api/admin/intelligence-bar/confirm-action', techStaff, { pending_action_id: card.id, contract_hash: card.contract_hash });
      expect(confirmed).toMatchObject({ status: 200, body: { success: true } });
      expect((await openLast()).task.body).toMatchObject({ pendingActions: [], receipts: [expect.objectContaining({ outcome: 'completed' })] });
      expect((await openLast(staff)).last?.taskId).not.toBe(last.taskId);
      expect((await send('GET', `/api/admin/intelligence-bar/tasks/${last.taskId}?session_id=${last.sessionId}`, staff)).status).toBe(404);
    }, 60000);

    test('their SOS rings the office, and "false alarm" closes theirs and nobody else\'s', async () => {
      const gates = ['GATE_GLASSES_SOS', 'GATE_OPS_DIGESTS_IN_APP', 'GATE_AGENT_ACTIVITY'];
      gates.forEach((gate) => { process.env[gate] = 'true'; });
      const open = (id) => db('notifications').whereRaw("metadata->>'ownerAlert' = 'tech-sos' AND metadata->>'technicianId' = ?", [id]).whereNull('done_at').pluck('id');
      await db('technicians').where({ id: owner }).update({ name: 'Ada' });
      try {
        await say('SOS');
        const ownersOwn = await open(owner);
        expect((await say('SOS, I fell', {}, techPass)).body.say).toContain('An SOS is in the office bell');
        expect(await open(tech)).toHaveLength(1);
        expect((await say('False alarm', {}, techPass)).body.say).toContain('I closed your SOS');
        expect([await open(tech), await open(owner)]).toEqual([[], ownersOwn]);
        expect(ownersOwn.length).toBeGreaterThan(0);
      } finally {
        gates.forEach((gate) => { delete process.env[gate]; });
        await db('notifications').whereRaw("metadata->>'ownerAlert' = 'tech-sos'").whereRaw("metadata->>'technicianId' IN (?, ?)", [owner, tech]).del();
      }
    }, 30000);

    test('a question they heard is answered by the next command', async () => {
      mockModel.mockResolvedValueOnce(uses('offer_choices', { options: ['Ada', 'Bea'] })).mockResolvedValueOnce(words('Which customer do you mean?')).mockResolvedValueOnce(words('Ada it is.'));
      const { task } = await say('What about the customer', {}, techPass).then(() => openLast());
      expect(task.body.response).toEqual(expect.any(String));
      const [row] = await rows();
      await db('glasses_commands').where({ seq: row.seq }).update({ asked_aloud: true });
      await say('The first one', {}, techPass);
      expect(JSON.stringify(longCalls().at(-1).messages)).toContain('What about the customer');
    }, 30000);

    test('their long answers are paid from the same month, and stop with it', async () => {
      mockModel.mockResolvedValueOnce(words('You are clear.'));
      await say('How does it look', {}, techPass);
      const lanes = await db('voice_command_log').where({ lane: 'glasses_full_bar' });
      expect(lanes.length).toBe(2); // the round, and what was paid ahead
      expect(lanes.every((lane) => lane.spent_usd !== null)).toBe(true);
      await db('voice_command_log').insert({ lane: 'another_glasses_lane', model: 'x', month: addDays(0).slice(0, 7), reserved_usd: 23, spent_usd: 23 });
      mockModel.mockClear();
      expect((await say('And now', {}, techPass)).body).toEqual({ say: 'That one needs your phone.', ends: 'phone' });
      expect(mockModel).not.toHaveBeenCalled();
    }, 30000);

    test('a card made before the money ran out still waits on their phone', async () => {
      mockModel.mockImplementationOnce(async () => {
        await db('voice_command_log').insert({ lane: 'another_glasses_lane', model: 'x', month: addDays(0).slice(0, 7), reserved_usd: 22.9, spent_usd: 22.9 });
        return uses('message_office', { message: 'The hose is torn' });
      });
      expect((await say('Tell the office the hose is torn', {}, techPass)).body).toEqual({ say: 'That one needs your phone.', ends: 'phone' });
      expect(longCalls()).toHaveLength(1);
      const { last, task } = await openLast();
      expect(last).toMatchObject({ outcome: 'limit' });
      expect(task.body).toMatchObject({ response: expect.stringMatching(/reached their limit/), pendingActions: [{ tool: 'message_office' }] });
    }, 30000);
  });

  describe('the money of a long answer', () => {
    const spent = (usd) => db('voice_command_log').insert({ lane: 'another_glasses_lane', model: 'x', month: addDays(0).slice(0, 7), reserved_usd: usd, spent_usd: usd });
    const paid = () => db('voice_command_log').where({ lane: 'glasses_full_bar' }).orderBy('created_at');
    const ROUND = 0.05 + 0.0025;

    test('each round reserves its most before it starts and is settled after, and so are the calls of its tools', async () => {
      const before = [];
      const noting = (answer) => async () => { before.push((await paid()).map((row) => row.spent_usd)); return answer; };
      mockModel.mockResolvedValueOnce(unknown()).mockImplementationOnce(noting(uses('query_stock', {}))).mockImplementationOnce(noting(words('Two products are low.')));
      expect((await say('what is low on stock')).body.say).toBe('Two products are low.');
      expect(before).toEqual([[null, null], [null, expect.any(String), null]]); // the dollar paid ahead, then one more row for each round
      const all = await paid();
      expect(all.map((row) => row.model)).toEqual(['paid ahead', MODELS.FLAGSHIP, MODELS.FLAGSHIP]);
      expect(all.map((row) => Number(row.spent_usd))).toEqual([0, expect.closeTo(ROUND, 5), expect.closeTo(ROUND, 5)]);
      for (const row of all) expect(Number(row.reserved_usd)).toBeGreaterThan(Number(row.spent_usd));
      expect(new Set(all.map((row) => row.task_id))).toEqual(new Set([(await rows())[0].task_id]));
    }, 30000);

    test('a run that meets the limit half way stops there, as the limit and not as a broken model', async () => {
      await db('notifications').whereRaw("metadata->>'dedupeKey' = 'ib:model-failure'").del();
      mockModel.mockResolvedValueOnce(unknown()).mockImplementationOnce(async () => { await spent(22.9); return uses('query_stock', {}); });
      expect((await say('what is low on stock')).body).toEqual({ say: 'That one needs your phone.', ends: 'phone' });
      expect(longCalls()).toHaveLength(1);
      expect(await db('notifications').whereRaw("metadata->>'dedupeKey' = 'ib:model-failure'")).toHaveLength(0);
      const task = await db('ib_tasks').where({ id: (await rows())[0].task_id }).first('state', 'response');
      expect(task).toMatchObject({ state: 'responded', response: { spokenLimit: true, response: expect.stringMatching(/reached their limit/) } });
    }, 30000);

    test('an error of our own is not called the limit of the month', async () => {
      const llmCost = require('../services/llm-cost');
      const { loadPrices } = llmCost;
      let asked = 0; // for the short path, for the dollar paid ahead, then for the first long call
      const prices = jest.spyOn(llmCost, 'loadPrices').mockImplementation(async (...args) => { asked += 1; if (asked === 3) throw new Error('connection lost'); return loadPrices(...args); });
      mockModel.mockResolvedValueOnce(unknown());
      try { expect((await say('what is low on stock')).body.ends).toBe('phone'); } finally { prices.mockRestore(); }
      expect(longCalls()).toHaveLength(0);
      const task = await db('ib_tasks').where({ id: (await rows())[0].task_id }).first('state', 'response');
      expect(task.response.response).toBe('This one was not finished from the glasses. Ask it here.');
    }, 30000);

    test('a card made before the money ran out still waits on the phone', async () => {
      const { id } = await visitFor('Jo');
      mockModel.mockResolvedValueOnce(unknown()).mockResolvedValueOnce(uses('discover_capabilities', { query: 'update customer fields' }))
        .mockImplementationOnce(async () => { await spent(22.9); return uses('update_customer', { customer_id: id, updates: { notes: 'Spoken note' } }); });
      expect((await say(`update Jo ${name} notes`)).body).toEqual({ say: 'That one needs your phone.', ends: 'phone' });
      const { task_id: taskId, pass_id: session } = (await rows())[0];
      const { body } = await send('GET', `/api/admin/intelligence-bar/tasks/${taskId}?session_id=${session}`, staff);
      expect(body).toMatchObject({ taskState: 'awaiting_approval', response: expect.stringMatching(/reached their limit/) });
      expect(body.pendingActions).toHaveLength(1);
    }, 30000);

    test('the last $2 are for short commands: past the limit no long call is made, he is told once, a short command still works', async () => {
      await spent(22.5);
      const notices = () => db('notifications').whereRaw("metadata->>'dedupeKey' LIKE 'glasses-commands-limit:%'");
      await notices().del();
      for (let i = 0; i < 2; i += 1) {
        mockModel.mockResolvedValueOnce(unknown());
        expect((await say('something long')).body).toEqual({ say: 'That one needs your phone.', ends: 'phone' });
      }
      expect(longCalls()).toEqual([]);
      expect(await paid()).toEqual([]);
      expect((await rows())[0]).toMatchObject({ outcome: 'limit' });
      expect(await notices()).toHaveLength(1);
      expect((await moveCard('Fay')).cardId).toEqual(expect.any(String));
    }, 60000);

    test('the bar on his phone is not held to it', async () => {
      await spent(24.99);
      mockModel.mockResolvedValueOnce(words('Fine.'));
      const { body } = await send('POST', '/api/admin/intelligence-bar/query', staff, { prompt: 'hello there', context: 'schedule', session_id: uuid(), request_key: uuid(), pageData: { route: '/admin/schedule' } });
      expect(body.response).toBe('Fine.');
      expect(JSON.stringify(longCalls()[0].system)).not.toContain('SPOKEN THROUGH GLASSES');
      expect(await paid()).toEqual([]);
    }, 30000);
  });

  // These cards end on the phone; their rows are marked by hand to hold the door's own rules.
  describe('press twice', () => {
    beforeAll(() => { process.env.GATE_GLASSES_PRESS_FINISH = 'true'; });
    afterAll(() => { delete process.env.GATE_GLASSES_PRESS_FINISH; });
    const mark = (cardId, over = {}) => db('glasses_commands').where({ card_id: cardId }).update({ ends: 'press', press_until: db.raw("now() + interval '60 seconds'"), ...over });
    const notDone = { done: false, say: 'That did not go through. Look at your phone.' };

    test('says yes once to the newest marked card, and it moves', async () => {
      const card = await moveCard('Gil');
      await mark(card.cardId);
      const twice = await Promise.all([press(card), press(card)]);
      expect(twice.map(({ body }) => body.done).sort()).toEqual([false, true]);
      expect(twice.find(({ body }) => body.done).body.say).toBe('Done.');
      expect(await visitDay(card.visitId)).toBe(addDays(1));
      expect((await rows())[0]).toMatchObject({ press_outcome: 'completed' });
    }, 30000);

    test.each([
      ['a card that ends on the phone', (card) => mark(card.cardId, { ends: 'phone' })],
      ['a yes after its time', (card) => mark(card.cardId, { press_until: db.raw("now() - interval '1 second'") })],
      ['the switch for it off', async (card) => { await mark(card.cardId); process.env.GATE_GLASSES_PRESS_FINISH = 'false'; }],
      ['another hash', async (card) => { await mark(card.cardId); card.cardHash = 'b'.repeat(64); }],
      ['a card of an older command', async (card) => { await mark(card.cardId); mockModel.mockResolvedValueOnce(heard({ action: 'move_visit', person: 'Nobody Known' })); await say('Move nobody'); }],
    ])('%s is refused and moves nothing', async (_label, change) => {
      const card = await moveCard('Hal');
      await change(card);
      expect((await press(card)).body).toEqual(notDone);
      process.env.GATE_GLASSES_PRESS_FINISH = 'true';
      expect(await visitDay(card.visitId)).toBe(addDays(3));
      await db('scheduled_services').where({ id: card.visitId }).del();
      await db('customers').where({ first_name: 'Hal', last_name: name }).update({ deleted_at: db.fn.now(), active: false });
    }, 30000);

    test("another iPhone's pass cannot say yes to it", async () => {
      const card = await moveCard('Quentin');
      await mark(card.cardId);
      sid = uuid();
      expect((await press(card, await turnOn(signIn()))).body).toEqual(notDone);
      expect(await visitDay(card.visitId)).toBe(addDays(3));
    }, 30000);
  });

  // The photo of a locked iPhone. Only the file store is faked.
  describe('the visit he is at', () => {
    const here = (body = {}, token = pass) => send('POST', '/api/glasses/here', token, body);
    const at = async (first, over = {}) => {
      const made = await visitFor(first, 0);
      await db('scheduled_services').where({ id: made.visitId }).update({ technician_id: owner, status: 'on_site', ...over });
      return made;
    };
    afterEach(() => db('scheduled_services').where({ technician_id: owner }).update({ status: 'completed' }));

    test('is his own visit on site today, with the home and its place; finished, en route or another technician\'s is none', async () => {
      expect((await here()).body).toEqual({ at: 'none' });
      const { id, visitId } = await at('Hana', { lat: 27.4, lng: -82.4 });
      expect((await here()).body).toEqual({ at: 'visit', visit: { id: visitId, customerId: id, customerName: `Hana ${name}`, staffId: owner, lat: 27.4, lng: -82.4 } });
      for (const change of [{ status: 'completed' }, { status: 'en_route' }, { status: 'on_site', technician_id: null }, { technician_id: owner, scheduled_date: addDays(-1) }]) {
        await db('scheduled_services').where({ id: visitId }).update(change);
        expect((await here()).body).toEqual({ at: 'none' });
      }
    });
    test('two homes on site at once: it does not pick one', async () => {
      await at('Ivo'); await at('Jori');
      expect((await here()).body).toEqual({ at: 'unsure' });
    });
    test('two services at one home: the one the app has stays, else the first', async () => {
      const { id, visitId } = await at('Kaya');
      const second = uuid(); made.visits.push(second);
      await db('scheduled_services').insert({ id: second, customer_id: id, technician_id: owner, scheduled_date: addDays(0), window_start: '11:00', window_end: '12:00', service_type: 'Lawn Care', status: 'on_site' });
      expect((await here({ visitId: second })).body.visit.id).toBe(second);
      for (const body of [{}, { visitId: uuid() }, { visitId: 'x' }]) expect((await here(body)).body.visit.id).toBe(visitId);
    });
    test('a home of a second address gives no place of the first one', async () => {
      await db('customers').where({ id: (await at('Lio', { service_address_line1: '9 Other Road', service_address_city: 'Venice', service_address_zip: '34285' })).id }).update({ latitude: 27.4, longitude: -82.4 });
      expect((await here()).body.visit).not.toHaveProperty('lat');
    });
    test('needs the pass and the switch, and never uses up his commands', async () => {
      expect((await here({}, staff)).status).toBe(401);
      for (let i = 0; i < 21; i += 1) await here();
      expect((await here()).status).toBe(429);
      expect((await say('hello')).status).not.toBe(429);
      process.env.GATE_GLASSES_COMMANDS = 'false';
      expect((await here()).status).toBe(404);
    });
  });

  describe('a photo', () => {
    const jpeg = (mark = crypto.randomBytes(8)) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), mark]);
    const takenAt = '2026-12-28T15:04:05Z';
    const bucket = () => require('../config').s3;
    let was;
    beforeAll(() => { was = bucket().bucket; bucket().bucket = 'test-photos'; });
    afterAll(() => { bucket().bucket = was; delete process.env.GATE_GLASSES_PHOTOS; });
    beforeEach(() => { process.env.GATE_GLASSES_PHOTOS = 'true'; mockS3.mockClear(); });

    async function photo(visitId, body, { token = pass, at = takenAt } = {}) {
      const response = await fetch(`${origin}/api/glasses/photo?${new URLSearchParams({ visitId, takenAt: at })}`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'image/jpeg' }, body });
      return { status: response.status, body: await response.json() };
    }
    const saved = (visitId) => db('scheduled_service_photo_staging').where({ scheduled_service_id: visitId });
    async function mine(first, over = {}) {
      const { visitId } = await visitFor(first, 0);
      await db('scheduled_services').where({ id: visitId }).update({ technician_id: owner, status: 'on_site', ...over });
      return visitId;
    }

    test('goes on his open visit, larger than a command may be, and the same one twice is kept once', async () => {
      const visitId = await mine('Wes');
      const shot = jpeg(crypto.randomBytes(300 * 1024));
      expect(await photo(visitId, shot)).toEqual({ status: 200, body: { saved: true } });
      expect(await photo(visitId, shot)).toEqual({ status: 200, body: { saved: true } });
      const kept = await saved(visitId);
      expect(kept).toEqual([expect.objectContaining({ technician_id: owner, photo_type: 'progress', caption: null })]);
      expect(new Date(kept[0].captured_at).toISOString()).toBe('2026-12-28T15:04:05.000Z');
      expect(mockS3).toHaveBeenCalledTimes(1);
      expect(mockS3.mock.calls[0][0].input.Body.equals(shot)).toBe(true);
    }, 30000);

    test.each([
      ["another technician's visit", { technician_id: null }],
      ['a finished visit', { status: 'completed' }],
      ['a cancelled visit', { status: 'cancelled' }],
    ])('stays on the phone for %s', async (_label, over) => {
      const visitId = await mine('Xan', over);
      expect((await photo(visitId, jpeg())).status).toBe(409);
      expect(await saved(visitId)).toEqual([]);
      expect(mockS3).not.toHaveBeenCalled();
    }, 30000);

    describe('and what it shows', () => {
      const NEWER = '2026-12-28T15:10:00Z';
      const label = async (visitId, over, ...input) => {
        mockModel.mockReset();
        mockModel.mockResolvedValueOnce(unknown());
        for (const each of input) mockModel.mockResolvedValueOnce(uses('label_visit_photo', { appointment_id: visitId, ...each }));
        mockModel.mockResolvedValueOnce(words('Can you say that again in a minute, when the photo is in Waves?'));
        return (await say('That photo is termite tubes on the garage wall', { visitId, ...over })).body;
      };
      const TUBES = { label: 'Termite tubes on the garage wall' };
      const labels = async (visitId) => (await saved(visitId).orderBy('captured_at')).map(({ caption, photo_type }) => [caption, photo_type]);
      beforeAll(() => { Object.assign(process.env, { GATE_IB_LABEL_PHOTO: 'true', GATE_GLASSES_PRESS_FINISH: 'true', GATE_IB_COMPLETE_VISIT: 'true' }); });
      afterAll(() => { for (const gate of ['GATE_IB_LABEL_PHOTO', 'GATE_GLASSES_PRESS_FINISH', 'GATE_IB_COMPLETE_VISIT']) delete process.env[gate]; });

      test('he hears the label with the time of the photo he took last, and two presses save it on that one', async () => {
        const visitId = await mine('Abe');
        await photo(visitId, jpeg());
        await photo(visitId, jpeg(), { at: NEWER });
        const card = await label(visitId, { photoAt: takenAt }, { ...TUBES, photo_type: 'issue' });
        expect(card).toMatchObject({ ends: 'press', say: `Label the 10:04 AM photo for Abe ${name}: Termite tubes on the garage wall. It is marked as a problem photo. The customer reads it on the report. Press twice to save it.` });
        expect(await labels(visitId)).toEqual([[null, 'progress'], [null, 'progress']]);
        expect((await press(card)).body).toEqual({ done: true, say: 'Done.' });
        expect(await labels(visitId)).toEqual([[TUBES.label, 'issue'], [null, 'progress']]);
      }, 60000);

      test('a photo that is not here yet: no other photo takes its label, and he is asked to say it again', async () => {
        const visitId = await mine('Bo');
        await photo(visitId, jpeg());
        const body = await label(visitId, { photoAt: NEWER }, TUBES);
        expect(body).toMatchObject({ ends: null, say: 'Can you say that again in a minute, when the photo is in Waves?' });
        expect(body).not.toHaveProperty('cardId');
        expect(await labels(visitId)).toEqual([[null, 'progress']]);
      }, 60000);

      test('no photo time with his words, for the last press saved none: the photo before it takes no label', async () => {
        const visitId = await mine('Bea');
        await photo(visitId, jpeg());
        expect(await label(visitId, {}, TUBES)).not.toHaveProperty('cardId');
        expect(JSON.stringify(mockModel.mock.calls.at(-1))).toContain('no_new_photo');
        expect(await labels(visitId)).toEqual([[null, 'progress']]);
      }, 60000);

      test('a photo that changed after the readback keeps what it says', async () => {
        const visitId = await mine('Cy');
        await photo(visitId, jpeg());
        const card = await label(visitId, { photoAt: takenAt }, TUBES);
        await saved(visitId).update({ caption: 'Typed on the phone' });
        expect((await press(card)).body.done).toBe(false);
        expect(await labels(visitId)).toEqual([['Typed on the phone', 'progress']]);
      }, 60000);

      test.each([['a gate code', { label: 'The gate code is 4821#' }], ['words no customer may read', { label: 'Safe for pets and kids' }]])('%s makes no card', async (_label, input) => {
        const visitId = await mine('Di');
        await photo(visitId, jpeg());
        expect(await label(visitId, { photoAt: takenAt }, input)).not.toHaveProperty('cardId');
        expect(await labels(visitId)).toEqual([[null, 'progress']]);
      }, 60000);

      test('the front yard photo of the lawn check takes no label, and neither does another photo', async () => {
        const visitId = await mine('Ed');
        await photo(visitId, jpeg(), { at: '2026-12-28T14:00:00Z' });
        const { customer_id: customerId } = await db('scheduled_services').where({ id: visitId }).first('customer_id');
        const [{ id: assessment }] = await db('lawn_assessments').insert({ customer_id: customerId, service_id: visitId, service_date: addDays(0) }).returning('id');
        await db('lawn_assessment_photos').insert({ assessment_id: assessment, customer_id: customerId, s3_key: 'synthetic/front.jpg', filename: 'glasses-front-abc.jpg' });
        const { executePhotoLabelTool } = require('../services/intelligence-bar/photo-label-tools');
        expect(await executePhotoLabelTool('label_visit_photo', { appointment_id: visitId, ...TUBES }, { photoTakenAt: '2026-01-01T15:04:05Z' })).toMatchObject({ code: 'in_lawn_check' });
        await db('lawn_assessment_photos').where({ assessment_id: assessment }).del();
        await db('lawn_assessments').where({ id: assessment }).del();
      }, 60000);

      test('from the box it is the newest photo, and a finished visit takes none', async () => {
        const visitId = await mine('Flo');
        await photo(visitId, jpeg(), { at: NEWER });
        await photo(visitId, jpeg());
        const { executePhotoLabelTool } = require('../services/intelligence-bar/photo-label-tools');
        const ask = () => executePhotoLabelTool('label_visit_photo', { appointment_id: visitId, ...TUBES });
        expect(await ask()).toMatchObject({ preview: true, taken_at: '10:10 AM' });
        const { customer_id: customerId } = await db('scheduled_services').where({ id: visitId }).first('customer_id');
        const [{ id: record }] = await db('service_records').insert({ customer_id: customerId, scheduled_service_id: visitId, service_date: addDays(0), service_type: 'Pest' }).returning('id');
        expect(await ask()).toMatchObject({ code: 'visit_completed' });
        await db('service_records').where({ id: record }).del();
      }, 60000);
    });

    test('stays on the phone when the visit has ten', async () => {
      const visitId = await mine('Yul');
      const first = jpeg();
      expect((await photo(visitId, first)).status).toBe(200);
      for (let i = 0; i < 8; i += 1) expect((await photo(visitId, jpeg())).status).toBe(200);
      const lastTwo = await Promise.all([photo(visitId, jpeg()), photo(visitId, jpeg())]);
      expect(lastTwo.map(({ status }) => status).sort()).toEqual([200, 409]);
      expect((await photo(visitId, first)).status).toBe(200); // one it already has
      expect(await saved(visitId)).toHaveLength(10);
    }, 30000);

    test('is refused without its switch, without the pass, or when it is no photo', async () => {
      const visitId = await mine('Zed');
      expect((await photo(visitId, jpeg(), { token: staff })).status).toBe(401);
      expect((await photo(visitId, Buffer.from('{}'))).status).toBe(400);
      expect((await photo('visit', jpeg())).status).toBe(400);
      expect((await photo(visitId, jpeg(), { at: 'today' })).status).toBe(400);
      expect((await photo(visitId, Buffer.concat([jpeg(), Buffer.alloc(15 * 1024 * 1024)]))).status).toBe(413);
      delete process.env.GATE_GLASSES_PHOTOS;
      // Off, the door is not there: no pass is checked and nothing is counted.
      for (const token of [staff, ...Array(25).fill(pass)]) expect((await photo(visitId, jpeg(), { token })).status).toBe(404);
      for (const path of ['photo/', 'PHOTO']) expect((await send('POST', `/api/glasses/${path}`, staff, {})).status).toBe(404);
      process.env.GATE_GLASSES_PHOTOS = 'true';
      expect((await photo(visitId, jpeg())).status).toBe(200);
      await saved(visitId).del();
      expect(await saved(visitId)).toEqual([]);
    }, 30000);
  });

  // Only the completion itself is faked: it texts, bills and renders. Its card, its bill and its checks are the real ones.
  describe('on my way', () => {
    let going;
    beforeAll(() => { process.env.GATE_IB_EN_ROUTE = 'true'; });
    afterAll(() => { delete process.env.GATE_IB_EN_ROUTE; });
    beforeEach(() => {
      delete process.env.GATE_GLASSES_PRESS_FINISH;
      going = jest.spyOn(require('../routes/admin-schedule'), 'markEnRouteFromBar').mockImplementation(async ({ visitId }) => {
        await db('scheduled_services').where({ id: visitId }).update({ status: 'en_route', track_state: 'en_route' });
        return { status: 200, json: { success: true }, messageOutcome: 'sent' };
      });
    });
    afterEach(() => going.mockRestore());
    async function onMyWay(first) {
      const { visitId } = await visitFor(first, 0);
      await db('scheduled_services').where({ id: visitId }).update({ technician_id: owner });
      mockModel.mockResolvedValueOnce(unknown()).mockResolvedValueOnce(uses('mark_en_route', { appointment_id: visitId })).mockResolvedValue(words('Check the card.'));
      return { visitId, ...(await say(`I'm on my way to ${first} ${name}`)).body };
    }

    test('he hears who and which street, nobody is told before two presses, and then once', async () => {
      const card = await onMyWay('Nia');
      expect(card).toMatchObject({ ends: 'press', say: expect.stringMatching(new RegExp(`^On the way to Nia ${name}, \\d+ Example Street, .*Press twice to confirm\\.$`)) });
      expect(going).not.toHaveBeenCalled();
      const twice = await Promise.all([press(card), press(card)]);
      expect(twice.map(({ body }) => body.done).sort()).toEqual([false, true]);
      expect(twice.find(({ body }) => body.done).body.say).toBe(`Done. Nia ${name} was told.`);
      expect(going).toHaveBeenCalledTimes(1);
      expect(going.mock.calls[0][0]).toMatchObject({ visitId: card.visitId });
    }, 30000);
    test('its own switch turned off after he heard it: nobody is told', async () => {
      const card = await onMyWay('Oto');
      process.env.GATE_IB_EN_ROUTE = 'false';
      try { expect((await press(card)).body.done).toBe(false); } finally { process.env.GATE_IB_EN_ROUTE = 'true'; }
      expect(going).not.toHaveBeenCalled();
    }, 30000);
  });

  describe('finishing a visit', () => {
    let complete, product;
    const done = { status: 200, body: { success: true, completionSmsStatus: 'sent' } };
    beforeAll(async () => {
      Object.assign(process.env, { GATE_GLASSES_PRESS_FINISH: 'true', GATE_IB_COMPLETE_VISIT: 'true' });
      product = { id: uuid(), name: `Fixol ${tag}` };
      await db('products_catalog').insert({ id: product.id, name: product.name, category: 'insecticide', formulation: 'SC', active: true, tech_selectable: true });
    });
    beforeEach(() => { complete = jest.spyOn(require('../services/complete-scheduled-service'), 'completeScheduledService').mockResolvedValue(done); });
    afterEach(() => complete.mockRestore());
    afterAll(async () => {
      delete process.env.GATE_GLASSES_PRESS_FINISH; delete process.env.GATE_IB_COMPLETE_VISIT;
      await db('products_catalog').where({ id: product.id }).del();
    });

    async function openVisit(first) {
      const { id, visitId } = await visitFor(first, 0);
      const service = await db('services').where({ service_key: 'pest_general_quarterly' }).first('id', 'name');
      const [property] = await db('customer_properties').insert({ customer_id: id, address_line1: '100 Example Street', city: 'Sampletown', zip: '34201', is_primary: true }).returning('id');
      await db('scheduled_services').where({ id: visitId }).update({ property_id: property.id, technician_id: owner, service_id: service.id, service_type: service.name, is_recurring: true, status: 'on_site' });
      return visitId;
    }
    const work = (visitId, over = {}) => ({ appointment_id: visitId, products: [{ name: product.name, amount: 4, unit: 'oz', method: 'perimeter_spray' }], areas: ['Outside'], report: 'Treated the outside for ants.', ...over });
    async function finish(first) {
      const visitId = await openVisit(first);
      mockModel.mockResolvedValueOnce(unknown()).mockResolvedValueOnce(uses('complete_visit', work(visitId))).mockResolvedValue(words('Check the card.'));
      return { visitId, ...(await say('Finish this visit, four ounces of Fixol outside, treated for ants', { visitId })).body };
    }

    test('the whole card is read out, nothing happens until he presses twice, and then it runs once with what he heard', async () => {
      const card = await finish('Rae');
      expect(card).toMatchObject({ ends: 'press', cardId: expect.any(String) });
      expect(card.say).toMatch(new RegExp(`^Finish .* for Rae ${name}\\. 4 fluid ounces of ${product.name}, perimeter spray\\. .*Treated the outside for ants\\. .*bill.*Press twice to finish and send\\.$`, 'i'));
      expect(complete).not.toHaveBeenCalled();
      const twice = await Promise.all([press(card), press(card)]);
      expect(twice.map(({ body }) => body.done).sort()).toEqual([false, true]);
      expect(complete).toHaveBeenCalledTimes(1);
      expect(complete.mock.calls[0][0]).toMatchObject({ serviceId: card.visitId, body: { customerRecap: 'Treated the outside for ants.', sendCompletionSms: true, products: [{ productId: product.id, totalAmount: 4 }] } });
      expect((await rows())[0]).toMatchObject({ press_outcome: 'completed' });
    }, 30000);

    test('with the minute on: two presses send nothing yet, and "undo" stops it with no model and no card', async () => {
      Object.assign(process.env, { GATE_IB_UNDO_VISIT: 'true', GATE_FAST_COMPLETE_UNDO_SEND: 'true' });
      try {
        const card = await finish('Wes');
        expect((await press(card)).body).toEqual({ done: true, say: 'It goes out in one minute. Say undo to stop it.' });
        expect(complete).not.toHaveBeenCalled();
        mockModel.mockClear();
        expect((await say('Undo that.')).body).toEqual({ say: `Stopped. Nothing was sent or billed. The visit for Wes ${name} is open again.`, ends: null });
        expect((await say('Undo')).body.say).toBe('That one is stopped already.');
        expect(mockModel).not.toHaveBeenCalled();
        expect((await rows())[0]).toMatchObject({ outcome: 'answered', action: 'undo_visit', card_id: null });
        expect(await db('staged_service_completions').where({ scheduled_service_id: card.visitId }).pluck('status')).toEqual(['cancelled']);
      } finally {
        delete process.env.GATE_IB_UNDO_VISIT; delete process.env.GATE_FAST_COMPLETE_UNDO_SEND;
        await db('staged_service_completions').where({ created_by_technician_id: owner }).del();
      }
    }, 30000);

    test('a visit that changed after he heard the card is not finished', async () => {
      const card = await finish('Sol');
      await db('scheduled_services').where({ id: card.visitId }).update({ technician_id: null });
      expect((await press(card)).body).toEqual({ done: false, say: 'That did not go through. Look at your phone.' });
      expect(complete).not.toHaveBeenCalled();
    }, 30000);

    test('what is missing is asked aloud, and no card is made', async () => {
      const visitId = await openVisit('Tess');
      mockModel.mockResolvedValueOnce(unknown()).mockResolvedValueOnce(uses('complete_visit', work(visitId, { products: [{ name: product.name, method: 'perimeter_spray' }] })))
        .mockResolvedValueOnce(words('How much Fixol did you use?'));
      expect((await say('Finish this visit', { visitId })).body).toEqual({ say: 'How much Fixol did you use?', ends: null });
      expect((await rows())[0]).toMatchObject({ outcome: 'answered', asked_aloud: true, card_id: null });
    }, 30000);

    test.each([
      ['fails', { status: 500, body: { error: 'no' } }, 'That did not go through.'],
      ['finishes without its text', { status: 200, body: { success: true, completionSmsStatus: 'failed' } }, 'The visit is finished, but the report text did not go out'],
      ['works', done, null],
    ])('a slow one answers before the phone stops waiting, and says what went wrong when it %s', async (_label, ending, notice) => {
      await db('push_subscriptions').where({ admin_user_id: owner }).del();
      await db('push_subscriptions').insert({ admin_user_id: owner, role: 'admin', platform: 'ios', device_token: uuid(), active: true, staff_token_version: 1,
        subscription_data: JSON.stringify({ topic: require('../services/apns').STAFF_APP_BUNDLE_ID, environment: 'production', session_sid: sid, session_exp: Math.floor(Date.now() / 1000) + 3600 }) });
      const card = await finish(notice ? 'Uma' : 'Vic');
      let end;
      complete.mockReturnValue(new Promise((resolve) => { end = resolve; }));
      const startedAt = Date.now();
      expect((await press(card)).body).toEqual({ done: true, say: 'Working on it. Your phone tells you if something goes wrong.' });
      expect(Date.now() - startedAt).toBeLessThan(4800);
      end(ending);
      for (let i = 0; i < 200 && !(await rows())[0].press_outcome; i += 1) await new Promise((r) => { setTimeout(r, 50); });
      await new Promise((r) => { setTimeout(r, 200); });
      expect(mockPush).toHaveBeenCalledTimes(notice ? 1 : 0);
      if (notice) expect(mockPush.mock.calls[0][1]).toMatchObject({ body: expect.stringContaining(notice), silent: false });
    }, 30000);
  });
});
