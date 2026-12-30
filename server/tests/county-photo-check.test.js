jest.mock('../services/logger', () => ({ warn: jest.fn(), info: jest.fn(), error: jest.fn() }));
jest.mock('../services/notification-service', () => ({ notifyAdmin: jest.fn(async () => ({ id: 1 })) }));
jest.mock('../utils/cron-lock', () => ({ runExclusive: jest.fn((name, run) => run()) }));

const logger = require('../services/logger');
const { runExclusive } = require('../utils/cron-lock');
const { notifyAdmin } = require('../services/notification-service');
const { COUNTY_IMAGERY } = require('../services/roof-imagery-geometry');
const { runCountyPhotoCheck, weeklyTick } = require('../services/county-photo-check');

const NEXT = { manatee: COUNTY_IMAGERY.manatee.year + 1, sarasota: COUNTY_IMAGERY.sarasota.year + 1, charlotte: COUNTY_IMAGERY.charlotte.year + 1 };
const services = (...names) => ({ folders: [], services: names.map((name) => ({ name, type: 'ImageServer' })) });
// Each county's list as it reads today, drafts and odd sets included.
const TODAY = {
  mymanatee: { folders: ['2025', String(COUNTY_IMAGERY.manatee.year), 'current', `DRAFT${NEXT.manatee}`, 'POST_IAN_IMAGERY'], services: [] },
  scgov: services('Imagery2020s/SC2025', `Imagery2020s/SC${COUNTY_IMAGERY.sarasota.year}`, `Imagery2020s/SC${COUNTY_IMAGERY.sarasota.year}WM`),
  charlottecountyfl: services('Aerials/Aerials2022_Post_IAN', `Aerials/Aerials${COUNTY_IMAGERY.charlotte.year}`, 'Aerials/Raster2020'),
};
const run = (changed = {}) => runCountyPhotoCheck({
  fetchImpl: async (url) => {
    const lists = { ...TODAY, ...changed };
    const body = lists[Object.keys(lists).find((host) => url.includes(host))];
    return body ? { ok: true, json: async () => body } : { ok: false, status: 503 };
  },
});

beforeEach(() => notifyAdmin.mockClear().mockResolvedValue({ id: 1 }));

test('nothing rings while quotes use the newest set, drafts and storm flights included', async () => {
  await expect(run()).resolves.toEqual({ found: [] });
  expect(notifyAdmin).not.toHaveBeenCalled();
});

test.each([
  ['Manatee', 'manatee', { mymanatee: { folders: [String(NEXT.manatee)], services: [] } }],
  ['Sarasota', 'sarasota', { scgov: services(`Imagery2020s/SC${NEXT.sarasota}`) }],
  ['Charlotte', 'charlotte', { charlottecountyfl: services(`Aerials/Aerials${NEXT.charlotte}`) }],
])('a newer %s set rings one bell, keyed to that county and year', async (name, county, changed) => {
  await expect(run(changed)).resolves.toEqual({ found: [{ county, year: NEXT[county] }] });
  expect(notifyAdmin).toHaveBeenCalledTimes(1);
  const [, title, why, opts] = notifyAdmin.mock.calls[0];
  expect(title).toBe(`System — add ${name} County's ${NEXT[county]} photos`);
  expect(why).toContain(String(COUNTY_IMAGERY[county].year));
  expect(opts).toMatchObject({ bell: true, dedupeKey: `county-photos:${county}:${NEXT[county]}` });
});

test('a county that is down or lists nothing fails the run, and the others still ring', async () => {
  const changed = { mymanatee: null, scgov: services(`Imagery2020s/SC${NEXT.sarasota}`), charlottecountyfl: { error: { code: 499 } } };
  await expect(run(changed)).rejects.toThrow('Manatee (HTTP 503), Charlotte (no photo sets listed)');
  expect(notifyAdmin).toHaveBeenCalledTimes(1);
});

test('a bell that was not saved fails the run, so the next one tries again', async () => {
  notifyAdmin.mockResolvedValue(null);
  await expect(run({ scgov: services(`Imagery2020s/SC${NEXT.sarasota}`) })).rejects.toThrow('the bell was not saved');
});

test('the weekly tick holds its own lease and a failure never reaches the permit sync beside it', async () => {
  runExclusive.mockRejectedValueOnce(new Error('boom'));
  await expect(weeklyTick()).resolves.toBeUndefined();
  expect(runExclusive).toHaveBeenCalledWith('county-photo-check', expect.any(Function));
  expect(logger.error).toHaveBeenCalledWith('[county-photos] weekly check failed: boom');
});
