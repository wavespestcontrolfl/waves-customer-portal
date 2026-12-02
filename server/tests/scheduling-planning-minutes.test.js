// Owner planning minutes (2026-09-25; quarterly pest 35 from 2026-10-30; the
// 2026-11-26 per-service table, the owner ruling this file pins) and the capacity picker's stale-order
// fallback: the table itself, its gate, the placed-visit exemption, the
// clock-order rescue of a leftover stored order, and the day_overcommitted
// diagnosis.
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const { plannedWorkMinutes, placedVisitMinutes, newVisitMinutes } = require('../services/scheduling/planning-minutes');
const { _internals: { rowToDayStop, serviceToRouteStop } } = require('../services/auto-dispatch/candidate-slots');
const { stopPlanningMinutes } = require('../services/auto-dispatch/route-model');
const { workDuration } = require('../services/route-reorder-window-fit');
const { evaluateArrivalPlacement, _internals: { clockOrder, storedOrderStale, buildPlacementTarget } } = require('../services/scheduling/arrival-route');
const { ROUTE_WRITE_GUARD_COLUMNS } = require('../services/route-reorder');

const date = '2027-01-15';
const now = new Date('2027-01-01T12:00:00Z');
const clock = minutes => `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
const stop = (id, start, duration, extra = {}) => ({ id, scheduled_date: date, technician_id: 'tech',
  lat: 27.44, lng: -82.4, status: 'confirmed', window_start: clock(start), window_end: clock(start + duration),
  estimated_duration_minutes: duration,
  // An unnamed service (owner 2026-11-26 per-service table): keeps the legacy 60-minute charge.
  service_type: 'Wildlife Trapping Service', ...extra });
const travel = { lookup: () => ({ minutes: 0, source: 'google_traffic', reason: null }) };
const context = rows => ({ date, now, rows, prospective: true, target: stop('__candidate__', 960, 30), travel });
const options = (start, duration) => ({ windowStart: clock(start), windowEnd: clock(start + duration), durationMinutes: duration });

beforeEach(() => { process.env.GATE_SCHEDULING_CAPACITY = 'true'; });
afterEach(() => { delete process.env.GATE_SCHEDULING_CAPACITY; });

describe('planning minutes table', () => {
  const row = (service_type, extra = {}) => ({ service_type, window_start: '09:00', window_end: '10:00',
    estimated_duration_minutes: 60, ...extra });

  test.each([
    // Owner 2026-10-30 / 2026-12-02 GPS calibration: quarterly pest plans 35.
    ['Quarterly Pest Control Service', {}, 35],
    ['Pest Control Service', { is_recurring: true }, 35],
    ['Semiannual Pest Control Service', {}, 40],
    ['One-Time Pest Control', { is_recurring: true }, 40],
    ['Pest Control Service', {}, 40],
    // Owner 2026-11-26 / 2026-12-02 GPS-calibrated per-service table.
    ['Bi-Monthly Pest Control Service', {}, 30],
    ['Monthly Pest Control Service', {}, 25],
    ['Every 6 Weeks Lawn Care Service', {}, 25],
    ['Bi-Monthly Lawn Care Service', {}, 25],
    ['Monthly Lawn Care Service', {}, 20],
    ['One-Time Lawn Care Service', {}, 25],
    ['Lawn Care', {}, 25],
    ['Quarterly Pest Control Service', { is_callback: true }, 20],
    ['Pest Re-Service', {}, 20],
    ['Lawn Care Re-Service', {}, 15],
    ['Fire Ant Yard Treatment', {}, 15],
    ['Lawn Insect Spot Treatment', {}, 15],
    ['Shell, Rock & Paver Weed Control', {}, 15],
    ['Lawn Soil Test Service', {}, 15],
    ['Lawn Fertilization & Weed Control', {}, 25],
    ['Rodent Trapping Follow-Up Visit Service', { is_callback: true }, 20],
    ['Lawn Assessment', {}, 25],
    ['Waves Assessment', {}, 25],
    ['Termite Inspection', {}, 25],
    ['WDO Inspection Service', {}, 40],
    ['Rodent Control', {}, 30],
    ['Rodent Trapping Service', {}, 45],
    ['Rodent Trapping Follow-Up Visit Service', {}, 20],
    ['Quarterly Rodent Bait Station Service', {}, 20],
    ['Standard Trap-Only Retainer Service', {}, 20],
    ['Termite Bait Station Service', {}, 30],
    ['Termite Spot Treatment Service', {}, 45],
    ['Cockroach Treatment Service', {}, 35],
    ['Cockroach Treatment Service', { notes: 'Treatment 2 of 2 — included follow-up' }, 15],
    ['German Roach Cleanout Service', {}, 45],
    ['German Roach Cleanout Service', { followup_included: true }, 20],
    ['German Cockroach Treatment', {}, 45],
    ['Vehicle German Roach Treatment (2 Visits)', {}, 30],
    ['Vehicle Roach Add-On', {}, 30],
    ['Web Sweep', {}, 30],
    ['Bee / Wasp Nest Removal Service', {}, 30],
    ['Stinging Insect Removal', {}, 30],
    ['Recurring Foam Treatment', {}, 45],
    ['Rodent Trapping Follow Up', {}, 20],
    ['Rodent Trapping Follow Up', { is_callback: true }, 20],
    ['Trap-Only Monitoring', {}, 20],
    ['Palmetto Roach Knockdown', {}, 35],
    ['Pest Control Every Other Month', {}, 30],
    ['Pest Control Every 2 Months', {}, 30],
    ['Semiannual Palm Injection Service', {}, 25],
    ['Flea Control Service', {}, 30],
    ['Flea Control Service', { notes: 'Visit 2 follow-up spray' }, 15],
    ['Mosquito', {}, 30],
    ['Monthly Mosquito Control Service', {}, 30],
    ['Tree & Shrub Care', {}, 25],
    ['Bi-Monthly Tree & Shrub Care Service', {}, 25],
  ])('%s %o plans %i minutes', (name, extra, minutes) => {
    expect(plannedWorkMinutes(row(name, extra))).toBe(minutes);
    expect(workDuration(row(name, extra))).toBe(minutes);
  });

  test('a joined label keeps its stored long estimate', () => {
    expect(plannedWorkMinutes(row('Quarterly Pest + Termite Bait Station Service', { estimated_duration_minutes: 120 }))).toBe(120);
    expect(plannedWorkMinutes(row('Quarterly Pest + Termite Bait Station Service'))).toBeNull();
  });

  test('a new visit reads the engine key and the label alike', () => {
    expect(newVisitMinutes('trap_only', 60)).toBe(newVisitMinutes('Trap-Only Monitoring', 60));
    expect(newVisitMinutes('stinging_insect', 60)).toBe(newVisitMinutes('Bee / Wasp Nest Removal Service', 60));
  });

  test('owner 2026-11-26: roach plans 45 at most', () => {
    for (const name of ['Cockroach Treatment Service', 'German Roach Cleanout Service', 'Vehicle Roach Add-On', 'Cockroach Control']) {
      expect(plannedWorkMinutes(row(name))).toBeLessThanOrEqual(45);
    }
  });

  test.each(['Bed Bug Treatment', 'Rodent Exclusion Service', 'Rodent Trapping, Exclusion & Sanitation Service',
    'Termite Liquid Treatment Service', 'Slab Pre-Treat Termite Service', 'Lawn Dethatching Service',
    'Mosquito Misting System Installation', 'Wildlife Trapping Service', 'Pest & Lawn Combo',
    'Lawn + Tree & Shrub Service', 'Pest + Mosquito Service', 'Lawn Aeration Service', 'Lawn Plugging Service',
    'Quarterly Lawn Care Service + Flea Control Service', 'Lawn Renovation', null])(
    '%s keeps the legacy window/estimate rule (sized by its own estimate)', (name) => {
      expect(plannedWorkMinutes(row(name))).toBeNull();
      expect(workDuration(row(name))).toBe(60);
    });

  test('a stored long estimate is never planned shorter; a wide window alone is not work', () => {
    expect(plannedWorkMinutes(row('Quarterly Pest Control Service', { estimated_duration_minutes: 120 }))).toBe(120);
    // window_end is duration-driven: a long job keeps its estimate whether
    // its window ends off the hour or on it (Codex #4829 r3 P1).
    expect(plannedWorkMinutes(row('Quarterly Pest Control Service',
      { window_start: '09:00', window_end: '10:30', estimated_duration_minutes: 90 }))).toBe(90);
    // (owner 2026-11-26 per-service table: Termite Bait Station is a named 30-minute row)
    expect(plannedWorkMinutes(row('Termite Bait Station Service',
      { window_start: '09:00', window_end: '11:00', estimated_duration_minutes: 120 }))).toBe(120);
    // A wide window with the default estimate charges the table, not the span.
    expect(plannedWorkMinutes(row('Quarterly Pest Control Service',
      { window_start: '13:00', window_end: '16:00', estimated_duration_minutes: 60 }))).toBe(35);
  });

  test('gate off and the placed visit are not planned; a route group keeps its members\' sum', () => {
    const pest = row('Quarterly Pest Control Service');
    expect(plannedWorkMinutes({ ...pest, planning_exempt: true })).toBeNull();
    expect(plannedWorkMinutes({ ...pest, memberIds: ['a', 'b'], estimated_duration_minutes: 45 })).toBe(45);
    delete process.env.GATE_SCHEDULING_CAPACITY;
    expect(plannedWorkMinutes(pest)).toBeNull();
    expect(workDuration(pest)).toBe(60);
  });

  test('the visit being placed plans the table too when its allowance is the legacy hour or less (owner 2026-10-30)', () => {
    // Before 2026-10-30 the placed visit was planning_exempt and kept its caller's 60.
    const target = stop('existing', 9 * 60, 60, { service_type: 'Quarterly Pest Control Service', technician_id: null });
    const fit = evaluateArrivalPlacement({ date, now, rows: [], target, travel },
      { windowStart: '09:00', windowEnd: '10:00', durationMinutes: 0 });
    expect(fit.target.estimated_duration_minutes).toBe(35);
    expect(workDuration(fit.target)).toBe(35);
    // A stored estimate above the hour is real work and keeps its allowance.
    const long = { ...target, estimated_duration_minutes: 120 };
    const longFit = evaluateArrivalPlacement({ date, now, rows: [], target: long, travel },
      { windowStart: '09:00', windowEnd: '11:00', durationMinutes: 0 });
    expect(longFit.target.estimated_duration_minutes).toBe(120);
    // Gate off: the placed visit keeps its own allowance, byte for byte.
    delete process.env.GATE_SCHEDULING_CAPACITY;
    const off = evaluateArrivalPlacement({ date, now, rows: [], target, travel },
      { windowStart: '09:00', windowEnd: '10:00', durationMinutes: 0 });
    expect(off.target.estimated_duration_minutes).toBe(60);
    expect(off.target.planning_exempt).toBe(true);
  });

  test('every planning input rides the route-write guard on both sides of the lock', () => {
    // A signature built from rows missing an input would plan them
    // differently and abort every nightly write as stale.
    expect(ROUTE_WRITE_GUARD_COLUMNS).toEqual(expect.arrayContaining(['service_type', 'is_recurring', 'is_callback',
      'followup_included', 'notes', 'estimated_duration_minutes', 'window_start', 'window_end']));
  });

  test('followup_included package child plans cockroach 2nd stop at 15m even with initial service name', () => {
    const { plannedWorkMinutes } = require('../services/scheduling/planning-minutes');
    expect(plannedWorkMinutes({
      service_type: 'Cockroach Control Service',
      followup_included: true,
      preserveCapacity: true,
    })).toBe(15);
  });

  test('existing recurring stops open room a 60-minute charge would not', () => {
    // Two promises each at 09:00, 10:00 and 11:00. Charged 60 minutes apiece
    // the second 10:00 stop cannot arrive by 12:00; at the planned 35 the
    // morning finishes before noon and a 12:00 visit fits.
    const day = (service_type) => [9, 9, 10, 10, 11, 11].map((h, i) => stop(`s${i}`, h * 60, 60,
      { route_order: i + 1, service_type }));
    expect(evaluateArrivalPlacement(context(day('Wildlife Trapping Service')), options(12 * 60, 60)))
      .toMatchObject({ feasible: false, reason: 'day_overcommitted' });
    expect(evaluateArrivalPlacement(context(day('Quarterly Pest Control Service')), options(12 * 60, 60)).feasible)
      .toBe(true);
  });
});

describe('stale stored order', () => {
  test('a stored order that runs a 13:00 promise before a 09:00 one is rescued by clock order', () => {
    const rows = [
      stop('morning', 9 * 60, 60, { route_order: 2 }),
      stop('afternoon', 13 * 60, 60, { route_order: 1 }),
    ];
    const fit = evaluateArrivalPlacement(context(rows), options(16 * 60, 30));
    expect(fit.feasible).toBe(true);
    expect(fit.routeOrder).toEqual(['morning', 'afternoon', '__candidate__']);
    expect(fit.detourMinutes).toBeGreaterThanOrEqual(0);
  });

  test('an unnumbered stop also makes the day eligible for clock order', () => {
    const rows = [
      stop('afternoon', 13 * 60, 60, { route_order: 1 }),
      stop('morning', 9 * 60, 60, { route_order: null }),
    ];
    expect(evaluateArrivalPlacement(context(rows), options(16 * 60, 30)).routeOrder)
      .toEqual(['morning', 'afternoon', '__candidate__']);
  });

  test('a numeric gap in the stored order is stale; a resumed route and a visit group are not', () => {
    const at = (id, start, routeOrder) => stop(id, start, 60, { route_order: routeOrder });
    expect(storedOrderStale([at('a', 9 * 60, 1), at('b', 11 * 60, 3)])).toBe(true);
    expect(storedOrderStale([at('a', 9 * 60, 4), at('b', 11 * 60, 5)])).toBe(false);
    // A two-member visit group holds positions 1-2 as one grouped row.
    const members = [at('g1', 9 * 60, 1), at('g2', 9 * 60, 2), at('b', 11 * 60, 3)];
    expect(storedOrderStale([members[0], members[2]], members)).toBe(false);
  });

  test('clock order keeps a same-customer co-visit adjacent when another customer sorts between them', () => {
    const at = (id, customer, created, lat, address) => ({ ...stop(id, 9 * 60, 60), customer_id: customer, visit_id: null,
      created_at: created, lat, lng: -82.4, service_address_line1: address });
    const rows = [
      at('a-pest', 'cust-a', '2026-01-01T00:00:00Z', 27.44, '1 Main St'),
      at('b', 'cust-b', '2026-01-02T00:00:00Z', 27.5, '2 Oak Ave'),
      at('a-lawn', 'cust-a', '2026-01-03T00:00:00Z', 27.44, '1 Main St'),
    ];
    expect(clockOrder(rows).map(row => row.id)).toEqual(['a-pest', 'a-lawn', 'b']);
    // A different customer at the same time is not pulled.
    expect(clockOrder([rows[0], rows[1]]).map(row => row.id)).toEqual(['a-pest', 'b']);
  });

  test('a legacy time_window-only row is rescued into its REAL promised order, not left last by the board tiebreak', () => {
    // Both rows carry time_window only (no window_start), the pattern the
    // dispatch-board sort (currentOrder) always reads as unconstrained and
    // sorts last — so nulling route_order and re-running currentOrder (the
    // old clockOrder) reproduced the exact same inverted order it was
    // rescuing (Codex r1 P1). afternoon (route_order 1) before morning
    // (route_order 2) misses morning's own 08:00-12:00 promise once
    // afternoon's 60-minute job runs first; only sorting the fallback by the
    // REAL resolved window (effectiveWindowRange) rescues it.
    const legacy = (id, timeWindow, routeOrder) => ({ id, technician_id: 'tech', scheduled_date: date,
      lat: 27.44, lng: -82.4, status: 'confirmed', time_window: timeWindow, estimated_duration_minutes: 60,
      service_type: 'Wildlife Trapping Service', route_order: routeOrder, created_at: '2020-01-01T00:00:00Z' });
    const rows = [legacy('afternoon', 'afternoon', 1), legacy('morning', 'morning', 2)];
    const fit = evaluateArrivalPlacement(context(rows), options(16 * 60, 30));
    expect(fit.feasible).toBe(true);
    expect(fit.routeOrder).toEqual(['morning', 'afternoon', '__candidate__']);
  });
});

describe('day_overcommitted', () => {
  test('a day whose own stops cannot keep their promises says so', () => {
    // Two 09:00 promises (deadline 11:00) with 150 minutes of work each.
    const rows = [
      stop('first', 9 * 60, 60, { route_order: 1, estimated_duration_minutes: 150 }),
      stop('second', 9 * 60, 60, { route_order: 2, estimated_duration_minutes: 150 }),
    ];
    const fit = evaluateArrivalPlacement(context(rows), options(16 * 60, 30));
    expect(fit).toMatchObject({ feasible: false, reason: 'day_overcommitted' });
  });

  test('a visit that breaks an otherwise sound day stays arrival_window', () => {
    // 09:00 promise with 200 minutes of work: alone it is fine. A 10:00
    // promise either delays it past 11:00 or waits past its own 12:00.
    const rows = [stop('long', 9 * 60, 60, { route_order: 1, estimated_duration_minutes: 200 })];
    const fit = evaluateArrivalPlacement(context(rows), options(10 * 60, 120));
    expect(fit).toMatchObject({ feasible: false, reason: 'arrival_window' });
  });
});

describe('preserveCapacity (a version-2 hold accepted after a gate rollback)', () => {
  test('plannedWorkMinutes/workDuration honor a stamped preserveCapacity row even with the live gate off', () => {
    delete process.env.GATE_SCHEDULING_CAPACITY;
    const pest = { service_type: 'Quarterly Pest Control Service', window_start: '09:00', window_end: '10:00',
      estimated_duration_minutes: 60 };
    // The live gate alone still means legacy minutes...
    expect(plannedWorkMinutes(pest)).toBeNull();
    expect(workDuration(pest)).toBe(60);
    // ...but a row arrival-route.js stamped for a persisted preserveCapacity
    // path (a reservation_policy_version===2 hold committing while
    // GATE_SCHEDULING_CAPACITY is rolled back) keeps its owner minutes.
    expect(plannedWorkMinutes({ ...pest, preserveCapacity: true })).toBe(35);
    expect(workDuration({ ...pest, preserveCapacity: true })).toBe(35);
  });

  // The night search stamps every stop of every simulation step, and the gate read is two
  // process.env reads: under plan-only mode it was 4.5 of the 5.4 CPU-seconds the mode added to a
  // 46-visit sample of the 04:10 run (Nov 2 2026, the night the move checks ran out of time).
  test('a stamped row is planned from its own flag, without reading the gate; an unstamped row still reads it', () => {
    jest.isolateModules(() => {
      const capacityEnabled = jest.fn(() => false);
      const schedulingPlanMinutesOnly = jest.fn(() => false);
      jest.doMock('../services/scheduling/policy', () => ({ ...jest.requireActual('../services/scheduling/policy'), capacityEnabled }));
      jest.doMock('../config/feature-gates', () => ({ ...jest.requireActual('../config/feature-gates'), schedulingPlanMinutesOnly }));
      const planning = require('../services/scheduling/planning-minutes');
      const pest = { service_type: 'Quarterly Pest Control Service', estimated_duration_minutes: 60 };
      expect(planning.plannedWorkMinutes({ ...pest, preserveCapacity: true })).toBe(35);
      expect(capacityEnabled).not.toHaveBeenCalled();
      expect(schedulingPlanMinutesOnly).not.toHaveBeenCalled();
      expect(planning.plannedWorkMinutes(pest)).toBeNull();
      expect(capacityEnabled).toHaveBeenCalledTimes(1);
      expect(schedulingPlanMinutesOnly).toHaveBeenCalledTimes(1);
    });
  });

  test('evaluateArrivalPlacement threads context.preserveCapacity onto every row, not just capacityEnabled()', () => {
    delete process.env.GATE_SCHEDULING_CAPACITY;
    // Identical shape to "existing recurring stops open room a 60-minute
    // charge would not" above (six recurring-pest promises at 09/09/10/10/
    // 11/11), reached through context.preserveCapacity instead of the live
    // gate. Charged the legacy 60 minutes apiece — what plannedWorkMinutes
    // returned before it also honored preserveCapacity, even though
    // `capacity` (arrival-route.js) was already true via preserveCapacity —
    // the day cannot keep noon; planned at owner minutes (35 each) it can.
    const day = [9, 9, 10, 10, 11, 11].map((h, i) => stop(`s${i}`, h * 60, 60,
      { route_order: i + 1, service_type: 'Quarterly Pest Control Service' }));
    const fit = evaluateArrivalPlacement({ ...context(day), preserveCapacity: true }, options(12 * 60, 60));
    expect(fit.feasible).toBe(true);
  });

  // The nightly auto-dispatch arrival search (GATE_AUTO_DISPATCH_ARRIVAL_SEARCH,
  // owner 2026-10-24) runs under the same per-call switch but plans the day
  // like the 04:20 route pass: loadArrivalRouteContext({ planningMinutes:
  // false }) marks each stop planning_exempt, so the same day keeps 60 apiece.
  test('a stop marked planning_exempt keeps its own length under the per-call switch', () => {
    delete process.env.GATE_SCHEDULING_CAPACITY;
    const day = [9, 9, 10, 10, 11, 11].map((h, i) => stop(`s${i}`, h * 60, 60,
      { route_order: i + 1, service_type: 'Quarterly Pest Control Service', planning_exempt: true }));
    expect(workDuration({ ...day[0], preserveCapacity: true })).toBe(60);
    const fit = evaluateArrivalPlacement({ ...context(day), preserveCapacity: true }, options(12 * 60, 60));
    expect(fit.feasible).toBe(false);
  });
});

// Owner 2026-10-30: the visit being PLACED plans at the table too, in capacity mode, unless the table does not
// name it, its allowance is above the legacy hour (real work), or the call turned planning minutes off.
describe('placedVisitMinutes (the visit being placed)', () => {
  const pest = { service_type: 'Quarterly Pest Control Service' };

  test('the table applies when it names the service and the allowance is the legacy hour or less', () => {
    expect(placedVisitMinutes(pest, 60)).toBe(35);
    expect(placedVisitMinutes(pest, 30)).toBe(35);
    // Owner 2026-11-26 / 2026-12-02 per-service table.
    expect(placedVisitMinutes({ service_type: 'Lawn Care Service', is_recurring: true }, 60)).toBe(25);
    expect(placedVisitMinutes({ service_type: 'One-Time Pest Control' }, 60)).toBe(40);
    expect(placedVisitMinutes({ service_type: 'Pest Re-Service' }, 60)).toBe(20);
    expect(placedVisitMinutes({ service_type: 'Rodent Control' }, 60)).toBe(30);
  });

  test('a longer allowance is real work and never shrinks (add-on minutes, attic 90, pest + termite 120)', () => {
    expect(placedVisitMinutes({ service_type: 'One-Time Pest Control' }, 90)).toBeNull();
    expect(placedVisitMinutes({ service_type: 'Pest Control + Termite Bait' }, 120)).toBeNull();
    expect(placedVisitMinutes(pest, 61)).toBeNull();
  });

  test('an unnamed service, a combined visit, a bad allowance or no target keeps the caller allowance', () => {
    // Owner 2026-11-26 per-service table: Mosquito is named (30); a wildlife job is not.
    expect(placedVisitMinutes({ service_type: 'Mosquito' }, 60)).toBe(30);
    expect(placedVisitMinutes({ service_type: 'Wildlife Trapping Service' }, 60)).toBeNull();
    expect(placedVisitMinutes({ service_type: 'Pest & Lawn Combo' }, 60)).toBeNull();
    expect(placedVisitMinutes({ ...pest, combined_services: true }, 60)).toBeNull();
    expect(placedVisitMinutes(pest, 0)).toBeNull();
    expect(placedVisitMinutes(pest, NaN)).toBeNull();
    expect(placedVisitMinutes(null, 60)).toBeNull();
  });

  test('gate off: nothing, unless the persisted preserveCapacity path asks (a version-2 hold)', () => {
    delete process.env.GATE_SCHEDULING_CAPACITY;
    expect(placedVisitMinutes(pest, 60)).toBeNull();
    expect(placedVisitMinutes(pest, 60, { preserveCapacity: true })).toBe(35);
  });
});

describe('buildPlacementTarget plans the placed visit (capacity mode)', () => {
  const win = ['09:00', '10:00'];
  const quarterly = { service_type: 'Quarterly Pest Control Service', is_recurring: true, estimated_duration_minutes: 60 };
  const placed = (context, duration = 60) => buildPlacementTarget({ date, now, rows: [], travel, ...context }, ...win, duration);

  test('a recurring pest visit from /book or the picker (allowance 60) plans 35 and reads the table', () => {
    const target = placed({ prospective: true, target: quarterly });
    expect(target.estimated_duration_minutes).toBe(35);
    expect(target.planning_exempt).toBe(false);
    expect(workDuration(target)).toBe(35);
    // The window it is tested at stays the hour: only the plan changes.
    expect(target).toMatchObject({ window_start: '09:00', window_end: '10:00' });
  });

  test('an existing recurring row being saved plans the same 35 as the offer did', () => {
    expect(placed({ target: quarterly }, 0).estimated_duration_minutes).toBe(35);
    expect(placed({ target: quarterly }, 60).estimated_duration_minutes).toBe(35);
  });

  test('a one-time visit with 90 add-on minutes keeps 90; so do dead-rodent attic and pest + termite', () => {
    const oneTime = { service_type: 'One-Time Pest Control', estimated_duration_minutes: 90 };
    expect(placed({ prospective: true, target: oneTime }, 90).estimated_duration_minutes).toBe(90);
    expect(placed({ prospective: true, target: { service_type: 'Dead Rodent Removal' } }, 90).estimated_duration_minutes).toBe(90);
    const combo = placed({ prospective: true, target: { service_type: 'Pest Control + Termite Bait' } }, 120);
    expect(combo.estimated_duration_minutes).toBe(120);
    expect(combo.planning_exempt).toBe(true);
  });

  test('the night arrival search (planningMinutes false) keeps the caller allowance, byte for byte', () => {
    const target = placed({ prospective: true, target: quarterly, planningMinutes: false });
    expect(target.estimated_duration_minutes).toBe(60);
    expect(target.planning_exempt).toBe(true);
    expect(workDuration(target)).toBe(60);
  });

  test('gate off: exempt and unchanged; a version-2 hold (preserveCapacity) plans the table and is stamped', () => {
    delete process.env.GATE_SCHEDULING_CAPACITY;
    const off = placed({ prospective: true, target: quarterly });
    expect(off).toMatchObject({ estimated_duration_minutes: 60, planning_exempt: true });
    expect(off).not.toHaveProperty('preserveCapacity');
    const held = placed({ prospective: true, target: quarterly, preserveCapacity: true });
    expect(held).toMatchObject({ estimated_duration_minutes: 35, planning_exempt: false, preserveCapacity: true });
    expect(workDuration(held)).toBe(35);
  });

  test('a whole visit adds its siblings\' work to the tapped member\'s planned minutes', () => {
    const unit = { ...quarterly, siblingWorkMinutes: 35 };
    expect(placed({ target: unit }).estimated_duration_minutes).toBe(70);
  });

  test('a combined prospective visit (several services under one joined label) keeps its allowance', () => {
    const joined = { service_type: 'Quarterly Pest Control Lawn Care', combined_services: true };
    expect(placed({ prospective: true, target: joined }, 60).estimated_duration_minutes).toBe(60);
  });
});

describe('placement fit with the placed visit planned (capacity mode)', () => {
  // The same route, the same window and the same 16:00 promise. Only the placed visit's plan differs:
  // 35 minutes (table) against the caller's 60. A route that must be home by 16:50 fits the first only.
  const day = [9, 10, 11, 12, 13, 14, 15].map((h, i) => stop(`s${i}`, h * 60, 60, { route_order: i + 1 }));
  const candidate = { ...stop('__candidate__', 16 * 60, 60, { service_type: 'Quarterly Pest Control Service', route_order: null }) };
  const fit = (extra = {}) => evaluateArrivalPlacement({ date, now, rows: day, prospective: true, target: candidate, travel, ...extra },
    { windowStart: '16:00', windowEnd: '17:00', durationMinutes: 60, returnByMin: 16 * 60 + 40 });

  test('a recurring pest placement fits where the caller allowance of 60 would not', () => {
    expect(fit().feasible).toBe(true);
  });

  test('the night arrival search (planningMinutes false) plans the placed visit at its allowance, as before', () => {
    expect(fit({ planningMinutes: false })).toMatchObject({ feasible: false, reason: 'return_time' });
  });

  test('gate off: the placed visit keeps its allowance', () => {
    delete process.env.GATE_SCHEDULING_CAPACITY;
    // Gate off, every stop plans its window/estimate too, so the day is its legacy self.
    expect(fit().feasible).toBe(false);
  });
});

describe('newVisitMinutes (the visit a customer books online; owner 2026-11-09)', () => {
  const { newVisitMinutes } = require('../services/scheduling/planning-minutes');

  test('every service the table names plans at the one-time 40, whatever its cadence', () => {
    expect(newVisitMinutes('Pest Control', 60)).toBe(40);
    expect(newVisitMinutes('Quarterly Pest Control Service', 60)).toBe(40);
    expect(newVisitMinutes('pest_control', 60)).toBe(40);
    expect(newVisitMinutes('Monthly Lawn Care Service', 60)).toBe(40);
    expect(newVisitMinutes('Rodent Inspection Service', 60)).toBe(40);
    expect(newVisitMinutes('termite_bait', 60)).toBe(40);
    expect(newVisitMinutes('Pest Control', 30)).toBe(30);
  });

  // The page's label, a combined hold's mix key and a bare row name read
  // alike: a cadence word in one and not the other never splits offer and check.
  test('the family decides, not the cadence words: every lawn name a page or hold can carry reads alike', () => {
    expect(newVisitMinutes('Lawn Care (Every 6 weeks)', 60)).toBe(40);
    expect(newVisitMinutes('Lawn Care', 60)).toBe(40);
    expect(newVisitMinutes('lawn_care', 60)).toBe(40);
    // Owner 2026-11-26 per-service table: a one-time lawn round is named (25), so it reads like the rest.
    expect(newVisitMinutes('One-Time Lawn Treatment', 60)).toBe(40);
    expect(newVisitMinutes('one_time_lawn', 60)).toBe(40);
    expect(newVisitMinutes('one_time_pest_control', 60)).toBe(40);
  });

  test('null keeps the caller\'s catalog: a service the table does not name, a long allowance, or the table off', () => {
    // Owner 2026-11-26 / 2026-12-02 per-service table: Mosquito and Tree & Shrub are named now.
    expect(newVisitMinutes('Mosquito', 60)).toBe(40);
    expect(newVisitMinutes('tree_shrub', 60)).toBe(40);
    expect(newVisitMinutes('Wildlife Trapping Service', 60)).toBeNull();
    expect(newVisitMinutes('bed_bug', 60)).toBeNull();
    expect(newVisitMinutes('Pest & Lawn', 60)).toBeNull();
    expect(newVisitMinutes(null, 60)).toBeNull();
    expect(newVisitMinutes('Pest Control', 61)).toBeNull();
    expect(newVisitMinutes('Pest Control', 0)).toBeNull();
    delete process.env.GATE_SCHEDULING_CAPACITY;
    expect(newVisitMinutes('Pest Control', 60)).toBeNull();
    process.env.GATE_SCHEDULING_CAPACITY = 'plan';
    expect(newVisitMinutes('Pest Control', 60)).toBe(40);
  });
});

describe('auto-dispatch stop adapters preserve 2-stop follow-up inputs (PR #9121 R5)', () => {
  const geo = { lat: 27.44, lng: -82.4 };
  const baseRow = (service_type, extra = {}) => ({
    id: 101,
    customer_id: 202,
    service_type,
    estimated_duration_minutes: 60,
    window_start: '09:00',
    window_end: '10:00',
    is_recurring: false,
    is_callback: false,
    ...extra,
  });

  test('German Cockroach included follow-up keeps 20 planned minutes across direct, rowToDayStop, and serviceToRouteStop', () => {
    const byFlag = baseRow('German Cockroach Treatment', { followup_included: true });
    expect(plannedWorkMinutes(byFlag)).toBe(20);
    expect(stopPlanningMinutes(rowToDayStop(byFlag))).toBe(20);
    expect(stopPlanningMinutes(serviceToRouteStop(byFlag, geo, 540))).toBe(20);

    const byNote = baseRow('German Cockroach Treatment', { notes: 'Visit 2 of 2' });
    expect(plannedWorkMinutes(byNote)).toBe(20);
    expect(stopPlanningMinutes(rowToDayStop(byNote))).toBe(20);
    expect(stopPlanningMinutes(serviceToRouteStop(byNote, geo, 540))).toBe(20);
  });

  test('Flea/Tick included follow-up keeps 15 planned minutes (not 30) across both adapters', () => {
    const flea = baseRow('Flea & Tick Treatment', { followup_included: true });
    expect(plannedWorkMinutes(flea)).toBe(15);
    expect(stopPlanningMinutes(rowToDayStop(flea))).toBe(15);
    expect(stopPlanningMinutes(serviceToRouteStop(flea, geo, 540))).toBe(15);
  });
});
