'use strict';

const catalog = require('../services/species-catalog');
const { isApproved } = require('../services/species-catalog-approval');
const { fieldChecksForSpecies } = require('../services/species-field-checks');
const { approvedStaffEntry, lookAlikesOf, problemsForStop } = require('../services/species-staff-entry');

const names = (stop) => problemsForStop(stop).map((problem) => problem.id);
const lawn = (scheduledDate) => ({ serviceLine: 'lawn', programKey: 'st_augustine', scheduledDate });

describe('what to look for on a stop', () => {
  test('lists the approved problems of its service and month, the owner\'s field checks first', () => {
    const december = names(lawn('2026-12-23'));
    expect(december).toContain('large-patch');
    expect(december).not.toContain('chinch-bug');
    expect(names(lawn('2026-07-01'))[0]).toBe('chinch-bug');
    for (const list of [december, names(lawn('2026-07-01'))]) {
      const checked = list.map((slug) => fieldChecksForSpecies(slug).length > 0);
      expect(checked.lastIndexOf(true)).toBeLessThan(checked.includes(false) ? checked.indexOf(false) : checked.length);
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
          expect(entry.service.line).toBe(key);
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
    const draft = catalog.listEntries().find((entry) => !isApproved(entry));
    expect(approvedStaffEntry(draft.slug)).toBeNull();
    expect(approvedStaffEntry('no-such-pest')).toBeNull();
    expect(approvedStaffEntry('chinch-bug').slug).toBe('chinch-bug');
    expect(lookAlikesOf('chinch-bug')).toEqual([expect.objectContaining({ id: 'big-eyed-bug', name: expect.any(String), difference: expect.stringMatching(/beneficial/) })]);
    const drafts = new Set(catalog.listEntries().filter((entry) => !isApproved(entry)).map((entry) => entry.slug));
    expect(catalog.listEntries().flatMap((entry) => lookAlikesOf(entry.slug)).filter((other) => drafts.has(other.id))).toEqual([]);
  });
});
