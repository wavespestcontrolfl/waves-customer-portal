// The weekly rank check never stored a Parrish result: DataForSEO rejects the town by name. It also
// left a few other searches blank each week and never asked again.
jest.mock('../models/db', () => jest.fn());
jest.mock('../utils/cron-lock', () => ({ runExclusive: jest.fn(async (_key, task) => task()) }));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/seo/dataforseo', () => ({ configured: true, serpOrganic: jest.fn(), isPaymentRequired: jest.fn(() => false) }));
jest.mock('../services/owner-alerts', () => ({ recordOwnerAlert: jest.fn(async () => ({ ok: true })) }));
jest.mock('../services/ops-digest', () => ({ resolveOpsDigest: jest.fn(async () => 0) }));

const db = require('../models/db');
const dataforseo = require('../services/seo/dataforseo');
const tracker = require('../services/seo/rank-tracker');

const page = { tasks: [{ result: [{ items: [{ type: 'organic', rank_group: 4, domain: 'www.wavespestcontrol.com', url: 'https://www.wavespestcontrol.com/' }] }] }] };
const kw = (id, city) => ({ id, keyword: `pest control ${id}`, primary_city: city });
let keywords;

beforeEach(() => {
  jest.clearAllMocks();
  dataforseo.serpOrganic.mockReset();
  dataforseo.isPaymentRequired.mockReset().mockReturnValue(false);
  db.mockImplementation((table) => {
    const q = { where: () => q, orderBy: () => q, first: async () => null, then: (ok, bad) => Promise.resolve(table === 'seo_target_keywords' ? keywords : []).then(ok, bad) };
    return q;
  });
  db.raw = jest.fn(async (sql, b) => (String(sql).includes('SELECT k.keyword') ? { rows: [] } : { rows: [{ organic_position: b[2], map_pack_position: b[3], ai_overview_cited: b[5] }] }));
});

test('Parrish is searched by map point, every other town by name', async () => {
  keywords = [kw('a', 'Parrish'), kw('b', 'Venice'), kw('c', null)];
  dataforseo.serpOrganic.mockResolvedValue(page);
  await expect(tracker.trackRanks(1)).resolves.toMatchObject({ tracked: 3 });
  expect(dataforseo.serpOrganic.mock.calls.map((c) => c[1])).toEqual([
    '27.5743,-82.4276,200', 'Venice,Florida,United States', 'Bradenton,Florida,United States',
  ]);
});

test('the Parrish request DataForSEO receives has a map point with an accepted radius', async () => {
  const real = jest.requireActual('../services/seo/dataforseo');
  const request = jest.spyOn(real, 'request').mockResolvedValue(page);
  try {
    keywords = [kw('a', 'Parrish')];
    dataforseo.serpOrganic.mockImplementation((...args) => real.serpOrganic(...args));
    await tracker.trackRanks(1);
    const [, [task]] = request.mock.calls[0];
    expect(task.location_coordinate).toBe('27.5743,-82.4276,200');
    expect(task).not.toHaveProperty('location_name');
  } finally { request.mockRestore(); }
});

test('a blank search is asked once more, after the rest', async () => {
  keywords = [kw('a', 'Venice'), kw('b', 'Sarasota')];
  dataforseo.serpOrganic.mockResolvedValueOnce(null).mockResolvedValue(page);
  await expect(tracker.trackRanks(1)).resolves.toMatchObject({ tracked: 2 });
  expect(dataforseo.serpOrganic.mock.calls.map((c) => c[0])).toEqual(['pest control a', 'pest control b', 'pest control a']);
});

test('a search that stays blank is not asked a third time, and one run retries at most 25', async () => {
  keywords = Array.from({ length: 40 }, (_, i) => kw(String(i), 'Venice'));
  dataforseo.serpOrganic.mockResolvedValue(null);
  await expect(tracker.trackRanks(1)).resolves.toMatchObject({ tracked: 0 });
  expect(dataforseo.serpOrganic).toHaveBeenCalledTimes(65);
});

test('running out of credit during the retries stops the run', async () => {
  keywords = [kw('a', 'Venice'), kw('b', 'Venice')];
  dataforseo.serpOrganic.mockResolvedValue(null);
  dataforseo.isPaymentRequired.mockImplementation(() => dataforseo.serpOrganic.mock.calls.length >= 3);
  await tracker.trackRanks(1);
  expect(dataforseo.serpOrganic).toHaveBeenCalledTimes(3);
});
