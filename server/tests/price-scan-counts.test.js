// What we buy by the piece (traps, stations, glue boards, dunks) is compared per piece, delivered, and never per ounce.
const {
  extractCountToken, packAmount, packToken, verifyMatch, offerFromSnapshot, packsOfSnapshot, pickVariantOffer,
} = require('../services/price-scan/extract');
const { findOpportunity, rankCandidates } = require('../services/price-scan/compare');
const { buildReportItem, scanProduct } = require('../services/price-scan/scanner');
const { savingsPctOf, perPackUnit } = require('../services/price-scan/mark-email');
const { offersOf } = require('../services/price-scan/shopping');
const { toScanSpec } = require('../services/price-scan/weekly-scan');
const { scoreVendorRows } = require('../routes/admin-inventory');

const PROOF = 'https://store.example/traps';
const TRAP = { id: 'p1', product_id: 'p1', name: 'Victor Rat Trap', productName: 'Victor Rat Trap', quantity: '12 count' };
const offer = (extra) => ({ name: 'Victor Rat Trap', price: 30, quantity: '12 count', source_url: PROOF, vendor_id: 'v1', vendor: 'Store', availability: 'in_stock', shipping: { amount: 0, basis: 'free' }, ...extra });

describe('the count a store title states', () => {
  test.each([
    ['Victor Rat Trap 12 count', '12 count'], ['Case of 12', '12 count'], ['12 Pack', '12 count'], ['T-Rex Rat Trap, 12-pack', '12 count'],
    ['72 per case', '72 count'], ['16/case', '16 count'], ['Glue Boards (72 ct)', '72 count'], ['Bait Station 10 stations', '10 count'],
    ['Case of 1,000', '1000 count'], ['Rat Trap - Each', '1 count'], ['Single trap', '1 count'], ['Pack of 12, 12 count', '12 count'],
  ])('%s', (title, count) => { expect(extractCountToken(title)).toBe(count); });

  test.each([
    'Victor Rat Trap', 'Victor M12 Pack', 'pack of 4 x 30 g', 'Case of 4 x 1 gal', '2 packs of 6', '6 packs of 12', '2 x 12 count', '6 Pack of 12 ct', 'Station, holds 6 blocks',
    'Demand CS', 'T-Rex 24-1-4', '3 x 5 ft mat', '$2.60 each', 'Case of 12, 6 count',
  ])('%s states none', (title) => { expect(extractCountToken(title)).toBeNull(); });

  test('a pack is ounces, or pieces, or unknown', () => {
    expect(packAmount('1.25 lb')).toEqual({ per: 'oz', amount: 20 });
    expect(packAmount('12 count')).toEqual({ per: 'each', amount: 12 });
    expect(packAmount('10 stations')).toEqual({ per: 'each', amount: 10 });
    for (const unknown of ['1 case', 'Each (1)', 'EA', '', null]) expect(packAmount(unknown)).toBeNull();
  });

  test('a weight in the title of something sold by the piece is not its pack', () => {
    expect(packToken('Glue Board 5 oz, 72 count', 'each')).toBe('72 count');
    expect(packToken('Bait 18 lb pail, 12 count', 'oz')).toBe('18 lb');
    expect(packToken('Bait blocks 12 count', 'oz')).toBeNull();
  });
});

describe('per piece, delivered', () => {
  test('the case of 72 beats our box of 12 only on what one piece costs with shipping', () => {
    const baseline = { price: 31.2, quantity: '12 count', shipping: { amount: 0, basis: 'free' } };
    const cheap = findOpportunity(baseline, [offer({ price: 144, quantity: '72 count' })], { minSavingsPct: 0.05, minSavingsUsd: 0 });
    expect(cheap.best).toMatchObject({ per: 'each', perUnit: 2, landedPerUnit: 2 });
    expect(cheap.savingsPerUnit).toBeCloseTo(0.6, 4);
    expect(cheap.estSavingsOnBaseline).toBe(7.2);
    const dear = findOpportunity(baseline, [offer({ price: 28.8, quantity: '12 count', shipping: { amount: 6, basis: 'flat' } })], { minSavingsUsd: 0 });
    expect(dear.isOpportunity).toBe(false);
  });

  test('a price per piece is never ranked against a price per ounce', () => {
    const mixed = [offer(), offer({ price: 0.5, quantity: '18 lb' })];
    expect(rankCandidates(mixed, { per: 'each' })).toHaveLength(1);
    expect(rankCandidates(mixed)).toHaveLength(1);
    expect(findOpportunity({ price: 31.2, quantity: '12 count' }, [offer({ price: 0.5, quantity: '18 lb' })]).best).toBeNull();
    expect(savingsPctOf({ baseline: { price: 31.2, quantity: '12 count' }, competitor: { price: 1, quantity: '18 lb' } })).toBeNull();
  });

  test('the ask shows the price of one piece', () => {
    expect(perPackUnit(30, '12 count')).toMatchObject({ unit: 'each' });
    expect(savingsPctOf({ baseline: { price: 30, quantity: '12 count', shipping: { amount: 0, basis: 'free' } }, competitor: { price: 144, quantity: '72 count', shipping: { amount: 0, basis: 'free' } } })).toBeCloseTo(0.2, 4);
  });

  test('"Find a better price" ranks the same two packs the same way', () => {
    const { mode, pool } = scoreVendorRows([
      { id: 'a', price: '30', quantity: '12 count' }, { id: 'b', price: '144', quantity: '72 count' },
    ], { container_size: '12 count' });
    expect(mode).toBe('count');
    expect(pool.map(({ row, rank }) => [row.id, rank])).toEqual([['b', 2], ['a', 2.5]]);
  });
});

describe('a store page', () => {
  const variants = [{ size: '12 Pack', price: 30 }, { size: '72 per case', price: 144 }];
  test('the variant with our count is read, an unnamed one is not', () => {
    expect(pickVariantOffer(variants, { target: { per: 'each', amount: 72 } })).toMatchObject({ price: 144, quantity: '72 count' });
    expect(pickVariantOffer(variants, { target: { per: 'each', amount: 71 } })).toBeNull();
    expect(pickVariantOffer([{ size: 'Default', price: 9 }], { target: { per: 'each', amount: 12 } })).toBeNull();
  });
  test('a page price is ours only when the title states our count', () => {
    const page = (title) => ({ jsonLd: [], priceTexts: ['$30.00'], title });
    const target = { per: 'each', amount: 12 };
    expect(offerFromSnapshot(page('Victor Rat Trap 12 Pack'), { target }).price).toBe(30);
    expect(offerFromSnapshot(page('Victor Rat Trap'), { target })).toBeNull();
    expect(packsOfSnapshot(page('Victor Rat Trap 6 Pack'), 'each')).toEqual([expect.objectContaining({ price: 30, quantity: '6 count' })]);
  });
  test('another count, or a weight, is another pack', () => {
    expect(verifyMatch({ name: 'Victor Rat Trap', quantity: '12 count' }, TRAP).signals.packSize).toBe(true);
    expect(verifyMatch({ name: 'Victor Rat Trap', quantity: '6 count' }, TRAP).matched).toBe(false);
    expect(verifyMatch({ name: 'Victor Rat Trap', quantity: '12 oz' }, TRAP).matched).toBe(false);
  });
  test('its price is kept without a price per ounce, and its other packs only on our basis', async () => {
    expect(buildReportItem(TRAP, offer())).toMatchObject({ quantity: '12 count', normalized_unit_price: null });
    expect(buildReportItem(TRAP, offer({ quantity: '1 case' }))).toBeNull();
    const other = [offer({ quantity: '6 count', price: 18 }), offer({ quantity: '12 oz', price: 3 })];
    const scan = await scanProduct(TRAP, [{ name: 'Store' }], { fetchCandidate: async () => offer({ other_packs: other }) });
    expect(scan.verified).toHaveLength(1);
    expect(scan.otherPacks.map((pack) => pack.quantity)).toEqual(['6 count']);
  });
});

test('SiteOne\'s own count is the pack we scan for; a bare number or a placeholder is not', () => {
  const row = { product_id: 'p1', name: 'Victor Rat Trap', siteone_price: '31.2', siteone_quantity: '12 count' };
  expect(toScanSpec(row, [])?.product.quantity).toBe('12 count');
  expect(toScanSpec({ ...row, siteone_quantity: '12' }, [])?.product.quantity ?? null).toBeNull();
  expect(toScanSpec({ ...row, siteone_quantity: 'Each (1)' }, [])?.product.quantity ?? null).toBeNull();
  expect(toScanSpec({ ...row, siteone_quantity: '1 each', container_size: '12 count' }, [])?.product.quantity ?? null).toBeNull();
});

test('Google Shopping: only a listing that states its count is compared', () => {
  const item = (title, price) => ({ title, price, currency: 'USD', seller: 'Store', delivery_info: { delivery_price: { current: 6 } } });
  const found = offersOf([item('Victor Rat Trap', 1), item('Victor Rat Trap 12 Pack', 30), item('Victor Rat Trap Case of 72', 138)], TRAP, { id: 'v9' });
  expect(found.map((one) => [one.quantity, one.landedPerUnit])).toEqual([['72 count', 2], ['12 count', 3]]);
});
