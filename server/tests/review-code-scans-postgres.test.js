// Real PostgreSQL (rolled back): scans of the /rv review codes for the Reviews page (owner 2026-12-21).
// CI runs a DB suite only when it carries this exact line (tests.yml greps for it).
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;

const { reviewCodeScans } = require('../services/review-code-scans');

postgres('review code scans', () => {
  let database;
  let trx;
  const daysAgo = (days) => new Date(Date.now() - days * 24 * 3600000);
  const code = async (name, clicks = []) => {
    const [row] = await trx('short_codes').insert({ code: name, target_url: 'https://example.test', kind: 'review' }).returning('id');
    if (clicks.length) await trx('short_code_clicks').insert(clicks.map((days) => ({ short_code_id: row.id, clicked_at: daysAgo(days) })));
  };

  beforeAll(() => { database = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 1 } }); });
  afterAll(() => database.destroy());
  beforeEach(async () => {
    trx = await database.transaction();
    await trx('short_codes').whereLike('code', 'review-%').del();
  });
  afterEach(() => trx.rollback());

  test('says nothing until the counting rows exist', async () => {
    await code('review-abc123', [1]); // someone else's short code
    expect(await reviewCodeScans(90, trx)).toBeNull();
  });

  test('counts each office inside the window, and a badge scan once in the total', async () => {
    await code('review-parrish', [1, 2, 200]);
    await code('review-venice');
    await code('review-tech-sample', [1]);
    await code('review-abc123', [1]);
    expect(await reviewCodeScans(90, trx)).toEqual({
      days: 90,
      scans: 2,
      offices: [{ name: 'Parrish', scans: 2 }, { name: 'Venice', scans: 0 }],
      badges: [{ tech: 'sample', scans: 1 }],
    });
  });
});
