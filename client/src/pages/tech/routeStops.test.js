import { describe, expect, it } from 'vitest';
import { currentStopOf, findSelectedStop, groupServicesIntoStops, nextStopOf, quickMoveReasonForStop, resolveAlertVisitTarget, resolveTrackingStop, serviceWindowLabel, stillOpenStopsOf, stopArrivalMs, stopSummaryLabel, stopWindow, stopPropertyAlerts, stopHasCustomerSentPhotos } from './routeStops';

const visit = { id: 'v1', serviceCount: 2 };

describe('groupServicesIntoStops (visit-group-scope.md §3)', () => {
  it('rows sharing a visit become ONE stop in feed order; others stay single', () => {
    const stops = groupServicesIntoStops([
      { id: 'a', status: 'pending', visit },
      { id: 'b', status: 'pending' },
      { id: 'c', status: 'pending', visit },
    ]);
    expect(stops.map((s) => s.key)).toEqual(['visit:v1', 'row:b']);
    expect(stops[0].isVisit).toBe(true);
    expect(stops[0].services.map((s) => s.id)).toEqual(['a', 'c']);
    expect(stops[1].isVisit).toBe(false);
  });
  it('primary is the first non-terminal member; nextStop skips fully terminal stops', () => {
    const stops = groupServicesIntoStops([
      { id: 'a', status: 'completed', visit },
      { id: 'c', status: 'confirmed', visit },
      { id: 'd', status: 'completed' },
      { id: 'e', status: 'pending' },
    ]);
    expect(stops[0].primary.id).toBe('c');
    expect(nextStopOf(stops).key).toBe('visit:v1');
    expect(nextStopOf(groupServicesIntoStops([{ id: 'd', status: 'completed' }]))).toBe(null);
  });
  it('a lone row carrying a visit id is not rendered as a visit', () => {
    const [stop] = groupServicesIntoStops([{ id: 'a', status: 'pending', visit }]);
    expect(stop.isVisit).toBe(false);
    expect(stopSummaryLabel(stop)).toBe(null);
  });
  it('summary label sums estimated durations', () => {
    const [stop] = groupServicesIntoStops([
      { id: 'a', status: 'pending', visit, estimatedDuration: 30 },
      { id: 'c', status: 'pending', visit, estimatedDuration: 25 },
    ]);
    expect(stopSummaryLabel(stop)).toBe('2 services · ~55 min');
  });
});

describe('stopWindow / stopPropertyAlerts (codex #3603 r1)', () => {
  it('a grouped stop spans the union of member windows; a single row keeps its own display', () => {
    const [grouped] = groupServicesIntoStops([
      { id: 'a', status: 'pending', visit, windowStart: '10:00', windowEnd: '11:00' },
      { id: 'c', status: 'pending', visit, windowStart: '09:00', windowEnd: '10:00' },
    ]);
    expect(stopWindow(grouped)).toEqual({ windowStart: '09:00', windowEnd: '11:00', windowDisplay: null });
    const [single] = groupServicesIntoStops([{ id: 'x', status: 'pending', windowStart: '13:00', windowEnd: '14:00', windowDisplay: '1–2 PM' }]);
    expect(stopWindow(single)).toEqual({ windowStart: '13:00', windowEnd: '14:00', windowDisplay: '1–2 PM' });
  });
  it('a duplicate gate line keeps the copy tagged with its directory entry', () => {
    const tagged = { type: 'gate', text: 'Gate: 4242 (neighborhood)', neighborhoodEntryId: 'e1', neighborhoodEntryCode: '4242', reportedWrong: false };
    const [grouped] = groupServicesIntoStops([
      { id: 'a', status: 'skipped', visit, propertyAlerts: [{ type: 'gate', text: 'Gate: 4242 (neighborhood)' }, 'Dog in yard'] },
      { id: 'c', status: 'pending', visit, propertyAlerts: [tagged] },
    ]);
    expect(stopPropertyAlerts(grouped)).toEqual([tagged, 'Dog in yard']);
  });
  it('merges every member\'s alerts, deduplicated by text, keeping object form', () => {
    const [grouped] = groupServicesIntoStops([
      { id: 'a', status: 'pending', visit, propertyAlerts: [{ type: 'gate', text: 'Gate 1234' }, 'Dog in yard'] },
      { id: 'c', status: 'pending', visit, propertyAlerts: ['Gate 1234', { type: 'chemical', text: 'Exterior only' }] },
    ]);
    expect(stopPropertyAlerts(grouped)).toEqual([{ type: 'gate', text: 'Gate 1234' }, 'Dog in yard', { type: 'chemical', text: 'Exterior only' }]);
  });
});

// Customer-visit-photos scope doc §5.4 item 2 (PR 3b) — the stop chip.
describe('stopHasCustomerSentPhotos (PR 3b)', () => {
  it('false for a single row with no flag', () => {
    const [stop] = groupServicesIntoStops([{ id: 'a', status: 'pending' }]);
    expect(stopHasCustomerSentPhotos(stop)).toBe(false);
  });
  it('true for a single row the server flagged', () => {
    const [stop] = groupServicesIntoStops([{ id: 'a', status: 'pending', customerSentPhotos: true }]);
    expect(stopHasCustomerSentPhotos(stop)).toBe(true);
  });
  it('a grouped stop reads true when ANY member carries the flag — shown once for the whole stop', () => {
    const [stop] = groupServicesIntoStops([
      { id: 'a', status: 'pending', visit, customerSentPhotos: false },
      { id: 'c', status: 'pending', visit, customerSentPhotos: true },
    ]);
    expect(stop.isVisit).toBe(true);
    expect(stopHasCustomerSentPhotos(stop)).toBe(true);
  });
  it('false when gate-off omitted the field entirely on every member (undefined, not false)', () => {
    const [stop] = groupServicesIntoStops([
      { id: 'a', status: 'pending', visit },
      { id: 'c', status: 'pending', visit },
    ]);
    expect(stopHasCustomerSentPhotos(stop)).toBe(false);
  });
  it('null/undefined stop is false, never a throw', () => {
    expect(stopHasCustomerSentPhotos(null)).toBe(false);
    expect(stopHasCustomerSentPhotos(undefined)).toBe(false);
  });
});

// The tech starts the next stop before finishing the last one in the app:
// the current stop is the one arrived at LAST, not the first on site.
describe('currentStopOf / stillOpenStopsOf', () => {
  const at = (id, status, checkInTime) => ({ id, status, checkInTime });
  it('picks the on-site stop arrived at last, not the first one on site', () => {
    const stops = groupServicesIntoStops([
      at('a', 'completed', '2026-11-04T15:00:00Z'),
      at('b', 'on_site', '2026-11-04T17:02:00Z'),
      at('c', 'on_site', '2026-11-04T18:33:00Z'),
      at('d', 'on_site', '2026-11-04T19:07:00Z'),
      at('e', 'confirmed'),
    ]);
    expect(currentStopOf(stops).primary.id).toBe('d');
    expect(stillOpenStopsOf(stops, currentStopOf(stops)).map((st) => st.primary.id)).toEqual(['b', 'c']);
  });
  it('orders the still-open stops oldest arrival first whatever the route order', () => {
    const stops = groupServicesIntoStops([
      at('a', 'on_site', '2026-11-04T18:00:00Z'),
      at('b', 'on_site', '2026-11-04T16:00:00Z'),
      at('c', 'on_site', '2026-11-04T19:00:00Z'),
    ]);
    const current = currentStopOf(stops);
    expect(current.primary.id).toBe('c');
    expect(stillOpenStopsOf(stops, current).map((st) => st.primary.id)).toEqual(['b', 'a']);
  });
  it('keeps route order when no on-site stop has a readable time, and a timed stop beats an untimed one', () => {
    const untimed = groupServicesIntoStops([at('a', 'on_site'), at('b', 'on_site', 'not a date')]);
    expect(currentStopOf(untimed).primary.id).toBe('a');
    const mixed = groupServicesIntoStops([at('a', 'on_site'), at('b', 'on_site', '2026-11-04T16:00:00Z')]);
    expect(currentStopOf(mixed).primary.id).toBe('b');
    expect(stopArrivalMs(mixed[0])).toBeNull();
  });
  it('falls back to the en_route stop, then the next stop, and stills nothing open', () => {
    const enRoute = groupServicesIntoStops([at('a', 'completed'), at('b', 'confirmed'), at('c', 'en_route')]);
    expect(currentStopOf(enRoute).primary.id).toBe('c');
    const next = groupServicesIntoStops([at('a', 'completed'), at('b', 'confirmed')]);
    expect(currentStopOf(next).primary.id).toBe('b');
    expect(stillOpenStopsOf(next, currentStopOf(next))).toEqual([]);
    expect(currentStopOf([])).toBeNull();
  });
  it('reads a grouped stop\'s arrival from its earliest on-site member', () => {
    const stops = groupServicesIntoStops([
      { id: 'a', status: 'on_site', visit: { id: 'v' }, checkInTime: '2026-11-04T17:30:00Z' },
      { id: 'b', status: 'on_site', visit: { id: 'v' }, checkInTime: '2026-11-04T17:00:00Z' },
    ]);
    expect(stopArrivalMs(stops[0])).toBe(Date.parse('2026-11-04T17:00:00Z'));
  });
});

describe('booked window display (no guessed planned arrival times)', () => {
  it('shows only the booked window even when plannedArrivalMin is stamped on a single stop', () => {
    const [stop] = groupServicesIntoStops([
      { id: 's2', status: 'confirmed', windowStart: '09:00', windowEnd: '10:00', windowDisplay: '9:00 AM–10:00 AM', plannedArrivalMin: 9 * 60 + 50 },
    ]);
    const win = stopWindow(stop);
    expect(win.plannedArrivalMin).toBe(590);
    expect(serviceWindowLabel(win)).toBe('9:00 AM–10:00 AM');
  });

  it('shows only the booked union window on a grouped visit and falls back cleanly when unmodeled', () => {
    const [grouped] = groupServicesIntoStops([
      { id: 'a', status: 'completed', visit, windowStart: '09:00', windowEnd: '10:00', plannedStopArrivalMin: 540 },
      { id: 'b', status: 'confirmed', visit, windowStart: '10:00', windowEnd: '11:00', plannedStopArrivalMin: 555, plannedArrivalMin: 590 },
    ]);
    expect(serviceWindowLabel(stopWindow(grouped))).toBe('9:00 AM–11:00 AM');
    expect(serviceWindowLabel({ windowStart: '07:00', windowEnd: '10:00', plannedArrivalMin: 7 * 60 + 54 })).toBe('7:00 AM–10:00 AM');
    expect(serviceWindowLabel({ windowStart: '09:00', windowEnd: '10:00', plannedArrivalMin: null })).toBe('9:00 AM–10:00 AM');
  });
});

describe('read-time same-driveway stop grouping (PR 1A, zero visit_id)', () => {
  const baseRow = (id, overrides = {}) => ({
    id,
    status: 'confirmed',
    customerId: 'cust-fibi',
    propertyId: 'prop-421',
    technicianId: 'tech-1',
    scheduledDate: '2026-12-04',
    windowStart: '06:00:00',
    windowEnd: '07:00:00',
    estimatedDuration: 60,
    ...overrides,
  });

  it('groups independent same-property visits at the same start time or <=120m apart into one stop card', () => {
    const stops = groupServicesIntoStops([
      baseRow('foam', { windowStart: '06:00:00', windowEnd: '07:00:00', estimatedDuration: 60 }),
      baseRow('bees', { windowStart: '06:00:00', windowEnd: '06:30:00', estimatedDuration: 30 }),
    ]);
    expect(stops).toHaveLength(1);
    expect(stops[0].isVisit).toBe(true);
    expect(stops[0].isDrivewayGroup).toBe(true);
    expect(stops[0].key).toBe('driveway:cust-fibi:prop-421:2026-12-04:360');
    expect(stops[0].services.map((s) => s.id)).toEqual(['foam', 'bees']);
    expect(stopSummaryLabel(stops[0])).toBe('2 services · ~90 min');

    const backToBack = groupServicesIntoStops([
      baseRow('pest', { windowStart: '13:00:00', windowEnd: '14:00:00' }),
      baseRow('lawn', { windowStart: '14:00:00', windowEnd: '15:00:00' }),
    ]);
    expect(backToBack).toHaveLength(1);
    expect(backToBack[0].key).toBe('driveway:cust-fibi:prop-421:2026-12-04:780');

    // Numeric clock sort ensures '8:00' precedes '10:00' (not lexicographical '10:00' < '8:00')
    const unpadded = groupServicesIntoStops([
      baseRow('late', { windowStart: '10:00' }),
      baseRow('early', { windowStart: '8:00' }),
    ]);
    expect(unpadded).toHaveLength(1);
    expect(unpadded[0].key).toBe('driveway:cust-fibi:prop-421:2026-12-04:480');
  });

  it('never groups different properties of the same customer (multi-home landlord) or NULL propertyId', () => {
    const multiHome = groupServicesIntoStops([
      baseRow('home-a', { propertyId: 'prop-421' }),
      baseRow('home-b', { propertyId: 'prop-999' }),
    ]);
    expect(multiHome).toHaveLength(2);
    expect(multiHome.every((s) => !s.isDrivewayGroup)).toBe(true);

    const nullProp = groupServicesIntoStops([
      baseRow('n1', { propertyId: null }),
      baseRow('n2', { propertyId: null }),
    ]);
    expect(nullProp).toHaveLength(2);
  });

  it('keeps >120m gaps separate and prevents transitive chaining across 4-hour spans', () => {
    const splitDay = groupServicesIntoStops([
      baseRow('morning', { windowStart: '08:00:00' }),
      baseRow('afternoon', { windowStart: '14:00:00' }),
    ]);
    expect(splitDay).toHaveLength(2);

    const threeChain = groupServicesIntoStops([
      baseRow('s1', { windowStart: '08:00:00' }),
      baseRow('s2', { windowStart: '10:00:00' }),
      baseRow('s3', { windowStart: '12:00:00' }),
    ]);
    expect(threeChain).toHaveLength(2);
    expect(threeChain[0].services.map((s) => s.id)).toEqual(['s1', 's2']);
    expect(threeChain[1].services.map((s) => s.id)).toEqual(['s3']);
  });
});

describe('findSelectedStop & resolveTrackingStop (late-arrival deep link & card actions)', () => {
  const row = (id, overrides = {}) => ({
    id,
    status: 'confirmed',
    customerId: 'cust-1',
    propertyId: 'prop-1',
    technicianId: 'tech-1',
    scheduledDate: '2026-12-18',
    windowStart: '09:00:00',
    windowEnd: '11:00:00',
    ...overrides,
  });
  const trackingNotice = (visitId, startAt = '2026-12-18T14:00:00.000Z') => ({
    id: `n-${visitId}`,
    type: 'follow_through_tracking',
    payload: { visit_id: visitId, stage: 1, promised_window: { start_at: startAt, end_at: '2026-12-18T16:00:00.000Z' } },
  });

  it('findSelectedStop resolves exact stop key and row:<id> inside grouped or driveway stops, never guessing on miss', () => {
    const stops = groupServicesIntoStops([
      row('single-1', { customerId: 'c-single', propertyId: 'p-single' }),
      row('grp-a', { visit: { id: 'visit-g1' } }),
      row('grp-b', { visit: { id: 'visit-g1' } }),
      row('drv-1', { customerId: 'c-drv', propertyId: 'p-drv', windowStart: '09:00:00' }),
      row('drv-2', { customerId: 'c-drv', propertyId: 'p-drv', windowStart: '10:00:00' }),
    ]);
    expect(findSelectedStop(stops, 'row:single-1')?.primary.id).toBe('single-1');
    expect(findSelectedStop(stops, 'visit:visit-g1')?.key).toBe('visit:visit-g1');
    expect(findSelectedStop(stops, 'row:grp-b')?.key).toBe('visit:visit-g1');
    expect(findSelectedStop(stops, 'row:drv-2')?.isDrivewayGroup).toBe(true);
    expect(findSelectedStop(stops, 'row:missing')).toBeNull();
  });

  it('resolveTrackingStop enforces day, live route, pending, status, hold, slot match, and exact driveway member', () => {
    const stops = groupServicesIntoStops([
      row('drv-1', { customerId: 'c-drv', propertyId: 'p-drv', windowStart: '09:00:00', status: 'on_site' }),
      row('drv-2', { customerId: 'c-drv', propertyId: 'p-drv', windowStart: '10:00:00', status: 'confirmed' }),
    ]);
    // Driveway group: drv-2 resolves to drv-2 itself (NOT stop.primary drv-1), even though drv-1 is on_site.
    const drvMatch = resolveTrackingStop(trackingNotice('drv-2', '2026-12-18T15:00:00.000Z'), { stops, todayET: '2026-12-18', routeLive: true });
    expect(drvMatch?.service.id).toBe('drv-2');
    expect(drvMatch?.canEnRoute).toBe(true);

    // Stale / guarded conditions return null.
    const singleStops = groupServicesIntoStops([row('s1')]);
    const n = trackingNotice('s1');
    expect(resolveTrackingStop(n, { stops: singleStops, todayET: '2026-12-19', routeLive: true })).toBeNull(); // off-day
    expect(resolveTrackingStop(n, { stops: singleStops, todayET: '2026-12-18', routeLive: false })).toBeNull(); // offline/error
    expect(resolveTrackingStop(n, { stops: singleStops, todayET: '2026-12-18', routeLive: true, pending: true })).toBeNull(); // action pending
    expect(resolveTrackingStop(n, { stops: groupServicesIntoStops([row('s1', { windowStart: '13:00:00' })]), todayET: '2026-12-18', routeLive: true })).toBeNull(); // slot moved
    expect(resolveTrackingStop(n, { stops: groupServicesIntoStops([row('s1', { status: 'completed' })]), todayET: '2026-12-18', routeLive: true })).toBeNull(); // terminal
    expect(resolveTrackingStop(n, { stops: groupServicesIntoStops([row('s1', { status: 'on_site' })]), todayET: '2026-12-18', routeLive: true })).toBeNull(); // arrived
    expect(resolveTrackingStop(n, { stops: groupServicesIntoStops([row('s1', { heldAt: '2026-12-18T12:00:00Z' })]), todayET: '2026-12-18', routeLive: true })).toBeNull(); // held

    // Already en_route: card actions stay available, En Route button hides.
    const enRouteMatch = resolveTrackingStop(n, { stops: groupServicesIntoStops([row('s1', { status: 'en_route' })]), todayET: '2026-12-18', routeLive: true });
    expect(enRouteMatch?.service.id).toBe('s1');
    expect(enRouteMatch?.canEnRoute).toBe(false);

    // Visit group where a sibling is already on_site: whole stop settled -> null.
    const visitGroup = groupServicesIntoStops([
      row('vg-1', { visit: { id: 'vg' }, status: 'confirmed' }),
      row('vg-2', { visit: { id: 'vg' }, status: 'on_site' }),
    ]);
    expect(resolveTrackingStop(trackingNotice('vg-1'), { stops: visitGroup, todayET: '2026-12-18', routeLive: true })).toBeNull();
  });

  it('quickMoveReasonForStop uses the 2-hour promised arrival deadline (start + 120), not duration-driven windowEnd', () => {
    const shortSvc = row('short-1', { windowStart: '09:00:00', windowEnd: '09:30:00', scheduledDate: '2026-12-18' });
    expect(quickMoveReasonForStop({ service: shortSvc, todayET: '2026-12-18', now: new Date('2026-12-18T15:00:00Z') })).toBeUndefined();
    expect(quickMoveReasonForStop({ service: shortSvc, todayET: '2026-12-18', now: new Date('2026-12-18T16:05:00Z') })).toBe('running_late');
    expect(quickMoveReasonForStop({ service: shortSvc, notice: trackingNotice('short-1'), todayET: '2026-12-18', now: new Date('2026-12-18T15:00:00Z') })).toBe('running_late');
  });

  it('blocks cached alerts when feedLive is false (pending refresh or read failure)', () => {
    const stops = groupServicesIntoStops([row('s1')]);
    const notices = [trackingNotice('s1')];
    const failed = resolveAlertVisitTarget('s1', { stops, notices, todayET: '2026-12-18', routeLive: true, feedLive: false, feedError: true });
    expect(failed.status).toBe('stale');
    expect(failed.reasonLabel).toMatch(/Could not verify live arrival alerts/i);
    const pending = resolveAlertVisitTarget('s1', { stops, notices, todayET: '2026-12-18', routeLive: true, feedLive: false, feedError: false });
    expect(pending.status).toBe('stale');
  });
});
