const { BAHIA_GUIDE, grassNotes, lawnGrassNote, withGrassNotes } = require('../config/grass-notes');
const { PRODUCT_GRASS_RULES } = require('../services/lawn-product-grass-warnings');
const targets = require('../config/target-rates');

const on = (grassType, otherGrasses) => (name) => lawnGrassNote(name, { grassType, otherGrasses });

test('a product the grass cannot take says so, and what to use', () => {
  expect(on('bahia')('Celsius WG')).toBe('Not on Bahia. Use Three-Way for broadleaf weeds, Certainty for sedge.');
  expect(on('st_augustine')('SpeedZone Southern')).toBe('Not on St. Augustine. Use the Celsius mix.');
  expect(on('st_augustine')('LESCO Three-Way Selective Herbicide')).toBe('Not on St. Augustine. Use the Celsius mix.');
  expect(on('bahia')('Drive XLR8 Herbicide Crabgrass Killer')).toBe('Not on Bahia. No crabgrass spray is safe on Bahia.');
  expect(on('bahia')('Torocity Herbicide')).toMatch(/^Not on Bahia\./);
});

test('nothing it suggests is a product that same grass cannot take', () => {
  const suggested = { 'Celsius mix': 'Celsius WG', 'Three-Way': 'LESCO Three-Way Selective Herbicide', Certainty: 'Certainty Turf Herbicide' };
  for (const { shortName } of PRODUCT_GRASS_RULES) {
    for (const [grass, note] of Object.entries(grassNotes(shortName) || {})) {
      for (const [words, name] of Object.entries(suggested)) if (note.stop && note.text.includes(words)) expect(grassNotes(name)?.[grass]?.stop).not.toBe(true);
    }
  }
});

test('every grass the finish screen keeps a product off is here too', () => {
  for (const rule of PRODUCT_GRASS_RULES) for (const grass of rule.restrictOn) expect(grassNotes(rule.shortName)[grass].stop).toBe(true);
});

test('Bermuda takes at most 3 fl oz of the propiconazole mixes, Headway and Strobe Pro', () => {
  for (const name of ['Headway Fungicide', 'Quali-Pro Strobe Pro SC']) {
    expect(on('bermuda')(name)).toBe('At most 3 fl oz per 1,000 sq ft every 30 days on Bermuda.');
    expect(on('st_augustine')(name)).toBeNull();
  }
});

test('patches of another grass are named; a product with nothing to say stays bare', () => {
  expect(on('st_augustine', ['bahiagrass', 'carpetgrass', 'torpedograss'])('Celsius WG')).toBe('Keep it off the Bahia and carpetgrass patches.');
  expect(on('st_augustine')('Celsius WG')).toBeNull();
  const cards = [{ name: 'Celsius WG' }, { name: 'Arena 50 WDG' }];
  expect(withGrassNotes(cards, null)).toBe(cards);
  expect(withGrassNotes(cards, { grassType: 'bahia', otherGrasses: [] })).toEqual([expect.objectContaining({ grassNote: expect.stringMatching(/^Not on Bahia/) }), { name: 'Arena 50 WDG' }]);
});

test('the calculator says a grass limit once: its rates no longer carry their own', () => {
  for (const uses of Object.values(targets)) for (const { warn } of uses) expect(warn || '').not.toMatch(/Bermuda|Zoysia|Bahia|Floratam/);
});

test('Bahia\'s own list agrees with the warnings', () => {
  for (const { name } of BAHIA_GUIDE.use) expect(grassNotes(name)?.bahia?.stop).not.toBe(true);
  for (const name of BAHIA_GUIDE.avoid) expect(grassNotes(name === 'Drive' ? 'Drive XLR8' : name).bahia.stop).toBe(true);
});
