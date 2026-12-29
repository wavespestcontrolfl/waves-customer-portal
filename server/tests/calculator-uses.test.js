const { calculatorUses } = require('../config/label-rate-steps');

const use = (more) => ({ site: 's', serviceLines: ['lawn'], basis: 'per_1000', unit: 'fl oz', rateMin: 1, defaultRate: 1, rateMax: 1, ...more });
const rates = ([{ steps }]) => steps?.map(({ rate }) => rate);

test('a label range gets low, medium and high, with the house rate as medium', () => {
  expect(rates(calculatorUses('Any', [use({ rateMin: 0.33, defaultRate: 0.625, rateMax: 1 })]))).toEqual([0.33, 0.625, 1]);
  expect(rates(calculatorUses('Any', [use({ rateMin: 2, defaultRate: 2, rateMax: 3 })]))).toEqual([2, 2.5, 3]);
  expect(rates(calculatorUses('Any', [use()]))).toBeUndefined();
});

test('Arena is in grams, Celsius in the ounces of its cup', () => {
  const [arena] = calculatorUses('Arena 50 WDG', [use({ unit: 'oz', rateMin: 0.2203, defaultRate: 0.2203, rateMax: 0.2938, carrierGalPer1000: 4 })]);
  expect(arena).toMatchObject({ unit: 'g', defaultRate: 6.2, rateMax: 8.3, carrierGalPer1000: 4 });
  expect(rates([arena])).toEqual([6.2, 7.3, 8.3]);
  expect(calculatorUses('Celsius WG', [use({ unit: 'oz', defaultRate: 0.085 })])[0]).toMatchObject({ unit: 'oz', defaultRate: 0.085 });
});

test('Antapex goes by target: ants, fleas and bed bugs are locked, roaches have every mark of the cup', () => {
  const uses = Object.fromEntries(calculatorUses('Atticus Antapex WSG', []).map((one) => [one.site, one]));
  const marks = (site) => (uses[site].steps ? uses[site].steps.map(({ rate }) => rate) : uses[site].defaultRate);
  expect(Object.fromEntries(Object.keys(uses).map((site) => [site, marks(site)]))).toEqual({ ants: 10, carpenter_ants: [10, 20], roaches: [10, 20, 30], fleas: 10, spiders: 30, wasps: 30, bed_bugs: 20 });
});

test('Dylox is locked at 3 lb for grubs, on dial 14, and is not for chinch bugs (owner 2026-12-29); 2.5 lb has no dial number', () => {
  const { spreaderSetting } = require('../services/spreader-settings');
  const uses = Object.fromEntries(calculatorUses('Dylox 6.2 G Granular Insecticide', []).map((one) => [one.site, one]));
  expect(uses.chinch_bugs).toBeUndefined();
  for (const site of ['grubs', 'mole_crickets', 'billbugs']) expect(uses[site]).toMatchObject({ defaultRate: 3, rateMin: 3, rateMax: 3, unit: 'lb' });
  expect(uses.grubs.steps).toBeUndefined();
  expect(rates([uses.armyworms])).toEqual([2, 2.5, 3]);
  const dial = (lbPer1000) => spreaderSetting({ names: ['Dylox 6.2 G Granular Insecticide'], lbPer1000 }).setting;
  expect([2, 2.5, 3].map(dial)).toEqual([11, null, 14]);
});

test('a program product with no rate in the catalog still has its own', () => {
  expect(calculatorUses('Gravex 20 EW', [])[0]).toMatchObject({ defaultRate: 1.2, carrierGalPer1000: 1 });
  expect(calculatorUses('Tetrino Insecticide', [])[0]).toMatchObject({ unit: 'fl oz', defaultRate: 0.367 });
  expect(calculatorUses('Unknown', [])).toEqual([]);
});

test('Recognition is 1.70, 2.13 and 2.55 g in 4 gallons, high only for Group B weeds; Abamectin is an ornamental rate; Dimension has its range', () => {
  const [weeds, groupB] = calculatorUses('Recognition Post Emergent Herbicide', []);
  const inTank = (rate) => (rate / 2) * 4;
  for (const [i, grams] of [1.70, 2.13, 2.55].entries()) expect(Math.abs(inTank(weeds.steps[i].rate) - grams)).toBeLessThan(0.02);
  expect(groupB.steps).toBeUndefined();
  expect(groupB.defaultRate).toBe(weeds.steps[2].rate);
  const abamectin = calculatorUses('Quali-Pro Abamectin 0.15 EC', []);
  expect(abamectin.map((one) => [one.site, Number((one.defaultRate * 4).toFixed(2)), one.steps])).toEqual([['mites', 4.73, undefined], ['leafminers', 9.46, undefined], ['sucking', 9.46, undefined]]);
  expect(abamectin.map((one) => one.coversPerGallon * 4)).toEqual([600, 600, 600]);
  expect(rates(calculatorUses('Dimension 2EW Dithiopyr 24% Pre-Emergent Liquid Herbicide', []))).toEqual([0.37, 0.55, 0.73]);
  expect(calculatorUses('Dimension 2EW Dithiopyr 24% Pre-Emergent Liquid Herbicide', [])[0]).toMatchObject({ unit: 'fl oz', way: 'lawn' });
});

test('Blindside is 6.5, 8.4 and 13 g in 4 gallons over 2,000 sq ft, starting on medium', () => {
  const { rateSteps } = require('../config/label-rate-steps');
  const steps = rateSteps('Blindside Herbicide');
  expect(steps.map(({ ratePer1000 }) => Number((ratePer1000 * 28.3495 * 2).toFixed(1)))).toEqual([6.5, 8.4, 13]);
  expect(steps.filter(({ start }) => start).map(({ label }) => label)).toEqual(['Medium']);
});

test('Armada is by disease: large patch starts at twice the leaf spot rate', () => {
  const inTank = Object.fromEntries(calculatorUses('Armada 50 WDG', []).map((one) => [one.site, one.steps.map(({ rate }) => Number(((rate / one.carrierGalPer1000) * 4).toFixed(1)))]));
  expect(inTank).toEqual({ leaf_spot: [34.1, 59.5, 85], large_patch: [68.1, 76.5, 85] });
});
