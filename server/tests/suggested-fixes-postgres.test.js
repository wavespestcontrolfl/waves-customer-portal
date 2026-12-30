/** Suggested fixes in Agents (services/ai-incidents/suggested-fixes.js) on real Postgres, in a schema of its own: a waiting fix
 * would hold the bell of another suite open. Needs DATABASE_URL. */
const knex = require('knex');
const { randomUUID } = require('crypto');
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/intelligence-bar/approvals-bell', () => ({ ring: jest.fn(), settle: jest.fn() }));
const { ring } = require('../services/intelligence-bar/approvals-bell');

const SKIP = !process.env.DATABASE_URL;

(SKIP ? describe.skip : describe)('a suggested fix', () => {
  const schema = `suggested_fixes_${randomUUID().replaceAll('-', '')}`;
  let db;
  const Fixes = require('../services/ai-incidents/suggested-fixes');
  const owner = randomUUID();
  const commit = 'a'.repeat(40);
  const said = { title: 'Stop making a second lead?', from: 'A new lead for every call', to: 'One lead', tested: 5, right: 5, pr_number: 12, commit };
  let conn;
  let id;
  const row = () => conn('ai_fix_proposals').where({ id }).first();
  const suggest = (more = {}) => Fixes.suggestFix({ id: owner }, { id, ...said, ...more }, conn);
  const tap = (answer, at = commit) => Fixes.answer(owner, { key: `fix:${id}:${at}`, answer }, conn);

  beforeAll(async () => {
    db = knex({ client: 'pg', connection: process.env.DATABASE_URL, searchPath: [schema], pool: { min: 0, max: 3 } });
    await db.raw('CREATE SCHEMA ??', [schema]);
    for (const name of ['20261002170000_ai_incidents', '20261002190000_ai_fix_proposals', '20261230200000_ai_fix_suggestions']) await require(`../models/migrations/${name}`).up(db);
  });
  beforeEach(async () => {
    ring.mockClear();
    conn = await db.transaction();
    [{ id }] = await conn('ai_fix_proposals').insert({ area: 'calls', surface: 'call_records', failure_mode: 'repeated_leads', fix_kind: 'tool', evidence_count: 5, evidence_cutoff_at: new Date(), proposal: 'Sample' }).returning('id');
  });
  afterEach(() => conn.rollback());
  afterAll(async () => {
    await db.raw('DROP SCHEMA IF EXISTS ?? CASCADE', [schema]);
    await db.destroy();
  });

  test('waits on the owner only once a chat has built and tested it, and rings his bell', async () => {
    expect(await Fixes.waiting(conn)).toEqual([]);
    expect(await suggest()).toMatchObject({ saved: true });
    expect(await Fixes.waiting(conn)).toEqual([{ key: `fix:${id}:${commit}`, kind: 'fix', title: said.title, fact: '5 mistakes', from: said.from, to: said.to, rows: [{ label: 'Old mistakes it now gets right', value: '5 of 5' }] }]);
    expect(ring).toHaveBeenCalledWith(owner, `fix:${id}:${commit}`);
  });

  test('a yes is for the commit he saw; a newer one asks again and the old tap no longer counts', async () => {
    await suggest();
    expect(await Fixes.fixShipped({}, { id }, conn)).toMatchObject({ code: 'not_found' });
    expect(await tap('yes')).toBe(true);
    expect(await tap('no')).toBe(false);
    expect((await Fixes.listFixes({}, {}, conn)).fixes).toEqual([expect.objectContaining({ id, owner_answer: 'yes', status: 'pr_open' })]);
    await suggest({ commit: 'b'.repeat(40) });
    expect((await row()).owner_answer).toBeNull();
    expect(await tap('yes')).toBe(false);
    expect(await tap('yes', 'b'.repeat(40))).toBe(true);
    expect(await Fixes.fixShipped({}, { id }, conn)).toEqual({ saved: true });
    expect(await row()).toMatchObject({ status: 'shipped', pr_number: 12, reviewed_commit: 'b'.repeat(40) });
  });

  test('a newer suggestion saved while the old one is marked shipped is not shipped by the old yes', async () => {
    const [made] = await db('ai_fix_proposals').insert({ area: 'calls', surface: 'call_records', failure_mode: `synthetic_${owner.slice(0, 8)}`, fix_kind: 'tool', evidence_count: 5, evidence_cutoff_at: new Date(), proposal: 'Sample', status: 'pr_open', pr_number: 12, suggestion: JSON.stringify(said), owner_answer: 'yes' }).returning('id');
    const newer = await db.transaction();
    try {
      await Fixes.suggestFix({ id: owner }, { id: made.id, ...said, commit: 'b'.repeat(40) }, newer);
      const shipping = Fixes.fixShipped({}, { id: made.id }, db);
      await new Promise((resolve) => { setTimeout(resolve, 200); });
      await newer.commit();
      expect(await shipping).toMatchObject({ code: 'not_found' });
      expect(await db('ai_fix_proposals').where({ id: made.id }).first('status', 'owner_answer')).toEqual({ status: 'pr_open', owner_answer: null });
    } finally {
      if (!newer.isCompleted()) await newer.rollback();
      await db('ai_fix_proposals').where({ id: made.id }).del();
    }
  });

  test('a no ends it', async () => {
    await suggest();
    expect(await tap('no')).toBe(true);
    expect(await row()).toMatchObject({ status: 'dismissed', owner_answer: 'no' });
    expect((await Fixes.listFixes({}, {}, conn)).fixes).toEqual([]);
    expect(await suggest()).toMatchObject({ code: 'not_found' });
  });

  test.each([[{ tested: 0, right: 0 }], [{ right: 6 }], [{ commit: 'abc' }], [{ pr_number: null }], [{ title: ' ' }], [{ to: 'x'.repeat(121) }]])('refuses %p and saves nothing', async (more) => {
    expect(await suggest(more)).toMatchObject({ code: 'invalid_input' });
    expect((await row()).suggestion).toBeNull();
    expect(ring).not.toHaveBeenCalled();
  });

  test('an odd key or answer is not open', async () => {
    await suggest();
    for (const [key, answer] of [['fix:', 'yes'], [`fix:${id}`, 'yes'], [`fix:${id}:${commit}`, 'maybe'], [`fix:not-an-id:${commit}`, 'yes']]) expect(await Fixes.answer(owner, { key, answer }, conn)).toBe(false);
  });
});
