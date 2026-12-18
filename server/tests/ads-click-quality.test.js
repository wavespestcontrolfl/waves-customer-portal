/**
 * Click-quality service unit tests (services/ads/click-quality.js):
 * - Weighted invalid click rate math (never averaging daily percentages)
 * - Campaign safeguards check (Presence, Search Partners, Display, URL expansion)
 * - Quiet daily Google-metrics alert (>= $150 7d spend, >= 10 invalid, >= 25% raise,
 *   < 20% close hysteresis, incomplete metadata holds state, LSA excluded)
 */
const mockRaw = jest.fn();
const mockDb = jest.fn(() => ({}));
mockDb.raw = (...a) => mockRaw(...a);
mockDb.transaction = jest.fn(async (fn) => fn({ raw: mockRaw }));
jest.mock('../models/db', () => mockDb);

const mockRaiseWithReopen = jest.fn();
const mockCloseKeys = jest.fn();
const mockOpenMetadata = jest.fn();
jest.mock('../services/admin-alert-episodes', () => ({
  raiseAdminAlertWithReopen: (...a) => mockRaiseWithReopen(...a),
  closeAdminAlertKeys: (...a) => mockCloseKeys(...a),
  openAdminAlertMetadata: (...a) => mockOpenMetadata(...a),
}));

const ClickQuality = require('../services/ads/click-quality');

const NOW = new Date('2026-12-17T15:00:00.000Z'); // 10:00 AM ET
let savedEpisodesGate;

beforeEach(() => {
  jest.clearAllMocks();
  mockOpenMetadata.mockResolvedValue([]);
  savedEpisodesGate = process.env.GATE_ADMIN_ALERT_EPISODES;
  process.env.GATE_ADMIN_ALERT_EPISODES = 'true';
});

afterEach(() => {
  if (savedEpisodesGate === undefined) delete process.env.GATE_ADMIN_ALERT_EPISODES;
  else process.env.GATE_ADMIN_ALERT_EPISODES = savedEpisodesGate;
});

describe('weightedInvalidRate & completedETRange', () => {
  test('computes weighted invalid rate from click sums', () => {
    expect(ClickQuality._private.weightedInvalidRate(30, 10)).toBeCloseTo(0.25, 6);
    expect(ClickQuality._private.weightedInvalidRate(0, 0)).toBe(0);
    expect(ClickQuality._private.weightedInvalidRate(144, 13)).toBeCloseTo(13 / 157, 6);
  });

  test('excludes today (incomplete ET day) from completedETRange', () => {
    expect(ClickQuality._private.completedETRange(7, NOW)).toEqual({
      startDay: '2026-12-10',
      endDay: '2026-12-16',
    });
  });
});

describe('readCampaignHygiene', () => {
  test('flags Search campaigns with drifted location, network, or URL expansion settings and ignores non-Search', async () => {
    const customer = {
      query: jest.fn().mockResolvedValue([
        {
          campaign: {
            id: 1, name: 'Clean Search', advertising_channel_type: 2,
            geo_target_type_setting: { positive_geo_target_type: 7 }, // PRESENCE
            network_settings: { target_search_network: false, target_content_network: false },
            asset_automation_settings: [{ asset_automation_type: 11, asset_automation_status: 3 }], // OPTED_OUT
          },
        },
        {
          campaign: {
            id: 2, name: 'Drifted Search', advertising_channel_type: 'SEARCH',
            geo_target_type_setting: { positive_geo_target_type: 'PRESENCE_OR_INTEREST' },
            network_settings: { target_search_network: true, target_content_network: true },
            asset_automation_settings: [{ asset_automation_type: 'FINAL_URL_EXPANSION_TEXT_ASSET_AUTOMATION', asset_automation_status: 'OPTED_IN' }],
          },
        },
        {
          campaign: {
            id: 3, name: 'LSA Ignored', advertising_channel_type: 'LOCAL_SERVICES',
            geo_target_type_setting: { positive_geo_target_type: 'SEARCH_INTEREST' },
            network_settings: { target_search_network: true, target_content_network: true },
          },
        },
      ]),
    };

    const out = await ClickQuality.readCampaignHygiene(customer);
    expect(out.checked).toBe(2);
    expect(out.allOk).toBe(false);
    expect(out.campaigns[0]).toEqual({ id: '1', name: 'Clean Search', ok: true, issues: [] });
    expect(out.campaigns[1].ok).toBe(false);
    expect(out.campaigns[1].issues).toHaveLength(4);
  });

  test('flags missing location or network settings as unverified instead of Protected', async () => {
    const customer = {
      query: jest.fn().mockResolvedValue([
        { campaign: { id: 9, name: 'Partial Search', advertising_channel_type: 'SEARCH' } },
      ]),
    };
    const out = await ClickQuality.readCampaignHygiene(customer);
    expect(out.allOk).toBe(false);
    expect(out.campaigns[0].ok).toBe(false);
    expect(out.campaigns[0].issues).toHaveLength(3);
  });
});

describe('evaluateClickQualityAlert', () => {
  test('stays silent below $150 7-day spend even at 50% invalid clicks', async () => {
    mockRaw.mockResolvedValueOnce({
      rows: [{ id: 'c1', name: 'GBP Search', campaign_type: 'SEARCH', spend_7d: '35.00', clicks_7d: 10, invalid_7d: 10, rows_7d: 7, metadata_rows_7d: 7 }],
    });
    mockRaw.mockResolvedValueOnce({ rows: [] }); // advisory lock
    mockCloseKeys.mockResolvedValueOnce(0);

    const out = await ClickQuality.evaluateClickQualityAlert({ now: NOW });
    expect(out).toEqual({ outcome: 'clear', count: 0 });
    expect(mockRaiseWithReopen).not.toHaveBeenCalled();
  });

  test('does not raise or close when metadata coverage is incomplete', async () => {
    mockRaw.mockResolvedValueOnce({
      rows: [{ id: 'c1', name: 'Pest Fill', campaign_type: '2', spend_7d: '250.00', clicks_7d: 20, invalid_7d: 15, rows_7d: 7, metadata_rows_7d: 4 }],
    });
    const out = await ClickQuality.evaluateClickQualityAlert({ now: NOW });
    expect(out).toEqual({ outcome: 'incomplete', count: 0 });
    expect(mockRaiseWithReopen).not.toHaveBeenCalled();
    expect(mockCloseKeys).not.toHaveBeenCalled();
  });

  test('raises deduped alert when active Search campaign spends >= $150 and hits >= 25% invalid rate with >= 10 invalid clicks', async () => {
    mockRaw.mockResolvedValueOnce({
      rows: [{ id: 'c1', name: 'Pest Fill', campaign_type: 'SEARCH', spend_7d: '220.50', clicks_7d: 24, invalid_7d: 12, rows_7d: 7, metadata_rows_7d: 7 }],
    });
    mockRaw.mockResolvedValueOnce({ rows: [] }); // advisory lock
    mockRaiseWithReopen.mockResolvedValueOnce({ id: 'n1', deduped: false });

    const out = await ClickQuality.evaluateClickQualityAlert({ now: NOW });
    expect(out).toEqual({ outcome: 'raised', count: 1 });
    expect(mockRaiseWithReopen).toHaveBeenCalledTimes(1);
    const [cat, headline, why, opts] = mockRaiseWithReopen.mock.calls[0];
    expect(cat).toBe('system');
    expect(headline).toContain('Pest Fill');
    expect(why).toContain('33.3%');
    expect(opts.dedupeKey).toBe(ClickQuality.ALERT_KEY);
    expect(opts.bell).toBe(true);
    expect(opts.dedupeOpenOnly).toBeUndefined();
  });

  test('holds state under hysteresis only for campaigns already in the open alert', async () => {
    mockRaw.mockResolvedValueOnce({
      rows: [{ id: 'c1', name: 'Pest Fill', campaign_type: 'SEARCH', spend_7d: '220.00', clicks_7d: 35, invalid_7d: 10, rows_7d: 7, metadata_rows_7d: 7 }], // 10/45 = 22.2%
    });
    mockRaw.mockResolvedValueOnce({ rows: [] }); // advisory lock
    mockOpenMetadata.mockResolvedValueOnce([{ itemKeys: ['campaign:c1'] }]);

    const out = await ClickQuality.evaluateClickQualityAlert({ now: NOW });
    expect(out).toEqual({ outcome: 'held_hysteresis', count: 1 });
    expect(mockRaiseWithReopen).not.toHaveBeenCalled();
    expect(mockCloseKeys).not.toHaveBeenCalled();
  });

  test('does not let an unrelated campaign at 22% hold another recovered campaign alert open', async () => {
    mockRaw.mockResolvedValueOnce({
      rows: [
        { id: 'c1', name: 'Recovered Search', campaign_type: 'SEARCH', spend_7d: '220.00', clicks_7d: 95, invalid_7d: 5, rows_7d: 7, metadata_rows_7d: 7 },
        { id: 'c2', name: 'Unrelated Search', campaign_type: 'SEARCH', spend_7d: '220.00', clicks_7d: 35, invalid_7d: 10, rows_7d: 7, metadata_rows_7d: 7 },
      ],
    });
    mockRaw.mockResolvedValueOnce({ rows: [] }); // advisory lock
    mockOpenMetadata.mockResolvedValueOnce([{ itemKeys: ['campaign:c1'] }]);
    mockCloseKeys.mockResolvedValueOnce(1);

    const out = await ClickQuality.evaluateClickQualityAlert({ now: NOW });
    expect(out).toEqual({ outcome: 'closed', count: 0 });
    expect(mockCloseKeys).toHaveBeenCalledTimes(1);
  });

  test('closes alert once weighted invalid rate falls below 20%', async () => {
    mockRaw.mockResolvedValueOnce({
      rows: [{ id: 'c1', name: 'Pest Fill', campaign_type: 'SEARCH', spend_7d: '220.00', clicks_7d: 60, invalid_7d: 8, rows_7d: 7, metadata_rows_7d: 7 }], // 11.8%
    });
    mockRaw.mockResolvedValueOnce({ rows: [] }); // advisory lock
    mockCloseKeys.mockResolvedValueOnce(1);

    const out = await ClickQuality.evaluateClickQualityAlert({ now: NOW });
    expect(out).toEqual({ outcome: 'closed', count: 0 });
    expect(mockCloseKeys).toHaveBeenCalledWith(expect.anything(), [ClickQuality.ALERT_KEY], 'count_zero', expect.any(Object));
  });

  test('falls back to neutral alert copy when campaign name violates alert copy rules while keeping original name in detail', async () => {
    mockRaw.mockResolvedValueOnce({
      rows: [{ id: 'c2', name: 'Search [Brand]_v2', campaign_type: 'SEARCH', spend_7d: '250.00', clicks_7d: 20, invalid_7d: 10, rows_7d: 7, metadata_rows_7d: 7 }],
    });
    mockRaw.mockResolvedValueOnce({ rows: [] });
    mockRaiseWithReopen.mockResolvedValueOnce({ id: 'n2', deduped: false });

    const out = await ClickQuality.evaluateClickQualityAlert({ now: NOW });
    expect(out).toEqual({ outcome: 'raised', count: 1 });
    const [, headline, why, opts] = mockRaiseWithReopen.mock.calls[0];
    expect(headline).not.toContain('[');
    expect(why).not.toContain('[');
    expect(opts.detail).toContain('Search [Brand]_v2');
  });
});
