'use strict';

// Every shipped entry is approved, so these tests hold one back as a draft would be.
const mockHeld = new Set();
jest.mock('../services/species-catalog-approval', () => {
  const actual = jest.requireActual('../services/species-catalog-approval');
  return { ...actual, isApproved: (entry) => !mockHeld.has(entry?.slug) && actual.isApproved(entry) };
});

const catalog = require('../services/species-catalog');
const { isApproved } = require('../services/species-catalog-approval');
const { fieldChecksForSpecies } = require('../services/species-field-checks');
const { approvedStaffEntry, lookAlikesOf, problemsForStop } = require('../services/species-staff-entry');

const LOOK_FOR = require('../data/stop-look-for.json');

const ownList = (line) => ({ lawn: LOOK_FOR.lawn, tree_shrub: [...LOOK_FOR.palms, ...LOOK_FOR.shrubs] }[line] || []).map(({ slug }) => slug);
const names = (stop) => problemsForStop(stop).map((problem) => problem.id);
const lawn = (scheduledDate) => ({ serviceLine: 'lawn', programKey: 'st_augustine', scheduledDate });
const treeShrub = (scheduledDate) => ({ serviceLine: 'tree_shrub', programKey: 'tree_shrub', scheduledDate });

describe('what to look for on a stop', () => {
  test('lists the approved problems of its service and month, the owner\'s field checks first', () => {
    const december = names(lawn('2026-12-23'));
    expect(december).toContain('large-patch');
    expect(december).not.toContain('chinch-bug');
    expect(names(lawn('2026-07-01')).slice(0, 2)).toEqual(['drought-irrigation-stress', 'chinch-bug']);
    for (const list of [december, names(lawn('2026-07-01'))]) {
      const checked = list.filter((slug) => !ownList('lawn').includes(slug)).map((slug) => fieldChecksForSpecies(slug).length > 0);
      expect(checked.lastIndexOf(true)).toBeLessThan(checked.includes(false) ? checked.indexOf(false) : checked.length);
    }
  });

  test('a tree & shrub stop lists palms first, then shrubs and hedges, each problem once', () => {
    const problems = problemsForStop(treeShrub('2026-12-23'));
    const under = (section) => problems.filter((problem) => problem.section === section).map((problem) => problem.id);
    expect([...new Set(problems.map((problem) => problem.section))]).toEqual(['Palms', 'Shrubs and hedges']);
    // None of these showed before: a nutrient shortage, a referral-only disease, a pest with no peak month.
    expect(under('Palms')).toEqual(expect.arrayContaining(['potassium-deficiency-palm', 'ganoderma-butt-rot', 'lethal-bronzing', 'thielaviopsis-trunk-rot', 'cold-damage']));
    expect(under('Shrubs and hedges')).toEqual(expect.arrayContaining(['mealybug', 'tea-scale', 'micronutrient-chlorosis-shrubs', 'powdery-mildew']));
    expect(new Set(problems.map((problem) => problem.id)).size).toBe(problems.length);
    expect(problemsForStop(lawn('2026-12-23')).every((problem) => problem.section === null)).toBe(true);
  });

  test('the owner\'s list names real entries, keeps to its months, and leaves no palm problem under shrubs', () => {
    const all = Object.values(LOOK_FOR).flat();
    expect(all.filter(({ slug }) => !catalog.getEntry(slug))).toEqual([]);
    expect(new Set(all.map(({ slug }) => slug)).size).toBe(all.length);
    expect(names(treeShrub('2026-07-01'))).not.toContain('cold-damage');
    expect(names(lawn('2026-11-01'))).toContain('chinch-bug');
    for (const month of ['12', '01', '02']) expect(names(lawn(`2026-${month}-15`))).toContain('cold-stress-turf');
    expect(names(lawn('2026-03-15'))).not.toContain('cold-stress-turf');
    for (let month = 1; month <= 12; month += 1) {
      const shrubs = problemsForStop(treeShrub(`2026-${String(month).padStart(2, '0')}-15`)).filter((problem) => problem.section !== 'Palms');
      expect(shrubs.filter((problem) => /palm/.test(problem.id))).toEqual([]);
    }
  });

  test('never a draft, a rare pest, or the grass itself, in any month', () => {
    for (let month = 1; month <= 12; month += 1) {
      const date = `2026-${String(month).padStart(2, '0')}-15`;
      for (const key of ['lawn', 'pest', 'tree_shrub', 'mosquito', 'rodent', 'termite']) {
        for (const slug of names({ serviceLine: key, programKey: key, scheduledDate: date })) {
          const entry = catalog.getEntry(slug);
          expect(isApproved(entry)).toBe(true);
          expect(entry.range).not.toBe('rare');
          expect(['host', 'turf']).not.toContain(entry.kind);
          if (!ownList(key).includes(slug)) expect(entry.service.line).toBe(key);
        }
      }
    }
    expect(names(lawn('2026-07-01'))).not.toContain('st-augustinegrass');
  });

  test.each([
    ['a one-problem job', { serviceLine: 'pest', programKey: 'cockroach', scheduledDate: '2026-07-01' }],
    ['a stop with no program', { serviceLine: 'pest', programKey: null, scheduledDate: '2026-07-01' }],
    ['a stop with no date', { serviceLine: 'lawn', scheduledDate: null }],
  ])('%s has no list', (_name, stop) => expect(problemsForStop(stop)).toEqual([]));

  test('an ant re-service lists fire ants first when the customer named them, last when they did not', () => {
    const ants = (words) => names({ serviceLine: 'pest', programKey: 'pest', scheduledDate: '2026-12-26', group: 'ants', words });
    const isFire = (slug) => /fire-ant/.test(slug);
    const count = ants('').filter(isFire).length;
    expect(count).toBeGreaterThan(1);
    expect(ants('Fire ants by the mailbox').slice(0, count).every(isFire)).toBe(true);
    expect(ants('Ants in the kitchen').slice(-count).every(isFire)).toBe(true);
  });

  test('an entry opens only when approved, and its look-alikes are named', () => {
    expect(approvedStaffEntry('no-such-pest')).toBeNull();
    expect(approvedStaffEntry('chinch-bug').slug).toBe('chinch-bug');
    expect(lookAlikesOf('chinch-bug')).toEqual([expect.objectContaining({ id: 'big-eyed-bug', name: expect.any(String), difference: expect.stringMatching(/beneficial/) })]);
  });

  test('a draft entry never opens, and is never named as a look-alike', () => {
    expect(lookAlikesOf('chinch-bug').map((other) => other.id)).toContain('big-eyed-bug');
    mockHeld.add('big-eyed-bug');
    try {
      expect(approvedStaffEntry('big-eyed-bug')).toBeNull();
      expect(lookAlikesOf('chinch-bug').map((other) => other.id)).not.toContain('big-eyed-bug');
    } finally {
      mockHeld.clear();
    }
  });
});
