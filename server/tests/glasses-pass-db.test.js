/** The pass of a locked iPhone (services/glasses-pass.js) and the money of a long answer (voice-spend.js, spoken-wallet.js)
 * against real Postgres, with the real staff login. Run with IB_TEST_DATABASE_URL naming an isolated waves_ib_platform_*
 * database (CI: waves_test). Made-up people only. */
const crypto = require('crypto');
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const databaseUrl = process.env.IB_TEST_DATABASE_URL;
const suite = databaseUrl ? describe : describe.skip;
const MODEL = 'claude-glasses-pass-test';

suite('the glasses pass and the money of a long answer', () => {
  let db, jwt, server, origin, owner, sid, staff, pass, Pass;
  const originalEnv = { ...process.env };
  const uuid = () => crypto.randomUUID();
  const signIn = (over = {}) => jwt.sign({ type: 'access', tokenVersion: 1, technicianId: owner, role: 'admin', sid, jti: uuid(), ...over }, process.env.JWT_SECRET, { expiresIn: '1h' });
  const send = async (method, path, token, body) => {
    const response = await fetch(`${origin}${path}`, { method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: response.status, body: await response.json().catch(() => null) };
  };
  const ask = (token, body = {}) => send('POST', '/api/admin/glasses/pass', token, body);

  beforeAll(async () => {
    const parsed = new URL(databaseUrl);
    const ci = process.env.CI === 'true' && parsed.hostname === 'localhost' && parsed.pathname === '/waves_test';
    if (!ci && !/^\/waves_ib_platform_[a-z0-9_]+$/.test(parsed.pathname)) throw new Error('An isolated IB development database is required');
    Object.assign(process.env, { DATABASE_URL: databaseUrl, NODE_ENV: 'test', JWT_SECRET: crypto.randomBytes(32).toString('hex'), GATE_IB_PLATFORM: 'true', GATE_GLASSES_COMMANDS: 'true' });
    db = require('../models/db');
    jwt = require('jsonwebtoken');
    Pass = require('../services/glasses-pass');
    owner = uuid();
    process.env.IB_FULL_ACCESS_EMAILS = `owner-${owner.slice(0, 8)}@synthetic.test`;
    await db('technicians').insert({ id: owner, name: 'Synthetic pass owner', email: process.env.IB_FULL_ACCESS_EMAILS, role: 'admin', active: true, auth_token_version: 1 });
    await db('llm_model_prices').insert({ model_key: MODEL, provider: 'anthropic', source: 'test', source_model_id: MODEL, input_per_mtok: 5, cache_write_per_mtok: 10, output_per_mtok: 25, fetched_at: db.fn.now() }).onConflict('model_key').merge();
    const express = require('express');
    const app = express();
    app.use(express.json());
    app.use('/api/admin/glasses', require('../routes/admin-glasses'));
    app.use('/api/admin/intelligence-bar', require('../routes/admin-intelligence-bar'));
    app.use('/api/admin/customers', require('../routes/admin-customers'));
    app.use('/api/admin/invoices', require('../routes/admin-invoices'));
    app.use('/api/admin/payments', require('../routes/admin-payments-reconcile'));
    app.use('/api/stripe/terminal', require('../routes/stripe-terminal'));
    app.use('/api/customer-only', require('../middleware/auth').authenticate, (req, res) => res.json({ in: true }));
    server = await new Promise((resolve) => { const running = app.listen(0, '127.0.0.1', () => resolve(running)); });
    origin = `http://127.0.0.1:${server.address().port}`;
  }, 60000);
  beforeEach(async () => {
    process.env.GATE_GLASSES_COMMANDS = 'true';
    await db('technicians').where({ id: owner }).update({ auth_token_version: 1, employment_status: 'active', role: 'admin', must_change_password: false });
    await db('voice_command_log').del();
    sid = uuid();
    staff = signIn();
    pass = (await ask(staff, { on: true })).body.pass;
  });
  afterAll(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    try {
      await db('voice_command_log').del();
      await db('llm_model_prices').where({ model_key: MODEL }).del();
      await db('glasses_passes').where({ technician_id: owner }).del();
      await db('technicians').where({ id: owner }).update({ active: false, employment_status: 'inactive' });
    } finally {
      if (db) await db.destroy(); // an open pool keeps jest, and its machine-wide test slot, forever
    }
    for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key];
    Object.assign(process.env, originalEnv);
  }, 30000);

  test('it names its holder, and every staff route, customer route and the socket refuse it', async () => {
    expect(await Pass.holderOf(pass)).toMatchObject({ tech: { id: owner }, sid, passId: jwt.decode(pass).passId, mfa: false });
    for (const path of ['/api/admin/customers', '/api/admin/invoices', '/api/admin/payments/orphans', '/api/admin/intelligence-bar/threads', '/api/admin/glasses/passes', '/api/customer-only']) {
      expect([path, (await send('GET', path, pass)).status]).toEqual([path, 401]);
    }
    expect((await send('POST', '/api/admin/intelligence-bar/query', pass, { prompt: 'x' })).status).toBe(401);
    expect((await ask(pass, { on: true })).status).toBe(401);
    expect((await send('POST', '/api/stripe/terminal/connection-token', pass, {})).status).toBe(401);
    const { socketAuth } = require('../sockets/auth');
    expect(await new Promise((resolve) => { socketAuth({ handshake: { auth: { token: pass }, headers: {} }, join: () => {} }, resolve); })).toBeInstanceOf(Error);
    const { hasValidStaffToken } = require('../middleware/large-body-auth');
    expect([hasValidStaffToken(`Bearer ${pass}`), hasValidStaffToken(`Bearer ${staff}`)]).toEqual([false, true]);
    expect((await send('GET', '/api/admin/glasses/passes', staff)).status).toBe(200); // so the 401s above are the pass
  });

  test('a staff sign-in, a changed pass and an MCP key are not a pass', async () => {
    const { signMcpAdminKey } = require('../services/mcp-admin-key');
    for (const token of [staff, `${pass}x`, jwt.sign(jwt.decode(pass), 'another-secret'), signMcpAdminKey({ technicianId: owner, tokenVersion: 1, jti: uuid() }, process.env.JWT_SECRET)]) {
      expect(await Pass.holderOf(token)).toBeNull();
    }
  });

  test.each([
    ['a sign-out', () => require('../services/staff-token-revocation').revokeStaffToken({ jti: sid, technicianId: owner, expiresAt: new Date(Date.now() + 3600e3) })],
    ['a password change', () => db('technicians').where({ id: owner }).update({ auth_token_version: 2 })],
    ['a forced password change', () => db('technicians').where({ id: owner }).update({ must_change_password: true })],
    ['the account switched off', () => db('technicians').where({ id: owner }).update({ employment_status: 'inactive' })],
    ['the login no longer an admin', () => db('technicians').where({ id: owner }).update({ role: 'technician' })],
    ['turning it off on this iPhone', () => send('DELETE', '/api/admin/glasses/pass', staff)],
    ['a week without the page', () => db('glasses_passes').where({ session_sid: sid }).update({ expires_at: db.raw("now() - interval '1 second'") })],
  ])('it ends with %s', async (_label, stop) => {
    expect(await Pass.holderOf(pass)).not.toBeNull();
    await stop();
    expect(await Pass.holderOf(pass)).toBeNull();
  });

  test.each([
    ['a week without the page', () => db('glasses_passes').where({ session_sid: sid }).update({ expires_at: db.raw("now() - interval '1 second'") }), 1],
    ['a password change', () => db('technicians').where({ id: owner }).update({ auth_token_version: 2 }), 2],
  ])('after %s the page does not bring it back; he turns it on', async (_label, stop, tokenVersion) => {
    await stop();
    const now = signIn({ tokenVersion });
    expect((await ask(now)).body).toEqual({ on: false });
    expect(await Pass.holderOf(pass)).toBeNull();
    expect(await Pass.holderOf((await ask(now, { on: true })).body.pass)).not.toBeNull();
    await db('glasses_passes').where({ session_sid: sid }).del();
  });

  // Owner 2026-12-30: "they should have access to the glasses".
  test('a technician gets their own, sees and ends only their own, and it ends with the role', async () => {
    const tech = uuid();
    await db('technicians').insert({ id: tech, name: 'Synthetic pass tech', email: `tech-${tech.slice(0, 8)}@synthetic.test`, role: 'technician', active: true, auth_token_version: 1 });
    try {
      const token = signIn({ technicianId: tech, role: 'technician', sid: uuid() });
      const theirs = (await ask(token, { on: true })).body.pass;
      const holder = await Pass.holderOf(theirs);
      expect(holder.tech).toMatchObject({ id: tech, role: 'technician' });
      expect((await send('GET', '/api/admin/glasses/passes', token)).body.phones.map(({ id }) => id)).toEqual([holder.passId]);
      await send('DELETE', `/api/admin/glasses/passes/${jwt.decode(pass).passId}`, token);
      expect(await Pass.holderOf(pass)).not.toBeNull();
      // The token inside it opens a technician's pages and no more.
      const inside = Pass.barAuthorization(holder).replace('Bearer ', '');
      expect((await send('GET', '/api/admin/intelligence-bar/tasks', inside)).status).toBe(403);
      const ownersOnly = process.env.IB_FULL_ACCESS_EMAILS;
      process.env.IB_FULL_ACCESS_EMAILS = `${ownersOnly},${holder.tech.email}`;
      await db('technicians').where({ id: tech }).update({ role: 'admin' });
      expect(await Pass.holderOf(theirs)).toBeNull(); // made for a technician: it never becomes an owner's
      process.env.IB_FULL_ACCESS_EMAILS = ownersOnly;
      await db('technicians').where({ id: tech }).update({ role: 'technician', employment_status: 'inactive' });
      expect(await Pass.holderOf(theirs)).toBeNull();
    } finally {
      await db('glasses_passes').where({ technician_id: tech }).del();
      await db('technicians').where({ id: tech }).update({ active: false, employment_status: 'inactive' });
    }
  });

  test('opening the page renews it for a week and never turns it on; one iPhone can be shut out alone', async () => {
    await db('glasses_passes').where({ session_sid: sid }).update({ expires_at: db.raw("now() + interval '1 hour'") });
    const again = (await ask(staff)).body;
    expect(jwt.decode(again.pass)).toMatchObject({ passId: jwt.decode(pass).passId, type: 'glasses_pass' });
    expect(new Date(again.expiresAt) - Date.now()).toBeGreaterThan(6.9 * 86400e3);
    const first = sid;
    sid = uuid();
    const other = signIn();
    expect((await ask(other)).body).toEqual({ on: false });
    const taps = await Promise.all([ask(other, { on: true }), ask(other, { on: true })]);
    const [otherId, same] = taps.map(({ body }) => jwt.decode(body.pass).passId);
    expect(same).toBe(otherId);
    const { phones } = (await send('GET', '/api/admin/glasses/passes', staff)).body;
    expect(phones.find((phone) => phone.id === otherId)).toMatchObject({ thisPhone: false });
    expect(phones.find((phone) => phone.thisPhone).id).toBe(jwt.decode(pass).passId);
    await db('technicians').where({ id: owner }).update({ auth_token_version: 2 }); // a password change: the list shows none of them
    expect(await Pass.list(owner, { sid })).toEqual([]);
    await db('technicians').where({ id: owner }).update({ auth_token_version: 1 });
    expect((await send('DELETE', `/api/admin/glasses/passes/${otherId}`, staff)).status).toBe(200);
    expect(await Pass.holderOf(taps[0].body.pass)).toBeNull();
    expect(await Pass.holderOf(pass)).toMatchObject({ sid: first });
    expect((await ask(other)).body).toEqual({ on: false });
  });

  test('of the office only the owner login gets one, only from a sign-in with its own id, and none with the switch off', async () => {
    const office = uuid();
    await db('technicians').insert({ id: office, name: 'Synthetic office', email: `office-${office.slice(0, 8)}@synthetic.test`, role: 'admin', active: true, auth_token_version: 1 });
    expect((await ask(signIn({ technicianId: office, sid: uuid() }), { on: true })).status).toBe(403);
    await db('technicians').where({ id: office }).update({ active: false, employment_status: 'inactive' });
    expect((await ask(signIn({ sid: undefined }), { on: true })).body).toEqual({ on: false });
    process.env.GATE_GLASSES_COMMANDS = 'false';
    expect((await ask(staff, { on: true })).status).toBe(404);
    expect((await send('DELETE', '/api/admin/glasses/pass', staff)).status).toBe(200); // off works always
  });

  test('the sign-in the bar reads with is a staff sign-in of the same session, for five minutes', async () => {
    const [, token] = Pass.barAuthorization(await Pass.holderOf(pass)).split(' ');
    const claims = jwt.decode(token);
    expect(claims).toMatchObject({ type: 'access', technicianId: owner, sid });
    expect(claims.exp - claims.iat).toBe(300);
    expect((await send('GET', '/api/admin/glasses/passes', token)).status).toBe(200);
  });

  describe('the money of a long answer', () => {
    let Spend, Wallet, wallet;
    const COST = 0.05 + 0.0025; // 10,000 tokens in, 100 out
    const message = (usage = { input_tokens: 10000, output_tokens: 100 }) => ({ stop_reason: 'end_turn', content: [{ type: 'text', text: 'Fine.' }], usage });
    const params = { model: MODEL, max_tokens: 4096, system: 'x'.repeat(30000), tools: [], messages: [] };
    const log = () => db('voice_command_log').where({ lane: 'glasses_full_bar' }).orderBy('created_at');
    const spent = (usd) => db('voice_command_log').insert({ lane: 'another_glasses_lane', model: 'x', month: require('../utils/datetime-et').etDateString(new Date()).slice(0, 7), reserved_usd: usd, spent_usd: usd });
    const inWallet = (work) => Wallet.within(wallet, async () => { expect(await Spend.openWallet(wallet, null)).toBe(true); return work(); });
    const unpaid = { code: 'SPOKEN_CALL_UNPAID' };
    beforeEach(() => {
      Spend = require('../services/intelligence-bar/voice-spend');
      Wallet = require('../services/intelligence-bar/spoken-wallet');
      wallet = { lane: 'glasses_full_bar', keepUsd: 2 };
    });

    test('a call reserves the most it can cost before it starts: every byte a token, at the cache-write price; settled after', async () => {
      let during;
      const wide = { ...params, system: '日'.repeat(10000) }; // three bytes each: a token can never be more than one of them
      await inWallet(() => Spend.payForCall(wide, async () => { during = (await log())[1]; return message(); }));
      expect(during.spent_usd).toBeNull();
      expect(Number(during.reserved_usd)).toBeCloseTo((Buffer.byteLength(JSON.stringify(wide)) * 10 + 4096 * 25) / 1e6, 5);
      expect(Number((await log())[1].spent_usd)).toBeCloseTo(COST, 5);
    });

    test('a price list with only the five-minute cache rate: an hour in the cache still counts as twice the input', async () => {
      await db('llm_model_prices').where({ model_key: MODEL }).update({ cache_write_per_mtok: 6.25 });
      const used = { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 100000, cache_read_input_tokens: 0 };
      let during;
      await inWallet(() => Spend.payForCall(params, async () => { during = (await log())[1]; return message(used); }));
      expect(Number(during.reserved_usd)).toBeCloseTo((Buffer.byteLength(JSON.stringify(params)) * 10 + 4096 * 25) / 1e6, 5);
      expect(Number((await log())[1].spent_usd)).toBeCloseTo(1, 5);
      await db('llm_model_prices').where({ model_key: MODEL }).update({ cache_write_per_mtok: 10 });
    });

    test('a wallet that was closed does not open again', async () => {
      await inWallet(() => {});
      await Spend.closeWallet(wallet);
      expect(await Spend.openWallet(wallet, null)).toBe(false);
      expect(wallet.state).toBe('closed');
      expect(await log()).toHaveLength(1);
    });

    test('without a price for writing the cache the call is not made', async () => {
      await db('llm_model_prices').where({ model_key: MODEL }).update({ cache_write_per_mtok: null });
      const call = jest.fn(async () => message());
      await inWallet(() => expect(Spend.payForCall(params, call)).rejects.toMatchObject({ code: 'SPOKEN_LIMIT' }));
      expect(call).not.toHaveBeenCalled();
      expect(wallet.refused).toBe('unpriced');
      await db('llm_model_prices').where({ model_key: MODEL }).update({ cache_write_per_mtok: 10 });
    });

    test.each([['no usage came back', async () => message(null)], ['a timeout', async () => { throw new Error('timeout'); }], ['a busy provider, after tries that may have been billed', async () => { throw Object.assign(new Error('busy'), { status: 529 }); }]])('%s: the reserve stays', async (_label, call) => {
      await inWallet(() => Spend.payForCall(params, call).catch(() => {}));
      const [, row] = await log();
      expect(Number(row.spent_usd ?? row.reserved_usd)).toBe(Number(row.reserved_usd));
    });

    test('a call the provider refused outright costs nothing', async () => {
      await inWallet(() => expect(Spend.payForCall(params, async () => { throw Object.assign(new Error('bad'), { status: 400 }); })).rejects.toThrow('bad'));
      expect(Number((await log())[1].spent_usd)).toBe(0);
    });

    test('the last $2 stay free: no new answer starts, and a running one stops before the call it cannot pay', async () => {
      const call = jest.fn(async () => message());
      await inWallet(async () => {
        await Spend.payForCall(params, call);
        await spent(21.8);
        await expect(Spend.payForCall(params, call)).rejects.toMatchObject({ code: 'SPOKEN_LIMIT' });
      });
      expect(call).toHaveBeenCalledTimes(1);
      expect(wallet.refused).toBe('limit');
      const next = { lane: 'glasses_full_bar', keepUsd: 2 };
      expect(await Spend.openWallet(next, null)).toBe(false);
      expect(next).toMatchObject({ refused: 'limit' });
      const { tagModelCallError, isModelCallError } = require('../services/intelligence-bar/model-failure');
      const { unpaid } = require('../services/intelligence-bar/spoken-wallet');
      for (const err of [unpaid('x'), unpaid('x', 'SPOKEN_LIMIT')]) expect(isModelCallError(tagModelCallError(err))).toBe(false); // no "AI is down" bell
      expect(isModelCallError(tagModelCallError(new Error('x')))).toBe(true);
    });

    test('a web search is not made: what it reads is billed and has no known price before', async () => {
      const call = jest.fn();
      await inWallet(() => expect(Spend.payForCall({ ...params, tools: [{ type: 'web_search_20250305', name: 'web_search' }] }, call)).rejects.toMatchObject(unpaid));
      expect(call).not.toHaveBeenCalled();
    });

    test('a call from deeper down is made only while the dollar paid ahead covers the most it can cost', async () => {
      const create = jest.fn(async () => message());
      const { callAnthropic } = require('../services/llm/call');
      const deeper = (over = {}) => callAnthropic({ model: MODEL, system: 'x', text: 'y'.repeat(10000), jsonMode: false, maxTokens: 2000, laneId: 'someone_elses', anthropicClient: { messages: { create } }, ...over });
      await inWallet(async () => {
        await deeper(); // 10,000 bytes at 10 and 2,000 tokens at 25, for each of three tries: 45 cents and a little
        await deeper();
        expect(create).toHaveBeenCalledTimes(2);
        expect((await deeper()).ok).toBe(false);
        expect((await deeper({ text: 'y', tools: [{ type: 'web_search_20250305', name: 'web_search' }] })).ok).toBe(false);
        expect(create).toHaveBeenCalledTimes(2);
        expect(() => Wallet.beforeCall({ provider: 'typesafe', model: 'x' }, { laneId: 'y' })).toThrow('no money'); // states no size
        expect(() => Wallet.beforeCall({ provider: 'anthropic', model: MODEL }, { laneId: 'ib_tools' })).not.toThrow(); // reserves for itself
      });
      await Spend.closeWallet(wallet);
      const [ahead, ...others] = await log();
      expect(others).toEqual([]);
      expect(Number(ahead.spent_usd)).toBeGreaterThan(0.9);
      expect(Number(ahead.spent_usd)).toBeLessThanOrEqual(1);
    });

    test("every model call of the bar and its own tools goes through the one function that reserves for it", () => {
      const fs = require('fs'); const path = require('path');
      const dir = path.join(__dirname, '../services/intelligence-bar');
      const files = [...fs.readdirSync(dir).filter((file) => file.endsWith('.js')).map((file) => path.join(dir, file)), path.join(__dirname, '../routes/admin-intelligence-bar.js')];
      expect(files.filter((file) => /^(?!\s*(\/\/|\*)).*messages\.(create|stream)\(/m.test(fs.readFileSync(file, 'utf8'))).map((file) => path.basename(file))).toEqual(['fast-mode.js']);
    });

    test('one try for each reserve: the SDK does not try again by itself; outside a command it does as before', async () => {
      const { createIbMessage } = require('../services/intelligence-bar/fast-mode');
      const create = jest.fn(async () => message());
      await inWallet(() => createIbMessage({ messages: { create } }, params, { timeout: 5 }));
      await createIbMessage({ messages: { create } }, params, { timeout: 5 });
      expect(create.mock.calls.map(([, options]) => options)).toEqual([{ timeout: 5, maxRetries: 0 }, { timeout: 5 }]);
    });

    test('an OpenAI call from deeper down is priced with the room it really asks for, not the smaller number of its caller', async () => {
      const { callOpenAI } = require('../services/llm/call');
      const seen = [];
      const [realFetch, realKey] = [global.fetch, process.env.OPENAI_API_KEY];
      process.env.OPENAI_API_KEY = 'made-up';
      global.fetch = jest.fn(async () => ({ ok: false, status: 500 }));
      try {
        await inWallet(async () => {
          wallet.mostFor = (call) => { seen.push(call.maxTokens); return 0.01; };
          await callOpenAI({ model: 'gpt-6-made-up', text: 'x', jsonMode: true, maxTokens: 60, laneId: 'someone_elses' });
        });
        expect(seen).toEqual([JSON.parse(global.fetch.mock.calls[0][1].body).max_output_tokens]);
        expect(seen[0]).toBeGreaterThan(60);
      } finally { global.fetch = realFetch; if (realKey === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = realKey; }
    });

    test('work still running when the answer has ended makes no call, and neither does an answer that got no money', async () => {
      const call = jest.fn(async () => message());
      let late;
      const later = new Promise((resolve) => { late = resolve; });
      const running = inWallet(() => ({ work: later.then(() => Spend.payForCall(params, call)), deeper: later.then(() => Wallet.beforeCall({ provider: 'openai', model: 'x' }, { request: 'x', maxTokens: 1 })) }));
      const { work, deeper } = await running;
      await Spend.closeWallet(wallet);
      late();
      await expect(work).rejects.toMatchObject(unpaid);
      await expect(deeper).rejects.toMatchObject(unpaid);
      await spent(24);
      await Wallet.within({ lane: 'glasses_full_bar', keepUsd: 2 }, async () => {
        expect(await Spend.openWallet(wallet, null)).toBe(false);
      });
      await Wallet.within(wallet, () => expect(Spend.payForCall(params, call)).rejects.toMatchObject(unpaid));
      expect(call).not.toHaveBeenCalled();
    });

    test('an answer that ends while a reserve is being made: the call is not made and its money is free again', async () => {
      const call = jest.fn(async () => message());
      await inWallet(async () => {
        const paying = Spend.payForCall(params, call);
        wallet.state = 'closed';
        await expect(paying).rejects.toMatchObject(unpaid);
      });
      expect(call).not.toHaveBeenCalled();
      expect(Number((await log())[1].spent_usd)).toBe(0);
    });

    test('while the money is being set aside no call goes out, and an answer that ends then gives it back', async () => {
      const call = jest.fn(async () => message());
      await Wallet.within(wallet, async () => {
        const opening = Spend.openWallet(wallet, null);
        await expect(Spend.payForCall(params, call)).rejects.toMatchObject(unpaid);
        expect(() => Wallet.beforeCall({ provider: 'openai', model: 'x' }, { request: 'x', maxTokens: 1 })).toThrow('no money');
        await Spend.closeWallet(wallet);
        expect(await opening).toBe(false);
        await expect(Spend.payForCall(params, call)).rejects.toMatchObject(unpaid);
      });
      expect(call).not.toHaveBeenCalled();
      expect(wallet.state).toBe('closed');
      expect((await log()).map((row) => Number(row.spent_usd ?? row.reserved_usd))).toEqual([0]);
    });

    test('an adapter that states no size answers "no" as it promises, and asks no provider', async () => {
      const { callWorkersAIDecision, callGeminiDecision } = require('../services/llm/call');
      const { MODEL_CATALOG } = require('../config/models');
      const decider = (provider) => Object.keys(MODEL_CATALOG).find((key) => MODEL_CATALOG[key].provider === provider && MODEL_CATALOG[key].caps?.includes('decision'));
      const realFetch = global.fetch;
      const keys = { CF_WORKERS_AI_TOKEN: 'made-up', CF_ACCOUNT_ID: 'made-up', GEMINI_API_KEY: 'made-up' };
      const before = Object.fromEntries(Object.keys(keys).map((key) => [key, process.env[key]]));
      Object.assign(process.env, keys);
      global.fetch = jest.fn();
      try {
        const ask = { state: { text: 'x' }, input: 'x', questions: { a: { question: 'x' } }, laneId: 'someone_elses' };
        const answers = await inWallet(async () => [await callWorkersAIDecision({ ...ask, model: decider('cloudflare') }), await callGeminiDecision({ ...ask, model: decider('gemini') })]);
        expect(answers.map(({ ok, reason }) => [ok, reason])).toEqual([[false, 'not_sent'], [false, 'not_sent']]);
        expect(global.fetch).not.toHaveBeenCalled();
      } finally { global.fetch = realFetch; for (const [key, value] of Object.entries(before)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } }
    });

    test('a command that ended before the money was set aside pays for nothing', async () => {
      const call = jest.fn(async () => message());
      await Spend.closeWallet(wallet);
      await Wallet.within(wallet, async () => {
        expect(() => Wallet.beforeCall({ provider: 'openai', model: 'x' }, { request: 'x', maxTokens: 1 })).toThrow('no money');
        expect(() => Wallet.beforeCall('a lane by name', null)).toThrow('no money');
        await expect(Spend.payForCall(params, call)).rejects.toMatchObject(unpaid);
      });
      expect(call).not.toHaveBeenCalled();
      expect(() => Wallet.beforeCall('a lane by name', null)).not.toThrow(); // and outside a command nothing is asked
    });

    test('before the money is set aside only the short path, which pays for itself, calls a model', async () => {
      const call = jest.fn(async () => message());
      await Wallet.within({ lane: 'x', keepUsd: 2 }, async () => {
        await expect(Spend.payForCall(params, call)).rejects.toMatchObject(unpaid);
        expect(() => Wallet.beforeCall({ provider: 'anthropic', model: MODEL }, { laneId: 'someone_elses', request: 'x', maxTokens: 1 })).toThrow('no money');
        expect(() => Wallet.beforeCall({ provider: 'anthropic', model: MODEL }, { laneId: 'ib_voice_fast' })).not.toThrow();
      });
      expect(call).not.toHaveBeenCalled();
    });

    test('the dollar paid ahead is of its month: past midnight on the last day no call is made from it', async () => {
      const ask = () => Wallet.beforeCall({ provider: 'anthropic', model: MODEL }, { laneId: 'someone_elses', request: 'x', maxTokens: 1 });
      await inWallet(() => {
        expect(ask).not.toThrow();
        jest.useFakeTimers({ now: Date.now() + 32 * 86400e3, doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'queueMicrotask'] });
        try { expect(ask).toThrow('no money'); } finally { jest.useRealTimers(); }
      });
    });

    test('a tool that ran out of this money is not broken: the breaker for everybody stays closed', async () => {
      const { recordToolOutcome } = require('../services/intelligence-bar/outcomes');
      const breaker = { recordFailure: jest.fn(), recordSuccess: jest.fn() };
      const drafted = () => Spend.payForCall(params, async () => message()).catch((err) => ({ error: err.message })); // as the email and text drafts do
      await inWallet(async () => {
        await spent(24);
        expect(recordToolOutcome(breaker, await drafted())).toBe('refusal');
        expect(breaker.recordFailure).not.toHaveBeenCalled();
        expect(recordToolOutcome(breaker, { error: 'connect ETIMEDOUT' })).toBe('failure'); // the next tool, really broken
        await drafted();
        expect(recordToolOutcome(breaker, { success: true })).toBe('success'); // it found another way
        expect(recordToolOutcome(breaker, { error: 'connect ETIMEDOUT' })).toBe('failure');
      });
      expect(recordToolOutcome(breaker, { failed: true })).toBe('failure'); // as the route does for a tool that threw
    });

    test('a call with its own time limit is tried once, so it counts once', async () => {
      const create = jest.fn(async () => message());
      const { callAnthropic } = require('../services/llm/call');
      const deeper = (over) => callAnthropic({ model: MODEL, text: 'x', jsonMode: false, maxTokens: 2000, laneId: 'someone_elses', anthropicClient: { messages: { create } }, ...over });
      await Wallet.within({ ...wallet, state: 'open', left: 0.5, mostFor: () => 0.4 }, async () => {
        expect((await deeper({})).ok).toBe(false); // three tries would be $1.20
        expect((await deeper({ timeoutMs: 5000 })).ok).toBe(true);
      });
      expect(create).toHaveBeenCalledTimes(1);
    });

    test('a call that was refused here is no cost row: one without usage would blind its lane for a week', async () => {
      const { ledgerCall } = require('../services/llm-dispatch-metrics');
      const { callWorkersAIDecision } = require('../services/llm/call');
      const rows = () => db('llm_dispatch_log').where({ lane_id: 'glasses_refused' }).select('ok');
      const before = Object.fromEntries(['GATE_LLM_CALL_LEDGER', 'CF_WORKERS_AI_TOKEN', 'CF_ACCOUNT_ID'].map((key) => [key, process.env[key]]));
      Object.assign(process.env, { GATE_LLM_CALL_LEDGER: 'true', CF_WORKERS_AI_TOKEN: 'made-up', CF_ACCOUNT_ID: 'made-up' });
      const model = Object.entries(require('../config/models').MODEL_CATALOG).find(([, m]) => m.provider === 'cloudflare' && m.caps?.includes('decision'))[0];
      const laneId = 'glasses_refused';
      try {
        await spent(24);
        await Wallet.within({ ...wallet, state: 'open', left: 0, mostFor: () => 1 }, async () => {
          await expect(ledgerCall('anthropic', MODEL, () => Spend.payForCall(params, async () => message()), { laneId: 'ib_tools' })).rejects.toMatchObject({ code: 'SPOKEN_LIMIT' });
          expect((await callWorkersAIDecision({ state: { text: 'x' }, questions: { a: { question: 'x' } }, laneId, model })).reason).toBe('not_sent');
        });
        await ledgerCall('anthropic', MODEL, async () => message(), { laneId }); // a call that did go out is written, after the refused ones would have been
        for (let i = 0; i < 400 && !(await rows()).length; i += 1) await new Promise((resolve) => { setTimeout(resolve, 25); });
        expect(await rows()).toEqual([{ ok: true }]);
        expect(await db('llm_dispatch_log').where({ lane_id: 'ib_tools', ok: false }).where('created_at', '>', db.raw("now() - interval '1 minute'"))).toEqual([]);
      } finally {
        await db('llm_dispatch_log').where({ lane_id: laneId }).del();
        for (const [key, value] of Object.entries(before)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
      }
    });

    test('the database fails while the money is reserved: no call, and no provider is blamed', async () => {
      const { tagModelCallError, isModelCallError } = require('../services/intelligence-bar/model-failure');
      const call = jest.fn(async () => message());
      const err = await inWallet(async () => {
        const down = jest.spyOn(require('../services/llm-cost'), 'loadPrices').mockRejectedValueOnce(new Error('database down'));
        try { return await Spend.payForCall(params, call).catch((e) => e); } finally { down.mockRestore(); }
      });
      expect(err).toMatchObject({ message: 'database down', notSent: true });
      expect(isModelCallError(tagModelCallError(err))).toBe(false);
      expect(call).not.toHaveBeenCalled();
    });

    test('a chain whose every call was refused here is no provider failure in the daily count', async () => {
      const metrics = require('../services/llm-dispatch-metrics');
      const { dispatchWithFallback } = require('../services/llm/call');
      const counted = jest.spyOn(metrics, 'recordDispatch').mockImplementation(() => {});
      const realFetch = global.fetch;
      const keys = { OPENAI_API_KEY: process.env.OPENAI_API_KEY, GEMINI_API_KEY: process.env.GEMINI_API_KEY };
      Object.assign(process.env, { OPENAI_API_KEY: 'made-up', GEMINI_API_KEY: 'made-up' });
      global.fetch = jest.fn(async () => ({ ok: false, status: 500, text: async () => 'down', json: async () => ({}), headers: new Map() }));
      const chain = () => dispatchWithFallback({ name: 'glassesRefused', primary: { provider: 'openai', model: 'gpt-5.4' }, fallback: { provider: 'gemini', model: 'gemini-3.8-flash' } }, { text: 'x', maxTokens: 100 });
      try {
        const refused = await Wallet.within({ ...wallet, state: 'open', left: 0, mostFor: () => 1 }, chain);
        expect(refused.failures.map(({ reason }) => reason)).toEqual(['not_sent', 'not_sent']);
        expect(global.fetch).not.toHaveBeenCalled();
        expect(counted).not.toHaveBeenCalled();
        await chain(); // asked and failed: counted
        expect(counted).toHaveBeenCalledTimes(1);
        // Refused here, then a provider that failed: only that one is counted.
        const some = ({ provider }) => (provider === 'openai' ? 5 : 0.1);
        await Wallet.within({ ...wallet, state: 'open', left: 1, mostFor: some }, chain);
        expect(counted.mock.calls[1][1].failures).toEqual([expect.objectContaining({ provider: 'gemini', reason: 'gemini_500' })]);
        // The first is refused here, the second answers: that chain is counted too.
        global.fetch = jest.fn(async () => ({ ok: true, status: 200, headers: new Map(), json: async () => ({ candidates: [{ content: { parts: [{ text: '{"a":1}' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1 } }) }));
        const saved = await Wallet.within({ ...wallet, state: 'open', left: 1, mostFor: some }, chain);
        expect(saved).toMatchObject({ ok: true, provider: 'gemini', failures: [{ reason: 'not_sent' }] });
        expect(saved.fallbackUsed).toBe(true);
        expect(counted).toHaveBeenCalledTimes(3);
        expect(counted.mock.calls[2][1]).toMatchObject({ ok: true, fallbackUsed: false, failures: [] }); // the first provider is not down
      } finally {
        counted.mockRestore(); global.fetch = realFetch;
        for (const [key, value] of Object.entries(keys)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
      }
    });

    test('the knowledge search uses words only: an embedding call has no reserve', async () => {
      const { embedQuery } = require('../services/llm/embed');
      const realFetch = global.fetch;
      global.fetch = jest.fn();
      try {
        await inWallet(async () => { expect(await embedQuery('chinch bugs')).toEqual({ ok: false, reason: 'spoken_command' }); });
        expect(global.fetch).not.toHaveBeenCalled();
      } finally { global.fetch = realFetch; }
    });

    test('outside a spoken command nothing is reserved or stopped', async () => {
      await spent(25);
      const call = jest.fn(async () => message());
      await Spend.payForCall({ ...params, tools: [{ type: 'web_search_20250305' }] }, call);
      Wallet.beforeCall({ provider: 'typesafe', model: 'x' });
      expect(call).toHaveBeenCalledTimes(1);
      expect(await log()).toEqual([]);
    });
  });
});
