/** The short path for spoken Intelligence Bar commands (GATE_IB_VOICE_FAST) against real Postgres, the real route, the
 * real card store and the real login. Only the model is scripted. Run with IB_TEST_DATABASE_URL naming an isolated
 * waves_ib_platform_* database (CI: waves_test). Made-up people only.
 */
const crypto = require('crypto');
const mockModel = jest.fn();
jest.mock('@anthropic-ai/sdk', () => jest.fn().mockImplementation(() => ({ messages: { create: mockModel } })));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/email/gmail-client', () => ({ ...jest.requireActual('../services/email/gmail-client'), sendMessage: jest.fn() }));

const databaseUrl = process.env.IB_TEST_DATABASE_URL;
const suite = databaseUrl ? describe : describe.skip;

suite('spoken commands, short path (scripted model)', () => {
  let db, server, origin, token, owner, MODELS, Spend, VoiceFast, addDays;
  const made = { customers: [], visits: [] };
  const originalEnv = { ...process.env };
  const tag = crypto.randomUUID().slice(0, 6).replace(/\d/g, (d) => 'ghijklmnop'[d]);
  const name = `Fixture${tag}`;

  const empty = () => Object.fromEntries(Object.entries(VoiceFast.SCHEMA.properties).map(([k, v]) => [k, v.type === 'number' ? 0 : v.type === 'boolean' ? false : '']));
  const heard = (fields, usage = { input_tokens: 1800, output_tokens: 200 }) => ({ stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify({ ...empty(), ...fields }) }], usage });
  const longPath = (words = 'The usual path answered.') => ({ stop_reason: 'end_turn', content: [{ type: 'text', text: words }], usage: {} });
  const modelsAsked = () => mockModel.mock.calls.map(([params]) => params.model);
  const log = () => db('voice_command_log').orderBy('created_at');
  const cards = (taskId) => db('ib_pending_actions').where('task_id', taskId);
  const visitDay = async (id) => (await db('scheduled_services').where({ id }).first(db.raw("to_char(scheduled_date, 'YYYY-MM-DD') AS day"))).day;

  async function say(prompt, extra = {}) {
    const response = await fetch(`${origin}/api/admin/intelligence-bar/query`, {
      method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt, context: 'customers', session_id: crypto.randomUUID(), request_key: crypto.randomUUID(), pageData: { route: '/admin/customers' }, dictation_used: true, ...extra }),
    });
    return { status: response.status, body: await response.json() };
  }

  async function customer(first, last) {
    const id = crypto.randomUUID();
    made.customers.push(id);
    await db('customers').insert({ id, first_name: first, last_name: last, phone: `+155504${String(Math.floor(Math.random() * 1e5)).padStart(5, '0')}`, address_line1: `${100 + made.customers.length} Example Street`, city: 'Bradenton', state: 'FL', zip: '34202', active: true });
    return id;
  }
  async function visit(customerId, date, service = 'Quarterly Pest Control Service') {
    const id = crypto.randomUUID();
    made.visits.push(id);
    await db('scheduled_services').insert({ id, customer_id: customerId, scheduled_date: date, window_start: '09:00', window_end: '10:00', service_type: service, status: 'confirmed', is_recurring: false });
    return id;
  }

  beforeAll(async () => {
    const parsed = new URL(databaseUrl);
    const ciDatabase = process.env.CI === 'true' && parsed.hostname === 'localhost' && parsed.pathname === '/waves_test';
    if (!ciDatabase && !/^\/waves_ib_platform_[a-z0-9_]+$/.test(parsed.pathname)) throw new Error('An isolated IB development database is required');
    Object.assign(process.env, { DATABASE_URL: databaseUrl, NODE_ENV: 'test', JWT_SECRET: crypto.randomBytes(32).toString('hex'), ANTHROPIC_API_KEY: 'scripted-model-only',
      GATE_IB_PLATFORM: 'true', GATE_IB_THREADS: 'true', GATE_IB_WRITES_DISABLED: 'false', GATE_IB_OWNER_DIRECT: 'true', GATE_IB_REPRICE_VISITS: 'true',
      GATE_IB_CANCEL_APPOINTMENT: 'true', GATE_IB_CANCEL_WITH_EFFECTS: 'true' }); // both on in production since October
    db = require('../models/db');
    MODELS = require('../config/models');
    Spend = require('../services/intelligence-bar/voice-spend');
    VoiceFast = require('../services/intelligence-bar/voice-fast');
    const { etDateString, addETDays } = require('../utils/datetime-et');
    addDays = (n) => etDateString(addETDays(new Date(), n));
    owner = crypto.randomUUID();
    process.env.IB_FULL_ACCESS_EMAILS = `owner-${owner.slice(0, 8)}@synthetic.test`;
    await db('technicians').insert({ id: owner, name: 'Synthetic voice owner', email: process.env.IB_FULL_ACCESS_EMAILS, role: 'admin', active: true, auth_token_version: 1 });
    await db('llm_model_prices').insert({ model_key: MODELS.VOICE_COMMAND, provider: 'anthropic', source: 'test', source_model_id: MODELS.VOICE_COMMAND,
      input_per_mtok: 0.1, output_per_mtok: 0.5, fetched_at: db.fn.now() }).onConflict('model_key').merge();
    token = require('jsonwebtoken').sign({ type: 'access', tokenVersion: 1, technicianId: owner }, process.env.JWT_SECRET, { expiresIn: '1h' });
    const express = require('express');
    const app = express(); app.use(express.json());
    app.use('/api/admin/intelligence-bar', require('../routes/admin-intelligence-bar'));
    app.use((err, req, res, next) => res.status(500).json({ error: err.message }));
    server = await new Promise((resolve) => { const running = app.listen(0, '127.0.0.1', () => resolve(running)); });
    origin = `http://127.0.0.1:${server.address().port}`;
  }, 60000);
  beforeEach(async () => {
    mockModel.mockReset();
    process.env.GATE_IB_VOICE_FAST = 'true';
    await db('voice_command_log').del();
  });
  afterAll(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    // The pool closes whatever the cleanup does: an open one keeps jest, and its machine-wide test slot, forever.
    try {
      await db('voice_command_log').del();
      await db('llm_model_prices').where({ model_key: MODELS.VOICE_COMMAND, source: 'test' }).del();
      if (made.product) {
        await db('product_restock_requests').where({ product_id: made.product }).del();
        await db('products_catalog').where({ id: made.product }).update({ active: false });
      }
      await db('reschedule_log').whereIn('scheduled_service_id', made.visits).del();
      await db('scheduled_services').whereIn('id', made.visits).del();
      await db('customers').whereIn('id', made.customers).update({ deleted_at: db.fn.now(), active: false }); // a later run's name can sound like one of these
      if (made.technician) await db('technicians').where({ id: made.technician }).update({ active: false });
    } finally {
      if (db) await db.destroy();
    }
    for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key];
    Object.assign(process.env, originalEnv);
  }, 30000);

  test('a spoken move is one small model call and one card, even on the owner login; nothing moves before Confirm', async () => {
    const id = await customer('Ada', name);
    const visitId = await visit(id, addDays(3));
    mockModel.mockResolvedValueOnce(heard({ action: 'move_visit', person: `Ada ${name}`, day: addDays(1), time: '15:00' }));
    const { status, body } = await say(`Move Ada ${name} to tomorrow at three`);
    expect(status).toBe(200);
    expect(modelsAsked()).toEqual([MODELS.VOICE_COMMAND]);
    expect(body.pendingActions).toHaveLength(1);
    expect(body.pendingActions[0]).toMatchObject({ tool: 'reschedule_appointment' });
    expect(body.taskState).toBe('awaiting_approval');
    expect(body.response).toContain(`Move Ada ${name}`);
    expect(body.response).toContain('at 3 PM');
    expect(body.response).toContain('Nothing changes until you confirm.');
    expect(await visitDay(visitId)).toBe(addDays(3));
    // The model is sent the words and a calendar, never a record.
    expect(JSON.stringify(mockModel.mock.calls)).not.toContain('Example Street');
    expect(JSON.stringify(mockModel.mock.calls)).not.toContain(id);
    const [row] = await log();
    expect(row).toMatchObject({ lane: 'ib_voice_fast', action: 'move_visit', outcome: 'card', task_id: body.taskId });
    expect(Number(row.spent_usd)).toBeCloseTo(0.00028, 6);
    expect(Number(row.reserved_usd)).toBeGreaterThan(Number(row.spent_usd));

    const [card] = body.pendingActions;
    const confirmed = await fetch(`${origin}/api/admin/intelligence-bar/confirm-action`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ pending_action_id: card.id, contract_hash: card.contract_hash }) });
    expect((await confirmed.json()).success).toBe(true);
    expect(await visitDay(visitId)).toBe(addDays(1));
  }, 30000);

  // Owner 2026-12-24: a typed "yes" acts on what the microphone heard, so it needs a card as well.
  test('a typed follow-up to a spoken command keeps its card; the same edit typed in a fresh conversation runs direct', async () => {
    const id = await customer('Cleo', name);
    await visit(id, addDays(3));
    const edit = (note) => mockModel
      .mockResolvedValueOnce({ content: [{ type: 'tool_use', id: 'find', name: 'discover_capabilities', input: { query: 'update customer fields' } }], usage: {} })
      .mockResolvedValueOnce({ content: [{ type: 'tool_use', id: 'note', name: 'update_customer', input: { customer_id: id, updates: { notes: note } } }], usage: {} })
      .mockResolvedValueOnce(longPath('Done.'));
    const notes = async () => (await db('customers').where({ id }).first('crm_notes')).crm_notes;
    const typed = `update Cleo ${name} notes`;

    edit('Typed note');
    expect((await say(typed, { dictation_used: false })).body.pendingActions).toEqual([]);
    expect(await notes()).toBe('Typed note');
    await db('customers').where({ id }).update({ crm_notes: null }); // a note over a note always has a card

    mockModel.mockResolvedValueOnce(heard({ action: 'move_visit', person: `Cleo ${name}`, day: addDays(1), time: '15:00' }));
    const spoken = (await say(`Move Cleo ${name} to tomorrow at three`)).body;
    expect(spoken).toMatchObject({ voiceFast: true });
    edit('Follow-up note');
    const followUp = (await say(typed, { dictation_used: false, thread_id: spoken.threadId, thread_seq: spoken.threadSeq, conversationHistory: spoken.conversationHistory })).body;
    expect(followUp.pendingActions.map((card) => card.tool)).toEqual(['update_customer']);
    expect(await notes()).toBeNull();
  }, 30000);

  // Every fast action, from the words to the bar's own card, and the sentence read back with it.
  describe('each action makes its card', () => {
    let id, product;
    beforeAll(async () => {
      id = await customer('Fay', name);
      await db('scheduled_services').where({ id: await visit(id, addDays(5), 'Seasonal Mosquito Control Service') }).update({ estimated_price: 75 });
      made.technician = crypto.randomUUID();
      await db('technicians').insert({ id: made.technician, name: `Quill ${name}`, email: `quill-${tag}@synthetic.test`, role: 'technician', active: true });
      [product] = await db('products_catalog').insert({ name: `Fixol ${name}`, category: 'insecticide', active: true, inventory_unit: 'fl_oz', inventory_on_hand: 128 }).returning(['id', 'name']);
      made.product = product.id;
    });
    test.each([
      ['assign_technician', () => `Put Quill on Fay ${name}'s visit`, () => ({ action: 'assign_technician', person: `Fay ${name}`, technician: 'Quill' }), () => `Give Fay ${name}, Seasonal Mosquito Control Service,`],
      ['update_property_access', () => `Gate code for Fay ${name} is 4 5 1 2`, () => ({ action: 'save_access', person: `Fay ${name}`, gate_code: '4512' }), () => `Save for Fay ${name}: gate code 4 5 1 2.`],
      ['reprice_future_visits', () => `Change the mosquito price for Fay ${name} to 85 dollars`, () => ({ action: 'visit_price', person: `Fay ${name}`, service: 'mosquito', amount: 85 }), () => 'to $85 a visit. 1 visit changes.'],
      ['adjust_stock', () => `Add 2 gallons of Fixol ${name}`, () => ({ action: 'stock_add', product: `Fixol ${name}`, amount: 2, unit: 'gal' }), () => `Add 2 gallons of Fixol ${name}. That is 384 fluid ounces on hand after.`],
      ['create_restock_request', () => `Order 3 gallons of Fixol ${name}`, () => ({ action: 'restock_request', product: `Fixol ${name}`, amount: 3, unit: 'gal' }), () => `Ask for 3 gallons of Fixol ${name}.`],
    ])('%s', async (tool, words, fields, said) => {
      mockModel.mockResolvedValueOnce(heard(fields()));
      const { body } = await say(words());
      expect(modelsAsked()).toEqual([MODELS.VOICE_COMMAND]);
      expect(body.pendingActions.map((card) => card.tool)).toEqual([tool]);
      expect(body.response).toContain(said());
      expect(body.response).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}/); // no record id is read out
    }, 30000);
  });

  test('the sentence says what the card saves, and what it leaves out', async () => {
    const id = await customer('Gus', name);
    await db('property_preferences').insert({ customer_id: id, access_notes: 'Key is under the mat.' });
    mockModel.mockResolvedValueOnce(heard({ action: 'save_access', person: `Gus ${name}`, gate_code: '4512', pets: 'two big dogs', access_note: 'key is under the mat' }));
    const { body } = await say(`Gate code for Gus ${name} is 4 5 1 2 and two big dogs and the key is under the mat`);
    expect(body.pendingActions.map((card) => card.tool)).toEqual(['update_property_access']);
    expect(body.response).toContain(`Save for Gus ${name}: gate code 4 5 1 2, pets, in place of any earlier pet note: "two big dogs". The way in: already holds this, left as is.`);
  }, 30000);

  describe('a text, a cancellation, a house note and three questions', () => {
    const only = (tool, body) => { expect(modelsAsked()).toEqual([MODELS.VOICE_COMMAND]); expect(body.pendingActions.map((card) => card.tool)).toEqual(tool ? [tool] : []); };
    test('a text is a card with his own words; nothing is sent', async () => {
      const id = await customer('Hal', name);
      mockModel.mockResolvedValueOnce(heard({ action: 'text_customer', person: `Hal ${name}`, message: 'the gate was open' }));
      const { body } = await say(`Text Hal ${name} that the gate was open`);
      only('send_sms', body);
      expect(body.response).toBe(`Text Hal ${name}: "The gate was open" Nothing changes until you confirm.`);
      expect(body.pendingActions[0].contract).toMatchObject({ notifies_customer: true });
      expect(await db('sms_log').where({ customer_id: id })).toEqual([]);
    }, 30000);
    test('a cancellation is a card for that one visit; the visit stands until he taps', async () => {
      const id = await customer('Ida', name);
      const visitId = await visit(id, addDays(4));
      mockModel.mockResolvedValueOnce(heard({ action: 'cancel_visit', person: `Ida ${name}` }));
      const { body } = await say(`Cancel Ida ${name}'s visit`);
      only('cancel_appointment', body);
      expect(body.response).toContain(`Cancel Ida ${name}, Quarterly Pest Control Service,`);
      expect(body.response).not.toMatch(/undefined|null/);
      expect((await db('scheduled_services').where({ id: visitId }).first('status')).status).toBe('confirmed');
    }, 30000);
    test('a house note is a card that never shows the note that is there', async () => {
      const id = await customer('Jo', name);
      await db('home_notes').insert({ customer_id: id, body: 'Key under the third pot.', updated_by_type: 'admin' });
      mockModel.mockResolvedValueOnce(heard({ action: 'house_note', person: `Jo ${name}`, message: 'the dog is friendly' }));
      const { body } = await say(`House note for Jo ${name} the dog is friendly`);
      only('add_house_note', body);
      expect(body.response).toContain(`Add to the house note of Jo ${name}: "The dog is friendly"`);
      expect(JSON.stringify(body)).not.toContain('third pot');
      const [card] = body.pendingActions;
      const confirmed = await fetch(`${origin}/api/admin/intelligence-bar/confirm-action`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ pending_action_id: card.id, contract_hash: card.contract_hash }) });
      const answer = await confirmed.json();
      expect(answer.success).toBe(true);
      expect(JSON.stringify(answer)).not.toContain('third pot');
      expect((await db('home_notes').where({ customer_id: id }).first('body')).body).toBe('Key under the third pot.\nThe dog is friendly');
      expect(JSON.stringify(await cards(body.taskId))).not.toContain('third pot');
    }, 30000);
    test('next stop, his schedule and the next visit are answered from the calendar, with no card', async () => {
      const mine = async (first, date, start, status = 'confirmed') => {
        const visitId = await visit(await customer(first, name), date);
        await db('scheduled_services').where({ id: visitId }).update({ technician_id: owner, window_start: start, status });
      };
      await mine('Kay', addDays(0), '08:00', 'completed');
      await mine('Lee', addDays(0), '23:00');
      await mine('Max', addDays(1), '10:00');
      const ask = async (words, fields) => { mockModel.mockReset(); mockModel.mockResolvedValueOnce(heard(fields)); const { body } = await say(words); only(null, body); return body.response; };
      expect(await ask("What's my next stop", { action: 'next_stop' })).toMatch(new RegExp(`^Your next stop is Lee ${name} at 11 PM, \\d+ Example Street, Bradenton\\.`));
      expect(await ask("What's on my schedule tomorrow", { action: 'my_schedule', day: addDays(1) })).toMatch(new RegExp(`^You have 1 stop on .*: 10 AM Max ${name}, Bradenton\\.$`));
      expect(await ask(`When is Max ${name} next`, { action: 'next_visit', person: `Max ${name}` })).toContain(`Max ${name}'s next visit is `);
      expect((await log()).map((row) => row.outcome)).toEqual(['answered', 'answered', 'answered']);
      // A visit that still waits for its place on the route is no stop.
      await db('scheduled_services').where({ id: await visit(await customer('Una', name), addDays(1)) }).update({ technician_id: owner, window_start: null, window_end: null, recurring_dispatch_due_date: addDays(1) });
      expect(await ask("What's on my schedule tomorrow", { action: 'my_schedule', day: addDays(1) })).toMatch(/^You have 1 stop on /);
      // Two services at one stop are one stop, and he is there when either says so. A visit that was moved away or is over for the tracker is not booked.
      const lee = made.customers[made.customers.length - 3];
      const [first] = await db('scheduled_services').where({ customer_id: lee }).select('id');
      const second = await visit(lee, addDays(0));
      await db('scheduled_services').where({ id: second }).update({ technician_id: owner, window_start: '23:00', status: 'on_site', service_type: 'Lawn Care' });
      expect(await ask("What's on my schedule today", { action: 'my_schedule', day: addDays(0) })).toMatch(/^You have 1 stop left today/);
      expect(await ask("What's my next stop", { action: 'next_stop' })).toBe(`Lee ${name} is your last stop today.`);
      await db('scheduled_services').whereIn('id', [first.id, second]).update({ status: 'rescheduled' });
      expect(await ask(`When is Lee ${name} next`, { action: 'next_visit', person: `Lee ${name}` })).toBe(`Lee ${name} has no visit booked.`);
    }, 60000);
    test('which of two people: his answer picks the record, and no stored address goes to the model', async () => {
      const both = [await customer('Pat', name), await customer('Pat', name)];
      const fields = heard({ action: 'text_customer', person: `Pat ${name}`, message: 'the gate is open' });
      mockModel.mockResolvedValueOnce(fields);
      const first = (await say(`Text Pat ${name} the gate is open`)).body;
      expect(first.choices).toHaveLength(2);
      mockModel.mockResolvedValueOnce(fields);
      const second = (await say('the second one', { thread_id: first.threadId, thread_seq: first.threadSeq, conversationHistory: first.conversationHistory })).body;
      expect([...first.spokenAsk.people].sort()).toEqual(both.sort());
      expect((await cards(second.taskId))[0].params).toMatchObject({ customer_id: first.spokenAsk.people[1], message: 'The gate is open' });
      expect(JSON.stringify(mockModel.mock.calls)).not.toContain('Example Street');
    }, 60000);
    test('"this visit" is still the visit that was open when Waves asked', async () => {
      const id = await customer('Ria', name);
      const [open, other] = [await visit(id, addDays(3)), await visit(id, addDays(9))];
      const on = (visitId) => ({ pageData: { customer_id: id, appointment_id: visitId } });
      const ask = async () => { mockModel.mockReset(); mockModel.mockResolvedValueOnce(heard({ action: 'move_visit', open_record: true })); return (await say('Move this visit', on(open))).body; };
      const answer = async (first, visitId) => {
        mockModel.mockReset(); mockModel.mockResolvedValue(longPath()); mockModel.mockResolvedValueOnce(heard({ action: 'move_visit', open_record: true, day: addDays(1), time: '15:00' }));
        return (await say('tomorrow at three', { ...on(visitId), thread_id: first.threadId, thread_seq: first.threadSeq, conversationHistory: first.conversationHistory })).body;
      };
      const same = await answer(await ask(), open);
      expect((await cards(same.taskId))[0].params).toMatchObject({ appointment_id: open });
      const moved = await answer(await ask(), other);
      expect(await cards(moved.taskId)).toEqual([]);
      expect(moved.voiceFast).toBeUndefined();
    }, 60000);
    test('an answer finishes the question of its own conversation, never the newest one of another', async () => {
      const ask = async (person) => {
        await visit(await customer(person, name), addDays(3));
        mockModel.mockResolvedValueOnce(heard({ action: 'move_visit', person: `${person} ${name}` }));
        return (await say(`Move ${person} ${name}`)).body;
      };
      const mine = await ask('Uma'); await ask('Bo');
      mockModel.mockResolvedValueOnce(heard({ action: 'move_visit', person: `Uma ${name}`, day: addDays(1), time: '15:00' }));
      await say('tomorrow at three', { thread_id: mine.threadId, thread_seq: mine.threadSeq, conversationHistory: mine.conversationHistory });
      const sent = JSON.stringify(mockModel.mock.calls[mockModel.mock.calls.length - 1]);
      expect(sent).toContain(`Move Uma ${name}, tomorrow at three`);
      expect(sent).not.toContain(`Bo ${name}`);
    }, 60000);
    test("the answer to Waves' own question finishes the first command: one small call each, one card", async () => {
      const id = await customer('Nan', name);
      const visitId = await visit(id, addDays(3));
      mockModel.mockResolvedValueOnce(heard({ action: 'move_visit', person: `Nan ${name}` }));
      const first = (await say(`Move Nan ${name}`)).body;
      expect(first).toMatchObject({ pendingActions: [], spokenAsk: { reason: 'no_day', action: 'move_visit' } });
      const answer = (extra = {}) => ({ thread_id: first.threadId, thread_seq: first.threadSeq, conversationHistory: first.conversationHistory, ...extra });
      mockModel.mockResolvedValueOnce(heard({ action: 'move_visit', person: `Nan ${name}`, day: addDays(1), time: '15:00' }));
      const second = (await say('tomorrow at three', answer())).body;
      expect(modelsAsked()).toEqual([MODELS.VOICE_COMMAND, MODELS.VOICE_COMMAND]);
      expect(second.pendingActions.map((card) => card.tool)).toEqual(['reschedule_appointment']);
      expect(await visitDay(visitId)).toBe(addDays(3));
      // Later, or as another command, the usual path reads it with the conversation.
      await db('ib_tasks').where({ id: first.taskId }).update({ created_at: db.raw("now() - interval '4 minutes'") });
      mockModel.mockReset(); mockModel.mockResolvedValue(longPath());
      expect((await say('tomorrow at three', answer({ thread_id: undefined, thread_seq: undefined }))).body.voiceFast).toBeUndefined();
      expect(modelsAsked()).not.toContain(MODELS.VOICE_COMMAND);
    }, 60000);
  });

  test('the same command sent twice is one paid call and one card', async () => {
    const id = await customer('Bea', name);
    await visit(id, addDays(3));
    mockModel.mockResolvedValue(heard({ action: 'move_visit', person: `Bea ${name}`, day: addDays(1) }));
    const again = { session_id: crypto.randomUUID(), request_key: crypto.randomUUID() };
    const [one, two] = await Promise.all([say(`Move Bea ${name} to tomorrow`, again), say(`Move Bea ${name} to tomorrow`, again)]);
    expect(mockModel).toHaveBeenCalledTimes(1);
    expect(one.body.taskId).toBe(two.body.taskId);
    expect(await cards(one.body.taskId)).toHaveLength(1);
  }, 30000);

  test('two people with the name: one question, no card, and the long path is not asked', async () => {
    const ids = [await customer('Cal', name), await customer('Cal', name)];
    for (const id of ids) await visit(id, addDays(2));
    mockModel.mockResolvedValueOnce(heard({ action: 'move_visit', person: `Cal ${name}`, day: addDays(1) }));
    const { body } = await say(`Shift Cal ${name} to tomorrow`);
    // Either the bar's own twin check or the short path asks; the paid tool loop never runs.
    expect(modelsAsked().filter((model) => model !== MODELS.VOICE_COMMAND)).toEqual([]);
    expect(body.response).toBeTruthy();
    expect(await cards(body.taskId)).toHaveLength(0);
  }, 30000);

  test('the model hears another day than the words say: a question, no card', async () => {
    const id = await customer('Dot', name);
    await visit(id, addDays(3));
    mockModel.mockResolvedValueOnce(heard({ action: 'move_visit', person: `Dot ${name}`, day: addDays(2) }));
    const { body } = await say(`Move Dot ${name} to tomorrow`);
    expect(body.response).toBe('Which day?');
    expect(await cards(body.taskId)).toHaveLength(0);
  }, 30000);

  test('full_bar takes the usual path once with the same words, and is counted', async () => {
    mockModel.mockResolvedValueOnce(heard({ action: 'full_bar' })).mockResolvedValueOnce(longPath());
    const { body } = await say('What is on the schedule tomorrow');
    expect(body.response).toBe('The usual path answered.');
    expect(modelsAsked()[0]).toBe(MODELS.VOICE_COMMAND);
    expect(mockModel).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(mockModel.mock.calls[1][0].messages)).toContain('What is on the schedule tomorrow');
    expect((await log())[0]).toMatchObject({ outcome: 'full_bar', reason: 'model_full_bar' });
  }, 30000);

  test("a card the bar's own checks refuse goes to the usual path", async () => {
    const id = await customer('Eve', name);
    await visit(id, addDays(3));
    mockModel.mockResolvedValueOnce(heard({ action: 'assign_technician', person: `Eve ${name}`, technician: 'Zebulon' })).mockResolvedValueOnce(longPath());
    const { body } = await say(`Put Zebulon on Eve ${name}'s visit`); // nobody here has that name
    expect(body.response).toBe('The usual path answered.');
    expect(await cards(body.taskId)).toHaveLength(0);
    expect((await log())[0]).toMatchObject({ outcome: 'full_bar', reason: expect.stringMatching(/^refused_/) });
  }, 30000);

  test.each([
    ['the switch is off', () => { delete process.env.GATE_IB_VOICE_FAST; }, {}],
    ['the words were typed', () => {}, { dictation_used: false }],
    ['text was pasted', () => {}, { pasted_text: true }],
  ])('no paid short call when %s', async (_why, prepare, extra) => {
    prepare();
    mockModel.mockResolvedValueOnce(longPath());
    const { body } = await say('Move someone to tomorrow', extra);
    expect(body.response).toBe('The usual path answered.');
    expect(modelsAsked()).not.toContain(MODELS.VOICE_COMMAND);
    expect(await log()).toHaveLength(0);
  }, 30000);

  // The short path does not read the conversation, so a command that may answer or correct it is not its to take.
  describe('in a conversation', () => {
    const talk = (said) => ({ conversationHistory: [{ role: 'user', content: 'Earlier words' }, { role: 'assistant', content: said }] });
    const hear = async (first, said) => {
      await visit(await customer(first, name), addDays(3));
      mockModel.mockResolvedValueOnce(heard({ action: 'move_visit', person: `${first} ${name}`, day: addDays(1), time: '15:00' })).mockResolvedValueOnce(longPath());
      return (await say(`Move ${first} ${name} to tomorrow at three`, talk(said))).body;
    };
    test('right after a question: no short call', async () => {
      mockModel.mockResolvedValueOnce(longPath());
      const { body } = await say('Move someone to tomorrow', talk('Is that $61.33?'));
      expect(body.response).toBe('The usual path answered.');
      expect(modelsAsked()).not.toContain(MODELS.VOICE_COMMAND);
    }, 30000);
    test("about someone just talked about: today's path, no card", async () => {
      const body = await hear('Gil', `Gil ${name} is on the calendar at 2 PM.`);
      expect(body.response).toBe('The usual path answered.');
      expect(await cards(body.taskId)).toHaveLength(0);
      expect((await log())[0]).toMatchObject({ outcome: 'full_bar', reason: 'follows_the_conversation' });
    }, 30000);
    test('about someone new: a card', async () => {
      expect((await hear('Walter', 'Ada Example is on the calendar at 2 PM.')).pendingActions).toHaveLength(1);
    }, 30000);
  });

  test('at the monthly limit nothing is paid and the usual path answers', async () => {
    const month = addDays(0).slice(0, 7);
    await db('voice_command_log').insert({ lane: 'another_glasses_lane', model: 'x', month, reserved_usd: 24.9999, spent_usd: 24.9999 });
    mockModel.mockResolvedValueOnce(longPath());
    const { body } = await say('Move someone to tomorrow');
    expect(body.response).toBe('The usual path answered.');
    expect(modelsAsked()).not.toContain(MODELS.VOICE_COMMAND);
    expect(await log()).toHaveLength(1);
  }, 30000);

  test('two calls at once cannot both take the last cents', async () => {
    const month = addDays(0).slice(0, 7);
    await db('voice_command_log').insert({ lane: 'x', model: 'x', month, reserved_usd: 24.99, spent_usd: 24.99 });
    const claim = () => Spend.reserve({ lane: 'x', model: MODELS.VOICE_COMMAND, maxInputTokens: 60000, maxOutputTokens: 1000 });
    const results = await Promise.all([claim(), claim(), claim()]);
    expect(results.filter((r) => r.id)).toHaveLength(1);
    expect(results.filter((r) => r.refused === 'limit')).toHaveLength(2);
  }, 30000);

  test('a model with no price is never called, and a failed call keeps its reserve', async () => {
    await expect(Spend.reserve({ lane: 'x', model: 'no-such-model', maxInputTokens: 10, maxOutputTokens: 10 })).resolves.toEqual({ refused: 'unpriced' });
    mockModel.mockRejectedValueOnce(Object.assign(new Error('overloaded'), { status: 529 })).mockResolvedValueOnce(longPath());
    const { body } = await say('Move someone to tomorrow');
    expect(body.response).toBe('The usual path answered.');
    const [row] = await log();
    expect(row.outcome).toBe('full_bar');
    expect(row.spent_usd).toBe(row.reserved_usd);
  }, 30000);
});
