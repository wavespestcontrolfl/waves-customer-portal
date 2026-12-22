// /api/admin/credentials: the expiry day count is Eastern calendar days, an edit never moves the slug
// (service reports and the public feed find a credential by it), and an archive can be undone.
const mockState = { rows: [], calls: [], logged: [] };

function mockQuery(table) {
  const call = { table, where: [], notNull: [], update: null, insert: null };
  mockState.calls.push(call);
  const matches = (row) => call.where.every((cond) => Object.entries(cond).every(([k, v]) => row[k] === v))
    && call.notNull.every((column) => row[column] != null);
  const query = {
    where(cond) { call.where.push(cond); return query; },
    whereNotNull(column) { call.notNull.push(column); return query; },
    orderBy() { return query; },
    update(values) { call.update = values; return query; },
    insert(values) {
      call.insert = values;
      if (table === 'activity_log') { mockState.logged.push(values); return Promise.resolve([]); }
      return query;
    },
    async returning() {
      if (call.insert) return [{ id: 'new-id', ...call.insert }];
      const hit = mockState.rows.filter(matches);
      hit.forEach((row) => Object.assign(row, call.update));
      return hit;
    },
    then(resolve, reject) { return Promise.resolve(mockState.rows).then(resolve, reject); },
  };
  return query;
}

jest.mock('../models/db', () => Object.assign(jest.fn((table) => mockQuery(table)), { fn: { now: () => 'NOW' } }));
jest.mock('../middleware/admin-auth', () => ({ adminAuthenticate: (req, res, next) => next(), requireAdmin: (req, res, next) => next() }));
jest.mock('../services/logger', () => ({ warn: jest.fn(), error: jest.fn(), info: jest.fn() }));

const router = require('../routes/admin-credentials');

async function call(method, path, { params = {}, body = {} } = {}) {
  const layer = router.stack.find((l) => l.route && l.route.path === path && l.route.methods[method]);
  const res = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(payload) { this.body = payload; return this; } };
  await layer.route.stack[layer.route.stack.length - 1].handle({ params, body, technicianId: 'admin-1' }, res, (err) => { throw err; });
  return res;
}

const row = (over = {}) => ({
  id: 'cred-1', slug: 'sample_pest_license', display_name: 'Sample pest license', credential_type: 'license',
  credential_number: 'TEST-100', status: 'active', is_public: true, expiration_date: null, archived_at: null, ...over,
});

beforeEach(() => { mockState.rows = []; mockState.calls = []; mockState.logged = []; });
afterEach(() => { jest.useRealTimers(); });

test('the list counts Eastern calendar days to the expiry day: 0 on the day itself, even after 8 PM Eastern', async () => {
  // 01:30 UTC on Dec 22 is 8:30 PM Eastern on Dec 21: instant math against a UTC-midnight date calls Dec 21 "expired".
  jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] }).setSystemTime(new Date('2026-12-22T01:30:00Z'));
  mockState.rows = [
    row({ id: 'today', expiration_date: '2026-12-21' }),
    row({ id: 'tomorrow', expiration_date: new Date('2026-12-22T00:00:00Z') }),
    row({ id: 'yesterday', expiration_date: '2026-12-20' }),
    row({ id: 'january', expiration_date: '2027-01-15' }),
    row({ id: 'undated' }),
  ];
  const res = await call('get', '/');
  const days = Object.fromEntries(res.body.credentials.map((c) => [c.id, c.daysUntilExpiration]));
  expect(days).toEqual({ today: 0, tomorrow: 1, yesterday: -1, january: 25, undated: null });
});

test('an edit never moves the slug: it is dropped from the update, and a slug-only edit changes nothing', async () => {
  mockState.rows = [row()];
  const res = await call('patch', '/:id', { params: { id: 'cred-1' }, body: { slug: 'renamed', displayName: 'Renamed license' } });
  expect(res.statusCode).toBe(200);
  expect(res.body.slug).toBe('sample_pest_license');
  const update = mockState.calls.find((c) => c.table === 'business_credentials' && c.update).update;
  expect(update).toEqual({ display_name: 'Renamed license', updated_at: 'NOW' });

  const slugOnly = await call('patch', '/:id', { params: { id: 'cred-1' }, body: { slug: 'renamed' } });
  expect(slugOnly.statusCode).toBe(400);
  expect(mockState.rows[0].slug).toBe('sample_pest_license');
});

test('restore clears the archive date of an archived credential and logs it', async () => {
  mockState.rows = [row({ archived_at: '2026-12-01T15:00:00Z' })];
  const res = await call('post', '/:id/restore', { params: { id: 'cred-1' } });
  expect(res.statusCode).toBe(200);
  expect(res.body.credential).toMatchObject({ id: 'cred-1', archivedAt: null });
  expect(mockState.rows[0].archived_at).toBeNull();
  expect(mockState.logged).toEqual([expect.objectContaining({ action: 'credential_restored', admin_user_id: 'admin-1' })]);
});

test('restore refuses a credential that is not archived', async () => {
  mockState.rows = [row()];
  const res = await call('post', '/:id/restore', { params: { id: 'cred-1' } });
  expect(res.statusCode).toBe(404);
  expect(res.body.error).toBe('Archived credential not found');
  expect(mockState.logged).toEqual([]);
});

test('a missing required field is named by its form label', async () => {
  const res = await call('post', '/', { body: { slug: 'sample', credentialType: 'license', credentialNumber: 'TEST-100' } });
  expect(res.statusCode).toBe(400);
  expect(res.body.error).toBe('Display name is required');
});
