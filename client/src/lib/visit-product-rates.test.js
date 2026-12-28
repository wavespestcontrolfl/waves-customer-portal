import { describe, expect, it } from 'vitest';
import reference from '../../../server/config/tree-shrub-field-guide.json';
import { stopProducts, visitProductRates, visitProtocolForAsk } from './visit-product-rates';

const guideRows = (key, productId) => reference.products[key].mixRates.map((row) => ({ ...row, productId }));
const procedure = { name: 'Tree & Shrub', fieldGuide: { products: reference.products,
  mixRates: [...guideRows('snapshot', 'p-snap'), ...guideRows('dipel', 'p-dipel'), ...guideRows('copper', 'p-copper')] } };
const amounts = (id, extra) => visitProductRates({ procedure, addons: [] }, { id, ...extra }).map((rate) => rate.amounts);

it('gives a granular product its short dose and a sprayed one an amount for each tank it may go in', () => {
  expect(amounts('p-snap')).toEqual([['2.3–4.6 lb / 1,000 sq ft']]);
  const [trees, shrubs] = amounts('p-dipel');
  expect(trees.map((text) => text.replace(/^.* in /, 'in '))).toEqual(['in 1 gal', 'in 4 gal']);
  expect(shrubs).toEqual(['0.2 to 0.7 oz of product per 1,000 sq ft treated']);
});

it('gives only the picked tank, in the label spoons for a small sprayer', () => {
  const dipel = (gallons) => visitProductRates({ procedure, addons: [] }, { id: 'p-dipel' }, gallons)[0].amounts;
  expect(dipel(4)).toEqual(['4 – 8 tsp in 4 gal']);
  expect(dipel(1)).toEqual(['1 – 2 tsp in 1 gal']);
});

describe('one product at two strengths', () => {
  const oil = (product, amount, condition, extra) => ({ product, productId: 'oil', where: 'Shrubs', condition: `If you find: ${condition}`, perGallon: { amount, unit: 'fl oz' }, sprayers: ['bg', 'flowzone', 'rig'], ...extra });
  const rates = (gallons) => visitProductRates({ procedure: { fieldGuide: { mixRates: [
    oil('TriTek 1%', 1.28, 'Live crawlers', { labelWarning: 'Not in drought.', calibrationWarnings: ['Rig is not calibrated.'] }), oil('TriTek 1.5%', 1.92, 'Heavy scale'),
  ] } } }, { id: 'oil' }, gallons);

  it('says which strength is for what', () => {
    expect(rates().map((rate) => rate.where)).toEqual(['TriTek 1% · Live crawlers · Shrubs', 'TriTek 1.5% · Heavy scale · Shrubs']);
  });
  it('never rounds a single rate under its concentration', () => {
    expect(rates(1).map((rate) => rate.amounts)).toEqual([['1.28 fl oz in 1 gal'], ['1.92 fl oz in 1 gal']]);
    expect(rates(110)[0].amounts).toEqual(['141 fl oz in 110 gal']);
  });
  it('keeps the assigned sprayer warnings beside the label warning', () => {
    expect(rates().map((rate) => rate.warning)).toEqual(['Not in drought. · Rig is not calibrated.', null]);
  });
});

it('never invents a rate: an unmatched product has none and one with no label rate says so', () => {
  expect(amounts('someone-else')).toEqual([]);
  expect(visitProductRates({ procedure, addons: [] }, { id: 'p-copper' })[0].warning).toBe('Label rate not on file');
});

it('adds no second number to a product the plan has sized or that has a governed label rate', () => {
  expect(amounts('p-snap', { planned: { amount: 3, unit: 'lb' } })).toEqual([]);
  expect(amounts('p-snap', { governed: { rate: 'Fixture label rate' } })).toEqual([]);
});

it('reads an add-on product from its own service only', () => {
  const protocol = { procedure, addons: [{ name: 'Fire ant', serviceKey: 'area_addon_fire_ant', procedure: { mixRates: [{ product: 'Snapshot 2.5TG', productId: 'p-snap', where: 'Lawn', dose: '9 lb' }] } }] };
  expect(visitProductRates(protocol, { id: 'p-snap', addOnKey: 'fire_ant', source: 'Fire ant' })[0].amounts).toEqual(['9 lb']);
  expect(visitProductRates(protocol, { id: 'p-snap' })[0].amounts).toEqual(['2.3–4.6 lb / 1,000 sq ft']);
});

it('shows an ordinary added service its own rates, and names it when the visit uses the product too', () => {
  const pest = { name: 'Pest Control', serviceKey: 'pest_quarterly', procedure: { mixRates: [{ product: 'Demand CS', productId: 'p-demand', where: 'Outside walls', dose: '0.4 oz per gal' }, { product: 'Snapshot 2.5TG', productId: 'p-snap', where: 'Gravel', dose: '3 lb' }] } };
  expect(visitProductRates({ procedure, addons: [pest] }, { id: 'p-demand', addOnKey: null })).toMatchObject([{ where: 'Pest Control · Outside walls', amounts: ['0.4 oz per gal'] }]);
  const shared = visitProductRates({ procedure, addons: [pest] }, { id: 'p-snap', addOnKey: null });
  expect(shared).toHaveLength(2);
  expect(shared[0].where).not.toContain('Pest Control');
  expect(shared[1]).toMatchObject({ where: expect.stringContaining('Pest Control'), amounts: ['3 lb'] });
});

it('sends Waves AI the open card with its warnings, and nothing when the card is off', () => {
  const card = { enabled: true, visit: { month: 'Dec' }, protocol: { procedure, addons: [] },
    products: [{ id: 'p-snap', name: 'Snapshot 2.5TG', verdict: 'hold', verdictReason: 'Fixture storm.', order: { lastPrice: 40 } }] };
  const sent = visitProtocolForAsk(card);
  expect(sent).toMatchObject({ month: 'Dec', products: [{ product: 'Snapshot 2.5TG', warnings: ['Fixture storm.'] }] });
  expect(sent.products[0].rates[0].detail).toContain('2.3, 3.45 or 4.6 lb per 1,000 sq ft');
  expect(JSON.stringify(sent)).not.toContain('40');
  expect(visitProtocolForAsk({ enabled: false })).toBeNull();
  expect(visitProtocolForAsk(card, true)).toBeNull();
});

describe("a short form with no number in it", () => {
  const card = (summary, dose) => ({ procedure: { fieldGuide: { products: { m: { name: "Merit 2F", summary } }, mixRates: [{ product: "Merit 2F", productId: "m1", dose }] } } });
  it("shows the row's own dose, so the rate is never just a pointer to one", () => {
    expect(visitProductRates(card("Dose by plant size", "0.1 to 0.2 fl oz per inch"), { id: "m1" })[0].amounts).toEqual(["0.1 to 0.2 fl oz per inch"]);
    expect(visitProductRates(card("2 oz / small shrub", "Small shrubs: 2 oz each."), { id: "m1" })[0].amounts).toEqual(["2 oz / small shrub"]);
  });
});

it("leaves the stations and cartridges of a bait station card off the stop's own products, and lists every other product", () => {
  const products = ['Trelona ATBS Bait Station', 'Trelona Compressed Termite Bait Cartridges', 'Demand CS'].map((name) => ({ name }));
  const bait = { baitStations: { station: products[0], cartridge: products[1] } };
  const listed = (protocol) => stopProducts({ products, protocol }).map(({ name }) => name);
  expect(listed({ procedure: bait, addons: [] })).toEqual(['Demand CS']);
  expect(listed({ procedure: { name: 'Pest' }, addons: [{ procedure: bait }] })).toEqual(['Demand CS']);
  expect(listed({ procedure: { name: 'Pest' }, addons: [{ procedure: null }] })).toEqual(products.map(({ name }) => name));
  expect(stopProducts({})).toEqual([]);
});
