/**
 * Day re-plan planner (services/day-replan/planner.js): pure and deterministic.
 * Points sit on a flat plane where one unit is one minute of driving, so every expected number
 * can be checked by hand.
 */
const { planDay, LAWN_MORNING_PENALTY_MIN, MAX_LAWN_MORNING_PENALTY_MIN } = require('../services/day-replan/planner');

const legMin = (a, b) => Math.round(Math.hypot(a.lat - b.lat, a.lng - b.lng));
const origin = { lat: 0, lng: 0 };

function stop(id, x, hour, extra = {}) {
  return {
    id, lat: x, lng: 0, slotStartMin: hour * 60, slotWidthMin: 60, workMin: 30, movable: true, pref: null, ...extra,
  };
}

function input(stops, extra = {}) {
  return { stops, origin, departureMin: 8 * 60, legMin, options: {}, ...extra };
}

// A zigzag day: the van goes far, near, far, near.
function zigzag(extra = {}) {
  return [stop('p1', 40, 8, extra), stop('p2', 5, 9, extra), stop('p3', 45, 10, extra), stop('p4', 10, 11, extra)];
}

/** Replays the best plan by hand and checks every rule the planner promises. */
function replayAndCheck(inp, result, { promise = 120, margin = 15 } = {}) {
  expect(result.best).not.toBeNull();
  const byId = new Map(inp.stops.map((s) => [s.id, s]));
  const held = (slot, width) => {
    const first = Math.floor(slot / 60);
    const last = Math.max(first, Math.ceil((slot + width) / 60) - 1);
    return Array.from({ length: last - first + 1 }, (_, i) => first + i);
  };
  const fixedHours = new Set(inp.stops.filter((s) => !s.movable).flatMap((s) => held(s.slotStartMin, s.slotWidthMin)));
  const movableHours = [];
  let t = inp.departureMin;
  let prev = inp.origin;
  let drive = 0;
  let lastSlot = -Infinity;
  expect(result.best.order).toHaveLength(inp.stops.length);
  for (const id of result.best.order) {
    const s = byId.get(id);
    const d = inp.legMin(prev, s);
    drive += d;
    t += d;
    const slot = result.best.slots[id];
    expect(t).toBeLessThanOrEqual(slot + promise - margin);
    // The route reads in hour order: no stop follows a stop with a later hour.
    expect(slot).toBeGreaterThanOrEqual(lastSlot);
    lastSlot = slot;
    if (s.movable) {
      expect(slot % 60).toBe(0);
      expect(slot / 60).toBeGreaterThanOrEqual(8);
      expect(slot / 60).toBeLessThanOrEqual(17);
      if (s.pref) {
        expect(slot).toBeGreaterThanOrEqual(s.pref.startMin);
        expect(slot).toBeLessThan(s.pref.endMin);
      }
      movableHours.push(...held(slot, s.slotWidthMin));
    } else {
      expect(slot).toBe(s.slotStartMin);
    }
    const blocks = (inp.options && inp.options.blocks) || [];
    const booked = (b) => s.slotStartMin < b.endMin && s.slotStartMin + s.workMin > b.startMin;
    const grandfathered = !s.movable && blocks.some(booked);
    if (!grandfathered) {
      for (const b of blocks) expect(Math.max(t, slot) < b.endMin && Math.max(t, slot) + s.workMin > b.startMin).toBe(false);
    }
    const close = (inp.options && inp.options.closeMin) || 17 * 60;
    if (s.movable) expect(slot + s.slotWidthMin).toBeLessThanOrEqual(close);
    t = Math.max(t, slot) + s.workMin;
    prev = s;
  }
  drive += inp.legMin(prev, inp.origin);
  expect(drive).toBe(result.best.driveMin);
  expect(t).toBe(result.best.endMin);
  expect(t).toBeLessThanOrEqual(result.current.endMin);
  expect(new Set(movableHours).size).toBe(movableHours.length);
  for (const h of movableHours) expect(fixedHours.has(h)).toBe(false);
}

describe('current plan', () => {
  test('is every stop at its slot, in slot order, with lateness reported', () => {
    const late = [stop('a', 120, 8), stop('b', 0, 9)];
    const r = planDay(input(late));
    expect(r.current.order).toEqual(['a', 'b']);
    expect(r.current.slots).toEqual({ a: 480, b: 540 });
    // 120 minutes of driving reaches a at 10:00; the bound is 08:00 + 105 min = 09:45, so it is 15 min late.
    // b is reached at 12:30 against a 10:45 bound.
    expect(r.current.late).toEqual([{ id: 'a', lateMin: 15 }, { id: 'b', lateMin: 105 }]);
    expect(r.current.driveMin).toBe(120 + 120 + 0);
  });

  test('ties in the slot keep the caller order', () => {
    const r = planDay(input([stop('z', 10, 9), stop('a', 20, 9)]));
    expect(r.current.order).toEqual(['z', 'a']);
  });
});

describe('search', () => {
  test('a zigzag day gets a shorter order with new hours', () => {
    const inp = input(zigzag());
    const r = planDay(inp);
    expect(r.current.driveMin).toBe(160);
    expect(r.best.driveMin).toBe(90);
    expect(r.savedMin).toBe(70);
    expect(r.accepted).toBe(true);
    expect(r.reason).toBe('accepted');
    // Out to the far end first, then back past the near stops; three equal-drive orders exist and this one
    // changes the fewest hours (only p2, p3 and p4 move).
    expect(r.best.order).toEqual(['p1', 'p3', 'p4', 'p2']);
    expect(r.best.slots).toEqual({ p1: 480, p3: 540, p4: 600, p2: 660 });
    expect(r.changes).toEqual([
      { id: 'p2', fromMin: 540, toMin: 660 },
      { id: 'p3', fromMin: 600, toMin: 540 },
      { id: 'p4', fromMin: 660, toMin: 600 },
    ]);
    for (const c of r.changes) expect(c.toMin).not.toBe(c.fromMin);
    replayAndCheck(inp, r);
  });

  test('the van waits for a later hour instead of arriving before it', () => {
    // Everything is next to the origin, so the first stop is reached at 08:05 and the second at 08:40.
    const inp = input([stop('a', 5, 8, { workMin: 30 }), stop('b', 6, 9, { workMin: 30 })]);
    const r = planDay(inp);
    replayAndCheck(inp, r);
    expect(new Set(Object.values(r.best.slots)).size).toBe(2);
  });

  test('a fixed stop keeps its hour and its arrival bound', () => {
    const stops = zigzag();
    stops[2] = { ...stops[2], movable: false }; // p3 stays at 10:00
    const inp = input(stops);
    const r = planDay(inp);
    expect(r.best.slots.p3).toBe(10 * 60);
    replayAndCheck(inp, r);
    // No movable stop takes the fixed stop's hour.
    for (const id of ['p1', 'p2', 'p4']) expect(r.best.slots[id]).not.toBe(10 * 60);
  });

  test('a fixed stop that could only be reached after its bound makes that order infeasible', () => {
    // F is 100 min out and fixed at 08:00: the van must leave for it first (bound 09:45), not last.
    const stops = [
      stop('f', 100, 8, { movable: false }),
      stop('m1', 1, 9),
      stop('m2', 2, 10),
    ];
    const inp = input(stops);
    const r = planDay(inp);
    expect(r.best.order[0]).toBe('f');
    replayAndCheck(inp, r);
  });

  test('only one movable stop takes an hour, and fixed stops may share an hour', () => {
    const stops = [
      stop('f1', 10, 9, { movable: false }),
      stop('f2', 11, 9, { movable: false }),
      stop('m1', 12, 10),
      stop('m2', 13, 11),
      stop('m3', 14, 12),
    ];
    const inp = input(stops);
    const r = planDay(inp);
    expect(r.best.slots.f1).toBe(540);
    expect(r.best.slots.f2).toBe(540);
    replayAndCheck(inp, r);
  });

  test('an explicit preferred time window is a hard filter', () => {
    const stops = zigzag();
    stops[1] = { ...stops[1], pref: { startMin: 11 * 60, endMin: 12 * 60 } };
    const inp = input(stops);
    const r = planDay(inp);
    expect(r.best.slots.p2).toBe(11 * 60);
    replayAndCheck(inp, r);
  });

  test('the arrival margin counts: a stop reached inside the margin is not allowed', () => {
    // 108 min out, fixed at 08:00, van leaves 08:00: arrives 09:48, past the 09:45 bound but inside 10:00.
    const inp = input([stop('f', 108, 8, { movable: false, workMin: 10 })]);
    expect(planDay(inp).reason).toBe('no_feasible_order');
    expect(planDay(inp).best).toBeNull();
    const lenient = planDay({ ...inp, options: { marginMin: 0 } });
    expect(lenient.best).not.toBeNull();
    expect(lenient.reason).toBe('saving_below_floor');
  });

  test('a re-planned day never ends later than today', () => {
    const rnd = mulberry(7);
    for (let day = 0; day < 40; day += 1) {
      const n = 3 + Math.floor(rnd() * 5);
      const stops = Array.from({ length: n }, (_, i) => stop(`s${i}`, Math.floor(rnd() * 60), 8 + i, {
        lng: Math.floor(rnd() * 60), workMin: 20 + Math.floor(rnd() * 40), movable: rnd() > 0.3,
      }));
      const inp = input(stops);
      const r = planDay(inp);
      if (r.best) {
        expect(r.best.endMin).toBeLessThanOrEqual(r.current.endMin);
        replayAndCheck(inp, r);
      }
    }
  });
});

// Auto-dispatch audit 2026-11-22, finding 2 (owner "build"): the writer refuses a route in which a stop is numbered
// ahead of a stop with an earlier hour (apply.js finalRoute, 'route_order_not_coherent'). The planner made such a
// plan for Nov 25 on three nights in a row.
describe('the route reads in hour order', () => {
  const hoursInOrder = (result) => result.best.order.map((id) => result.best.slots[id]);
  const neverGoDown = (hours) => hours.every((h, i) => i === 0 || h >= hours[i - 1]);

  test('a movable stop reached after a 09:00 stop does not take 08:00', () => {
    // The van waits at F until 09:00, works 30 minutes and reaches M at 09:45. 08:00 is free and inside the
    // promise (105 minutes), and it ends the day earlier, but M would then be numbered after a later hour.
    const inp = input([stop('F', 5, 9, { movable: false }), stop('M', 20, 10), stop('C', 40, 11)]);
    const result = planDay(inp);
    expect(result.best.order).toEqual(['F', 'M', 'C']);
    expect(result.best.slots).toEqual({ F: 540, M: 600, C: 660 });
    expect(result.changes).toEqual([]);
    replayAndCheck(inp, result);
  });

  test('a fixed stop does not follow a stop with a later hour, even when that order drives less', () => {
    // 08:00 is held by another row and 09:00 by F, so M reached first can only take 10:00. M, F, G drives 80 and
    // keeps every arrival promise, but it numbers the 10:00 stop ahead of the 09:00 stop. F, M, G drives 100.
    const inp = input(
      [stop('F', 20, 9, { movable: false }), stop('M', 10, 10), stop('G', 40, 12, { movable: false })],
      { options: { blockedHours: [8] } },
    );
    const result = planDay(inp);
    expect(result.best.order).toEqual(['F', 'M', 'G']);
    expect(result.best.driveMin).toBe(100);
    expect(result.accepted).toBe(false);
    replayAndCheck(inp, result);
  });

  test('fixed stops that share an hour as booked are still one route', () => {
    const inp = input([stop('a', 10, 9, { movable: false }), stop('b', 12, 9, { movable: false }), stop('c', 30, 11)]);
    const result = planDay(inp);
    expect(result.best).not.toBeNull();
    expect(neverGoDown(hoursInOrder(result))).toBe(true);
  });

  test('every plan the search returns has hours that never go down (exhaustive and local search)', () => {
    // A fixed pseudo-random stream (the high bits of a linear congruential generator), so the days are the same on
    // every run. Each stop is booked on its own hour, so the day as booked is a feasible plan and the search
    // always returns one.
    let seed = 20261122;
    const next = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor(seed / 65536) % n; };
    const checked = { exhaustive: 0, local: 0, movedAnHour: 0 };
    for (let day = 0; day < 40; day += 1) {
      const count = day % 2 === 0 ? 4 + next(5) : 10 + next(2); // 4 to 8 stops: every order; 10 or 11: local search
      const stops = Array.from({ length: count }, (_, i) => stop(`s${i}`, next(50) - 25, 6 + i, { lng: next(50) - 25, workMin: 20, movable: next(4) !== 0 }));
      const inp = input(stops, { departureMin: 6 * 60, options: { firstHour: 6, closeMin: 20 * 60 } });
      const result = planDay(inp);
      expect(result.best).not.toBeNull();
      expect(neverGoDown(hoursInOrder(result))).toBe(true);
      checked[count <= 9 ? 'exhaustive' : 'local'] += 1;
      if (result.best.order.some((id) => result.best.slots[id] !== inp.stops.find((x) => x.id === id).slotStartMin)) checked.movedAnHour += 1;
    }
    expect(checked.exhaustive).toBe(20);
    expect(checked.local).toBe(20);
    // The sweep is not only days left as booked: on most of them the best plan gives a stop a new hour.
    expect(checked.movedAnHour).toBeGreaterThanOrEqual(10);
  });
});

describe('multi-hour windows', () => {
  // A fixed 13:00-15:00 stop (it holds hours 13 and 14), a movable stop that may only go at 14:00, and a late
  // fixed stop that keeps the day open past 14:30.
  const wide = (fixedWidth) => input([
    stop('f', 10, 13, { movable: false, slotWidthMin: fixedWidth, workMin: 120 }),
    stop('m', 5, 9, { pref: { startMin: 14 * 60, endMin: 15 * 60 } }),
    stop('z', 0, 17, { movable: false }),
  ]);

  test('a fixed 2-hour window blocks a movable stop from its second hour', () => {
    const blocked = planDay(wide(120));
    expect(blocked.best).toBeNull();
    expect(blocked.reason).toBe('no_feasible_order');
  });

  test('the same day with a 1-hour fixed window lets the movable stop take 14:00', () => {
    const inp = wide(60);
    const r = planDay(inp);
    expect(r.best.slots.m).toBe(14 * 60);
    replayAndCheck(inp, r);
  });

  test('a movable 2-hour stop needs two free hours and holds both', () => {
    const blocked = input([
      stop('a', 10, 10, { movable: false }),
      stop('w', 5, 8, { slotWidthMin: 120, pref: { startMin: 9 * 60, endMin: 11 * 60 } }),
    ]);
    // Starting at 09:00 or 10:00 would overlap the fixed 10:00 stop.
    expect(planDay(blocked).reason).toBe('no_feasible_order');

    const open = input([
      stop('a', 10, 10, { movable: false }),
      stop('w', 5, 8, { slotWidthMin: 120 }),
      stop('b', 3, 12),
    ]);
    const r = planDay(open);
    expect(r.best).not.toBeNull();
    replayAndCheck(open, r);
    const wHour = r.best.slots.w / 60;
    // Its two hours are both free of the fixed stop's hour 10.
    expect([wHour, wHour + 1]).not.toContain(10);
  });

  test('a movable stop keeps its own width', () => {
    const inp = input([stop('w', 5, 8, { slotWidthMin: 120 }), stop('q', 4, 11)]);
    const r = planDay(inp);
    replayAndCheck(inp, r);
    expect(inp.stops[0].slotWidthMin).toBe(120);
  });
});

describe('blocked hours (rows that are not route stops)', () => {
  test('no movable stop takes a blocked hour, and the blocked row adds no stop or drive', () => {
    const free = planDay(input(zigzag()));
    expect(Object.values(free.best.slots)).toContain(10 * 60);
    const inp = input(zigzag(), { options: { blockedHours: [10] } });
    const r = planDay(inp);
    expect(Object.values(r.best.slots)).not.toContain(10 * 60);
    expect(r.best.order).toHaveLength(4);
    expect(r.current.driveMin).toBe(free.current.driveMin);
    replayAndCheck(inp, r);
  });

  test('a fixed stop may still sit in a blocked hour as booked', () => {
    const stops = zigzag();
    stops[2] = { ...stops[2], movable: false }; // p3 fixed at 10:00
    const inp = input(stops, { options: { blockedHours: [10] } });
    const r = planDay(inp);
    expect(r.best.slots.p3).toBe(10 * 60);
    replayAndCheck(inp, r);
  });

  test('a movable 2-hour stop cannot start in the hour before a blocked hour', () => {
    const inp = input([stop('w', 5, 8, { slotWidthMin: 120, pref: { startMin: 9 * 60, endMin: 10 * 60 } }), stop('q', 4, 12)],
      { options: { blockedHours: [10] } });
    expect(planDay(inp).reason).toBe('no_feasible_order');
  });
});

describe('technician schedule blocks', () => {
  const lunch = { startMin: 12 * 60, endMin: 13 * 60 };

  test('a partial morning block pushes movable stops past it', () => {
    // A late fixed stop keeps the day open, so a later finish for the movable stops is allowed.
    const stops = [stop('a', 5, 8), stop('b', 6, 9), stop('z', 0, 15, { movable: false })];
    const block = { startMin: 8 * 60, endMin: 10 * 60 };
    const serviceStarts = (inp, r) => {
      let t = inp.departureMin;
      let prev = inp.origin;
      const starts = {};
      for (const id of r.best.order) {
        const s = inp.stops.find((x) => x.id === id);
        t += inp.legMin(prev, s);
        starts[id] = Math.max(t, r.best.slots[id]);
        t = starts[id] + s.workMin;
        prev = s;
      }
      return starts;
    };
    const freeInp = input(stops);
    const free = planDay(freeInp);
    // Without the block a movable stop is served before 10:00.
    expect(Math.min(serviceStarts(freeInp, free).a, serviceStarts(freeInp, free).b)).toBeLessThan(10 * 60);

    const inp = input(stops, { options: { blocks: [block] } });
    const r = planDay(inp);
    expect(r.best).not.toBeNull();
    const starts = serviceStarts(inp, r);
    // Both movable stops are served after the block ends (replayAndCheck also proves no service overlaps it).
    expect(starts.a).toBeGreaterThanOrEqual(block.endMin);
    expect(starts.b).toBeGreaterThanOrEqual(block.endMin);
    replayAndCheck(inp, r);
  });

  test('lunch 12-13 blocks a 35-minute stop reached at 11:40 but not one reached at 11:00', () => {
    const day = (departureMin) => input(
      [stop('m', 0, 11, { workMin: 35 }), stop('z', 0, 17, { movable: false })],
      { departureMin, options: { blocks: [lunch] } },
    );
    const late = planDay(day(11 * 60 + 40));
    // 11:40 + 35 min runs into lunch, so the stop moves to the first hour after it.
    expect(late.best.slots.m).toBeGreaterThanOrEqual(13 * 60);
    replayAndCheck(day(11 * 60 + 40), late);

    const early = planDay(day(11 * 60));
    // 11:00 + 35 min ends 11:35: legal where it was reached.
    expect(early.best.slots.m).toBeLessThan(12 * 60);
    replayAndCheck(day(11 * 60), early);
  });

  test('a fixed stop that overlapped a block as booked keeps its hour, and the plan adds no new overlap', () => {
    const stops = [
      stop('f', 5, 12, { movable: false, workMin: 60 }), // booked 12:00-13:00, inside lunch
      stop('m', 6, 9, { workMin: 35 }),
      stop('n', 7, 10, { workMin: 35 }),
    ];
    const inp = input(stops, { options: { blocks: [lunch] } });
    const r = planDay(inp);
    expect(r.grandfathered).toEqual(['f']);
    expect(r.best.slots.f).toBe(12 * 60);
    replayAndCheck(inp, r);
  });

  test('a clean fixed stop is never moved into a block', () => {
    // f is booked at 11:00 for 60 min; reaching it after 11:00 is fine, but a lunch block 11:30-12:30 would clash.
    const inp = input([stop('f', 0, 11, { movable: false, workMin: 30 })], {
      departureMin: 11 * 60 + 15, options: { blocks: [{ startMin: 11 * 60 + 30, endMin: 12 * 60 + 30 }] },
    });
    // Service 11:15-11:45 overlaps the block; the stop was not booked inside it (11:00-11:30), so no order is legal.
    expect(planDay(inp).reason).toBe('no_feasible_order');
  });

  test('a grandfathered fixed stop may overlap a block only as much as it did as booked', () => {
    // f is booked 13:00 for 35 min; a block 13:30-14:00 overlaps that booked service by 5 min (grandfathered).
    const block = { startMin: 13 * 60 + 30, endMin: 14 * 60 };
    const onTime = input([stop('f', 0, 13, { movable: false, workMin: 35 })], { departureMin: 13 * 60, options: { blocks: [block] } });
    const ok = planDay(onTime);
    expect(ok.grandfathered).toEqual(['f']);
    expect(ok.reason).not.toBe('no_feasible_order');
    // Reached at 13:20 the service runs 13:20-13:55: 25 min inside the block, more than the booked 5, so no plan.
    const late = input([stop('f', 0, 13, { movable: false, workMin: 35 })], { departureMin: 13 * 60 + 20, options: { blocks: [block] } });
    expect(planDay(late).reason).toBe('no_feasible_order');
  });
});

describe('the day closes with the night pass bound', () => {
  test('a movable stop whose window would end after the close cannot start at the last hour', () => {
    const stops = [stop('m', 0, 9, { pref: { startMin: 17 * 60, endMin: 18 * 60 } }), stop('z', 0, 18, { movable: false })];
    expect(planDay(input(stops)).reason).toBe('no_feasible_order');
    // A later close admits it.
    const later = planDay(input(stops, { options: { closeMin: 19 * 60 } }));
    expect(later.best.slots.m).toBe(17 * 60);
  });

  test('the last legal start is the hour before the close, and a wider window ends it earlier', () => {
    const at16 = [stop('m', 0, 9, { pref: { startMin: 16 * 60, endMin: 17 * 60 } }), stop('z', 0, 17, { movable: false })];
    expect(planDay(input(at16)).best.slots.m).toBe(16 * 60);
    const wide = [stop('m', 0, 9, { slotWidthMin: 120, pref: { startMin: 16 * 60, endMin: 17 * 60 } }), stop('z', 0, 17, { movable: false })];
    expect(planDay(input(wide)).reason).toBe('no_feasible_order');
  });

  test('closeByWork (a shift set the close): a stop whose work is longer than its window must end its work by the close', () => {
    // A 60-minute window with 90 minutes of work, wanted at 16:00. The close is 17:00.
    const long = [stop('m', 0, 9, { workMin: 90, pref: { startMin: 16 * 60, endMin: 17 * 60 } }), stop('z', 0, 18, { movable: false })];
    expect(planDay(input(long)).best.slots.m).toBe(16 * 60);
    expect(planDay(input(long, { options: { closeByWork: true } })).reason).toBe('no_feasible_order');
    expect(planDay(input(long, { options: { closeByWork: 'yes' } })).best.slots.m).toBe(16 * 60);
    // The stored length counts as the work does (plan minutes can be shorter than it).
    const stored = [stop('m', 0, 9, { workMin: 30, storedMin: 90, pref: { startMin: 16 * 60, endMin: 17 * 60 } }), stop('z', 0, 18, { movable: false })];
    expect(planDay(input(stored)).best.slots.m).toBe(16 * 60);
    expect(planDay(input(stored, { options: { closeByWork: true } })).reason).toBe('no_feasible_order');
    // The van reaches a 16:00 hour at 16:45 (a fixed stop until 16:00, then 45 minutes of drive): 60 minutes of work end 17:45.
    const lateArrival = [
      stop('a', 0, 15, { movable: false, workMin: 60 }),
      stop('m', 45, 9, { workMin: 60, pref: { startMin: 16 * 60, endMin: 17 * 60 } }),
      stop('z', 45, 18, { movable: false }),
    ];
    expect(planDay(input(lateArrival)).best.slots.m).toBe(16 * 60);
    expect(planDay(input(lateArrival, { options: { closeByWork: true } })).reason).toBe('no_feasible_order');
    // A fixed stop that ends after the close keeps its place: z (18:00) is in every plan above.
    // The current route is measured as it is: a movable stop that already ends after the close does not void it.
    const alreadyLate = [stop('a', 0, 15, { movable: false, workMin: 60 }), stop('m', 45, 16, { workMin: 60 })];
    const plain = planDay(input(alreadyLate));
    const held = planDay(input(alreadyLate, { options: { closeByWork: true } }));
    expect(plain.current.endMin).toBe(17 * 60 + 45);
    expect(held.current).toEqual(plain.current);
    // Work no longer than the window: the same answer with and without it.
    const short = [stop('m', 0, 9, { workMin: 60, pref: { startMin: 16 * 60, endMin: 17 * 60 } }), stop('z', 0, 18, { movable: false })];
    expect(planDay(input(short, { options: { closeByWork: true } })).best.slots.m).toBe(16 * 60);
  });

  test('firstHour is the earliest start', () => {
    const r = planDay(input([stop('m', 0, 9), stop('n', 0, 10)], { options: { firstHour: 9 } }));
    for (const slot of Object.values(r.best.slots)) expect(slot).toBeGreaterThanOrEqual(9 * 60);
  });
});

describe('current route baselines', () => {
  // Two stops in the 09:00 hour: n is near the office, f is far.
  const day = () => [stop('n', 2, 9), stop('f', 40, 9), stop('z', 41, 10)];
  const baselines = (clock, stored) => [{ name: 'stored', order: stored }, { name: 'clock', order: clock }];

  test('the cheaper of the stored and clock orders is the current plan', () => {
    const r = planDay(input(day(), { options: { baselines: baselines(['f', 'n', 'z'], ['n', 'f', 'z']) } }));
    expect(r.current.baseline).toBe('stored');
    expect(r.current.order).toEqual(['n', 'f', 'z']);
    expect(r.current.baselineDrives.stored).toBeLessThan(r.current.baselineDrives.clock);
    expect(r.current.driveMin).toBe(r.current.baselineDrives.stored);

    const flipped = planDay(input(day(), { options: { baselines: baselines(['n', 'f', 'z'], ['f', 'n', 'z']) } }));
    expect(flipped.current.baseline).toBe('clock');
    expect(flipped.current.order).toEqual(['n', 'f', 'z']);
  });

  test('savings are measured against the cheaper route', () => {
    const cheap = planDay(input(day(), { options: { baselines: baselines(['f', 'n', 'z'], ['n', 'f', 'z']) } }));
    const dear = planDay(input(day(), { options: { baselines: [{ name: 'clock', order: ['f', 'n', 'z'] }] } }));
    expect(cheap.savedMin).toBeLessThan(dear.savedMin);
  });

  test('a tie keeps the first listed, every time', () => {
    const tied = [stop('a', 10, 9), stop('b', 10, 9)];
    const opts = { baselines: [{ name: 'stored', order: ['b', 'a'] }, { name: 'clock', order: ['a', 'b'] }] };
    const r = planDay(input(tied, { options: opts }));
    expect(r.current.baseline).toBe('stored');
    expect(r.current.order).toEqual(['b', 'a']);
    expect(planDay(input(tied, { options: opts }))).toEqual(r);
  });

  test('an order that does not name every stop once is ignored; with none left the slot order is used', () => {
    const r = planDay(input(day(), { options: { baselines: [{ name: 'stored', order: ['n', 'f'] }, { name: 'dup', order: ['n', 'n', 'f'] }] } }));
    expect(r.current.baseline).toBe('slot_order');
    expect(r.current.order).toEqual(['n', 'f', 'z']);
  });
});

describe('the saving floor', () => {
  test('a saving below the floor is not accepted and lists no changes', () => {
    const r = planDay(input(zigzag(), { options: { minSavingMin: 71 } }));
    expect(r.savedMin).toBe(70);
    expect(r.accepted).toBe(false);
    expect(r.reason).toBe('saving_below_floor');
    expect(r.changes).toEqual([]);
  });

  test('a saving exactly at the floor is accepted', () => {
    const r = planDay(input(zigzag(), { options: { minSavingMin: 70 } }));
    expect(r.accepted).toBe(true);
  });

  test('the default floor is 10 minutes', () => {
    // Re-ordering saves 8 minutes of driving here: under the floor.
    const stops = [stop('a', 10, 8), stop('b', 0, 9, { lat: 0, lng: 10 }), stop('c', 10, 10, { lat: 10, lng: 10 })];
    const r = planDay(input(stops));
    expect(r.current.driveMin).toBe(48);
    expect(r.savedMin).toBe(8);
    expect(r.accepted).toBe(false);
    expect(r.reason).toBe('saving_below_floor');
  });
});

describe('many stops use local search', () => {
  function longDay() {
    const xs = [40, 5, 45, 10, 42, 8, 47, 12, 38, 3];
    // The 17:00 stop is fixed: no movable stop may start at 17:00 (its hour-long window would end after the 17:00 close).
    return xs.map((x, i) => stop(`q${String(i).padStart(2, '0')}`, x, 8 + i, { workMin: 20, movable: i < 9 }));
  }

  test('ten stops stay feasible and do not get worse than today', () => {
    const inp = input(longDay());
    const r = planDay(inp);
    expect(r.best).not.toBeNull();
    replayAndCheck(inp, r);
    expect(r.best.driveMin).toBeLessThan(r.current.driveMin);
  });

  test('local search never beats the exhaustive search on the same day', () => {
    const stops = zigzag();
    const exact = planDay(input(stops));
    const local = planDay(input(stops, { options: { exactLimit: 2 } }));
    replayAndCheck(input(stops), local);
    expect(local.best.driveMin).toBeGreaterThanOrEqual(exact.best.driveMin);
  });
});

describe('determinism', () => {
  test('the same input gives the same answer', () => {
    const inp = input(zigzag());
    expect(planDay(inp)).toEqual(planDay(inp));
    const many = input(Array.from({ length: 11 }, (_, i) => stop(`r${i}`, (i * 37) % 53, 8 + (i % 10), { workMin: 15 })));
    expect(planDay(many)).toEqual(planDay(many));
  });

  test('ties break by id, not by the order the caller listed the stops', () => {
    // Two identical places: either order drives the same; the lower id goes first.
    const a = [stop('b', 10, 8), stop('a', 10, 9)];
    const r1 = planDay(input(a));
    const r2 = planDay(input([...a].reverse()));
    expect(r1.best.order).toEqual(r2.best.order);
  });
});

describe('edge cases', () => {
  test('an empty day plans nothing', () => {
    const r = planDay(input([]));
    expect(r.accepted).toBe(false);
    expect(r.current.driveMin).toBe(0);
  });
});

function mulberry(seed) {
  let a = seed;
  return () => {
    a += 0x6D2B79F5;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('pack objective (packAllowanceMin; the close-gaps P1 measurement only)', () => {
  // Drive minutes by table: A and B sit 50 minutes apart, everything else is 10. F is fixed at noon.
  const T = { o: { A: 10, B: 10, F: 10 }, A: { o: 10, B: 50, F: 10 }, B: { o: 10, A: 50, F: 10 }, F: { o: 10, A: 10, B: 10 } };
  const key = (p) => p.id || 'o';
  const tableLeg = (a, b) => (key(a) === key(b) ? 0 : T[key(a)][key(b)]);
  const day = () => [stop('F', 0, 12, { movable: false }), stop('A', 0, 15), stop('B', 0, 16)];
  const run = (options = {}) => planDay({ stops: day(), origin, departureMin: 8 * 60, legMin: tableLeg, options });

  test('unset (the live rule): the least drive wins, even when it ends later', () => {
    const result = run();
    // The current route (slot order F, A, B) drives 80; A, F, B drives 40 and ends after noon.
    expect(result.current.driveMin).toBe(80);
    expect(result.best).toMatchObject({ driveMin: 40, order: ['A', 'F', 'B'] });
    expect(result.best.endMin).toBeGreaterThan(12 * 60 + 30);
    expect(result.accepted).toBe(true);
  });

  test('set to 0: the plan that ends earliest with no more drive than the current route', () => {
    const result = run({ packAllowanceMin: 0 });
    expect(result.best.driveMin).toBe(80);
    expect(result.best.endMin).toBe(12 * 60 + 30);
    expect(result.best.order.at(-1)).toBe('F');
    // Its own drive rule never takes it (no saving): the measurement judges it with packVerdict instead.
    expect(result.accepted).toBe(false);
  });

  test('a plan over the drive limit never wins, however early it ends', () => {
    // Two one-way legs the current route (F, A, B) never drives: the start to B, and B to F. Both orders that end at
    // 12:30 (A, B, F and B, A, F) now drive 110, over the current 80, so the earliest end within the limit is A, F, B.
    T.o.B = 40; T.B.F = 40;
    try {
      const result = run({ packAllowanceMin: 0 });
      expect(result.current.driveMin).toBe(80);
      expect(result.best.order).toEqual(['A', 'F', 'B']);
      expect(result.best.driveMin).toBeLessThanOrEqual(80);
    } finally { T.o.B = 10; T.B.F = 10; }
  });
});

describe('lawn-morning priority on mixed days (owner 2026-12-14)', () => {
  const DRY_LONG = { startMin: 8 * 60, endMin: 10 * 60 };
  const DRY_SHORT = { startMin: 8 * 60, endMin: 12 * 60 };

  test('puts movable 4h+ lawn spray at 8 AM ahead of movable exterior pest with zero idle morning gap', () => {
    // Symmetric distances: both orders drive the same; lower id 'a_pest' would win without lawn-morning priority.
    const stops = [
      stop('a_pest', 10, 8, { pref: DRY_SHORT, dryMorningClass: 'short' }),
      stop('b_lawn', 10, 9, { pref: DRY_LONG, dryMorningClass: 'long' }),
    ];
    const inp = input(stops, { options: { minSavingMin: 0 } });
    const r = planDay(inp);
    expect(LAWN_MORNING_PENALTY_MIN).toBe(3);
    expect(MAX_LAWN_MORNING_PENALTY_MIN).toBe(6);
    expect(r.best.order).toEqual(['b_lawn', 'a_pest']);
    expect(r.best.slots).toEqual({ b_lawn: 8 * 60, a_pest: 9 * 60 });
    expect(r.best).not.toHaveProperty('morningPenaltyMin');
    replayAndCheck(inp, r);
  });

  test('bounded to 3 min per out-of-order lawn stop and exact branch-and-bound pruning never misses the lawn-first winner', () => {
    // Baseline slot order [b_lawn @ 8, a_pest @ 9] vs [a_pest @ 8, b_lawn @ 9] with minSavingMin: -10 so both qualify:
    // a_pest first drives 30 (o->a 5, a->b 15, b->o 10),
    // b_lawn first drives 32 (o->b 10, b->a 17, a->o 5) => +2 min raw drive (< 3 min penalty).
    // Because 'a_pest' sorts before 'b_lawn', exact DFS visits [a_pest, b_lawn] FIRST (drive 30, penalty 3, cost 33).
    // Branch-and-bound must prune against effective cost 33 (not raw 30) so [b_lawn, a_pest] (drive 32, penalty 0, cost 32) wins.
    const makeLeg = (bToA) => {
      const tbl = {
        o: { a_pest: 5, b_lawn: 10 },
        a_pest: { o: 5, b_lawn: 15 },
        b_lawn: { o: 10, a_pest: bToA },
      };
      const k = (p) => p.id || 'o';
      return (x, y) => (k(x) === k(y) ? 0 : tbl[k(x)][k(y)]);
    };
    const stops = [
      stop('a_pest', 0, 8, { pref: DRY_SHORT, dryMorningClass: 'short' }),
      stop('b_lawn', 0, 9, { pref: DRY_LONG, dryMorningClass: 'long' }),
    ];

    const withinBound = planDay({ stops, origin, departureMin: 8 * 60, legMin: makeLeg(17), options: { minSavingMin: -10 } });
    expect(withinBound.best.order).toEqual(['b_lawn', 'a_pest']);
    expect(withinBound.best.driveMin).toBe(32);

    // +4 min raw drive (> 3 min penalty): real drive saving wins over lawn-first.
    const overBound = planDay({ stops, origin, departureMin: 8 * 60, legMin: makeLeg(19), options: { minSavingMin: -10 } });
    expect(overBound.best.order).toEqual(['a_pest', 'b_lawn']);
    expect(overBound.best.driveMin).toBe(30);
  });

  test('pushing a movable lawn stop into the afternoon still incurs the penalty (cannot dodge past noon)', () => {
    // Relaxed dry windows (pref: null): lawn booked at 12:00 after pest at 8:00 still moves ahead of pest.
    const stops = [
      stop('a_pest', 10, 8, { dryMorningClass: 'short' }),
      stop('b_lawn', 10, 12, { dryMorningClass: 'long' }),
    ];
    const r = planDay(input(stops, { options: { minSavingMin: 0 } }));
    expect(r.best.order).toEqual(['b_lawn', 'a_pest']);
    expect(r.best.slots.b_lawn).toBe(8 * 60);
    expect(r.best.slots.a_pest).toBe(9 * 60);
  });

  test('pest-only days keep 8 AM filled and fixed morning stops never trigger a mixed-morning penalty', () => {
    const pestOnly = [
      stop('p1', 10, 8, { pref: DRY_SHORT, dryMorningClass: 'short' }),
      stop('p2', 12, 9, { pref: DRY_SHORT, dryMorningClass: 'short' }),
    ];
    const rPest = planDay(input(pestOnly, { options: { minSavingMin: 0 } }));
    expect(rPest.best.slots.p1).toBe(8 * 60);
    expect(rPest.best.slots.p2).toBe(9 * 60);

    // Fixed short stop at 8 AM is excluded from mixed-morning penalty, so movable lawn keeps its 9 AM slot cleanly.
    const fixedShort = [
      stop('f_pest', 10, 8, { movable: false, dryMorningClass: 'short' }),
      stop('m_lawn', 10, 9, { pref: DRY_LONG, dryMorningClass: 'long' }),
    ];
    const rFixed = planDay(input(fixedShort, { options: { minSavingMin: 0 } }));
    expect(rFixed.best.slots).toEqual({ f_pest: 8 * 60, m_lawn: 9 * 60 });
  });

  test('never lets morning preference discard a route that clears the savings floor (62 -> 52 qualifying beats 54 non-qualifying)', () => {
    // Baseline slot order [c_mid @ 8, b_lawn @ 9, a_pest @ 10] drives 62 (o->c 12, c->b 20, b->a 20, a->o 10).
    // Route [a_pest @ 8, b_lawn @ 9, c_mid @ 10] drives 52 (qualifies at minSavingMin=10, morning penalty 3 => eff 55).
    // Route [b_lawn @ 8, a_pest @ 9, c_mid @ 10] drives 54 (fails floor: 62 - 54 = 8 < 10, morning penalty 0 => eff 54).
    // The planner must accept the qualifying 52-min route instead of picking 54 and rejecting the whole day.
    const tbl = {
      o:      { a_pest: 10, b_lawn: 10, c_mid: 12 },
      a_pest: { o: 10, b_lawn: 10, c_mid: 20 },
      b_lawn: { o: 10, a_pest: 12, c_mid: 20 },
      c_mid:  { o: 12, a_pest: 20, b_lawn: 20 },
    };
    const k = (p) => p.id || 'o';
    const leg = (x, y) => (k(x) === k(y) ? 0 : tbl[k(x)][k(y)]);
    // Note: b->a in the baseline order is 20 when a_pest is after b_lawn? Override a->b=10 vs b->a=12 above;
    // keep baseline [c_mid @ 8, b_lawn @ 9, a_pest @ 10] at 62 by setting c->b = 28 (12 + 28 + 12 + 10 = 62).
    tbl.c_mid.b_lawn = 28;
    const stops = [
      stop('c_mid', 0, 8),
      stop('b_lawn', 0, 9, { pref: DRY_LONG, dryMorningClass: 'long' }),
      stop('a_pest', 0, 10, { pref: DRY_SHORT, dryMorningClass: 'short' }),
    ];

    const r = planDay({ stops, origin, departureMin: 8 * 60, legMin: leg, options: { minSavingMin: 10 } });
    expect(r.current.driveMin).toBe(62);
    expect(r.accepted).toBe(true);
    expect(r.best.driveMin).toBe(52);
    expect(r.savedMin).toBe(10);
    expect(r.best.order).toEqual(['a_pest', 'b_lawn', 'c_mid']);

    // When BOTH routes clear the savings floor (minSavingMin=8), lawn-first (54, eff 54) beats pest-first (52, eff 55).
    const bothQualify = planDay({ stops, origin, departureMin: 8 * 60, legMin: leg, options: { minSavingMin: 8 } });
    expect(bothQualify.accepted).toBe(true);
    expect(bothQualify.best.driveMin).toBe(54);
    expect(bothQualify.best.order).toEqual(['b_lawn', 'a_pest', 'c_mid']);
  });

  test('never leaves a usable 8 AM slot idle when the lawn stop cannot start until 9 AM or under maxPerHour=2', () => {
    // Case 1: b_lawn is constrained to 09:00-11:00; a_pest can start at 08:00.
    const stops = [
      stop('a_pest', 10, 10, { pref: DRY_SHORT, dryMorningClass: 'short' }),
      stop('b_lawn', 10, 9, { pref: { startMin: 9 * 60, endMin: 11 * 60 }, dryMorningClass: 'long' }),
    ];
    const r = planDay(input(stops, { options: { minSavingMin: 0 } }));
    expect(r.best.order).toEqual(['a_pest', 'b_lawn']);
    expect(r.best.slots).toEqual({ a_pest: 8 * 60, b_lawn: 9 * 60 });
    expect(r.best.endMin).toBe(9 * 60 + 30);

    // Case 2: under maxPerHour=2, a fixed 08:00 stop + a 65-min unshareable long lawn stop that
    // cannot share 08:00 while a 30-min shareable short pest stop CAN share 08:00:
    // putting short at 08:00 and long at 09:00 must beat leaving 08:00 half-idle and pushing short after long.
    const sharedStops = [
      stop('f_fixed', 10, 8, { movable: false, workMin: 20 }),
      stop('a_pest', 10, 10, { pref: DRY_SHORT, dryMorningClass: 'short', workMin: 20 }),
      stop('b_lawn', 10, 9, { pref: DRY_LONG, dryMorningClass: 'long', slotWidthMin: 90, workMin: 30 }),
    ];
    const rShared = planDay(input(sharedStops, { options: { minSavingMin: 0, maxPerHour: 2 } }));
    expect(rShared.best.slots.a_pest).toBe(8 * 60);
    expect(rShared.best.slots.b_lawn).toBe(9 * 60);
  });
});
