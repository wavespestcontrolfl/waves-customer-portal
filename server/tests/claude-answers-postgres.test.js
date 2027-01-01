/** His answer starts Claude (services/claude-answers.js): the real key, checks, cards and start rows on real Postgres. Claude's own
 * start address is faked. Needs DATABASE_URL. Made-up people only. */
const crypto = require('crypto');
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const SKIP = !process.env.DATABASE_URL;

(SKIP ? describe.skip : describe)('his answer starts Claude', () => {
  const originalEnv = { ...process.env };
  const realFetch = global.fetch;
  const owner = crypto.randomUUID();
  const customer = crypto.randomUUID();
  const IB = '/api/admin/intelligence-bar';
  let db; let jwt; let server; let origin; let full; let only; let sent; let status;
  const staff = () => jwt.sign({ type: 'access', tokenVersion: 1, technicianId: owner, role: 'admin', jti: crypto.randomUUID() }, process.env.JWT_SECRET, { expiresIn: '1h' });
  const send = async (method, path, token, body) => {
    const response = await realFetch(`${origin}${path}`, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: response.status, body: await response.json().catch(() => null) };
  };
  const rpc = async (key, method, params) => (await send('POST', '/api/mcp-admin', key, { jsonrpc: '2.0', id: 1, method, params })).body.result;
  const use = async (key, name, args = {}) => JSON.parse((await rpc(key, 'tools/call', { name, arguments: args })).content[0].text);
  const names = async (key) => (await rpc(key, 'tools/list')).tools.map(({ name }) => name);
  const makeKey = async (name, at = 'keys') => (await send('POST', `/api/admin/claude-access/${at}`, staff(), { name })).body.key;
  const checks = async () => (await send('GET', '/api/admin/agents/checks', staff())).body;
  const starts = () => db('claude_answer_starts').where({ technician_id: owner }).orderBy('asked_at');
  const settled = async (count) => { for (let n = 0; n < 60 && sent.length < count; n += 1) await new Promise((done) => { setTimeout(done, 20); }); await new Promise((done) => { setTimeout(done, 60); }); };
  const question = async (what = 'Which chart?') => {
    const { data } = await use(full, 'promise_check', { what, due_at: new Date(Date.now() + 3600000).toISOString(), chat: 'Test chat' });
    await use(full, 'answer_check', { id: data.id, answer: 'Both fit.', needs_you: true, ask: 'Bars or lines?', choices: ['Bars', 'Lines'] });
    return data.id;
  };
  const says = async (id, words = 'Bars') => {
    const { answered_at: at } = await db('agent_checks').where({ id }).first('answered_at');
    return (await send('POST', `/api/admin/agents/checks/${id}/answer`, staff(), { answered_at: at, words })).status;
  };
  const rename = (key, city, more = {}) => use(key, 'suggest_change', { change: 'update_customer', input: { customer_id: customer, updates: { city } }, why: 'Fix the city', ...more });

  beforeAll(async () => {
    Object.assign(process.env, { NODE_ENV: 'test', JWT_SECRET: crypto.randomBytes(32).toString('hex'), GATE_MCP_ADMIN_READ: 'true', GATE_IB_PLATFORM: 'true',
      GATE_IB_VOICE_WAITING: 'false', IB_FULL_ACCESS_EMAILS: `owner-${owner.slice(0, 8)}@synthetic.test` });
    db = require('../models/db');
    jwt = require('jsonwebtoken');
    await db('technicians').insert({ id: owner, name: 'Synthetic owner', email: process.env.IB_FULL_ACCESS_EMAILS, role: 'admin', active: true, auth_token_version: 1 });
    await db('customers').insert({ id: customer, first_name: 'Test', last_name: 'Answerstart', phone: '+15550700009', address_line1: '1 Example Street', city: 'Venice', state: 'FL', zip: '34285', active: true });
    const express = require('express');
    const app = express();
    const mcpAdmin = require('../routes/mcp-admin');
    app.use('/api/mcp-admin', ...mcpAdmin.mcpAdminPreParsers);
    app.use(express.json());
    app.use('/api/mcp-admin', mcpAdmin);
    app.use('/api/admin/claude-access', require('../routes/admin-claude-access'));
    app.use('/api/admin/agents', require('../routes/admin-agents'));
    app.use(IB, require('../middleware/admin-auth').adminAuthenticate, require('../routes/admin-intelligence-bar'));
    server = await new Promise((resolve) => { const running = app.listen(0, '127.0.0.1', () => resolve(running)); });
    origin = `http://127.0.0.1:${server.address().port}`;
  }, 60000);
  const clear = async () => {
    await db('claude_answer_starts').where({ technician_id: owner }).del();
    await db('agent_checks').where({ technician_id: owner }).del();
    await db('ib_pending_actions').where({ requested_by: owner }).del();
    await db('ib_tasks').where({ actor_id: owner }).del();
    await db('claude_access').where({ technician_id: owner }).del();
    await db('claude_access_keys').where({ technician_id: owner }).del();
    await db('notifications').whereRaw("metadata->>'dedupeKey' = ?", [`approvals:${owner}`]).del();
  };
  beforeEach(async () => {
    await clear();
    full = await makeKey('Full');
    only = await makeKey('Answers', 'asking-keys');
    sent = [];
    status = 200;
    Object.assign(process.env, { CLAUDE_ANSWERS_TASK: 'trig_answers', CLAUDE_ANSWERS_KEY: 'start-key' });
    global.fetch = jest.fn(async (url, options) => {
      sent.push({ url, text: JSON.parse(options.body).text });
      if (status === 'silent') throw new Error('timeout');
      return { status };
    });
  });
  afterAll(async () => {
    global.fetch = realFetch;
    if (server) await new Promise((resolve) => { server.close(resolve); });
    if (db) {
      await clear();
      await db('audit_log').where({ actor_id: owner }).del().catch(() => {});
      await db('customers').where({ id: customer }).del();
      await db('technicians').where({ id: owner }).del();
      await db.destroy();
    }
    process.env = originalEnv;
  });

  describe('a cards-only key', () => {
    test('has every tool that is not a look-up decided by name', async () => {
      const { toolsFor } = require('../services/claude-changes');
      const { CARDS_ONLY_TOOLS } = require('../services/claude-access');
      // A new tool goes on one of these two lists. Off the first, a chat his answer started never has it.
      const never = ['make_change', 'find_screen_changes', 'make_screen_change', 'promise_check', 'save_note', 'find_notes', 'list_fixes', 'suggest_fix', 'fix_shipped', 'start_job'];
      const all = new Set([true, false].flatMap((asksFirst) => toolsFor({ asksFirst, only: CARDS_ONLY_TOOLS }).map(({ name }) => name)));
      expect([...all].sort()).toEqual([...CARDS_ONLY_TOOLS, ...never].sort());
    });

    test.each([[true], [false]])('only looks up and asks, with "Ask me first" %s', async (asksFirst) => {
      await send('PUT', '/api/admin/claude-access', staff(), { asksFirst });
      const [mine, theirs] = [await names(only), await names(full)];
      expect(mine).toEqual(expect.arrayContaining(['query_customers', 'find_changes', 'suggest_change', 'list_checks', 'answer_check', 'start_answer']));
      expect(theirs).not.toContain('start_answer');
      for (const name of ['make_change', 'make_screen_change', 'promise_check', 'suggest_fix', 'start_job']) expect(mine).not.toContain(name);
      expect(JSON.stringify(await use(only, 'make_change', { change: 'update_customer', input: { customer_id: customer, updates: { city: 'Osprey' } }, why: 'x' }))).toContain('unknown tool');
      expect((await rename(only, 'Osprey')).data).toMatchObject({ waiting_for_owner: true });
      expect((await db('customers').where({ id: customer }).first('city')).city).toBe('Venice');
    });

    test('never does what the records prove without asking', async () => {
      const Done = require('../services/claude-done');
      const spy = jest.spyOn(Done, 'provenBy');
      await rename(only, 'Osprey');
      expect(spy).not.toHaveBeenCalled();
      await rename(full, 'Nokomis');
      expect(spy).toHaveBeenCalledTimes(1);
      spy.mockRestore();
    });

    test('stays cards-only when it is renewed, and cannot tap a card', async () => {
      const { keys } = (await send('GET', '/api/admin/claude-access', staff())).body;
      expect(keys.map(({ name, cardsOnly }) => [name, cardsOnly])).toEqual([['Answers', true], ['Full', false]]);
      only = (await send('POST', `/api/admin/claude-access/asking-keys/${keys[0].id}/renew`, staff())).body.key;
      expect(await names(only)).not.toContain('promise_check');
      await rename(only, 'Osprey');
      const [{ card }] = (await send('GET', `${IB}/waiting?from=claude`, staff())).body.waiting;
      expect((await send('POST', `${IB}/confirm-action`, only, { pending_action_id: card.id, contract_hash: card.contract_hash })).status).toBe(401);
    });
  });

  test('a version from before this refuses a cards-only key, renewed or not', async () => {
    const { MCP_KEY_TYPE } = require('../services/mcp-admin-key');
    const [{ id }] = (await send('GET', '/api/admin/claude-access', staff())).body.keys;
    const renewed = (await send('POST', `/api/admin/claude-access/asking-keys/${id}/renew`, staff())).body.key;
    // That version takes only this type.
    expect([full, only, renewed].map((key) => jwt.decode(key).type === MCP_KEY_TYPE)).toEqual([true, false, false]);
    // Its type alone holds it to asking, whatever its row says.
    await db('claude_access_keys').where({ id }).update({ cards_only: false });
    expect(await names(renewed)).not.toContain('promise_check');
  });

  test.each([[{ on: false }], [{ changes: false }]])('nothing starts while Claude cannot ask: %j', async (off) => {
    const id = await question();
    await send('PUT', '/api/admin/claude-access', staff(), off);
    expect(await says(id)).toBe(200);
    await settled(0);
    expect([sent, await starts()]).toEqual([[], []]);
  });

  test.each([
    ['has run out', () => db('claude_access_keys').where({ technician_id: owner, cards_only: true }).update({ key_expires_at: db.raw("now() - interval '1 minute'") })],
    ['is deleted', () => db('claude_access_keys').where({ technician_id: owner, cards_only: true }).del()],
  ])('when its key %s nothing is started, and the row says nobody picked it up', async (_what, end) => {
    const id = await question();
    await end();
    expect(await says(id)).toBe(200);
    await settled(0);
    expect(sent).toEqual([]);
    expect(Object.values((await checks()).starts)).toEqual(['missed']);
  });

  test('answers that started nothing do not use up the starts', async () => {
    const id = await question();
    await db('claude_answer_starts').insert([...Array(7)].map((_, n) => ({ technician_id: owner, kind: 'check', about_id: id, said: `old-${n}`, refused: true })));
    expect(await says(id)).toBe(200);
    await settled(1);
    expect(sent).toHaveLength(1);
  });

  test('a key that can only ask is never renewed as another kind, nor the other way', async () => {
    const { keys } = (await send('GET', '/api/admin/claude-access', staff())).body;
    const renew = async (at, { id }) => (await send('POST', `/api/admin/claude-access/${at}/${id}/renew`, staff())).status;
    expect([await renew('keys', keys[0]), await renew('asking-keys', keys[1])]).toEqual([404, 404]);
    expect(await names(only)).toContain('start_answer');
  });

  test.each([
    ['nobody took in 15 minutes', { asked_at: "now() - interval '16 minutes'" }],
    ['Claude said no to', { refused: 'true' }],
  ])('a start %s is not taken later', async (_what, more) => {
    const id = await question();
    await says(id);
    await settled(1);
    const [start] = await starts();
    await db('claude_answer_starts').where({ id: start.id }).update(Object.fromEntries(Object.entries(more).map(([key, value]) => [key, db.raw(value)])));
    expect((await use(only, 'start_answer', { answer: start.id, me: 'chatnumber1' })).data.go).toBe(false);
  });

  test('an answer replaced while a chat takes its start is not handed over', async () => {
    const id = await question();
    await says(id);
    await settled(1);
    const [start] = await starts();
    let taking;
    await db.transaction(async (trx) => {
      await trx('agent_checks').where({ id }).update({ owner_answered_at: new Date() });
      taking = use(only, 'start_answer', { answer: start.id, me: 'chatnumber1' });
      await new Promise((done) => { setTimeout(done, 300); });
    });
    expect((await taking).data.go).toBe(false);
    expect((await starts())[0].claimed_at).toBeNull();
  });

  test('his answer starts one chat, whose message holds only the id', async () => {
    const id = await question();
    expect(await says(id)).toBe(200);
    expect(await says(id)).toBe(200);
    await settled(1);
    const [start, ...more] = await starts();
    expect(more).toEqual([]);
    expect(sent).toEqual([{ url: expect.stringContaining('/trig_answers/fire'), text: `Answer: ${start.id}` }]);
    const said = (await db('agent_checks').where({ id }).first()).owner_answered_at.toISOString();
    expect((await checks()).starts).toEqual({ [`${id} ${said}`]: 'starting' });

    const take = (n) => use(only, 'start_answer', { answer: start.id, me: `chatnumber${n}` });
    const both = await Promise.all([1, 2].map(take));
    expect(both.map(({ data }) => data.go).sort()).toEqual([false, true]);
    expect(both.find(({ data }) => data.go).data.check).toMatchObject({ id, ask: 'Bars or lines?', owner_answer: 'Bars', owner_answered_at: said });
    // The one that has it asks again after a lost reply; the other never gets it.
    expect([(await take(1)).data.go, (await take(2)).data.go]).toEqual(both.map(({ data }) => data.go));
    expect((await checks()).starts).toEqual({ [`${id} ${said}`]: 'working' });
    // Another chat sees it is taken, until the one that has it has been silent for two hours.
    const held = async () => (await use(full, 'list_checks')).data.ownerAnswered.map((check) => check.another_chat_has_it);
    expect(await held()).toEqual([true]);
    await db('claude_answer_starts').where({ id: start.id }).update({ claimed_at: db.raw("now() - interval '121 minutes'") });
    expect((await take(both[0].data.go ? 1 : 2)).data.go).toBe(false);
    expect([await held(), (await checks()).starts]).toEqual([[undefined], { [`${id} ${said}`]: 'stopped' }]);
    expect((await use(only, 'answer_check', { id, answer: 'Bars are first now.', needs_you: false, owner_answered_at: said })).data).toMatchObject({ saved: true });
  });

  test('words on a card start one too, and it ends in a new card', async () => {
    await rename(full, 'Nokomis');
    const [item] = (await send('GET', `${IB}/waiting?from=claude`, staff())).body.waiting;
    // Sent twice, as when the first reply is lost.
    for (const _ of [1, 2]) expect((await send('POST', `${IB}/waiting/different`, staff(), { pending_action_id: item.id, words: 'Osprey' })).status).toBe(200);
    await settled(1);
    const [start, ...more] = await starts();
    expect(more).toEqual([]);
    const { data } = await use(only, 'start_answer', { answer: start.id, me: 'chatnumber1' });
    expect(data).toMatchObject({ go: true, card: { his_words: 'Osprey', change: 'update_customer' } });
    expect((await rename(only, 'Osprey', { answers: data.card.request })).data).toMatchObject({ waiting_for_owner: true });
    expect((await db('customers').where({ id: customer }).first('city')).city).toBe('Venice');
  });

  test('a start for an answer that no longer stands is refused, and is not taken', async () => {
    const id = await question();
    await says(id);
    await settled(1);
    const { owner_answered_at: read } = await db('agent_checks').where({ id }).first();
    await use(full, 'answer_check', { id, answer: 'Asked again.', needs_you: true, ask: 'Red or blue?', owner_answered_at: read.toISOString() });
    const [start] = await starts();
    expect((await use(only, 'start_answer', { answer: start.id, me: 'chatnumber1' })).data.go).toBe(false);
    // His newer answer is another start's: the old one stays refused.
    await says(id, 'Red');
    await settled(2);
    expect((await use(only, 'start_answer', { answer: start.id, me: 'chatnumber1' })).data.go).toBe(false);
    expect((await starts())[0].claimed_at).toBeNull();
    expect((await use(only, 'start_answer', { answer: (await starts())[1].id, me: 'chatnumber1' })).data.check.owner_answer).toBe('Red');
    expect((await use(only, 'start_answer', { answer: crypto.randomUUID(), me: 'chatnumber1' })).data.go).toBe(false);
  });

  test('two starts for one question, then his answer waits for any chat', async () => {
    const id = await question();
    for (const words of ['One', 'Two', 'Three']) {
      expect(await says(id, words)).toBe(200);
      await settled(sent.length + 1);
      const { owner_answered_at: read } = await db('agent_checks').where({ id }).first();
      await use(full, 'answer_check', { id, answer: 'And this?', needs_you: true, ask: 'Next one?', owner_answered_at: read.toISOString() });
    }
    expect(sent).toHaveLength(2);
  });

  test('six an hour, counted one at a time', async () => {
    const ids = [];
    for (let n = 0; n < 8; n += 1) ids.push(await question(`Question ${n}?`));
    await Promise.all(ids.map((id) => says(id)));
    await settled(7);
    expect(sent).toHaveLength(6);
    expect((await checks()).ownerAnswered).toHaveLength(8);
    await db('claude_answer_starts').where({ technician_id: owner }).update({ asked_at: db.raw("now() - interval '61 minutes'") });
    await says(await question('One more?'));
    await settled(7);
    expect(sent).toHaveLength(7);
  });

  test('his answer is saved when the start fails, and the row says nobody picked it up', async () => {
    const stateNow = async () => Object.values((await checks()).starts);
    status = 429;
    expect(await says(await question())).toBe(200);
    await settled(1);
    expect(await stateNow()).toEqual(['missed']);
    // No answer may still be a start: it counts as one until 15 minutes have gone.
    status = 'silent';
    await db('claude_answer_starts').where({ technician_id: owner }).del();
    expect(await says(await question('Silent?'))).toBe(200);
    await settled(2);
    expect(await stateNow()).toEqual(['starting']);
    await db('claude_answer_starts').where({ technician_id: owner }).update({ asked_at: db.raw("now() - interval '16 minutes'") });
    expect(await stateNow()).toEqual(['missed']);
    expect(sent).toHaveLength(2);
  });

  test('nothing starts until the owner has set it up', async () => {
    delete process.env.CLAUDE_ANSWERS_KEY;
    expect(await says(await question())).toBe(200);
    await settled(0);
    expect(sent).toEqual([]);
    expect(await starts()).toEqual([]);
  });
});
