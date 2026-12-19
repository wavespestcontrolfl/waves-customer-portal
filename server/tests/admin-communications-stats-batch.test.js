'use strict';

jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (_req, _res, next) => next(),
  requireAdmin: (_req, _res, next) => next(),
  requireTechOrAdmin: (_req, _res, next) => next(),
  staffTokenVersionMatches: () => true,
}));

const router = require('../routes/admin-communications');

function makeStatsConn({ monthlyRows = [], lastInboundRows = [], failMonthly = false, failLastInbound = false } = {}) {
  let calls = 0;
  const conn = jest.fn(() => {
    calls += 1;
    const callIdx = calls;
    const chain = {};
    for (const method of ['leftJoin', 'where', 'whereIn', 'groupBy', 'select']) {
      chain[method] = jest.fn(() => chain);
    }
    const exec = () => {
      if (callIdx === 1) return failMonthly ? Promise.reject(new Error('monthly fail')) : Promise.resolve(monthlyRows);
      return failLastInbound ? Promise.reject(new Error('last inbound fail')) : Promise.resolve(lastInboundRows);
    };
    chain.then = (resolve, reject) => exec().then(resolve, reject);
    chain.catch = (onRejected) => exec().catch(onRejected);
    return chain;
  });
  conn.raw = jest.fn((sql) => sql);
  conn.callCount = () => calls;
  return conn;
}

describe('loadLocationMessageStats batching', () => {
  test('skips DB queries when number list is empty', async () => {
    const conn = makeStatsConn();
    expect(await router._loadLocationMessageStats(conn, [], '2026-12-01T05:00:00.000Z')).toEqual([]);
    expect(conn.callCount()).toBe(0);
  });

  test('runs exactly 2 grouped queries for N numbers and maps counts + ISO lastInboundDate', async () => {
    const numbers = [
      { label: 'Sarasota', number: '+19415550101' },
      { label: 'Bradenton', number: '+19415550102' },
      { label: 'Reserve', number: '+19415550103' },
    ];
    const conn = makeStatsConn({
      monthlyRows: [
        { endpoint: '+19415550101', sent: '14', received: '9', inbound_this_month: '11' },
        { endpoint: '+19415550102', sent: '0', received: '2', inbound_this_month: '3' },
      ],
      lastInboundRows: [
        { endpoint: '+19415550101', last_inbound_at: '2026-12-18T15:30:00.000Z' },
      ],
    });

    const result = await router._loadLocationMessageStats(conn, numbers, '2026-12-01T05:00:00.000Z');
    expect(conn.callCount()).toBe(2);
    expect(result).toEqual([
      {
        label: 'Sarasota',
        number: '+19415550101',
        sent: 14,
        received: 9,
        inboundThisMonth: 11,
        lastInboundDate: '2026-12-18T15:30:00.000Z',
      },
      {
        label: 'Bradenton',
        number: '+19415550102',
        sent: 0,
        received: 2,
        inboundThisMonth: 3,
        lastInboundDate: null,
      },
      {
        label: 'Reserve',
        number: '+19415550103',
        sent: 0,
        received: 0,
        inboundThisMonth: 0,
        lastInboundDate: null,
      },
    ]);
  });

  test('fails soft to zeros and nulls when grouped queries reject', async () => {
    const numbers = [{ label: 'Sarasota', number: '+19415550101' }];
    const conn = makeStatsConn({ failMonthly: true, failLastInbound: true });
    const result = await router._loadLocationMessageStats(conn, numbers, '2026-12-01T05:00:00.000Z');
    expect(conn.callCount()).toBe(2);
    expect(result).toEqual([
      { label: 'Sarasota', number: '+19415550101', sent: 0, received: 0, inboundThisMonth: 0, lastInboundDate: null },
    ]);
  });
});
