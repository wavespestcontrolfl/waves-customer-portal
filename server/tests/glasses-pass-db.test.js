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
    expect((await send('DELETE', `/api/admin/glasses/passes/${otherId}`, staff)).status).toBe(200);
    expect(await Pass.holderOf(taps[0].body.pass)).toBeNull();
    expect(await Pass.holderOf(pass)).toMatchObject({ sid: first });
    expect((await ask(other)).body).toEqual({ on: false });
  });

  test('only the owner login gets one, only from a sign-in with its own id, and none with the switch off', async () => {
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
    let Spend, Wallet, ledgerCall, wallet;
    const COST = 0.05 + 0.0025; // 10,000 tokens in, 100 out
    const message = (usage = { input_tokens: 10000, output_tokens: 100 }) => ({ stop_reason: 'end_turn', content: [{ type: 'text', text: 'Fine.' }], usage });
    const params = { model: MODEL, max_tokens: 4096, system: 'x'.repeat(30000), tools: [], messages: [] };
    const log = () => db('voice_command_log').where({ lane: 'glasses_full_bar' }).orderBy('created_at');
    const spent = (usd) => db('voice_command_log').insert({ lane: 'another_glasses_lane', model: 'x', month: require('../utils/datetime-et').etDateString(new Date()).slice(0, 7), reserved_usd: usd, spent_usd: usd });
    const inWallet = (work) => Wallet.within(wallet, async () => { expect(await Spend.openWallet(wallet, null)).toBe(true); return work(); });
    beforeEach(() => {
      Spend = require('../services/intelligence-bar/voice-spend');
      Wallet = require('../services/intelligence-bar/spoken-wallet');
      ({ ledgerCall } = require('../services/llm-dispatch-metrics'));
      wallet = { lane: 'glasses_full_bar', keepUsd: 2 };
    });

    test('a round reserves the most it can cost, at the cache-write price, before it starts, and is settled after', async () => {
      let during;
      await inWallet(() => Spend.payForRound(params, async () => { during = (await log())[1]; return message(); }));
      expect(during.spent_usd).toBeNull();
      expect(Number(during.reserved_usd)).toBeCloseTo((11004 * 10 + 4096 * 25) / 1e6, 3);
      expect(Number((await log())[1].spent_usd)).toBeCloseTo(COST, 5);
    });

    test('an unknown cost keeps the reserve; a call the provider refused costs nothing', async () => {
      await inWallet(async () => {
        await Spend.payForRound(params, async () => message(null));
        await expect(Spend.payForRound(params, async () => { throw new Error('timeout'); })).rejects.toThrow('timeout');
        await expect(Spend.payForRound(params, async () => { throw Object.assign(new Error('busy'), { status: 529 }); })).rejects.toThrow('busy');
      });
      const [, silent, lost, refused] = await log();
      expect(silent.spent_usd).toBe(silent.reserved_usd);
      expect(lost.spent_usd).toBeNull(); // the sum counts what was reserved
      expect(Number(refused.spent_usd)).toBe(0);
    });

    test('the last $2 stay free: no new answer starts, and a running one stops before the round it cannot pay', async () => {
      const call = jest.fn(async () => message());
      await inWallet(async () => {
        await Spend.payForRound(params, call);
        await spent(21.8);
        await expect(Spend.payForRound(params, call)).rejects.toMatchObject({ code: 'SPOKEN_LIMIT' });
      });
      expect(call).toHaveBeenCalledTimes(1);
      expect(wallet.refused).toBe('limit');
      const next = { lane: 'glasses_full_bar', keepUsd: 2 };
      expect(await Spend.openWallet(next, null)).toBe(false);
      expect(next).toMatchObject({ refused: 'limit' });
      const { tagModelCallError, isModelCallError } = require('../services/intelligence-bar/model-failure');
      expect(isModelCallError(tagModelCallError(Object.assign(new Error('x'), { code: 'SPOKEN_LIMIT' })))).toBe(false); // no "AI is down" bell
    });

    test('calls that its tools make are counted, a fifth is not made, and the rounds of the bar are not counted twice', async () => {
      const provider = jest.fn(async () => message());
      const call = (options) => ledgerCall('anthropic', MODEL, provider, options);
      await inWallet(async () => {
        await call({ laneId: 'ib_admin' });
        await call();
        provider.mockResolvedValueOnce(message(null));
        await call();
        provider.mockRejectedValueOnce(new Error('lost'));
        await expect(call()).rejects.toThrow('lost');
        await call();
        await expect(call()).rejects.toMatchObject({ code: 'SPOKEN_TOOL_CALLS_USED' });
        await call({ laneId: 'ib_admin' });
      });
      await Spend.closeWallet(wallet);
      expect(provider).toHaveBeenCalledTimes(6);
      const [tools, ...others] = await log();
      expect(others).toEqual([]);
      expect(Number(tools.spent_usd)).toBeCloseTo(2 * COST + 2 * 0.25, 5);
    });

    test('outside a spoken command nothing is reserved, counted or stopped', async () => {
      await spent(25);
      const provider = jest.fn(async () => message());
      await Spend.payForRound(params, provider);
      for (let i = 0; i < 6; i += 1) await ledgerCall('anthropic', MODEL, provider);
      expect(provider).toHaveBeenCalledTimes(7);
      expect(await log()).toEqual([]);
    });
  });
});
