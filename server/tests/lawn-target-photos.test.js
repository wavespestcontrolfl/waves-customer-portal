// What the lawn Complete sheet shows under a product: the catalog's own targets, each with a Pest ID photo when we have one.
const { ENTRIES, lawnTargets } = require('../services/lawn-target-photos');
const { getEntry } = require('../services/species-catalog');
const { photosForSpecies } = require('../services/species-library-photos');
const { approvedStaffEntry } = require('../services/species-staff-entry');

test('every name it knows has a photo, and none is of a Pest ID entry still in draft', () => {
  const missing = Object.entries(ENTRIES).filter(([, slug]) => !photosForSpecies(slug).length || (getEntry(slug) && !approvedStaffEntry(slug)));
  expect(missing).toEqual([]);
});

test('a target keeps the label\'s name once, whatever note it carries, and one with no photo is still named', () => {
  const treats = lawnTargets({ service_lines: ['lawn'], target_pests: ['Crabgrass (pre-emergent)', 'Crabgrass', 'lawn moss'] });
  expect(treats.map(({ name, photo }) => [name, photo?.id || null])).toEqual([['Crabgrass', 'crabgrass-1'], ['Lawn moss', null]]);
  expect(treats[0].photo.author).toBeTruthy();
});

test('nothing for a product with no targets on file, or one that is not for lawns', () => {
  expect(lawnTargets({ target_pests: null, service_lines: ['lawn'] })).toEqual([]);
  expect(lawnTargets({ target_pests: ['Ghost ants'], service_lines: ['pest'] })).toEqual([]);
});
