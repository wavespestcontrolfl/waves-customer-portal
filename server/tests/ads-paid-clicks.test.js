/**
 * Paid-click service unit tests (services/ads/paid-clicks.js):
 * - Daily Google click_view verification by ET day (only updates candidate row IDs for that date)
 * - Keyset pagination past 1,000 rows so unmatched GCLIDs cannot starve newer clicks
 * - Ungated 60-day retention purge
 */
const mockRaw = jest.fn();
const mockUpdate = jest.fn();
const mockWhereIn = jest.fn();
const mockLimit = jest.fn();
const mockDb = jest.fn(() => {
  const b = {
    where: jest.fn(() => b),
    whereIn: (...a) => { mockWhereIn(...a); return b; },
    andWhere: jest.fn(() => b),
    orderBy: jest.fn(() => b),
    select: jest.fn(() => b),
    limit: (...a) => mockLimit(...a),
    update: (...a) => mockUpdate(...a),
  };
  return b;
});
mockDb.raw = (...a) => mockRaw(...a);
jest.mock('../models/db', () => mockDb);

const PaidClicks = require('../services/ads/paid-clicks');

const NOW = new Date('2026-12-17T15:00:00.000Z'); // 10:00 AM ET

beforeEach(() => {
  jest.clearAllMocks();
});

describe('verifyPaidClicksWithGoogle & purgeExpiredPaidClicks', () => {
  test('queries click_view per ET date and verifies only candidate row IDs from that date', async () => {
    mockLimit.mockResolvedValueOnce([
      { id: 10, gclid: 'Cj0KCQiAxP7YBhDGARIsAGY43cNK7145iPQ', clicked_at: '2026-12-16T18:00:00.000Z' },
      { id: 11, gclid: 'Cj0KCQiAxP7YBhDGARIsAGY43cNK7145iPQ', clicked_at: '2026-12-17T14:00:00.000Z' },
    ]);
    const customer = {
      query: jest.fn(async (gaql) => (
        gaql.includes("segments.date = '2026-12-16'")
          ? [{ click_view: { gclid: 'Cj0KCQiAxP7YBhDGARIsAGY43cNK7145iPQ' }, campaign: { id: 22594274874 }, segments: { device: 2 } }]
          : []
      )),
    };
    mockUpdate.mockResolvedValueOnce(1);

    const out = await PaidClicks.verifyPaidClicksWithGoogle(customer, NOW);
    expect(out).toEqual({ checked: 2, verified: 1 });
    expect(mockWhereIn).toHaveBeenCalledWith('id', [10]);
    expect(mockUpdate).toHaveBeenCalledWith({
      google_verified: true,
      google_campaign_id: '22594274874',
      google_device: 'MOBILE',
    });
  });

  test('keyset-paginates past a full 1,000-row batch so unmatched rows cannot starve newer clicks', async () => {
    const page1 = Array.from({ length: 1000 }, (_, i) => ({
      id: i + 1,
      gclid: `UNMATCHED_GCLID_${String(i).padStart(4, '0')}`,
      clicked_at: '2026-12-16T15:00:00.000Z',
    }));
    const page2 = [
      { id: 1001, gclid: 'Cj0KCQiRealMatchAfterBatch1001', clicked_at: '2026-12-16T19:00:00.000Z' },
    ];
    mockLimit.mockResolvedValueOnce(page1).mockResolvedValueOnce(page2);
    const customer = {
      query: jest.fn(async (gaql) => (
        gaql.includes('Cj0KCQiRealMatchAfterBatch1001')
          ? [{ click_view: { gclid: 'Cj0KCQiRealMatchAfterBatch1001' }, campaign: { id: 22594274874 }, segments: { device: 'DESKTOP' } }]
          : []
      )),
    };
    mockUpdate.mockResolvedValueOnce(1);

    const out = await PaidClicks.verifyPaidClicksWithGoogle(customer, NOW);
    expect(out).toEqual({ checked: 1001, verified: 1 });
    expect(mockLimit).toHaveBeenCalledTimes(2);
    expect(mockWhereIn).toHaveBeenCalledWith('id', [1001]);
  });

  test('purgeExpiredPaidClicks runs bounded DELETE for expired rows', async () => {
    mockRaw.mockResolvedValueOnce({ rowCount: 4 });
    const count = await PaidClicks.purgeExpiredPaidClicks(60);
    expect(count).toBe(4);
    expect(mockRaw).toHaveBeenCalledWith(expect.stringContaining('DELETE FROM ad_paid_clicks'), [60]);
  });
});
