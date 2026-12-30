// A lawn recorded as Bahia runs the one lawn program (owner 2026-12-30, no separate Bahia track), so the weed products its label
// leaves out are on its card. Each screen says so beside the product, with what to use instead. A warning, never a block.
jest.mock('../models/db', () => jest.fn());
const { withGrassNotes, lawnHold } = require('../config/grass-notes');
const { activeGrassProductRules } = require('../services/lawn-product-grass-warnings');

const BAHIA = { grassType: 'bahia', otherGrasses: [] };
const NOT_ON_BAHIA = ['Celsius WG', 'Blindside Herbicide'];
const finishWarnings = (name, lawn = BAHIA) => activeGrassProductRules(lawn).rules
  .filter(({ pattern }) => new RegExp(pattern, 'i').test(name)).map(({ message }) => message).join(' ');

describe.each(NOT_ON_BAHIA)('%s on a Bahia lawn', (name) => {
  test('the visit card and the mix sheet say no, and what to use', () => {
    const [product] = withGrassNotes([{ name }], BAHIA);
    expect(product.grassNote).toBe('Not on Bahia. Use Three-Way for broadleaf weeds, Certainty for sedge.');
    expect(lawnHold(name, BAHIA)).toBeNull();
  });

  test('the completion form says no, and what to use', () => {
    expect(finishWarnings(name)).toMatch(/NOT labeled for Bahiagrass/);
    expect(finishWarnings(name)).toMatch(/Use Three-Way for broadleaf weeds, Certainty for sedge/);
  });

  test('a patch of Bahia in a St. Augustine lawn: keep off it, with no Three-Way, which is not for St. Augustine', () => {
    const lawn = { grassType: 'st_augustine', otherGrasses: ['bahiagrass'] };
    expect(finishWarnings(name, lawn)).toMatch(/NOT labeled for Bahiagrass/);
    expect(finishWarnings(name, lawn)).not.toMatch(/Three-Way/);
    expect(withGrassNotes([{ name }], lawn)[0].grassNote).toBe('Keep it off the Bahia patches.');
  });

  test('a St. Augustine lawn gets neither line', () => {
    expect(withGrassNotes([{ name }], { grassType: 'st_augustine' })[0].grassNote).toBeUndefined();
    expect(finishWarnings(name, { grassType: 'st_augustine' })).toBe('');
  });
});

test('Anuew stays off Bahia on the card and the mix sheet', () => {
  expect(withGrassNotes([{ name: 'Anuew EZ' }], BAHIA)[0].grassNote).toMatch(/^Not on Bahia\./);
});

test('what it says to use is not itself kept off Bahia, and no line speaks of a Bahia program', () => {
  expect(finishWarnings('Three-Way Selective Herbicide')).not.toMatch(/NOT labeled for Bahia/i);
  expect(finishWarnings('Certainty Turf Herbicide')).not.toMatch(/NOT labeled for Bahia/i);
  expect(activeGrassProductRules(BAHIA).rules.map(({ message }) => message).join(' ')).not.toMatch(/program/i);
});
