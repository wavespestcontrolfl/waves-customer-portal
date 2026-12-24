'use strict';

// The short list of groups people read. The catalog's own `category` stays as stored: the mix rules, bid list, service
// reports and lawn plan all match on its exact words. First match wins, so a compound name lands in its narrower group.
const GROUPS = [
  ['Rodent', /rodent|\bmole\b/],
  ['Termite', /termit/],
  ['Mosquito', /mosquito/],
  ['Bait', /\bbait\b/],
  ['Insect growth regulator', /\bigr\b|insect growth/],
  ['Plant growth regulator', /\bpgr\b|plant growth/],
  ['Herbicide', /herbicide/],
  ['Insecticide', /insecticide|miticide/],
  ['Fungicide', /fungicide/],
  ['Fertilizer & micronutrients', /fertili[sz]er|nutrient/],
  ['Soil & spray additives', /adjuvant|surfactant|wetting|amendment|biostimulant|moisture/],
];

function categoryGroup(product = {}) {
  const category = String(product.category || '').replace(/_/g, ' ').trim();
  if (!category) return null;
  const group = GROUPS.find(([, words]) => words.test(category.toLowerCase()))?.[0];
  // A gel or granular bait filed as a plain insecticide is a bait to the person picking it.
  if (group === 'Insecticide' && /\bbait\b/i.test(`${product.name || ''} ${product.formulation || ''}`)) return 'Bait';
  return group || category.charAt(0).toUpperCase() + category.slice(1);
}

module.exports = { categoryGroup };
