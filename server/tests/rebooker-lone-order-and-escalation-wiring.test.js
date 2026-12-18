jest.mock('../models/db', () => jest.fn());
jest.mock('../services/call-booking-catalog', () => ({
  ...jest.requireActual('../services/call-booking-catalog'),
  shiftCallFollowUpsForParentMove: jest.fn().mockResolvedValue(0),
  planCallFollowUpShift: jest.fn().mockResolvedValue([]),
}));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/tech-status', () => ({ clearTechCurrentJob: jest.fn().mockResolvedValue(null) }));
jest.mock('../sockets', () => ({ getIo: jest.fn(() => ({ to: jest.fn(() => ({ emit: jest.fn() })) })) }));
jest.mock('../services/scheduling/occupancy', () => ({
  ...jest.requireActual('../services/scheduling/occupancy'),
  findConflictingVisits: jest.fn().mockResolvedValue([]),
}));
jest.mock('../services/scheduling/day-stops', () => ({
  ...jest.requireActual('../services/scheduling/day-stops'),
  preloadServiceLocations: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../services/scheduling/arrival-route', () => ({
  ...jest.requireActual('../services/scheduling/arrival-route'),
  prepareArrivalCapacity: jest.fn(),
  verifyArrivalCapacity: jest.fn(),
  persistArrivalOrder: jest.fn(),
  placeMovedVisit: jest.fn(),
}));
jest.mock('../services/scheduling/lone-route-order', () => ({
  clearLoneSourceDayRouteOrder: jest.fn().mockResolvedValue(null),
}));
jest.mock('../services/scheduling/reschedule-escalation', () => ({
  recordAutoRescheduleEscalation: jest.fn().mockResolvedValue(false),
}));
jest.mock('../services/scheduling/visit-promise-chokepoint', () => ({
  ...jest.requireActual('../services/scheduling/visit-promise-chokepoint'),
  assertAutomatedVisitMovesAllowed: jest.fn().mockResolvedValue({ checked: true, changed: 1 }),
}));
jest.mock('../services/scheduling/blackout-dates', () => ({
  ...jest.requireActual('../services/scheduling/blackout-dates'),
  isBlackoutDate: jest.fn().mockResolvedValue(false),
  getBlackoutLayers: jest.fn().mockResolvedValue({ dates: new Set() }),
  getWeeklyDaysOff: jest.fn().mockResolvedValue(new Set()),
  lockClosureState: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../routes/booking', () => ({ _internals: { bookInsertionOffersLive: jest.fn() } }));
jest.mock('../services/scheduling/save-road-buy', () => ({
  buyRoadsBeforeSave: jest.fn().mockResolvedValue({ lookups: 0 }),
  buyRoadsForVisitSave: jest.fn().mockResolvedValue({ lookups: 0 }),
}));

const db = require('../models/db');
const SmartRebooker = require('../services/rebooker');
const { clearLoneSourceDayRouteOrder } = require('../services/scheduling/lone-route-order');
const { recordAutoRescheduleEscalation } = require('../services/scheduling/reschedule-escalation');
const { parseETDateTime, addETDays, etDateString } = require('../utils/datetime-et');

const dayOffset = (n) => etDateString(addETDays(parseETDateTime(`${etDateString()}T12:00`), n));
const BASE = dayOffset(10);
const TARGET = dayOffset(12);
const TECH = 'tech-1';
const TECH_2 = 'tech-2';

function updateResult(count) {
  const p = Promise.resolve(count);
  return {
    then: p.then.bind(p),
    catch: p.catch.bind(p),
    returning: jest.fn().mockResolvedValue(count ? [{ id: 'svc-1', technician_id: TECH }] : []),
  };
}

function chain(overrides = {}) {
  const builder = {};
  Object.assign(builder, {
    where: jest.fn(function where(arg) {
      if (typeof arg === 'function') arg.call(builder, builder);
      return builder;
    }),
    orWhere: jest.fn().mockReturnThis(),
    whereIn: jest.fn().mockReturnThis(),
    whereNot: jest.fn().mockReturnThis(),
    whereNotIn: jest.fn().mockReturnThis(),
    whereNull: jest.fn().mockReturnThis(),
    whereRaw: jest.fn().mockReturnThis(),
    orWhereRaw: jest.fn().mockReturnThis(),
    leftJoin: jest.fn().mockReturnThis(),
    select: jest.fn().mockReturnThis(),
    forShare: jest.fn().mockReturnThis(),
    forUpdate: jest.fn().mockReturnThis(),
    first: jest.fn().mockResolvedValue(undefined),
    update: jest.fn().mockImplementation(() => updateResult(1)),
    insert: jest.fn().mockResolvedValue(),
    count: jest.fn().mockReturnThis(),
    orderBy: jest.fn().mockReturnThis(),
    orderByRaw: jest.fn().mockReturnThis(),
  });
  return Object.assign(builder, overrides);
}

function service(overrides = {}) {
  return {
    id: 'svc-1',
    customer_id: 'cust-1',
    technician_id: TECH,
    visit_id: null,
    estimated_duration_minutes: 60,
    scheduled_date: BASE,
    window_start: '09:00:00',
    window_end: '10:00:00',
    status: 'confirmed',
    ...overrides,
  };
}

function wireMocks(svc) {
  const trxScheduled = chain({ update: jest.fn().mockImplementation(() => updateResult(1)) });
  const trx = jest.fn((table) => {
    if (table === 'property_preferences') return chain({ first: jest.fn().mockResolvedValue(null) });
    if (table === 'scheduled_services') return trxScheduled;
    if (['job_status_history', 'reschedule_log', 'series_moves'].includes(table)) return chain();
    if (table === 'technicians') {
      return chain({ first: jest.fn().mockResolvedValue({ id: TECH, name: 'Tech', employment_status: 'active', field_dispatchable: true }) });
    }
    if (table === 'technician_absences') return chain({ first: jest.fn().mockResolvedValue(undefined) });
    throw new Error(`Unexpected trx table ${table}`);
  });
  trx.raw = jest.fn((sql, bindings) => ({ sql, bindings }));
  db.transaction = jest.fn(async (callback) => callback(trx));
  db.fn = { now: jest.fn(() => 'NOW()') };
  const svcQuery = chain({ first: jest.fn().mockResolvedValue(svc) });
  db.mockImplementation((table) => {
    if (table === 'scheduled_services') return svcQuery;
    if (table === 'series_moves') return chain();
    throw new Error(`Unexpected db table ${table}`);
  });
  return { trx };
}

describe('rebooker wiring for clearLoneSourceDayRouteOrder and recordAutoRescheduleEscalation', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    db.raw = jest.fn((sql, bindings) => ({ sql, bindings }));
  });

  test('calls clearLoneSourceDayRouteOrder on date change and passes normalized dates to escalation', async () => {
    const { trx } = wireMocks(service());

    const result = await SmartRebooker.reschedule(
      'svc-1',
      TARGET,
      { start: '14:00', end: '16:00' },
      'auto_dispatch',
      'auto_dispatch',
      { suppressTechNotice: true, skipCallFollowUpShift: true, skipVisitSeam: true },
    );

    expect(result.success).toBe(true);
    expect(clearLoneSourceDayRouteOrder).toHaveBeenCalledTimes(1);
    expect(clearLoneSourceDayRouteOrder).toHaveBeenCalledWith(trx, { date: BASE, technicianId: TECH });
    expect(recordAutoRescheduleEscalation).toHaveBeenCalledTimes(1);
    expect(recordAutoRescheduleEscalation).toHaveBeenCalledWith(db, {
      serviceId: 'svc-1',
      customerId: 'cust-1',
      initiatedBy: 'auto_dispatch',
      originalDate: BASE,
      newDate: TARGET,
      originalWindow: '09:00:00-10:00:00',
    });
  });

  test('calls clearLoneSourceDayRouteOrder on same-day technician change', async () => {
    const { trx } = wireMocks(service());

    await SmartRebooker.reschedule(
      'svc-1',
      BASE,
      { start: '09:00', end: '10:00' },
      'admin',
      'admin',
      { technicianId: TECH_2, adminWindowRules: true, overlapAdvisory: true, suppressTechNotice: true, skipCallFollowUpShift: true, skipVisitSeam: true },
    );

    expect(clearLoneSourceDayRouteOrder).toHaveBeenCalledTimes(1);
    expect(clearLoneSourceDayRouteOrder).toHaveBeenCalledWith(trx, { date: BASE, technicianId: TECH });
  });

  test('skips clearLoneSourceDayRouteOrder on same-day same-technician window shift or unassigned visit', async () => {
    wireMocks(service());
    await SmartRebooker.reschedule(
      'svc-1',
      BASE,
      { start: '11:00', end: '12:00' },
      'admin',
      'admin',
      { adminWindowRules: true, overlapAdvisory: true, suppressTechNotice: true, skipCallFollowUpShift: true, skipVisitSeam: true },
    );
    expect(clearLoneSourceDayRouteOrder).not.toHaveBeenCalled();

    wireMocks(service({ technician_id: null }));
    await SmartRebooker.reschedule(
      'svc-1',
      TARGET,
      { start: '11:00', end: '12:00' },
      'admin',
      'admin',
      { adminWindowRules: true, overlapAdvisory: true, suppressTechNotice: true, skipCallFollowUpShift: true, skipVisitSeam: true },
    );
    expect(clearLoneSourceDayRouteOrder).not.toHaveBeenCalled();
  });
});
