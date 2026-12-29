/** The admin screens the owner's Claude key may change (services/claude-screen-changes.js, scripts/build-claude-open-writes.js). */
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/audit-log', () => ({ recordAuditEvent: jest.fn(async () => ({ id: 1 })) }));

const { buildOpenWrites } = require('../../scripts/build-claude-open-writes');
const { recordAuditEvent } = require('../services/audit-log');
const { TOOLS, closed } = require('../services/claude-screen-changes');
const listed = require('../services/intelligence-bar/claude-open-writes.json');

const [find, make] = TOOLS.map((tool) => tool.run);
const actor = { id: 'owner', areasOff: [], authorization: () => 'Bearer secret-session' };
const add = (more = {}) => make(actor, { method: 'POST', endpoint: '/admin/equipment/equipment', body: { name: 'Sprayer' }, why: 'Add the sprayer', ...more });
const answers = (status, body) => { global.fetch = jest.fn(async () => ({ status, ok: status < 300, text: async () => (typeof body === 'string' ? body : JSON.stringify(body)) })); };
const realFetch = global.fetch;
beforeEach(() => { recordAuditEvent.mockReset().mockResolvedValue({ id: 1 }); answers(201, { equipment: { id: 'e1' } }); });
afterAll(() => { global.fetch = realFetch; });

test('every listed change still exists. If this fails: npm run claude:open-writes, and commit the result', () => {
  const now = new Set(buildOpenWrites().map((row) => `${row.method} ${row.endpoint}`));
  expect(listed.map((row) => `${row.method} ${row.endpoint}`).filter((key) => !now.has(key))).toEqual([]);
}, 60000);

test('nothing on the list can sign in, hold a password or a key, flip a gate, confirm a card or change Claude\'s own access', () => {
  expect(listed.length).toBeGreaterThan(900);
  expect(listed.filter((row) => closed(row.endpoint))).toEqual([]);
  for (const path of ['/admin/claude-access', '/admin/Claude-Access/key', '/admin/glasses/passes', '/admin/auth/register', '/admin/credentials/:id', '/admin/settings/gates/:name/commit',
    '/admin/feature-flags/toggle', '/admin/intelligence-bar/confirm-action', '/admin/inventory/vendors/:id/reveal-password', '/admin/../stripe', '/stripe/webhook', '/admin/x/%2e%2e']) {
    expect(closed(path)).toBeTruthy();
  }
});

test('equipment, vehicles and products are on it, with their field names', () => {
  const fields = (method, endpoint) => listed.find((row) => row.method === method && row.endpoint === endpoint)?.fields;
  expect(fields('PUT', '/admin/equipment/equipment/:id')).toEqual(expect.arrayContaining(['name', 'status', 'assigned_vehicle_id']));
  expect(fields('PUT', '/admin/inventory/:id')).toEqual(expect.arrayContaining(['displayName', 'epaRegNumber']));
  expect(fields('PUT', '/admin/vehicles/:technicianId')).toContain('vehicle_name');
  expect(find(actor, { words: 'add equipment' }).changes.map((row) => row.endpoint)).toContain('/admin/equipment/equipment');
  expect(find({ ...actor, areasOff: ['equipment'] }, { words: 'equipment' }).changes.filter((row) => row.endpoint.includes('equipment'))).toEqual([]);
});

test('a save the server answered, a refusal and an answer that never came are three different things', async () => {
  expect(await add()).toEqual({ changed: true, answer: { equipment: { id: 'e1' } } });
  answers(409, { error: 'Taken. Bearer secret-session' });
  expect(await add()).toEqual({ error: expect.stringContaining('Taken.'), code: 'screen_refused' });
  expect(JSON.stringify(await add())).not.toContain('secret-session');
  for (const broken of [() => answers(500, 'oops'), () => { global.fetch = jest.fn(async () => { throw new Error('reset'); }); }]) {
    broken();
    expect(await add()).toMatchObject({ changed: 'unknown', next: expect.stringContaining('Do not send it again') });
  }
  expect(recordAuditEvent.mock.calls.at(-1)[0].metadata).toMatchObject({ status: null, outcome: 'unknown' });
});

test.each([[{ success: false, error: 'Voice gate is disabled' }], [{ ok: false }], [{ applied: false }], [{ saved: true, sent: false }], [{ error: 'Not now' }]])('a 200 that says no (%j) is never called done', async (body) => {
  answers(200, body);
  expect(await add()).toMatchObject({ changed: 'unknown', answer: body, next: expect.stringContaining('did not happen') });
  expect(recordAuditEvent.mock.calls.at(-1)[0].metadata.outcome).toBe('unknown');
});

test('what a screen takes from its address is listed and sent', async () => {
  const [rule] = find(actor, { words: 'product mix rules' }).changes.filter((row) => row.method === 'DELETE');
  expect(rule).toMatchObject({ endpoint: '/admin/product-mix-rules/:id', query: ['version'] });
  expect(listed.find((row) => row.method === 'DELETE' && row.endpoint === '/admin/tech-out/:technicianId').query).toContain('date');
  await make(actor, { method: 'DELETE', endpoint: rule.endpoint, params: { id: '7' }, query: { version: '3' }, why: 'x' });
  expect(global.fetch.mock.calls[0][0]).toMatch(/\/api\/admin\/product-mix-rules\/7\?version=3$/);
  expect(await make(actor, { method: 'DELETE', endpoint: rule.endpoint, params: { id: '7' }, query: { version: {} }, why: 'x' })).toMatchObject({ code: 'invalid_input' });
});

test('a change that cannot be written down first is never sent, and one refused before that leaves no row', async () => {
  recordAuditEvent.mockRejectedValue(new Error('down'));
  expect((await add()).code).toBe('not_recorded');
  recordAuditEvent.mockClear();
  for (const bad of [{ why: ' ' }, { body: [] }, { params: { id: 'x' } }, { method: 'PATCH' }]) expect(await add(bad)).toHaveProperty('error');
  const id = (value) => make(actor, { method: 'POST', endpoint: '/admin/inventory/approvals/:id/approve', params: { id: value }, why: 'x' });
  for (const value of ['../../auth', 'a/b', 'password', '..']) expect((await id(value)).code).toBe('invalid_input');
  expect(recordAuditEvent).not.toHaveBeenCalled();
  expect(global.fetch).not.toHaveBeenCalled();
});
