// Migration 20261224150000 on real Postgres. Runs inside a transaction that is always rolled back.
const SKIP = !process.env.DATABASE_URL;
if (!SKIP && !['127.0.0.1', 'localhost', '[::1]'].includes(new URL(process.env.DATABASE_URL).hostname)) throw new Error('This test requires a local database');

(SKIP ? describe.skip : describe)('product document links migration (real PG)', () => {
  const migration = require('../models/migrations/20261224150000_product_document_links');
  const STORAGE = 'https://s3-us-west-1.amazonaws.com/agrian-cg-fs1-production/pdfs/';
  const ROWS = {
    'links test taurus': { epa_reg_number: '53883-279', label_url: 'https://maker.example/taurus.pdf', sds_url: 'https://www.agrian.com/pdfs/Taurus_SC1h_MSDS.pdf' },
    'links test prodiamine': { epa_reg_number: '53883-429', label_url: null, sds_url: `${STORAGE}PRODIAMINE_65WDG_MSDS.pdf` },
    'links test suffoil': { epa_reg_number: '48813-1-68539', label_url: 'https://www.cdms.net/ldat/ld97D008.pdf', sds_url: 'https://www.cdms.net/ldat/mp97D004.pdf' },
  };
  let db;
  beforeAll(() => { db = require('../models/db'); });
  afterAll(async () => { if (db) await db.destroy(); });

  test('moves the dead links, touches nothing else, and undo never brings a dead link back', async () => {
    const rollback = new Error('rollback');
    await expect(db.transaction(async (trx) => {
      await trx('products_catalog').insert(Object.entries(ROWS).map(([name, row]) => ({ name, category: 'insecticide', ...row })));
      const read = async () => Object.fromEntries((await trx('products_catalog').whereIn('name', Object.keys(ROWS))
        .select('name', 'epa_reg_number', 'label_url', 'sds_url')).map(({ name, ...row }) => [name, row]));
      const moved = {
        'links test taurus': { ...ROWS['links test taurus'], sds_url: `${STORAGE}Taurus_SC1h_MSDS.pdf` },
        'links test prodiamine': ROWS['links test prodiamine'],
        'links test suffoil': { ...ROWS['links test suffoil'], label_url: 'https://assets.greenbook.net/13-37-36-31-07-2021-SuffOil-X_-_label.pdf' },
      };
      await migration.up(trx);
      expect(await read()).toEqual(moved);
      await migration.up(trx);
      expect(await read()).toEqual(moved);
      await migration.down(trx);
      expect(await read()).toEqual(moved);
      throw rollback;
    })).rejects.toBe(rollback);
  });
});
