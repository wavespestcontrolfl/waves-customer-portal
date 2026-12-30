// The bell for quoted SiteOne prices that are not held, on a real database. Every item and price here is made up.
jest.mock('../services/price-scan/price-watch', () => ({ runPriceWatch: jest.fn() }));

const SKIP = !process.env.DATABASE_URL;
const describeDb = SKIP ? describe.skip : describe;

describeDb('quoted prices not held: one standing bell', () => {
  const db = require('../models/db');
  const { runPriceWatch } = require('../services/price-scan/price-watch');
  const { tellBrokenQuotes, DEDUPE_KEY } = require('../services/price-scan/quote-alert');
  const now = new Date('2026-12-30T11:00:00Z');
  const item = (itemNumber, price, extra = {}) => ({
    itemNumber, name: `Zorvex ${itemNumber}`, price, on: '2026-12-23', billed: false, over: price - 50,
    quote: { price: 50, expiresOn: '2026-12-02', ended: true }, ...extra,
  });
  const rows = () => db('notifications').whereRaw("metadata->>'dedupeKey' = ?", [DEDUPE_KEY]);
  const tell = (...broken) => { runPriceWatch.mockResolvedValue({ broken }); return tellBrokenQuotes({ now }); };
  const clear = () => rows().del();

  beforeEach(clear);
  afterAll(async () => { await clear(); await db.destroy(); });

  test('names every item with its quote and its price, and says when the quote ended', async () => {
    expect(await tell(item('A', 60), item('B', 55, { billed: true }))).toBe(2);
    const [row, ...others] = await rows();
    expect(others).toEqual([]);
    expect(row).toMatchObject({ title: 'Inventory — check 2 SiteOne prices above the quote', body: 'Zorvex A is $60.00, quoted $50.00.', link: '/admin/price-match' });
    expect(row.detail).toBe('Zorvex A: quoted $50.00, ended December 2. SiteOne shows $60.00 on December 23\nZorvex B: quoted $50.00, ended December 2. Billed $55.00 on December 23');
  });

  test('a listing name an alert may not carry never keeps the bell from ringing', async () => {
    await tell(item('A', 60, { name: 'Zorvex Granules 50 lb. Bag' }));
    expect((await rows().first()).body).toBe('Zorvex Granules 50 lb Bag is $60.00, quoted $50.00.');
    await tell(item('A', 60, { name: 'Zorvex [QGCY] Granules' }));
    const row = await rows().first();
    expect(row.body).toBe('The biggest rise is $60.00, quoted $50.00.');
    expect(row.detail).toMatch(/^Zorvex \[QGCY\] Granules: /);
  });

  test('stays quiet while nothing changes, and rings again for a new item or a higher price', async () => {
    await tell(item('A', 60));
    const read = () => rows().update({ read_at: now });
    const isUnread = async () => (await rows().first()).read_at === null;
    await read();
    await tell(item('A', 60));
    expect(await isUnread()).toBe(false);
    await tell(item('A', 60), item('B', 55));
    expect(await isUnread()).toBe(true);
    await read();
    await tell(item('A', 65), item('B', 55));
    expect(await isUnread()).toBe(true);
    expect(await rows()).toHaveLength(1);
  });

  test('closes by itself once every quote is held, and a failed check closes nothing', async () => {
    await tell(item('A', 60));
    runPriceWatch.mockRejectedValue(new Error('no invoices'));
    expect(await tellBrokenQuotes({ now })).toBe(0);
    expect((await rows().first()).done_at).toBeNull();
    await tell();
    expect((await rows().first()).done_at).not.toBeNull();
  });
});
