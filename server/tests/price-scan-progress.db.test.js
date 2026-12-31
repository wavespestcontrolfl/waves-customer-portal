const SKIP = !process.env.DATABASE_URL;
const d = SKIP ? describe.skip : describe;
jest.setTimeout(60000);

const { runScanMany } = require('../services/price-scan/scanner');

test('the scan hands over each product as soon as it is read', async () => {
  const seen = [];
  const specs = ['Zorvex', 'Quill'].map((name) => ({ product: { name }, vendors: [] })); // no store, so no browser
  const results = await runScanMany(specs, { onResult: async (spec, result) => { seen.push([spec, result]); } });
  expect(seen).toEqual(specs.map((spec, i) => [spec, results[i]]));
});

// Everything runs in a transaction that is rolled back.
d('a price check a release cut short', () => {
  const ROLLBACK = new Error('rollback');
  const MORNING = new Date('2026-12-30T11:00:00Z');
  const store = { vendor_id: 'v1', name: 'Shop', credentials: { password: 'store-login' } };
  const spec = (name, over = {}) => ({ product: { product_id: name, name, quantity: '78 oz', ...over }, vendors: [{ ...store, url: `https://shop.example/${name}` }] });
  const answer = (one) => ({ product: one.product, scan: { verified: [], otherPacks: [], skipped: [{ vendor: 'Shop', reason: 'no_candidate' }], page: one.product.name } });
  let db; let scanTheRest; let runWeeklyScan;
  beforeAll(() => {
    db = require('../models/db');
    ({ scanTheRest } = require('../services/price-scan/progress'));
    ({ runWeeklyScan } = require('../services/price-scan/weekly-scan'));
  });
  afterAll(async () => { await db.destroy(); });
  const inTrx = (fn) => expect(db.transaction(async (trx) => { await trx('price_scan_progress').del(); await fn(trx); throw ROLLBACK; })).rejects.toBe(ROLLBACK);
  // Reads the specs one by one, as the browser does, and stops for good at `stopAt`.
  const reader = (stopAt, answerOf = answer) => jest.fn(async (specs, { onResult }) => {
    const results = [];
    for (const one of specs) {
      if (one.product.name === stopAt) throw new Error('browser has been closed');
      results.push(answerOf(one));
      await onResult(one, results.at(-1));
    }
    return results;
  });
  const askedOf = (scanMany) => scanMany.mock.calls.flatMap(([specs]) => specs.map(({ product }) => product.name));
  const run = (trx, specs, scanMany, day = MORNING) => scanTheRest(specs, { scanMany, conn: trx, day, isFailed: ({ reason }) => reason === 'fetch_error', isStopping: () => false, scanOptions: {} });

  test('the next run reads only the rest, and answers for all of them in order', async () => {
    await inTrx(async (trx) => {
      const specs = ['A', 'B', 'C'].map((name) => spec(name));
      await expect(run(trx, specs, reader('B'))).rejects.toThrow('closed');
      const again = reader();
      const results = await run(trx, [specs[1], specs[0], specs[2]], again);
      expect(askedOf(again)).toEqual(['B', 'C']);
      expect(results.map(({ product, scan }) => [product.name, scan.page])).toEqual([['B', 'B'], ['A', 'A'], ['C', 'C']]);
      const done = reader();
      expect(await run(trx, specs, done)).toHaveLength(3);
      expect(done).not.toHaveBeenCalled();
    });
  });

  test('another day, a changed price or a new store link is read again', async () => {
    await inTrx(async (trx) => {
      const [first, saved, linked] = [spec('A'), spec('B', { savedAs: 'old' }), spec('C')];
      await run(trx, [first, saved, linked], reader());
      const again = reader();
      await run(trx, [first, spec('B', { savedAs: 'new' }), { ...linked, vendors: [{ ...store, url: 'https://shop.example/moved' }] }], again);
      expect(askedOf(again)).toEqual(['B', 'C']);
      const tomorrow = reader();
      await run(trx, [first], tomorrow, new Date('2026-12-31T11:00:00Z'));
      expect(askedOf(tomorrow)).toEqual(['A']);
      expect(await trx('price_scan_progress')).toHaveLength(1); // yesterday's is cleared
    });
  });

  test('a product one store failed on is read again after the rest, three times at most', async () => {
    await inTrx(async (trx) => {
      const specs = ['A', 'B', 'C'].map((name) => spec(name));
      const timedOut = (one) => ({ product: one.product, scan: { verified: [{ price: 5 }], skipped: [{ vendor: 'Slow', reason: 'fetch_error' }], page: one.product.name } });
      const answerOf = (one) => (one.product.name === 'A' ? timedOut(one) : answer(one));
      await expect(run(trx, specs, reader('B', answerOf))).rejects.toThrow('closed');
      const second = reader(null, answerOf);
      expect((await run(trx, specs, second)).map(({ product, scan }) => [product.name, scan.page])).toEqual([['A', 'A'], ['B', 'B'], ['C', 'C']]);
      expect(askedOf(second)).toEqual(['B', 'C', 'A']);
      const third = reader(null, answerOf);
      await run(trx, specs, third);
      expect(askedOf(third)).toEqual(['A']);
      const fourth = reader(null, answerOf);
      await run(trx, specs, fourth);
      expect(fourth).not.toHaveBeenCalled();
    });
  });

  test('neither the store login nor the long page text is saved', async () => {
    await inTrx(async (trx) => {
      await run(trx, [spec('A')], reader(null, (one) => ({ product: one.product, scan: { verified: [{ price: 5, text: 'long page' }], skipped: [] } })));
      const saved = JSON.stringify(await trx('price_scan_progress'));
      expect(saved).toContain('"price":5');
      expect(saved).not.toMatch(/store-login|long page/);
    });
  });

  test('a page read while the server stops, or that failed, is read again', async () => {
    await inTrx(async (trx) => {
      const specs = ['A', 'B', 'C'].map((name) => spec(name));
      const failed = (one) => ({ product: one.product, scan: { verified: [], skipped: [{ vendor: 'Shop', reason: 'fetch_error' }] } });
      const opts = {
        db: trx, specs, vendors: [store], vendorByName: async () => ({ id: 's1' }), scanTheRest, day: MORNING, attachLoginCredentials: async () => {},
        keepPrices: async () => 0, recordRun: async () => {}, pastAsks: { open: [], asked: [] }, emailNote: async () => {},
      };
      const stop = () => {};
      process.on('SIGTERM', stop);
      try {
        const cut = reader(null, (one) => {
          if (one.product.name === 'C') process.emit('SIGTERM');
          return one.product.name === 'B' ? failed(one) : answer(one);
        });
        expect(await runWeeklyScan({ ...opts, scanMany: cut })).toMatchObject({ ok: false, reason: 'interrupted' });
      } finally { process.removeListener('SIGTERM', stop); }
      const again = reader();
      expect(await runWeeklyScan({ ...opts, scanMany: again })).toMatchObject({ ok: true, scanned: 3 });
      expect(askedOf(again)).toEqual(['C', 'B']); // C was read during the stop, so it was not kept
    });
  });
});
