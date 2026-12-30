// The monthly web search for rebates on a real database, in a transaction that is rolled back. Every result is made up and nothing is sent.
const SKIP = !process.env.DATABASE_URL;
const d = SKIP ? describe.skip : describe;
jest.setTimeout(60000);

const { gates } = require('../config/feature-gates');

d('the monthly web search for rebates', () => {
  const ROLLBACK = new Error('rollback');
  const NOW = new Date('2027-01-04T13:00:00Z');
  let db; let search;

  beforeAll(() => { db = require('../models/db'); search = require('../services/price-scan/rebate-search'); });
  beforeEach(() => { process.env.GATE_REBATE_SEARCH = 'true'; });
  afterEach(() => { delete process.env.GATE_REBATE_SEARCH; });
  afterAll(() => db.destroy());

  const RESULT = { type: 'organic', title: 'Nisus spring rebate | Nisus Corporation', url: 'https://nisus.example/rebate', description: 'Pest control rebate on Zorvexone SC. March 1 - April 30, 2027.' };
  // Answers a post with one id a search, and a read with `items` for Nisus.
  const clientWith = (items) => ({
    configured: true,
    posts: [],
    async request(path, body) {
      if (body) { this.posts.push(body); return { tasks: body.map(({ tag }) => ({ id: `id-${tag}`, status_code: 20100, data: { tag } })) }; }
      return { tasks: [{ result: items && [{ items: (items || []).filter(({ brand = 'Nisus' }) => path.endsWith(`id-${brand}`)) }] }] };
    },
  });
  const clean = (fn) => expect(db.transaction(async (trx) => {
    await trx('rebate_money').del();
    await trx('rebate_programs').del();
    await trx('system_settings').where({ key: 'rebates.monthly_search' }).del();
    const run = (client, now = NOW) => search.searchForRebates({ conn: trx, now, today: now.toISOString().slice(0, 10), client });
    await fn({ trx, run });
    throw ROLLBACK;
  })).rejects.toBe(ROLLBACK);
  const week = (n) => new Date(NOW.getTime() + n * 7 * 86400000);

  test('asks once a month, one cheap search a brand and never more than the cap', () => clean(async ({ run }) => {
    const client = clientWith([]);
    await run(client);
    await run(client, week(1));
    await run(client, week(3));
    expect(client.posts).toHaveLength(1);
    expect(client.posts[0]).toHaveLength(66);
    expect(client.posts[0].every((task) => task.depth === 10 && task.resolve_poisoned_results === false && !task.priority)).toBe(true);
    await run(client, week(4));
    expect(client.posts).toHaveLength(2);
  }));

  test('a run that dies right after the searches were sent does not pay for them again', () => clean(async ({ run }) => {
    const client = clientWith([]);
    const { request } = client;
    client.request = async function dying(path, body) { await request.call(this, path, body); throw new Error('killed'); };
    await expect(run(client)).rejects.toThrow('killed');
    client.request = request;
    await run(client, week(1));
    expect(client.posts).toHaveLength(1);
  }));

  test('the next run adds a dated program we do not know, once, for the owner to decide', () => clean(async ({ trx, run }) => {
    await trx('products_catalog').insert({ name: 'Zorvexone SC', category: 'Insecticide', active: true });
    const client = clientWith([RESULT, { ...RESULT, url: 'https://store.example/nisus' }]);
    await run(client);
    expect(await run(client, week(1))).toEqual({ added: 1, asked: 0 });
    const rows = await trx('rebate_programs').select('name', 'source', 'confirmed', 'status', 'products', 'yearly');
    expect(rows).toEqual([{ name: 'Nisus spring rebate', source: 'search', confirmed: false, status: 'new', products: ['Zorvexone SC'], yearly: false }]);
  }));

  test('one we have already is not added again', () => clean(async ({ trx, run }) => {
    await trx('rebate_programs').insert({ slug: 'nisus', name: 'Nisus spring savings', opens_on: '2026-03-05', closes_on: '2026-05-05' });
    const client = clientWith([RESULT]);
    await run(client);
    expect(await run(client, week(1))).toMatchObject({ added: 0 });
  }));

  test('two brands on one site with deadlines close together are two programs, and a store keeps its name', () => clean(async ({ trx, run }) => {
    const url = 'https://google.com/goto?url=';
    const client = clientWith([{ ...RESULT, url: `${url}a` }, { ...RESULT, brand: 'Clarke', title: 'Clarke mosquito rebate', url: `${url}b` }, { ...RESULT, brand: 'SiteOne', title: 'SiteOne lawn rebate', url: `${url}c` }]);
    await run(client);
    await run(client, week(1));
    expect(await trx('rebate_programs').select('name', 'store').orderBy('name')).toEqual([
      { name: 'Clarke mosquito rebate', store: null }, { name: 'Nisus spring rebate', store: null }, { name: 'SiteOne lawn rebate', store: 'SiteOne' },
    ]);
  }));

  test('a maker our list calls by another name is known', () => clean(async ({ trx, run }) => {
    await trx('rebate_programs').insert({ slug: 'csi', name: 'CSI spring savings', opens_on: '2027-03-09', closes_on: '2027-04-30' });
    const client = clientWith([{ ...RESULT, brand: 'Control Solutions', title: 'Control Solutions spring rebate' }]);
    await run(client);
    expect(await run(client, week(1))).toMatchObject({ added: 0 });
  }));

  test('a one-time program that is over is listed again when it comes back, also on the same page', () => clean(async ({ trx, run }) => {
    await trx('rebate_programs').insert({ slug: 'old', name: 'Nisus spring rebate', url: RESULT.url, opens_on: '2026-03-01', closes_on: '2026-04-30', yearly: false });
    const client = clientWith([RESULT]);
    await run(client);
    expect(await run(client, week(1))).toMatchObject({ added: 1 });
  }));

  test('one page can hold programs of many makers, and a yearly one is known however old its dates are', () => clean(async ({ trx, run }) => {
    await trx('rebate_programs').insert([
      { slug: 'lip', name: 'Liphatech pallet deal', url: RESULT.url, opens_on: '2027-03-01', closes_on: '2027-04-30' },
      { slug: 'nis', name: 'Nisus spring rebate', url: 'https://nisus.example/old', opens_on: '2024-03-01', closes_on: '2024-04-30' },
    ]);
    const client = clientWith([RESULT, { ...RESULT, brand: 'Clarke', title: 'Clarke mosquito rebate' }]);
    await run(client);
    expect(await run(client, week(1))).toMatchObject({ added: 1 });
    expect(await trx('rebate_programs').whereLike('slug', 'search:%').pluck('name')).toEqual(['Clarke mosquito rebate']);
  }));

  test('answers that are not ready are read the week after', () => clean(async ({ run }) => {
    await run(clientWith(null));
    await run(clientWith(null), week(1));
    expect(await run(clientWith([RESULT]), week(2))).toMatchObject({ added: 1 });
  }));

  test('while the searches cannot be sent, the month is not used up', () => clean(async ({ run }) => {
    const client = clientWith([]);
    gates.seoIntelligence = false;
    try { expect(await run(client)).toBeNull(); } finally { gates.seoIntelligence = true; }
    await run(client, week(1));
    expect(client.posts).toHaveLength(1);
  }));

  test('with the switch off nothing is asked', () => clean(async ({ run }) => {
    delete process.env.GATE_REBATE_SEARCH;
    const client = clientWith([RESULT]);
    expect(await run(client)).toBeNull();
    expect(client.posts).toEqual([]);
  }));

  test.each([
    ['no end date', { description: 'Pest control rebate all season.' }],
    ['already over', { description: 'Pest control rebate. March 1 - April 30, 2026.' }],
    ['another trade', { title: 'Nisus rebate', description: 'Kitchen sale. March 1 - April 30, 2027.' }],
    ['another brand', { title: 'Zorvex rebate | Zorvex', description: 'Pest rebate. March 1 - April 30, 2027.' }],
    ['an ad', { type: 'paid' }],
  ])('leaves out a result with %s', (_why, change) => {
    expect(search.programIn({ ...RESULT, ...change }, 'Nisus', '2027-01-11')).toBeNull();
  });
});
