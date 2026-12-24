jest.mock('../models/db', () => {
  const db = jest.fn();
  db.transaction = jest.fn();
  return db;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/notification-triggers', () => ({ listTriggers: jest.fn(() => []) }));
jest.mock('../services/push-notifications', () => ({
  status: jest.fn(() => ({ available: false, configured: false })),
  sendToAdminUser: jest.fn(),
}));
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (_req, _res, next) => next(),
  requireAdmin: (_req, _res, next) => next(),
  requireTechOrAdmin: (_req, _res, next) => next(),
  staffTokenVersionMatches: (token, tech) => (
    token?.type === 'access'
    && Number.isInteger(token.tokenVersion)
    && token.tokenVersion === Number(tech?.auth_token_version)
  ),
}));

const db = require('../models/db');
const { subscribe, unsubscribe } = require('../routes/admin-push')._handlers;
const pushService = require('../services/push-notifications');
const testPush = require('../routes/admin-push').stack
  .find((layer) => layer.route?.path === '/test').route.stack[0].handle;

function builder({ first, rows = [], returning = [], updateResult = 1 } = {}) {
  const query = {};
  for (const method of ['forUpdate', 'insert', 'orderBy', 'where', 'whereIn', 'whereNot', 'whereNotNull', 'whereRaw']) {
    query[method] = jest.fn(() => query);
  }
  query.first = jest.fn(async () => first);
  query.returning = jest.fn(async () => returning);
  query.update = jest.fn(async () => updateResult);
  query.then = (resolve, reject) => Promise.resolve(rows).then(resolve, reject);
  query.catch = (reject) => Promise.resolve(rows).catch(reject);
  return query;
}

function installTransaction(steps) {
  const remaining = [...steps];
  const trx = jest.fn((table) => {
    const step = remaining.shift();
    if (!step) throw new Error(`Unexpected transaction query: ${table}`);
    expect(table).toBe(step.table);
    return step.query;
  });
  db.transaction.mockImplementation(async (callback) => callback(trx));
  return { trx, remaining };
}

function request(tokenVersion = 7) {
  return {
    body: {
      subscription: { endpoint: 'https://push.example/device', keys: { auth: 'a' } },
      deviceInfo: 'Browser device',
    },
    headers: { 'user-agent': 'Test browser' },
    technicianId: 'tech-1',
    staffToken: { type: 'access', tokenVersion },
  };
}

function response() {
  return {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
}

describe('admin push staff-session binding', () => {
  beforeEach(() => jest.clearAllMocks());

  test('rejects a request whose staff version rotated after middleware auth', async () => {
    const technician = builder({
      first: {
        id: 'tech-1', active: true, role: 'admin', auth_token_version: 8,
        must_change_password: false,
      },
    });
    const tx = installTransaction([{ table: 'technicians', query: technician }]);
    const res = response();
    const next = jest.fn();

    await subscribe(request(7), res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(401);
    expect(res.body.code).toBe('TOKEN_REVOKED');
    expect(technician.forUpdate).toHaveBeenCalled();
    expect(tx.trx).toHaveBeenCalledTimes(1);
  });

  test('stores the current credential version on a new subscription and deactivates other staff sharing the endpoint', async () => {
    const technician = builder({
      first: {
        id: 'tech-1', active: true, role: 'technician', auth_token_version: 7,
        must_change_password: false,
      },
    });
    const otherUsers = builder({ updateResult: 1 });
    const lookup = builder({ rows: [] });
    const insert = builder({ returning: [{ id: 'sub-1' }] });
    installTransaction([
      { table: 'technicians', query: technician },
      { table: 'push_subscriptions', query: otherUsers },
      { table: 'push_subscriptions', query: lookup },
      { table: 'push_subscriptions', query: insert },
    ]);
    const res = response();

    await subscribe(request(), res, jest.fn());

    expect(res.body).toEqual({ ok: true, id: 'sub-1' });
    expect(otherUsers.where).toHaveBeenCalledWith({ active: true });
    expect(otherUsers.whereRaw).toHaveBeenCalledWith(
      "admin_user_id IS NOT NULL AND admin_user_id <> ? AND subscription_data::jsonb->>'endpoint' = ?",
      ['tech-1', 'https://push.example/device'],
    );
    expect(otherUsers.update).toHaveBeenCalledWith({ active: false });
    expect(insert.insert).toHaveBeenCalledWith(expect.objectContaining({
      admin_user_id: 'tech-1',
      role: 'technician',
      active: true,
      staff_token_version: 7,
      // No two-step claim on the registering session (GATE_ADMIN_MFA).
      staff_mfa: false,
    }));
  });

  test('records that the registering session passed the two-step code', async () => {
    const technician = builder({
      first: {
        id: 'tech-1', active: true, role: 'admin', auth_token_version: 7,
        must_change_password: false,
      },
    });
    const otherUsers = builder();
    const lookup = builder({ rows: [] });
    const insert = builder({ returning: [{ id: 'sub-1' }] });
    installTransaction([
      { table: 'technicians', query: technician },
      { table: 'push_subscriptions', query: otherUsers },
      { table: 'push_subscriptions', query: lookup },
      { table: 'push_subscriptions', query: insert },
    ]);
    const req = request();
    req.staffToken.mfa = true;

    await subscribe(req, response(), jest.fn());

    expect(insert.insert).toHaveBeenCalledWith(expect.objectContaining({ staff_mfa: true }));
  });

  test('reactivation refreshes the version and deactivates endpoint duplicates', async () => {
    const technician = builder({
      first: {
        id: 'tech-1', active: true, role: 'admin', auth_token_version: 7,
        must_change_password: false,
      },
    });
    const otherUsers = builder();
    const lookup = builder({ rows: [{ id: 'sub-1' }, { id: 'sub-duplicate' }] });
    const keep = builder();
    const duplicates = builder();
    installTransaction([
      { table: 'technicians', query: technician },
      { table: 'push_subscriptions', query: otherUsers },
      { table: 'push_subscriptions', query: lookup },
      { table: 'push_subscriptions', query: keep },
      { table: 'push_subscriptions', query: duplicates },
    ]);
    const res = response();

    await subscribe(request(), res, jest.fn());

    expect(res.body).toEqual({ ok: true, id: 'sub-1', reactivated: true });
    expect(keep.update).toHaveBeenCalledWith(expect.objectContaining({
      active: true,
      staff_token_version: 7,
      staff_mfa: false,
    }));
    expect(duplicates.whereIn).toHaveBeenCalledWith('id', ['sub-duplicate']);
    expect(duplicates.update).toHaveBeenCalledWith({ active: false });
  });

  test('unsubscribe matches exact JSONB endpoint instead of unescaped LIKE wildcards', async () => {
    const query = builder({ updateResult: 1 });
    db.mockImplementation((table) => {
      expect(table).toBe('push_subscriptions');
      return query;
    });
    const res = response();
    const endpoint = 'https://push.example/device%_%1';

    await unsubscribe({ technicianId: 'tech-1', body: { endpoint } }, res, jest.fn());

    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({ ok: true });
    expect(query.where).toHaveBeenCalledWith({ admin_user_id: 'tech-1' });
    expect(query.whereRaw).toHaveBeenCalledWith(
      "subscription_data::jsonb->>'endpoint' = ?",
      [endpoint],
    );
    expect(query.update).toHaveBeenCalledWith({ active: false });
  });
});

describe('admin push previews', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    pushService.status.mockReturnValue({ available: true, configured: true });
    pushService.sendToAdminUser.mockResolvedValue({ sent: 1, subscriptions: 1 });
  });

  test('sends the irrigation sample only to the authenticated staff user', async () => {
    const res = response();
    await testPush({ technicianId: 'tech-1', body: {
      preview: 'irrigation', customerId: 'customer-2', technicianId: 'tech-2',
    } }, res, jest.fn());
    expect(pushService.sendToAdminUser).toHaveBeenCalledWith('tech-1', expect.objectContaining({
      title: 'Your weekly watering plan',
      body: expect.stringMatching(/^Preview only:/),
      url: '/admin/dispatch?tab=schedule&bell=settings',
      tag: 'waves-irrigation-preview',
    }));
    expect(res.body.sent).toBe(1);
    expect(db).not.toHaveBeenCalled();
  });

  test('keeps the existing empty-body test working', async () => {
    await testPush({ technicianId: 'tech-1', body: {} }, response(), jest.fn());
    expect(pushService.sendToAdminUser).toHaveBeenCalledWith('tech-1', expect.objectContaining({
      title: 'Waves test notification', tag: 'waves-test',
    }));
  });

  test('rejects unknown previews before sending', async () => {
    const res = response();
    await testPush({ technicianId: 'tech-1', body: { preview: 'unknown' } }, res, jest.fn());
    expect(res.statusCode).toBe(400);
    expect(pushService.sendToAdminUser).not.toHaveBeenCalled();
  });
});
