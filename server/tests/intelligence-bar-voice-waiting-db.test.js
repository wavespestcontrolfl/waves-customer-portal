/** Spoken requests that wait until 9 PM Eastern (GATE_IB_VOICE_WAITING) against real Postgres, the real route, the real
 * card store and the real login. Only the model and the hour are scripted. Run with IB_TEST_DATABASE_URL naming an
 * isolated waves_ib_platform_* database (CI: waves_test). Made-up people only.
 */
const crypto = require('crypto');
const mockModel = jest.fn();
let mockHour = 14;
// Every moment of this run counts as the Eastern day it started on, so a run that crosses midnight does not end the requests it made.
const mockStarted = new Date();
const mockDay = (date = new Date()) => (Math.abs(new Date(date) - Date.now()) < 3600 * 1000 ? mockStarted : date);
jest.mock('@anthropic-ai/sdk', () => jest.fn().mockImplementation(() => ({ messages: { create: mockModel } })));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/email/gmail-client', () => ({ ...jest.requireActual('../services/email/gmail-client'), sendMessage: jest.fn() }));
jest.mock('../utils/datetime-et', () => {
  const actual = jest.requireActual('../utils/datetime-et');
  return { ...actual, etParts: (date) => ({ ...actual.etParts(date), hour: mockHour }),
    etDateString: (date) => actual.etDateString(mockDay(date)), startOfETDay: (date) => actual.startOfETDay(mockDay(date)) };
});

const databaseUrl = process.env.IB_TEST_DATABASE_URL;
const suite = databaseUrl ? describe : describe.skip;

suite('spoken requests wait until the evening (scripted model)', () => {
  let db, server, origin, token, otherToken, owner, other, addDays;
  const made = { customers: [], visits: [] };
  const originalEnv = { ...process.env };
  const name = `Waiter${crypto.randomUUID().slice(0, 6).replace(/\d/g, 'x')}`;
  const IB = '/api/admin/intelligence-bar';

  async function api(path, body, as = token) {
    const response = await fetch(`${origin}${IB}${path}`, { method: body ? 'POST' : 'GET',
      headers: { Authorization: `Bearer ${as}`, 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: response.status, body: await response.json() };
  }
  const toolCall = (tool, input, id) => ({ content: [{ type: 'tool_use', name: tool, input, id }], usage: {} });
  async function ask(prompt, tool, input, extra = { dictation_used: true }) {
    mockModel.mockReset();
    mockModel.mockResolvedValueOnce(toolCall('discover_capabilities', { query: tool.replaceAll('_', ' ') }, 'discover'))
      .mockResolvedValueOnce(toolCall(tool, input, 'act'))
      .mockResolvedValue({ content: [{ type: 'text', text: 'Review the card.' }], usage: {} });
    const { body } = await api('/query', { prompt, context: 'customers', session_id: crypto.randomUUID(), request_key: crypto.randomUUID(), pageData: { route: '/admin/customers' }, ...extra });
    expect(body.pendingActions).toHaveLength(1);
    return { card: body.pendingActions[0], taskId: body.taskId };
  }
  const row = (id) => db('ib_pending_actions').where({ id }).first();
  const end = (card) => db('ib_pending_actions').where({ id: card.id }).update({ expires_at: new Date(Date.now() - 1000) });
  const showAgain = (card, as) => api('/show-again', { pending_action_id: card.id }, as);
  const waiting = async (as) => (await api('/waiting', null, as)).body.waiting;
  const visitDay = async (id) => (await db('scheduled_services').where({ id }).first(db.raw("to_char(scheduled_date, 'YYYY-MM-DD') AS day"))).day;

  async function person(first) {
    const id = crypto.randomUUID();
    made.customers.push(id);
    await db('customers').insert({ id, first_name: first, last_name: name, phone: `+155507${String(crypto.randomInt(1e5)).padStart(5, '0')}`, address_line1: `${100 + made.customers.length} Example Street`, city: 'Venice', state: 'FL', zip: '34285', active: true });
    return id;
  }
  async function visit(customerId, date) {
    const id = crypto.randomUUID();
    made.visits.push(id);
    await db('scheduled_services').insert({ id, customer_id: customerId, scheduled_date: date, window_start: '09:00', window_end: '10:00', service_type: 'Quarterly Pest Control Service', status: 'confirmed', is_recurring: false });
    return id;
  }
  async function endedMove(first, extra) {
    const visitId = await visit(await person(first), addDays(3));
    const asked = await ask(`Move ${first} ${name} to another day`, 'reschedule_appointment', { appointment_id: visitId, new_date: addDays(5) }, extra);
    await end(asked.card);
    return { ...asked, visitId };
  }

  beforeAll(async () => {
    const parsed = new URL(databaseUrl);
    const ciDatabase = process.env.CI === 'true' && parsed.hostname === 'localhost' && parsed.pathname === '/waves_test';
    if (!ciDatabase && !/^\/waves_ib_platform_[a-z0-9_]+$/.test(parsed.pathname)) throw new Error('An isolated IB development database is required');
    Object.assign(process.env, { DATABASE_URL: databaseUrl, NODE_ENV: 'test', JWT_SECRET: crypto.randomBytes(32).toString('hex'), ANTHROPIC_API_KEY: 'scripted-model-only',
      GATE_IB_PLATFORM: 'true', GATE_IB_THREADS: 'false', GATE_IB_WRITES_DISABLED: 'false', GATE_IB_OWNER_DIRECT: 'false', GATE_IB_VOICE_FAST: 'false' });
    db = require('../models/db');
    const { etDateString, addETDays } = require('../utils/datetime-et');
    addDays = (n) => etDateString(addETDays(mockStarted, n));
    owner = crypto.randomUUID(); other = crypto.randomUUID();
    process.env.IB_FULL_ACCESS_EMAILS = `owner-${owner.slice(0, 8)}@synthetic.test`;
    await db('technicians').insert([
      { id: owner, name: 'Synthetic waiting owner', email: process.env.IB_FULL_ACCESS_EMAILS, role: 'admin', active: true, auth_token_version: 1 },
      { id: other, name: 'Synthetic other admin', email: `other-${other.slice(0, 8)}@synthetic.test`, role: 'admin', active: true, auth_token_version: 1 }]);
    const sign = (technicianId) => require('jsonwebtoken').sign({ type: 'access', tokenVersion: 1, technicianId }, process.env.JWT_SECRET, { expiresIn: '1h' });
    token = sign(owner); otherToken = sign(other);
    const express = require('express');
    const app = express(); app.use(express.json());
    app.use(IB, require('../routes/admin-intelligence-bar'));
    app.use((err, req, res, next) => res.status(500).json({ error: err.message }));
    server = await new Promise((resolve) => { const running = app.listen(0, '127.0.0.1', () => resolve(running)); });
    origin = `http://127.0.0.1:${server.address().port}`;
  }, 60000);
  beforeEach(() => { mockHour = 14; process.env.GATE_IB_VOICE_WAITING = 'true'; process.env.GATE_IB_OWNER_DIRECT = 'false'; });
  afterEach(async () => { await db('ib_pending_actions').where({ requested_by: owner }).del(); await db('ib_tasks').where({ actor_id: owner }).del(); });
  afterAll(async () => {
    try {
      if (server) await new Promise((resolve) => server.close(resolve));
      await db('reschedule_log').whereIn('scheduled_service_id', made.visits).del();
      await db('scheduled_services').whereIn('id', made.visits).del();
      await db('customers').whereIn('id', made.customers).update({ deleted_at: db.fn.now() });
    } finally {
      if (db) await db.destroy();
      for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key];
      Object.assign(process.env, originalEnv);
    }
  }, 30000);

  test('an ended card is made again from the records as they are now, once, and only Confirm writes', async () => {
    const { card, taskId, visitId } = await endedMove('Ada');
    expect(await waiting()).toEqual([expect.objectContaining({ id: card.id, taskId, said: `Move Ada ${name} to another day`, card: null })]);
    // The office moved the visit in the meantime: the new card shows that day, not the old one.
    await db('scheduled_services').where({ id: visitId }).update({ scheduled_date: addDays(4) });
    const shown = await showAgain(card);
    expect(shown.status).toBe(200);
    const fresh = shown.body.pendingAction;
    expect(JSON.stringify(fresh.contract.effects)).toContain(addDays(4));
    expect(JSON.stringify(fresh.contract.effects)).not.toContain(addDays(3));
    expect(await visitDay(visitId)).toBe(addDays(4));
    expect(await row(card.id)).toMatchObject({ status: 'cancelled' });
    expect(await row(fresh.id)).toMatchObject({ status: 'pending', task_id: taskId });
    // A lost response gets the same new card, never a second one; the first card can no longer be confirmed.
    expect((await showAgain(card)).body).toMatchObject({ replayed: true, pendingAction: { id: fresh.id } });
    expect((await api('/confirm-action', { pending_action_id: card.id, contract_hash: card.contract_hash })).status).toBe(409);
    expect(await waiting()).toEqual([expect.objectContaining({ id: fresh.id, card: expect.objectContaining({ id: fresh.id, contract_hash: fresh.contract_hash }) })]);

    expect((await api('/confirm-action', { pending_action_id: fresh.id, contract_hash: fresh.contract_hash })).body.success).toBe(true);
    expect(await visitDay(visitId)).toBe(addDays(5));
    expect(await waiting()).toEqual([]);
  }, 40000);

  test('the new card ends too, and can be asked for again', async () => {
    const { card } = await endedMove('Bea');
    const second = (await showAgain(card)).body.pendingAction;
    await end(second);
    const third = (await showAgain(second)).body.pendingAction;
    expect(new Set([card.id, second.id, third.id]).size).toBe(3);
    expect((await waiting()).map((item) => item.id)).toEqual([third.id]);
  }, 40000);

  test('an action that texts the customer waits the same way on the owner login', async () => {
    process.env.GATE_IB_OWNER_DIRECT = 'true';
    const id = await person('Cal');
    const { card } = await ask(`Text Cal ${name} we are on the way`, 'send_sms', { customer_id: id, message: 'We are on the way.' });
    await end(card);
    const fresh = (await showAgain(card)).body.pendingAction;
    expect(fresh).toMatchObject({ tool: 'send_sms' });
    expect(JSON.stringify(fresh.contract)).toContain('We are on the way.');
  }, 40000);

  test('a text to a number that was said, with no customer, can be reviewed again', async () => {
    // The number has texted the office before, so a reply is allowed.
    const digits = `555018${String(crypto.randomInt(1e4)).padStart(4, '0')}`;
    const [text] = await db('sms_log').insert({ direction: 'inbound', from_phone: `+1${digits}`, to_phone: '+15550100000', message_body: 'Hello' }).returning('id');
    try {
      const { card } = await ask(`Text ${digits} we are on the way`, 'send_sms', { phone: digits, message: 'We are on the way.' });
      await end(card);
      const shown = await showAgain(card);
      expect(shown.status).toBe(200);
      expect(JSON.stringify(shown.body.pendingAction.contract)).toContain('We are on the way.');
    } finally { await db('sms_log').where({ id: text.id }).del(); }
  }, 40000);

  test('a change to a restock request can be reviewed again', async () => {
    const [product] = await db('products_catalog').insert({ name: `Fixol ${name}`, category: 'insecticide', active: true, inventory_unit: 'fl_oz', inventory_on_hand: 128 }).returning(['id', 'name']);
    const [request] = await db('product_restock_requests').insert({ product_id: product.id, requested_quantity: 64, unit: 'fl_oz' }).returning('id');
    try {
      const { card } = await ask(`Mark the restock request for ${product.name} as ordered`, 'update_restock_request', { request_id: request.id, action: 'mark_ordered' });
      await end(card);
      expect(await showAgain(card)).toMatchObject({ status: 200, body: { pendingAction: { tool: 'update_restock_request' } } });
    } finally {
      await db('product_restock_requests').where({ id: request.id }).del();
      await db('products_catalog').where({ id: product.id }).update({ active: false });
    }
  }, 40000);

  test('cards a continued request replaced do not push an older request off the list', async () => {
    const { card: older } = await endedMove('Kim');
    const { card: newer } = await endedMove('Lou');
    const { paramsHash } = require('../services/intelligence-bar/pending-actions');
    for (let i = 0; i < 20; i += 1) {
      const id = crypto.randomUUID();
      await db.raw('INSERT INTO ib_pending_actions SELECT (jsonb_populate_record(card, ?::jsonb)).* FROM ib_pending_actions card WHERE id = ?',
        [JSON.stringify({ id, step_key: paramsHash('ib-replaced-step', id) }), newer.id]);
    }
    expect((await waiting()).map((item) => item.id)).toEqual([newer.id, older.id]);
  }, 40000);

  test('a plan cancellation, whose card also stores a field the tool does not take, can be reviewed again', async () => {
    process.env.GATE_IB_OWNER_DIRECT = 'true';
    const id = await person('Mia');
    await db('customers').where({ id }).update({ waveguard_tier: 'Bronze', monthly_rate: 45, pipeline_stage: 'active_customer' });
    const visitId = await visit(id, addDays(9));
    await db('scheduled_services').where({ id: visitId }).update({ is_recurring: true, recurring_pattern: 'quarterly' });
    process.env.GATE_CANCEL_FLOW_V2 = 'true';
    const { card } = await ask(`Cancel the plan of Mia ${name}`, 'cancel_plan', { customer_id: id, reason_code: 'price', send_confirmation: false });
    expect((await row(card.id)).params).toHaveProperty('preview_fingerprint');
    await end(card);
    expect(await showAgain(card)).toMatchObject({ status: 200, body: { pendingAction: { tool: 'cancel_plan' } } });
  }, 40000);

  test('a card the continued request already replaced cannot come back from an old list', async () => {
    const { card } = await endedMove('Ned');
    const { paramsHash } = require('../services/intelligence-bar/pending-actions');
    await db('ib_pending_actions').where({ id: card.id }).update({ step_key: paramsHash('ib-replaced-step', card.id) });
    expect((await showAgain(card)).status).toBe(409);
    expect(await db('ib_pending_actions').where({ requested_by: owner })).toHaveLength(1);
  }, 40000);

  test('a booking whose price was already asked about is not asked again, unless the price changed since', async () => {
    const id = await person('Oda');
    const [service] = await db('services').where({ name: 'Rodent Inspection Service' }).returning('*').update({ is_active: true });
    const catalog = Number(service.base_price);
    const input = { customer_id: id, scheduled_date: addDays(6), service_type: service.name, time_window: '9:00 AM', price: catalog + 15 };
    const book = async (extra) => {
      mockModel.mockReset();
      mockModel.mockResolvedValueOnce(toolCall('discover_capabilities', { query: 'create appointment book' }, 'discover'))
        .mockResolvedValueOnce(toolCall('create_appointment', { ...input, ...extra }, 'act'))
        .mockResolvedValue({ content: [{ type: 'text', text: 'Which price?' }], usage: {} });
      return (await api('/query', { prompt: `Book Oda ${name} for a rodent inspection at ${input.price} dollars`, context: 'customers', session_id: crypto.randomUUID(), request_key: crypto.randomUUID(), pageData: { route: '/admin/customers' }, dictation_used: true })).body;
    };
    expect((await book({})).pendingActions).toEqual([]);
    const [card] = (await book({ price_confirmed: true })).pendingActions;
    await end(card);
    try {
      await db('services').where({ id: service.id }).update({ base_price: catalog + 5 });
      expect(await showAgain(card)).toMatchObject({ status: 409, body: { code: 'price_read_back' } });
      await db('services').where({ id: service.id }).update({ base_price: catalog });
      const first = await showAgain(card);
      expect(first).toMatchObject({ status: 200, body: { pendingAction: { tool: 'create_appointment' } } });
      await end(first.body.pendingAction);
      expect((await showAgain(first.body.pendingAction)).status).toBe(200);
    } finally { await db('services').where({ id: service.id }).update({ base_price: service.base_price }); }
  }, 40000);

  test('a booking left unassigned stays unassigned when its card is shown again', async () => {
    const id = await person('Uma');
    const [service] = await db('services').where({ name: 'Rodent Inspection Service' }).returning('*').update({ is_active: true });
    const pick = process.env.GATE_UNASSIGNED_VISIT_GUARD;
    const field = await db('technicians').where({ field_dispatchable: true }).pluck('id');
    await db('technicians').update({ field_dispatchable: false });
    await db('technicians').where({ id: owner }).update({ field_dispatchable: true });
    process.env.GATE_UNASSIGNED_VISIT_GUARD = 'true';
    try {
      const book = async (day, said) => {
        mockModel.mockReset();
        mockModel.mockResolvedValueOnce(toolCall('discover_capabilities', { query: 'create appointment book' }, 'discover'))
          .mockResolvedValueOnce(toolCall('create_appointment', { customer_id: id, scheduled_date: addDays(day), service_type: service.name, time_window: '9:00 AM', ...said }, 'act'))
          .mockResolvedValue({ content: [{ type: 'text', text: 'Ready.' }], usage: {} });
        const { body } = await api('/query', { prompt: `Book Uma ${name} for a rodent inspection`, context: 'customers', session_id: crypto.randomUUID(), request_key: crypto.randomUUID(), pageData: { route: '/admin/customers' }, dictation_used: true });
        const [card] = body.pendingActions;
        await end(card);
        const again = await showAgain(card);
        expect(again.status).toBe(200);
        return (await row(again.body.pendingAction.id)).params;
      };
      expect((await book(7, {})).technician_id).toBe(owner);
      expect((await book(8, { technician_name: 'unassigned' })).technician_id).toBeUndefined();
    } finally {
      await db('technicians').update({ field_dispatchable: false });
      await db('technicians').whereIn('id', field).update({ field_dispatchable: true });
      if (pick === undefined) delete process.env.GATE_UNASSIGNED_VISIT_GUARD; else process.env.GATE_UNASSIGNED_VISIT_GUARD = pick;
      await db('services').where({ id: service.id }).update({ is_active: service.is_active });
    }
  }, 40000);

  test('dropping an ended request takes it off the list for good', async () => {
    const { card } = await endedMove('Dee');
    expect((await api('/cancel-action', { pending_action_id: card.id })).body.cancelled).toBe(true);
    expect(await waiting()).toEqual([]);
    expect((await showAgain(card)).status).toBe(409);
  }, 40000);

  // Every way the wait is over, or never started: not listed, and the card keeps today's rule.
  test.each([
    ['a typed request', () => endedMove('Eve', {}), () => {}],
    ['9 PM', () => endedMove('Fay'), () => { mockHour = 21; }],
    ['a request from yesterday', () => endedMove('Gus'), ({ taskId }) => db('ib_tasks').where({ id: taskId }).update({ created_at: new Date(mockStarted.getTime() - 24 * 3600 * 1000) })],
    ['the switch off', () => endedMove('Hal'), () => { process.env.GATE_IB_VOICE_WAITING = 'false'; }],
  ])('%s does not wait', async (label, start, change) => {
    const asked = await start();
    await change(asked);
    const list = await api('/waiting');
    expect(label === 'the switch off' ? list.status : list.body.waiting).toEqual(label === 'the switch off' ? 404 : []);
    expect(await showAgain(asked.card)).toMatchObject({ status: 409, body: { code: 'ask_again' } });
    expect(await row(asked.card.id)).toMatchObject({ status: 'pending' });
  }, 40000);

  test('nobody else sees it or can open it', async () => {
    const { card } = await endedMove('Ivy');
    expect(await waiting(otherToken)).toEqual([]);
    expect((await showAgain(card, otherToken)).status).toBe(404);
  }, 40000);

  test('a request the bar is still working on is left alone', async () => {
    const { card, taskId } = await endedMove('Jan');
    await db('ib_tasks').where({ id: taskId }).update({ state: 'running', lease_expires_at: new Date(Date.now() + 60000) });
    expect(await showAgain(card)).toMatchObject({ status: 409, body: { code: 'already_running' } });
  }, 40000);
});
