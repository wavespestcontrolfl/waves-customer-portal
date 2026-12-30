const SKIP = !process.env.DATABASE_URL;
const d = SKIP ? describe.skip : describe;
jest.setTimeout(60000);

// Everything runs in a transaction that is rolled back.
d('what each store gave the price check', () => {
  const ROLLBACK = new Error('rollback');
  const at = (iso) => new Date(iso);
  let db; let recordRun; let latestStores;
  beforeAll(() => {
    db = require('../models/db');
    ({ recordRun, latestStores } = require('../services/price-scan/scan-runs'));
  });
  afterAll(async () => { await db.destroy(); });
  const inTrx = (fn) => expect(db.transaction(async (trx) => { await trx('price_scan_runs').del(); await fn(trx); throw ROLLBACK; })).rejects.toBe(ROLLBACK);

  test('a store has its newest answer, and on one day the run that got prices speaks for it', async () => {
    await inTrx(async (trx) => {
      const save = (stores, source, iso) => recordRun(stores, { conn: trx, source, now: at(iso) });
      await save({ Zorvex: { verified: 9, skipped: {} }, Old: { verified: 1, skipped: {} } }, 'server', '2026-12-20T11:00:00Z');
      await save({ Quill: { verified: 5, skipped: {} } }, 'server', '2026-12-29T11:00:00Z');
      await save({ Zorvex: { verified: 3, skipped: { no_candidate: 2 } } }, 'mac', '2026-12-30T09:00:00Z');
      await save({ Zorvex: { verified: 0, skipped: { blocked: 5 } }, Quill: { verified: 0, skipped: { unverified: 1, no_candidate: 4 } }, Packs: { verified: 0, otherPacks: 2, skipped: { unverified: 1 } } }, 'server', '2026-12-30T11:00:00Z');
      expect(await latestStores({ conn: trx, now: at('2026-12-30T15:00:00Z') })).toEqual([
        { store: 'Zorvex', prices: 3, reason: null, on: '2026-12-30' },
        { store: 'Packs', prices: 2, reason: null, on: '2026-12-30' },
        { store: 'Quill', prices: 0, reason: 'no_candidate', on: '2026-12-30' },
      ]);
    });
  });

  test('a store is listed for seven days to the minute', async () => {
    await inTrx(async (trx) => {
      const now = at('2026-12-30T22:00:00Z');
      await recordRun({ Fresh: { verified: 1, skipped: {} } }, { conn: trx, now: at('2026-12-23T22:01:00Z') });
      await recordRun({ Stale: { verified: 1, skipped: {} } }, { conn: trx, now: at('2026-12-23T21:59:00Z') });
      expect((await latestStores({ conn: trx, now })).map(({ store }) => store)).toEqual(['Fresh']);
    });
  });

  test('a run that read no store is not saved, and a failed save never throws', async () => {
    await inTrx(async (trx) => {
      expect(await recordRun({}, { conn: trx })).toBe(false);
      expect(await trx('price_scan_runs')).toEqual([]);
    });
    expect(await recordRun({ Quill: { verified: 1, skipped: {} } }, { conn: () => { throw new Error('no database'); } })).toBe(false);
  });
});
