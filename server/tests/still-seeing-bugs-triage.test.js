'use strict';

const { triageStillSeeingBugs } = require('../services/still-seeing-bugs-triage');
const { customerCopyViolations } = require('../services/service-report/technician-report-copy');

describe('still-seeing-bugs-triage', () => {
  test('ants honor non-repellent colony transfer rule and never say ants may stay', () => {
    const day4 = triageStillSeeingBugs({ pestFamily: 'ghost_ants', productCategory: 'non_repellent', daysSinceService: 4 });
    expect(day4.verdict).toBe('normal');
    expect(day4.includeReserviceLink).toBe(false);
    expect(day4.explanation).toMatch(/non-repellents/i);
    expect(day4.explanation).not.toMatch(/ants may stay/i);

    const day12 = triageStillSeeingBugs({ pestFamily: 'ants', daysSinceService: 12 });
    expect(day12.verdict).toBe('watch');
    expect(day12.includeReserviceLink).toBe(false);

    const day18 = triageStillSeeingBugs({ pestFamily: 'ants', daysSinceService: 18 });
    expect(day18.verdict).toBe('reservice_now');
    expect(day18.includeReserviceLink).toBe(true);
  });

  test('general pest uses 14-day flush window; German roaches & specialty never auto-link free re-service', () => {
    expect(triageStillSeeingBugs({ pestFamily: 'spiders', daysSinceService: 7 })).toMatchObject({
      verdict: 'normal',
      includeReserviceLink: false,
    });
    expect(triageStillSeeingBugs({ pestFamily: 'general_pest', daysSinceService: 16 })).toMatchObject({
      verdict: 'reservice_now',
      includeReserviceLink: true,
    });
    expect(triageStillSeeingBugs({ pestFamily: 'german_roaches', daysSinceService: 25 })).toMatchObject({
      verdict: 'reservice_now',
      includeReserviceLink: false,
    });
    expect(triageStillSeeingBugs({ pestFamily: 'drain_flies', daysSinceService: 5 })).toMatchObject({
      verdict: 'watch',
      includeReserviceLink: false,
    });
    expect(triageStillSeeingBugs({ pestFamily: 'unknown_pest', daysSinceService: 5 })).toMatchObject({
      verdict: 'watch',
      includeReserviceLink: false,
    });
    // Missing or blank daysSinceService must NEVER coerce to 0 (same-day normal)
    for (const missing of [null, undefined, '', '   ']) {
      expect(triageStillSeeingBugs({ pestFamily: 'ants', daysSinceService: missing })).toMatchObject({
        verdict: 'watch',
        includeReserviceLink: false,
      });
    }
  });

  test('every triage explanation passes customerCopyViolations and never mentions brand names or mix rates', () => {
    const cases = [
      ['ants', 3], ['ants', 12], ['ants', 20],
      ['general_pest', 3], ['general_pest', 12], ['general_pest', 20],
      ['german_roaches', 5], ['german_roaches', 18], ['german_roaches', 25],
      ['drain_flies', 4], ['fleas', 8], ['fleas', 20], ['unknown', -1],
    ];
    for (const [pestFamily, daysSinceService] of cases) {
      const res = triageStillSeeingBugs({ pestFamily, productCategory: 'non_repellent', daysSinceService });
      expect(customerCopyViolations(res.explanation)).toEqual([]);
      expect(res.explanation).not.toMatch(/taurus|crosscheck|antapex|alpine|talak|gentrol|fl oz|epa/i);
    }
  });
});
