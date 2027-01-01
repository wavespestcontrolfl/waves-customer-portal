// Owner 2026-12-26: "I asked twice about the Arena rates ... and he gave me 2 answers, but for the wrong products."
// get_product_info gives the mix calculator's own amounts, for any product, and never an amount for a guessed name.
let mockCatalog = [];
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/truck-limits', () => ({ withOwnStock: async (_technicianId, products) => products })); // one truck: truck-limits.db.test.js has two
jest.mock('../models/db', () => jest.fn((table) => (String(table).startsWith('product_aliases')
  ? { join: () => ({ where: () => ({ select: async () => [] }) }) }
  : {
    whereILike: (_column, like) => ({ orderBy: async () => mockCatalog.filter((row) => row.name.toLowerCase().includes(like.slice(1, -1).toLowerCase())) }),
    where: () => ({ select: async () => mockCatalog }),
  })));

const { executeTechTool } = require('../services/intelligence-bar/tech-tools');
const { CHINCH_USE } = require('../models/migrations/20261226110000_arena_once_a_year');

const VERIFIED = '2026-07-01T00:00:00Z';
const GRUB_USE = { ...CHINCH_USE, site: 'turf_grubs', siteLabel: 'Lawn grubs', carrierGalPer1000: 2, note: null };
const ARENA = { name: 'Arena 50 WDG', active: true, label_verified_at: VERIFIED, service_lines: ['lawn'], use_site_rates: [CHINCH_USE] };
const ARTAVIA = { name: 'Artavia 2 SC (Azoxy)', active: true, label_verified_at: VERIFIED };
const NUTRA = { name: 'Nutra-TECH', active: true, label_verified_at: VERIFIED };
const TECH = { techId: 'tech-1', techName: null };
const ask = (input, context = {}) => executeTechTool('get_product_info', { product_name: 'arena', ...input }, context);

const gateBefore = process.env.GATE_LAWN_V13;
afterAll(() => { if (gateBefore === undefined) delete process.env.GATE_LAWN_V13; else process.env.GATE_LAWN_V13 = gateBefore; });
beforeEach(() => { process.env.GATE_LAWN_V13 = 'true'; mockCatalog = [ARENA, ARTAVIA, NUTRA]; });

test.each([['the office', {}], ['a technician', TECH]])('Arena in half a gallon, for %s: the program rate, 4 gal per 1,000 sq ft, once a year', async (_who, context) => {
  const result = await ask({ water_gal: 0.5 }, context);
  expect(result.name).toBe('Arena 50 WDG');
  expect(result.uses.map(({ use }) => use)).toEqual(['Chinch bugs', 'Grubs']);
  expect(result.uses[1].rates).toEqual([expect.objectContaining({ rate: '8.3 g per 1,000 sq ft', amount: '1.04 g', covers_sqft: 125 })]);
  expect(result.uses[0]).toMatchObject({ water: '4 gal per 1,000 sq ft' });
  expect(result.uses[0].rates[0]).toMatchObject({ step: 'Low', start_here: true, rate: '6.2 g per 1,000 sq ft', amount: '0.775 g', water_gal: 0.5, covers_sqft: 125 });
  expect(result.uses[0].rates.map(({ step }) => step)).toEqual(['Low', 'Medium', 'High']);
  expect(result.yearly_limit).toBe('1 application per lawn per year');
  expect(result.conditions).toContain('Once a year on each lawn');
  expect(result.rate_note).toBeUndefined();
});

test('an area gives the amount and the water; with neither there is only the rate', async () => {
  expect((await ask({ area_sqft: 2000 })).uses[0].rates[0]).toMatchObject({ amount: '12.4 g', water_gal: 8, covers_sqft: 2000 });
  expect((await ask({})).uses[0].rates[0].amount).toBeUndefined();
});

test('each use is sized with its own water', async () => {
  mockCatalog = [{ ...ARENA, name: 'Arena Pro WDG', use_site_rates: [CHINCH_USE, GRUB_USE] }];
  const { uses } = await ask({ product_name: 'Arena Pro WDG', water_gal: 4 });
  expect(uses.map((one) => [one.use, one.rates[0].amount, one.rates[0].covers_sqft])).toEqual([['Lawn chinch bugs (4 gal/1k)', '6.2 g', 1000], ['Lawn grubs', '12.4 g', 2000]]);
});

test('a misheard name comes back as names to ask about, with no rate', async () => {
  const result = await ask({ product_name: 'arina', water_gal: 0.5 });
  expect(result.close_names[0]).toBe('Arena 50 WDG');
  expect(result.uses).toBeUndefined();
  expect((await ask({ product_name: 'zzzqqq' })).close_names).toBeUndefined();
});

test('a label nobody checked: the office is warned, a technician gets no rate', async () => {
  mockCatalog = [{ ...ARENA, label_verified_at: null }];
  expect((await ask({})).warnings.join()).toMatch(/on the container label/);
  const forTech = await ask({}, TECH);
  expect(forTech.uses).toBeUndefined();
  expect(forTech.rate_note).toMatch(/No rate available/);
});

test('an office-only product gives a technician no rate; a product no longer used gives nobody one', async () => {
  mockCatalog = [{ ...ARENA, tech_selectable: false }, { name: 'Atticus Talak 7.9', active: true, label_verified_at: VERIFIED }];
  expect(await ask({}, TECH)).toEqual({ error: expect.stringMatching(/not a product technicians use/), hidden: true });
  expect((await ask({})).name).toBe(ARENA.name);
  const talak = await ask({ product_name: 'talak' });
  expect(talak.uses).toBeUndefined();
  expect(talak.not_used).toMatch(/no longer use/);
});

test('a hidden product is not offered to a technician as a choice, and nothing is picked in its place', async () => {
  mockCatalog = [{ name: 'Alpine Fly Bait', active: true, tech_selectable: false }, { name: 'Alpine WSG', active: true, tech_selectable: true, label_verified_at: VERIFIED }];
  expect(await ask({ product_name: 'alpine' }, TECH)).toMatchObject({ ambiguous: true, candidates: ['Alpine WSG'] });
  expect((await ask({ product_name: 'alpine' })).candidates).toEqual(['Alpine Fly Bait', 'Alpine WSG']);
  mockCatalog = [{ name: 'Alpine Fly Bait', active: false, tech_selectable: false }];
  expect((await ask({ product_name: 'alpine' }, TECH)).retired_matches).toEqual([]);
});

test('an mL rate is never read out', async () => {
  mockCatalog = [{ name: 'Quali-Pro Abamectin 0.15 EC', active: true, label_verified_at: VERIFIED }];
  const result = await ask({ product_name: 'abamectin', water_gal: 4 });
  expect(result.uses).toBeUndefined();
  expect(result.rate_note).toMatch(/No rate available/);
});

test('the lawn program yearly limit is left out while that program is off', async () => {
  process.env.GATE_LAWN_V13 = 'false';
  expect((await ask({})).yearly_limit).toBeUndefined();
});

test('the nine lawn products size a tank from the water the owner set: 2 gal per 1,000 sq ft, and 1 for Celsius alone', async () => {
  const names = ['Velista', 'Artavia 2 SC (Azoxy)', 'Celsius WG', 'Tetrino Insecticide', 'Dimension 2EW Dithiopyr 24% Pre-Emergent Liquid Herbicide', 'Acelepryn Insecticide', 'Blindside Herbicide', 'Dismiss 64 oz', 'Dispatch Sprayable Wetting Agent'];
  for (const name of names) {
    mockCatalog = [{ name, active: true, label_verified_at: VERIFIED }];
    const { uses } = await ask({ product_name: name, water_gal: 4 });
    for (const use of uses) {
      const gallons = use.use === 'Weed spots, Celsius alone' ? 1 : 2;
      expect([name, use.water]).toEqual([name, `${gallons} gal per 1,000 sq ft`]);
      for (const { amount, covers_sqft } of use.rates) expect([Boolean(amount), covers_sqft]).toEqual([true, 4000 / gallons]);
    }
  }
});

test('Velista starts at 14.2 g for large patch, Acelepryn is for caterpillars only, and Dismiss says not on sand', async () => {
  const card = async (name) => { mockCatalog = [{ name, active: true, label_verified_at: VERIFIED }]; return (await ask({ product_name: name, water_gal: 4 }, TECH)).uses; };
  const velista = await card('Velista');
  const large = velista.find(({ use }) => use === 'Large patch');
  expect(large.rates.map(({ rate }) => parseFloat(rate))).toEqual([14.2, 17, 19.8]);
  expect(large.rates[0]).toMatchObject({ start_here: true, amount: '28.4 g' });
  expect(velista.find(({ use }) => use === 'Brown patch').rates.map(({ rate }) => parseFloat(rate))).toEqual([8.5, 11.3, 14.2]);
  const acelepryn = await card('Acelepryn Insecticide');
  expect(acelepryn.map(({ use }) => use)).toEqual(['Caterpillars (armyworms, cutworms, sod webworms)']);
  expect(acelepryn[0].note).toMatch(/caterpillars only/i);
  expect((await card('Dismiss 64 oz'))[0].warning).toMatch(/sand with under 1% organic matter/);
});

test('Primo Maxx, Chelated Iron Plus and Dimension 18-0-10 give the label rates, under the catalog\'s names', async () => {
  const DIMENSION = 'LESCO Dimension 0.21% 18-0-10 50% PolyPlus OPTI45 MOP Pre-Emergent Plus Fertilizer';
  const card = async (name) => { mockCatalog = [{ name, active: true, label_verified_at: VERIFIED }]; return (await ask({ product_name: name, water_gal: 6 }, TECH)).uses; };
  const ratesOf = ({ rates }) => rates.map(({ rate }) => parseFloat(rate));
  for (const name of ['Primo Maxx', 'Primo Maxx Plant Growth Regulator for Turf']) {
    const [use, ...others] = await card(name);
    expect([use.use, others.length, ratesOf(use)]).toEqual(['St. Augustine lawn', 0, [0.1, 0.125, 0.15]]);
    expect(use.rates[0]).toMatchObject({ start_here: true, covers_sqft: 3000 });
  }
  for (const name of ['LESCO Chelated Iron Plus', 'LESCO 12-0-0 Chelated Iron Plus']) {
    const [use] = await card(name);
    expect(ratesOf(use)).toEqual([6, 7.5, 9]);
    expect(use.rates[0]).toMatchObject({ start_here: true, amount: '12 fl oz', covers_sqft: 2000 });
  }
  expect((await card(DIMENSION)).map((use) => [use.use, ...ratesOf(use)])).toEqual([['Before crabgrass comes up', 4.04], ['Crabgrass just coming up', 5.46]]);
});

test('the seventeen products added on 2026-12-28 give a technician their label rates, never in mL', async () => {
  const { LABELS } = require('../models/migrations/20261228080000_label_rates_for_seventeen_products');
  const card = async (name) => { mockCatalog = [{ name, active: true, label_verified_at: VERIFIED }]; return (await ask({ product_name: name.split(/[ (]/).slice(0, 3).join(' '), area_sqft: 5000 }, TECH)).uses; };
  const ratesOf = (uses, name) => uses.find(({ use }) => use === name).rates.map(({ rate }) => parseFloat(rate));
  const byName = {};
  for (const { name } of LABELS) {
    byName[name] = await card(name);
    expect([name, byName[name]?.length > 0]).toEqual([name, true]);
    expect(JSON.stringify(byName[name])).not.toMatch(/\bmL\b/);
  }
  expect(LABELS).toHaveLength(17);
  const xtra = byName['Acelepryn Xtra'];
  expect(ratesOf(xtra, 'White grubs')).toEqual([0.23, 0.345, 0.458]); // 10 to 20 fl oz an acre
  expect(ratesOf(xtra, 'Armyworms')).toEqual([0.093, 0.276, 0.458]);
  expect(xtra[0].rates[0]).toMatchObject({ rate: '0.23 fl oz per 1,000 sq ft', amount: '1.15 fl oz', water_gal: 10 });
  const [anuew, ...otherGrass] = byName['Anuew EZ Plant Growth Regulator'];
  expect([anuew.use, otherGrass.length]).toEqual(['Bermuda lawn only', 0]);
  expect(ratesOf([anuew], 'Bermuda lawn only')).toEqual([0.4, 0.8, 1.2]);
  expect(ratesOf(byName['LESCO Stonewall 0-0-7'], 'Weed prevention')).toEqual([4.02, 5.34]);
  expect(ratesOf(byName['LESCO Stonewall 0.37% 18-0-10'], 'Weed prevention')).toEqual([3.1, 4.04, 5.5]);
  expect(ratesOf(byName['Heritage G'], 'Fairy ring')).toEqual([4]);
  expect(ratesOf(byName['Xonerate 2SC Herbicide'], 'Crabgrass in St. Augustine')).toEqual([0.207]);
  expect(byName['Xonerate 2SC Herbicide'][0].warning).toMatch(/90°F/);
  expect(byName['Extinguish Plus'].find(({ use }) => use === 'Fire ants, whole yard').rates[0]).toMatchObject({ rate: '1.5 lb an acre', amount: '2.75 oz' });
  expect(byName['Topchoice Granular Insecticide'][0]).toMatchObject({ warning: expect.stringMatching(/Certified applicator/), rates: [expect.objectContaining({ amount: '10 lb' })] });
});

test('no step of a feeding bag puts down more than 1 lb of nitrogen', () => {
  const targets = require('../config/target-rates');
  for (const [name, nitrogen] of [['LESCO 24-0-11 with PolyPlus OPTI', 0.24], ['LESCO Stonewall 0.37% 18-0-10', 0.18], ['LESCO Stonewall 0.43% 15-0-15 50% PolyPlus OPTI45 Pre-Emergent Plus Fertilizer', 0.15]]) {
    for (const { rateMax } of targets[name]) expect(rateMax * nitrogen).toBeLessThan(1.005);
  }
});

test('Strobe Pro in a backpack takes the label\'s 5 gal per 1,000 sq ft, so it stays under 0.62 fl oz a gallon', async () => {
  const [name] = Object.entries(require('../config/target-rates')).find(([, uses]) => uses.some((use) => use.spotGalPer1000 === 5));
  mockCatalog = [{ name, active: true, label_verified_at: VERIFIED }];
  const { uses } = await ask({ product_name: name, water_gal: 4 });
  const sprayed = uses.filter((use) => use.rates);
  expect(sprayed.length).toBeGreaterThan(0);
  for (const use of sprayed) {
    expect(use.water).toBe('5 gal per 1,000 sq ft');
    for (const { amount } of use.rates) expect(parseFloat(amount) / 4).toBeLessThanOrEqual(0.62);
  }
});

test('the product\'s own warning comes with the amount, for both, and without a vendor price', async () => {
  const burn_or_site_warning = 'Never on Bermuda or Zoysia. St. Augustine on sod farms only.';
  mockCatalog = [{ name: 'Torocity Herbicide', active: true, label_verified_at: VERIFIED, burn_or_site_warning }];
  for (const context of [{}, TECH]) {
    const result = await ask({ product_name: 'torocity', water_gal: 1 }, context);
    expect(result.uses[0].rates[0].amount).toBeTruthy();
    expect(result.warnings).toEqual([burn_or_site_warning]);
  }
  mockCatalog = [{ ...ARENA, label_verified_at: null, burn_or_site_warning }];
  expect((await ask({}, TECH)).warnings).toContain(burn_or_site_warning);
});

test('Bora-Care is mixed by parts: 1 to 1, never half a gallon to a gallon of water', async () => {
  mockCatalog = [{ name: 'Bora-Care', active: true, label_verified_at: VERIFIED }];
  const { uses } = await ask({ product_name: 'bora-care', water_gal: 1 });
  expect(uses[0].rates[0].rate).toBe('1 part to 1 of water');
  expect(uses[0].rates[0].amount).toMatch(/0\.5 gal.* in 1 gal of finished mix$/);
  expect(uses[0].rates[0].water_gal).toBeUndefined();
  expect(JSON.stringify(uses)).not.toContain('per gallon of water');
});

// Every named product and step, against the calculator's own numbers: nothing it shows may be dropped here.
test('each step keeps the water, words and sprayer the calculator gives it', async () => {
  const { calculatorUses } = require('../config/label-rate-steps');
  const names = [...Object.keys(require('../config/target-rates')), 'Armada 50 WDG', 'Arena 50 WDG', 'Headway Fungicide', 'Celsius WG'];
  for (const name of names) {
    mockCatalog = [{ name, active: true, label_verified_at: VERIFIED }];
    const { uses = [] } = await ask({ product_name: name, area_sqft: 1000 });
    for (const use of calculatorUses(name, []).filter((one) => one.defaultRate > 0 && !/ml/i.test(one.unit))) {
      const card = uses.find((one) => one.use === use.siteLabel);
      expect(card).toBeTruthy();
      if (use.sprayer) expect(card.sprayer).toContain(use.sprayer);
      (use.steps || [{ rate: use.defaultRate }]).forEach((step, i) => {
        if (use.rateText) expect(card.rates[i].rate).toContain(use.rateText);
        else expect(card.rates[i].rate).toContain(String(step.rate));
        if (step.gal) expect(card.rates[i].water || card.water).toBe(`${step.gal} gal per 1,000 sq ft`);
      });
    }
  }
});
