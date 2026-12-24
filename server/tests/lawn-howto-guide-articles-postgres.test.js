// Migration 20261224120000 on real Postgres. Runs inside a transaction that is always rolled back.
const SKIP = !process.env.DATABASE_URL;

(SKIP ? describe.skip : describe)('lawn how-to guide articles migration (real PG)', () => {
  const migration = require('../models/migrations/20261224120000_lawn_howto_guide_articles');
  const { applyTechnicianKbScope } = require('../services/knowledge/technician-categories');
  const PATHS = migration._ARTICLES.map((article) => article.path);
  let db;
  beforeAll(() => { db = require('../models/db'); });
  afterAll(async () => { if (db) await db.destroy(); });
  const rolledBack = async (work) => {
    const rollback = new Error('rollback');
    await expect(db.transaction(async (trx) => {
      await trx('knowledge_base').whereIn('path', PATHS).del();
      await work(trx);
      throw rollback;
    })).rejects.toBe(rollback);
  };
  const visible = (trx) => applyTechnicianKbScope(trx('knowledge_base')).whereIn('path', PATHS).orderBy('path').select('path', 'content');

  test('technicians can read both articles, and a second run adds nothing', () => rolledBack(async (trx) => {
    await migration.up(trx);
    expect((await visible(trx)).map((row) => row.path)).toEqual([...PATHS].sort());
    await migration.up(trx);
    expect(await visible(trx)).toHaveLength(2);
  }));

  test('an article the office already has at that path is left as it is', () => rolledBack(async (trx) => {
    await trx('knowledge_base').insert({ path: PATHS[0], slug: 'using-the-spreader', title: 'Office copy', content: 'Office text', visible_to_techs: true, active: true, status: 'active' });
    await migration.up(trx);
    expect((await visible(trx)).find((row) => row.path === PATHS[0]).content).toBe('Office text');
  }));
});
