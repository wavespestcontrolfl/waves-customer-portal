const { checkSprayerCompatibility } = require('../services/tech-mix-plan');

const NIS = { name: 'LESCO 90/10 Nonionic Surfactant', category: 'adjuvant' };
const linesFor = (...products) => checkSprayerCompatibility('tank_110_1', products).warnings.filter((w) => w.code === 'surfactant').map((w) => w.message);

test('the tank check says when a surfactant is wrong, missing or already in the packet', () => {
  expect(linesFor({ name: 'Blindside Herbicide' }, NIS)).toEqual(['Surfactant not recommended with Blindside. Leave it out.']);
  expect(linesFor({ name: 'Blindside Herbicide' })).toEqual([]);
  expect(linesFor({ name: 'Certainty Turf Herbicide' })).toEqual(['Certainty needs surfactant: 2 tsp per gallon.']);
  expect(linesFor({ name: 'Celsius WG' }, { name: 'Certainty Turf Herbicide' })).toEqual([]);
  expect(linesFor({ name: 'Sedgehammer Plus Halosulfuron-Methyl 5% Post Emergent Soluble Herbicide' }, NIS)).toEqual(['SedgeHammer+ already contains surfactant. Leave extra out.']);
});
