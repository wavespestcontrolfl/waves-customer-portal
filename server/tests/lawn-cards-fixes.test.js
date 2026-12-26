// "What we would do" on a lawn assessment: which treatment a named cause may bring, by grass, season and sod.
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../models/db', () => jest.fn());
const { allowedFor } = require('../services/lawn-cards/facts');
const { FIXES, fixesFor } = require('../services/lawn-cards/fixes');

const saved = { ...process.env };
beforeEach(() => { process.env.GATE_LAWN_V13 = 'true'; process.env.GATE_BERMUDA_SUPPRESSION = 'true'; });
afterAll(() => { process.env = saved; });

const sodLaid = (laid_on, rooted_on = null) => ({ laid_on, covers: 'whole', rooted_on });
const fixes = (input) => allowedFor({ grass: 'st_augustine', today: '2026-12-24', ...input }).fixIds;
const ids = (line, offered = Object.keys(FIXES)) => fixesFor(line, offered).map((fix) => fix.id);

test('each cause brings its own fix, once, in the order it was named', () => {
  expect(ids('It could be sod that has not rooted yet, large patch fungus or chinch bugs.')).toEqual(['not_rooted', 'large_patch', 'chinch_bugs']);
  expect(ids('It could be new sod drying out before it has rooted, or dry soil.')).toEqual(['not_rooted', 'dry_spots']);
  expect(ids('It could be a dull mower blade or normal stress from cool weather.')).toEqual(['mowing']);
  expect(ids('It could be mowing while the grass was wet or too dry.')).toEqual(['mowing']);
  expect(ids('It could be dollarweed, beggarweed or clover.')).toEqual(['weeds']);
  expect(ids('It could be bermudagrass or another fine-bladed grassy weed.')).toEqual(['bermuda']);
});

test('a cause that is ruled out brings no treatment', () => {
  ['It could be dry soil, not chinch bugs.', 'It could be shade, not a weed problem.', 'It could be dry soil. Chinch bugs or large patch are unlikely.', 'It could be shade rather than large patch.']
    .forEach((line) => expect(fixesFor(line, Object.keys(FIXES)).filter((fix) => fix.treats && fix.id !== 'dry_spots')).toEqual([]));
  expect(ids('It could be sod that hasn’t rooted yet or chinch bugs.')).toEqual(['not_rooted', 'chinch_bugs']);
});

test('a treatment the season or the grass does not have is never offered', () => {
  expect(fixes({})).toContain('large_patch');
  expect(fixes({ today: '2026-07-05' })).not.toContain('large_patch');
  expect(fixes({ today: '2026-07-05' })).toContain('gray_leaf_spot');
  // Take-all is treated in spring and fall only: the rest of the year the card says so.
  expect(fixes({ today: '2026-03-05' })).toContain('take_all');
  expect(fixes({})).toContain('take_all_wait');
  expect(fixes({})).not.toContain('take_all');
  expect(fixes({ grass: 'bahia' })).toEqual(['dry_check', 'mowing', 'shade']);
  process.env.GATE_LAWN_V13 = 'false';
  expect(fixes({})).toEqual(['dry_check', 'mowing', 'shade']);
});

test('chinch bugs are treated in any month, but not while new sod holds the product', () => {
  ['2026-01-10', '2026-07-05', '2026-12-24'].forEach((today) => expect(fixes({ today })).toContain('chinch_bugs'));
  expect(fixes({ sod: sodLaid('2026-12-10') })).not.toContain('chinch_bugs');
});

test('weeds wait for new sod to root, and for a grass we know', () => {
  expect(fixes({})).toContain('weeds');
  const rooting = fixes({ sod: sodLaid('2026-11-11') });
  expect(rooting).toEqual(expect.arrayContaining(['not_rooted', 'weeds_after_rooting']));
  expect(rooting).not.toContain('weeds');
  expect(fixes({ grass: null })).toContain('weeds_after_grass');
  expect(fixes({ grass: null })).not.toContain('weeds');
  expect(fixes({ sod: sodLaid('2026-11-11', '2026-12-20') })).not.toContain('not_rooted');
});

test('the finer-grass add-on is named only for St. Augustine or an unknown grass, only while it is sold, and in its season', () => {
  expect(fixes({})).toContain('bermuda');
  expect(fixes({ today: '2026-05-05' })).toContain('bermuda_now');
  expect(fixes({ today: '2026-05-05' })).not.toContain('bermuda');
  expect(fixes({ grass: 'zoysia' })).not.toContain('bermuda');
  process.env.GATE_BERMUDA_SUPPRESSION = 'false';
  expect(fixes({})).not.toContain('bermuda');
});

test('no fix names a price, a product or a guarantee', () => {
  const { findDisallowedWalkthroughReason } = require('../services/estimate-walkthrough-sanitizer');
  Object.values(FIXES).forEach(({ text }) => {
    expect(text).not.toMatch(/\$|\d\s*%|guarant|\bsafe\b|eliminat/i);
    expect(findDisallowedWalkthroughReason(text, { serviceKey: 'lawn_care', estimateScope: 'none' }).code || 'ok').not.toMatch(/product|dollar/);
  });
});
