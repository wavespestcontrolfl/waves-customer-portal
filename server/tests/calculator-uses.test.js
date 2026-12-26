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

test('a program product with no rate in the catalog still has its own', () => {
  expect(calculatorUses('Gravex 20 EW', [])[0]).toMatchObject({ defaultRate: 1.2, carrierGalPer1000: 1 });
  expect(calculatorUses('Tetrino Insecticide', [])[0]).toMatchObject({ unit: 'fl oz', defaultRate: 0.367 });
  expect(calculatorUses('Unknown', [])).toEqual([]);
});
