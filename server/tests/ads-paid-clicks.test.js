/**
 * Paid-click service unit tests (services/ads/paid-clicks.js):
 * - Daily Google click_view verification by ET day + chunking
 * - Ungated 60-day retention purge
 */
const mockRaw = jest.fn();
const mockUpdate = jest.fn();
const mockLimit = jest.fn();
const mockDb = jest.fn(() => {
  const b = {
    where: jest.fn(() => b),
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
  test('queries click_view per ET date and stamps verified matches', async () => {
    mockLimit.mockResolvedValueOnce([
      { id: 1, gclid: 'Cj0KCQiAxP7YBhDGARIsAGY43cNK7145iPQ', clicked_at: '2026-12-16T18:00:00.000Z' },
    ]);
    const customer = {
      query: jest.fn().mockResolvedValueOnce([
        { click_view: { gclid: 'Cj0KCQiAxP7YBhDGARIsAGY43cNK7145iPQ' }, campaign: { id: 22594274874 }, segments: { device: 2 } },
      ]),
    };
    mockUpdate.mockResolvedValueOnce(1);

    const out = await PaidClicks.verifyPaidClicksWithGoogle(customer, NOW);
    expect(out).toEqual({ checked: 1, verified: 1 });
    expect(customer.query).toHaveBeenCalledWith(expect.stringContaining("segments.date = '2026-12-16'"));
    expect(mockUpdate).toHaveBeenCalledWith({
      google_verified: true,
      google_campaign_id: '22594274874',
      google_device: 'MOBILE',
    });
  });

  test('purgeExpiredPaidClicks runs bounded DELETE for expired rows', async () => {
    mockRaw.mockResolvedValueOnce({ rowCount: 4 });
    const count = await PaidClicks.purgeExpiredPaidClicks(60);
    expect(count).toBe(4);
    expect(mockRaw).toHaveBeenCalledWith(expect.stringContaining('DELETE FROM ad_paid_clicks'), [60]);
  });
});
