'use strict';

const {
  validCoordPair,
  validateHoursRule,
  isGateOpenAt,
  simplifyTrack,
  selectVisitGateGuidance,
} = require('../services/community-gates');

describe('community-gates pure helpers', () => {
  test('validCoordPair rejects null, out-of-range, and (0,0)', () => {
    expect(validCoordPair(27.4512345, -82.4123456)).toEqual({ lat: 27.451235, lng: -82.412346 });
    expect(validCoordPair(0, 0)).toBeNull();
    expect(validCoordPair(91, -82)).toBeNull();
    expect(validCoordPair(27, -181)).toBeNull();
    expect(validCoordPair('bad', -82)).toBeNull();
  });

  test('validateHoursRule accepts valid rules and rejects bad days or reversed times', () => {
    expect(validateHoursRule(null)).toEqual({ value: null });
    expect(validateHoursRule({ days: [5, 1, 1, 3], openMin: 420, closeMin: 1020 })).toEqual({
      value: { days: [1, 3, 5], openMin: 420, closeMin: 1020 },
    });
    expect(validateHoursRule({ days: [], openMin: 420, closeMin: 1020 }).error).toBeDefined();
    expect(validateHoursRule({ days: [1], openMin: 1020, closeMin: 420 }).error).toBeDefined();
    expect(validateHoursRule({ days: [7], openMin: 420, closeMin: 1020 }).error).toBeDefined();
  });

  test('isGateOpenAt respects Eastern time including DST and weekends', () => {
    const weekdayVendor = { days: [1, 2, 3, 4, 5], openMin: 420, closeMin: 1020 }; // Mon-Fri 7:00-17:00 ET
    // Wed Jan 14, 2027 10:30 EST = 15:30 UTC
    expect(isGateOpenAt(weekdayVendor, new Date('2027-01-14T15:30:00Z'))).toBe(true);
    // Wed Jan 14, 2027 17:00 EST = 22:00 UTC (closeMin exclusive)
    expect(isGateOpenAt(weekdayVendor, new Date('2027-01-14T22:00:00Z'))).toBe(false);
    // Sat Jan 16, 2027 11:00 EST = 16:00 UTC
    expect(isGateOpenAt(weekdayVendor, new Date('2027-01-16T16:00:00Z'))).toBe(false);
    // Thu Jul 15, 2027 07:05 EDT = 11:05 UTC
    expect(isGateOpenAt(weekdayVendor, new Date('2027-07-15T11:05:00Z'))).toBe(true);
    expect(isGateOpenAt(null, new Date('2027-01-16T03:00:00Z'))).toBe(true);
  });

  test('simplifyTrack deduplicates, strips invalid points, and downsamples preserving endpoints', () => {
    const pts = [];
    for (let i = 0; i < 100; i += 1) pts.push([27.4 + i * 0.0001, -82.4 - i * 0.0001]);
    pts.splice(5, 0, [0, 0], ['bad', -82]);
    const out = simplifyTrack(pts, 20);
    expect(out.length).toBe(20);
    expect(out[0]).toEqual([27.4, -82.4]);
    expect(out[out.length - 1]).toEqual([27.4099, -82.4099]);
  });

  test('selectVisitGateGuidance never promotes observed, disputed, temp_closed, or restricted gates', () => {
    const res = selectVisitGateGuidance({
      neighborhood: { id: 'nb-1', name: 'Sample Oaks' },
      gates: [
        { id: 'g1', neighborhood_id: 'nb-1', label: 'Observed', entry_ok: true, exit_ok: true, status: 'observed', access_kind: 'guardhouse', lat: 27.41, lng: -82.41, source: 'bouncie' },
        { id: 'g2', neighborhood_id: 'nb-1', label: 'Disputed', entry_ok: true, exit_ok: true, status: 'disputed', access_kind: 'guardhouse', lat: 27.42, lng: -82.42, source: 'bouncie' },
        { id: 'g3', neighborhood_id: 'nb-1', label: 'Resident RFID', entry_ok: true, exit_ok: true, status: 'restricted', access_kind: 'resident_only', lat: 27.43, lng: -82.43, source: 'office' },
      ],
    });
    expect(res.entryGate).toBeNull();
    expect(res.exitGate).toBeNull();
    expect(res.verified).toBe(false);
    expect(res.unverifiedCount).toBe(2);
    expect(res.restrictedGates).toHaveLength(1);
    expect(res.hasRestrictedExit).toBe(true);
  });

  test('selectVisitGateGuidance picks open vendor gate during vendor hours and falls back after hours', () => {
    const gates = [
      {
        id: 'g-main', neighborhood_id: 'nb-1', label: 'Main visitor gate',
        entry_ok: true, exit_ok: true, status: 'verified', access_kind: 'guardhouse',
        lat: 27.451, lng: -82.411, source: 'office', observed_days: 5,
      },
      {
        id: 'g-vendor', neighborhood_id: 'nb-1', label: 'Vendor gate',
        entry_ok: true, exit_ok: false, status: 'verified', access_kind: 'vendor',
        lat: 27.458, lng: -82.419, source: 'office', observed_days: 2,
        hours_rule: { days: [1, 2, 3, 4, 5], openMin: 420, closeMin: 1020 },
      },
    ];
    const track = {
      entry_gate_id: 'g-main',
      inside_track: [[27.451, -82.411], [27.452, -82.412]],
    };
    // Weekday morning -> prefers timed vendor gate (unless property pinned to g-main!)
    const pinnedRes = selectVisitGateGuidance({
      neighborhood: { id: 'nb-1', name: 'Sample Lakes' },
      gates,
      track,
      now: new Date('2027-01-14T15:30:00Z'),
    });
    expect(pinnedRes.entryGate.id).toBe('g-main');
    expect(pinnedRes.insideTrack).toEqual([[27.451, -82.411], [27.452, -82.412]]);

    // Unpinned home on weekday morning -> timed vendor gate wins
    const weekdayNoPin = selectVisitGateGuidance({
      neighborhood: { id: 'nb-1', name: 'Sample Lakes' },
      gates,
      track: null,
      now: new Date('2027-01-14T15:30:00Z'),
    });
    expect(weekdayNoPin.entryGate.id).toBe('g-vendor');
    expect(weekdayNoPin.exitGate.id).toBe('g-main');
    expect(weekdayNoPin.hasRestrictedExit).toBe(true); // split entry/exit > 100m

    // Saturday -> vendor gate closed, falls back to 24/7 main gate
    const satRes = selectVisitGateGuidance({
      neighborhood: { id: 'nb-1', name: 'Sample Lakes' },
      gates,
      track: null,
      now: new Date('2027-01-16T16:00:00Z'),
    });
    expect(satRes.entryGate.id).toBe('g-main');
  });

  test('selectVisitGateGuidance hides insideTrack if track belongs to a different gate', () => {
    const res = selectVisitGateGuidance({
      neighborhood: { id: 'nb-1', name: 'Sample Hills' },
      gates: [
        { id: 'g-open', neighborhood_id: 'nb-1', label: 'South gate', entry_ok: true, exit_ok: true, status: 'verified', access_kind: 'guardhouse', lat: 27.45, lng: -82.41, source: 'office' },
        { id: 'g-closed', neighborhood_id: 'nb-1', label: 'North gate', entry_ok: true, exit_ok: true, status: 'temp_closed', access_kind: 'guardhouse', lat: 27.46, lng: -82.42, source: 'office' },
      ],
      track: { entry_gate_id: 'g-closed', inside_track: [[27.46, -82.42], [27.455, -82.415]] },
    });
    expect(res.entryGate.id).toBe('g-open');
    expect(res.insideTrack).toEqual([]);
  });
});
