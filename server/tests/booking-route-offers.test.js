jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

/**
 * GATE_BOOKING_ROUTE_OFFERS without a database: the told window a stop is held to, the hours the list drops, and which
 * reminder facts still fix a stop on the make-room path (the real day-replan fixedReason) while the night jobs keep theirs.
 */
const { costlyHours, withRouteOffers, proveRouteHour } = require('../services/scheduling/booking-route-offers');
const { keepToldWindows } = require('../services/scheduling/told-window');
const { fixedReason } = require('../services/day-replan')._internals;
const { parseETDateTime } = require('../utils/datetime-et');

const DAY = '2097-06-11';
const told = (hour, date = DAY) => ({ level: 'hour', start: parseETDateTime(`${date}T${hour}:00`) });
const row = (extra = {}) => ({
  id: 'v1', customer_id: 'c1', visit_id: null, technician_id: 't1', status: 'pending', window_start: '12:00:00', window_end: '13:00:00',
  estimated_duration_minutes: 60, is_recurring: true, recurring_parent_id: 'p1', reservation_expires_at: null, source_action: null, ...extra,
});

describe('the window a told stop is held to', () => {
  test('a stop moved later after its customer was told keeps the end of the told window; every other row is unchanged', () => {
    const rows = [row({ id: 'moved', window_start: '13:00:00' }), row({ id: 'same' }), row({ id: 'other-day' }), row({ id: 'day-only' })];
    const facts = new Map([['moved', told(12)], ['same', told(12)], ['other-day', told(10, '2097-06-10')], ['day-only', { level: 'day', start: null }]]);
    const [moved, ...rest] = keepToldWindows(rows, facts, DAY);
    expect(moved.arrivalRange).toEqual({ startMin: 780, endMin: 840 });
    expect(rest).toEqual(rows.slice(1));
  });
});

describe('the hours the list drops', () => {
  const slot = (date, windowStart) => ({ date, windowStart });
  test('an hour 20 or more drive minutes worse than the best one of its own day goes; the best of a day and unread hours stay', () => {
    const [near, far, almost, unread, lone] = [slot(DAY, '12:00'), slot(DAY, '09:00'), slot(DAY, '14:00'), slot(DAY, '16:00'), slot('2097-06-12', '09:00')];
    const drive = new Map([[near, 11], [far, 31], [almost, 30], [lone, 90]]);
    expect([...costlyHours([near, far, almost, unread, lone], drive)]).toEqual([far]);
  });
});

test('gate off: the same list comes back and no hour is proven, without a read', async () => {
  delete process.env.GATE_BOOKING_ROUTE_OFFERS;
  const pool = [{ date: DAY, windowStart: '09:00', techId: 't1' }];
  const conn = jest.fn();
  await expect(withRouteOffers(pool, { conn, coords: { lat: 27, lng: -82 } })).resolves.toBe(pool);
  await expect(proveRouteHour(conn, { date: DAY, windowStart: '12:00', techId: 't1', durationMinutes: 60, point: { lat: 27, lng: -82 } })).resolves.toMatchObject({ ids: [] });
  expect(conn).not.toHaveBeenCalled();
});

describe('which reminder facts fix a stop', () => {
  const eve = (time) => parseETDateTime(`2097-06-10T${time}`);
  const day = (now, extra = {}) => ({
    dateStr: DAY, now, allRows: [], visitCounts: new Map(), customerCounts: new Map(), sent24: new Set(), toldLock: true, unifiedNightLocks: true,
    told: new Set(), toldStart: new Map(), toldCap: new Map(), personPlaced: new Set(), ...extra,
  });
  const sent = { sent24: new Set(['v1']), told: new Set(['v1']), toldStart: new Map([['v1', 720]]), toldCap: new Map([['v1', 720]]) };
  const makeRoom = { makeRoomToldWindow: true };
  const at = (hour) => row({ window_start: `${hour}:00:00`, window_end: `${hour + 1}:00:00` });

  test('the night jobs are unchanged: 24 hours before, and a sent text, fix the stop', () => {
    expect(fixedReason(at(12), day(eve('16:15')))).toBe('within_24h');
    expect(fixedReason(at(12), day(eve('08:00'), sent))).toBe('reminder_24h_sent');
  });
  test('make room: a told stop may start up to 2 hours later than it was told, never earlier and never more', () => {
    const facts = day(eve('16:15'), { ...sent, ...makeRoom });
    expect([11, 12, 13, 14, 15].map((hour) => fixedReason(at(hour), facts))).toEqual(['reminder_24h_sent', null, null, null, 'reminder_24h_sent']);
  });
  test('make room: a stop not told an hour may move either way while its text can still go out', () => {
    expect([9, 12, 16].map((hour) => fixedReason(at(hour), day(eve('16:15'), makeRoom)))).toEqual([null, null, null]);
    expect(fixedReason(at(12), day(eve('19:45'), makeRoom))).toBe('within_24h');
  });
  test('make room: a sent text with no known hour, the visit day itself, and every other fixed reason still fix the stop', () => {
    expect(fixedReason(at(12), day(eve('16:15'), { ...makeRoom, sent24: new Set(['v1']) }))).toBe('reminder_24h_sent');
    expect(fixedReason(at(17), day(parseETDateTime(`${DAY}T08:00`), { ...sent, ...makeRoom }))).toBe('within_24h');
    const facts = { ...sent, ...makeRoom };
    expect(fixedReason(at(12), day(eve('16:15'), { ...facts, personPlaced: new Set(['v1']) }))).toBe('person_placed');
    expect(fixedReason(at(12), day(eve('16:15'), { ...facts, reminder24hOff: new Set(['v1']) }))).toBe('reminder_24h_off');
    expect(fixedReason(row({ auto_dispatch_locked: true }), day(eve('16:15'), facts))).toBe('staff_lock');
  });
});
