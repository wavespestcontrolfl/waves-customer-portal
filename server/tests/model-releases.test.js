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

const OLD_MODEL = ['model-old-1', 'Model Old 1', '2026-05-01T00:00:00Z'];
const anthropic = (...models) => ({ data: models.map(([id, label, created_at]) => ({ id, display_name: label, created_at })) });
const gemini = (...ids) => ({ models: ids.map((id) => ({ name: `models/${id}`, displayName: id, supportedGenerationMethods: ['generateContent'] })) });
const fetchWith = (routes) => async (url) => {
  const hit = Object.entries(routes).find(([host]) => url.includes(host));
  return hit ? { status: 200, text: async () => JSON.stringify(hit[1]) } : { status: 503, text: async () => '' };
};
const openai = (...models) => ({ data: models.map(([id, day]) => ({ id, created: Date.parse(day) / 1000 })) });
const openrouter = (...models) => ({ data: models.map(([id, name, day]) => ({ id, name, created: Date.parse(day) / 1000 })) });
// A source a test does not name answers with one old model, so the run is healthy.
const QUIET = { 'api.anthropic.com': anthropic(OLD_MODEL), 'api.openai.com': openai(['gpt-quiet', '2025-01-01']), googleapis: gemini('gemini-quiet'), 'openrouter.ai': openrouter(['x-ai/quiet', 'xAI: Quiet', '2025-01-01']) };
const run = (routes) => runModelReleaseCheck({ now: NOW, conn, fetchImpl: fetchWith({ ...QUIET, ...routes }) });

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
  const out = await run({ 'api.anthropic.com': anthropic(OLD_MODEL, RECENT, ['model-in-use-2', 'In Use', '2026-12-20T00:00:00Z']), googleapis: gemini('gemini-3.6-flash', 'gemini-9-new') });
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

test('a dark source fails the run, keeps what it knew, and never hides another maker\'s news', async () => {
  await run({ googleapis: gemini('gemini-3.6-flash') });
  const down = { status: 503 };
  const fetchImpl = async (url) => (url.includes('googleapis') ? { ...down, text: async () => '' } : fetchWith({ ...QUIET, 'api.anthropic.com': anthropic(OLD_MODEL, RECENT) })(url));
  await expect(runModelReleaseCheck({ now: NOW, conn, fetchImpl })).rejects.toThrow('model lists not read: gemini (http_503)');
  expect(notifyAdmin.mock.calls.map((c) => c[1])).toEqual(['System — look at Model New 3']);
  await run({ 'api.anthropic.com': anthropic(OLD_MODEL, RECENT), googleapis: gemini('gemini-3.6-flash') });
  expect(notifyAdmin).toHaveBeenCalledTimes(1);
});

test('a list that comes back empty counts as dark', async () => {
  await expect(run({ 'openrouter.ai': { models: [] } })).rejects.toThrow('openrouter (empty list)');
});

test('a bell that was not stored fails the run and is tried again', async () => {
  notifyAdmin.mockResolvedValueOnce(null);
  await expect(run({ 'api.anthropic.com': anthropic(OLD_MODEL, RECENT) })).rejects.toThrow('not persisted');
  expect(stored).toBeNull();
  expect((await run({ 'api.anthropic.com': anthropic(OLD_MODEL, RECENT) })).fresh).toHaveLength(1);
});

test('a voice, picture or transcription model rings from the maker\'s own list', async () => {
  const before = [['gpt-old', '2026-05-01'], ['gpt-live-1.1', '2026-05-02']];
  await run({ 'api.openai.com': openai(...before), googleapis: gemini('gemini-3.6-flash') });
  expect(notifyAdmin).not.toHaveBeenCalled();
  const live = { models: [...gemini('gemini-3.6-flash').models, { name: 'models/gemini-live-9', displayName: 'Gemini Live 9', supportedGenerationMethods: ['bidiGenerateContent'] }] };
  const out = await run({ 'api.openai.com': openai(...before, ['gpt-realtime-9', '2026-12-24'], ['gpt-image-9', '2026-12-24'], ['gpt-9-transcribe', '2026-12-24'], ['ft:gpt-old:waves', '2026-12-24']), googleapis: live });
  expect(out.fresh.map((m) => m.id).sort()).toEqual(['gemini-live-9', 'gpt-9-transcribe', 'gpt-image-9', 'gpt-realtime-9']);
});

test('the first run after the lists grew does not repeat what already rang, or ring for old models', async () => {
  stored = JSON.stringify({ openai: { 'gpt-6.2-new': '2026-12-22' }, gemini: { 'gemini-3.6-flash': '2026-12-22' } });
  const lists = {
    'api.openai.com': openai(['gpt-6.2-new', '2026-12-21'], ['tts-old', '2025-01-01'], ['gpt-live-9', '2026-12-23']),
    googleapis: gemini('gemini-3.6-flash', 'gemini-old-image'),
  };
  const out = await run(lists);
  expect(out.fresh.map((m) => m.id)).toEqual(['gpt-live-9']);
  await run(lists);
  expect(notifyAdmin).toHaveBeenCalledTimes(1);
});

test('Grok and Muse ring from the public list; other makers, variants and aliases do not', async () => {
  const old = ['x-ai/grok-4.7', 'xAI: Grok 4.7', '2026-09-21'];
  await run({ 'openrouter.ai': openrouter(old) });
  await run({ 'openrouter.ai': openrouter(old, ['x-ai/grok-4.8', 'xAI: Grok 4.8', '2026-12-24'], ['x-ai/grok-4.8:batch', 'xAI: Grok 4.8 (batch)', '2026-12-24'], ['meta/muse-9', 'Meta: Muse 9', '2026-12-24'], ['~x-ai/grok-latest', 'xAI Grok Latest', '2026-12-24'], ['other/model-1', 'Other: Model 1', '2026-12-24']) });
  expect(notifyAdmin).toHaveBeenCalledTimes(1);
  const [, headline, why, opts] = notifyAdmin.mock.calls[0];
  expect([headline, why]).toEqual(['System — look at 2 new AI models', 'New from Meta and xAI and not used by any job yet']);
  expect(opts.detail.split('\n').sort()).toEqual(['Grok 4.8', 'Muse 9']);
});

test('two releases hours apart on one day are two alerts, and a retry of one is the same alert', async () => {
  await run({ googleapis: gemini('gemini-1') });
  await run({ googleapis: gemini('gemini-1', 'gemini-9-a') });
  const saved = stored;
  await run({ googleapis: gemini('gemini-1', 'gemini-9-a', 'gemini-9-b') });
  stored = saved;
  await run({ googleapis: gemini('gemini-1', 'gemini-9-a', 'gemini-9-b') });
  const [first, second, retry] = notifyAdmin.mock.calls.map((c) => c[3].dedupeKey);
  expect(first).not.toBe(second);
  expect(retry).toBe(second);
});
