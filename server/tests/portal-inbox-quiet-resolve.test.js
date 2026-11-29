jest.mock('../models/db', () => {
  const fn = jest.fn();
  fn.raw = jest.fn((sql, bindings) => ({ sql, bindings }));
  return fn;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const portalInbox = require('../services/portal-inbox');

describe('portal-inbox quiet chat resolution and complaint/cancellation safety', () => {
  test('resolveChatQuietly updates non-complaint pending escalation within boundary and refuses invalid inputs', async () => {
    const calls = [];
    const conn = jest.fn(() => {
      const b = {
        where: (...a) => { calls.push(['where', ...a]); return b; },
        whereRaw: (...a) => { calls.push(['whereRaw', ...a]); return b; },
        update: (patch) => { calls.push(['update', patch]); return b; },
        returning: async () => ['esc-1'],
      };
      return b;
    });
    conn.raw = jest.fn((sql, bindings) => ({ sql, bindings }));

    expect(await portalInbox.resolveChatQuietly(null, 'cust-1', 'Answered by text', { notAfter: new Date(), conn })).toBe(0);
    expect(await portalInbox.resolveChatQuietly('esc-1', 'cust-1', 'Answered by text', { notAfter: 'bad', conn })).toBe(0);

    const updated = await portalInbox.resolveChatQuietly('esc-1', 'cust-1', 'Answered by text', {
      notAfter: '2026-11-29T05:00:00Z',
      conn,
      now: new Date('2026-11-29T06:00:00Z'),
    });
    expect(updated).toBe(1);
    const rawFilters = calls.filter((c) => c[0] === 'whereRaw').map((c) => c[1]);
    expect(rawFilters.some((s) => s.includes("'complaint'") && s.includes("'cancellation'"))).toBe(true);
    expect(rawFilters.some((s) => s.includes("date_trunc('milliseconds', updated_at) <= ?"))).toBe(true);
    const updateCall = calls.find((c) => c[0] === 'update');
    expect(updateCall[1].status).toBe('resolved');
  });

  test('closeOlder excludes complaint and cancellation escalations and requests in SQL', () => {
    const fs = require('fs');
    const path = require('path');
    const src = fs.readFileSync(path.join(__dirname, '../services/portal-inbox.js'), 'utf8');
    expect(src).toMatch(/closeChatsOlder[\s\S]*?'complaint',\s*'cancellation'/);
    expect(src).toMatch(/closeRequestsOlder[\s\S]*?'complaint',\s*'cancellation'/);
  });
});
