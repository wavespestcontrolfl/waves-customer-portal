/** Changes Claude asks for with the owner's key (services/claude-changes.js): the real key, card store, "Waiting for you"
 * list and confirm route on real Postgres. No model runs. Needs DATABASE_URL. Made-up people only. */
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
  const waiting = async (as = staff()) => (await send('GET', `${IB}/waiting`, as)).body.waiting;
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
    app.use(IB, require('../middleware/admin-auth').adminAuthenticate, require('../routes/admin-intelligence-bar'));
    server = await new Promise((resolve) => { const running = app.listen(0, '127.0.0.1', () => resolve(running)); });
    origin = `http://127.0.0.1:${server.address().port}`;
  }, 60000);
  beforeEach(async () => {
    delete process.env.IB_WRITES_DISABLED;
    await db('ib_pending_actions').where({ requested_by: owner }).del();
    await db('ib_tasks').where({ actor_id: owner }).del();
    await db('claude_access').where({ technician_id: owner }).del();
    await db('customers').where({ id: customer }).update({ city: 'Venice' });
    key = (await send('POST', '/api/admin/claude-access/key', staff())).body.key;
  });
  afterAll(async () => {
    if (server) await new Promise((resolve) => { server.close(resolve); });
    if (db) {
      await db('ib_pending_actions').where({ requested_by: owner }).del();
      await db('ib_tasks').where({ actor_id: owner }).del();
      await db('audit_log').where({ actor_id: owner }).del().catch(() => {});
      await db('customers').where({ id: customer }).del();
      await db('technicians').whereIn('id', [owner, other]).del();
      await db.destroy();
    }
    process.env = originalEnv;
  });

  test('changes nothing until the owner taps its card, then happens once', async () => {
    const asked = await rename();
    expect(asked.data).toMatchObject({ waiting_for_owner: true });
    expect(await cityNow()).toBe('Venice');
    const [item] = await waiting();
    expect(item).toMatchObject({ said: 'Fix the city for Test Customer', byClaude: true, tool: 'update_customer' });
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

  test('a card that ran out is made again for a day, then it is gone', async () => {
    await rename();
    const [item] = await waiting();
    await db('ib_pending_actions').where({ id: item.id }).update({ expires_at: new Date(Date.now() - 1000) });
    const again = await send('POST', `${IB}/show-again`, staff(), { pending_action_id: item.id });
    expect(again.status).toBe(200);
    expect((await confirm(again.body.pendingAction)).body).toMatchObject({ success: true });
    expect(await cityNow()).toBe('Nokomis');
    await rename('Osprey');
    await db('ib_tasks').where({ actor_id: owner }).update({ created_at: new Date(Date.now() - 25 * 3600 * 1000) });
    expect(await waiting()).toEqual([]);
  });

  test('"Make changes" off leaves the look-ups and takes the asking away', async () => {
    expect((await access({ changes: false })).body.changes).toBe(false);
    const names = (await rpc('tools/list')).tools.map((tool) => tool.name);
    expect(names).toContain('query_customers');
    expect(names).not.toContain('suggest_change');
    expect(await rename()).toEqual({ error: 'unknown tool: suggest_change' });
    expect((await rpc('initialize', {})).instructions).toContain('look-ups only');
    expect((await send('POST', '/api/admin/claude-access/key', staff())).body.access.changes).toBe(false);
    expect((await access({ changes: 'yes' })).status).toBe(400);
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
});
