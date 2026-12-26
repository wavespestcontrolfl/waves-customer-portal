const { handSprayerOnly } = require('../config/hand-sprayer-only');
const { calculatorUses } = require('../config/label-rate-steps');

test('Gentrol is for the 1 gallon B&G only, in the Tank search and the calculator', () => {
  expect(['Gentrol Complete EC3', 'Gentrol IGR', 'Tekko Pro IGR', 'Atticus Antapex WSG', null].map(handSprayerOnly)).toEqual([true, true, false, false, false]);
  for (const name of ['Gentrol Complete EC3', 'Gentrol IGR']) for (const use of calculatorUses(name, [])) expect(use.sprayer).toBe('1');
});
