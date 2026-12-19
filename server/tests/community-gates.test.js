'use strict';

const {
  validCoordPair,
  validateHoursRule,
  etClockFromVisit,
  isGateOpenAt,
  simplifyTrack,
  selectVisitGateGuidance,
  sanitizeGateGuidanceForTech,
  reconcileWaypoint,
} = require('../services/community-gates');

describe('community-gates pure helpers', () => {
  test('validCoordPair rejects null, empty string, booleans, out-of-range, and (0,0)', () => {
    expect(validCoordPair(27.4512345, -82.4123456)).toEqual({ lat: 27.451235, lng: -82.412346 });
    expect(validCoordPair(null, -82.41)).toBeNull();
    expect(validCoordPair(27.45, '')).toBeNull();
    expect(validCoordPair(27.45, '   ')).toBeNull();
    expect(validCoordPair(true, -82.41)).toBeNull();
    expect(validCoordPair(0, 0)).toBeNull();
    expect(validCoordPair(91, -82)).toBeNull();
    expect(validCoordPair(27, -181)).toBeNull();
    expect(validCoordPair('bad', -82)).toBeNull();
  });

  test('validateHoursRule accepts valid rules and rejects null/boolean/blank/reversed times', () => {
    expect(validateHoursRule(null)).toEqual({ value: null });
    expect(validateHoursRule({ days: [5, 1, 1, 3], openMin: 420, closeMin: 1020 })).toEqual({
      value: { days: [1, 3, 5], openMin: 420, closeMin: 1020 },
    });
    expect(validateHoursRule({ days: [null], openMin: 420, closeMin: 1020 }).error).toBeDefined();
    expect(validateHoursRule({ days: [1], openMin: null, closeMin: 1020 }).error).toBeDefined();
    expect(validateHoursRule({ days: [1], openMin: false, closeMin: 1020 }).error).toBeDefined();
    expect(validateHoursRule({ days: [1], openMin: '', closeMin: 1020 }).error).toBeDefined();
    expect(validateHoursRule({ days: [], openMin: 420, closeMin: 1020 }).error).toBeDefined();
    expect(validateHoursRule({ days: [1], openMin: 1020, closeMin: 420 }).error).toBeDefined();
    expect(validateHoursRule({ days: [7], openMin: 420, closeMin: 1020 }).error).toBeDefined();
    expect(validateHoursRule(false).error).toBeDefined();
    expect(validateHoursRule(0).error).toBeDefined();
    expect(validateHoursRule('').error).toBeDefined();
    expect(validateHoursRule({ days: [[1]], openMin: 420, closeMin: 1020 }).error).toBeDefined();
    expect(validateHoursRule({ days: [1], openMin: [420], closeMin: 1020 }).error).toBeDefined();
  });

  test('malformed falsy hoursRule fails closed through serializeGate and isGateOpenAt', () => {
    expect(isGateOpenAt(false, new Date('2027-01-14T15:30:00Z'))).toBe(false);
    expect(isGateOpenAt(0, new Date('2027-01-14T15:30:00Z'))).toBe(false);
    expect(isGateOpenAt('', new Date('2027-01-14T15:30:00Z'))).toBe(false);
    const g = selectVisitGateGuidance({
      neighborhood: { id: 'nb-1', name: 'Sample Bad Hours' },
      gates: [{ id: 'g-bad', neighborhood_id: 'nb-1', label: 'Corrupt', entry_ok: true, exit_ok: true, status: 'verified', access_kind: 'vendor', lat: 27.45, lng: -82.41, source: 'office', hours_rule: false }],
    });
    expect(g.entryGate).toBeNull();
    expect(g.blockedGates).toHaveLength(1);
  });

  test('sanitizeGateGuidanceForTech redacts codes on labels and laneNotes outside tech visit window', () => {
    const raw = {
      neighborhoodId: 'nb-1', neighborhoodName: 'Sample',
      entryGate: { id: 'g1', label: 'South gate #4582', laneNote: 'Use code 9911 at box' },
      exitGate: { id: 'g2', label: 'North exit', laneNote: 'Exit pin 2468' },
      restrictedGates: [{ id: 'g3', label: 'RFID 7777' }],
      blockedGates: [{ id: 'g3', label: 'RFID #7777' }],
    };
    const techReq = { techRole: 'technician', technicianId: 'tech-1' };
    const completedVisit = { technician_id: 'tech-1', status: 'completed', scheduled_date: '2027-01-14' };
    const scrubbed = sanitizeGateGuidanceForTech(raw, techReq, completedVisit, ['7777']);
    expect(scrubbed.entryGate.label).not.toContain('4582');
    expect(scrubbed.entryGate.laneNote).not.toContain('9911');
    expect(scrubbed.exitGate.laneNote).not.toContain('2468');
    expect(scrubbed.restrictedGates[0].label).not.toContain('7777');
    expect(scrubbed.blockedGates[0].label).not.toContain('7777');
    // Admin request keeps text intact
    const adminRes = sanitizeGateGuidanceForTech(raw, { techRole: 'admin' }, completedVisit);
    expect(adminRes).toBe(raw);
    expect(sanitizeGateGuidanceForTech(raw, null, completedVisit)).toBe(raw);
  });

  test('isGateOpenAt and etClockFromVisit evaluate appointment day/window in Eastern time', () => {
    const weekdayVendor = { days: [1, 2, 3, 4, 5], openMin: 420, closeMin: 1020 };
    expect(isGateOpenAt(weekdayVendor, new Date('2027-01-14T15:30:00Z'))).toBe(true);
    expect(isGateOpenAt(weekdayVendor, new Date('2027-01-14T22:00:00Z'))).toBe(false);
    expect(isGateOpenAt(weekdayVendor, new Date('2027-01-16T16:00:00Z'))).toBe(false);
    expect(isGateOpenAt(weekdayVendor, new Date('2027-07-15T11:05:00Z'))).toBe(true);
    // Saturday visit evaluated using its scheduled_date + window_start (not Thursday request time)
    const satClock = etClockFromVisit({ scheduled_date: '2027-01-16', window_start: '10:00:00' });
    expect(satClock).toEqual({ weekday: 6, mins: 600 });
    expect(isGateOpenAt(weekdayVendor, satClock)).toBe(false);
    // Missing window_start -> unknown arrival time: only unrestricted 24/7 gates qualify
    const unknownTimeClock = etClockFromVisit({ scheduled_date: '2027-01-14', window_start: null });
    expect(unknownTimeClock).toEqual({ weekday: 4, mins: null });
    expect(isGateOpenAt(weekdayVendor, unknownTimeClock)).toBe(false);
    expect(isGateOpenAt(null, unknownTimeClock)).toBe(true);
  });

  test('simplifyTrack deduplicates, strips missing/invalid points, and preserves endpoints', () => {
    const pts = [];
    for (let i = 0; i < 100; i += 1) pts.push([27.4 + i * 0.0001, -82.4 - i * 0.0001]);
    pts.splice(5, 0, [0, 0], [null, -82.4], [27.4, ''], ['bad', -82]);
    const out = simplifyTrack(pts, 20);
    expect(out.length).toBe(20);
    expect(out[0]).toEqual([27.4, -82.4]);
    expect(out[out.length - 1]).toEqual([27.4099, -82.4099]);
  });

  test('selectVisitGateGuidance never routes to observed, disputed, temp_closed, restricted, or resident_only gates', () => {
    const res = selectVisitGateGuidance({
      neighborhood: { id: 'nb-1', name: 'Sample Oaks' },
      gates: [
        { id: 'g1', neighborhood_id: 'nb-1', label: 'Observed', entry_ok: true, exit_ok: true, status: 'observed', access_kind: 'guardhouse', lat: 27.41, lng: -82.41, source: 'bouncie' },
        { id: 'g2', neighborhood_id: 'nb-1', label: 'Disputed', entry_ok: true, exit_ok: true, status: 'disputed', access_kind: 'guardhouse', lat: 27.42, lng: -82.42, source: 'bouncie' },
        { id: 'g3', neighborhood_id: 'nb-1', label: 'Resident RFID', entry_ok: true, exit_ok: true, status: 'verified', access_kind: 'resident_only', lat: 27.43, lng: -82.43, source: 'office' },
      ],
    });
    expect(res.entryGate).toBeNull();
    expect(res.exitGate).toBeNull();
    expect(res.verified).toBe(false);
    expect(res.unverifiedCount).toBe(2);
    expect(res.blockedGates).toHaveLength(2);
  });

  test('selectVisitGateGuidance requires matching entry_gate_id and address_key before returning insideTrack', () => {
    const gate = { id: 'g-open', neighborhood_id: 'nb-1', label: 'South gate', entry_ok: true, exit_ok: true, status: 'verified', access_kind: 'guardhouse', lat: 27.45, lng: -82.41, source: 'office' };
    // Deleted gate (SET NULL on entry_gate_id) must NOT leak stale track onto another gate
    const orphaned = selectVisitGateGuidance({
      neighborhood: { id: 'nb-1', name: 'Sample Hills' },
      gates: [gate],
      homeAddressKey: 'addr-1',
      track: { entry_gate_id: null, address_key: 'addr-1', inside_track: [[27.46, -82.42], [27.455, -82.415]] },
    });
    expect(orphaned.entryGate.id).toBe('g-open');
    expect(orphaned.insideTrack).toEqual([]);

    // Customer moved in-place (address_key changed) -> old driveway track invalidated
    const moved = selectVisitGateGuidance({
      neighborhood: { id: 'nb-1', name: 'Sample Hills' },
      gates: [gate],
      homeAddressKey: 'addr-new',
      track: { entry_gate_id: 'g-open', address_key: 'addr-old', inside_track: [[27.45, -82.41], [27.455, -82.415]] },
    });
    expect(moved.insideTrack).toEqual([]);

    const matched = selectVisitGateGuidance({
      neighborhood: { id: 'nb-1', name: 'Sample Hills' },
      gates: [gate],
      homeAddressKey: 'addr-1',
      track: { entry_gate_id: 'g-open', address_key: 'addr-1', inside_track: [[27.45, -82.41], [27.455, -82.415]] },
    });
    expect(matched.insideTrack).toHaveLength(2);
  });

  test('reconcileWaypoint suppresses legacy pins near restricted, exit-only, or closed-hours gates', () => {
    const legacy = { lat: 27.4501, lng: -82.4101 };
    // Verified entry gate overrides legacy pin
    expect(reconcileWaypoint(legacy, {
      entryGate: { lat: 27.4600, lng: -82.4200 },
      blockedGates: [],
    })).toEqual({ lat: 27.4600, lng: -82.4200 });

    // Exit-only verified gate blocks legacy pin at the same spot
    const exitOnlyGuidance = selectVisitGateGuidance({
      neighborhood: { id: 'nb-1', name: 'Sample Exit' },
      gates: [{ id: 'g-ex', neighborhood_id: 'nb-1', label: 'Exit only', entry_ok: false, exit_ok: true, status: 'verified', access_kind: 'open_exit', lat: 27.4502, lng: -82.4102, source: 'office' }],
    });
    expect(reconcileWaypoint(legacy, exitOnlyGuidance)).toBeNull();

    // Weekday-only vendor gate closed on Saturday blocks legacy pin at that gate
    const closedHoursGuidance = selectVisitGateGuidance({
      neighborhood: { id: 'nb-1', name: 'Sample Vendor' },
      gates: [{
        id: 'g-ven', neighborhood_id: 'nb-1', label: 'Vendor gate', entry_ok: true, exit_ok: false, status: 'verified', access_kind: 'vendor',
        lat: 27.4502, lng: -82.4102, source: 'office', hours_rule: { days: [1, 2, 3, 4, 5], openMin: 420, closeMin: 1020 },
      }],
      now: etClockFromVisit({ scheduled_date: '2027-01-16', window_start: '10:00:00' }),
    });
    expect(reconcileWaypoint(legacy, closedHoursGuidance)).toBeNull();

    // Unblocked legacy pin stays intact when no verified entry gate exists yet
    expect(reconcileWaypoint(legacy, {
      entryGate: null,
      blockedGates: [{ lat: 27.4900, lng: -82.4900, status: 'restricted' }],
    })).toEqual(legacy);
  });
});
