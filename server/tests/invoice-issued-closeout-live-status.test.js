// isLiveVisitStatus — the ONE null-tolerant predicate for "is this visit
// still live/open" (Codex round 16 P2 #4131), shared by
// resolveVisitForIssuedInvoice (invoice-issued-closeout.js) and the locked
// closeout recheck (complete-scheduled-service.js), which used to accept
// only the string statuses and threw issued_visit_in_progress on a legacy
// NULL-status visit the resolver had just admitted. No mocks needed — pure
// function, same OPEN_VISIT_STATUSES source both call sites derive from.
const {
  isLiveVisitStatus,
  isArrivedVisitStatus,
  OPEN_VISIT_STATUSES,
  ARRIVED_VISIT_STATUSES,
  isReportAfterPayHoldSkippedService,
} = require('../services/invoice-issued-closeout');

describe('isLiveVisitStatus', () => {
  test('a NULL (or undefined) status is live — the repository\'s legacy live-visit convention', () => {
    expect(isLiveVisitStatus(null)).toBe(true);
    expect(isLiveVisitStatus(undefined)).toBe(true);
  });

  test('every OPEN_VISIT_STATUSES entry is live', () => {
    for (const status of OPEN_VISIT_STATUSES) {
      expect(isLiveVisitStatus(status)).toBe(true);
    }
  });

  test('a terminal/in-progress status is not live', () => {
    for (const status of ['completed', 'cancelled', 'canceled', 'en_route', 'on_site', 'no_show']) {
      expect(isLiveVisitStatus(status)).toBe(false);
    }
  });
});

describe('isArrivedVisitStatus', () => {
  test('on_site is the only arrived status — en_route has not reached the property (owner 2026-10-04)', () => {
    expect(ARRIVED_VISIT_STATUSES).toEqual(['on_site']);
    expect(isArrivedVisitStatus('on_site')).toBe(true);
    for (const status of [null, undefined, 'pending', 'confirmed', 'en_route', 'completed', 'cancelled']) {
      expect(isArrivedVisitStatus(status)).toBe(false);
    }
  });

  test('no status is both unstarted and arrived', () => {
    for (const status of [...OPEN_VISIT_STATUSES, ...ARRIVED_VISIT_STATUSES]) {
      expect(isLiveVisitStatus(status) && isArrivedVisitStatus(status)).toBe(false);
    }
  });
});

describe('isReportAfterPayHoldSkippedService (owner 2026-12-02 close quick calls)', () => {
  test('skips non-chemical findingsTypes (trapping, exclusion, sanitation, wildlife)', () => {
    for (const findingsType of ['rodent_trapping', 'rodent_exclusion', 'rodent_sanitation', 'wildlife_trapping']) {
      expect(isReportAfterPayHoldSkippedService({ findingsType, serviceKey: 'rodent_trapping' })).toBe(true);
    }
  });

  test('skips quick-call serviceKeys (bee/wasp, mud dauber, web sweep, trapping/exclusion/sanitation) even when findingsType is null', () => {
    for (const key of [
      'bee_wasp_removal',
      'mud_dauber_removal',
      'area_addon_web_sweep',
      'rodent_trapping',
      'wildlife_trapping',
      'rodent_exclusion_only',
      'rodent_sanitation_standard',
      'trap_only_retainer_monthly',
    ]) {
      expect(isReportAfterPayHoldSkippedService({ serviceKey: key, findingsType: null })).toBe(true);
      expect(isReportAfterPayHoldSkippedService({ serviceKey: null, findingsType: null }, { service_key_snapshot: key })).toBe(true);
    }
  });

  test('falls back to complete quick-call service_type labels only when no serviceKey exists', () => {
    expect(isReportAfterPayHoldSkippedService({}, { service_type: 'Bee / Wasp Nest Removal Service' })).toBe(true);
    expect(isReportAfterPayHoldSkippedService({}, { service_type: 'Mud Dauber Nest Removal Service' })).toBe(true);
    expect(isReportAfterPayHoldSkippedService({}, { service_type: 'Web Sweep' })).toBe(true);
    expect(isReportAfterPayHoldSkippedService({}, { service_type: 'Web Sweep + Quarterly Pest' })).toBe(false);
    expect(isReportAfterPayHoldSkippedService({ serviceKey: 'pest_one_time' }, { service_type: 'Web Sweep' })).toBe(false);
  });

  test('keeps overnight hold for chemical, bait, and inspection services', () => {
    for (const [serviceKey, findingsType] of [
      ['pest_one_time', null],
      ['quarterly_pest', null],
      ['lawn_care', null],
      ['cockroach_control', 'cockroach'],
      ['rodent_bait_station', 'rodent_bait_station'],
      ['rodent_inspection', 'rodent_inspection'],
      ['rodent_general_one_time', 'rodent_inspection'],
      ['foam_drill', 'termite_treatment'],
      ['palm_injection_semiannual', 'palm_injection'],
      ['mosquito_barrier', null],
      ['bed_bug_treatment', null],
      ['flea_tick', null],
    ]) {
      expect(isReportAfterPayHoldSkippedService({ serviceKey, findingsType })).toBe(false);
    }
  });
});
