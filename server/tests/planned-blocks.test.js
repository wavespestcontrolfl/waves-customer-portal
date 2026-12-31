const { attachPlannedBlocks } = require('../services/scheduling/planned-blocks');
const { driveMin } = require('../services/auto-dispatch/geo');

const A = { lat: 27.52, lng: -82.45 };
const B = { lat: 27.40, lng: -82.50 };

const SAVED = process.env.GATE_SCHEDULING_CAPACITY;
afterEach(() => {
  if (SAVED === undefined) delete process.env.GATE_SCHEDULING_CAPACITY;
  else process.env.GATE_SCHEDULING_CAPACITY = SAVED;
});

// A day-feed row: a booked one-hour window, the way the board holds a visit.
function row(id, windowStart, geo, extra = {}) {
  const startH = windowStart ? Number(windowStart.slice(0, 2)) : 0;
  return {
    id, windowStart, windowEnd: `${String(startH + 1).padStart(2, '0')}:${windowStart ? windowStart.slice(3) : '00'}`, status: 'confirmed',
    lat: geo ? geo.lat : null, lng: geo ? geo.lng : null,
    estimatedDuration: 60, rawEstimateMinutes: null, serviceTypeRaw: 'Pest Control', isRecurring: true,
    ...extra,
  };
}

// An early departure: the first drive is inside the workday, not before it.
const EARLY = { departureMin: 5 * 60 };

describe('attachPlannedBlocks', () => {
  it('plans each stop at its route arrival for its planned on-site minutes', () => {
    process.env.GATE_SCHEDULING_CAPACITY = 'plan';
    const services = [row('a', '08:00', A), row('b', '10:00', B)];
    attachPlannedBlocks(services, EARLY);
    const [a, b] = services;
    // Quarterly pest plans 30 minutes, not the booked hour.
    expect(a).toMatchObject({ plannedArrivalMin: 8 * 60, plannedMinutes: 30 });
    // 08:00 + 30 min + the drive A to B is before 10:00: the van waits for the window.
    expect(b).toMatchObject({ plannedArrivalMin: 10 * 60, plannedMinutes: 30 });
  });

  it('runs the first drive from the departure: an 08:00 van to an 08:00 stop lands after the drive', () => {
    process.env.GATE_SCHEDULING_CAPACITY = 'plan';
    const home = { lat: 27.0, lng: -82.45 };
    const lead = Math.max(1, driveMin(home, A));
    expect(lead).toBeGreaterThan(20);
    const services = [row('a', '08:00', A)];
    attachPlannedBlocks(services, { departureMin: 8 * 60, home });
    expect(services[0].plannedArrivalMin).toBe(8 * 60 + lead);
    // The default start point is the office and the default departure 08:00.
    const plain = [row('a', '08:00', A)];
    attachPlannedBlocks(plain);
    expect(plain[0].plannedArrivalMin).toBeGreaterThanOrEqual(8 * 60);
    // A different start point gives a different first arrival.
    const far = [row('a', '08:00', A)];
    attachPlannedBlocks(far, { departureMin: 8 * 60, home: { lat: 26.5, lng: -82.0 } });
    expect(far[0].plannedArrivalMin).toBeGreaterThan(services[0].plannedArrivalMin);
  });

  it('carries delay forward and lands a late stop past its start', () => {
    delete process.env.GATE_SCHEDULING_CAPACITY;
    // Gate off: the booked hour is the work, so 08:00 ends 09:00 and the
    // 08:30 stop starts after the drive, past its own start.
    const services = [row('a', '08:00', A), row('b', '08:30', B)];
    attachPlannedBlocks(services, EARLY);
    const [a, b] = services;
    expect(a).toMatchObject({ plannedArrivalMin: 8 * 60, plannedMinutes: 60 });
    expect(b.plannedArrivalMin).toBeGreaterThan(9 * 60);
    expect(b.plannedMinutes).toBe(60);
  });

  it('follows the displayed order (tie-proximity displayOrder) over window start', () => {
    process.env.GATE_SCHEDULING_CAPACITY = 'plan';
    const services = [row('late', '09:00', B, { displayOrder: 1 }), row('early', '09:30', A, { displayOrder: 0 })];
    attachPlannedBlocks(services, EARLY);
    const [late, early] = services;
    expect(early.plannedArrivalMin).toBe(9 * 60 + 30);
    expect(late.plannedArrivalMin).toBeGreaterThan(early.plannedArrivalMin);
  });

  it('is null for rows the model cannot place', () => {
    process.env.GATE_SCHEDULING_CAPACITY = 'plan';
    const services = [
      row('done', '08:00', A, { status: 'completed' }),
      row('cx', '08:00', A, { status: 'cancelled' }),
      row('sk', '08:00', A, { status: 'skipped' }),
      row('ns', '08:00', A, { status: 'no_show' }),
      row('untimed', null, A, { windowStart: null, windowEnd: null }),
      row('ok', '11:00', B),
    ];
    attachPlannedBlocks(services, EARLY);
    const by = Object.fromEntries(services.map((s) => [s.id, s]));
    for (const id of ['done', 'cx', 'sk', 'ns', 'untimed']) {
      expect(by[id]).toMatchObject({ plannedArrivalMin: null, plannedMinutes: null });
    }
    expect(by.ok).toMatchObject({ plannedArrivalMin: 11 * 60, plannedMinutes: 30 });
  });

  it('leaves a stop with no pin, and every stop after the unmeasurable leg, unplanned', () => {
    process.env.GATE_SCHEDULING_CAPACITY = 'plan';
    const services = [row('a', '08:00', A), row('nopin', '10:00', null), row('after', '11:00', B)];
    attachPlannedBlocks(services, EARLY);
    expect(services[0]).toMatchObject({ plannedArrivalMin: 8 * 60, plannedMinutes: 30 });
    expect(services[1]).toMatchObject({ plannedArrivalMin: null, plannedMinutes: null });
    expect(services[2]).toMatchObject({ plannedArrivalMin: null, plannedMinutes: null });
    const lone = [row('x', '09:00', null)];
    attachPlannedBlocks(lone, EARLY);
    expect(lone[0].plannedArrivalMin).toBeNull();
  });

  it('runs the services of a visit group one after another, each drawn at its own start', () => {
    process.env.GATE_SCHEDULING_CAPACITY = 'plan';
    const services = [
      row('g1', '10:00', A, { visitId: 'v1' }),
      row('g2', '10:00', A, { visitId: 'v1', serviceTypeRaw: 'Lawn Care' }),
    ];
    attachPlannedBlocks(services, EARLY);
    expect(services[0]).toMatchObject({ plannedArrivalMin: 10 * 60, plannedMinutes: 30 });
    // Owner 2026-12-25: the quarterly pest member plans 30, the lawn member 25.
    expect(services[1]).toMatchObject({ plannedArrivalMin: 10 * 60 + 30, plannedMinutes: 25 });
  });

  it('draws a group member booked an hour later at its own modeled start, not the group arrival', () => {
    delete process.env.GATE_SCHEDULING_CAPACITY;
    // 09:00 and 10:00 members, an hour of work each: the second starts at 10:00,
    // inside its own 10-12 window.
    const services = [
      row('g1', '09:00', A, { visitId: 'v1' }),
      row('g2', '10:00', A, { visitId: 'v1', serviceTypeRaw: 'Lawn Care' }),
    ];
    attachPlannedBlocks(services, EARLY);
    expect(services[0]).toMatchObject({ plannedArrivalMin: 9 * 60, plannedMinutes: 60 });
    expect(services[1]).toMatchObject({ plannedArrivalMin: 10 * 60, plannedMinutes: 60 });
    // Both answer to the one arrival at the stop, for the promise check.
    expect(services[0].plannedStopArrivalMin).toBe(9 * 60);
    expect(services[1].plannedStopArrivalMin).toBe(9 * 60);
  });

  it('stamps the stop arrival on a single stop as its own arrival, and null where unplanned', () => {
    process.env.GATE_SCHEDULING_CAPACITY = 'plan';
    const services = [row('a', '08:00', A), row('x', '09:00', A, { status: 'cancelled' })];
    attachPlannedBlocks(services, EARLY);
    expect(services[0].plannedStopArrivalMin).toBe(services[0].plannedArrivalMin);
    expect(services[1].plannedStopArrivalMin).toBeNull();
  });

  it('does not add a return trip for a visit group whose members are not next to each other', () => {
    process.env.GATE_SCHEDULING_CAPACITY = 'plan';
    const services = [
      row('g1', '08:00', A, { visitId: 'v1' }),
      row('mid', '09:00', B),
      row('g2', '08:00', A, { visitId: 'v1', serviceTypeRaw: 'Lawn Care' }),
    ];
    attachPlannedBlocks(services, EARLY);
    const by = Object.fromEntries(services.map((s) => [s.id, s]));
    expect(by.g1.plannedArrivalMin).toBe(8 * 60);
    expect(by.g2.plannedArrivalMin).toBe(8 * 60 + 30);
    // The group is worked once (08:00 + 30 pest + 25 lawn, owner 2026-12-25), then one drive to the other stop.
    expect(by.mid.plannedArrivalMin).toBe(8 * 60 + 55 + Math.max(1, driveMin(A, B)));
  });

  it('counts a same-customer co-visit once: one stop, its work not doubled', () => {
    delete process.env.GATE_SCHEDULING_CAPACITY;
    const premise = { line1: '1 Test St', line2: null, city: 'Bradenton', zip: '34205' };
    const co = { customerId: 'c1', premise, rawEstimateMinutes: null, estimatedDuration: 60 };
    const services = [row('p', '10:00', A, co), row('l', '10:00', A, { ...co, serviceTypeRaw: 'Lawn Care' }), row('next', '11:00', B)];
    attachPlannedBlocks(services, EARLY);
    const by = Object.fromEntries(services.map((s) => [s.id, s]));
    expect(by.p).toMatchObject({ plannedArrivalMin: 10 * 60, plannedMinutes: 60 });
    expect(by.l).toMatchObject({ plannedArrivalMin: 10 * 60, plannedMinutes: 60 });
    // One hour at the stop, then the drive; a doubled hour would land past 12:00.
    expect(by.next.plannedArrivalMin).toBe(10 * 60 + 60 + Math.max(1, driveMin(A, B)));
  });

  it('runs the route around the tech\'s unavailable time', () => {
    process.env.GATE_SCHEDULING_CAPACITY = 'plan';
    const { blockedIntervalsFor } = require('../services/scheduling/arrival-route');
    const blocks = [
      { technician_id: 't1', start_time: '08:00:00', end_time: '09:00:00' },
      { technician_id: null, start_time: '12:00:00', end_time: '12:30:00' },
      { technician_id: 't2', start_time: '10:00:00', end_time: '11:00:00' },
    ];
    // The arrival-route.js helper: this tech's rows and every tech's, in minutes.
    expect(blockedIntervalsFor(blocks, 't1')).toEqual([{ startMin: 480, endMin: 540 }, { startMin: 720, endMin: 750 }]);
    const services = [row('a', '08:00', A)];
    attachPlannedBlocks(services, { ...EARLY, blockedIntervals: blockedIntervalsFor(blocks, 't1') });
    // 08:00 is blocked: the stop starts when the block ends.
    expect(services[0]).toMatchObject({ plannedArrivalMin: 9 * 60, plannedMinutes: 30 });
  });

  it('reads the day\'s schedule blocks only in capacity mode, in one query', async () => {
    const { loadDayScheduleBlocks } = require('../services/scheduling/arrival-route');
    const query = { where: jest.fn().mockReturnThis(), whereNot: jest.fn().mockReturnThis(), select: jest.fn().mockResolvedValue([{ id: 1 }]) };
    const conn = jest.fn(() => query);
    process.env.GATE_SCHEDULING_CAPACITY = 'plan';
    await expect(loadDayScheduleBlocks(conn, '2026-11-25')).resolves.toEqual([]);
    expect(conn).not.toHaveBeenCalled();
    process.env.GATE_SCHEDULING_CAPACITY = 'true';
    await expect(loadDayScheduleBlocks(conn, '2026-11-25')).resolves.toEqual([{ id: 1 }]);
    expect(conn).toHaveBeenCalledTimes(1);
    expect(query.where).toHaveBeenCalledWith({ date: '2026-11-25' });
    expect(query.whereNot).toHaveBeenCalledWith('block_type', 'available');
  });

  it('gives the services of one physical stop one stop key, and a different stop another', () => {
    process.env.GATE_SCHEDULING_CAPACITY = 'plan';
    const premise = { line1: '1 Test St', line2: null, city: 'Bradenton', zip: '34205' };
    const co = { customerId: 'c1', premise, rawEstimateMinutes: null };
    const services = [
      row('p', '09:00', A, { ...co, visitId: 'v1' }),
      row('l', '09:00', A, { ...co, visitId: 'v1', serviceTypeRaw: 'Lawn Care' }),
      row('done', '08:00', A, { status: 'completed', visitId: 'v1' }),
      row('next', '11:00', B),
      row('cx', '12:00', B, { status: 'cancelled' }),
    ];
    attachPlannedBlocks(services, EARLY);
    const by = Object.fromEntries(services.map((s) => [s.id, s]));
    expect(by.p.plannedStopKey).toBeTruthy();
    expect(by.l.plannedStopKey).toBe(by.p.plannedStopKey);
    // A completed member of the group still sits in its stop.
    expect(by.done.plannedStopKey).toBe(by.p.plannedStopKey);
    expect(by.next.plannedStopKey).toBeTruthy();
    expect(by.next.plannedStopKey).not.toBe(by.p.plannedStopKey);
    expect(by.cx.plannedStopKey).toBeNull();
  });

  it('keys physical stops even where the route cannot be timed (no pin, past an unmeasurable leg)', () => {
    process.env.GATE_SCHEDULING_CAPACITY = 'plan';
    // No pin on the first stop: nothing can be timed, but its two services are one stop.
    const noPin = [
      row('g1', '09:00', null, { visitId: 'v1' }),
      row('g2', '09:00', null, { visitId: 'v1', serviceTypeRaw: 'Lawn Care' }),
      row('other', '11:00', B),
    ];
    attachPlannedBlocks(noPin, EARLY);
    expect(noPin.map((s) => s.plannedArrivalMin)).toEqual([null, null, null]);
    expect(noPin[0].plannedStopKey).toBeTruthy();
    expect(noPin[1].plannedStopKey).toBe(noPin[0].plannedStopKey);
    expect(noPin[2].plannedStopKey).toBeTruthy();
    expect(noPin[2].plannedStopKey).not.toBe(noPin[0].plannedStopKey);
    // A stop after an unmeasurable leg: unplanned, but its services still share a key.
    const after = [
      row('a', '08:00', A),
      row('x', '10:00', null),
      row('y1', '12:00', B, { visitId: 'v2' }),
      row('y2', '12:00', B, { visitId: 'v2', serviceTypeRaw: 'Lawn Care' }),
    ];
    attachPlannedBlocks(after, EARLY);
    expect(after[0].plannedArrivalMin).toBe(8 * 60);
    expect(after[2].plannedArrivalMin).toBeNull();
    expect(after[3].plannedStopKey).toBe(after[2].plannedStopKey);
    expect(after[2].plannedStopKey).not.toBe(after[1].plannedStopKey);
    // The same keys as a day the model can time.
    expect(after[0].plannedStopKey).not.toBe(after[1].plannedStopKey);
  });

  it('carries followupIncluded and notes through attachPlannedBlocks so German roach 2nd stop plans 30m', () => {
    process.env.GATE_SCHEDULING_CAPACITY = 'plan';
    const initial = [row('gr1', '08:00', A, { serviceTypeRaw: 'German Roach Cleanout Service' })];
    const followUpFlag = [row('gr2', '08:00', A, { serviceTypeRaw: 'German Roach Cleanout Service', followupIncluded: true })];
    const followUpNotes = [row('gr3', '08:00', A, { serviceTypeRaw: 'German Roach Cleanout Service', notes: 'Visit 2 of 2' })];
    attachPlannedBlocks(initial, EARLY);
    attachPlannedBlocks(followUpFlag, EARLY);
    attachPlannedBlocks(followUpNotes, EARLY);
    expect(initial[0].plannedMinutes).toBe(45);
    expect(followUpFlag[0].plannedMinutes).toBe(30);
    expect(followUpNotes[0].plannedMinutes).toBe(30);
  });

  it('stamps nulls on every row of an empty or unplaceable day', () => {
    const services = [row('a', '08:00', A, { status: 'cancelled' })];
    attachPlannedBlocks(services);
    expect(services[0]).toMatchObject({ plannedArrivalMin: null, plannedMinutes: null });
    expect(() => attachPlannedBlocks([])).not.toThrow();
    expect(() => attachPlannedBlocks(undefined)).not.toThrow();
  });
});

describe('attachPlannedBlocks — a model error never fails the day feed', () => {
  it('leaves null fields when the simulation throws', () => {
    jest.isolateModules(() => {
      jest.doMock('../services/route-reorder-window-fit', () => ({
        ...jest.requireActual('../services/route-reorder-window-fit'),
        simulateArrivalRoute: () => { throw new Error('boom'); },
      }));
      const { attachPlannedBlocks: attach } = require('../services/scheduling/planned-blocks');
      const rows = [{ id: 'x1', status: 'pending', windowStart: '08:00', windowEnd: '09:00', lat: 27.1, lng: -82.4, serviceType: 'Quarterly Pest Control' }];
      expect(() => attach(rows)).not.toThrow();
      expect(rows[0]).toMatchObject({ plannedArrivalMin: null, plannedMinutes: null });
    });
  });
});

it('plans a job linked with the one before it at that home right after it, and the next stop after both', () => {
  process.env.GATE_SCHEDULING_CAPACITY = 'plan';
  const services = [
    row('pest', '10:00', A, { displayOrder: 0 }), row('termite', '12:00', A, { displayOrder: 1, linkedBeside: 'pest' }),
    row('next', '11:00', B, { displayOrder: 2 }),
  ];
  attachPlannedBlocks(services, EARLY);
  const [pest, termite, next] = services;
  expect(pest.plannedArrivalMin).toBe(600);
  expect(termite).toMatchObject({ plannedArrivalMin: 600 + pest.plannedMinutes, plannedStopKey: pest.plannedStopKey, windowStart: '12:00' });
  expect(next.plannedArrivalMin).toBe(Math.max(660, termite.plannedArrivalMin + termite.plannedMinutes + driveMin(A, B)));
});
