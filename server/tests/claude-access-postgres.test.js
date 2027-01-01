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
  const addKey = async (name) => (await send('POST', '/api/admin/claude-access/keys', staff(), { name })).body;
  const makeKey = async () => (await addKey('Test place')).key;
  const keysNow = async () => (await send('GET', '/api/admin/claude-access', staff())).body.keys;
  const works = async (token) => (await rpc(token, 'ping')).status;
  const addAskingKey = async (name) => (await send('POST', '/api/admin/claude-access/asking-keys', staff(), { name })).body;
  // The same key as one made while keys still ended, a minute after its own end.
  const pastItsEnd = (key, over = {}) => jwt.sign({ ...jwt.decode(key), iat: Math.floor(Date.now() / 1000) - 86400, exp: Math.floor(Date.now() / 1000) - 60, ...over }, process.env.JWT_SECRET);

  beforeAll(async () => {
    Object.assign(process.env, { NODE_ENV: 'test', JWT_SECRET: crypto.randomBytes(32).toString('hex'), GATE_MCP_ADMIN_READ: 'true', GATE_IB_PLATFORM: 'true', GATE_IB_GENERAL_READ: 'true', GATE_IB_REFUND_PAYMENT: 'true', GATE_IB_SOCIAL_POST: 'true',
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
    await db('claude_access_keys').where({ technician_id: owner }).del();
    await db('technicians').where({ id: owner }).update({ auth_token_version: 1, employment_status: 'active', role: 'admin', must_change_password: false });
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
    for (const [method, path] of [['GET', ''], ['POST', '/keys'], ['PUT', ''], ['POST', `/keys/${owner}/renew`], ['DELETE', `/keys/${owner}`]]) {
      expect((await send(method, `/api/admin/claude-access${path}`, staff(other), method === 'PUT' ? { on: true } : undefined)).status).toBe(403);
    }
  });

  test('a key opens the look-ups and nothing that changes a record, and is no staff sign-in', async () => {
    const key = await makeKey();
    const names = await tools(key);
    expect(names).toEqual(expect.arrayContaining(['query_customers', 'search_staff_documents', 'get_truck_status', 'read_admin_data', 'get_pnl']));
    const asks = ['find_changes', 'suggest_change', 'promise_check', 'answer_check', 'list_checks', 'save_note', 'find_notes', 'list_fixes', 'suggest_fix', 'fix_shipped', 'start_job'];
    const own = ['look_up', 'report_missing_fact', 'proof_count'];
    expect(names).toEqual(expect.arrayContaining(own));
    expect((await lookUp(key, 'look_up', { question: 'what is the VIN of the truck' })).data.look_ups.map(({ tool }) => tool)).toContain('get_equipment');
    expect(names.filter((name) => ![...asks, ...own].includes(name) && (ActionRegistry.actions.get(name).kind !== 'read' || ActionRegistry.actions.get(name).approval !== null))).toEqual([]);
    expect(await lookUp(key, 'refund_payment', { payment_id: 'x' })).toEqual({ error: 'unknown tool: refund_payment' });
    expect((await send('GET', '/api/admin/claude-access', key)).status).toBe(401);
  });

  test('a connection that is off closes its tools, its changes and nothing else, and saving areas leaves it off', async () => {
    const key = await makeKey();
    const { connections } = (await send('PUT', '/api/admin/claude-access', staff(), { connectionsOff: ['stripe', 'linkedin'] })).body;
    expect(connections.filter((one) => !one.on).map((one) => one.label)).toEqual(['LinkedIn', 'Stripe']);
    await send('PUT', '/api/admin/claude-access', staff(), { areasOff: [] });
    const names = await tools(key);
    expect(names).not.toContain('get_stripe_balance');
    expect(names).toEqual(expect.arrayContaining(['query_customers', 'get_railway_status']));
    expect((await rpc(key, 'tools/call', { name: 'get_stripe_balance', arguments: {} })).body.result?.content?.[0]?.text || '').not.toContain('available');
    const ask = (change, input) => lookUp(key, 'suggest_change', { change, input, why: 'Synthetic check' });
    expect(await ask('refund_payment', {})).toEqual({ error: 'Stripe is off for Claude in Settings > Access.', code: 'area_off' });
    expect((await ask('post_to_social', { text: 'Synthetic', places: ['linkedin'] })).error).toBe('LinkedIn is off for Claude in Settings > Access.');
    expect((await ask('post_to_social', { text: 'Synthetic', places: ['facebook'] })).code).not.toBe('area_off');
    await send('PUT', '/api/admin/claude-access', staff(), { connectionsOff: [] });
    expect(await tools(key)).toContain('get_stripe_balance');
  });

  test('a claude key cannot turn itself back on or change its areas', async () => {
    const key = await makeKey();
    expect((await send('PUT', '/api/admin/claude-access', key, { on: true, areasOff: [] })).status).toBe(401);
  });

  test('the switch, a password change and a leaver each stop every key at once', async () => {
    const pair = [await addKey('Default'), await addKey('Website')].map((made) => made.key);
    const all = () => Promise.all(pair.map(works));
    expect(await all()).toEqual([200, 200]);
    await send('PUT', '/api/admin/claude-access', staff(), { on: false });
    expect(await all()).toEqual([401, 401]);
    await send('PUT', '/api/admin/claude-access', staff(), { on: true });
    expect(await all()).toEqual([200, 200]);
    await db('technicians').where({ id: owner }).update({ auth_token_version: 2 });
    expect(await all()).toEqual([401, 401]);
    await db('technicians').where({ id: owner }).update({ auth_token_version: 1, employment_status: 'inactive' });
    expect(await all()).toEqual([401, 401]);
  });

  test('renewing or deleting one key stops that key and leaves the other working', async () => {
    const first = await addKey('Default');
    const second = await addKey('Website');
    const { id } = first.access.keys[0];
    const renewed = (await send('POST', `/api/admin/claude-access/keys/${id}/renew`, staff())).body;
    expect(await Promise.all([first.key, renewed.key, second.key].map(works))).toEqual([401, 200, 200]);
    expect((await keysNow()).map((key) => key.name)).toEqual(['Default', 'Website']);
    await send('DELETE', `/api/admin/claude-access/keys/${id}`, staff());
    expect(await Promise.all([renewed.key, second.key].map(works))).toEqual([401, 200]);
    expect((await keysNow()).map((key) => key.name)).toEqual(['Website']);
    expect((await send('POST', `/api/admin/claude-access/keys/${id}/renew`, staff())).status).toBe(404);
  });

  test('a name is used once, whatever its capitals, and the key that has it keeps working', async () => {
    const { key } = await addKey('Default');
    expect((await send('POST', '/api/admin/claude-access/keys', staff(), { name: ' default ' })).status).toBe(409);
    expect(await works(key)).toBe(200);
    for (const name of ['', '   ', 'x'.repeat(41), 7, 'a\u0000b']) expect((await send('POST', '/api/admin/claude-access/keys', staff(), { name })).status).toBe(400);
  });

  test('the key in use before keys had names still works, and a renewal ends it for good', async () => {
    const migration = require('../models/migrations/20261230070000_claude_access_keys');
    const { key } = await addKey('Before');
    const held = await db('claude_access_keys').where({ technician_id: owner }).first();
    await db('claude_access').where({ technician_id: owner }).update({ key_id: held.key_id, key_expires_at: held.key_expires_at });
    const undo = new Error('undo');
    await expect(db.transaction(async (trx) => {
      await migration.down(trx);
      await migration.up(trx);
      expect(await trx('claude_access_keys').where({ technician_id: owner }).select('name', 'key_id')).toEqual([{ name: 'waves-portal-and-astro', key_id: held.key_id }]);
      throw undo;
    })).rejects.toBe(undo);
    await send('POST', `/api/admin/claude-access/keys/${held.id}/renew`, staff());
    expect(await works(key)).toBe(401);
    expect((await db('claude_access').where({ technician_id: owner }).first()).key_id).toBeNull();
  });

  test('new and renewed keys of both kinds have no end date, in the key and on the card', async () => {
    const made = [await addKey('Full'), await addAskingKey('Asks')];
    const [asks, full] = await keysNow();
    const again = [(await send('POST', `/api/admin/claude-access/keys/${full.id}/renew`, staff())).body, (await send('POST', `/api/admin/claude-access/asking-keys/${asks.id}/renew`, staff())).body];
    for (const { key, access } of [...made, ...again]) {
      expect(jwt.decode(key)).not.toHaveProperty('exp');
      expect(access.keys.map((one) => one.endsAt)).toEqual(access.keys.map(() => null));
    }
    expect(await Promise.all(again.map(({ key }) => works(key)))).toEqual([200, 200]);
  });

  test('a key made with a 30-day end works past it while its row has no end date, full or cards-only', async () => {
    const old = [await addKey('Full'), await addAskingKey('Asks')].map(({ key }) => pastItsEnd(key));
    expect(await Promise.all(old.map(works))).toEqual([200, 200]);
    expect(await tools(old[1])).not.toContain('promise_check');
  });

  test('past its own end, the row decides: an end date, another key or no row refuses it', async () => {
    const { key } = await addKey('Full');
    const old = pastItsEnd(key);
    expect(await works(pastItsEnd(key, { jti: crypto.randomUUID() }))).toBe(401);
    for (const days of [1, -1]) {
      await db('claude_access_keys').where({ technician_id: owner }).update({ key_expires_at: new Date(Date.now() + days * 86400000) });
      expect(await works(old)).toBe(401);
    }
    await db('claude_access_keys').where({ technician_id: owner }).del();
    expect(await works(old)).toBe(401);
  });

  test('every other token keeps its own end, even with a row that has none', async () => {
    const { key } = await addKey('Full');
    expect(await works(pastItsEnd(key))).toBe(200);
    for (const over of [{ access: undefined }, { access: undefined, type: 'mcp_cards' }, { access: 'other' }, { type: 'access' }]) expect(await works(pastItsEnd(key, over))).toBe(401);
    expect(await works(jwt.sign({ ...jwt.decode(pastItsEnd(key)) }, 'not-the-secret'))).toBe(401);
    expect((await send('GET', '/api/admin/claude-access', staff(owner, { iat: 1 }))).status).toBe(401);
  });

  // Each on a key with no end and on one past the end it was made with.
  const account = (change) => () => db('technicians').where({ id: owner }).update(change);
  test.each([
    ['deleting it', (id) => send('DELETE', `/api/admin/claude-access/keys/${id}`, staff())],
    ['renewing it', (id) => send('POST', `/api/admin/claude-access/keys/${id}/renew`, staff())],
    ['turning access off', () => send('PUT', '/api/admin/claude-access', staff(), { on: false })],
    ['a password change', account({ auth_token_version: 2 })],
    ['a deactivated account', account({ employment_status: 'inactive' })],
    ['a forced password change', account({ must_change_password: true })],
    ['losing the admin role', account({ role: 'technician' })],
    ['leaving the full-access list', () => { process.env.IB_FULL_ACCESS_EMAILS = 'someone-else@synthetic.test'; }],
    ['two-step sign-in it was not made with', async () => { process.env.GATE_ADMIN_MFA = 'true'; await account({ mfa_enabled_at: new Date() })(); }],
  ])('%s stops a key at once', async (_what, stop) => {
    const { key, access } = await addKey('Full');
    const both = [key, pastItsEnd(key)];
    const before = { ...process.env };
    expect(await Promise.all(both.map(works))).toEqual([200, 200]);
    try {
      await stop(access.keys[0].id);
      expect(await Promise.all(both.map(works))).toEqual([401, 401]);
    } finally {
      process.env = before;
      await account({ mfa_enabled_at: null })();
    }
  });

  test('the change clears the end date of a key that still works, and one that ran out stays dead', async () => {
    const migration = require('../models/migrations/20270101010000_claude_keys_no_end_date');
    const live = pastItsEnd((await addKey('Live')).key);
    const dead = pastItsEnd((await addKey('Dead')).key);
    const end = (name, days) => db('claude_access_keys').where({ technician_id: owner, name }).update({ key_expires_at: new Date(Date.now() + days * 86400000) });
    await end('Live', 20);
    await end('Dead', -1);
    await migration.up(db);
    await migration.up(db);
    expect((await keysNow()).map(({ name, endsAt }) => [name, endsAt === null])).toEqual([['Dead', false], ['Live', true]]);
    expect(await Promise.all([live, dead].map(works))).toEqual([200, 401]);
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
    expect((await send('PUT', '/api/admin/claude-access', staff(), { connectionsOff: ['money'] })).status).toBe(400);
    expect((await send('PUT', '/api/admin/claude-access', staff(), { on: 'yes' })).status).toBe(400);
  });
});
