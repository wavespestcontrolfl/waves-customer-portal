const { BAHIA_GUIDE, lawnHold, grassNotes, lawnGrassNote, withGrassNotes } = require('../config/grass-notes');
const { PRODUCT_GRASS_RULES, activeGrassProductRules } = require('../services/lawn-product-grass-warnings');
const targets = require('../config/target-rates');

const on = (grassType, otherGrasses) => (name) => lawnGrassNote(name, { grassType, otherGrasses });

test('a product the grass cannot take says so, and what to use', () => {
  expect(on('bahia')('Celsius WG')).toBe('Not on Bahia. Use Three-Way for broadleaf weeds, Certainty for sedge.');
  expect(on('st_augustine')('SpeedZone Broadleaf')).toBe('Not on St. Augustine. Use the Celsius mix.');
  expect(on('st_augustine')('LESCO Three-Way Selective Herbicide')).toBe('Not on St. Augustine. Use the Celsius mix.');
  expect(on('bahia')('Drive XLR8 Herbicide Crabgrass Killer')).toBe('Not on Bahia. No crabgrass spray is safe on Bahia.');
  expect(on('bahia')('Torocity Herbicide')).toMatch(/^Not on Bahia\./);
});

test('Anuew EZ stays on Bermuda, as the lawn protocol and the catalog have it', () => {
  const anuew = 'Anuew EZ Plant Growth Regulator';
  expect(['st_augustine', 'zoysia', 'bahia'].map((grass) => on(grass)(anuew))).toEqual(['Not on St. Augustine.', 'Not on Zoysia.', 'Not on Bahia.']);
  expect(on('bermuda')(anuew)).toBeNull();
  expect(targets[anuew].map(({ siteLabel }) => siteLabel)).toEqual(['Bermuda lawn only']);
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

describe('SpeedZone Southern on St. Augustine goes by the variety on file', () => {
  const lawn = (cultivar) => ({ grassType: 'st_augustine', cultivar });
  test.each([null, '', 'Floratam', 'Bitterblue', 'bitter blue', 'Captiva', 'not sure', 'Palmetto?', 'maybe common', 'Floratam or Palmetto', 'Palmetto and Floratam'])('%s: no amount', (cultivar) => {
    expect(lawnHold('SpeedZone Southern', lawn(cultivar))).toMatch(/^Not on .*Use the Celsius mix\.$/);
    expect(lawnGrassNote('SpeedZone Southern', lawn(cultivar))).toBe(lawnHold('SpeedZone Southern', lawn(cultivar)));
    const { rules } = activeGrassProductRules(lawn(cultivar));
    expect(rules.find(({ key }) => key === 'speedzone_southern').message).toMatch(/do NOT spray/);
  });
  test.each([['Palmetto', /care on Palmetto/], ['CitraBlue', /care on CitraBlue/], ['ProVista', /ProVista tolerates/], ['Common St. Augustine', null]])('%s: allowed', (cultivar, note) => {
    expect(lawnHold('SpeedZone Southern', lawn(cultivar))).toBeNull();
    if (note) expect(lawnGrassNote('SpeedZone Southern', lawn(cultivar))).toMatch(note);
    else expect(lawnGrassNote('SpeedZone Southern', lawn(cultivar))).toBeNull();
    const { message } = activeGrassProductRules(lawn(cultivar)).rules.find(({ key }) => key === 'speedzone_southern');
    expect(message).toMatch(/50–85°F/);
    expect(message).not.toMatch(/do NOT spray/);
  });
  test('no other grass and no other product is held, and the older SpeedZone stays off every variety', () => {
    for (const grassType of ['bermuda', 'zoysia', 'bahia']) expect(lawnHold('SpeedZone Southern', { grassType })).toBeNull();
    expect(lawnHold('Drive XLR8', lawn(null))).toBeNull();
    expect(lawnGrassNote('SpeedZone Broadleaf', lawn('Common'))).toMatch(/^Not on St\. Augustine/);
  });
});
