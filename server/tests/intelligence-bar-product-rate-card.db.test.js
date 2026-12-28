// The Arena question against the migrated catalog: the row the lawn program uses today, not a made-up one (owner 2026-12-26).
const SKIP = !process.env.DATABASE_URL;

(SKIP ? describe.skip : describe)('get_product_info on the migrated catalog', () => {
  const { executeTechTool } = require('../services/intelligence-bar/tech-tools');
  afterAll(() => require('../models/db').destroy());
  const ask = (product_name, more = {}) => executeTechTool('get_product_info', { product_name, ...more }, {});

  test('Arena in half a gallon is 6.2 g per 1,000 sq ft, in 4 gal', async () => {
    const result = await ask('Arena', { water_gal: 0.5 });
    expect(result.name).toBe('Arena 50 WDG');
    const chinch = result.uses.find(({ use }) => /chinch/i.test(use));
    expect(chinch.rates[0]).toMatchObject({ rate: '6.2 g per 1,000 sq ft', amount: '0.775 g', covers_sqft: 125 });
  });

  test('a misheard Arena is asked about', async () => {
    const result = await ask('arina');
    expect(result.close_names).toContain('Arena 50 WDG');
    expect(result.uses).toBeUndefined();
  });
});
