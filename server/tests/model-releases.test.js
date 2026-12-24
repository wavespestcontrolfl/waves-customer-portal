// New-model alert: what counts as new, what the bell says, and that a failure
// never loses the news. Provider lists come through the real model-discovery
// with an injected fetch; the settings row is an in-memory stand-in.
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ warn: jest.fn(), info: jest.fn(), error: jest.fn() }));
jest.mock('../services/notification-service', () => ({ notifyAdmin: jest.fn(async () => ({ id: 1 })) }));
jest.mock('../services/model-switchboard', () => ({
  getSwitchboard: () => ({ lanes: [{ primary: { model: 'model-in-use-2' }, fallback: null, retry: null, also: [] }], selectors: [{ current: 'gemini-3.8-flash' }] }),
}));

const { notifyAdmin } = require('../services/notification-service');
const { runModelReleaseCheck, releaseKey, STATE_KEY } = require('../services/model-releases');

const NOW = new Date('2026-12-24T12:40:00Z');
const KEYS = ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_API_KEY'];
let saved;
let stored;

function conn(table) {
  expect(table).toBe('system_settings');
  return {
    where: ({ key }) => ({ first: async () => (key === STATE_KEY && stored ? { value: stored } : undefined) }),
    insert: (row) => ({ onConflict: () => ({ merge: async () => { stored = row.value; } }) }),
  };
}

const anthropic = (...models) => ({ data: models.map(([id, label, created_at]) => ({ id, display_name: label, created_at })) });
const gemini = (...ids) => ({ models: ids.map((id) => ({ name: `models/${id}`, displayName: id, supportedGenerationMethods: ['generateContent'] })) });
const fetchWith = (routes) => async (url) => {
  const hit = Object.entries(routes).find(([host]) => url.includes(host));
  return hit ? { status: 200, text: async () => JSON.stringify(hit[1]) } : { status: 503, text: async () => '' };
};
const run = (routes) => runModelReleaseCheck({ now: NOW, conn, fetchImpl: fetchWith(routes) });

const OLD = ['model-old-1', 'Model Old 1', '2026-05-01T00:00:00Z'];
const RECENT = ['model-new-3', 'Model New 3', '2026-12-10T00:00:00Z'];

beforeEach(() => {
  saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
  KEYS.forEach((k) => { process.env[k] = 'k'; });
  stored = null;
  notifyAdmin.mockClear();
  notifyAdmin.mockResolvedValue({ id: 1 });
});
afterEach(() => KEYS.forEach((k) => { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }));

test('the first run rings only for a recently dated model, and never for one already in use', async () => {
  const out = await run({ 'api.anthropic.com': anthropic(OLD, RECENT, ['model-in-use-2', 'In Use', '2026-12-20T00:00:00Z']), googleapis: gemini('gemini-3.6-flash', 'gemini-9-new') });
  expect(out.fresh.map((m) => m.id)).toEqual(['model-new-3']);
  expect(notifyAdmin).toHaveBeenCalledTimes(1);
  const [category, headline, why, opts] = notifyAdmin.mock.calls[0];
  expect([category, headline, why]).toEqual(['agents', 'System — look at Model New 3', 'Anthropic released it and no job uses it yet']);
  expect(opts).toMatchObject({ bell: true, link: '/admin/agents?tab=models' });
});

test('a second run with the same lists stays silent; an undated model added later rings', async () => {
  await run({ googleapis: gemini('gemini-3.6-flash') });
  await run({ googleapis: gemini('gemini-3.6-flash') });
  expect(notifyAdmin).not.toHaveBeenCalled();
  await run({ googleapis: gemini('gemini-3.6-flash', 'gemini-9-new') });
  expect(notifyAdmin.mock.calls[0][1]).toBe('System — look at gemini-9-new');
});

test('snapshots and aliases of a seen model are not news, and several ids of one release ring once', async () => {
  await run({ googleapis: gemini('gemini-3.6-flash') });
  await run({ googleapis: gemini('gemini-3.6-flash', 'gemini-3.6-flash-001', 'gemini-3.6-flash-latest', 'gemini-9-new-20261220', 'gemini-9-new') });
  expect(notifyAdmin).toHaveBeenCalledTimes(1);
  expect(notifyAdmin.mock.calls[0][3].detail).toBe('gemini-9-new');
  expect(releaseKey('model-4-5-20251001')).toBe('model-4-5');
});

test('several new models share one bell', async () => {
  await run({ googleapis: gemini('gemini-3.6-flash') });
  await run({ googleapis: gemini('gemini-3.6-flash', 'gemini-9-a', 'gemini-9-b') });
  expect(notifyAdmin).toHaveBeenCalledTimes(1);
  expect(notifyAdmin.mock.calls[0].slice(1, 3)).toEqual(['System — look at 2 new AI models', 'New from Google and not used by any job yet']);
});

test('a provider outage changes nothing, so its models are not all news the next day', async () => {
  await run({ googleapis: gemini('gemini-3.6-flash') });
  const before = stored;
  expect(await run({})).toEqual({ checked: 0, fresh: [] });
  expect(stored).toBe(before);
  await run({ googleapis: gemini('gemini-3.6-flash') });
  expect(notifyAdmin).not.toHaveBeenCalled();
});

test('a bell that was not stored fails the run and is tried again', async () => {
  notifyAdmin.mockResolvedValueOnce(null);
  await expect(run({ 'api.anthropic.com': anthropic(OLD, RECENT) })).rejects.toThrow('not persisted');
  expect(stored).toBeNull();
  expect((await run({ 'api.anthropic.com': anthropic(OLD, RECENT) })).fresh).toHaveLength(1);
});
