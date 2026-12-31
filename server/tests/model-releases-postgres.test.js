/**
 * The new-model check's saved list (system_settings) and its bell against real
 * PostgreSQL, through the real notification service (skipped without
 * APP_TEST_DATABASE_URL). It removes the two rows it writes.
 */
const connection = process.env.APP_TEST_DATABASE_URL;
const postgres = connection ? describe : describe.skip;

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

postgres('new-model check (PostgreSQL)', () => {
  const NOW = new Date('2026-12-24T12:40:00Z');
  const saved = {};
  const ENV = ['DATABASE_URL', 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GATE_ADMIN_BELL_POLICY'];
  let db;
  let releases;

  beforeAll(() => {
    const target = new URL(connection);
    const privateQa = /^\/waves_qa_[a-f0-9]{32}$/.test(target.pathname);
    const ci = process.env.CI === 'true' && ['localhost', '127.0.0.1'].includes(target.hostname) && target.pathname === '/waves_test';
    if (!privateQa && !ci) throw new Error('Use a private QA or isolated CI database');
    for (const k of ENV) { saved[k] = process.env[k]; delete process.env[k]; }
    Object.assign(process.env, { DATABASE_URL: connection, GEMINI_API_KEY: 'k', GATE_ADMIN_BELL_POLICY: 'true' });
    db = require('../models/db');
    releases = require('../services/model-releases');
  });
  const bells = () => db('notifications').where({ recipient_type: 'admin' }).whereRaw("metadata->>'dedupeKey' like 'ai-model-releases:2026-12-24:%'");
  const row = () => db('system_settings').where({ key: releases.STATE_KEY });
  afterAll(async () => {
    await bells().del();
    await row().del();
    await db.destroy();
    for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  });

  test('the list is saved and read back, and a new model rings one unread bell', async () => {
    // Only Google answers here, so each run ends by naming the dark sources.
    const run = (...ids) => expect(releases.runModelReleaseCheck({
      now: NOW,
      fetchImpl: async (url) => (!url.includes('googleapis') ? { status: 503, text: async () => '' } : { status: 200, text: async () => JSON.stringify({ models: ids.map((id) => ({ name: `models/${id}`, displayName: id, supportedGenerationMethods: ['generateContent'] })) }) }),
    })).rejects.toThrow('model lists not read');
    expect(await row()).toHaveLength(0);
    await run('gemini-test-1');
    expect(await bells()).toHaveLength(0);
    await run('gemini-test-1', 'gemini-test-2');
    await run('gemini-test-1', 'gemini-test-2');
    const [bell, ...others] = await bells();
    expect(others).toHaveLength(0);
    expect(bell).toMatchObject({ category: 'agents', title: 'System — look at gemini-test-2', link: '/admin/agents?tab=models', read_at: null });
    expect(JSON.parse((await row().first('value')).value)).toEqual({ 'gemini-all': { 'gemini-test-1': '2026-12-24', 'gemini-test-2': '2026-12-24' } });
    // An hour later, another release on the same day is its own bell.
    await run('gemini-test-1', 'gemini-test-2', 'gemini-test-3');
    expect((await bells()).map((b) => b.title).sort()).toEqual(['System — look at gemini-test-2', 'System — look at gemini-test-3']);
  });
});
