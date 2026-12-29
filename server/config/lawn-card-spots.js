'use strict';

// What a technician finds on a lawn and what treats it, for the lawn card (services/lawn-card.js, owner 2026-12-28). Each entry is one
// use named in the lawn program (lawn-protocol-v13.json): it shows only in the months, and on the grass, whose lines have it, with the
// rate and the water of that line. A product is named as the program names it; the card shows its cheaper generic first, and so do the words here. `line`: the words of its use in that line. The rest says those lines, or the label, in a few words.
const NO_WATER = 'No watering for 24 hours';
const PATCH = 'Only the patches on file or found today';
const EDGE = 'Count first, at the edge of the damage';
const TETRINO_PACK = 'By itself in FlowZone #2 or #3';
const TETRINO_STOP = ['Within 25 ft of water', 'Anything in bloom'];

const VELISTA = { product: 'Velista', stop: ['A third time in a row'] };
const DISPATCH = 'Mix in Dispatch, the wetting agent';

const SPOTS = [
  { see: 'Large patch', look: 'Brown patches: check the blades and the edge', uses: [
    { product: 'Artavia 2 SC (Azoxy)', line: /large patch/, stop: ['Wind over 15 mph'], how: [PATCH],
      when: { Jan: 'First', Oct: 'With Velista. Take-all on file too: no Azoxy', Dec: 'No take-all on file, or Velista here in both October and November' } },
    { ...VELISTA, line: /large patch/, how: [PATCH],
      when: { Jan: 'The next visit, after Azoxy', Feb: 'Once, and only if the last large patch spray was Azoxy', Dec: 'Take-all on file, and Velista here in only one of October and November' } },
  ] },
  { see: 'Take-all', look: 'Take-all areas on file', uses: [
    { product: 'Artavia 2 SC (Azoxy)', line: /mapped take-all areas/, stop: ['Wind over 15 mph'], how: ['Only the areas on file'], when: { Mar: 'First of 2 this spring', Sep: 'First of 2 this fall' } },
    { product: 'Headway Fungicide', line: /mapped take-all areas/, how: ['Only the areas on file'], when: { Apr: 'Second, 30 days after the first', Oct: 'Second, 30 days after the first' } },
  ] },
  { see: 'Sedge and kyllinga', look: 'Sedge', uses: [
    { product: 'Dismiss 64 oz', line: /kyllinga/, stop: ['85°F or hotter', 'Rain in the next 24 hours', 'Coarse sand with little organic matter'], tell: [NO_WATER] },
  ] },
  { see: 'Chinch bugs', look: 'Damage at sunny edges', uses: [
    { product: 'Arena 50 WDG', line: /chinch/, when: 'First', how: [EDGE, 'Into the thatch', 'Keep the tank stirring', 'Recheck at 5 and 12 days'], stop: ['Used here already this year'] },
    { product: 'Tetrino Insecticide', line: /chinch/, when: 'Backup, after Arena', how: [EDGE, TETRINO_PACK], stop: [...TETRINO_STOP, 'Used here in the last 4 weeks'] },
    { product: 'Suprado Insecticide', line: /chinch/, when: 'Young bugs that other products did not stop', how: ['Into the thatch'], stop: ['Used here in the last 30 days'],
      tell: ['Water it in within 4 hours, ¼ to ½ in', 'No mowing until it is watered in'] },
  ] },
  { see: 'Caterpillars', look: 'Chewed grass', uses: [
    { product: 'Acelepryn Insecticide', line: /caterpillars/, how: ['Recheck in 7 days'], tell: ['No watering or mowing for 24 hours'] },
    { product: 'LESCO Crosscheck Plus', line: /caterpillars/, site: 'armyworms_lawn', when: 'Asenra did not hold at 7 days', tell: ['No watering or mowing for 24 hours'] },
  ] },
  { see: 'Mole crickets', look: 'Tunnels in the soil', uses: [
    { product: 'Advion Insect Granule', line: /mole cricket/, how: ['Dry soil: water the spot lightly first', 'Late in the day, on dry grass', 'Sweep it off hard surfaces'],
      stop: ['Spot already baited this year'], tell: ['No watering that spot for 3 days'] },
    { product: 'Dylox 6.2 G Granular Insecticide', line: /mole crickets/, site: 'mole_crickets', tell: ['Water it in'] },
  ] },
  { see: 'Grubs', look: 'Grubs', uses: [
    { product: 'Tetrino Insecticide', line: /grubs/, how: ['Only at egg hatch', TETRINO_PACK], stop: TETRINO_STOP },
    { product: 'Dylox 6.2 G Granular Insecticide', line: /grubs/, site: 'grubs', tell: ['Water it in'] },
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
