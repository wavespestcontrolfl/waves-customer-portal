/** The admin screens the owner's Claude key may change (services/claude-screen-changes.js, scripts/build-claude-open-writes.js). */
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/audit-log', () => ({ recordAuditEvent: jest.fn(async () => ({ id: 1 })) }));

const { buildOpenWrites } = require('../../scripts/build-claude-open-writes');
const { recordAuditEvent } = require('../services/audit-log');
const { TOOLS, closed, ownerOnly } = require('../services/claude-screen-changes');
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
    '/admin/feature-flags/toggle', '/admin/intelligence-bar/confirm-action', '/admin/inventory/vendors/:id/reveal-password',
    '/admin/agents/checks/:id/answer', '/admin/agents/done/:id/undo', '/admin/agents/saved-answers/:id', '/admin/intelligence-bar/waiting/different', '/admin/intelligence-bar/waiting/edit', '/admin/../stripe', '/stripe/webhook', '/admin/x/%2e%2e']) {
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

test('only the owner says he read a promise or starts a job again: those taps are never open to Claude', () => {
  expect(closed('/admin/agents/checks/7f1d/done')).toBe('own_taps');
  expect(closed('/admin/agents/checks/7f1d/retry')).toBe('own_taps');
  expect(listed.filter((one) => one.endpoint.startsWith('/admin/agents/checks/'))).toEqual([]);
});

test('a blocked time and a hand-typed trip list the names their save reads, and so do the three steps of a bid draft', () => {
  const row = (key) => listed.find((one) => `${one.method} ${one.endpoint}` === key);
  const source = (file) => require('fs').readFileSync(require.resolve(file), 'utf8');
  const block = [...source('../routes/admin-schedule-blocks').matchAll(/req\.body\?\.(\w+)/g)].map((match) => match[1]).sort();
  expect(row('PUT /admin/schedule/blocks/:id').fields).toEqual(block);
  expect(row('POST /admin/schedule/blocks').fields).toEqual(block);
  const trip = source('../services/tax-trips').match(/function tripRow\(\{([^}]*)\}/)[1].split(',').map((name) => name.trim()).sort();
  expect(row('PATCH /admin/tax/mileage/:id').fields).toEqual(trip);
  expect(row('PUT /admin/agents/subscriptions/:id').fields).toEqual([...new Set([...source('../services/ai-subscriptions').matchAll(/body\?\.(\w+)/g)].map((match) => match[1]))].sort());
  const bid = source('../routes/admin-bid-desk');
  const asked = (schema) => [...bid.match(new RegExp(`const ${schema} = Joi\\.object\\(\\{([\\s\\S]*?)\\}\\)\\.unknown`))[1].matchAll(/(\w+): Joi/g)].map((match) => match[1]).sort();
  expect(row('POST /admin/bid-desk/:id/draft').fields).toEqual(asked('startDraftSchema'));
  expect(row('PATCH /admin/bid-desk/:id/draft/answer').fields).toEqual(asked('answerSchema'));
  expect(row('POST /admin/bid-desk/:id/draft/approve').fields).toEqual(asked('approveSchema'));
});

test('of the screens that take a file, only a bid draft is open, and starting one sends just the ids of files on the bid', async () => {
  for (const shut of ['/admin/invoices/:id/attachments', '/admin/job-expenses/receipt-upload', '/admin/timetracking/documents/upload', '/admin/estimates/:id/walkthrough-photos']) {
    expect(await make(actor, { method: 'POST', endpoint: shut, params: shut.includes(':id') ? { id: 'x1' } : {}, body: {}, why: 'x' })).toMatchObject({ code: 'unknown_change' });
  }
  expect(global.fetch).not.toHaveBeenCalled();
  answers(202, { ok: true });
  expect(await make(actor, { method: 'POST', endpoint: '/admin/bid-desk/:id/draft', params: { id: 'b1' }, body: { attachment_ids: ['a1'] }, why: 'Draft this bid' })).toMatchObject({ changed: true });
  const [url, sent] = global.fetch.mock.calls[0];
  expect(url).toMatch(/\/api\/admin\/bid-desk\/b1\/draft$/);
  expect(JSON.parse(sent.body)).toEqual({ attachment_ids: ['a1'] });
});

test('a service entry can be fixed and removed, by the names its save reads', () => {
  const endpoint = '/admin/equipment-maintenance/:id/records/:recordId';
  const row = (method) => listed.find((one) => one.method === method && one.endpoint === endpoint);
  const service = require('fs').readFileSync(require.resolve('../services/equipment-maintenance'), 'utf8');
  const read = [...service.match(/const ENTRY_COLUMNS = \{([^}]*)\}/)[1].matchAll(/(\w+):/g)].map((match) => match[1]);
  expect(row('PUT').fields).toEqual([...read, 'performedAt'].sort());
  expect(row('DELETE')).toBeDefined();
  expect(buildOpenWrites().find((one) => one.method === 'PUT' && one.endpoint === endpoint)).toEqual(row('PUT'));
  expect(find(actor, { words: 'equipment maintenance records' }).changes.filter((one) => one.endpoint === endpoint).map((one) => one.method).sort()).toEqual(['DELETE', 'PUT']);
}, 60000);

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

test('staff sign-in, permission switches and vendor passwords stay with the owner', async () => {
  const staff = '/admin/timetracking/technicians';
  for (const [method, end] of [['PUT', 'google-signin'], ['PUT', 'voice-pin'], ['POST', 'hire/google']]) {
    expect(await make(actor, { method, endpoint: `${staff}/:id/${end}`, params: { id: 't1' }, body: {}, why: 'x' })).toMatchObject({ code: 'unknown_change' });
  }
  const refused = [
    ['POST', staff, 'email'], ['POST', staff, 'canMoveVisits'],
    ...['email', 'canManageBilling', 'canBuySupplies', 'canSomethingAddedLater'].map((field) => ['PUT', `${staff}/:id`, field]),
    ...['loginPassword', 'clearLoginPassword', 'login_password_encrypted'].map((field) => ['PUT', '/admin/inventory/vendors/:id', field]),
  ];
  for (const [method, endpoint, field] of refused) {
    const params = endpoint.endsWith(':id') ? { id: 't1' } : {};
    expect(await make(actor, { method, endpoint, params, body: { notes: 'ok', [field]: 'x' }, why: 'x' })).toMatchObject({ code: 'owner_only', error: expect.stringContaining(field) });
  }
  expect(recordAuditEvent).not.toHaveBeenCalled();
  expect(global.fetch).not.toHaveBeenCalled();
  expect(listed.filter((row) => ownerOnly(row.endpoint, row.fields).length)).toEqual([]);
});

test('the rest of those screens, a customer email included, still saves', async () => {
  answers(200, { success: true });
  for (const [endpoint, body] of [['/admin/timetracking/technicians/:id', { phone: '9415550100' }], ['/admin/inventory/vendors/:id', { notes: 'Net 30' }], ['/admin/customers/:id', { email: 'x' }]]) {
    expect(await make(actor, { method: 'PUT', endpoint, params: { id: 't1' }, body, why: 'x' })).toMatchObject({ changed: true });
  }
});

test.each(['suggest_change', 'make_change'])('%s cannot set a staff email through the named staff login change', async (name) => {
  const ActionRegistry = require('../services/intelligence-bar/action-registry');
  jest.spyOn(ActionRegistry, 'allowed').mockReturnValue(true);
  jest.spyOn(ActionRegistry, 'validateInput').mockReturnValue(null);
  const { toolsFor } = require('../services/claude-changes');
  const tool = toolsFor({ ...actor, asksFirst: name === 'suggest_change' }).find((one) => one.name === name);
  const input = { action: 'change_email', person: 'Dana', email: 'dana@example.com' };
  expect(await tool.run(actor, { change: 'staff_login', input, why: 'set dana@example.com' })).toMatchObject({ code: 'owner_only' });
  jest.restoreAllMocks();
});
