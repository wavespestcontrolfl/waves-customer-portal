/**
 * The admin row readers and mark-read writers in notification-service.js: role-scoped, and an owner-only row
 * (metadata.ownerOnly) is served to the owner login alone. Measured by the customer-backend coverage floor
 * (jest.customer-coverage.config.js), next to the other admin halves of this module.
 */
const mockState = { first: [], update: 1, calls: [] };
jest.mock('../models/db', () => {
  const makeBuilder = (table) => {
    const b = {};
    for (const m of ['where', 'whereRaw', 'whereNull', 'whereNotNull', 'whereIn', 'orderBy', 'orderByRaw', 'limit', 'offset', 'select', 'forUpdate']) {
      b[m] = jest.fn((...a) => { mockState.calls.push([table, m, ...a]); return b; });
    }
    b.modify = jest.fn((fn) => { fn(b); return b; });
    b.first = jest.fn(async (...a) => { mockState.calls.push([table, 'first', ...a]); return mockState.first.length ? mockState.first.shift() : null; });
    b.update = jest.fn(async (patch) => { mockState.calls.push([table, 'update', patch]); return mockState.update; });
    b.count = jest.fn(async (...a) => { mockState.calls.push([table, 'count', ...a]); return [{ count: '2' }]; });
    return b;
  };
  const raw = jest.fn((expr, bindings) => { mockState.calls.push(['raw', expr, bindings]); return { expr, bindings }; });
  const trx = jest.fn((table) => makeBuilder(table));
  trx.raw = raw;
  trx.fn = { now: () => 'now()' };
  const db = jest.fn((table) => makeBuilder(table));
  db.raw = raw;
  db.fn = { now: () => 'now()' };
  db.transaction = jest.fn(async (fn) => fn(trx));
  return db;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const NotificationService = require('../services/notification-service');

const ID = '00000000-0000-4000-8000-0000000000c1';
const updates = () => mockState.calls.filter((c) => c[1] === 'update').map((c) => c[2]);
const rawTexts = () => mockState.calls.filter((c) => c[1] === 'whereRaw').map((c) => c[2]);

beforeEach(() => { mockState.first = []; mockState.update = 1; mockState.calls = []; });

describe('readers', () => {
  test('getAdminNotificationState answers done/version, or null when the row is gone', async () => {
    mockState.first = [{ done_at: null, version: 'v2' }];
    const state = await NotificationService.getAdminNotificationState(ID, { role: 'admin' });
    expect(state).toBeTruthy();
    expect(await NotificationService.getAdminNotificationState(ID, { role: 'admin' })).toBeNull();
  });

  test('isAdminOwnerOnly is true only for a row flagged ownerOnly', async () => {
    mockState.first = [{ owner_only: true }, { owner_only: false }];
    expect(await NotificationService.isAdminOwnerOnly(ID, { role: 'admin' })).toBe(true);
    expect(await NotificationService.isAdminOwnerOnly(ID, { role: 'admin' })).toBe(false);
    expect(await NotificationService.isAdminOwnerOnly(ID, { role: 'admin' })).toBe(false); // gone
  });
});

describe('getAdminNotifications owner-only rows', () => {
  const ownerOnlySql = "COALESCE(metadata->>'ownerOnly', '') <> 'true'";
  test('hides ownerOnly rows unless fullAccess is true (the default hides them)', async () => {
    await NotificationService.getAdminNotifications(51, 0, { role: 'admin' });
    expect(rawTexts()).toEqual(expect.arrayContaining([ownerOnlySql]));
    mockState.calls = [];
    await NotificationService.getAdminNotifications(51, 0, { role: 'admin', fullAccess: false });
    expect(rawTexts()).toEqual(expect.arrayContaining([ownerOnlySql]));
  });
  test('fullAccess lists them', async () => {
    await NotificationService.getAdminNotifications(51, 0, { role: 'admin', fullAccess: true });
    expect(rawTexts()).not.toEqual(expect.arrayContaining([ownerOnlySql]));
  });
});

describe('getAdminUnreadCount owner-only rows', () => {
  const ownerOnlySql = "COALESCE(metadata->>'ownerOnly', '') <> 'true'";
  test('an owner-only row counts for the owner login alone (the default does not count it)', async () => {
    expect(await NotificationService.getAdminUnreadCount({ role: 'admin' })).toBe(2);
    expect(rawTexts()).toEqual(expect.arrayContaining([ownerOnlySql]));
    mockState.calls = [];
    expect(await NotificationService.getAdminUnreadCount({ role: 'admin', fullAccess: true })).toBe(2);
    expect(rawTexts()).not.toEqual(expect.arrayContaining([ownerOnlySql]));
  });
});

describe('mark-read writers skip owner-only rows for any other login', () => {
  const ownerOnlySql = "COALESCE(metadata->>'ownerOnly', '') <> 'true'";
  test('markAllReadAdmin: the default leaves owner-only rows unread; the owner login reads them', async () => {
    await NotificationService.markAllReadAdmin({ role: 'admin' });
    expect(rawTexts()).toEqual(expect.arrayContaining([ownerOnlySql]));
    expect(updates()).toHaveLength(1);
    mockState.calls = [];
    await NotificationService.markAllReadAdmin({ role: 'admin', fullAccess: true });
    expect(rawTexts()).not.toEqual(expect.arrayContaining([ownerOnlySql]));
  });
  test('markReadAdmin: an owner-only row is not marked read by another login', async () => {
    mockState.update = 0;
    expect(await NotificationService.markReadAdmin(ID, { role: 'admin' })).toBe(false);
    expect(rawTexts()).toEqual(expect.arrayContaining([ownerOnlySql]));
    mockState.calls = [];
    mockState.update = 1;
    expect(await NotificationService.markReadAdmin(ID, { role: 'admin', fullAccess: true })).toBe(true);
    expect(rawTexts()).not.toEqual(expect.arrayContaining([ownerOnlySql]));
  });
});
