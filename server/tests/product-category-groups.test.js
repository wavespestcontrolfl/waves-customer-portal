const { categoryGroup } = require('../services/product-category-groups');
const { isPesticideCategory } = require('../services/epa-reg-number');

test.each([
  ['termiticide', 'Termite'], ['termiticide / insecticide', 'Termite'], ['termite monitoring', 'Termite'], ['termite bait', 'Termite'],
  ['mosquito', 'Mosquito'], ['rodenticide', 'Rodent'], ['rodent attractant', 'Rodent'], ['bait', 'Bait'],
  ['igr', 'Insect growth regulator'], ['pgr', 'Plant growth regulator'], ['Herbicide', 'Herbicide'], ['fungicide', 'Fungicide'],
  ['fertilizer', 'Fertilizer & micronutrients'], ['micronutrient fertilizer', 'Fertilizer & micronutrients'],
  ['adjuvant', 'Soil & spray additives'], ['soil_surfactant', 'Soil & spray additives'], ['soil_amendment', 'Soil & spray additives'],
  ['soil moisture management aid', 'Soil & spray additives'], ['equipment', 'Equipment'], ['botanical oil', 'Botanical oil'], ['', null], [null, null],
])('%s reads as %s', (category, group) => { expect(categoryGroup({ category })).toBe(group); });

test('a bait filed as an insecticide reads as a bait; the same class without a bait does not', () => {
  expect(categoryGroup({ category: 'insecticide', name: 'Advion Fire Ant Bait', formulation: 'granular' })).toBe('Bait');
  expect(categoryGroup({ category: 'insecticide', name: 'Advion Insect Granule', formulation: 'granular bait' })).toBe('Bait');
  expect(categoryGroup({ category: 'insecticide', name: 'Bifen XTS', formulation: 'EC concentrate' })).toBe('Insecticide');
});

test('the corrected categories no longer ask for an EPA number', () => {
  expect(['rodent attractant', 'botanical oil'].some(isPesticideCategory)).toBe(false);
});
