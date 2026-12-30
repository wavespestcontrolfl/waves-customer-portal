/** The owner's Claude key end to end: Settings > Access makes it, /api/mcp-admin honours it (services/claude-access.js).
 * Real Postgres, real staff login, real look-up registry. Needs DATABASE_URL. Made-up people only. */
const crypto = require('crypto');
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const SKIP = !process.env.DATABASE_URL;
const suite = SKIP ? describe.skip : describe;

suite('the Claude key', () => {
  const originalEnv = { ...process.env };
  const owner = crypto.randomUUID();
  const other = crypto.randomUUID();
  let db; let jwt; let server; let origin; let ActionRegistry;
  const staff = (id = owner, over = {}) => jwt.sign({ type: 'access', tokenVersion: 1, technicianId: id, role: 'admin', jti: crypto.randomUUID(), ...over }, process.env.JWT_SECRET, { expiresIn: '1h' });
  const send = async (method, path, token, body) => {
    const response = await fetch(`${origin}${path}`, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: response.status, body: await response.json().catch(() => null) };
  };
  const rpc = (token, method, params) => send('POST', '/api/mcp-admin', token, { jsonrpc: '2.0', id: 1, method, params });
  const tools = async (token) => (await rpc(token, 'tools/list')).body.result.tools.map((tool) => tool.name);
  const lookUp = async (token, name, args = {}) => JSON.parse((await rpc(token, 'tools/call', { name, arguments: args })).body.result.content[0].text);
  const makeKey = async () => (await send('POST', '/api/admin/claude-access/key', staff())).body.key;

  beforeAll(async () => {
    Object.assign(process.env, { NODE_ENV: 'test', JWT_SECRET: crypto.randomBytes(32).toString('hex'), GATE_MCP_ADMIN_READ: 'true', GATE_IB_PLATFORM: 'true', GATE_IB_GENERAL_READ: 'true',
      IB_FULL_ACCESS_EMAILS: `owner-${owner.slice(0, 8)}@synthetic.test` });
    db = require('../models/db');
    jwt = require('jsonwebtoken');
    ActionRegistry = require('../services/intelligence-bar/action-registry');
    await db('technicians').insert([
      { id: owner, name: 'Synthetic owner', email: process.env.IB_FULL_ACCESS_EMAILS, role: 'admin', active: true, auth_token_version: 1 },
      { id: other, name: 'Synthetic office', email: `office-${other.slice(0, 8)}@synthetic.test`, role: 'admin', active: true, auth_token_version: 1 },
    ]);
    const express = require('express');
    const app = express();
    const mcpAdmin = require('../routes/mcp-admin');
    app.use('/api/mcp-admin', ...mcpAdmin.mcpAdminPreParsers);
    app.use(express.json());
    app.use('/api/mcp-admin', mcpAdmin);
    app.use('/api/admin/claude-access', require('../routes/admin-claude-access'));
    server = await new Promise((resolve) => { const running = app.listen(0, '127.0.0.1', () => resolve(running)); });
    origin = `http://127.0.0.1:${server.address().port}`;
  }, 60000);
  beforeEach(async () => {
    await db('claude_access').where({ technician_id: owner }).del();
    await db('technicians').where({ id: owner }).update({ auth_token_version: 1, employment_status: 'active' });
  });
  afterEach(() => jest.restoreAllMocks());
  afterAll(async () => {
    if (server) await new Promise((resolve) => { server.close(resolve); });
    if (db) {
      await db('audit_log').where({ actor_id: owner }).del().catch(() => {});
      await db('technicians').whereIn('id', [owner, other]).del();
      await db.destroy();
    }
    process.env = originalEnv;
  });

  test('only the owner may see or make a key', async () => {
    for (const [method, path] of [['GET', ''], ['POST', '/key'], ['PUT', ''], ['DELETE', '/key']]) {
      expect((await send(method, `/api/admin/claude-access${path}`, staff(other), method === 'PUT' ? { on: true } : undefined)).status).toBe(403);
    }
  });

  test('a key opens the look-ups and nothing that changes a record, and is no staff sign-in', async () => {
    const key = await makeKey();
    const names = await tools(key);
    expect(names).toEqual(expect.arrayContaining(['query_customers', 'search_staff_documents', 'get_truck_status', 'read_admin_data', 'get_pnl']));
    const asks = ['find_changes', 'suggest_change', 'promise_check', 'answer_check', 'list_checks'];
    expect(names.filter((name) => !asks.includes(name) && (ActionRegistry.actions.get(name).kind !== 'read' || ActionRegistry.actions.get(name).approval !== null))).toEqual([]);
    expect(await lookUp(key, 'refund_payment', { payment_id: 'x' })).toEqual({ error: 'unknown tool: refund_payment' });
    expect((await send('GET', '/api/admin/claude-access', key)).status).toBe(401);
  });

  test('a claude key cannot turn itself back on or change its areas', async () => {
    const key = await makeKey();
    expect((await send('PUT', '/api/admin/claude-access', key, { on: true, areasOff: [] })).status).toBe(401);
  });

  test('the switch, a renewal, a delete, a password change and a leaver each stop the key at once', async () => {
    let key = await makeKey();
    const works = async (token) => (await rpc(token, 'ping')).status;
    expect(await works(key)).toBe(200);
    await send('PUT', '/api/admin/claude-access', staff(), { on: false });
    expect(await works(key)).toBe(401);
    await send('PUT', '/api/admin/claude-access', staff(), { on: true });
    expect(await works(key)).toBe(200);
    const renewed = await makeKey();
    expect([await works(key), await works(renewed)]).toEqual([401, 200]);
    await send('DELETE', '/api/admin/claude-access/key', staff());
    expect(await works(renewed)).toBe(401);
    key = await makeKey();
    await db('technicians').where({ id: owner }).update({ auth_token_version: 2 });
    expect(await works(key)).toBe(401);
    await db('technicians').where({ id: owner }).update({ auth_token_version: 1, employment_status: 'inactive' });
    expect(await works(key)).toBe(401);
  });

  test('a key past its end date is refused by its row too', async () => {
    const key = await makeKey();
    await db('claude_access').where({ technician_id: owner }).update({ key_expires_at: new Date(Date.now() - 1000) });
    expect((await rpc(key, 'ping')).status).toBe(401);
    expect((await send('GET', '/api/admin/claude-access', staff())).body.key).toBeNull();
  });

  test('an area that is off is closed through every look-up and screen, and stays off for a new key', async () => {
    await send('PUT', '/api/admin/claude-access', staff(), { areasOff: ['money'] });
    const key = await makeKey();
    const names = await tools(key);
    expect(names).toEqual(expect.arrayContaining(['search_staff_documents', 'read_admin_data']));
    for (const name of ['get_pnl', 'query_customers', 'get_invoice_detail', 'get_customer_detail', 'needs_me']) expect(names).not.toContain(name);
    const ran = jest.spyOn(ActionRegistry, 'execute').mockResolvedValue({ ok: true });
    expect(await lookUp(key, 'read_admin_data', { endpoint: '/admin/payers' })).toEqual({ error: 'Money is off for Claude in Settings > Access.', code: 'area_off' });
    expect(await lookUp(key, 'get_pnl')).toEqual({ error: 'unknown tool: get_pnl' });
    expect(ran).not.toHaveBeenCalled();
    expect(await lookUp(key, 'read_admin_data', { endpoint: '/admin/timetracking/daily' })).toMatchObject({ data: { ok: true } });
  });

  test('an answer keeps the business facts and loses passwords, keys, card and bank numbers', async () => {
    const key = await makeKey();
    jest.spyOn(ActionRegistry, 'execute').mockResolvedValue({
      name: 'Pat Example', phone: '9415550100', balance: 130.5, password: 'hunter22', api_key: 'abc123', access_token: 'tok_1', bank_account_number: '000123456789',
      routing_number: '063100277', note: 'card 4242 4242 4242 4242 on file', customer_id: owner, bank_name: 'Synthetic Bank', bank_last_four: '6789', card_last4: '4242',
      calls: [{ words: 'routing number is 063100277, account number 000123456789, social 123-45-6789, gate code 4821, call 941-555-0100' }],
    });
    const { data } = await lookUp(key, 'get_pnl');
    expect(data).toMatchObject({ name: 'Pat Example', phone: '9415550100', balance: 130.5, customer_id: owner, bank_name: 'Synthetic Bank', bank_last_four: '6789', card_last4: '4242' });
    expect(data.calls[0].words).toMatch(/gate code 4821, call 941-555-0100$/);
    expect(JSON.stringify(data)).not.toMatch(/hunter22|abc123|tok_1|000123456789|063100277|123-45-6789|4242 4242 4242/);
  });

  test('a calendar day leaves as that day, and a time keeps its time', async () => {
    const key = await makeKey();
    const customer = crypto.randomUUID();
    await db('customers').insert({ id: customer, first_name: 'Synthetic', last_name: `Day${customer.slice(0, 8)}`, phone: '+19415550199', member_since: '2026-10-31' });
    try {
      const { data } = await lookUp(key, 'get_customer_detail', { customer_id: customer });
      expect(data.profile.member_since).toBe('2026-10-31');
    } finally {
      await db('customers').where({ id: customer }).del();
    }
    const midnight = new Date('2026-10-31T00:00:00.000Z');
    jest.spyOn(ActionRegistry, 'execute').mockResolvedValue({ visits: [{ date: midnight, scheduled_for: midnight, completed_at: new Date('2026-10-31T14:05:09.120Z') }] });
    expect((await lookUp(key, 'get_pnl')).data.visits).toEqual([{ date: '2026-10-31', scheduled_for: '2026-10-31T00:00:00.000Z', completed_at: '2026-10-31T14:05:09.120Z' }]);
  });

  test('refuses an area that does not exist', async () => {
    expect((await send('PUT', '/api/admin/claude-access', staff(), { areasOff: ['everything'] })).status).toBe(400);
    expect((await send('PUT', '/api/admin/claude-access', staff(), { on: 'yes' })).status).toBe(400);
  });
});
