// Real migrated PostgreSQL, rolled back: the two shared counters of the daily limit on suggested replies.
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
const mockDb = {};
jest.mock('../models/db', () => mockDb);
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/llm-cost', () => ({ laneCosts: jest.fn(async () => ({ byLane: new Map(), priced: true })) }));
const { takeDraft, finishDraft, takeCheck, finishCheck } = require('../services/sms-draft-spend');

postgres('daily limit counters', () => {
  const NOON = { now: new Date('2026-12-28T17:00:00Z') };
  const DAY = '2026-12-28';
  const before = { ...process.env };
  let database;
  let trx;
  beforeAll(() => {
    const connection = process.env.DATABASE_URL;
    if (!['localhost', '127.0.0.1'].includes(new URL(connection).hostname)) throw new Error('Use disposable CI or a private local QA database');
    database = require('knex')({ client: 'pg', connection, pool: { min: 0, max: 2 } });
  });
  beforeEach(async () => {
    Object.assign(process.env, { GATE_LLM_CALL_LEDGER: 'true', GATE_LLM_COST_TRACKING: 'true', SMS_DRAFT_DAILY_CAP_USD: '0.5' });
    trx = await database.transaction();
    mockDb.raw = trx.raw.bind(trx);
    await trx('public_llm_daily_usage').where('bucket', 'like', 'sms-review-draft%').del();
  });
  afterEach(async () => { process.env = { ...before }; await trx.rollback(); });
  afterAll(() => database.destroy());

  const counts = async () => Object.fromEntries((await trx('public_llm_daily_usage').where('bucket', 'like', 'sms-review-draft%').where({ day: DAY })).map((row) => [row.bucket, row.count]));

  test('take, refuse and finish leave the right cents in both counters', async () => {
    expect([await takeDraft(NOON), await takeDraft(NOON), await takeDraft(NOON)]).toEqual([DAY, DAY, false]);
    await expect(counts()).resolves.toEqual({ 'sms-review-draft-cents': 40, 'sms-review-draft-open-cents': 40 });
    await finishDraft(false); // the refused one took nothing
    await finishDraft(DAY);
    await finishDraft(DAY);
    await finishCheck(await takeCheck(NOON));
    await expect(counts()).resolves.toEqual({ 'sms-review-draft-cents': 25, 'sms-review-draft-open-cents': 0 });
  });
});
