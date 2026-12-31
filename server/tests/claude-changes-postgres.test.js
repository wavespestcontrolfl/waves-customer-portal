/** Changes Claude asks for with the owner's key (services/claude-changes.js): the real key, card store, Approvals list,
 * its bell and the confirm route on real Postgres. No model runs. Needs DATABASE_URL. Made-up people only. */
const crypto = require('crypto');
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const SKIP = !process.env.DATABASE_URL;
const suite = SKIP ? describe.skip : describe;

suite('a change Claude asks for', () => {
  const originalEnv = { ...process.env };
  const owner = crypto.randomUUID();
  const other = crypto.randomUUID();
  const customer = crypto.randomUUID();
  const IB = '/api/admin/intelligence-bar';
  let db; let jwt; let server; let origin; let key;
  const staff = (id = owner) => jwt.sign({ type: 'access', tokenVersion: 1, technicianId: id, role: 'admin', jti: crypto.randomUUID() }, process.env.JWT_SECRET, { expiresIn: '1h' });
  const send = async (method, path, token, body) => {
    const response = await fetch(`${origin}${path}`, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: response.status, body: await response.json().catch(() => null) };
  };
  const rpc = async (method, params) => (await send('POST', '/api/mcp-admin', key, { jsonrpc: '2.0', id: 1, method, params })).body.result;
  const use = async (name, args) => JSON.parse((await rpc('tools/call', { name, arguments: args })).content[0].text);
  const access = (body) => send('PUT', '/api/admin/claude-access', staff(), body);
  const rename = (city = 'Nokomis') => use('suggest_change', { change: 'update_customer', input: { customer_id: customer, updates: { city } }, why: 'Fix the city for Test Customer' });
  const waiting = async (as = staff()) => (await send('GET', `${IB}/waiting?from=claude`, as)).body.waiting;
  const bells = () => db('notifications').whereRaw("metadata->>'dedupeKey' = ?", [`approvals:${owner}`]).select('id', 'link', 'metadata', 'read_at', 'done_at');
  const confirm = (card, token = staff()) => send('POST', `${IB}/confirm-action`, token, { pending_action_id: card.id, contract_hash: card.contract_hash });
  const cityNow = async () => (await db('customers').where({ id: customer }).first('city')).city;

  beforeAll(async () => {
    Object.assign(process.env, { NODE_ENV: 'test', JWT_SECRET: crypto.randomBytes(32).toString('hex'), GATE_MCP_ADMIN_READ: 'true', GATE_IB_PLATFORM: 'true',
      GATE_IB_VOICE_WAITING: 'false', IB_FULL_ACCESS_EMAILS: `owner-${owner.slice(0, 8)}@synthetic.test` });
    delete process.env.IB_WRITES_DISABLED;
    db = require('../models/db');
    jwt = require('jsonwebtoken');
    await db('technicians').insert([
      { id: owner, name: 'Synthetic owner', email: process.env.IB_FULL_ACCESS_EMAILS, role: 'admin', active: true, auth_token_version: 1 },
      { id: other, name: 'Synthetic office', email: `office-${other.slice(0, 8)}@synthetic.test`, role: 'admin', active: true, auth_token_version: 1 },
    ]);
    await db('customers').insert({ id: customer, first_name: 'Test', last_name: `Claudeask${customer.slice(0, 4)}`, phone: '+15550700001', address_line1: '1 Example Street', city: 'Venice', state: 'FL', zip: '34285', active: true });
    const express = require('express');
    const app = express();
    const mcpAdmin = require('../routes/mcp-admin');
    app.use('/api/mcp-admin', ...mcpAdmin.mcpAdminPreParsers);
    app.use(express.json());
    app.use('/api/mcp-admin', mcpAdmin);
    app.use('/api/admin/claude-access', require('../routes/admin-claude-access'));
    app.use('/api/admin/agents', require('../routes/admin-agents'));
    app.use('/api/admin/equipment', require('../routes/admin-equipment'));
    app.use(IB, require('../middleware/admin-auth').adminAuthenticate, require('../routes/admin-intelligence-bar'));
    server = await new Promise((resolve) => { const running = app.listen(0, '127.0.0.1', () => resolve(running)); });
    origin = `http://127.0.0.1:${server.address().port}`;
  }, 60000);
  beforeEach(async () => {
    delete process.env.IB_WRITES_DISABLED;
    await db('notifications').whereIn('id', (await bells()).map(({ id }) => id)).del();
    await db('ib_pending_actions').where({ requested_by: owner }).del();
    await db('ib_tasks').where({ actor_id: owner }).del();
    await db('claude_access').where({ technician_id: owner }).del();
    await db('claude_access_keys').where({ technician_id: owner }).del();
    await db('customers').where({ id: customer }).update({ city: 'Venice' });
    key = (await send('POST', '/api/admin/claude-access/keys', staff(), { name: 'Test place' })).body.key;
  });
  afterAll(async () => {
    if (server) await new Promise((resolve) => { server.close(resolve); });
    if (db) {
      await db('notifications').whereIn('id', (await bells()).map(({ id }) => id)).del();
      await db('ib_pending_actions').where({ requested_by: owner }).del();
      await db('ib_tasks').where({ actor_id: owner }).del();
      await db('audit_log').where({ actor_id: owner }).del().catch(() => {});
      await db('customers').where({ id: customer }).del();
      await db('technicians').whereIn('id', [owner, other]).del();
      await db.destroy();
    }
    process.env = originalEnv;
  }, 60000);

  test('changes nothing until the owner taps its card, then happens once', async () => {
    const asked = await rename();
    expect(asked.data).toMatchObject({ waiting_for_owner: true });
    expect(await cityNow()).toBe('Venice');
    const [item] = await waiting();
    expect(item).toMatchObject({ said: 'Fix the city for Test Customer', title: expect.stringMatching(/^Change .*record\?$/), fact: expect.any(String), tool: 'update_customer' });
    expect((await send('GET', `${IB}/waiting`, staff())).body.waiting).toEqual([]);
    expect((await confirm(item.card)).body).toMatchObject({ success: true });
    expect(await cityNow()).toBe('Nokomis');
    expect(await waiting()).toEqual([]);
    expect((await confirm(item.card)).status).toBe(409);
  });

  test('the key itself can neither read the list nor tap the card, and nobody else sees it', async () => {
    await rename();
    const [item] = await waiting();
    expect((await confirm(item.card, key)).status).toBe(401);
    expect((await send('GET', `${IB}/waiting`, key)).status).toBe(401);
    expect(await waiting(staff(other))).toEqual([]);
    expect((await confirm(item.card, staff(other))).status).toBe(403);
    expect(await cityNow()).toBe('Venice');
  });

  test('one bell rings for each new request and closes itself only when the last one is decided', async () => {
    await rename();
    const [first] = await bells();
    expect(first).toMatchObject({ link: '/admin/agents?tab=needs-you', read_at: null, done_at: null, metadata: { ownerOnly: true } });
    await db('notifications').where({ id: first.id }).update({ read_at: new Date() });
    await rename('Osprey');
    expect(await bells()).toEqual([expect.objectContaining({ id: first.id, read_at: null, done_at: null })]);
    const [newest] = await waiting();
    const drop = ({ id }) => send('POST', `${IB}/cancel-action`, staff(), { pending_action_id: id });
    expect((await drop(newest)).status).toBe(200);
    for (const left of await waiting()) {
      expect((await bells())[0].done_at).toBeNull();
      expect((await drop(left)).status).toBe(200);
    }
    expect((await bells())[0].done_at).not.toBeNull();
    await rename('Laurel');
    expect(await bells()).toEqual([expect.objectContaining({ id: first.id, read_at: null, done_at: null })]);
    await confirm((await waiting())[0].card);
    expect((await bells())[0].done_at).not.toBeNull();
  });

  test('a request decided before its bell rang leaves no bell behind', async () => {
    await rename();
    const [item] = await waiting();
    await db('notifications').whereIn('id', (await bells()).map(({ id }) => id)).del();
    await confirm(item.card);
    await require('../services/intelligence-bar/approvals-bell').ring(owner, item.id);
    expect(await bells()).toEqual([expect.objectContaining({ done_at: expect.any(Date) })]);
  });

  test('a tap refused because the record changed uses up the request, and its bell closes', async () => {
    await rename();
    const [item] = await waiting();
    await db('customers').where({ id: customer }).update({ city: 'Englewood' });
    expect((await confirm(item.card)).status).toBe(409);
    expect(await cityNow()).toBe('Englewood');
    expect(await waiting()).toEqual([]);
    expect((await bells())[0].done_at).not.toBeNull();
  });

  test('an old request whose record is gone cannot open but can be dropped, and its bell closes', async () => {
    await rename();
    const [item] = await waiting();
    await db('ib_pending_actions').where({ id: item.id }).update({ expires_at: new Date(Date.now() - 1000), params: db.raw("jsonb_set(params::jsonb, '{customer_id}', to_jsonb(?::text))", [crypto.randomUUID()]) });
    expect((await send('POST', `${IB}/show-again`, staff(), { pending_action_id: item.id })).status).toBeGreaterThanOrEqual(400);
    expect((await send('POST', `${IB}/cancel-action`, staff(), { pending_action_id: item.id })).status).toBe(200);
    expect(await waiting()).toEqual([]);
    expect((await bells())[0].done_at).not.toBeNull();
  });

  describe('the owner wants something different', () => {
    const different = (id, words, as = staff()) => send('POST', `${IB}/waiting/different`, as, { pending_action_id: id, words });
    const wants = async () => (await use('list_checks', {})).data.ownerWantsDifferent;
    const ask = (city, more = {}) => use('suggest_change', { change: 'update_customer', input: { customer_id: customer, updates: { city } }, why: 'Fix the city', ...more });

    test('his words wait for a chat, change nothing, and the new card takes the old one\'s place', async () => {
      await ask('Nokomis');
      const [item] = await waiting();
      expect((await different(item.id, ' Osprey, not Nokomis ')).body).toEqual({ saved: true });
      expect(await cityNow()).toBe('Venice');
      expect((await bells())[0].done_at).not.toBeNull();
      expect(await waiting()).toEqual([expect.objectContaining({ id: item.id, note: expect.objectContaining({ words: 'Osprey, not Nokomis' }) })]);
      const [wish] = await wants();
      expect(wish).toMatchObject({ change: 'update_customer', his_words: 'Osprey, not Nokomis', asked: { customer_id: customer, updates: { city: 'Nokomis' } } });
      // The same card again is not an answer to that.
      expect((await ask('Nokomis', { answers: wish.request })).data).toMatchObject({ already_asked: true, his_words: 'Osprey, not Nokomis' });
      expect(await waiting()).toHaveLength(1);
      expect((await ask('Osprey', { answers: wish.request })).data).toMatchObject({ waiting_for_owner: true });
      const left = await waiting();
      expect(left.map(({ note, id }) => [note, id === item.id])).toEqual([[undefined, false]]);
      expect((await bells())[0].done_at).toBeNull();
      expect(await wants()).toEqual([]);
      expect((await confirm(item.card)).status).toBe(409);
      expect(await cityNow()).toBe('Venice');
      expect((await send('GET', `${IB}/waiting?from=claude`, staff())).body.finished[0].fact).toBe('You asked for something different. Claude made a new card.');
    });

    test('cards that wait for a chat never push one that needs him off the list', async () => {
      await ask('Nokomis');
      await ask('Laurel');
      const [newest, oldest] = await waiting();
      await different(newest.id, 'Osprey');
      const shown = await require('../services/intelligence-bar/voice-waiting').list(owner, { from: 'claude', limit: 1 });
      expect(shown.map(({ id }) => id)).toEqual([oldest.id, newest.id]);
    });

    test('said on a card that led to another, it counts for the one that is open', async () => {
      await ask('Nokomis');
      const [item] = await waiting();
      const row = await db('ib_pending_actions').where({ id: item.id }).first();
      const picker = crypto.randomUUID();
      const json = Object.fromEntries(['params', 'contract', 'result'].map((key) => [key, row[key] && JSON.stringify(row[key])]));
      await db('ib_pending_actions').insert({ ...row, ...json, id: picker, step_key: 'picker', status: 'cancelled' });
      // Changed on another screen since: that is not the card he read.
      expect((await different(picker, 'Osprey')).status).toBe(409);
      await db('ib_pending_actions').where({ id: picker }).update({ status: 'confirmed', result: JSON.stringify({ chosen_product_id: 'made-up' }) });
      expect((await different(picker, 'Osprey')).status).toBe(200);
      expect((await wants()).map((wish) => wish.his_words)).toEqual(['Osprey']);
    });

    test('the change he did not want is no answer, even once it came true', async () => {
      await ask('Nokomis');
      const [item] = await waiting();
      await different(item.id, 'Osprey');
      const [wish] = await wants();
      const truth = jest.spyOn(require('../services/claude-already-true'), 'alreadyTrue');
      expect((await ask('Nokomis', { answers: wish.request })).data).toMatchObject({ already_asked: true, his_words: 'Osprey' });
      expect(truth).not.toHaveBeenCalled();
      truth.mockRestore();
      expect(await waiting()).toHaveLength(1);
    });

    test('words he writes while a card is being ended count', async () => {
      await ask('Nokomis');
      const [item] = await waiting();
      const { endCard } = require('../services/intelligence-bar/voice-waiting');
      let ending;
      await db.transaction(async (trx) => {
        const { task_id: id } = await trx('ib_pending_actions').where({ id: item.id }).forUpdate().first('task_id');
        await trx('ib_tasks').where({ id }).update({ request: trx.raw(`request || '{"note": {"words": "Osprey"}}'::jsonb`) });
        ending = endCard(owner, { id: item.id }, {}, "request->'note' IS NOT NULL");
        // It waits for this card before he is done writing.
        await new Promise((ready) => { setTimeout(ready, 300); });
      });
      expect(await ending).toBe(false);
      expect(await waiting()).toHaveLength(1);
    });

    test('with "Ask me first" off, the change he wanted instead is still a card he taps', async () => {
      await ask('Nokomis');
      const [item] = await waiting();
      await different(item.id, 'Osprey');
      const [{ request, asked }] = await wants();
      await db('claude_access').where({ technician_id: owner }).update({ asks_first: false });
      try {
        const make = (input) => use('make_change', { change: 'update_customer', input, why: 'He said so', answers: request });
        expect((await make(asked)).data).toMatchObject({ already_asked: true, his_words: 'Osprey' });
        expect(await waiting()).toHaveLength(1);
        const other = JSON.parse(JSON.stringify(asked).replace('Nokomis', 'Osprey'));
        expect((await make(other)).data).toMatchObject({ waiting_for_owner: true });
        const left = await waiting();
        expect(left).toHaveLength(1);
        expect(left[0].id).not.toBe(item.id);
        expect(await wants()).toEqual([]);
      } finally { await db('claude_access').where({ technician_id: owner }).update({ asks_first: true }); }
    });

    test('a card he decided, or said more about, while a chat made another keeps that other one away', async () => {
      const { replaceWith } = require('../services/intelligence-bar/voice-waiting');
      const made = async () => {
        await db('ib_pending_actions').where({ requested_by: owner, status: 'pending' }).update({ status: 'cancelled' });
        await ask('Nokomis');
        await ask('Laurel');
        const [mine, old] = await waiting();
        await different(old.id, 'Osprey');
        const [{ request }] = await wants();
        const { task_id: taskId } = await db('ib_pending_actions').where({ id: old.id }).first('task_id');
        const ended = (at) => db('ib_pending_actions').where({ id: old.id }).update({ status: 'cancelled', updated_at: at });
        return { old, mine, ended, wish: { request, taskId, card: { id: old.id } }, byMine: db('ib_pending_actions').where({ id: mine.id }).select('created_at') };
      };
      const left = async () => (await waiting()).map(({ id }) => id);
      // Ended by making the new card: that one stands, unless he wrote other words first. Then his card is back.
      let now = await made();
      await now.ended(now.byMine);
      expect(await replaceWith(owner, now.wish, { id: now.mine.id, own: true })).toBeNull();
      expect(await left()).toEqual([now.mine.id]);
      now = await made();
      await now.ended(now.byMine);
      expect(await replaceWith(owner, { ...now.wish, request: crypto.randomUUID() }, { id: now.mine.id, own: true })).toBe('late');
      expect(await left()).toEqual([now.old.id]);
      // The new card canceled on another screen: his stays.
      now = await made();
      await db('ib_pending_actions').where({ id: now.mine.id }).update({ status: 'cancelled', updated_at: new Date() });
      expect(await replaceWith(owner, now.wish, { id: now.mine.id, own: true })).toBe('late');
      expect(await left()).toEqual([now.old.id]);
      // Ended by him.
      now = await made();
      await now.ended(new Date(Date.now() + 5));
      expect(await replaceWith(owner, now.wish, { id: now.mine.id, own: true })).toBe('late');
      expect(await left()).toEqual([]);
    });

    test('the new card keeps the deadline, unless the chat gives another', async () => {
      const [due, later] = [2, 3].map((days) => new Date(Date.now() + days * 86400000).toISOString());
      await ask('Nokomis', { due_at: due });
      for (const [city, more, now] of [['Osprey', {}, due], ['Laurel', { due_at: later }, later]]) {
        const [item] = await waiting();
        await different(item.id, city);
        const [{ request }] = await wants();
        await ask(city, { answers: request, ...more });
        expect(new Date((await waiting())[0].due).toISOString()).toBe(now);
      }
    });

    test('a stage the quote proves is a card too, once he wanted another one', async () => {
      const [lead, quote] = [crypto.randomUUID(), crypto.randomUUID()];
      await db('estimates').insert({ id: quote, status: 'sent', sent_at: new Date() });
      await db('leads').insert({ id: lead, first_name: 'Fixture', last_name: 'Stage', status: 'new', estimate_id: quote });
      try {
        await ask('Nokomis');
        const [item] = await waiting();
        await different(item.id, 'Mark the quote as sent instead');
        const [{ request }] = await wants();
        const made = await use('suggest_change', { change: 'update_lead_status', input: { lead_id: lead, new_status: 'estimate_sent' }, why: 'He said so', answers: request });
        expect(made.data).toMatchObject({ waiting_for_owner: true });
        expect((await db('leads').where({ id: lead }).first('status')).status).toBe('new');
      } finally {
        await db('leads').where({ id: lead }).del();
        await db('estimates').where({ id: quote }).del();
      }
    });

    test('two chats that answer at once leave one new card', async () => {
      await ask('Nokomis');
      const [item] = await waiting();
      await different(item.id, 'Osprey or Laurel');
      const [{ request }] = await wants();
      const both = await Promise.all(['Osprey', 'Laurel'].map((city) => ask(city, { answers: request })));
      expect(both.filter((made) => made.data?.waiting_for_owner)).toHaveLength(1);
      const left = await waiting();
      expect(left).toHaveLength(1);
      expect(left[0].id).not.toBe(item.id);
    });

    test('two chats that ask for the very same thing at once leave that one card', async () => {
      await ask('Nokomis');
      const [item] = await waiting();
      await different(item.id, 'Osprey');
      const [{ request }] = await wants();
      const both = await Promise.all([1, 2, 3].map(() => ask('Osprey', { answers: request })));
      expect(both.filter((made) => made.data?.waiting_for_owner).length).toBeGreaterThan(0);
      const left = await waiting();
      expect(left).toHaveLength(1);
      expect(left[0].id).not.toBe(item.id);
      expect(left[0].note).toBeUndefined();
    });

    test('two chats that change one field of a lead at once leave one new card', async () => {
      const lead = crypto.randomUUID();
      await db('leads').insert({ id: lead, first_name: 'Fixture', last_name: 'Race', status: 'new' });
      const named = (first, more = {}) => use('suggest_change', { change: 'update_lead_contact', input: { lead_id: lead, first_name: first }, why: 'Wrong name', ...more });
      try {
        await named('Osprey');
        const [item] = await waiting();
        await different(item.id, 'Laurel or Venice');
        const [{ request }] = await wants();
        await Promise.all(['Laurel', 'Venice'].map((first) => named(first, { answers: request })));
        const left = await waiting();
        expect(left).toHaveLength(1);
        expect(left[0].note).toBeUndefined();
      } finally { await db('leads').where({ id: lead }).del(); }
    });

    test('list_checks says when more follows, and the next page has it', async () => {
      const made = Array.from({ length: 21 }, (_, n) => ({ technician_id: owner, what: `Page check ${n}`, chat: 'Paging', due_at: new Date(Date.now() + (n + 1) * 3600000) }));
      await db('agent_checks').insert(made);
      try {
        const first = (await use('list_checks', {})).data;
        const second = (await use('list_checks', { page: 2 })).data;
        expect(first.more).toMatch(/page 2/);
        expect(second.more).toBeUndefined();
        const seen = [...first.waiting, ...second.waiting].filter(({ chat }) => chat === 'Paging').map(({ what }) => what);
        expect(new Set(seen).size).toBe(21);
      } finally { await db('agent_checks').where({ technician_id: owner, chat: 'Paging' }).del(); }
    });

    test('words he wrote again after a chat read them keep their card', async () => {
      await ask('Nokomis');
      const [item] = await waiting();
      await different(item.id, 'Osprey');
      const [old] = await wants();
      await different(item.id, 'Laurel');
      expect((await ask('Osprey', { answers: old.request })).code).toBe('not_found');
      expect((await wants()).map((wish) => wish.his_words)).toEqual(['Laurel']);
      expect(await waiting()).toHaveLength(1);
    });

    test('an area he turned off hides the request and what he said from chats', async () => {
      await ask('Nokomis');
      const [item] = await waiting();
      await different(item.id, 'Osprey');
      const [wish] = await wants();
      await db('claude_access').where({ technician_id: owner }).update({ areas_off: JSON.stringify(['customers']) });
      try {
        expect(await wants()).toEqual([]);
        expect((await ask('Osprey', { answers: wish.request })).error).toBeTruthy();
      } finally { await db('claude_access').where({ technician_id: owner }).update({ areas_off: '[]' }); }
      expect(await waiting()).toHaveLength(1);
    });

    test('a request that came true meanwhile stays while his words wait for a chat', async () => {
      const lead = crypto.randomUUID();
      const { clearAlreadyTrue } = require('../services/claude-already-true');
      await ask('Nokomis');
      const [item] = await waiting();
      await different(item.id, 'Osprey');
      const { task_id: task } = await db('ib_pending_actions').where({ id: item.id }).first('task_id');
      const kept = await db('ib_pending_actions').where({ id: item.id }).first();
      await db('leads').insert({ id: lead, first_name: 'Fixture', last_name: 'Wish', status: 'lost' });
      try {
        await db('ib_pending_actions').where({ id: item.id }).update({ tool_name: 'update_lead_status', params: JSON.stringify({ lead_id: lead, new_status: 'lost' }) });
        expect(await clearAlreadyTrue(owner)).toBe(false);
        await db('ib_tasks').where({ id: task }).update({ request: db.raw("request - 'note'") });
        expect(await clearAlreadyTrue(owner)).toBe(true);
      } finally {
        await db('leads').where({ id: lead }).del();
        await db('ib_pending_actions').where({ id: item.id }).update({ tool_name: kept.tool_name, params: JSON.stringify(kept.params) });
      }
    });

    test('a chat can end only a card he said that about, and he can still decide it himself', async () => {
      await ask('Nokomis');
      const [item] = await waiting();
      const { task_id: request } = await db('ib_pending_actions').where({ id: item.id }).first('task_id');
      expect((await ask('Osprey', { answers: request })).code).toBe('not_found');
      expect((await ask('Osprey', { answers: 'x' })).code).toBe('invalid_input');
      expect(await waiting()).toHaveLength(1);
      expect((await different(item.id, 'Osprey', key)).status).toBe(401);
      expect((await different(item.id, 'Osprey', staff(other))).status).toBe(409);
      expect((await different(item.id, ' ')).status).toBe(409);
      await different(item.id, 'Osprey');
      expect((await confirm(item.card)).body).toMatchObject({ success: true });
      expect(await cityNow()).toBe('Nokomis');
      expect(await wants()).toEqual([]);
      expect((await different(item.id, 'Osprey')).status).toBe(409);
    });
  });

  describe('the owner edits a card', () => {
    const edit = (id, changes, as = staff(), note = undefined) => send('POST', `${IB}/waiting/edit`, as, { pending_action_id: id, changes, note });
    const statusNow = async (id) => (await db('leads').where({ id }).first('status')).status;
    let lead;
    beforeEach(async () => {
      lead = crypto.randomUUID();
      await db('leads').insert({ id: lead, first_name: 'Test', last_name: 'Editlead', phone: '+15550700032', status: 'new' });
      await use('suggest_change', { change: 'update_lead_status', input: { lead_id: lead, new_status: 'duplicate' }, why: 'Same phone' });
    });
    afterEach(async () => {
      await db('lead_activities').where({ lead_id: lead }).del().catch(() => {});
      await db('leads').where({ id: lead }).del();
    });

    test('it makes a new card that says the new thing, and only that one can be confirmed', async () => {
      const [item] = await waiting();
      expect(item.edit).toEqual([expect.objectContaining({ key: 'new_status', value: 'duplicate' })]);
      const made = await edit(item.id, { new_status: 'unresponsive' });
      expect(made).toMatchObject({ status: 200, body: { edit: [expect.objectContaining({ value: 'unresponsive' })] } });
      expect(made.body.pendingAction.contract.plain.to).toBe('No response');
      expect(await statusNow(lead)).toBe('new');
      expect((await confirm(item.card)).status).toBe(409);
      expect(await statusNow(lead)).toBe('new');
      expect((await waiting()).map(({ id }) => id)).toEqual([made.body.pendingAction.id]);
      // A second screen still has the first card.
      expect((await edit(item.id, { new_status: 'contacted' })).status).toBe(409);
      expect((await confirm(made.body.pendingAction)).body).toMatchObject({ success: true });
      expect(await statusNow(lead)).toBe('unresponsive');
      // What the chat asked for is kept.
      expect((await db('ib_tasks').where({ actor_id: owner }).first('request')).request.asked).toEqual({ lead_id: lead, new_status: 'duplicate' });
    });

    test('a new edit of the same field ends the old card by itself, and stands', async () => {
      const named = (first, more = {}) => use('suggest_change', { change: 'update_lead_contact', input: { lead_id: lead, first_name: first }, why: 'Wrong name', ...more });
      expect((await named('Osprey')).data).toMatchObject({ waiting_for_owner: true });
      const old = (await waiting()).find(({ title, id, edit: fields }) => id && !(fields || []).some(({ key }) => key === 'new_status') && title);
      expect((await send('POST', `${IB}/waiting/different`, staff(), { pending_action_id: old.id, words: 'Laurel' })).status).toBe(200);
      const [{ request }] = (await use('list_checks', {})).data.ownerWantsDifferent;
      expect((await named('Laurel', { answers: request })).data).toMatchObject({ waiting_for_owner: true });
      const left = await waiting();
      expect(left).toHaveLength(2);
      expect(left.map(({ id }) => id)).not.toContain(old.id);
      expect(left.every(({ note }) => !note)).toBe(true);
    });

    test('words he writes on another screen while an edit is being saved stay', async () => {
      const [item] = await waiting();
      const Pending = require('../services/intelligence-bar/pending-actions');
      const { task_id: id } = await db('ib_pending_actions').where({ id: item.id }).first('task_id');
      const real = Pending.alsoWaiting;
      // Runs inside the edit, after it read the request.
      const looks = jest.spyOn(Pending, 'alsoWaiting').mockImplementation(async (...args) => {
        await db('ib_tasks').where({ id }).update({ request: db.raw('request || ?::jsonb', [JSON.stringify({ note: { id: crypto.randomUUID(), words: 'Leave it', at: new Date().toISOString() } })]) });
        return real(...args);
      });
      try { expect((await edit(item.id, { new_status: 'unresponsive' })).body.code).toBe('words_since'); } finally { looks.mockRestore(); }
      expect(await waiting()).toEqual([expect.objectContaining({ id: item.id, note: expect.objectContaining({ words: 'Leave it' }) })]);
    });

    test('a card he wanted different and then changes himself needs him again, and rings', async () => {
      const [item] = await waiting();
      expect((await send('POST', `${IB}/waiting/different`, staff(), { pending_action_id: item.id, words: 'Another status' })).status).toBe(200);
      expect((await bells())[0].done_at).not.toBeNull();
      const [{ note }] = await waiting();
      // An editor opened before he wrote that does not know it.
      expect((await edit(item.id, { new_status: 'unresponsive' })).body.code).toBe('words_since');
      expect((await waiting())[0].note).toEqual(note);
      expect((await edit(item.id, { new_status: 'unresponsive' }, staff(), note.id)).status).toBe(200);
      expect((await waiting())[0].note).toBeUndefined();
      expect((await bells())[0].done_at).toBeNull();
    });

    test('asked again after an edit, what he changed it to is a repeat and what the chat first asked is not', async () => {
      const ask = (status) => use('suggest_change', { change: 'update_lead_status', input: { lead_id: lead, new_status: status }, why: 'Same phone' });
      const [item] = await waiting();
      await edit(item.id, { new_status: 'unresponsive' });
      expect((await ask('unresponsive')).data).toMatchObject({ already_asked: true });
      expect(await waiting()).toHaveLength(1);
      expect((await ask('duplicate')).data.already_asked).toBeUndefined();
      expect(await waiting()).toHaveLength(2);
    });

    test('a card cannot be edited into one that already waits', async () => {
      await use('suggest_change', { change: 'update_lead_status', input: { lead_id: lead, new_status: 'unresponsive' }, why: 'No answer' });
      const items = await waiting();
      expect(items).toHaveLength(2);
      const first = items.find(({ edit: [field] }) => field.value === 'duplicate');
      expect(await edit(first.id, { new_status: 'unresponsive' })).toMatchObject({ status: 409, body: { code: 'already_waiting' } });
      expect((await waiting()).map(({ id }) => id).sort()).toEqual(items.map(({ id }) => id).sort());
      // Turned at the same moment into one and the same thing, one stays as it was.
      const answers = await Promise.all(items.map(({ id }) => edit(id, { new_status: 'disqualified' })));
      expect(answers.map(({ status }) => status).sort()).toEqual([200, 409]);
      expect((await waiting()).filter(({ edit: [field] }) => field.value === 'disqualified')).toHaveLength(1);
    });

    test('changed to what the record already says, he is told so and the card stays', async () => {
      const [item] = await waiting();
      expect(await edit(item.id, { new_status: 'new' })).toMatchObject({ status: 409, body: { code: 'already_true', error: 'Test Editlead is already New.' } });
      expect((await waiting()).map(({ id }) => id)).toEqual([item.id]);
    });

    test('an edit and a chat that asks for the same thing at that moment leave one card', async () => {
      const [item] = await waiting();
      await Promise.all([edit(item.id, { new_status: 'unresponsive' }), use('suggest_change', { change: 'update_lead_status', input: { lead_id: lead, new_status: 'unresponsive' }, why: 'No answer' })]);
      expect((await waiting()).filter(({ edit: [field] }) => field.value === 'unresponsive')).toHaveLength(1);
    });

    test('a card another screen already changed opens with that screen\'s words', async () => {
      const [item] = await waiting();
      await edit(item.id, { new_status: 'unresponsive' });
      expect((await send('POST', `${IB}/show-again`, staff(), { pending_action_id: item.id })).body).toMatchObject({ replayed: true, edit: [expect.objectContaining({ value: 'unresponsive' })] });
    });

    test('a refused edit leaves the card as it was, and the key cannot edit', async () => {
      const [item] = await waiting();
      for (const changes of [{ lead_id: crypto.randomUUID() }, { new_status: 'unresponsive', lead_id: lead }, { new_status: 'handled' }]) {
        expect((await edit(item.id, changes)).status).toBe(400);
      }
      expect((await edit(item.id, { new_status: 'unresponsive' }, key)).status).toBe(401);
      expect((await edit(item.id, { new_status: 'unresponsive' }, staff(other))).status).toBe(409);
      expect((await confirm(item.card)).body).toMatchObject({ success: true });
      expect(await statusNow(lead)).toBe('duplicate');
    });

    test('a record that is gone refuses the edit and the card is still there to drop', async () => {
      const [item] = await waiting();
      await db('leads').where({ id: lead }).update({ deleted_at: new Date() });
      expect((await edit(item.id, { new_status: 'unresponsive' })).status).toBeGreaterThanOrEqual(400);
      expect(await db('ib_pending_actions').where({ id: item.id }).first('status', 'expires_at')).toMatchObject({ status: 'pending' });
      expect(await db('ib_pending_actions').where({ id: item.id }).where('expires_at', '>', db.fn.now())).toHaveLength(1);
    });

    test('an edit and a yes at the same moment: one of them wins, never both', async () => {
      const [item] = await waiting();
      const [made, said] = await Promise.all([edit(item.id, { new_status: 'unresponsive' }), confirm(item.card)]);
      expect([made.status, said.status].filter((status) => status === 200)).toHaveLength(1);
      expect(await statusNow(lead)).toBe(said.status === 200 ? 'duplicate' : 'new');
    });
  });

  test('a card that ran out is made again, however long the request waited', async () => {
    await rename();
    const [item] = await waiting();
    await db('ib_pending_actions').where({ id: item.id }).update({ expires_at: new Date(Date.now() - 1000) });
    const again = await send('POST', `${IB}/show-again`, staff(), { pending_action_id: item.id });
    expect(again.status).toBe(200);
    expect((await confirm(again.body.pendingAction)).body).toMatchObject({ success: true });
    expect(await cityNow()).toBe('Nokomis');
    await rename('Osprey');
    const long = new Date(Date.now() - 40 * 86400 * 1000);
    await db('ib_pending_actions').where({ requested_by: owner, status: 'pending' }).update({ expires_at: long });
    await db('ib_tasks').where({ actor_id: owner }).update({ created_at: long, expires_at: long, lease_expires_at: long });
    await require('../services/intelligence-bar/tasks').purgeExpiredTasks();
    const [old, ...rest] = await waiting();
    expect(rest).toEqual([]);
    // The one decided just now stays as long as Finished shows it, then goes.
    expect(await db('ib_tasks').where({ actor_id: owner })).toHaveLength(2);
    await db('ib_pending_actions').where({ requested_by: owner }).whereNot({ status: 'pending' }).update({ updated_at: new Date(Date.now() - 15 * 86400 * 1000) });
    await require('../services/intelligence-bar/tasks').purgeExpiredTasks();
    expect(await db('ib_tasks').where({ actor_id: owner })).toHaveLength(1);
    const late = await send('POST', `${IB}/show-again`, staff(), { pending_action_id: old.id });
    expect((await confirm(late.body.pendingAction)).body).toMatchObject({ success: true });
    expect(await cityNow()).toBe('Osprey');
  });

  test('a request that waited through the nightly cleanup still opens as a fresh card', async () => {
    await rename();
    const [item] = await waiting();
    await db('ib_pending_actions').where({ id: item.id }).update({ expires_at: new Date(Date.now() - 1000) });
    await require('../services/intelligence-bar/tasks').purgeExpiredTasks();
    expect((await db('ib_pending_actions').where({ id: item.id }).first('params')).params).not.toHaveProperty('_ib_task_context');
    const again = await send('POST', `${IB}/show-again`, staff(), { pending_action_id: item.id });
    expect(again.status).toBe(200);
    expect((await confirm(again.body.pendingAction)).body).toMatchObject({ success: true });
    expect(await cityNow()).toBe('Nokomis');
  });

  test('a request asked for twice stays one card, and one the records already show makes none', async () => {
    await rename();
    expect((await rename()).data).toMatchObject({ waiting_for_owner: true, already_asked: true });
    const [item, ...more] = await waiting();
    expect(more).toEqual([]);
    // Its first card is dead, and it opens from the record as it is now.
    await db('customers').where({ id: customer }).update({ city: 'Englewood' });
    expect(item.card).toBeNull();
    const again = await send('POST', `${IB}/show-again`, staff(), { pending_action_id: item.id });
    expect((await confirm(again.body.pendingAction)).body).toMatchObject({ success: true });
    expect(await cityNow()).toBe('Nokomis');
    await rename('Osprey');
    await rename('Laurel');
    expect(await waiting()).toHaveLength(2);
    const lead = crypto.randomUUID();
    await db('leads').insert({ id: lead, first_name: 'Test', last_name: 'Alreadylost', phone: '+15550700031', status: 'duplicate' });
    try {
      const asked = await use('suggest_change', { change: 'update_lead_status', input: { lead_id: lead, new_status: 'duplicate' }, why: 'Same phone' });
      expect(asked.data).toMatchObject({ already_true: true, evidence: expect.stringMatching(/already/) });
      expect(await waiting()).toHaveLength(2);
    } finally { await db('leads').where({ id: lead }).del(); }
  });

  test('two chats that ask for one change at the same moment make one card', async () => {
    const answers = await Promise.all([rename(), rename(), rename()]);
    expect(answers.every((one) => one.data?.waiting_for_owner)).toBe(true);
    expect(await waiting()).toHaveLength(1);
  });

  test('a post asked for by its words leaves the list once it is off the schedule, and putting it back rings again', async () => {
    const title = `Sample post ${owner.slice(0, 8)}`;
    const [{ id: post }] = await db('social_media_posts').insert({ title, source_type: 'series', status: 'scheduled', publish_status: 'pending', platforms_posted: JSON.stringify(['gbp']), custom_content: JSON.stringify({ gbp: 'Sample words' }), scheduled_for: new Date(Date.now() + 86400000) }).returning('id');
    try {
      expect((await use('suggest_change', { change: 'unschedule_social_post', input: { post: title }, why: 'It has the wrong date' })).data).toMatchObject({ waiting_for_owner: true });
      const [item] = await waiting();
      await db('social_media_posts').where({ id: post }).update({ status: 'draft', scheduled_for: null });
      expect(await waiting()).toEqual([]);
      expect((await bells())[0].done_at).not.toBeNull();
      expect((await send('POST', `${IB}/waiting/reopen`, staff(), { pending_action_id: item.id })).body).toEqual({ reopened: true });
      expect((await bells())[0].done_at).toBeNull();
      expect((await waiting()).map(({ id }) => id)).toEqual([item.id]);
      // Another post with the same name never takes its place.
      await db('social_media_posts').insert({ title, source_type: 'series', status: 'scheduled', publish_status: 'pending', platforms_posted: JSON.stringify(['gbp']), custom_content: JSON.stringify({ gbp: 'Sample words' }), scheduled_for: new Date(Date.now() + 86400000) });
      const again = await send('POST', `${IB}/show-again`, staff(), { pending_action_id: item.id });
      expect(again.body.pendingAction).toBeUndefined();
      expect(JSON.stringify(again.body)).toMatch(/not scheduled/);
    } finally { await db('social_media_posts').where({ title }).del(); }
  });

  test('the same words for another record are another request, and for the same record they are not', async () => {
    const title = `Same words ${owner.slice(0, 8)}`;
    const put = async () => (await db('social_media_posts').insert({ title, source_type: 'series', status: 'scheduled', publish_status: 'pending', platforms_posted: JSON.stringify(['gbp']), custom_content: JSON.stringify({ gbp: 'Sample words' }), scheduled_for: new Date(Date.now() + 86400000) }).returning('id'))[0].id;
    const stop = () => use('suggest_change', { change: 'unschedule_social_post', input: { post: title }, why: 'It has the wrong date' });
    try {
      const first = await put();
      await stop();
      expect((await stop()).data).toMatchObject({ already_asked: true });
      await db('social_media_posts').where({ id: first }).update({ status: 'draft', scheduled_for: null });
      const second = await put();
      expect((await stop()).data.already_asked).toBeUndefined();
      await waiting();
      expect(await db('ib_pending_actions').where({ requested_by: owner, status: 'pending' }).select(db.raw("contract->'plain'->>'post_id' as post"))).toEqual([{ post: second }]);
    } finally { await db('social_media_posts').where({ title }).del(); }
  });

  test('asked for again, the earlier of the two times counts', async () => {
    const ask = (due) => use('suggest_change', { change: 'update_customer', input: { customer_id: customer, updates: { city: 'Nokomis' } }, why: 'Fix the city', ...(due ? { due_at: due } : {}) });
    const due = async () => (await waiting())[0].due;
    await ask();
    expect(await due()).toBeNull();
    await ask('2099-02-05T12:00:00Z');
    expect(await due()).toBe('2099-02-05T12:00:00.000Z');
    await ask('2099-01-05T12:00:00Z');
    await ask('2099-03-05T12:00:00Z');
    await ask();
    expect(await due()).toBe('2099-01-05T12:00:00.000Z');
    expect(await waiting()).toHaveLength(1);
  });

  test('a card shown again is not in Finished until it is decided, and then once', async () => {
    const finished = async () => (await send('GET', `${IB}/waiting?from=claude`, staff())).body.finished;
    await rename();
    const [item] = await waiting();
    await db('ib_pending_actions').where({ id: item.id }).update({ expires_at: new Date(Date.now() - 1000) });
    const again = await send('POST', `${IB}/show-again`, staff(), { pending_action_id: item.id });
    expect(await finished()).toEqual([]);
    await confirm(again.body.pendingAction);
    expect(await finished()).toEqual([expect.objectContaining({ fact: expect.stringMatching(/^You tapped/), reopens: false })]);
  });

  test('a time after which a change is no use must be exact, and the key cannot put a request back', async () => {
    const ask = (due) => use('suggest_change', { change: 'update_customer', input: { customer_id: customer, updates: { city: 'Nokomis' } }, why: 'Before the visit', due_at: due });
    expect((await ask('tomorrow')).code).toBe('invalid_input');
    await ask('2099-01-05T12:00:00-05:00');
    const [item] = await waiting();
    expect(item).toMatchObject({ due: '2099-01-05T17:00:00.000Z', fact: expect.stringMatching(/^By /) });
    await db('ib_pending_actions').where({ id: item.id }).update({ expires_at: new Date(Date.now() - 1000) });
    expect((await send('POST', `${IB}/show-again`, staff(), { pending_action_id: item.id })).body.by).toMatchObject({ due: '2099-01-05T17:00:00.000Z', fact: expect.stringMatching(/^By /) });
    expect((await send('POST', `${IB}/waiting/reopen`, key, { pending_action_id: item.id })).status).toBe(401);
    expect((await send('POST', `${IB}/waiting/reopen`, staff(), { pending_action_id: item.id })).status).toBe(409);
  });

  test('with the list it waits in switched off, nothing can be asked for and the look-ups stay', async () => {
    process.env.GATE_IB_PLATFORM = 'false';
    try {
      const names = (await rpc('tools/list')).tools.map((tool) => tool.name);
      expect(names).toContain('query_customers');
      expect(names).not.toContain('suggest_change');
      expect((await rename()).error).toContain('unknown tool');
    } finally { process.env.GATE_IB_PLATFORM = 'true'; }
  });

  test('"Make changes" off leaves the look-ups and takes the asking away', async () => {
    expect((await access({ changes: false })).body.changes).toBe(false);
    const names = (await rpc('tools/list')).tools.map((tool) => tool.name);
    expect(names).toContain('query_customers');
    expect(names).not.toContain('suggest_change');
    expect(await rename()).toEqual({ error: 'unknown tool: suggest_change' });
    expect((await rpc('initialize', {})).instructions).toContain('look-ups only');
    expect((await send('POST', '/api/admin/claude-access/keys', staff(), { name: 'Second place' })).body.access.changes).toBe(false);
    expect((await access({ changes: 'yes' })).status).toBe(400);
    expect((await access({ asksFirst: 'no' })).status).toBe(400);
    expect((await access({})).body.asksFirst).toBe(true);
  });

  test('an area that is off, the write pause, an unknown name and a wrong input each refuse with no card', async () => {
    await access({ areasOff: ['money'] });
    expect((await rename()).code).toBe('area_off');
    expect((await use('find_changes', { words: 'customer city' })).data.every_change).not.toContain('update_customer');
    await access({ areasOff: [] });
    process.env.IB_WRITES_DISABLED = 'true';
    expect((await rename()).code).toBe('writes_disabled');
    delete process.env.IB_WRITES_DISABLED;
    const ask = (change, input) => use('suggest_change', { change, input, why: 'Test' });
    expect((await ask('query_customers', {})).code).toBe('unknown_change');
    expect((await ask('request_instant_payout', {})).code).toBe('unknown_change');
    expect((await ask('update_customer', { nope: true })).code).toBe('invalid_input');
    expect((await use('suggest_change', { change: 'update_customer', input: { customer_id: customer, updates: { city: 'X' } } })).code).toBe('invalid_input');
    expect((await ask('update_customer', { customer_id: crypto.randomUUID(), updates: { city: 'X' } })).error).toBeTruthy();
    expect(await waiting()).toEqual([]);
  });

  test('finding a change names it with what it takes', async () => {
    const found = (await use('find_changes', { words: 'move a visit to another day' })).data;
    expect(found.changes.map((row) => row.change)).toContain('move_stops_to_day');
    expect(found.changes[0].input_schema.type).toBe('object');
    expect(found.every_change).toEqual(expect.arrayContaining(['send_sms', 'reschedule_appointment', 'adjust_stock']));
  });

  describe('a lead status', () => {
    const lead = crypto.randomUUID();
    const quote = crypto.randomUUID();
    const hourAgo = new Date(Date.now() - 3600000);
    const stage = async () => (await db('leads').where({ id: lead }).first('status')).status;
    const move = (to, more = {}) => use('suggest_change', { change: 'update_lead_status', input: { lead_id: lead, new_status: to, ...more }, why: 'Fix the stage' });
    const quoteIs = (stamps) => db('estimates').where({ id: quote }).update({ sent_at: null, viewed_at: null, ...stamps });
    beforeAll(() => db('estimates').insert({ id: quote, customer_name: 'Fixture Lead', customer_phone: '+12025550123', token: crypto.randomUUID(), status: 'sent' }));
    beforeEach(async () => {
      await db('lead_activities').where({ lead_id: lead }).del();
      await db('leads').where({ id: lead }).del();
      await db('leads').insert({ id: lead, first_name: 'Fixture', last_name: 'Lead', phone: '+12025550123', status: 'contacted', estimate_id: quote });
    });
    afterAll(async () => { await db('leads').where({ id: lead }).del(); await db('estimates').where({ id: quote }).del(); });

    test('its own quote proves changes at once, with its history line and no card', async () => {
      await quoteIs({ sent_at: hourAgo, viewed_at: hourAgo });
      expect((await move('estimate_viewed')).data).toMatchObject({ changed: true });
      expect(await stage()).toBe('estimate_viewed');
      expect(await waiting()).toEqual([]);
      expect(await db('lead_activities').where({ lead_id: lead, activity_type: 'status_change' })).toHaveLength(1);
    });

    test('a request made before the quote was opened does not hold the change back, and leaves the list', async () => {
      await quoteIs({ sent_at: hourAgo });
      expect((await move('estimate_viewed')).data).toMatchObject({ waiting_for_owner: true });
      await quoteIs({ sent_at: hourAgo, viewed_at: hourAgo });
      expect((await move('estimate_viewed')).data).toMatchObject({ changed: true });
      expect(await waiting()).toEqual([]);
      expect((await bells())[0].done_at).not.toBeNull();
    });

    test('a change that was made is said to be made, also when older requests cannot be cleared', async () => {
      await quoteIs({ sent_at: hourAgo, viewed_at: hourAgo });
      const list = jest.spyOn(require('../services/intelligence-bar/voice-waiting'), 'list').mockRejectedValueOnce(new Error('no connection'));
      const { data } = await move('estimate_viewed');
      list.mockRestore();
      expect(data).toMatchObject({ changed: true });
      expect(await stage()).toBe('estimate_viewed');
    });

    test.each([
      ['a quote nobody opened', { sent_at: hourAgo }, 'estimate_viewed', {}],
      ['a quote that never went out', {}, 'estimate_sent', {}],
      ['won', { sent_at: hourAgo, viewed_at: hourAgo }, 'won', {}],
      ['lost', { sent_at: hourAgo, viewed_at: hourAgo }, 'lost', { lost_reason: 'price' }],
      ['words added to the record', { sent_at: hourAgo, viewed_at: hourAgo }, 'estimate_viewed', { notes: 'Called twice' }],
    ])('%s still waits for the owner', async (_what, stamps, to, more) => {
      await quoteIs(stamps);
      expect((await move(to, more)).data).toMatchObject({ waiting_for_owner: true });
      expect(await stage()).toBe('contacted');
      expect(await waiting()).toHaveLength(1);
    });

    test.each([
      ['is won', { status: 'won' }, 'won'],
      ['gets another quote', { estimate_id: null }, 'contacted'],
    ])('a lead that %s just after its proof was read is not changed: it asks', async (_what, moved, stays) => {
      await quoteIs({ sent_at: hourAgo, viewed_at: hourAgo });
      const bar = require('../routes/admin-intelligence-bar');
      const propose = bar.proposeForClaude;
      const spy = jest.spyOn(bar, 'proposeForClaude').mockImplementationOnce(async (...args) => {
        await db('leads').where({ id: lead }).update(moved);
        return propose(...args);
      });
      const { data } = await move('estimate_viewed');
      spy.mockRestore();
      expect(data).toMatchObject({ waiting_for_owner: true });
      expect(await stage()).toBe(stays);
      expect(await waiting()).toHaveLength(1);
      expect(await db('lead_activities').where({ lead_id: lead, activity_type: 'status_change' })).toEqual([]);
    });

    describe('done without asking', () => {
      const done = async () => (await send('GET', `${IB}/waiting?from=claude`, staff())).body.finished.filter((row) => row.done);
      const undo = (id, as = staff()) => send('POST', `/api/admin/agents/done/${id}/undo`, as);
      const opened = async () => { await quoteIs({ sent_at: hourAgo, viewed_at: hourAgo }); return move('estimate_viewed'); };
      beforeEach(() => db('claude_done').where({ technician_id: owner }).del());
      afterAll(() => db('claude_done').where({ technician_id: owner }).del());

      test('is listed, and Undo puts the status back once and is counted; the same request asks from then on', async () => {
        expect((await opened()).data).toMatchObject({ changed: true });
        const [row] = await done();
        expect(row).toMatchObject({ fact: 'Contacted → Quote opened. Undo does not change the ad reports.', done: { undone: false } });
        expect((await undo(row.done.id, key)).status).toBe(401);
        expect((await undo(row.done.id, staff(other))).status).toBe(403);
        expect(await stage()).toBe('estimate_viewed');
        expect((await Promise.all([undo(row.done.id), undo(row.done.id)])).map(({ status }) => status).sort()).toEqual([200, 409]);
        expect(await stage()).toBe('contacted');
        expect(await done()).toEqual([expect.objectContaining({ fact: 'You undid this. That does not change the ad reports.', done: { id: row.done.id, undone: true } })]);
        expect((await move('estimate_viewed')).data).toMatchObject({ waiting_for_owner: true });
        expect(await stage()).toBe('contacted');
      });

      test.each([
        ['another status', () => db('leads').where({ id: lead }).update({ status: 'won' }), 'won'],
        ['another quote on the lead', () => db('leads').where({ id: lead }).update({ estimate_id: null }), 'estimate_viewed'],
        ['the same status, set again by a person', () => db('lead_activities').insert({ lead_id: lead, activity_type: 'status_change', description: 'Status: contacted → estimate_viewed', performed_by: 'Office' }), 'estimate_viewed'],
      ])('Undo refuses after %s', async (_what, later, stays) => {
        await opened();
        const [row] = await done();
        await later();
        expect(await undo(row.done.id)).toMatchObject({ status: 409, body: { error: 'It changed since, so it was not undone.' } });
        expect(await stage()).toBe(stays);
        expect((await done())[0].done.undone).toBe(false);
      });

      test('no change without its Undo: when that cannot be saved, nothing changes', async () => {
        const ClaudeDone = require('../services/claude-done');
        const spy = jest.spyOn(ClaudeDone, 'keep').mockRejectedValue(new Error('not saved'));
        const said = await opened();
        spy.mockRestore();
        expect(said.data?.changed).not.toBe(true);
        expect(await stage()).toBe('contacted');
      });

      test('undone while another chat was about to do the same: it stays undone', async () => {
        const ClaudeDone = require('../services/claude-done');
        const real = ClaudeDone.reserve;
        await quoteIs({ sent_at: hourAgo, viewed_at: hourAgo });
        // The other chat makes the change, and he undoes it, after this one took its place.
        const spy = jest.spyOn(ClaudeDone, 'reserve').mockImplementationOnce(async (...args) => {
          const place = await real(...args);
          await move('estimate_viewed');
          await undo((await done())[0].done.id);
          return place;
        });
        const said = await move('estimate_viewed');
        spy.mockRestore();
        expect(said.data?.changed).not.toBe(true);
        expect(await stage()).toBe('contacted');
        expect((await move('estimate_viewed')).data).toMatchObject({ waiting_for_owner: true });
      });

      test('what he writes on one of these just after the look counts too', async () => {
        const ClaudeDone = require('../services/claude-done');
        const real = ClaudeDone.reserve;
        await quoteIs({ sent_at: hourAgo, viewed_at: hourAgo });
        await move('lost');
        const [item] = await waiting();
        const spy = jest.spyOn(ClaudeDone, 'reserve').mockImplementationOnce(async (...args) => {
          await send('POST', `${IB}/waiting/different`, staff(), { pending_action_id: item.id, words: 'Not yet' });
          return real(...args);
        });
        const said = await move('estimate_viewed');
        spy.mockRestore();
        expect(said.data?.changed).not.toBe(true);
        expect(await stage()).toBe('contacted');
        expect(await done()).toEqual([]);
      });

      test('while he wants one of these different, the others ask', async () => {
        await quoteIs({ sent_at: hourAgo, viewed_at: hourAgo });
        await move('lost');
        const [item] = await waiting();
        await send('POST', `${IB}/waiting/different`, staff(), { pending_action_id: item.id, words: 'Not yet' });
        expect((await move('estimate_viewed')).data).toMatchObject({ waiting_for_owner: true });
        expect(await stage()).toBe('contacted');
      });

      test('thirty of them do not push out the requests that ended', async () => {
        await move('lost');
        const [item] = await waiting();
        await db('ib_pending_actions').where({ id: item.id }).update({ status: 'cancelled', updated_at: db.raw("now() - interval '1 day'") });
        const [card] = await db('ib_pending_actions').where({ id: item.id });
        const [task] = await db('ib_tasks').where({ id: card.task_id });
        for (let n = 0; n < 30; n += 1) {
          const ids = { id: crypto.randomUUID(), task_id: crypto.randomUUID() };
          await db('ib_tasks').insert({ ...task, id: ids.task_id, request_key: crypto.randomUUID(), request: JSON.stringify(task.request) });
          await db('ib_pending_actions').insert({ ...card, ...ids, params: JSON.stringify(card.params), contract: JSON.stringify(card.contract), result: null, status: 'confirmed', updated_at: new Date() });
          await db('claude_done').insert({ technician_id: owner, change: 'update_lead_status', target: lead, action_id: ids.id, undo: '{}' });
        }
        const { finished } = (await send('GET', `${IB}/waiting?from=claude`, staff())).body;
        expect(finished.filter((row) => row.done)).toHaveLength(30);
        expect(finished.map(({ id }) => id)).toContain(item.id);
      });

      test('a failed look for the repeat keeps the phone out of the answer', async () => {
        const Sweep = require('../services/lead-repeat-sweep');
        const spy = jest.spyOn(Sweep, 'resolveRepeatRoot').mockRejectedValueOnce(Object.assign(new Error('select where phone = 9415550142'), { code: '57014' })).mockRejectedValueOnce(new Error('select where phone = 9415550142'));
        const ClaudeDone = require('../services/claude-done');
        await db('leads').where({ id: lead }).update({ status: 'new', estimate_id: null, response_time_minutes: null, first_contact_at: hourAgo });
        await expect(ClaudeDone.fileRepeat(lead, null)).rejects.toThrow('The lead could not be read or changed (57014).');
        await expect(ClaudeDone.fileRepeat(lead, null)).rejects.toThrow('The lead could not be read or changed (Error).');
        spy.mockRestore();
      });

      test('ten an hour, counted one at a time, then it asks', async () => {
        const ClaudeDone = require('../services/claude-done');
        const places = await Promise.all(Array.from({ length: 11 }, () => ClaudeDone.reserve(owner, 'update_lead_status', crypto.randomUUID())));
        expect(places.filter(Boolean)).toHaveLength(ClaudeDone.MAX_AN_HOUR);
        expect((await opened()).data).toMatchObject({ waiting_for_owner: true });
        expect(await stage()).toBe('contacted');
        await db('claude_done').where({ technician_id: owner }).update({ created_at: new Date(Date.now() - 3700000) });
        expect((await move('estimate_viewed')).data).toMatchObject({ changed: true });
      });

      describe('a duplicate', () => {
        const first = crypto.randomUUID();
        const day = (n) => new Date(Date.now() - n * 86400000);
        const firstIs = (more) => db('leads').where({ id: first }).update(more);
        beforeEach(async () => {
          await db('leads').where({ id: first }).del();
          await db('leads').insert({ id: first, first_name: 'Fixture', last_name: 'Lead', phone: '(202) 555-0123', status: 'new', service_interest: 'Pest', first_contact_at: day(3) });
          await db('leads').where({ id: lead }).update({ estimate_id: null, status: 'new', service_interest: 'Pest', first_contact_at: day(1) });
        });
        afterAll(() => db('leads').where({ id: first }).del());

        test('of an earlier open lead is closed at once, and Undo opens it again', async () => {
          expect((await move('duplicate')).data).toMatchObject({ changed: true });
          expect(await stage()).toBe('duplicate');
          const [row] = await done();
          expect(row.fact).toBe('New → Duplicate. Undo does not change the ad reports.');
          expect((await db('leads').where({ id: lead }).first('extracted_data')).extracted_data.duplicate_of_lead_id).toBe(first);
          expect((await undo(row.done.id)).status).toBe(200);
          expect(await stage()).toBe('new');
          // The words other jobs look for to leave a reopened lead alone.
          expect((await db('lead_activities').where({ lead_id: lead }).orderBy('id', 'desc').first()).description).toBe('Status: duplicate → new');
          expect((await db('leads').where({ id: lead }).first('extracted_data')).extracted_data).not.toHaveProperty('duplicate_of_lead_id');
          // The nightly sweep does not close it again.
          const Sweep = require('../services/lead-repeat-sweep');
          const both = await db('leads').whereIn('id', [lead, first]);
          expect(await Sweep.fileRepeat(db, { lead: both.find(({ id }) => id === lead), root: both.find(({ id }) => id === first) })).toEqual({ filed: false, reason: 'reopened_by_staff' });
        });

        test('Undo refuses once it is tied to another lead', async () => {
          await move('duplicate');
          const [row] = await done();
          await db('leads').where({ id: lead }).update({ extracted_data: JSON.stringify({ duplicate_of_lead_id: crypto.randomUUID() }) });
          expect((await undo(row.done.id)).status).toBe(409);
          expect(await stage()).toBe('duplicate');
        });

        test('asks when the earlier lead closes just after the look', async () => {
          const Sweep = require('../services/lead-repeat-sweep');
          const real = Sweep.fileRepeat;
          const spy = jest.spyOn(Sweep, 'fileRepeat').mockImplementation(async (...args) => { await firstIs({ status: 'lost' }); return real(...args); });
          const { data } = await move('duplicate');
          spy.mockRestore();
          expect(data).toMatchObject({ waiting_for_owner: true });
          expect(await stage()).toBe('new');
          expect(await done()).toEqual([]);
        });

        test.each([
          ['another phone', () => firstIs({ phone: '+12025550999' })],
          ['another name', () => firstIs({ first_name: 'Other', last_name: 'Person' })],
          ['another service', () => firstIs({ service_interest: 'Lawn' })],
          ['an earlier lead that is closed', () => firstIs({ status: 'lost' })],
          ['a later lead', () => firstIs({ first_contact_at: new Date() })],
          ['only a customer with that phone', async () => { await firstIs({ deleted_at: new Date() }); await db('customers').where({ id: customer }).update({ phone: '+12025550123' }); }],
          ['a lead with its own quote', () => db('leads').where({ id: lead }).update({ estimate_id: quote })],
          ['a lead that came in just now', () => db('leads').where({ id: lead }).update({ first_contact_at: new Date() })],
          ['a lead somebody answered', () => db('leads').where({ id: lead }).update({ response_time_minutes: 5 })],
          ['a duplicate a person opened again', () => db('lead_activities').insert({ lead_id: lead, activity_type: 'status_change', description: 'Status: duplicate → new', performed_by: 'Office' })],
        ])('%s asks', async (_what, but) => {
          await but();
          expect((await move('duplicate')).data).toMatchObject({ waiting_for_owner: true });
          expect(await stage()).toBe('new');
        });
      });
    });

    test('never moves back, and the row says the status now and the one asked for', async () => {
      await quoteIs({ sent_at: hourAgo, viewed_at: hourAgo });
      await db('leads').where({ id: lead }).update({ status: 'estimate_viewed' });
      expect((await move('estimate_sent')).data).toMatchObject({ waiting_for_owner: true });
      expect(await stage()).toBe('estimate_viewed');
      const [item] = await waiting();
      expect(item).toMatchObject({ title: "Change Fixture Lead's lead status?", fact: 'Quote opened → Quote sent' });
      expect(item.card.contract.plain.lines).toBeUndefined();
    });
  });

  describe('a repeating job the portal starts', () => {
    const Jobs = { sweep: (now) => require('../services/claude-jobs').sweep(now) };
    const realFetch = global.fetch;
    let asked; let answers;
    const minutes = (n) => new Date(Date.now() + n * 60000);
    const runs = () => db('agent_checks').where({ technician_id: owner }).whereNotNull('job').orderBy('run_at');
    const shown = async (id) => ({ answered_at: (await db('agent_checks').where({ id }).first('answered_at'))?.answered_at ?? null });
    const retry = async (id, as = staff()) => send('POST', `/api/admin/agents/checks/${id}/retry`, as, await shown(id));
    const take = async ({ run, start }) => (await use('start_job', { run, start, chat_link: 'https://claude.ai/code/session_9' }));
    const openBells = async () => (await bells()).filter((bell) => !bell.done_at);
    // The planned run, moved so it is due now.
    const due = async () => {
      await Jobs.sweep();
      const [run] = await runs();
      await db('agent_checks').where({ id: run.id }).update({ run_at: minutes(-1) });
      return run.id;
    };
    beforeEach(async () => {
      // The job's day is kept three days away, so no planned run comes due while a test looks 30 minutes ahead.
      const [job] = require('../services/claude-jobs').JOBS;
      job.weekday = (new Date().getUTCDay() + 3) % 7;
      await db('agent_checks').where({ technician_id: owner }).del();
      Object.assign(process.env, { CLAUDE_JOBS_TASK_1: 'trig_one', CLAUDE_JOBS_KEY_1: 'key-one', CLAUDE_JOBS_TASK_2: 'trig_two', CLAUDE_JOBS_KEY_2: 'key-two' });
      asked = [];
      answers = { trig_one: 200, trig_two: 200 };
      global.fetch = jest.fn(async (url, options) => {
        const task = /routines\/(\w+)\/fire/.exec(url)?.[1];
        if (!task) return realFetch(url, options);
        const [, run, start] = /Run: (\S+)\nStart: (\S+)$/.exec(JSON.parse(options.body).text);
        asked.push({ task, key: options.headers.authorization, run, start });
        if (answers[task] === 'silent') throw new Error('timeout');
        return { status: answers[task] };
      });
    });
    afterEach(() => { global.fetch = realFetch; });

    test('without a key for the first account nothing is planned or started', async () => {
      delete process.env.CLAUDE_JOBS_KEY_1;
      await Jobs.sweep();
      expect(await runs()).toEqual([]);
      expect(asked).toEqual([]);
    });

    test('turned off, a session asked earlier cannot begin and Retry does nothing; one at work still reports', async () => {
      const id = await due();
      await Jobs.sweep();
      delete process.env.CLAUDE_JOBS_KEY_1;
      expect((await take(asked[0])).data).toMatchObject({ go: false });
      process.env.CLAUDE_JOBS_KEY_1 = 'key-one';
      expect((await take(asked[0])).data).toMatchObject({ go: true });
      delete process.env.CLAUDE_JOBS_KEY_1;
      await use('answer_check', { id, answer: 'Done.', needs_you: false, start: asked[0].start });
      expect(await db('agent_checks').where({ id }).first()).toMatchObject({ answer: 'Done.' });
      await db('agent_checks').where({ id }).update({ claimed_at: null, claimed_by: null, answer: 'Nobody started it.', needs_you: true });
      await retry(id);
      expect(await db('agent_checks').where({ id }).first()).toMatchObject({ answer: 'Nobody started it.' });
    });

    test('Drop pressed on an old screen does not hide a job a session has since taken', async () => {
      const id = await due();
      await Jobs.sweep();
      await take(asked[0]);
      expect((await send('POST', `/api/admin/agents/checks/${id}/done`, staff(), await shown(id))).status).toBe(404);
      expect((await db('agent_checks').where({ id }).first()).done_at).toBeNull();
      await use('answer_check', { id, answer: 'Done.', needs_you: true, ask: 'What next?', start: asked[0].start });
      expect((await send('POST', `/api/admin/agents/checks/${id}/done`, staff())).status).toBe(404); // no word on what the screen showed
      expect((await send('POST', `/api/admin/agents/checks/${id}/done`, staff(), await shown(id))).status).toBe(200);
    });

    test('turned off while a job runs, its deadline still rings', async () => {
      const id = await due();
      await Jobs.sweep();
      await take(asked[0]);
      delete process.env.CLAUDE_JOBS_KEY_1;
      await Jobs.sweep(minutes(13 * 60));
      expect(await db('agent_checks').where({ id }).first()).toMatchObject({ needs_you: true, answer: expect.stringContaining('sent no report by its deadline') });
      expect(await openBells()).toHaveLength(1);
    });

    test('Drop pressed on an old screen does not hide a report saved since', async () => {
      const id = await due();
      await Jobs.sweep();
      await take(asked[0]);
      await use('answer_check', { id, answer: 'Look at this.', needs_you: true, ask: 'What next?', start: asked[0].start });
      const { answered_at: saved } = await db('agent_checks').where({ id }).first();
      const drop = (seen) => send('POST', `/api/admin/agents/checks/${id}/done`, staff(), { answered_at: seen });
      expect((await drop(null)).status).toBe(404);
      expect((await drop(new Date(saved.getTime() - 60000).toISOString())).status).toBe(404);
      expect((await drop(saved.toISOString())).status).toBe(200);
    });

    test('Retry pressed on an old screen does not clear a newer failure', async () => {
      const id = await due();
      const failed = new Date(Date.now() - 60000);
      await db('agent_checks').where({ id }).update({ answer: 'Nobody started it.', needs_you: true, answered_at: failed });
      const press = (seen) => send('POST', `/api/admin/agents/checks/${id}/retry`, staff(), { answered_at: seen });
      expect((await press(new Date(failed.getTime() - 60000).toISOString())).status).toBe(409);
      expect((await press('not a time')).status).toBe(409);
      expect((await press(failed.toISOString())).status).toBe(200);
    });

    test('two missed runs of one job retried together start it once, and not while a session works on it', async () => {
      const first = await due();
      const row = await db('agent_checks').where({ id: first }).first();
      const failed = { answer: 'Nobody started it.', needs_you: true, answered_at: new Date(Date.now() - 60000) };
      await db('agent_checks').where({ id: first }).update(failed);
      const { id: _id, created_at: _c, updated_at: _u, ...copy } = row;
      const [{ id: second }] = await db('agent_checks').insert({ ...copy, ...failed, run_at: new Date(Date.now() - 7 * 86400000) }).returning('id');
      const codes = (await Promise.all([retry(first), retry(second)])).map((r) => r.status).sort();
      expect(codes).toEqual([200, 409]);
      const [won, lost] = (await db('agent_checks').where({ id: first }).first()).answer ? [second, first] : [first, second];
      await db('agent_checks').where({ id: won }).update({ claimed_at: new Date(), claimed_by: '1-aaaaaaaa' });
      expect((await retry(lost)).status).toBe(409);
      // A session from the other run that wakes up late is told to stop too.
      await db('agent_checks').where({ id: lost }).update({ starts: '1-bbbbbbbb', answer: null, answered_at: null });
      expect((await take({ run: lost, start: '1-bbbbbbbb' })).data).toMatchObject({ go: false });
      await db('agent_checks').where({ id: won }).update({ answer: 'Done.', answered_at: new Date() });
      expect((await take({ run: lost, start: '1-bbbbbbbb' })).data).toMatchObject({ go: true });
    });

    test('a run the owner dropped is never started', async () => {
      const id = await due();
      await db('agent_checks').where({ id }).update({ done_at: new Date() });
      await Jobs.sweep();
      expect(asked).toEqual([]);
    });

    test('the next run is planned once, and nothing starts before its time', async () => {
      await Jobs.sweep();
      await Jobs.sweep();
      expect(await runs()).toHaveLength(1);
      expect(asked).toEqual([]);
      expect((await send('GET', '/api/admin/agents/checks', staff())).body.waiting).toMatchObject([{ job: 'weekly-flaky-tests', claimed_at: null }]);
    });

    test('a due run is asked of the first account once, and the session that takes it keeps it', async () => {
      const id = await due();
      await Jobs.sweep();
      await Jobs.sweep();
      expect(asked).toMatchObject([{ task: 'trig_one', key: 'Bearer key-one', run: id }]);
      expect(await take(asked[0])).toMatchObject({ data: { go: true, job: 'weekly-flaky-tests' } });
      expect(await take(asked[0])).toMatchObject({ data: { go: true } });
      await Jobs.sweep(minutes(30));
      expect(asked).toHaveLength(1);
      expect((await use('answer_check', { id, answer: 'Not mine.', needs_you: false })).code).toBe('not_found');
      await use('answer_check', { id, answer: 'Two tests fixed.', needs_you: false, start: asked[0].start });
      expect(await db('agent_checks').where({ id }).first()).toMatchObject({ answer: 'Two tests fixed.' });
      expect(await openBells()).toEqual([]);
      expect(await runs()).toHaveLength(2); // this run and the next one
      expect((await take(asked[0])).data).toMatchObject({ go: false });
    });

    test('with no start in 15 minutes the second account is asked, and only one of the two gets the run', async () => {
      const id = await due();
      await Jobs.sweep();
      await Jobs.sweep(minutes(14));
      expect(asked).toHaveLength(1);
      await Jobs.sweep(minutes(16));
      expect(asked.map(({ task, run }) => [task, run])).toEqual([['trig_one', id], ['trig_two', id]]);
      const both = await Promise.all(asked.map(take));
      expect(both.filter(({ data }) => data.go)).toHaveLength(1);
    });

    test('a refusal goes to the second account at once, but no answer waits, because the first may have started', async () => {
      answers.trig_one = 400;
      await due();
      await Jobs.sweep();
      expect(asked.map(({ task }) => task)).toEqual(['trig_one', 'trig_two']);
      await db('agent_checks').where({ technician_id: owner }).del();
      asked = [];
      answers.trig_one = 'silent';
      await due();
      await Jobs.sweep();
      expect(asked.map(({ task }) => task)).toEqual(['trig_one']);
    });

    test('when neither starts it the owner is told, and Retry asks again', async () => {
      Object.assign(answers, { trig_one: 400, trig_two: 401 });
      const id = await due();
      await Jobs.sweep();
      expect(await openBells()).toHaveLength(1);
      expect((await send('GET', '/api/admin/agents/checks', staff())).body.needsYou).toMatchObject([{ id, claimed_at: null, answer: expect.stringContaining('Neither Claude account') }]);
      await Jobs.sweep();
      expect(asked).toHaveLength(2);
      expect((await retry(id, staff(other))).status).toBe(403);
      Object.assign(answers, { trig_one: 200 });
      expect((await retry(id)).status).toBe(200);
      expect(await openBells()).toEqual([]);
      expect((await retry(id)).status).toBe(409);
      await Jobs.sweep(minutes(1));
      expect(asked.slice(2)).toMatchObject([{ task: 'trig_one', run: id }]);
      expect(await runs()).toHaveLength(2); // this one, and the next stays planned
    });

    test('Retry keeps the next planned run, even when that one comes due first', async () => {
      Object.assign(answers, { trig_one: 400, trig_two: 401 });
      const id = await due();
      await Jobs.sweep();
      const next = (await runs()).find((run) => run.id !== id);
      expect((await retry(id)).status).toBe(200);
      await Jobs.sweep(new Date(next.run_at.getTime() + 60000));
      expect((await runs()).map((run) => run.id)).toEqual(expect.arrayContaining([id, next.id]));
      expect(asked.slice(2).map(({ run }) => run)).toEqual(expect.arrayContaining([id, next.id]));
    });

    test('a start the portal did not send takes nothing, and nobody answers a run that no session has', async () => {
      const id = await due();
      expect((await take({ run: id, start: '1-00000000' })).data).toMatchObject({ go: false });
      await Jobs.sweep();
      expect((await take({ run: id, start: '1-00000000' })).data).toMatchObject({ go: false });
      expect((await use('answer_check', { id, answer: 'Done.', needs_you: false })).code).toBe('not_found');
      expect((await take(asked[0])).data).toMatchObject({ go: true });
    });

    test('a session that starts late still takes the run, and the bell closes', async () => {
      const id = await due();
      await Jobs.sweep();
      await Jobs.sweep(minutes(16));
      await Jobs.sweep(minutes(32));
      expect(await openBells()).toHaveLength(1);
      expect((await take(asked[0])).data).toMatchObject({ go: true });
      expect(await openBells()).toEqual([]);
      expect(await db('agent_checks').where({ id }).first()).toMatchObject({ answer: null, needs_you: false });
    });

    test('a run that started and never answered rings once, and links its chat', async () => {
      const id = await due();
      await Jobs.sweep();
      await take(asked[0]);
      await db('agent_checks').where({ id }).update({ due_at: minutes(-1) });
      await Jobs.sweep();
      const [bell] = await openBells();
      await Jobs.sweep(minutes(5));
      expect(await openBells()).toEqual([bell]);
      expect(await db('agent_checks').where({ id }).first()).toMatchObject({ needs_you: true, chat_link: 'https://claude.ai/code/session_9', answer: expect.stringContaining('sent no report by its deadline') });
      expect((await retry(id)).status).toBe(409);
    });
  });

  describe('a check a chat promised', () => {
    const list = (as = staff()) => send('GET', '/api/admin/agents/checks', as);
    const soon = () => new Date(Date.now() + 3600000).toISOString();
    const promise = async (more = {}) => (await use('promise_check', { what: 'Did the route save?', due_at: soon(), chat: 'Route chat', ...more })).data;
    const goLate = (id) => db('agent_checks').where({ id }).update({ due_at: new Date(Date.now() - 2 * 3600000) });
    const done = (id, as = staff()) => send('POST', `/api/admin/agents/checks/${id}/done`, as);
    const answer = (id, needsYou, words = 'Yes, it saved.', more = {}) => use('answer_check', { id, answer: words, needs_you: needsYou, ...more, ...(needsYou ? { ask: 'Which day?', choices: ['Monday', 'Tuesday'] } : {}) });
    const ids = (rows) => rows.map((row) => row.id);
    beforeEach(() => db('agent_checks').where({ technician_id: owner }).del());

    test('waits, then shows its answer, with no bell when nothing is needed', async () => {
      const { id } = await promise({ chat_link: 'https://claude.ai/code/session_1' });
      expect((await list()).body).toMatchObject({ needsYou: [], waiting: [{ id, what: 'Did the route save?', chat: 'Route chat' }], answered: [] });
      expect((await answer(id, false)).data.saved).toBe(true);
      expect((await list()).body).toMatchObject({ needsYou: [], waiting: [], answered: [{ id, answer: 'Yes, it saved.' }] });
      expect((await bells()).filter((bell) => !bell.done_at)).toEqual([]);
    });

    test('an answer that needs the owner rings, and Done closes the bell only when no change waits', async () => {
      const { id } = await promise();
      await answer(id, true, 'It did not save. Pick a day.');
      expect(ids((await list()).body.needsYou)).toEqual([id]);
      await rename();
      await confirm((await waiting())[0].card);
      expect((await bells())[0].done_at).toBeNull();
      expect((await done(id)).status).toBe(200);
      expect((await bells())[0].done_at).not.toBeNull();
      expect((await list()).body).toMatchObject({ needsYou: [], answered: [{ id }] });
      expect((await done(id)).status).toBe(404);
    });

    test('with no answer an hour past its time it waits on the owner and is in the morning email; a late answer clears both', async () => {
      const { id } = await promise();
      await db('agent_checks').where({ id }).update({ due_at: new Date(Date.now() - 1800000) });
      expect(ids((await list()).body.waiting)).toEqual([id]);
      await goLate(id);
      expect(ids((await list()).body.needsYou)).toEqual([id]);
      const mail = () => require('../services/agent-checks').lateSection(db, new Date());
      expect(await mail()).toMatchObject({ lines: ['Did the route save? (Route chat)'], need: 'missed' });
      await done(id);
      expect(await mail()).toBeNull();
      await answer(id, false);
      expect((await list()).body).toMatchObject({ needsYou: [], answered: [{ id }] });
    });

    describe('his answer', () => {
      const says = (id, words, shown, as = staff()) => send('POST', `/api/admin/agents/checks/${id}/answer`, as, { words, answered_at: shown });
      const read = async () => (await use('list_checks', {})).data;
      const asked = async () => {
        const { id } = await promise();
        await answer(id, true, 'It did not save.');
        return (await list()).body.needsYou.find((one) => one.id === id);
      };

      test('a question needs its one line, and three short choices at most', async () => {
        const { id } = await promise();
        const ask = (more) => use('answer_check', { id, answer: 'It did not save.', needs_you: true, ...more });
        for (const more of [{}, { ask: ' ' }, { ask: 'x'.repeat(141) }, { ask: 'Which day?', choices: ['a', 'b', 'c', 'd'] }, { ask: 'Which day?', choices: [''] }, { ask: 'Which day?', choices: 'Monday' }]) {
          expect((await ask(more)).code).toBe('invalid_input');
        }
        expect((await ask({ ask: 'Which day?' })).data).toMatchObject({ saved: true });
        expect((await list()).body.needsYou).toEqual([expect.objectContaining({ ask: 'Which day?', choices: null })]);
      });

      test('leaves his list, closes the bell and waits for a chat, which then reports back', async () => {
        const check = await asked();
        expect(check).toMatchObject({ ask: 'Which day?', choices: ['Monday', 'Tuesday'] });
        expect((await says(check.id, 'Tuesday', check.answered_at)).body).toEqual({ answered: true });
        expect((await list()).body).toMatchObject({ needsYou: [], waiting: [], ownerAnswered: [{ id: check.id, owner_answer: 'Tuesday' }] });
        expect((await bells())[0].done_at).not.toBeNull();
        expect((await read()).ownerAnswered).toEqual([expect.objectContaining({ id: check.id, owner_answer: 'Tuesday' })]);
        // The same tap again is a yes. Another answer from a second screen is not.
        const first = (await read()).ownerAnswered[0].owner_answered_at;
        expect((await says(check.id, 'Tuesday', check.answered_at)).status).toBe(200);
        expect((await read()).ownerAnswered[0].owner_answered_at).toEqual(first);
        expect((await says(check.id, 'Monday', check.answered_at)).status).toBe(409);
        // Done on that other screen does not put his answer away unread.
        expect((await send('POST', `/api/admin/agents/checks/${check.id}/done`, staff(), { answered_at: check.answered_at })).status).toBe(404);
        // A chat that has not read what he said cannot write over it.
        expect((await answer(check.id, false, 'Never mind.')).code).toBe('not_found');
        expect((await answer(check.id, false, 'Never mind.', { owner_answered_at: check.answered_at })).code).toBe('not_found');
        const [{ owner_answered_at: seen }] = (await read()).ownerAnswered;
        await answer(check.id, false, 'Saved for Tuesday.', { owner_answered_at: seen });
        expect((await list()).body).toMatchObject({ needsYou: [], ownerAnswered: [], answered: [{ id: check.id, answer: 'Saved for Tuesday.' }] });
      });

      test('to a question written again since he read it is refused, and an old answer does not count for it', async () => {
        const check = await asked();
        await says(check.id, 'Tuesday', check.answered_at);
        const [{ owner_answered_at: seen }] = (await use('list_checks', {})).data.ownerAnswered;
        const again = () => use('answer_check', { id: check.id, answer: 'Tuesday is full.', needs_you: true, ask: 'Which week?', owner_answered_at: seen });
        expect((await again()).data).toMatchObject({ saved: true });
        // Another chat that read the same answer is late.
        expect((await again()).code).toBe('not_found');
        expect((await list()).body).toMatchObject({ needsYou: [{ id: check.id, ask: 'Which week?', choices: null, owner_answer: null }], ownerAnswered: [] });
        expect((await bells())[0].done_at).toBeNull();
        expect((await says(check.id, 'Tuesday', check.answered_at)).status).toBe(409);
      });

      test('to a job is reported back by any chat, because the one that ran it can be over', async () => {
        const check = await asked();
        await db('agent_checks').where({ id: check.id }).update({ job: 'synthetic', run_at: new Date(), claimed_by: 'over', claimed_at: new Date() });
        expect((await answer(check.id, false, 'Early.')).code).toBe('not_found');
        expect((await says(check.id, 'Tuesday', check.answered_at)).status).toBe(200);
        const [{ owner_answered_at: read }] = (await use('list_checks', {})).data.ownerAnswered;
        expect((await answer(check.id, false, 'Saved for Tuesday.', { owner_answered_at: read })).data).toMatchObject({ saved: true });
      });

      test('is his alone: not the key, not another login, not a screen change, and not on a late check', async () => {
        const check = await asked();
        expect((await says(check.id, 'Tuesday', check.answered_at, key)).status).toBe(401);
        expect((await says(check.id, 'Tuesday', check.answered_at, staff(other))).status).toBe(403);
        expect((await says(check.id, 'x'.repeat(601), check.answered_at)).status).toBe(409);
        await rename();
        const [card] = await waiting();
        await db('claude_access').where({ technician_id: owner }).update({ asks_first: false });
        try {
          for (const [endpoint, body] of [[`/admin/agents/checks/${check.id}/answer`, { words: 'Tuesday', answered_at: check.answered_at }],
            ['/admin/intelligence-bar/waiting/different', { pending_action_id: card.id, words: 'Yes' }], ['/admin/intelligence-bar/waiting/edit', { pending_action_id: card.id, changes: {} }]]) {
            const made = await use('make_screen_change', { method: 'POST', endpoint, body, why: 'Answer it' });
            expect(made.error || made.data?.error).toBeTruthy();
          }
        } finally { await db('claude_access').where({ technician_id: owner }).update({ asks_first: true }); }
        expect((await list()).body.ownerAnswered).toEqual([]);
        const { id } = await promise();
        await goLate(id);
        expect((await says(id, 'Tuesday', null)).status).toBe(409);
      });
    });

    describe('an answer used next time', () => {
      const ask = async (more = {}) => {
        const { id } = await promise({ what: 'Which chart?' });
        return { id, ...(await use('answer_check', { id, answer: 'Both fit.', needs_you: true, ask: 'Which chart goes first?', choices: ['Bars', 'Lines'], topic: 'first-chart', ...more })).data };
      };
      const shown = async (id) => (await list()).body.needsYou.find((check) => check.id === id);
      const says = async (id, words, next = true) => send('POST', `/api/admin/agents/checks/${id}/answer`, staff(), { words, answered_at: (await shown(id)).answered_at, next_time: next });
      const kept = async () => (await list()).body.savedAnswers;
      beforeEach(() => db('owner_saved_answers').where({ technician_id: owner }).del());

      test('answers the same topic without asking him, says what he was asked, and stops when he removes it', async () => {
        const first = await ask();
        expect((await shown(first.id)).can_keep).toBe(true);
        expect((await says(first.id, 'Bars')).status).toBe(200);
        const again = await ask({ choices: ['Lines', 'Bars', 'Dots'] });
        expect(again).toMatchObject({ saved: true, owner_answer: 'Bars', he_was_asked: 'Which chart goes first?' });
        expect((await list()).body.needsYou).toEqual([]);
        expect((await bells()).filter((bell) => !bell.done_at)).toEqual([]);
        const [row] = await kept();
        expect(row).toMatchObject({ answer: 'Bars', used: 1 });
        // Not the same question after all: without its topic he is asked.
        await use('answer_check', { id: again.id, answer: 'Both fit.', needs_you: true, ask: 'Which color?', owner_answered_at: again.owner_answered_at });
        expect(await shown(again.id)).toMatchObject({ ask: 'Which color?', can_keep: false });
        const drop = (as) => send('DELETE', `/api/admin/agents/saved-answers/${row.id}`, as);
        expect([(await drop(key)).status, (await drop(staff(other))).status, (await drop(staff())).status, (await drop(staff())).status]).toEqual([401, 403, 200, 404]);
        expect(await shown((await ask()).id)).toBeTruthy();
      });

      test.each([
        ['the switch was off', async ({ id }) => says(id, 'Bars', false)],
        ['he wrote his own words', async ({ id }) => says(id, 'Whatever fits')],
      ])('nothing is kept when %s', async (_what, answered) => {
        const first = await ask();
        expect((await answered(first)).status).toBe(200);
        expect(await kept()).toEqual([]);
        expect(await shown((await ask()).id)).toBeTruthy();
      });

      test.each([
        ['is not among the choices', { choices: ['Dots', 'Lines'] }],
        ['would be about money this time', { ask: 'Which refund goes first?' }],
        ['would be about pay', { ask: 'Which overtime chart goes first?' }],
        ['would be about a customer, in what the chat found', { answer: 'The customer saw both.' }],
        ['would be about a chemical, in a choice', { choices: ['Bars', 'Chemicals'] }],
      ])('he is asked when his kept answer %s', async (_what, more) => {
        await says((await ask()).id, 'Bars');
        expect(await shown((await ask(more)).id)).toBeTruthy();
      });

      test.each(['card-to-debit', 'truck-choice'])('a topic that is not about looks is never kept: %s', async (topic) => {
        const { id } = await ask({ topic, ask: 'Which one?' });
        expect((await shown(id)).can_keep).toBe(false);
        await says(id, 'Bars');
        expect(await kept()).toEqual([]);
      });

      test.each([
        [{ topic: 'chart-visibility', ask: 'Who can see this chart?', choices: ['All staff', 'Admins only'] }],
        [{ topic: 'report-audience', ask: 'Which one for this?', choices: ['The first', 'The second'] }],
        [{ topic: 'chart-style', ask: 'Which group can view this chart?', choices: ['Managers only', 'Everyone'] }],
      ])('who can see something is his to say each time: %j', async (more) => {
        const { id } = await ask(more);
        expect((await shown(id)).can_keep).toBe(false);
      });

      test('a kept answer does not let another chat report for the one that has the job', async () => {
        await says((await ask()).id, 'Bars');
        const { id } = await promise({ what: 'Which chart?' });
        await db('agent_checks').where({ id }).update({ job: 'synthetic', run_at: new Date(), claimed_by: '1-aaaaaaaa', claimed_at: new Date() });
        const report = (more) => use('answer_check', { id, answer: 'Both fit.', needs_you: true, ask: 'Which chart goes first?', choices: ['Bars', 'Lines'], topic: 'first-chart', ...more });
        const { data } = await report({ start: '1-aaaaaaaa' });
        expect(data.owner_answer).toBe('Bars');
        expect((await report({ owner_answered_at: data.owner_answered_at })).code).toBe('not_found');
        expect((await report({ owner_answered_at: data.owner_answered_at, start: '1-aaaaaaaa' })).data).toMatchObject({ saved: true });
      });

      test('a chat that finishes a job after his reply asks him again, so it is never shut out', async () => {
        const { id } = await promise({ what: 'Which chart?' });
        await db('agent_checks').where({ id }).update({ job: 'synthetic', run_at: new Date(), claimed_by: '1-aaaaaaaa', claimed_at: new Date() });
        const question = { id, answer: 'Both fit.', needs_you: true, ask: 'Which chart goes first?', choices: ['Bars', 'Lines'], topic: 'first-chart' };
        await use('answer_check', { ...question, start: '1-aaaaaaaa' });
        await says(id, 'Bars');
        const { owner_answered_at: at } = await db('agent_checks').where({ id }).first();
        expect((await use('answer_check', { ...question, owner_answered_at: at.toISOString() })).data.owner_answer).toBeUndefined();
        expect(await shown(id)).toBeTruthy();
      });

      test('Remove on an old screen leaves the answer he gave since', async () => {
        await says((await ask()).id, 'Bars');
        const [old] = await kept();
        await says((await ask({ choices: ['Dots', 'Lines'] })).id, 'Dots');
        expect((await send('DELETE', `/api/admin/agents/saved-answers/${old.id}`, staff())).status).toBe(404);
        expect(await kept()).toEqual([expect.objectContaining({ answer: 'Dots' })]);
      });

      test('a Yes is never kept, and a tap sent twice does not bring back one he removed', async () => {
        await says((await ask({ ask: 'Bars first?', choices: ['Yes', 'No'] })).id, 'Yes');
        expect(await kept()).toEqual([]);
        const { id } = await ask();
        const tap = { words: 'Bars', answered_at: (await shown(id)).answered_at, next_time: true };
        const twice = () => send('POST', `/api/admin/agents/checks/${id}/answer`, staff(), tap);
        expect((await twice()).status).toBe(200);
        await db('owner_saved_answers').where({ technician_id: owner }).del();
        expect((await twice()).status).toBe(200);
        expect(await kept()).toEqual([]);
      });

      test('another chat reads which question his kept answer was for', async () => {
        await says((await ask()).id, 'Bars');
        const again = await ask({ ask: 'Which chart is on top?' });
        const { ownerAnswered } = (await use('list_checks', {})).data;
        expect(ownerAnswered.find(({ id }) => id === again.id).owner_answer).toBe('Bars (his answer before, to: Which chart goes first?)');
      });

      test('a forged switch keeps nothing that is always his, and an old answer runs out', async () => {
        const first = await ask({ ask: 'Charge it?', choices: ['Yes', 'No'] });
        expect((await shown(first.id)).can_keep).toBe(false);
        expect((await says(first.id, 'Yes')).status).toBe(200);
        expect(await kept()).toEqual([]);
        await says((await ask()).id, 'Bars');
        await db('owner_saved_answers').where({ technician_id: owner }).update({ saved_at: new Date(Date.now() - 91 * 86400000) });
        expect(await kept()).toEqual([]);
        expect(await shown((await ask()).id)).toBeTruthy();
      });
    });

    test('only the owner reads or closes them, and the key cannot', async () => {
      const { id } = await promise();
      expect((await list(staff(other))).status).toBe(403);
      expect((await done(id, staff(other))).status).toBe(403);
      expect((await list(key)).status).toBe(401);
    });

    test('a time with no offset or in the past, another site\'s link and an unknown id are refused', async () => {
      const refused = (more) => use('promise_check', { what: 'Q', due_at: soon(), chat: 'C', ...more });
      for (const more of [{ due_at: '2027-01-05T06:45' }, { due_at: '2020-01-05T06:45:00Z' }, { chat_link: 'https://example.com/a' }, { what: ' ' }]) expect((await refused(more)).code).toBe('invalid_input');
      expect((await answer(crypto.randomUUID(), false)).code).toBe('not_found');
      expect((await list()).body.waiting).toEqual([]);
    });
  });

  test('a fix a chat suggests rings the owner; only his tap approves it, once, and then the chat can say it shipped', async () => {
    const commit = 'c'.repeat(40);
    const [{ id }] = await db('ai_fix_proposals').insert({ area: 'calls', surface: 'call_records', failure_mode: `synthetic_${owner.slice(0, 8)}`, fix_kind: 'tool', evidence_count: 5, evidence_cutoff_at: new Date(), proposal: 'Sample' }).returning('id');
    const tool = async (name, args) => { const said = await use(name, args); return said.data || said; };
    const open = async () => ((await bells())[0].done_at ? 'closed' : 'open');
    const board = async (as = staff()) => send('GET', '/api/admin/agents/board', as);
    const approve = (as = staff()) => send('POST', '/api/admin/agents/board/answer', as, { key: `fix:${id}:${commit}`, answer: 'yes' });
    const said = async () => (await tool('list_fixes', {})).fixes.find((fix) => fix.id === id)?.owner_answer;
    try {
      expect(await tool('suggest_fix', { id, title: 'Stop making a second lead?', from: 'A new lead for every call', to: 'One lead', tested: 5, right: 5, pr_number: 12, commit })).toMatchObject({ saved: true });
      expect((await board()).body.fixes).toEqual([expect.objectContaining({ key: `fix:${id}:${commit}`, title: 'Stop making a second lead?' })]);
      expect(await open()).toBe('open');
      expect([(await approve(key)).status, (await approve(staff(other))).status, (await board(staff(other))).status]).toEqual([401, 403, 403]);
      const byScreen = await tool('make_screen_change', { method: 'POST', endpoint: '/admin/agents/board/answer', body: { key: `fix:${id}:${commit}`, answer: 'yes' }, why: 'Approve it' });
      expect(byScreen.error).toBeTruthy();
      expect(await tool('fix_shipped', { id })).toMatchObject({ code: 'not_found' });
      expect(await said()).toBeNull();
      const taps = await Promise.all([approve(), approve()]);
      expect(taps.map(({ status }) => status).sort()).toEqual([200, 404]);
      expect(await said()).toBe('yes');
      expect(await open()).toBe('closed');
      expect(await tool('fix_shipped', { id })).toEqual({ saved: true });
      expect(await said()).toBeUndefined();
    } finally {
      await db('ai_fix_proposals').where({ id }).del();
    }
  });

  describe('a staff document', () => {
    const paper = crypto.randomUUID();
    const title = `Synthetic letter ${paper.slice(0, 8).replace(/\d/g, 'x')}`;
    const versions = () => db('document_template_versions').where({ template_id: paper }).orderBy('version_number').select('version_number', 'body', 'published_at');
    const suggest = (edits) => use('suggest_change', { change: 'draft_staff_document', input: { document: title, edits }, why: 'New score wording' });
    beforeAll(async () => {
      process.env.GATE_CONTROLLED_STAFF_DOCUMENTS = 'true';
      await db('document_templates').insert({ id: paper, template_key: `staff.${paper}`, name: title, category: 'staff', document_type: 'policy', audience: 'staff', staff_kind: 'policy', staff_access: 'admin', status: 'active' });
    });
    beforeEach(async () => {
      await db('document_template_versions').where({ template_id: paper }).del();
      await db('document_template_versions').insert({ template_id: paper, version_number: 1, title, body: '## Score {#score}\n\nThe limit is 79.\n\n## Phones {#phones}\n\nHands free. Hands free.',
        staff_metadata: JSON.stringify({ owner_role: null, review_on: null, citations: [], fields: [] }), published_at: new Date(), effective_at: new Date() });
    });
    afterAll(() => db('document_templates').where({ id: paper }).del());

    test('is read word for word, and the owner\'s tap saves a draft that is not issued', async () => {
      expect((await use('read_staff_document', { document: title.toUpperCase() })).data).toMatchObject({ document: title, version: 1, waiting_draft: false, text: expect.stringContaining('The limit is 79.') });
      const asked = await suggest([{ old_text: 'The limit is 79.', new_text: 'Truck care is 15%.' }]);
      expect(asked.data).toMatchObject({ waiting_for_owner: true });
      expect(await versions()).toHaveLength(1);
      const [item] = await waiting();
      expect(JSON.stringify(item.card.contract.plain)).toEqual(expect.stringMatching(/The limit is 79\..*Truck care is 15%\..*Nobody works from it until you issue it/));
      expect((await confirm(item.card)).status).toBe(200);
      const [first, second] = await versions();
      expect(first.body).toContain('The limit is 79.');
      expect(second).toMatchObject({ version_number: 2, published_at: null, body: first.body.replace('The limit is 79.', 'Truck care is 15%.') });
      expect((await use('read_staff_document', { document: title })).data).toMatchObject({ version: 2, waiting_draft: true });
    });

    describe('with nothing about pay in it, and no draft waiting', () => {
      const plainBody = '## Phones {#phones}\n\nHands free only.\n\n## Money {#money}\n\nAsk the office first.\n\nSee {{policy.pay_schedule}} there.';
      const edit = (from, to) => suggest([{ old_text: from, new_text: to }]);
      const row = async () => (await send('GET', `${IB}/waiting?from=claude`, staff())).body.finished.find((one) => one.done);
      beforeEach(async () => {
        await db('claude_done').where({ technician_id: owner }).del();
        await db('document_template_versions').where({ template_id: paper }).update({ body: plainBody });
        await db('document_templates').where({ id: paper }).update({ staff_kind: 'procedure' });
      });
      afterAll(async () => {
        await db('claude_done').where({ technician_id: owner }).del();
        await db('document_templates').where({ id: paper }).update({ staff_kind: 'policy' });
        await db.transaction(async (trx) => { await trx.raw("SET LOCAL session_replication_role = 'replica'"); await trx('audit_log').where({ resource_id: paper }).del(); });
      });

      test('the draft is saved at once, not issued, and Undo takes it back', async () => {
        expect((await edit('Hands free only.', 'Hands free only. Park to type.')).data).toMatchObject({ changed: true });
        expect(await versions()).toEqual([expect.objectContaining({ version_number: 1 }), expect.objectContaining({ version_number: 2, published_at: null })]);
        const { fact, done } = await row();
        expect(fact).toBe('Draft saved');
        // A second change would replace that draft, so it asks.
        expect((await edit('Ask the office first.', 'Ask Sam first.')).data).toMatchObject({ waiting_for_owner: true });
        expect((await send('POST', `/api/admin/agents/done/${done.id}/undo`, staff())).body).toEqual({ undone: true });
        expect(await versions()).toHaveLength(1);
        // Its number is not used again, so a chat that read it cannot take another draft for it.
        await edit('Hands free only.', 'Hands free only. Park to talk.');
        const [item] = await waiting();
        expect((await confirm(item.card)).status).toBe(200);
        expect((await versions()).map(({ version_number: n }) => n)).toEqual([1, 3]);
      });

      test.each(['policy', 'form'])('a %s always asks', async (kind) => {
        await db('document_templates').where({ id: paper }).update({ staff_kind: kind });
        expect((await edit('Hands free only.', 'Hands free only. Park to type.')).data).toMatchObject({ waiting_for_owner: true });
        expect(await versions()).toHaveLength(1);
      });

      test('a card he edited waits for his tap, whatever a chat sends', async () => {
        await edit('Ask the office first.', 'Pay the office first.');
        const [item] = await waiting();
        await db('ib_tasks').where({ id: item.row?.task_id || (await db('ib_pending_actions').where({ id: item.id }).first()).task_id })
          .update({ request: db.raw('request || ?::jsonb', [JSON.stringify({ edited: { document: title } })]) });
        expect((await edit('Hands free only.', 'Hands free only. Park to type.')).data).toMatchObject({ waiting_for_owner: true });
        expect(await versions()).toHaveLength(1);
      });

      test('the new card for one he wanted different still needs his tap when a chat sends it again', async () => {
        await edit('Ask the office first.', 'Pay the office first.');
        const [item] = await waiting();
        await send('POST', `${IB}/waiting/different`, staff(), { pending_action_id: item.id, words: 'Say Sam' });
        const [{ request }] = (await use('list_checks', {})).data.ownerWantsDifferent;
        const input = { document: title, edits: [{ old_text: 'Hands free only.', new_text: 'Hands free only. Park to type.' }] };
        const again = (more) => use('suggest_change', { change: 'draft_staff_document', input, why: 'He said so', ...more });
        expect((await again({ answers: request })).data).toMatchObject({ waiting_for_owner: true });
        expect((await again({})).data).toMatchObject({ waiting_for_owner: true });
        expect(await versions()).toHaveLength(1);
      });

      test('a draft somebody worked on since is not taken back', async () => {
        await edit('Hands free only.', 'Hands free only. Park to type.');
        const { done } = await row();
        const [first] = await db('document_template_versions').where({ template_id: paper });
        await db('document_template_versions').insert({ template_id: paper, version_number: 9, title, body: `${first.body} Edited.`, staff_metadata: JSON.stringify(first.staff_metadata) });
        expect((await send('POST', `/api/admin/agents/done/${done.id}/undo`, staff())).status).toBe(409);
        expect(await versions()).toHaveLength(3);
      });

      test.each([
        ['a number', 'Hands free only.', 'Hands free after 9.'],
        ['a pay word', 'Hands free only.', 'Hands free only. Your bonus depends on it.'],
        ['a heading about money', 'Ask the office first.', 'Ask Sam first.'],
        ['a shared pay value', 'See {{policy.pay_schedule}} there.', 'See the office.'],
        ['a word in a sentence about pay', 'weekly', 'monthly', 'Employees are paid weekly.'],
        ['a part under a heading about pay', 'Weekly.', 'Monthly.', '## Pay {#pay}\n\n### When {#when}\n\nWeekly.'],
        ['a heading that says pay', '## Weekly', '## Monthly', '## Weekly pay {#when}\n\nAsk Sam.'],
        ['a number put in a heading', '## Phones', '## Phones after 9'],
        ['a deposit', 'Hands free only.', 'Hands free only. Direct deposit moves to Monday.'],
        ['a share of sales, in words', 'Hands free only.', 'Hands free only. Technicians receive ten percent of every sale.'],
        ['a part under 401(k)', 'Weekly.', 'Monthly.', '## 401(k) {#k}\n\nWeekly.'],
        ['a part under W-2', 'Weekly.', 'Monthly.', '## W-2 {#w}\n\nWeekly.'],
        ['profit sharing', 'Hands free only.', 'Hands free only. Technicians qualify for profit sharing.'],
        ['comp time', 'Hands free only.', 'Hands free only. Staff accrue comp time on weekends.'],
        ['a shift differential', 'Hands free only.', 'Hands free only. A shift differential applies on weekends.'],
        ['an amount for a job', 'Hands free only.', 'Hands free only. Technicians get a flat amount per completed job.'],
        ['taxes', 'Hands free only.', 'Hands free only. We withhold taxes from every check.'],
        ['a number in words', 'Hands free only.', 'Hands free only. You get one extra day off per month.'],
        ['more for Sundays', 'Hands free only.', 'Hands free only. You get time and a half on Sundays.'],
        ['a line after one about pay', 'Every week.', 'Every month.', 'When is payday?\n\nEvery week.'],
      ])('%s asks', async (_what, from, to, more = '') => {
        await db('document_template_versions').where({ template_id: paper }).update({ body: `${plainBody}\n\n## More {#more}\n\n${more}` });
        expect((await edit(from, to)).data).toMatchObject({ waiting_for_owner: true });
        expect(await versions()).toHaveLength(1);
      });

      test('each edit is read where it lands, after the ones before it', async () => {
        await db('document_template_versions').where({ template_id: paper }).update({ body: `${plainBody}\n\n## Office {#office}\n\nCall weekly.\n\n## Team {#team}\n\nPaid weekly.` });
        expect((await suggest([{ old_text: 'Call weekly.', new_text: 'Call.' }, { old_text: 'weekly.', new_text: 'monthly.' }])).data).toMatchObject({ waiting_for_owner: true });
        expect((await suggest([{ old_text: 'Hands free only.', new_text: 'Hands free only. There is a monthly stipend.' }])).data).toMatchObject({ waiting_for_owner: true });
        expect(await versions()).toHaveLength(1);
      });

      test('a chat that read an older version is told, and no card is made', async () => {
        const said = await use('suggest_change', { change: 'draft_staff_document', input: { document: title, version: 7, edits: [{ old_text: 'Hands free only.', new_text: 'Park to type.' }] }, why: 'Phones' });
        expect(JSON.stringify(said)).toContain('preview_changed');
        expect(await waiting()).toEqual([]);
        expect(await versions()).toHaveLength(1);
      });

      test('a title that moves to another document just after the look saves nothing there', async () => {
        const bar = require('../routes/admin-intelligence-bar');
        const propose = bar.proposeForClaude;
        const second = crypto.randomUUID();
        await db('document_templates').insert({ id: second, template_key: `staff.${second}`, name: title, category: 'staff', document_type: 'policy', audience: 'staff', staff_kind: 'procedure', staff_access: 'admin', status: 'active' });
        const spy = jest.spyOn(bar, 'proposeForClaude').mockImplementationOnce(async (...args) => {
          const [first] = await db('document_template_versions').where({ template_id: paper });
          await db('document_template_versions').where({ template_id: paper }).update({ title: `${title} old` });
          await db('document_template_versions').insert({ template_id: second, version_number: 1, title, body: plainBody, staff_metadata: JSON.stringify(first.staff_metadata), published_at: new Date(), effective_at: new Date() });
          return propose(...args);
        });
        try {
          const { data } = await edit('Hands free only.', 'Hands free only. Park to type.');
          expect(data).toMatchObject({ waiting_for_owner: true });
          expect(await db('document_template_versions').where({ template_id: second })).toHaveLength(1);
        } finally {
          spy.mockRestore();
          await db.transaction(async (trx) => {
            await trx.raw("SET LOCAL session_replication_role = 'replica'");
            await trx('document_template_versions').where({ template_id: second }).del();
          });
          await db('document_templates').where({ id: second }).del();
        }
      });

      test('a draft saved between the card and the write is not replaced: it asks', async () => {
        const Pending = require('../services/intelligence-bar/pending-actions');
        const create = Pending.createPendingAction;
        const spy = jest.spyOn(Pending, 'createPendingAction').mockImplementationOnce(async (...args) => {
          const made = await create(...args);
          const [first] = await db('document_template_versions').where({ template_id: paper });
          await db('document_template_versions').insert({ template_id: paper, version_number: 2, title, body: `${plainBody} Office.`, staff_metadata: JSON.stringify(first.staff_metadata) });
          return made;
        });
        const { data } = await edit('Hands free only.', 'Hands free only. Park to type.');
        spy.mockRestore();
        expect(data).toMatchObject({ waiting_for_owner: true });
        expect(await versions()).toHaveLength(2);
      });

      test('a draft saved just after the look is not replaced: it asks', async () => {
        const bar = require('../routes/admin-intelligence-bar');
        const propose = bar.proposeForClaude;
        const spy = jest.spyOn(bar, 'proposeForClaude').mockImplementationOnce(async (...args) => {
          const [first] = await db('document_template_versions').where({ template_id: paper });
          await db('document_template_versions').insert({ template_id: paper, version_number: 2, title, body: `${plainBody} Office.`, staff_metadata: JSON.stringify(first.staff_metadata) });
          return propose(...args);
        });
        const { data } = await edit('Hands free only.', 'Hands free only. Park to type.');
        spy.mockRestore();
        expect(data).toMatchObject({ waiting_for_owner: true });
        expect(await versions()).toHaveLength(2);
      });
    });

    test('words that are missing or there twice make no card', async () => {
      expect(JSON.stringify(await suggest([{ old_text: 'Not in there.', new_text: 'x' }]))).toContain('not in the document');
      expect(JSON.stringify(await suggest([{ old_text: 'Hands free.', new_text: 'x' }]))).toContain('more than once');
      expect(await waiting()).toEqual([]);
    });

    test('a version somebody saved after the card was made wins: the card saves nothing', async () => {
      await suggest([{ old_text: 'The limit is 79.', new_text: 'Truck care is 15%.' }]);
      const [item] = await waiting();
      const [first] = await db('document_template_versions').where({ template_id: paper });
      await db('document_template_versions').insert({ template_id: paper, version_number: 2, title, body: `${first.body} Edited.`, staff_metadata: JSON.stringify(first.staff_metadata) });
      await confirm(item.card);
      expect(await versions()).toHaveLength(2);
    });

    test('the owner edits its wording, never in another document that took its title', async () => {
      const edit = (id, words) => send('POST', `${IB}/waiting/edit`, staff(), { pending_action_id: id, changes: { 'edits.0.new_text': words } });
      await suggest([{ old_text: 'The limit is 79.', new_text: 'Truck care is 15%.' }]);
      const [item] = await waiting();
      const { pendingAction: card } = (await edit(item.id, 'Truck care is 10%.')).body;
      expect(JSON.stringify(card.contract.plain.rows)).toContain('Truck care is 10%.');
      const [{ body, staff_metadata: metadata }] = await db('document_template_versions').where({ template_id: paper });
      const second = crypto.randomUUID();
      await db('document_templates').insert({ id: second, template_key: `staff.${second}`, name: title, category: 'staff', document_type: 'policy', audience: 'staff', staff_kind: 'policy', staff_access: 'admin', status: 'active' });
      try {
        await db('document_template_versions').where({ template_id: paper }).update({ title: `${title} old` });
        await db('document_template_versions').insert({ template_id: second, version_number: 1, title, body, staff_metadata: JSON.stringify(metadata) });
        expect(await edit(card.id, 'Truck care is 5%.')).toMatchObject({ status: 409, body: { code: 'other_record' } });
        await db('document_template_versions').where({ template_id: second }).update({ body: body.replace('The limit is 79.', 'Truck care is 10%. That is the new score.') });
        // The words he asked for are in the other document now. That proves nothing about this one.
        expect((await waiting()).map(({ id }) => id)).toEqual([card.id]);
        await db('document_template_versions').where({ template_id: second }).update({ body });
        await db('ib_pending_actions').where({ id: card.id }).update({ expires_at: new Date(Date.now() - 1000) });
        expect(await send('POST', `${IB}/show-again`, staff(), { pending_action_id: card.id })).toMatchObject({ status: 409, body: { code: 'other_record' } });
      } finally {
        await db('document_template_versions').where({ template_id: second }).del();
        await db('document_templates').where({ id: second }).del();
      }
    });

    describe('issuing the draft', () => {
      const day = (days) => new Date(Date.now() + days * 86400000).toISOString().slice(0, 10);
      const ready = { owner_role: 'Owner', review_on: day(60), citations: [], fields: [] };
      const issue = (tool = 'suggest_change') => use(tool, { change: 'issue_staff_document', input: { document: title }, why: 'Issue the new score wording' });
      const save = async (metadata = ready, body = '## Score {#score}\n\nTruck care is 15%.\n\n## Phones {#phones}\n\nHands free. Hands free.') => {
        const [{ last }] = await db('document_template_versions').where({ template_id: paper }).max('version_number as last');
        await db('document_template_versions').insert({ template_id: paper, version_number: last + 1, title, body, staff_metadata: JSON.stringify(metadata) });
      };
      const inForce = async () => (await versions()).filter((row) => row.published_at).map((row) => row.version_number);
      // An issued version refuses to be deleted, so the made-up ones go with its guard off, in this transaction only.
      afterEach(() => db.transaction(async (trx) => {
        await trx.raw("SET LOCAL session_replication_role = 'replica'");
        await trx('document_template_versions').where({ template_id: paper }).del();
      }));

      test('the card shows the words that change, and the owner\'s tap puts them in force', async () => {
        await save();
        expect((await issue()).data).toMatchObject({ waiting_for_owner: true });
        expect(await inForce()).toEqual([1]);
        const [first] = await waiting();
        await send('POST', `${IB}/waiting/different`, staff(), { pending_action_id: first.id, words: 'Fix the wording first' });
        const [wish] = (await use('list_checks', {})).data.ownerWantsDifferent;
        const again = () => use('suggest_change', { change: 'issue_staff_document', input: { document: title }, why: 'Issue it', answers: wish.request });
        // The same draft is what he did not want.
        expect((await again()).data).toMatchObject({ already_asked: true, his_words: 'Fix the wording first' });
        expect((await waiting()).map(({ id }) => id)).toEqual([first.id]);
        await db('document_template_versions').where({ template_id: paper, version_number: 2 }).del();
        await save(ready, '## Score {#score}\n\nTruck care is 15%. Fixed.\n\n## Phones {#phones}\n\nHands free. Hands free.');
        expect((await again()).data).toMatchObject({ waiting_for_owner: true });
        expect((await waiting()).map(({ id }) => id)).not.toContain(first.id);
        const [item] = await waiting();
        const card = JSON.stringify(item.card.contract.plain);
        expect(card).toEqual(expect.stringMatching(/The limit is 79\..*Truck care is 15%\..*has not signed this one.*cannot be taken back/));
        expect(card).not.toContain('Hands free');
        expect((await confirm(item.card)).status).toBe(200);
        expect(await inForce()).toEqual([1, 2]);
        expect((await use('read_staff_document', { document: title })).data).toMatchObject({ version: 2, waiting_draft: false });
      });

      const cardFor = async (before, after) => {
        const at = new Date();
        const documents = require('../services/staff-documents');
        await db('document_template_versions').where({ template_id: paper }).del();
        const insert = async (number, body) => (await db('document_template_versions').insert({ template_id: paper, version_number: number, title, body, staff_metadata: JSON.stringify(ready) }).returning('id'))[0].id;
        const first = await insert(1, before);
        const { preview_hash: seen } = await documents.preview(paper, first, at, { id: owner, role: 'admin' });
        await documents.publish(paper, first, at, seen, { id: owner, role: 'admin' });
        await insert(2, after);
        await issue();
        const [item] = await waiting();
        return item.card.contract.plain;
      };

      test('a rule that moves to another section, or is said once more, is on the card beside another change', async () => {
        const plain = await cardFor('## Inside {#inside}\n\nAsk first.\n\nWear gloves.\n\n## Outside {#outside}\n\nKeep off the road.',
          '## Inside {#inside}\n\nWear gloves.\n\nWear gloves.\n\n## Outside {#outside}\n\nKeep off the road.\n\nAsk first.\n\nPark in the shade.');
        expect(plain.rows).toEqual([{ label: 'Taken out of Inside', value: 'Ask first.' }, { label: 'New in Inside', value: 'Wear gloves.' },
          { label: 'New in Outside', value: 'Ask first.' }, { label: '', value: 'Park in the shade.' }]);
        expect(plain.lines).toEqual(['Anyone who signed the old version has not signed this one.', 'It is in force at once. It cannot be taken back, only replaced.']);
      });

      test('a rule taken out from under another one is on the card, with what it was under', async () => {
        const plain = await cardFor('## Gear {#gear}\n\n- For drivers\n  - Wear gloves.\n  - Wear boots.', '## Gear {#gear}\n\n- For drivers\n  - Wear boots.\n- Wear gloves.');
        expect(plain.rows).toEqual([{ label: 'Taken out of Gear', value: 'For drivers > Wear gloves.' }, { label: 'New in Gear', value: 'Wear gloves.' }]);
      });

      test('one changed line in a very long section makes a card, and thousands make none', async () => {
        const long = (word, count) => Array.from({ length: 4000 }, (_, i) => `- ${i < count ? word : 'Rule'} ${i}`).join('\n');
        const plain = await cardFor(`## Long {#long}\n\n${long('Old', 1)}`, `## Long {#long}\n\n${long('New', 1)}`);
        expect(plain.rows).toEqual([{ label: 'Taken out of Long', value: 'Old 0' }, { label: 'New in Long', value: 'New 0' }]);
        await save(ready, `## Long {#long}\n\n${long('Other', 4000)}`);
        expect(JSON.stringify(await issue())).toContain('Too much changed');
      });

      test('a shared policy value is shown as the words staff read, not as its code', async () => {
        const values = { pay_frequency: 'weekly', pay_schedule: 'Fridays, made up', pto_accrual: [{ after_years: 0, hours_per_year: 40 }], paid_holidays: [], unpaid_holidays: [], equipment_deduction_terms: 'Made up terms.' };
        const [policy] = await db('policy_values').insert({ revision: 900000 + Math.floor(Math.random() * 90000), values: JSON.stringify(values), effective_at: new Date(Date.now() - 1000), content_hash: 'a'.repeat(64), approved_by: owner }).returning('id');
        try {
          const plain = await cardFor('## Pay {#pay}\n\n{{policy.pay_schedule}}', '## Pay {#pay}\n\nMondays, made up');
          expect(plain.rows).toEqual([{ label: 'Taken out of Pay', value: 'Fridays, made up' }, { label: 'New in Pay', value: 'Mondays, made up' }]);
        } finally {
          await db.transaction(async (trx) => {
            await trx.raw("SET LOCAL session_replication_role = 'replica'");
            await trx('policy_values').where({ id: policy.id }).del();
          });
        }
      });

      test('a draft saved after the card was made is not issued by it', async () => {
        await save();
        await issue();
        const [item] = await waiting();
        await save(ready, '## Score {#score}\n\nSomething nobody read.');
        await confirm(item.card);
        expect(await inForce()).toEqual([1]);
      });

      test('with no draft, or one that is not ready, there is no card', async () => {
        expect(JSON.stringify(await issue())).toContain('No draft of that document is waiting');
        await save({ owner_role: null, review_on: null, citations: [], fields: [] });
        expect(JSON.stringify(await issue())).toContain('next-review date');
        expect(await waiting()).toEqual([]);
        expect(await inForce()).toEqual([1]);
      });

      test('with "Ask me first" off it is issued at once, unless Staff is off', async () => {
        await save();
        await access({ asksFirst: false, areasOff: ['staff'] });
        expect(JSON.stringify(await issue('make_change'))).toContain('area_off');
        expect(await inForce()).toEqual([1]);
        await access({ areasOff: [] });
        expect((await issue('make_change')).data).toMatchObject({ changed: true });
        expect(await inForce()).toEqual([1, 2]);
      });
    });
  });

  describe('with "Ask me first" off', () => {
    const make = (city = 'Nokomis', extra = {}) => use('make_change', { change: 'update_customer', input: { customer_id: customer, updates: { city } }, why: 'Fix the city for Test Customer', ...extra });
    const actions = () => db('ib_pending_actions').where({ requested_by: owner });
    beforeEach(async () => { expect((await access({ asksFirst: false })).body.asksFirst).toBe(false); });

    test('one change happens at once, once, with its action row, and nothing waits or rings', async () => {
      const made = await make();
      expect(made.data).toMatchObject({ changed: true, outcome: 'completed' });
      expect(await cityNow()).toBe('Nokomis');
      const [row, ...rest] = await actions();
      expect(rest).toEqual([]);
      expect(row).toMatchObject({ status: 'confirmed', tool_name: 'update_customer', consumed_at: expect.any(Date) });
      expect(await waiting()).toEqual([]);
      expect(await bells()).toEqual([]);
      expect((await db('ib_tasks').where({ actor_id: owner }))[0]).toMatchObject({ state: 'responded' });
    });

    test('the two ways never show together, and the instructions say which one it is', async () => {
      const names = async () => (await rpc('tools/list')).tools.map((tool) => tool.name);
      expect(await names()).toEqual(expect.arrayContaining(['find_changes', 'make_change', 'find_screen_changes', 'make_screen_change']));
      expect(await names()).not.toContain('suggest_change');
      expect(await rename()).toEqual({ error: 'unknown tool: suggest_change' });
      expect((await rpc('initialize', {})).instructions).toContain('change the live portal at once');
      await access({ asksFirst: true });
      expect(await names()).toContain('suggest_change');
      expect(await names()).not.toEqual(expect.arrayContaining(['make_change']));
      expect(await names()).not.toEqual(expect.arrayContaining(['make_screen_change']));
      expect(await make()).toEqual({ error: 'unknown tool: make_change' });
      expect(await cityNow()).toBe('Venice');
    });

    test('a refused change says so, changes nothing and leaves nothing waiting', async () => {
      await access({ areasOff: ['money'] });
      expect((await make()).code).toBe('area_off');
      await access({ areasOff: [] });
      process.env.IB_WRITES_DISABLED = 'true';
      expect((await make()).code).toBe('writes_disabled');
      delete process.env.IB_WRITES_DISABLED;
      expect((await make('Osprey', { input: { customer_id: crypto.randomUUID(), updates: { city: 'Osprey' } } })).error).toBeTruthy();
      expect((await use('make_change', { change: 'request_instant_payout', input: {}, why: 'x' })).code).toBe('unknown_change');
      expect(await cityNow()).toBe('Venice');
      expect((await actions()).filter((row) => row.status === 'pending')).toEqual([]);
    });

    test('"Make changes" off takes this away too, and a new key keeps the choice', async () => {
      await access({ changes: false });
      expect(await make()).toEqual({ error: 'unknown tool: make_change' });
      expect((await send('POST', '/api/admin/claude-access/keys', staff(), { name: 'Second place' })).body.access).toMatchObject({ changes: false, asksFirst: false });
    });

    describe('on a screen with no named change', () => {
      const name = `Synthetic sprayer ${owner.slice(0, 8)}`;
      const onScreen = (method, endpoint, more = {}) => use('make_screen_change', { method, endpoint, why: 'Update the sprayer', ...more });
      const audits = () => db('audit_log').where({ actor_id: owner, resource_type: 'claude_screen_change' }).orderBy('created_at').select('action', 'metadata');
      beforeAll(() => { require('../config').port = server.address().port; });
      afterEach(async () => {
        await db('maintenance_records').whereIn('equipment_id', db('equipment').where({ name }).select('id')).del();
        await db('equipment').where({ name }).del();
        await db('audit_log').where({ actor_id: owner }).del();
      });

      test('a machine is added, edited and serviced through its own screen, and each is written down', async () => {
        const found = (await use('find_screen_changes', { words: 'equipment maintenance' })).data.changes;
        expect(found).toContainEqual(expect.objectContaining({ method: 'POST', endpoint: '/admin/equipment/equipment/:id/maintenance', fields: expect.arrayContaining(['service_type', 'cost']) }));
        const added = (await onScreen('POST', '/admin/equipment/equipment', { body: { name, category: 'tool' } })).data;
        expect(added).toMatchObject({ changed: true, answer: { equipment: { name } } });
        const params = { id: added.answer.equipment.id };
        expect((await onScreen('PUT', '/admin/equipment/equipment/:id', { params, body: { make: 'Synthetic' } })).data.changed).toBe(true);
        expect((await onScreen('POST', '/admin/equipment/equipment/:id/maintenance', { params, body: { service_type: 'Oil change' } })).data.changed).toBe(true);
        expect(await db('equipment').where(params).first('make')).toEqual({ make: 'Synthetic' });
        expect(await db('maintenance_records').where({ equipment_id: params.id }).select('task_name')).toEqual([{ task_name: 'Oil change' }]);
        const rows = await audits();
        expect(rows.map((row) => row.action)).toEqual(['sent', 'answered', 'sent', 'answered', 'sent', 'answered'].map((step) => `claude.screen_change.${step}`));
        expect(rows[3].metadata).toMatchObject({ method: 'PUT', params, fields: ['make'], status: 200, outcome: 'saved' });
      });

      test('the screen\'s own refusal comes back, and nothing is claimed', async () => {
        expect(await onScreen('POST', '/admin/equipment/equipment', { body: { category: 'tool' } })).toEqual({ error: 'Equipment name is required', code: 'screen_refused' });
        expect((await audits())[1].metadata).toMatchObject({ status: 400, outcome: 'refused' });
      });

      test('Claude cannot reach its own access, a sign-in, a gate or a screen that is not listed', async () => {
        for (const endpoint of ['/admin/claude-access', '/admin/settings/gates/:name/commit', '/admin/auth/register', '/admin/intelligence-bar/confirm-action', '/admin/nothing']) {
          for (const method of ['POST', 'PUT']) expect((await onScreen(method, endpoint, { body: {} })).code).toBe('unknown_change');
        }
        await access({ areasOff: ['equipment'] });
        expect((await onScreen('POST', '/admin/equipment/equipment', { body: { name } })).code).toBe('area_off');
        await access({ areasOff: ['money'] });
        expect((await onScreen('POST', '/admin/invoices/:id/void', { params: { id: crypto.randomUUID() } })).code).toBe('area_off');
        process.env.IB_WRITES_DISABLED = 'true';
        expect((await onScreen('POST', '/admin/equipment/equipment', { body: { name } })).code).toBe('writes_disabled');
        expect(await db('equipment').where({ name })).toEqual([]);
        expect(await audits()).toEqual([]);
      });
    });
  });

  test('the equipment list, and one machine with its service and maintenance', async () => {
    const tag = `Synthetic Fogger ${owner.slice(0, 8)}`;
    const [kept] = await db('equipment').insert({ name: `${tag} A`, category: 'tool', status: 'active', purchase_price: 412.5, purchase_date: '2026-03-01' }).returning('id');
    const [gone] = await db('equipment').insert({ name: `${tag} B`, category: 'tool', status: 'retired' }).returning('id');
    try {
      await db('maintenance_schedules').insert({ equipment_id: kept.id, task_name: 'Oil change', interval_days: 90, is_active: true });
      await db('maintenance_records').insert({ equipment_id: kept.id, maintenance_type: 'preventive', task_name: 'Oil change', performed_at: '2026-09-01' });
      expect((await use('get_equipment', { name: tag })).data.equipment).toMatchObject({ name: `${tag} A`, price: '412.50', bought_on: '2026-03-01', service: [{ task_name: 'Oil change' }], maintenance: [{ task_name: 'Oil change' }] });
      expect((await use('get_equipment', { name: tag, include_gone: true })).data).toMatchObject({ count: 2 });
      expect((await use('get_equipment', { name: '100%_none' })).data).toMatchObject({ count: 0 });
    } finally { await db('equipment').whereIn('id', [kept.id, gone.id]).del(); }
  });
});
