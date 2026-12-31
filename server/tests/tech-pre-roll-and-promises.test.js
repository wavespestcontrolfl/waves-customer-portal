'use strict';

process.env.GATE_CALL_COMMITMENTS = 'true';

// The promise list itself (visit-promises.js) is the real one; only the ledger it reads is mocked.
jest.mock('../services/call-commitments', () => ({ listOpenCommitments: jest.fn() }));
jest.mock('../services/sms-operational-actions', () => ({ smsCommitmentsEnabled: () => false }));
jest.mock('../services/truck-kit', () => ({
  truckKitStatus: jest.fn(),
}));

const { listOpenCommitments } = require('../services/call-commitments');
const truckKit = require('../services/truck-kit');
const {
  openArrivalPromises,
  evaluateArrivalPromises,
  evaluateCompanionServices,
  evaluatePreRollGate,
} = require('../services/tech-pre-roll-gate');

function makeConn(tables = {}) {
  return (table) => {
    let rows = Array.isArray(tables[table]) ? tables[table].slice() : [];
    const q = {
      where(a, b) {
        if (typeof a === 'object' && a !== null) {
          rows = rows.filter((r) => Object.entries(a).every(([k, v]) => String(r[k]) === String(v)));
        } else {
          const key = String(a).replace(/^[a-z_]+\./, '');
          rows = rows.filter((r) => String(r[key]) === String(b));
        }
        return q;
      },
      whereNull(col) {
        rows = rows.filter((r) => r[col] == null);
        return q;
      },
      select: async () => rows,
      first: async () => rows[0] || null,
    };
    return q;
  };
}

describe('Tier 1 Build 2 — arrival promises, companion-service check, and paid-shift pre-roll gate', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  const ledger = (table) => ({ whereIn: () => ({ select: async () => (table === 'call_commitments' ? [] : null) }) });
  const call = (id, description, day) => ({ id, description, call_log_id: `call-${id}`, call_started_at: `2026-12-${day}T15:00:00Z` });
  const LAWN_STOP = { id: 'svc-lawn-1', customer_id: 'cust-1', service_type: 'Every 6 Weeks Lawn Care Service' };

  test('evaluateArrivalPromises lists the real open promises, newest first, with access codes and phones redacted', async () => {
    listOpenCommitments.mockResolvedValue([
      call('p2', 'Spot-treat dollarweed by west bed', 17),
      call('p1', 'Check behind pool heater for ants; gate code 4829# call 941-555-1234', 18),
    ]);
    const lines = await evaluateArrivalPromises(ledger, LAWN_STOP);
    expect(lines[0]).toContain('2 customer promises');
    expect(lines[1]).toContain('Check behind pool heater for ants');
    expect(lines[1]).not.toContain('4829');
    expect(lines[1]).not.toContain('941-555-1234');
    expect(lines[2]).toContain('Spot-treat dollarweed');
    // The spoken arrival facts (tech-instant-answers.js houseFacts) read the same list.
    expect(await openArrivalPromises(ledger, LAWN_STOP)).toHaveLength(2);
    expect(listOpenCommitments).toHaveBeenCalledWith(ledger, expect.objectContaining({ customerId: 'cust-1' }));
  });

  test('a promised confirmation text never reaches the technician', async () => {
    listOpenCommitments.mockResolvedValue([call('p1', 'Agent will send an SMS appointment confirmation', 18)]);
    expect(await evaluateArrivalPromises(ledger, LAWN_STOP)).toEqual(['No open office promises on file for this stop.']);
  });

  test('a ledger that cannot be read says so', async () => {
    listOpenCommitments.mockRejectedValue(new Error('down'));
    expect((await evaluateArrivalPromises(ledger, LAWN_STOP))[0]).toContain('could not be read');
  });

  test('evaluateCompanionServices catches unfinished companion service and earlier open on_site stop, ignoring completed stops with stale track_state', async () => {
    const conn = makeConn({
      scheduled_services: [
        { id: 's1', technician_id: 't1', scheduled_date: '2026-12-19', customer_id: 'c1', property_id: 'p1', service_type: 'Quarterly Pest Control Service', status: 'completed' },
        { id: 's2', technician_id: 't1', scheduled_date: '2026-12-19', customer_id: 'c1', property_id: 'p1', service_type: 'Every 6 Weeks Lawn Care Service', status: 'on_site' },
        { id: 's0', technician_id: 't1', scheduled_date: '2026-12-19', customer_id: 'c0', property_id: 'p0', service_type: 'Bi-Monthly Tree & Shrub Care Service', status: 'on_site' },
        { id: 's-done', technician_id: 't1', scheduled_date: '2026-12-19', customer_id: 'c9', property_id: 'p9', service_type: 'Monthly Pest Control Service', status: 'completed', track_state: 'on_property' },
      ],
    });
    const lines = await evaluateCompanionServices(conn, {
      id: 's1', technician_id: 't1', scheduled_date: '2026-12-19', customer_id: 'c1', property_id: 'p1',
    });
    expect(lines.some((l) => l.includes('2 services scheduled (1 finished)') && l.includes('Every 6 Weeks Lawn Care Service'))).toBe(true);
    expect(lines.some((l) => l.includes('1 earlier stop still open on site') && l.includes('Bi-Monthly Tree & Shrub Care Service'))).toBe(true);
    expect(lines.some((l) => l.includes('Monthly Pest Control Service'))).toBe(false);
  });

  test('evaluatePreRollGate stays silent off-clock (even if stop is on_site) and warns on-clock for missing fert cert and real truckKitStatus fields', async () => {
    const offClockConn = makeConn({
      time_entries: [{ id: 'te-old', technician_id: 'matt-1', entry_type: 'shift', status: 'completed' }],
      technicians: [{ id: 'matt-1', role: 'technician', fl_applicator_license: 'JE123' }],
    });
    const offClock = await evaluatePreRollGate(offClockConn, {
      technicianId: 'matt-1',
      stop: { id: 's1', status: 'on_site', service_type: 'Every 6 Weeks Lawn Care Service' },
    });
    expect(offClock[0]).toContain('after your paid shift starts');
    expect(truckKit.truckKitStatus).not.toHaveBeenCalled();

    const onClockConn = makeConn({
      time_entries: [{ id: 'te-1', technician_id: 'matt-1', entry_type: 'shift', status: 'active' }],
      technicians: [{ id: 'matt-1', role: 'technician', fl_applicator_license: 'JE123', license_categories: ['GHP'] }],
    });
    truckKit.truckKitStatus.mockResolvedValue({
      kit: [{ name: 'FlowZone 4-gal Backpack', open_issue: { type: 'damaged', description: 'Damaged wand' } }],
      gaps: [{ serviceId: 's1', serviceType: 'Every 6 Weeks Lawn Care Service', missing: ['LESCO Spreader'] }],
    });
    const onClock = await evaluatePreRollGate(onClockConn, {
      technicianId: 'matt-1',
      stop: { id: 's1', status: 'confirmed', service_type: 'Every 6 Weeks Lawn Care Service' },
    });
    expect(onClock.some((l) => l.includes('Manatee County fertilizer cert'))).toBe(true);
    expect(onClock.some((l) => l.includes('FlowZone 4-gal Backpack'))).toBe(true);
    expect(onClock.some((l) => l.includes('LESCO Spreader'))).toBe(true);
  });

  test('evaluatePreRollGate warns fail-closed if technician profile is missing, and clears certified tech with healthy truck kit', async () => {
    const missingProfileConn = makeConn({
      time_entries: [{ id: 'te-2', technician_id: 'matt-1', entry_type: 'shift', status: 'active' }],
      technicians: [],
    });
    truckKit.truckKitStatus.mockResolvedValue({ kit: [{ name: 'Backpack', open_issue: null }], gaps: [] });
    const missingProfile = await evaluatePreRollGate(missingProfileConn, {
      technicianId: 'matt-1',
      stop: { id: 's2', status: 'confirmed', service_type: 'Every 6 Weeks Lawn Care Service' },
    });
    expect(missingProfile.some((l) => l.includes('could not verify technician fertilizer certification profile'))).toBe(true);

    const conn = makeConn({
      time_entries: [{ id: 'te-2', technician_id: 'matt-1', entry_type: 'shift', status: 'active' }],
      technicians: [{ id: 'matt-1', role: 'technician', fl_applicator_license: 'LF-9910', license_categories: ['Manatee GI-BMP'], license_expiry: '2027-12-31' }],
    });
    const lines = await evaluatePreRollGate(conn, {
      technicianId: 'matt-1',
      stop: { id: 's2', status: 'confirmed', service_type: 'Every 6 Weeks Lawn Care Service' },
      now: new Date('2026-12-19T14:00:00Z'),
    });
    expect(lines).toEqual(['Pre-roll check clear: qualifications and truck gear look good for this stop.']);
  });
});
