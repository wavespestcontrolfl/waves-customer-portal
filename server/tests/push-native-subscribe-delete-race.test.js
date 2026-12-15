'use strict';

jest.mock('../middleware/auth', () => ({
  authenticate: (req, _res, next) => {
    req.customerId = 'cust-1';
    req.accountId = 'acct-1';
    next();
  },
}));
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/visit-live-activity', () => ({
  markSessionsForDismissal: jest.fn(async () => []),
  dismissPendingSessions: jest.fn(async () => ({ ended: 0, deferred: 0 })),
}));

const db = require('../models/db');
const visitLiveActivity = require('../services/visit-live-activity');
const pushRouter = require('../routes/push');

function invokeRoute(method, url, body) {
  return new Promise((resolve, reject) => {
    const req = {
      method,
      url,
      body,
      headers: { 'user-agent': 'WavesApp/1.9' },
    };
    let statusCode = 200;
    const res = {
      set: () => res,
      status(code) { statusCode = code; return res; },
      json(payload) { resolve({ status: statusCode, body: payload }); return res; },
    };
    pushRouter.handle(req, res, (err) => (err ? reject(err) : resolve({ status: 404, body: null })));
  });
}

describe('POST /api/push/native-subscribe — account deletion race serialization', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    db.fn = { now: () => 'NOW' };
    db.raw = (sql) => ({ __raw: sql });
  });

  test('locks the customer row FOR UPDATE and refuses registration if deleted_at was committed concurrently', async () => {
    let lockedForUpdate = false;
    let pushInsertCalled = false;
    db.transaction = jest.fn(async (cb) => {
      const trx = (table) => {
        if (table === 'customers') {
          return {
            where: () => ({
              forUpdate: () => {
                lockedForUpdate = true;
                return { first: async () => ({ id: 'cust-1', deleted_at: new Date().toISOString() }) };
              },
            }),
          };
        }
        if (table === 'push_subscriptions') {
          return {
            where: () => ({ forUpdate: () => ({ first: async () => null }) }),
            insert: () => {
              pushInsertCalled = true;
              return { onConflict: () => ({ merge: () => ({ returning: async () => [{ id: 'sub-1' }] }) }) };
            },
          };
        }
        throw new Error(`unexpected table ${table}`);
      };
      trx.fn = { now() { if (this !== trx.fn) throw new TypeError('detached fn.now'); return 'NOW'; } };
      trx.raw = function rawMethod(sql) {
        if (this !== trx) throw new TypeError('detached trx.raw loses Knex receiver');
        return { __raw: sql };
      };
      return cb(trx);
    });

    const res = await invokeRoute('POST', '/native-subscribe', { platform: 'ios', token: 'apns-token-123' });
    expect(lockedForUpdate).toBe(true);
    expect(pushInsertCalled).toBe(false);
    expect(res.status).toBe(401);
  });

  test('locks the customer row FOR UPDATE and saves the subscription when the customer is not deleted', async () => {
    let lockedForUpdate = false;
    let insertedRow = null;
    db.transaction = jest.fn(async (cb) => {
      const trx = (table) => {
        if (table === 'customers') {
          return {
            where: () => ({
              forUpdate: () => {
                lockedForUpdate = true;
                return { first: async () => ({ id: 'cust-1', deleted_at: null }) };
              },
            }),
          };
        }
        if (table === 'push_subscriptions') {
          return {
            where: () => ({ forUpdate: () => ({ first: async () => null }) }),
            insert: (row) => {
              insertedRow = row;
              return { onConflict: () => ({ merge: () => ({ returning: async () => [{ id: 'sub-ok' }] }) }) };
            },
          };
        }
        throw new Error(`unexpected table ${table}`);
      };
      trx.fn = { now() { if (this !== trx.fn) throw new TypeError('detached fn.now'); return 'NOW'; } };
      trx.raw = function rawMethod(sql) {
        if (this !== trx) throw new TypeError('detached trx.raw loses Knex receiver');
        return { __raw: sql };
      };
      return cb(trx);
    });

    const res = await invokeRoute('POST', '/native-subscribe', {
      platform: 'android',
      token: 'fcm-token-456',
      disabledChannels: ['waves_billing', 'unknown_channel'],
    });
    expect(lockedForUpdate).toBe(true);
    expect(insertedRow).toMatchObject({ customer_id: 'cust-1', platform: 'android', device_token: 'fcm-token-456', active: true });
    expect(JSON.parse(insertedRow.subscription_data)).toEqual({
      token: 'fcm-token-456',
      disabledChannels: ['waves_billing'],
    });
    expect(res).toEqual({ status: 200, body: { ok: true, id: 'sub-ok' } });
  });

  test('preserves previously saved Android channel mutes when disabledChannels is omitted, and clears them on explicit empty list', async () => {
    let savedRows = [];
    const wire = (existingSubscriptionData) => {
      savedRows = [];
      db.transaction = jest.fn(async (cb) => {
        const trx = (table) => {
          if (table === 'customers') {
            return {
              where: () => ({
                forUpdate: () => ({ first: async () => ({ id: 'cust-1', deleted_at: null }) }),
              }),
            };
          }
          if (table === 'push_subscriptions') {
            return {
              where: () => ({
                forUpdate: () => ({
                  first: async () => (existingSubscriptionData ? { id: 'sub-keep', customer_id: 'cust-1', subscription_data: existingSubscriptionData } : null),
                }),
              }),
              insert: (row) => {
                savedRows.push(row);
                return { onConflict: () => ({ merge: () => ({ returning: async () => [{ id: 'sub-keep' }] }) }) };
              },
            };
          }
          throw new Error(`unexpected table ${table}`);
        };
        trx.fn = { now() { if (this !== trx.fn) throw new TypeError('detached fn.now'); return 'NOW'; } };
        trx.raw = function rawMethod(sql) {
          if (this !== trx) throw new TypeError('detached trx.raw loses Knex receiver');
          return { __raw: sql };
        };
        return cb(trx);
      });
    };

    wire(JSON.stringify({ token: 'fcm-token-456', disabledChannels: ['waves_billing'] }));
    const preserveRes = await invokeRoute('POST', '/native-subscribe', { platform: 'android', token: 'fcm-token-456' });
    expect(preserveRes.status).toBe(200);
    expect(JSON.parse(savedRows[0].subscription_data)).toEqual({
      token: 'fcm-token-456',
      disabledChannels: ['waves_billing'],
    });

    wire(JSON.stringify({ token: 'fcm-token-456', disabledChannels: ['waves_billing'] }));
    const clearRes = await invokeRoute('POST', '/native-subscribe', { platform: 'android', token: 'fcm-token-456', disabledChannels: [] });
    expect(clearRes.status).toBe(200);
    expect(JSON.parse(savedRows[0].subscription_data)).toEqual({ token: 'fcm-token-456' });
  });

  test('atomically clears live_activity_* columns on device_token reassignment to a different customer_id while preserving them for the same customer_id', async () => {
    let capturedMerge = null;
    db.transaction = jest.fn(async (cb) => {
      const trx = (table) => {
        if (table === 'customers') {
          return {
            where: () => ({
              forUpdate: () => ({ first: async () => ({ id: 'cust-1', deleted_at: null }) }),
            }),
          };
        }
        if (table === 'push_subscriptions') {
          return {
            where: () => ({ forUpdate: () => ({ first: async () => null }) }),
            insert: () => ({
              onConflict: () => ({
                merge: (patch) => {
                  capturedMerge = patch;
                  return { returning: async () => [{ id: 'sub-reassigned' }] };
                },
              }),
            }),
          };
        }
        throw new Error(`unexpected table ${table}`);
      };
      trx.fn = { now() { if (this !== trx.fn) throw new TypeError('detached fn.now'); return 'NOW'; } };
      trx.raw = function rawMethod(sql) {
        if (this !== trx) throw new TypeError('detached trx.raw loses Knex receiver');
        return { __raw: sql };
      };
      return cb(trx);
    });

    const res = await invokeRoute('POST', '/native-subscribe', { platform: 'ios', token: 'apns-shared-device' });
    expect(res).toEqual({ status: 200, body: { ok: true, id: 'sub-reassigned' } });

    for (const col of ['live_activity_start_token', 'live_activity_os_major', 'live_activity_token_at']) {
      expect(capturedMerge[col]).toEqual({
        __raw: `CASE WHEN push_subscriptions.customer_id IS DISTINCT FROM EXCLUDED.customer_id OR push_subscriptions.contact_phone_key IS DISTINCT FROM EXCLUDED.contact_phone_key THEN NULL ELSE push_subscriptions.${col} END`,
      });
    }

    // Also verify the merge expression compiles to valid PostgreSQL ON CONFLICT SQL via Knex.
    const knex = require('knex')({ client: 'pg' });
    const compiled = knex('push_subscriptions')
      .insert({ device_token: 'apns-shared-device', customer_id: 'cust-1' })
      .onConflict('device_token')
      .merge({
        customer_id: 'cust-1',
        live_activity_start_token: knex.raw(capturedMerge.live_activity_start_token.__raw),
        live_activity_os_major: knex.raw(capturedMerge.live_activity_os_major.__raw),
        live_activity_token_at: knex.raw(capturedMerge.live_activity_token_at.__raw),
      })
      .returning('id')
      .toSQL();
    expect(compiled.sql).toContain('on conflict ("device_token") do update set');
    expect(compiled.sql).toContain('CASE WHEN push_subscriptions.customer_id IS DISTINCT FROM EXCLUDED.customer_id OR push_subscriptions.contact_phone_key IS DISTINCT FROM EXCLUDED.contact_phone_key THEN NULL ELSE push_subscriptions.live_activity_start_token END');
  });

  test('marks and dismisses active iOS Live Activities scoped to the reassigned device when switching accounts or holder -> contact', async () => {
    visitLiveActivity.markSessionsForDismissal.mockResolvedValueOnce(['la-prev-1']);
    db.transaction = jest.fn(async (cb) => {
      const trx = (table) => {
        if (table === 'customers') {
          return {
            where: (cond) => {
              if (cond.id === 'cust-1') {
                return { forUpdate: () => ({ first: async () => ({ id: 'cust-1', deleted_at: null, account_id: 'acct-1' }) }) };
              }
              if (cond.id === 'cust-old') {
                return { first: async () => ({ id: 'cust-old', account_id: 'acct-old' }) };
              }
              if (cond.account_id === 'acct-old') {
                return { pluck: async () => ['cust-old', 'cust-old-2'] };
              }
              return { first: async () => null, pluck: async () => [] };
            },
          };
        }
        if (table === 'push_subscriptions') {
          return {
            where: () => ({
              forUpdate: () => ({
                first: async () => ({ id: 'sub-prev', customer_id: 'cust-old', contact_phone_key: null, platform: 'ios', subscription_data: null }),
              }),
            }),
            insert: () => ({
              onConflict: () => ({ merge: () => ({ returning: async () => [{ id: 'sub-prev' }] }) }),
            }),
          };
        }
        throw new Error(`unexpected table ${table}`);
      };
      trx.fn = { now() { return 'NOW'; } };
      trx.raw = function rawMethod(sql) { return { __raw: sql }; };
      return cb(trx);
    });

    const res = await invokeRoute('POST', '/native-subscribe', { platform: 'ios', token: 'apns-shared-device' });
    expect(res).toEqual({ status: 200, body: { ok: true, id: 'sub-prev' } });
    expect(visitLiveActivity.markSessionsForDismissal).toHaveBeenCalledTimes(1);
    expect(visitLiveActivity.markSessionsForDismissal.mock.calls[0][2]).toBe('device_reassigned');
    expect(visitLiveActivity.dismissPendingSessions).toHaveBeenCalledWith(['la-prev-1']);
  });

  test('preserves Android disabledChannels across sibling-profile property switches on the same account and skips Live Activity dismissal on Android', async () => {
    let savedRow = null;
    db.transaction = jest.fn(async (cb) => {
      const trx = (table) => {
        if (table === 'customers') {
          return {
            where: (cond) => {
              if (cond.id === 'cust-1') {
                return { forUpdate: () => ({ first: async () => ({ id: 'cust-1', deleted_at: null, account_id: 'acct-1' }) }) };
              }
              if (cond.id === 'cust-sibling') {
                return { first: async () => ({ id: 'cust-sibling', account_id: 'acct-1' }) };
              }
              return { first: async () => null };
            },
          };
        }
        if (table === 'push_subscriptions') {
          return {
            where: () => ({
              forUpdate: () => ({
                first: async () => ({
                  id: 'sub-and-1',
                  customer_id: 'cust-sibling',
                  contact_phone_key: null,
                  platform: 'android',
                  subscription_data: JSON.stringify({ token: 'fcm-1', disabledChannels: ['waves_billing'] }),
                }),
              }),
            }),
            insert: (row) => {
              savedRow = row;
              return { onConflict: () => ({ merge: () => ({ returning: async () => [{ id: 'sub-and-1' }] }) }) };
            },
          };
        }
        throw new Error(`unexpected table ${table}`);
      };
      trx.fn = { now() { return 'NOW'; } };
      trx.raw = function rawMethod(sql) { return { __raw: sql }; };
      return cb(trx);
    });

    const res = await invokeRoute('POST', '/native-subscribe', { platform: 'android', token: 'fcm-1' });
    expect(res.status).toBe(200);
    expect(JSON.parse(savedRow.subscription_data)).toEqual({ token: 'fcm-1', disabledChannels: ['waves_billing'] });
    expect(visitLiveActivity.markSessionsForDismissal).not.toHaveBeenCalled();
  });
});
