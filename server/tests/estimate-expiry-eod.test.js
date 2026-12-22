/**
 * Estimate expiry end-of-Eastern-day (23:59:59 America/New_York) contract tests.
 *
 * Covers the shared DST-safe helper, send/resend/extension writers, fixed-bid
 * preservation, and the Rule 1 inactivity cutoff/carve-out in estimate-expiration.
 */
const {
  startOfETDay,
  endOfETDay,
  endOfETDayAfterDays,
  etParts,
  etDateString,
} = require('../utils/datetime-et');
const { estimateExpiresAt } = require('../services/admin-estimate-persistence');
const { computeExtensionExpiry } = require('../services/estimate-extension');
const { replyExtensionDeadline } = require('../services/estimate-expiry-reply-guard');

function printedETDate(dt) {
  return dt.toLocaleDateString('en-US', {
    month: 'long', day: 'numeric', year: 'numeric', timeZone: 'America/New_York',
  });
}

describe('endOfETDayAfterDays (shared DST-safe helper)', () => {
  test.each([
    // EST winter morning send (8:00 AM EST) -> 23:59:59 EST 7 days later (not 8 AM)
    ['EST morning send', '2026-12-21T13:00:00.000Z', 7, '2026-12-29T04:59:59.000Z', 'December 28, 2026'],
    // EDT summer morning send (8:00 AM EDT) -> 23:59:59 EDT 7 days later
    ['EDT morning send', '2026-07-10T12:00:00.000Z', 7, '2026-07-18T03:59:59.000Z', 'July 17, 2026'],
    // Late-night ET send (10:30 PM EST = next UTC calendar day) -> anchored to ET date Dec 21
    ['late-night UTC rollover EST', '2026-12-22T03:30:00.000Z', 7, '2026-12-29T04:59:59.000Z', 'December 28, 2026'],
    // Across Spring Forward (2026-03-08): Mar 4 EST + 7 ET days -> Mar 11 23:59:59 EDT (UTC-4)
    ['spring-forward crossing', '2026-03-04T15:00:00.000Z', 7, '2026-03-12T03:59:59.000Z', 'March 11, 2026'],
    // Across Fall Back (2026-11-01): Oct 28 EDT + 7 ET days -> Nov 4 23:59:59 EST (UTC-5)
    ['fall-back crossing', '2026-10-28T14:00:00.000Z', 7, '2026-11-05T04:59:59.000Z', 'November 4, 2026'],
    // Extending an existing 23:59:59 EST expiry across Spring Forward stays at 23:59:59 EDT (never rolls to 00:59:59 next day)
    ['extension across spring-forward', '2026-03-08T04:59:59.000Z', 7, '2026-03-15T03:59:59.000Z', 'March 14, 2026'],
    // Extending an existing 23:59:59 EDT expiry across Fall Back stays at 23:59:59 EST (never drops to 22:59:59)
    ['extension across fall-back', '2026-11-01T03:59:59.000Z', 7, '2026-11-08T04:59:59.000Z', 'November 7, 2026'],
  ])('%s lands at 23:59:59 America/New_York of the printed date', (_label, baseIso, days, expectedIso, expectedPrinted) => {
    const out = endOfETDayAfterDays(new Date(baseIso), days);
    expect(out.toISOString()).toBe(expectedIso);
    expect(printedETDate(out)).toBe(expectedPrinted);
    const p = etParts(out);
    expect([p.hour, p.minute, p.second]).toEqual([23, 59, 59]);
  });

  test('startOfETDay and endOfETDay accept literal YYYY-MM-DD without UTC-midnight day shift', () => {
    expect(startOfETDay('2026-03-08').toISOString()).toBe('2026-03-08T05:00:00.000Z');
    expect(endOfETDay('2026-03-08').toISOString()).toBe('2026-03-09T03:59:59.000Z');
    expect(startOfETDay('2026-11-01').toISOString()).toBe('2026-11-01T04:00:00.000Z');
    expect(endOfETDay('2026-11-01').toISOString()).toBe('2026-11-02T04:59:59.000Z');
  });
});

describe('estimate expiry writers honor 23:59:59 ET and keep fixed-bid dates', () => {
  test('estimateExpiresAt sets 23:59:59 ET for ordinary sends and preserves fixed-bid validThrough', () => {
    const ordinary = estimateExpiresAt(() => new Date('2026-12-21T13:00:00.000Z'));
    expect(ordinary.toISOString()).toBe('2026-12-29T04:59:59.000Z');
    expect(etDateString(ordinary)).toBe('2026-12-28');

    const fixed = estimateExpiresAt(
      () => new Date('2026-12-21T13:00:00.000Z'),
      { estimate_data: { proposal: { enabled: true, validThrough: '2027-01-15' } } },
    );
    expect(fixed.toISOString()).toBe('2027-01-16T04:59:59.999Z');
    expect(etDateString(fixed)).toBe('2027-01-15');
  });

  test('computeExtensionExpiry and replyExtensionDeadline land at 23:59:59 ET across DST', () => {
    const activeSpring = computeExtensionExpiry(
      { expires_at: '2026-03-08T04:59:59.000Z' },
      7,
      new Date('2026-03-05T15:00:00.000Z'),
    );
    expect(activeSpring.toISOString()).toBe('2026-03-15T03:59:59.000Z');

    const expiredFall = computeExtensionExpiry(
      { expires_at: '2026-10-20T03:59:59.000Z' },
      7,
      new Date('2026-10-28T14:00:00.000Z'),
    );
    expect(expiredFall.toISOString()).toBe('2026-11-05T04:59:59.000Z');

    const replySpring = replyExtensionDeadline(
      { expires_at: '2026-03-08T04:59:59.000Z' },
      new Date('2026-03-08T10:00:00.000Z'),
    );
    expect(replySpring.toISOString()).toBe('2026-03-15T03:59:59.000Z');
  });
});

describe('estimate-expiration Rule 1 respects end-of-ET-day sends', () => {
  test('6am ET cron on day 7 sets ageCutoff to 00:00:00 ET of day 0 so an early-morning day-0 send stays open all day 7', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] })
      .setSystemTime(new Date('2026-12-28T11:00:00.000Z')); // 6:00 AM EST on Dec 28
    try {
      jest.resetModules();
      const recorded = [];
      const makeQ = () => {
        const calls = [];
        const q = {};
        const rec = (m) => (...args) => {
          if (typeof args[0] === 'function') {
            const sub = makeQ();
            args[0].call(sub.q, sub.q);
            calls.push([m, 'fn', sub.calls]);
          } else {
            calls.push([m, ...args]);
          }
          if (m === 'select') return Promise.resolve([]);
          if (m === 'update') return Promise.resolve([]);
          return q;
        };
        ['where', 'whereRaw', 'whereIn', 'whereNot', 'whereNotIn', 'whereNull', 'whereNotNull', 'orWhere', 'orWhereRaw', 'modify', 'select', 'update']
          .forEach((m) => { q[m] = rec(m); });
        recorded.push(calls);
        return { q, calls };
      };
      const mockDb = jest.fn(() => makeQ().q);
      mockDb.raw = jest.fn((sql, bindings) => ({ __raw: sql, bindings }));
      mockDb.transaction = jest.fn(async (run) => run(mockDb));

      jest.doMock('../models/db', () => mockDb);
      jest.doMock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
      jest.doMock('../services/estimate-conversion-guard', () => ({ excludePendingFirstBookings: (q) => q }));
      jest.doMock('../services/estimate-deposits', () => ({ sweepTerminalEstimateDeposits: jest.fn(async () => undefined) }));
      jest.doMock('../services/notification-triggers', () => ({ triggerNotification: jest.fn(async () => undefined) }));
      jest.doMock('../services/estimate-expiry-reply-guard', () => ({
        evaluateReplyExpiryPause: jest.fn(async () => ({ pause: false, replied: false })),
        shouldPauseEstimateExpiry: jest.fn(async () => false),
        replyExtensionDeadline: jest.fn(),
      }));

      const { runEstimateExpiration } = require('../services/estimate-expiration');
      await runEstimateExpiration();

      const rule1Calls = recorded[0];
      const sentCutoff = rule1Calls.find(([m, col, op]) => m === 'where' && col === 'sent_at' && op === '<');
      expect(sentCutoff).toBeDefined();
      // Dec 28 06:00 EST minus 7 ET days -> start of Dec 21 ET = 2026-12-21T05:00:00.000Z.
      // An estimate sent Dec 21 at 5:00 AM EST (10:00Z) is NOT < 05:00Z, so it stays open through Dec 28 23:59:59 EST.
      expect(sentCutoff[3].toISOString()).toBe('2026-12-21T05:00:00.000Z');

      const grouped = rule1Calls.find(([m, kind, nested]) => m === 'where' && kind === 'fn'
        && nested.some(([n, col]) => n === 'whereNull' && col === 'expires_at'));
      const orRaw = grouped[2].find(([n]) => n === 'orWhereRaw');
      expect(orRaw[1]).toContain("AT TIME ZONE 'America/New_York'");
      expect(orRaw[1]).toContain("23 hours 59 minutes 59 seconds");
      expect(orRaw[2]).toEqual([7]);
    } finally {
      jest.useRealTimers();
    }
  });
});
