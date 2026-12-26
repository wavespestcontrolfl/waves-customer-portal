const { calculatorUses } = require('../config/label-rate-steps');

const usesOf = (name) => Object.fromEntries(calculatorUses(name, []).map((one) => [one.siteLabel, one]));
// What goes in the 4 gal FlowZone, as the owner's sheet has it.
const inTank = (use, digits = 2) => (use.steps || [{ rate: use.defaultRate }]).map(({ rate }) => Number(((rate / use.carrierGalPer1000) * 4).toFixed(digits)));

test('the five products give the amounts on the owner\'s sheet', () => {
  const prodiamine = usesOf('Prodiamine 65 WDG');
  expect(inTank(prodiamine.Crabgrass, 1)).toEqual([15.9, 22.7, 31.1]);
  expect(inTank(prodiamine.Goosegrass, 1)).toEqual([21, 22.7, 31.1]);
  const advion = usesOf('Advion Insect Granule');
  expect(advion.Cockroaches.steps.map(({ rate }) => rate)).toEqual([2.3, 3.45, 4.6]);
  const demand = usesOf('Demand CS');
  expect(inTank(demand.Spiders)).toEqual([0.53, 1.07, 2.13]);
  const talstar = usesOf('Talstar P');
  expect(inTank(talstar['Spiders, outside'])).toEqual([0.88, 1.33, 2.67]);
  expect(inTank(talstar['Armyworms, lawn'])).toEqual([0.36, 0.44, 0.5]);
  expect(inTank(talstar['Chinch bugs, lawn'])).toEqual([1, 1.5, 2]);
});

test('a dash is not offered, and a target with one rate has no slider', () => {
  const demand = usesOf('Demand CS');
  expect(demand.Ants.steps.map(({ label }) => label)).toEqual(['Low', 'Medium']);
  for (const [name, rate] of [['Pillbugs', 0.8], ['Scorpions', 0.8], ['Fleas outdoors', 0.4]]) {
    expect(demand[name].steps).toBeUndefined();
    expect(demand[name]).toMatchObject({ rateMin: rate, defaultRate: rate, rateMax: rate });
  }
  const strobe = usesOf('Quali-Pro Strobe Pro SC');
  expect(strobe['Pythium blight'].steps).toBeUndefined();
  expect(strobe['Take-all patch'].defaultRate).toBe(3);
});

test('Strobe Pro from a backpack stays under the label\'s 0.62 fl oz a gallon; every target\'s name is its own', () => {
  const uses = calculatorUses('Quali-Pro Strobe Pro SC', []);
  for (const use of uses) {
    expect(use.rateMax / use.spotGalPer1000).toBeLessThanOrEqual(0.62);
    expect(use.carrierGalPer1000).toBe(2);
  }
  for (const name of ['Prodiamine 65 WDG', 'Advion Insect Granule', 'Demand CS', 'Talstar P', 'Quali-Pro Strobe Pro SC']) {
    const sites = calculatorUses(name, []).map(({ site }) => site);
    expect(new Set(sites).size).toBe(sites.length);
  }
});
