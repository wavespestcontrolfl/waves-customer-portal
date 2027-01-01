'use strict';

// What a technician finds on a lawn and what treats it, for the lawn card (services/lawn-card.js, owner 2026-12-28). Each entry is one
// use named in the lawn program (lawn-protocol-v13.json): it shows only in the months, and on the grass, whose lines have it, with the
// rate and the water of that line. A product is named as the program names it; the card shows its cheaper generic first, and so do the words here. `line`: the words of its use in that line. The rest says those lines, or the label, in a few words.
const NO_WATER = 'No watering for 24 hours';
const PATCH = 'Only the patches on file or found today';
const ARENA_USED = 'Used here already this year';
const EDGE = 'Look first, at the edge of the damage';
const NEAR_WATER = 'Within 25 ft of water';
const WATER_IN = 'Water it in today, ¼ in';
// Crosscheck on fire ant mounds: the ant re-service card's own words (protocols.json, owner 2026-12-27).
const MOUND = { product: 'LESCO Crosscheck Plus', line: /fire ant mounds/, stop: [NEAR_WATER, '1 fl oz per 1,000 sq ft already used this year'], tell: [NO_WATER],
  how: ['Dry soil: water the spot first', 'Break the top so it flows in', 'Wet the mound and 3 ft around it', 'Best early, late, or at 65 to 80°F', 'Mounds all over the lawn: do the ones near the home and tell the office'] };

const VELISTA = { product: 'Velista', stop: ['A third time in a row'] };
const DISPATCH = 'Mix in Dispatch, the wetting agent';

const SPOTS = [
  { see: 'Large patch', look: 'Brown patches: check the blades and the edge', uses: [
    { product: 'Artavia 2 SC (Azoxy)', line: /large patch/, stop: ['Wind over 15 mph'], how: [PATCH],
      when: { Jan: 'First', Oct: 'With Velista. Take-all on file too: no Artavia', Dec: 'No take-all on file, or Velista here in both October and November' } },
    { ...VELISTA, line: /large patch/, how: [PATCH],
      when: { Jan: 'The next visit, after Artavia', Feb: 'Once, and only if the last large patch spray was Artavia', Dec: 'Take-all on file, and Velista here in only one of October and November' } },
  ] },
  { see: 'Take-all', look: 'Take-all areas on file', uses: [
    { product: 'Artavia 2 SC (Azoxy)', line: /mapped take-all areas/, stop: ['Wind over 15 mph'], how: ['Only the areas on file'], when: { Mar: 'First of 2 this spring', Sep: 'First of 2 this fall' } },
    { product: 'Headway Fungicide', line: /mapped take-all areas/, how: ['Only the areas on file'], when: { Apr: 'Second, 30 days after the first', Oct: 'Second, 30 days after the first' } },
  ] },
  { see: 'Sedge and kyllinga', look: 'Sedge', uses: [
    { product: 'Dismiss 64 oz', line: /kyllinga/, stop: ['85°F or hotter', 'Rain in the next 24 hours', 'Coarse sand with little organic matter'], tell: [NO_WATER] },
  ] },
  { see: 'Chinch bugs', look: 'Damage at sunny edges', uses: [
    { product: 'Arena 50 WDG', line: /chinch/, when: 'First', how: [EDGE, 'Into the thatch', 'Keep the tank stirring', 'Recheck at 5 and 12 days'], stop: [ARENA_USED] },
    { product: 'Dylox 420 SL T&O Insecticide', line: /chinch/, when: 'Backup, after Arena', how: [EDGE, 'Dry soil: water the spot first'], stop: [NEAR_WATER, 'Soaked ground', 'Used here on chinch bugs this year'], tell: [WATER_IN] },
  ] },
  { see: 'Caterpillars', look: 'Chewed grass', uses: [
    { product: 'Acelepryn Insecticide', line: /caterpillars/, how: ['Recheck in 7 days'], tell: ['No watering or mowing for 24 hours'] },
  ] },
  { see: 'Mole crickets', look: 'Tunnels in the soil', uses: [
    { product: 'LESCO Crosscheck Plus', line: /mole crickets/, how: ['Small ones only', 'Dry soil: water the spot first', 'Late in the day', 'Hose it in before you leave, up to ½ in'],
      stop: [NEAR_WATER, '1 fl oz per 1,000 sq ft already used this year'], tell: [NO_WATER] },
  ] },
  { see: 'Grubs', look: 'Grubs', uses: [
    { product: 'Arena 50 WDG', line: /grubs/, when: 'First', how: ['Only where you find grubs', 'Keep the tank stirring'], stop: [ARENA_USED], tell: ['Water it in within 24 hours, ¼ in'] },
    { product: 'Dylox 420 SL T&O Insecticide', line: /large grubs/, when: 'Large grubs', how: ['Only where you find grubs', 'Dry soil: water the spot first'], stop: [NEAR_WATER, 'Soaked ground', 'Used here twice this year'], tell: [WATER_IN] },
  ] },
  { see: 'Fire ant mounds', look: 'Fire ant mounds', uses: [
    { ...MOUND, when: 'Up to 12 in across', mound: { gal: 1, flOz: 1 } },
    { ...MOUND, when: 'Over 12 in across', mound: { gal: 2, flOz: 1 } },
  ] },
  { see: 'Dry spots', look: 'Dry spots', uses: [{ product: 'Dispatch Sprayable Wetting Agent', line: /dry spots/ }] },
  { see: 'Fairy ring', look: 'Rings', uses: [{ ...VELISTA, line: /fairy ring/, how: [DISPATCH, 'Can repeat every 14 to 21 days'] }] },
  { see: 'Gray leaf spot', look: 'Gray spots on the blades', uses: [
    { product: 'Artavia 2 SC (Azoxy)', line: /gray leaf spot/, stop: ['Wind over 15 mph'], when: { May: 'Once, only where it was last summer' } },
    { product: 'Gravex 20 EW', line: /gray leaf spot/, when: { Jul: 'After Azoxy' } },
  ] },
  { see: 'Root rot', look: 'Soaked areas', uses: [
    { product: 'Artavia 2 SC (Azoxy)', line: /root rot/, how: ['Can repeat every 10 to 14 days'], stop: ['Wind over 15 mph', 'A third time in a row'] },
  ] },
  { see: 'Dollar spot', look: 'Dollar spot', uses: [
    { ...VELISTA, line: /dollar spot/, how: ['At 0.3 oz: mix in a fungicide from another group', 'Can repeat every 14 to 21 days'] },
    { product: 'Gravex 20 EW', line: /dollar spot/, how: ['Can repeat every 14 days'], stop: ['A fourth time in a row'] },
  ] },
  { see: 'Rust', look: 'Rust', uses: [
    { ...VELISTA, line: /rust/, how: ['Can repeat every 14 days'] },
    { product: 'Gravex 20 EW', line: /rust/, how: ['Can repeat every 14 to 28 days'] },
  ] },
  { see: 'Leaf spot', look: 'Leaf spot', uses: [{ ...VELISTA, line: /leaf spot or melting out/, how: ['Can repeat every 14 days'] }] },
];

// Red, sticky blades in any month (program notes; owner 2026-12-28). Zylam (EPA 2217-937), home lawns: 1.8 fl oz per 1,000 sq ft in at
// least 1 gal, once a year at that rate; here in the lawn program's 2 gal.
const MEALYBUG = { see: 'Red, sticky blades', note: 'Mealybug', look: 'Red, sticky blades', uses: [
  { product: 'Zylam Insecticide', rate: { low: 1.8, unit: 'fl oz', gal: 2 }, how: ['Spray the red spots and their edge', 'Clean your tools before the next lawn'],
    stop: ['Soaked ground', 'Zylam or Safari already used up this year'], tell: [NO_WATER, 'No rain by 48 hours: water it in'] },
] };

module.exports = { SPOTS, MEALYBUG };
