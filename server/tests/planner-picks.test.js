'use strict';

/** The nightly email lists the month planner's picks by name, and never lists one it could not check (owner 2026-12-30). */
const { describePicks, pickLines } = require('../services/auto-dispatch/planner-picks');
const { composeNightlyAuditEmail } = require('../services/auto-dispatch/nightly-audit-email')._private;

const VENICE = { lat: 27.099, lng: -82.454 };
const row = (id, date, extra = {}) => ({
  id, scheduled_date: date, technician_id: 't', customer_id: `c-${id}`, first_name: 'Test', last_name: id, customer_city: 'Venice', service_type: 'Pest Control', ...VENICE, ...extra,
});
const ROWS = [
  row('Mover', '2027-01-12'), row('Twin', '2027-01-12', { customer_id: 'c-Mover', last_name: 'Mover', service_type: 'Lawn Care' }),
  row('Old', '2027-01-12'), row('Far', '2027-01-12', { lat: 27.588, lng: -82.426 }),
  row('A', '2027-01-15', { visit_id: 'v1' }), row('B', '2027-01-15', { visit_id: 'v1' }), row('C', '2027-01-15'), row('Else', '2027-01-15', { technician_id: 'other' }),
];
const move = (serviceId) => ({ serviceId, fromDate: '2027-01-12', toDate: '2027-01-15', fromTechId: 't', toTechId: 't' });
const MOVES = [move('Mover'), move('Twin')];
const homeKey = (r) => `p:${r.customer_id}:${r.property_id || 1}`;
const stopsOf = (rows) => rows.map((r) => ({ id: r.id, homeKey: homeKey(r), coVisitKey: r.visit_id ? `v:${r.visit_id}` : homeKey(r) }));
const snapshot = (rows) => ({ rawRows: rows, stops: stopsOf(rows) });
const planner = { status: 'shadow', degraded: false, savedDriveMin: 41, moves: MOVES, picks: describePicks(MOVES, snapshot(ROWS)) };
const LINE = 'Test Mover (Venice), Pest Control and Lawn Care: Tue Jan 12 → Fri Jan 15. Other stops within 5 miles: 1 on the old day, 2 on the new day.';

const compose = (p) => composeNightlyAuditEmail({ todayEt: '2026-12-31', run: null, moves: [], errors: [], overlaps: [], planner: p });

test('one line for each home, with the stops near it on both days', () => {
  const email = compose(planner);
  expect(email.text).toContain(`Month Planner's Picks, Nothing Moved (1):\n- ${LINE}`);
  expect(email.html).toContain(`<li>${LINE}</li>`);
});

test('two homes of one customer are two lines, and two services at a neighbor are one stop', () => {
  const rows = [
    row('Mover', '2027-01-12'), row('Second', '2027-01-12', { customer_id: 'c-Mover', property_id: 2 }),
    row('Pest', '2027-01-15', { customer_id: 'c-n' }), row('Lawn', '2027-01-15', { customer_id: 'c-n', service_type: 'Lawn Care' }),
  ];
  const picks = describePicks([move('Mover'), move('Second')], snapshot(rows));
  expect(picks.map((p) => [p.services, p.nearBefore, p.nearAfter])).toEqual([[['Pest Control'], 1, 2], [['Pest Control'], 1, 2]]);
});

test('no list when the planner is off, failed, could not check a safety rule or found nothing', () => {
  const words = { label: () => 'x', day: (d) => d };
  for (const p of [undefined, { status: 'off' }, { status: 'failed' }, { ...planner, degraded: true }, { ...planner, picks: [] }]) {
    expect(pickLines(p, words)).toEqual([]);
    expect(compose(p).text).not.toContain('Picks');
  }
});
