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

const starts = (use) => use.steps.find(({ rate }) => rate === use.defaultRate).label;

test('the 25 answers give the amounts on the owner\'s sheet, starting on medium', () => {
  expect(inTank(usesOf('Cyzmic CS').Spiders)).toEqual([0.53, 1.07, 2.13]);
  expect(inTank(usesOf('Scion Insecticide').Cockroaches)).toEqual([0.43, 0.88, 1.73]);
  expect(inTank(usesOf('LESCO Crosscheck Plus')['Mole crickets, lawn'])).toEqual([1, 1.5, 2]);
  // Chinch bugs are Arena, then Tetrino (owner 2026-12-29).
  expect(usesOf('LESCO Crosscheck Plus')['Chinch bugs, lawn']).toBeUndefined();
  expect(inTank(usesOf('Bifen I/T')['Chinch bugs, lawn'])).toEqual([1, 1.5, 2]);
  expect(inTank(usesOf('Bifen I/T')['Fire ants, lawn'])).toEqual([2]);
  expect(inTank(usesOf('Talstar P')['Fire ants, lawn'])).toEqual([1.2, 1.6, 2]);
  expect(inTank(usesOf('Halo 75WDG Select')['Nutsedge, whole lawn'])).toEqual([0.87, 1.3, 1.73]);
  expect(inTank(usesOf('Halo 75WDG Select')['Nutsedge spots'])).toEqual([1.8]);
  expect(usesOf('Empero Herbicide')).toEqual(usesOf('Halo 75WDG Select'));
  expect(inTank(usesOf('Dismiss NXT')['Yellow nutsedge'])).toEqual([0.46, 0.57, 0.68]);
  expect(inTank(usesOf('SpeedZone Southern')['Broadleaf weeds'])).toEqual([1.4, 2.2, 3]);
  expect(inTank(usesOf('LESCO Stonewall 4L Herbicide').Goosegrass)).toEqual([0.97, 1.1, 1.46]);
  expect(inTank(usesOf('Acelepryn Xtra')['White grubs'], 1)).toEqual([13.6, 20.4, 27.1]);
  expect(usesOf('SuffOil-X Spray Oil Emulsion')['Scale and mites'].steps.map(({ rate }) => rate * 4)).toEqual([5.1, 7.6, 10]);
  expect(starts(usesOf('Cyzmic CS').Ants)).toBe('Medium');
  expect(starts(usesOf('Advion Insect Granule').Earwigs)).toBe('Low');
  expect(starts(usesOf('Termidor SC').Termites)).toBe('Low');
});

test('a target the label leaves out says so and has no rate; Bora-Care is its share of the finished tank', () => {
  for (const [name, site] of [['Torque SC', 'Home lawns'], ['Prograss EC 180', 'Home lawns'], ['Quali-Pro 2-D', 'Home lawns'], ['Medallion SC', 'Large patch'], ['Vendetta Plus', 'American roaches']]) {
    expect(usesOf(name)[site].warn).toBeTruthy();
    expect(usesOf(name)[site].defaultRate).toBeUndefined();
  }
  const bora = usesOf('Bora-Care');
  expect(bora['New construction'].defaultRate).toBe(0.5);
  expect(bora['Drywood termites, prevention'].defaultRate).toBeCloseTo(1 / 6, 3);
});

test('every target of a product has its own id', () => {
  for (const [name, uses] of Object.entries(require('../config/target-rates'))) expect([name, new Set(uses.map(({ site }) => site)).size]).toEqual([name, uses.length]);
});

test('Crosscheck keeps its house mix around the home beside its lawn rates, and Talak is not offered', () => {
  const { notUsed } = require('../config/label-rate-steps');
  const home = { site: 'exterior_perimeter', siteLabel: 'Outside the home', serviceLines: ['pest'], basis: 'per_gallon', unit: 'fl oz', rateMin: 0.33, defaultRate: 0.625, rateMax: 1 };
  const lawn = { ...home, site: 'turf_broadcast', serviceLines: ['lawn'], basis: 'per_1000' };
  const uses = calculatorUses('LESCO Crosscheck Plus', [home, lawn]);
  expect(uses.find(({ site }) => site === 'exterior_perimeter')).toMatchObject({ defaultRate: 0.625 });
  expect(uses.some(({ site }) => site === 'turf_broadcast')).toBe(false);
  expect([notUsed('Atticus Talak'), notUsed('Atticus Talak 7.9 F'), notUsed('LESCO Crosscheck Plus')]).toEqual([true, true, false]);
});

test('Gentrol Complete has the label\'s three rates; regular Gentrol is one fixed rate and matches the roach visit', () => {
  const complete = usesOf('Gentrol Complete EC3');
  expect(complete['German roaches']).toMatchObject({ basis: 'per_gallon', unit: 'fl oz', defaultRate: 2.6 });
  expect(complete['German roaches'].steps.map(({ rate }) => rate)).toEqual([1.3, 2.6, 5.2]);
  expect(complete['Pantry and carpet beetles'].steps.map(({ rate }) => rate)).toEqual([2.6, 5.2]);
  const rows = JSON.stringify(require('../config/protocols.json')).match(/"product":"Gentrol IGR"[^}]*"perGallon":\{"amount":[\d.]+(,"amountMax":[\d.]+)?/g);
  expect(rows.length).toBeGreaterThan(0);
  for (const row of rows) expect(row).toMatch(/"amount":1$/);
  const regular = usesOf('Gentrol IGR')['German roaches'];
  expect(regular.steps).toBeUndefined();
  expect(regular).toMatchObject({ rateMin: 1, defaultRate: 1, rateMax: 1, unit: 'fl oz' });
});

test('a dry rate said in words is the rate the amount is worked out from', () => {
  const said = /^([\d./]+) (oz|lb) (?:per ([\d,]+) sq ft|an acre)$/;
  const uses = Object.values(require('../config/target-rates')).flat().filter(({ basis, unit, rateText }) => basis === 'per_1000' && unit === 'lb' && rateText);
  expect(uses.length).toBeGreaterThan(3);
  for (const { rateText, defaultRate } of uses) {
    const [, amount, unit, area] = rateText.match(said);
    const [top, bottom = 1] = amount.split('/').map(Number);
    const pounds = top / bottom / (unit === 'oz' ? 16 : 1);
    expect([rateText, ((pounds / (area ? Number(area.replace(',', '')) : 43560)) * 1000).toFixed(4)]).toEqual([rateText, defaultRate.toFixed(4)]);
  }
});
