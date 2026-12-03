jest.mock('../models/db', () => jest.fn());
// Moving PR B1: no move by default; one test sets a move-in date.
jest.mock('../services/customer-moves', () => ({ lockMoveForConversion: jest.fn(async () => null) }));
// The sweep hands the holds it deleted to the stuck-booking alert (estimate-stuck-alert.js).
jest.mock('../services/estimate-stuck-alert', () => ({ noteExpiredHolds: jest.fn(async () => 0) }));
jest.mock('../services/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));
jest.mock('../services/estimate-slot-availability', () => ({
  invalidateEstimate: jest.fn(),
  invalidateAllEstimates: jest.fn(),
  async resolveCatalogSlotProfile(estimate, options) { return this.resolveEstimateSlotProfile(estimate, options); },
  resolveEstimateSlotProfile: jest.fn(() => ({
    durationMinutes: 90,
    serviceLabel: '4x Pest Control + 9x Lawn Care',
    services: [
      { service: 'pest_control', visitsPerYear: 4 },
      { service: 'lawn_care', visitsPerYear: 9 },
    ],
  })),
  // Mirror the real exported business bounds — slot-reservation destructures
  // these at require time for its server-side slot policy. Customer-facing
  // day end is 18:00 since PR 2 (2026-09-23,
  // scheduling/customer-windows.js CUSTOMER_DAY_END_MINUTES).
  SLOT_DAY_START_MINUTES: 8 * 60,
  SLOT_DAY_END_MINUTES: 18 * 60,
  MAX_SLOT_HORIZON_DAYS: 90,
}));

const db = require('../models/db');
const estimateSlotAvailability = require('../services/estimate-slot-availability');
const slotReservation = require('../services/slot-reservation');
const reservationHoldMigration = require('../models/migrations/20260516000016_allow_scheduled_service_reservation_holds');
const { signSlotOffer, appendOfferToSlotId, CAPACITY_OFFER_POLICY } = require('../utils/slot-offer-token');

// Mint the exact slotId shape the generator returns — base id + `.exp.sig`
// (signCustomerFacingSlots). durationMinutes must match what reserveSlot
// resolves from the (mocked) service profile, since the HMAC binds it.
// Call under the test's fake timers so exp is anchored to the pinned clock.
function signedSlotId({ estimateId, date, hhmm, techId, durationMinutes = 90 }) {
  const base = `${date}_${hhmm.replace(':', '-')}_${techId || 'unassigned'}`;
  const [h, m] = hhmm.split(':').map(Number);
  const offer = signSlotOffer({
    surface: 'estimate',
    scopeId: String(estimateId),
    date,
    startMinutes: h * 60 + m,
    technicianId: techId || null,
    durationMinutes,
  });
  return appendOfferToSlotId(base, offer);
}

describe('slot reservation helpers', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    // reserveSlot/commitReservation now await
    // refreshCustomerBookingWindowConfig() (scheduling/customer-windows.js)
    // before anything else and fail closed (SLOT_UNAVAILABLE) if that read
    // has never succeeded (Codex push-audit P1 on #4663) — a default here
    // so every test's own db mock only needs to cover the tables it
    // actually cares about. Tests that install their own db.mockImplementation
    // fall through to whatever was set before them (e.g. via
    // db.getMockImplementation()) or use their own catch-all builder, both
    // of which resolve 'booking_config' harmlessly too.
    db.mockImplementation((table) => (
      table === 'booking_config' ? { first: jest.fn().mockResolvedValue(undefined) } : undefined
    ));
  });

  test('an admin-renamed catalog row never changes the visit CLASSIFICATION (codex r20 P1)', () => {
    const { classifierStableServiceType } = slotReservation._internals;
    // A WDO row renamed to wording without the classifier's family tokens
    // would tag the visit 'general' and skip WDO prep automation — keep the
    // canonical label when the rename changes classification.
    expect(classifierStableServiceType('Real Estate Report', 'WDO Inspection'))
      .toBe('WDO Inspection');
    // A rename that classifies the same is cosmetic — the linked row's name
    // stays the one source of truth for the label.
    expect(classifierStableServiceType('Complete WDO Inspection Service', 'WDO Inspection'))
      .toBe('Complete WDO Inspection Service');
    // When the canonical fallback classifies 'general', the link name can
    // only improve — adopt it.
    expect(classifierStableServiceType('Monthly Pest Control Service', 'Estimate service'))
      .toBe('Monthly Pest Control Service');
    // No canonical label at all → link name.
    expect(classifierStableServiceType('Lawn Dethatching Service', ''))
      .toBe('Lawn Dethatching Service');
  });

  test('a pest specialty catalog name replaces the generic one-time "Pest Control" label; renames still cannot downgrade classification', () => {
    const { classifierStableServiceType } = slotReservation._internals;
    for (const name of [
      'German Roach Cleanout Service',
      'Cockroach Treatment Service',
      'Bed Bug Treatment Service',
      'Flea Control Service',
      'Vehicle German Roach Treatment (2 Visits)',
    ]) {
      expect(classifierStableServiceType(name, 'Pest Control')).toBe(name);
    }
    // A renamed specialty row that dropped its family tokens classifies
    // 'general' — the generic label stays so classification cannot degrade.
    expect(classifierStableServiceType('Kitchen Cleanout', 'Pest Control')).toBe('Pest Control');
    expect(classifierStableServiceType('Bee / Wasp Nest Removal Service', 'Pest Control')).toBe('Pest Control');
    // The WDO r20 protection is unchanged.
    expect(classifierStableServiceType('Real Estate Report', 'WDO Inspection')).toBe('WDO Inspection');
    expect(classifierStableServiceType('Complete WDO Inspection Service', 'WDO Inspection'))
      .toBe('Complete WDO Inspection Service');
    // A specialty canonical is never swapped for a different specialty link.
    expect(classifierStableServiceType('Flea Control Service', 'Bed Bug Treatment Service'))
      .toBe('Bed Bug Treatment Service');
  });

  test('canonicalizes rodent trapping reservations to the trapping service type', () => {
    expect(slotReservation._internals.canonicalServiceTypeForProfile(
      { serviceMode: 'one_time', services: [] },
      'Rodent Trapping',
    )).toBe('Rodent Trapping Service');
  });

  test('one-time pest accepts are not stamped with a recurring cadence prefix', () => {
    // One-time profile carries empty services → visits unknown → would default
    // to the quarterly label. serviceMode one_time must collapse to the
    // one-time catalog row's name instead (exact catalog names since the
    // 2026-08-25 bridge fix — the bare forms matched no catalog row).
    expect(slotReservation._internals.canonicalServiceTypeForProfile(
      { serviceMode: 'one_time', services: [] },
      'Pest Control',
    )).toBe('Pest Control');
    // Already-mislabeled fallback ("Quarterly Pest Control") must NOT survive a
    // one-time canonicalization.
    expect(slotReservation._internals.canonicalServiceTypeForProfile(
      { serviceMode: 'one_time', services: [] },
      'Quarterly Pest Control',
    )).toBe('Pest Control');
    // Re-mislabel guard: a null profile at commit must still honor an explicit
    // one-time serviceMode rather than re-deriving the cadence from the
    // (possibly stale) fallback.
    expect(slotReservation._internals.canonicalServiceTypeForProfile(
      null,
      'Quarterly Pest Control',
      { serviceMode: 'one_time' },
    )).toBe('Pest Control');
  });

  // Shared builder factories for the reserveSlot transaction mocks. The txn
  // touches, in order: estimates (lock), technicians (active check),
  // service_zones (zone lock — the mock trx throws for it and the caught
  // error degrades to zone:unknown), then scheduled_services queries in
  // FIFO order via scheduledBuilders.
  function makeEstimateBuilder(row) {
    return {
      where: jest.fn().mockReturnThis(),
      select: jest.fn().mockReturnThis(),
      forUpdate: jest.fn().mockReturnThis(),
      first: jest.fn().mockResolvedValue(row),
    };
  }
  function makeAssignableTechnicianBuilder(row = { id: 'tech-1', employment_status: 'active', field_dispatchable: true }) {
    const b = { where: jest.fn(() => b), forShare: jest.fn(() => b), first: jest.fn().mockResolvedValue(row) };
    return b;
  }
  // Default row is assignable (technician-eligibility.js's JS-side check,
  // not a SQL filter, now decides this) — pass an explicit row (e.g. null)
  // to exercise an ineligible/unknown technician.
  function makeTechnicianBuilder(row = { id: 'tech-1', employment_status: 'active', field_dispatchable: true }) {
    return {
      where: jest.fn().mockReturnThis(),
      forShare: jest.fn().mockReturnThis(),
      first: jest.fn().mockResolvedValue(row),
    };
  }
  function makeLiveHoldsBuilder(rows = []) {
    return {
      where: jest.fn().mockReturnThis(),
      whereNull: jest.fn().mockReturnThis(),
      whereNotNull: jest.fn().mockReturnThis(),
      whereRaw: jest.fn().mockReturnThis(),
      forUpdate: jest.fn().mockReturnThis(),
      select: jest.fn().mockResolvedValue(rows),
    };
  }
  function makeConflictBuilder(result = null) {
    return {
      where: jest.fn().mockReturnThis(),
      modify: jest.fn(function (callback) {
        callback(this);
        return this;
      }),
      whereNotIn: jest.fn().mockReturnThis(),
      andWhereRaw: jest.fn().mockReturnThis(),
      andWhere: jest.fn(function (callback) {
        callback(this);
        return this;
      }),
      whereNull: jest.fn().mockReturnThis(),
      orWhereRaw: jest.fn().mockReturnThis(),
      first: jest.fn().mockResolvedValue(result),
    };
  }
  function makeInsertBuilder(returned) {
    return {
      insert: jest.fn().mockReturnThis(),
      returning: jest.fn().mockResolvedValue([returned]),
    };
  }
  // The GLOBAL tech-blind probe (shared scheduling/occupancy module) both
  // write paths now run under the date lock before committing. Chain shape
  // follows findConflictingVisits; rows resolve at orderBy (the chain tail).
  function makeGlobalProbeBuilder(rows = []) {
    const builder = {};
    Object.assign(builder, {
      where: jest.fn(function where(arg) {
        if (typeof arg === 'function') arg.call(builder, builder);
        return builder;
      }),
      whereNotIn: jest.fn().mockReturnThis(),
      whereRaw: jest.fn().mockReturnThis(),
      whereNull: jest.fn().mockReturnThis(),
      whereNotNull: jest.fn().mockReturnThis(),
      orWhereRaw: jest.fn().mockReturnThis(),
      orWhereNull: jest.fn().mockReturnThis(),
      orWhereNot: jest.fn().mockReturnThis(),
      select: jest.fn().mockReturnThis(),
      orderBy: jest.fn(() => Promise.resolve(rows)),
    });
    return builder;
  }
  function makeDeleteBuilder() {
    return {
      whereIn: jest.fn().mockReturnThis(),
      del: jest.fn().mockResolvedValue(1),
    };
  }
  // `zones`: the service_zones rows the hold's zone resolves from (default: none, so the read throws and the hold
  // degrades to zone:unknown).
  function makeTrx({ estimateBuilder, technicianBuilder, scheduledBuilders, zones = null }) {
    const trx = jest.fn((table) => {
      if (table === 'estimates') return estimateBuilder;
      if (table === 'technicians') return technicianBuilder;
      if (table === 'scheduled_services') return scheduledBuilders.shift();
      if (table === 'service_zones' && zones) return { select: jest.fn().mockResolvedValue(zones) };
      // reserveSlot's assignable-technician check now goes through
      // assertAssignableTechnician (technician-eligibility.js), which reads
      // technician_absences whenever a date is present — every reserveSlot
      // call has one. No tech is marked out in these fixtures.
      if (table === 'technician_absences') return { where: () => ({ whereNull: () => ({ first: async () => null }) }) };
      throw new Error(`unexpected table ${table}`);
    });
    trx.raw = jest.fn((sql) => ({ raw: sql }));
    // Real knex transactions carry this; assertAssignableTechnician's FOR
    // SHARE lock (technician-eligibility.js) is conditioned on it.
    trx.isTransaction = true;
    return trx;
  }

  test('reserveSlot writes service-profile duration and checks overlapping windows', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2027-05-01T15:00:00Z'));
    try {
      const estimateBuilder = makeEstimateBuilder({
        id: 'estimate-456',
        status: 'sent',
        service_interest: 'Generic estimate service',
      });
      const technicianBuilder = makeTechnicianBuilder();
      const liveHoldsBuilder = makeLiveHoldsBuilder([]);
      const conflictBuilder = makeConflictBuilder(null);
      const globalProbeBuilder = makeGlobalProbeBuilder([]);
      const insertBuilder = makeInsertBuilder({
        id: 'scheduled-123',
        reservation_expires_at: '2027-05-20T13:15:00.000Z',
      });
      const scheduledBuilders = [liveHoldsBuilder, conflictBuilder, globalProbeBuilder, insertBuilder];
      const trx = makeTrx({ estimateBuilder, technicianBuilder, scheduledBuilders });
      db.transaction = jest.fn(async (callback) => callback(trx));

      await expect(slotReservation.reserveSlot({
        estimateId: 'estimate-456',
        slotId: signedSlotId({ estimateId: 'estimate-456', date: '2027-05-20', hhmm: '09:00', techId: 'tech-1', durationMinutes: 90 }),
        selectedFrequency: 'quarterly',
      })).resolves.toEqual({
        scheduledServiceId: 'scheduled-123',
        expiresAt: '2027-05-20T13:15:00.000Z',
      });

      // Assignability (technician-eligibility.js assertAssignableTechnician),
      // not just the legacy flag — a JS-side eligibility check on the fetched
      // row, not a SQL filter, since Codex #4678 r1.
      expect(technicianBuilder.where).toHaveBeenCalledWith({ id: 'tech-1' });
      // ORDERING CONTRACT (services/scheduling/occupancy.js): rung 1
      // (date-occupancy) → rung 3 (tech) → rung 4 (zone). The hold row this
      // inserts is COUNTED by findConflictingVisits, so the estimate path is
      // a real occupancy writer; the tech + zone locks below it are not
      // enough on their own — the rebooker takes rungs 1+3 and NO zone lock,
      // so a hold for a different tech shared nothing with a concurrent move.
      expect(trx.raw.mock.calls
        .filter((c) => String(c[0]).includes('pg_advisory_xact_lock'))
        .map((c) => c[1])).toEqual([
        ['slot-reserve', 'occupancy:2027-05-20'],
        ['slot-reserve', 'tech-1:2027-05-20'],
        ['slot-reserve', 'zone:unknown:2027-05-20'],
      ]);
      expect(liveHoldsBuilder.where).toHaveBeenCalledWith({ source_estimate_id: 'estimate-456' });
      expect(conflictBuilder.where).toHaveBeenCalledWith({ scheduled_date: '2027-05-20' });
      expect(conflictBuilder.where).toHaveBeenCalledWith('technician_id', 'tech-1');
      expect(conflictBuilder.andWhereRaw).toHaveBeenCalledWith(
        expect.stringContaining('NULLIF(estimated_duration_minutes, 0)'),
        ['10:30:00', 60, '09:00:00'],
      );
      // GLOBAL probe under the date lock, after the narrow tech/zone fast
      // paths, before the hold insert: tech-blind (no technician predicate —
      // the builder's plain-string wheres carry only the date)...
      expect(globalProbeBuilder.where).toHaveBeenCalledWith('scheduled_date', '2027-05-20');
      expect(globalProbeBuilder.where).not.toHaveBeenCalledWith('technician_id', expect.anything());
      expect(globalProbeBuilder.whereRaw).toHaveBeenCalledWith(
        expect.stringContaining('NULLIF(estimated_duration_minutes, 0)'),
        ['10:30:00', 60, '09:00:00'],
      );
      // ...and against COMMITTED visits only (includeHolds:false) — a hold
      // over a committed visit is the offer→409 dead-end; hold-vs-hold stays
      // governed by the narrow checks above.
      expect(globalProbeBuilder.whereNotNull).toHaveBeenCalledWith('customer_id');
      expect(globalProbeBuilder.orWhereNull).toHaveBeenCalledWith('reservation_expires_at');
      // Rung 1 was granted before the probe read.
      const occupancyRawIdx = trx.raw.mock.calls.findIndex(
        (c) => Array.isArray(c[1]) && c[1][1] === 'occupancy:2027-05-20',
      );
      expect(trx.raw.mock.invocationCallOrder[occupancyRawIdx])
        .toBeLessThan(globalProbeBuilder.where.mock.invocationCallOrder[0]);
      // ...and before ANY row lock — the estimate FOR UPDATE included
      // (ORDERING CONTRACT row-lock rule). Grabbing the estimate row first
      // deadlocked against createSelfBooking: it holds rung 1 while its
      // insert's source_estimate_id FK waits on this estimate row.
      expect(trx.raw.mock.invocationCallOrder[occupancyRawIdx])
        .toBeLessThan(estimateBuilder.forUpdate.mock.invocationCallOrder[0]);
      expect(insertBuilder.insert).toHaveBeenCalledWith(expect.objectContaining({
        service_type: 'Quarterly Pest Control Service',
        notes: 'Accepted service mix: 4x Pest Control + 9x Lawn Care.',
        scheduled_date: '2027-05-20',
        window_start: '09:00:00',
        window_end: '10:30:00',
        estimated_duration_minutes: 90,
      }));
    } finally {
      jest.useRealTimers();
    }
  });

  // Owner rule B per truck (GATE_MULTI_TECH_CONFIRM, owner 2026-11-19): the estimate page's hold writes check the
  // truck under the date lock (zone-day-funnel.js truckMayTakeDate). A new hold checks the zone it stamps; a re-tap, an
  // extend and an accept check the hold's own stamp (holdKeepsSouthDay), the zone its list funneled.
  describe('owner rule B per truck at the estimate page\'s hold writes', () => {
    const funnel = require('../services/scheduling/zone-day-funnel');
    const { gates } = require('../config/feature-gates');
    const VENICE = { id: 'zone-ven', zone_name: 'Venice / North Port', cities: ['Venice', 'North Port'] };
    const SARASOTA = { id: 'zone-sar', zone_name: 'Sarasota / Lakewood Ranch', cities: ['Sarasota'] };
    const SLOT = { estimateId: 'estimate-456', date: '2027-05-20', hhmm: '09:00', techId: 'tech-1', durationMinutes: 90 };
    let spies = [];
    let funnelGate;
    let perTruckEnv;
    beforeEach(() => {
      funnelGate = gates.southZoneDayFunnel;
      gates.southZoneDayFunnel = true;
      perTruckEnv = process.env.GATE_MULTI_TECH_CONFIRM;
    });
    afterEach(() => {
      for (const spy of spies) spy.mockRestore();
      spies = [];
      jest.useRealTimers();
      gates.southZoneDayFunnel = funnelGate;
      if (perTruckEnv === undefined) delete process.env.GATE_MULTI_TECH_CONFIRM;
      else process.env.GATE_MULTI_TECH_CONFIRM = perTruckEnv;
    });

    // The far-south stop read (zone-day-funnel.js zoneStopDays) on the hold's own transaction.
    function makeStopReadBuilder(rows) {
      const b = {};
      for (const name of ['leftJoin', 'whereBetween', 'whereNotIn', 'whereNull', 'orWhereRaw']) b[name] = jest.fn(() => b);
      b.andWhere = jest.fn((callback) => { callback(b); return b; });
      b.select = jest.fn().mockResolvedValue(rows);
      return b;
    }

    // A new hold for a Venice estimate on tech-1, with the real check: `stopRows` are that day's far-south stops, or
    // null when the gate is off and nothing is read (a read would take the next builder and break the sequence).
    function reserveVeniceHold({ perTruck = true, stopRows = null, liveHolds = [] } = {}) {
      jest.useFakeTimers();
      jest.setSystemTime(new Date('2027-05-01T15:00:00Z'));
      if (perTruck) process.env.GATE_MULTI_TECH_CONFIRM = 'true';
      else delete process.env.GATE_MULTI_TECH_CONFIRM;
      const insertBuilder = makeInsertBuilder({ id: 'scheduled-123', reservation_expires_at: '2027-05-20T13:15:00.000Z' });
      const zoneConflict = { ...makeConflictBuilder(null), leftJoin: jest.fn().mockReturnThis() };
      const stopRead = stopRows ? makeStopReadBuilder(stopRows) : null;
      // The estimate's other live holds (a changed hour) are dropped after the far-south read.
      const dropped = { whereIn: jest.fn().mockReturnThis(), del: jest.fn().mockResolvedValue(liveHolds.length) };
      // Per truck the global probe is scoped to the slot's technician plus unassigned rows (occupancy.js applyTechScope).
      const globalProbe = makeGlobalProbeBuilder([]);
      globalProbe.orWhere = jest.fn(() => globalProbe);
      const trx = makeTrx({
        estimateBuilder: makeEstimateBuilder({ id: 'estimate-456', status: 'sent', service_interest: 'Generic estimate service', address: '1 Test Way, Venice, FL 34285' }),
        technicianBuilder: makeTechnicianBuilder(),
        scheduledBuilders: [makeLiveHoldsBuilder(liveHolds), ...(stopRead ? [stopRead] : []), ...(liveHolds.length ? [dropped] : []), makeConflictBuilder(null), zoneConflict, globalProbe, insertBuilder],
        zones: [VENICE],
      });
      db.transaction = jest.fn(async (callback) => callback(trx));
      const run = slotReservation.reserveSlot({ estimateId: 'estimate-456', slotId: signedSlotId(SLOT), selectedFrequency: 'quarterly' });
      return { run, insertBuilder, stopRead, trx, dropped };
    }
    const veniceStop = (technicianId) => ({ scheduled_date: '2027-05-20', zone: 'venice', service_city: null, customer_city: null, technician_id: technicianId });

    test('a new hold on another truck\'s far-south day: slot-taken, read under the date lock by the real clock, nothing inserted', async () => {
      const { run, insertBuilder, stopRead, trx } = reserveVeniceHold({ stopRows: [veniceStop('tech-2')] });
      await expect(run).rejects.toMatchObject({ code: 'SLOT_UNAVAILABLE', slotId: signedSlotId(SLOT) });
      expect(stopRead.whereBetween).toHaveBeenCalledWith('scheduled_services.scheduled_date', ['2027-05-20', '2027-05-20']);
      // The check's hold rule: a visit staff booked that keeps its old hold time counts, an unclaimed hold by the real clock.
      expect(stopRead.orWhereRaw).toHaveBeenCalledWith(expect.stringContaining('clock_timestamp()'));
      const occupancyLock = trx.raw.mock.calls.findIndex((c) => Array.isArray(c[1]) && c[1][1] === 'occupancy:2027-05-20');
      expect(trx.raw.mock.invocationCallOrder[occupancyLock]).toBeLessThan(stopRead.select.mock.invocationCallOrder[0]);
      expect(insertBuilder.insert).not.toHaveBeenCalled();
    });

    test.each([
      ['its own truck\'s far-south day', [veniceStop('tech-1')]],
      ['a day with an unassigned far-south stop', [veniceStop(null), veniceStop('tech-2')]],
      ['a day no truck goes south yet', []],
    ])('a new hold on %s: inserted with the zone it checked', async (_label, stopRows) => {
      const { run, insertBuilder, stopRead } = reserveVeniceHold({ stopRows });
      await expect(run).resolves.toMatchObject({ scheduledServiceId: 'scheduled-123' });
      expect(stopRead.select).toHaveBeenCalledTimes(1);
      expect(insertBuilder.insert).toHaveBeenCalledWith(expect.objectContaining({ zone: 'venice', technician_id: 'tech-1', scheduled_date: '2027-05-20' }));
    });

    // A customer changes the hour: the hold being replaced is its truck's only far-south stop on a day another truck
    // drives too. The list counted that hold when it offered the truck's other hours, so the check reads the day
    // before the hold is dropped (pre-push P1 on 69000b1ef3).
    const OWN_HOLD = {
      id: 'held-old', scheduled_date: '2027-05-20', window_start: '11:00:00', technician_id: 'tech-1',
      estimated_duration_minutes: 90, reservation_expires_at: '2027-05-20T13:05:00.000Z', zone: 'venice',
    };

    test('a changed hour on its own truck\'s day: the day is read before the replaced hold is dropped, then the new hold is written', async () => {
      const { run, insertBuilder, stopRead, dropped } = reserveVeniceHold({ liveHolds: [OWN_HOLD], stopRows: [veniceStop('tech-1'), veniceStop('tech-2')] });
      await expect(run).resolves.toMatchObject({ scheduledServiceId: 'scheduled-123' });
      expect(dropped.whereIn).toHaveBeenCalledWith('id', ['held-old']);
      expect(stopRead.select.mock.invocationCallOrder[0]).toBeLessThan(dropped.del.mock.invocationCallOrder[0]);
      expect(insertBuilder.insert).toHaveBeenCalledWith(expect.objectContaining({ zone: 'venice', technician_id: 'tech-1' }));
    });

    test('a changed hour onto another truck\'s far-south day: slot-taken, and the held time is not dropped', async () => {
      const { run, insertBuilder, dropped } = reserveVeniceHold({ liveHolds: [{ ...OWN_HOLD, scheduled_date: '2027-05-21' }], stopRows: [veniceStop('tech-2')] });
      await expect(run).rejects.toMatchObject({ code: 'SLOT_UNAVAILABLE', slotId: signedSlotId(SLOT) });
      expect(dropped.del).not.toHaveBeenCalled();
      expect(insertBuilder.insert).not.toHaveBeenCalled();
    });

    test('gate off (one truck): no far-south read, the hold inserts as before', async () => {
      const { run, insertBuilder } = reserveVeniceHold({ perTruck: false });
      await expect(run).resolves.toMatchObject({ scheduledServiceId: 'scheduled-123' });
      expect(insertBuilder.insert).toHaveBeenCalledWith(expect.objectContaining({ zone: 'venice' }));
    });

    // A re-tap of the same slot keeps the customer's hold (the refresh branch). It may have lapsed while another truck
    // took the day, so it is checked in its own stamp; refused, it is superseded like a clashing one (its delete commits
    // before the 409, and it no longer blocks its truck's hour).
    function retapHold({ verdict = true, zone = 'venice', refused = !verdict } = {}) {
      jest.useFakeTimers();
      jest.setSystemTime(new Date('2027-05-01T15:00:00Z'));
      const refreshBuilder = {
        where: jest.fn().mockReturnThis(),
        update: jest.fn().mockReturnThis(),
        returning: jest.fn().mockResolvedValue([{ id: 'held-1', reservation_expires_at: '2027-05-20T13:30:00.000Z' }]),
      };
      const deleteBuilder = {
        where: jest.fn().mockReturnThis(), whereNull: jest.fn().mockReturnThis(), whereNotNull: jest.fn().mockReturnThis(),
        del: jest.fn().mockResolvedValue(1),
      };
      const liveHold = {
        id: 'held-1', scheduled_date: '2027-05-20', window_start: '09:00:00', technician_id: 'tech-1',
        estimated_duration_minutes: 90, reservation_expires_at: '2027-05-20T13:05:00.000Z', zone,
      };
      const trx = makeTrx({
        estimateBuilder: makeEstimateBuilder({ id: 'estimate-456', status: 'sent', service_interest: 'Generic estimate service', address: '1 Test Way, Venice, FL 34285' }),
        technicianBuilder: makeTechnicianBuilder(),
        scheduledBuilders: [makeLiveHoldsBuilder([liveHold]), makeGlobalProbeBuilder([]), refused ? deleteBuilder : refreshBuilder],
        zones: [VENICE],
      });
      db.transaction = jest.fn(async (callback) => callback(trx));
      const mayTake = jest.fn(async () => verdict);
      spies = [jest.spyOn(funnel, 'perTruckLive').mockReturnValue(true), jest.spyOn(funnel, 'truckMayTakeDate').mockImplementation(mayTake)];
      const run = slotReservation.reserveSlot({ estimateId: 'estimate-456', slotId: signedSlotId(SLOT), selectedFrequency: 'quarterly' });
      return { run, refreshBuilder, deleteBuilder, trx, mayTake };
    }

    test('a re-tap on its own truck\'s day: checked in the hold\'s stamp and refreshed', async () => {
      const { run, refreshBuilder, trx, mayTake } = retapHold({ verdict: true });
      await expect(run).resolves.toMatchObject({ scheduledServiceId: 'held-1' });
      expect(mayTake).toHaveBeenCalledWith(trx, { estimateZone: VENICE, date: '2027-05-20', technicianId: 'tech-1' });
      expect(refreshBuilder.update).toHaveBeenCalledTimes(1);
      expect(refreshBuilder.update.mock.calls[0][0]).not.toHaveProperty('zone');
    });

    test('a re-tap on another truck\'s far-south day: slot-taken, and the hold is released, not refreshed', async () => {
      const { run, refreshBuilder, deleteBuilder } = retapHold({ verdict: false });
      await expect(run).rejects.toMatchObject({ code: 'SLOT_UNAVAILABLE', slotId: signedSlotId(SLOT) });
      expect(deleteBuilder.where).toHaveBeenCalledWith({ id: 'held-1' });
      expect(deleteBuilder.del).toHaveBeenCalledTimes(1);
      expect(refreshBuilder.update).not.toHaveBeenCalled();
    });

    test('a re-tap of a hold with no zone stamp is not checked: its list did not funnel it', async () => {
      const { run, refreshBuilder, mayTake } = retapHold({ verdict: false, zone: null, refused: false });
      await expect(run).resolves.toMatchObject({ scheduledServiceId: 'held-1' });
      expect(mayTake).not.toHaveBeenCalled();
      expect(refreshBuilder.update).toHaveBeenCalledTimes(1);
    });

    describe('holdKeepsSouthDay', () => {
      const { holdKeepsSouthDay } = slotReservation._internals;
      const ARGS = { stamp: 'venice', date: '2027-05-20', techId: 'tech-1' };
      const zonesConn = (zones) => jest.fn((table) => {
        if (table === 'service_zones') return { select: jest.fn().mockResolvedValue(zones) };
        throw new Error(`unexpected table ${table}`);
      });

      test.each([[false, false], [true, true]])('per truck, truckMayTakeDate %s: %s, in the zone row the stamp names', async (verdict, kept) => {
        const mayTake = jest.fn().mockResolvedValue(verdict);
        spies = [jest.spyOn(funnel, 'perTruckLive').mockReturnValue(true), jest.spyOn(funnel, 'truckMayTakeDate').mockImplementation(mayTake)];
        const conn = zonesConn([SARASOTA, VENICE]);
        await expect(holdKeepsSouthDay(conn, ARGS)).resolves.toBe(kept);
        expect(mayTake).toHaveBeenCalledWith(conn, { estimateZone: VENICE, date: '2027-05-20', technicianId: 'tech-1' });
      });

      test('no stamp, a stamp outside the far south, no technician, or either gate off: true, with nothing read and nothing asked', async () => {
        const mayTake = jest.fn().mockResolvedValue(false);
        const perTruck = jest.spyOn(funnel, 'perTruckLive').mockReturnValue(true);
        spies = [perTruck, jest.spyOn(funnel, 'truckMayTakeDate').mockImplementation(mayTake)];
        const conn = zonesConn([SARASOTA, VENICE]);
        for (const stamp of [null, '', 'sarasota', 'bradenton', 'sarasota_east', 'venice_north_port']) {
          await expect(holdKeepsSouthDay(conn, { ...ARGS, stamp })).resolves.toBe(true);
        }
        await expect(holdKeepsSouthDay(conn, { ...ARGS, techId: null })).resolves.toBe(true);
        gates.southZoneDayFunnel = false;
        await expect(holdKeepsSouthDay(conn, ARGS)).resolves.toBe(true);
        gates.southZoneDayFunnel = true;
        perTruck.mockReturnValue(false);
        await expect(holdKeepsSouthDay(conn, ARGS)).resolves.toBe(true);
        expect(conn).not.toHaveBeenCalled();
        expect(mayTake).not.toHaveBeenCalled();
      });

      // A far-south stamp whose zone row was renamed or removed while the hold was held (pre-push P1s on 26816ae947 to
      // 1caeec260d). The stop read still counts that hold as the far-south pool's stop (slugMatchesZone), so the check
      // always runs: in the funneled row with the stamp's slug, else in the whole pool that is left.
      describe('a far-south stamp whose zone row is gone', () => {
        const PC_EMPTY = { id: 'zone-pc', zone_name: 'Port Charlotte', cities: [] };
        const PC_FULL = { id: 'zone-pc', zone_name: 'Port Charlotte', cities: ['Port Charlotte', 'Punta Gorda'] };
        // A second row with the Venice slug (zoneSlugOf drops what follows the first '/'): the stamp cannot tell them apart.
        const VENICE_B = { id: 'zone-ven-b', zone_name: 'Venice / Englewood', cities: ['Englewood'] };
        // A zone row whose own slug is a legacy compound: isFunnelZone does not funnel it.
        const COMPOUND_ROW = { id: 'zone-x', zone_name: 'venice_north_port', cities: ['Venice'] };
        const stopConn = (stopRows, zones = [SARASOTA, VENICE]) => jest.fn((table) => {
          if (table === 'service_zones') return { select: jest.fn().mockResolvedValue(zones) };
          if (table === 'scheduled_services') return makeStopReadBuilder(stopRows);
          throw new Error(`unexpected table ${table}`);
        });
        const oldStampStop = (technicianId) => ({ ...veniceStop(technicianId), zone: 'port charlotte' });
        // A booked visit with no zone stamp: it counts by its customer's city.
        const cityStop = (technicianId, city) => ({ ...veniceStop(technicianId), zone: null, customer_city: city });

        test.each([
          ['a rival truck\'s Venice stop holds the day: refused', [SARASOTA, VENICE], [veniceStop('tech-2')], false],
          ['its own truck is on the day too (its hold, under the old stamp): kept', [SARASOTA, VENICE], [oldStampStop('tech-1'), veniceStop('tech-2')], true],
          ['no truck goes south that day: kept', [SARASOTA, VENICE], [], true],
          ['a rival truck\'s unstamped stop in a city of the pool that is left: refused', [SARASOTA, VENICE], [cityStop('tech-2', 'North Port')], false],
          ['a rival truck\'s unstamped stop in a city of no funneled row: kept', [SARASOTA, VENICE], [cityStop('tech-2', 'Sarasota')], true],
          ['no far-south row left, a rival truck\'s stamped stop holds the day: refused', [SARASOTA], [veniceStop('tech-2')], false],
          ['no far-south row left, its own truck is on the day too: kept', [SARASOTA], [veniceStop('tech-1'), veniceStop('tech-2')], true],
          ['an empty zone table, a rival truck\'s stamped stop: refused', [], [veniceStop('tech-2')], false],
        ])('the real check, %s', async (_label, zones, stopRows, kept) => {
          process.env.GATE_MULTI_TECH_CONFIRM = 'true';
          await expect(holdKeepsSouthDay(stopConn(stopRows, zones), { ...ARGS, stamp: 'port charlotte' })).resolves.toBe(kept);
        });

        // Two rows share the hold's slug (pre-push P1 on 6b533119b1): the check reads the cities of both, in either
        // row order, so a rival truck's unstamped stop in a city of either row holds the day.
        test.each([
          ['Englewood', [VENICE, VENICE_B]], ['Englewood', [VENICE_B, VENICE]], ['North Port', [VENICE, VENICE_B]], ['North Port', [VENICE_B, VENICE]],
        ])('the real check with two rows of one slug, a rival truck\'s unstamped %s stop: refused', async (city, zones) => {
          process.env.GATE_MULTI_TECH_CONFIRM = 'true';
          await expect(holdKeepsSouthDay(stopConn([cityStop('tech-2', city)], zones), ARGS)).resolves.toBe(false);
        });

        const { zoneOfHoldStamp } = funnel;

        test('zoneOfHoldStamp: several funneled rows with the stamp\'s slug give the cities of all of them, in either order', () => {
          for (const zones of [[VENICE, VENICE_B, PC_FULL], [PC_FULL, VENICE_B, VENICE]]) {
            const zone = zoneOfHoldStamp(zones, 'venice');
            expect(zone).toMatchObject({ id: null, zone_name: 'venice' });
            expect([...zone.cities].sort()).toEqual(['Englewood', 'North Port', 'Venice']);
          }
        });

        test('zoneOfHoldStamp: the one funneled row with the stamp\'s slug; else that slug with the cities of every funneled row left', () => {
          // Its own row, even with no cities and whatever the row order: the row its list funneled by.
          expect(zoneOfHoldStamp([VENICE, PC_EMPTY], 'port charlotte')).toBe(PC_EMPTY);
          expect(zoneOfHoldStamp([PC_FULL, SARASOTA, VENICE], ' Venice ')).toBe(VENICE);
          // The row is gone: the slug stands for the pool that is left (never a row that is not funneled).
          expect(zoneOfHoldStamp([SARASOTA, VENICE], 'port charlotte')).toEqual({ id: null, zone_name: 'port charlotte', cities: ['Venice', 'North Port'] });
          expect(zoneOfHoldStamp([PC_FULL, SARASOTA, COMPOUND_ROW], 'venice')).toEqual({ id: null, zone_name: 'venice', cities: ['Port Charlotte', 'Punta Gorda'] });
          // No funneled row left: the slug alone, with no cities.
          expect(zoneOfHoldStamp([SARASOTA], 'port charlotte')).toEqual({ id: null, zone_name: 'port charlotte', cities: [] });
          expect(zoneOfHoldStamp([], 'venice')).toEqual({ id: null, zone_name: 'venice', cities: [] });
        });

        // ONE classification for the lists, a new hold and a kept hold (pre-push P1 on 1caeec260d): a hold's stamp is
        // far-south exactly when isFunnelZone funnels the zone row reserveSlot took that stamp from. So a far-south
        // stamp is always checked, for every zone table, and any other stamp never is: a legacy compound too, whose
        // row the lists do not funnel and whose new hold was not checked either.
        const TABLES = [[], [SARASOTA], [SARASOTA, VENICE], [PC_EMPTY], [VENICE, PC_EMPTY], [PC_FULL, VENICE], [COMPOUND_ROW], [COMPOUND_ROW, VENICE], [VENICE_B, VENICE]];
        test.each([VENICE, PC_EMPTY, PC_FULL, SARASOTA, COMPOUND_ROW])('the stamp of zone row %j is checked exactly when the lists funnel that row', (row) => {
          const stamp = row.zone_name.split('/')[0].trim().toLowerCase();
          for (const zones of TABLES) {
            const zone = zoneOfHoldStamp(zones, stamp);
            expect(zone !== null).toBe(funnel.isFunnelZone(row));
            if (zone) expect(funnel.isFunnelZone(zone)).toBe(true);
          }
        });
        test.each(['sarasota', 'bradenton', 'sarasota_east', 'venice_north_port', 'port charlotte_murdock', 'lakewood_ranch', '', null, undefined])('a stamp that is not far-south (%j) names no zone', (stamp) => {
          for (const zones of TABLES) expect(zoneOfHoldStamp(zones, stamp)).toBeNull();
        });
      });
    });

    // An accept graduates the hold: checked in its stamp under the accept's date lock, lapsed or live (a live hold
    // passes on its own row), before the technician check; refused, the customer re-picks (slot-taken).
    function commitHold({ zone = 'venice', lapsed = true, verdict = true } = {}) {
      // A fixed clock, as the reserve and re-tap fixtures use: the held date must stay outside the booking notice
      // window, which commitReservation checks before the far-south check.
      jest.useFakeTimers();
      jest.setSystemTime(new Date('2027-05-01T15:00:00Z'));
      const mayTake = jest.fn().mockResolvedValue(verdict);
      spies = [jest.spyOn(funnel, 'perTruckLive').mockReturnValue(true), jest.spyOn(funnel, 'truckMayTakeDate').mockImplementation(mayTake)];
      const chainOf = (first) => {
        const b = { first: jest.fn().mockResolvedValue(first) };
        for (const name of ['where', 'whereNot', 'whereNull', 'whereNotNull', 'whereNotIn', 'andWhereRaw', 'orWhereRaw', 'select', 'forUpdate']) b[name] = jest.fn().mockReturnValue(b);
        b.modify = jest.fn((callback) => { callback(b); return b; });
        b.andWhere = jest.fn((callback) => { callback(b); return b; });
        return b;
      };
      const held = chainOf({
        id: 'scheduled-123', source_estimate_id: 'estimate-456', scheduled_date: '2027-05-20', window_start: '09:00:00',
        window_end: '10:00:00', technician_id: 'tech-1', reservation_expires_at: '2027-05-20T13:15:00.000Z', zone, _lapsed: lapsed,
      });
      const updateBuilder = { where: jest.fn().mockReturnThis(), update: jest.fn().mockReturnThis(), returning: jest.fn().mockResolvedValue([{ id: 'scheduled-123' }]) };
      // The date probe, the held row, the rival live-hold read (a lapsed hold only), the technician's window probe, the
      // global probe, the write.
      const scheduledBuilders = [chainOf({ scheduled_date: '2027-05-20' }), held, ...(lapsed ? [chainOf(null)] : []), chainOf(null), makeGlobalProbeBuilder([]), updateBuilder];
      const technicians = makeAssignableTechnicianBuilder();
      const trx = jest.fn((table) => {
        if (table === 'scheduled_services') return scheduledBuilders.shift();
        if (table === 'service_zones') return { select: jest.fn().mockResolvedValue([SARASOTA, VENICE]) };
        if (table === 'technicians') return technicians;
        if (table === 'technician_absences') return { where: () => ({ whereNull: () => ({ first: async () => null }) }) };
        throw new Error(`unexpected table ${table}`);
      });
      trx.raw = jest.fn((sql) => ({ raw: sql }));
      const run = slotReservation.commitReservation({
        scheduledServiceId: 'scheduled-123', customerId: 'customer-1',
        estimate: { id: 'estimate-456', address: '1 Test Way, Venice, FL 34285', service_interest: 'Pest Control' }, trx,
      });
      return { run, trx, mayTake, updateBuilder, technicians };
    }

    test.each([['lapsed', true], ['live', false]])('an accept of a %s hold on its own truck\'s day: checked in its stamp, then graduated', async (_label, lapsed) => {
      const { run, trx, mayTake, updateBuilder, technicians } = commitHold({ lapsed });
      await expect(run).resolves.toMatchObject({ id: 'scheduled-123' });
      expect(mayTake).toHaveBeenCalledWith(trx, { estimateZone: VENICE, date: '2027-05-20', technicianId: 'tech-1' });
      expect(mayTake.mock.invocationCallOrder[0]).toBeLessThan(technicians.where.mock.invocationCallOrder[0]);
      const [written] = updateBuilder.update.mock.calls[0];
      expect(written).toMatchObject({ customer_id: 'customer-1', reservation_expires_at: null });
      expect(written).not.toHaveProperty('zone');
    });

    test('an accept on another truck\'s far-south day: slot-taken with the hold\'s slot, nothing written', async () => {
      const { run, updateBuilder, technicians } = commitHold({ verdict: false });
      await expect(run).rejects.toMatchObject({ code: 'SLOT_UNAVAILABLE', slotId: '2027-05-20_09-00_tech-1' });
      expect(technicians.where).not.toHaveBeenCalled();
      expect(updateBuilder.update).not.toHaveBeenCalled();
    });

    test('an accept of a hold with no zone stamp is not checked: its list did not funnel it', async () => {
      const { run, mayTake, updateBuilder } = commitHold({ zone: null, verdict: false });
      await expect(run).resolves.toMatchObject({ id: 'scheduled-123' });
      expect(mayTake).not.toHaveBeenCalled();
      expect(updateBuilder.update).toHaveBeenCalledTimes(1);
    });
  });

  test('reserveSlot refuses a new-home estimate\'s slot before the move-in date, read under a lock in the hold transaction (moving PR B1)', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2027-05-01T15:00:00Z'));
    const { lockMoveForConversion } = require('../services/customer-moves');
    try {
      const estimateBuilder = makeEstimateBuilder({ id: 'estimate-456', status: 'sent', service_interest: 'Generic estimate service', estimate_data: JSON.stringify({ move: { moveId: 'move-1' } }) });
      const insertBuilder = makeInsertBuilder({ id: 'scheduled-123', reservation_expires_at: '2027-05-20T13:15:00.000Z' });
      const trx = makeTrx({ estimateBuilder, technicianBuilder: makeTechnicianBuilder(), scheduledBuilders: [makeLiveHoldsBuilder([]), makeConflictBuilder(null), makeGlobalProbeBuilder([]), insertBuilder] });
      db.transaction = jest.fn(async (callback) => callback(trx));
      const reserve = () => slotReservation.reserveSlot({
        estimateId: 'estimate-456',
        slotId: signedSlotId({ estimateId: 'estimate-456', date: '2027-05-20', hhmm: '09:00', techId: 'tech-1', durationMinutes: 90 }),
        selectedFrequency: 'quarterly',
      });
      lockMoveForConversion.mockResolvedValueOnce({ id: 'move-1', move_in_date: '2027-05-21' });
      await expect(reserve()).rejects.toMatchObject({ code: 'SLOT_UNAVAILABLE', message: 'slot is before the move-in date' });
      expect(lockMoveForConversion).toHaveBeenCalledWith(trx, { move: { moveId: 'move-1' } });
      // A move that no longer stands behind the estimate (judged whatever the gate): the generic not-found.
      lockMoveForConversion.mockRejectedValueOnce(Object.assign(new Error('stale'), { code: 'MOVE_ESTIMATE_STALE' }));
      await expect(reserve()).rejects.toMatchObject({ code: 'ESTIMATE_NOT_FOUND' });
      expect(insertBuilder.insert).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  test('reserveSlot refuses a plan offer estimate\'s slot before its first visit date, from the estimate data alone, and books on the date (owner 2026-11-19)', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2027-05-01T15:00:00Z'));
    const { lockMoveForConversion } = require('../services/customer-moves');
    lockMoveForConversion.mockClear();
    try {
      const offerData = (firstVisitFrom) => JSON.stringify({ planStart: { offer: { jobId: 'job-1', endsAt: '2027-05-30T12:00:00.000Z', firstVisitFrom } } });
      const reserveWith = (firstVisitFrom) => {
        const estimateBuilder = makeEstimateBuilder({ id: 'estimate-456', status: 'sent', service_interest: 'Generic estimate service', estimate_data: offerData(firstVisitFrom) });
        const insertBuilder = makeInsertBuilder({ id: 'scheduled-123', reservation_expires_at: '2027-05-20T13:15:00.000Z' });
        const trx = makeTrx({ estimateBuilder, technicianBuilder: makeTechnicianBuilder(), scheduledBuilders: [makeLiveHoldsBuilder([]), makeConflictBuilder(null), makeGlobalProbeBuilder([]), insertBuilder] });
        db.transaction = jest.fn(async (callback) => callback(trx));
        return {
          insertBuilder,
          run: slotReservation.reserveSlot({
            estimateId: 'estimate-456',
            slotId: signedSlotId({ estimateId: 'estimate-456', date: '2027-05-20', hhmm: '09:00', techId: 'tech-1', durationMinutes: 90 }),
            selectedFrequency: 'quarterly',
          }),
        };
      };
      const early = reserveWith('2027-05-21');
      await expect(early.run).rejects.toMatchObject({ code: 'SLOT_UNAVAILABLE', message: "slot is before the offer's first visit date" });
      expect(early.insertBuilder.insert).not.toHaveBeenCalled();
      // The date itself is bookable, and no move is ever read for an offer estimate.
      const onTheDate = reserveWith('2027-05-20');
      await expect(onTheDate.run).resolves.toBeTruthy();
      expect(onTheDate.insertBuilder.insert).toHaveBeenCalled();
      expect(lockMoveForConversion).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  test('reserveSlot refuses an archived row on the LOCKED read, whatever its source — generic not-found, no hold minted (GATE_PORTAL_PLAN_START pre-push P1)', async () => {
    // The plan-start and plan-restart mints archive the quote they replace and release its holds; a
    // reserve that passed the route's archived check and waited on this row lock must not re-create one.
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2027-05-01T15:00:00Z'));
    try {
      const estimateBuilder = makeEstimateBuilder({
        id: 'estimate-456', status: 'sent', source: 'plan_start', service_interest: 'Generic estimate service',
        archived_at: '2027-05-01T14:59:00Z',
      });
      const insertBuilder = makeInsertBuilder({ id: 'scheduled-123', reservation_expires_at: '2027-05-20T13:15:00.000Z' });
      const trx = makeTrx({ estimateBuilder, technicianBuilder: makeTechnicianBuilder(), scheduledBuilders: [makeLiveHoldsBuilder([]), makeConflictBuilder(null), makeGlobalProbeBuilder([]), insertBuilder] });
      db.transaction = jest.fn(async (callback) => callback(trx));
      await expect(slotReservation.reserveSlot({
        estimateId: 'estimate-456',
        slotId: signedSlotId({ estimateId: 'estimate-456', date: '2027-05-20', hhmm: '09:00', techId: 'tech-1', durationMinutes: 90 }),
        selectedFrequency: 'quarterly',
      })).rejects.toMatchObject({ code: 'ESTIMATE_NOT_FOUND' });
      expect(insertBuilder.insert).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  test('reserveSlot refuses a row under a clarify re-price hold on the LOCKED read — generic not-found, no hold minted (codex r11 P0 on #3804)', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2027-05-01T15:00:00Z'));
    try {
      const held = JSON.stringify({ estimatorEngine: { callLogId: 'call-1', reprice_pending_at: '2027-05-01T14:59:00Z', reprice_attempt: 'att-1' } });
      const estimateBuilder = makeEstimateBuilder({ id: 'estimate-456', status: 'sent', service_interest: 'Generic estimate service', estimate_data: held });
      const technicianBuilder = makeTechnicianBuilder();
      const insertBuilder = makeInsertBuilder({ id: 'scheduled-123', reservation_expires_at: '2027-05-20T13:15:00.000Z' });
      const scheduledBuilders = [makeLiveHoldsBuilder([]), makeConflictBuilder(null), makeGlobalProbeBuilder([]), insertBuilder];
      const trx = makeTrx({ estimateBuilder, technicianBuilder, scheduledBuilders });
      db.transaction = jest.fn(async (callback) => callback(trx));
      await expect(slotReservation.reserveSlot({
        estimateId: 'estimate-456',
        slotId: signedSlotId({ estimateId: 'estimate-456', date: '2027-05-20', hhmm: '09:00', techId: 'tech-1', durationMinutes: 90 }),
        selectedFrequency: 'quarterly',
      })).rejects.toMatchObject({ code: 'ESTIMATE_NOT_FOUND' });
      expect(insertBuilder.insert).not.toHaveBeenCalled();
      // A linkage marker takes the same door (the shared verdict).
      const invalidated = JSON.stringify({ estimatorEngine: { invalidation_pending_at: '2027-05-01T14:59:00Z' } });
      const estimateBuilder2 = makeEstimateBuilder({ id: 'estimate-456', status: 'sent', service_interest: 'Generic estimate service', estimate_data: invalidated });
      const trx2 = makeTrx({ estimateBuilder: estimateBuilder2, technicianBuilder, scheduledBuilders: [makeLiveHoldsBuilder([]), makeConflictBuilder(null), makeGlobalProbeBuilder([]), makeInsertBuilder({ id: 'x' })] });
      db.transaction = jest.fn(async (callback) => callback(trx2));
      await expect(slotReservation.reserveSlot({
        estimateId: 'estimate-456',
        slotId: signedSlotId({ estimateId: 'estimate-456', date: '2027-05-20', hhmm: '09:00', techId: 'tech-1', durationMinutes: 90 }),
        selectedFrequency: 'quarterly',
      })).rejects.toMatchObject({ code: 'ESTIMATE_NOT_FOUND' });
    } finally {
      jest.useRealTimers();
    }
  });

  test('reserveSlot runs the caller\'s revalidateEstimate on the LOCKED row before any hold: a refusal throws ESTIMATE_NO_BOOKING with the route\'s response and mints nothing; null lets it through (B18 park)', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2027-05-01T15:00:00Z'));
    try {
      const build = () => {
        const estimateBuilder = makeEstimateBuilder({ id: 'estimate-456', status: 'sent', service_interest: 'Generic estimate service', customer_id: null, customer_phone: '(941) 555-0123' });
        const insertBuilder = makeInsertBuilder({ id: 'scheduled-123', reservation_expires_at: '2027-05-20T13:15:00.000Z' });
        const scheduledBuilders = [makeLiveHoldsBuilder([]), makeConflictBuilder(null), makeGlobalProbeBuilder([]), insertBuilder];
        const trx = makeTrx({ estimateBuilder, technicianBuilder: makeTechnicianBuilder(), scheduledBuilders });
        db.transaction = jest.fn(async (callback) => callback(trx));
        return { insertBuilder, estimateBuilder, trx };
      };
      const slotId = signedSlotId({ estimateId: 'estimate-456', date: '2027-05-20', hhmm: '09:00', techId: 'tech-1', durationMinutes: 90 });
      const refusal = { status: 409, body: { code: 'ACCEPT_NEEDS_OFFICE_REVIEW', reviewBeforeBooking: true, reason: 'contact_review' } };

      // The estimate turned contradictory after the route's read: the refusal rides the callback.
      const refused = build();
      const revalidate = jest.fn(async () => refusal);
      await expect(slotReservation.reserveSlot({ estimateId: 'estimate-456', slotId, selectedFrequency: 'quarterly', revalidateEstimate: revalidate }))
        .rejects.toMatchObject({ code: 'ESTIMATE_NO_BOOKING', response: refusal });
      expect(refused.insertBuilder.insert).not.toHaveBeenCalled();
      // It was handed the LOCKED row (the one this transaction read FOR UPDATE), before the insert.
      // ...plus the reservation TRANSACTION as the second argument, for reads that must be locked with it.
      // ...and the selected slot's day as the third (the add-on yearly limits are judged on the day the visit would happen).
      expect(revalidate).toHaveBeenCalledWith(expect.objectContaining({ id: 'estimate-456', customer_phone: '(941) 555-0123' }), expect.anything(), { date: '2027-05-20' });
      expect(revalidate.mock.calls[0][1]).toBe(refused.trx);
      expect(refused.estimateBuilder.forUpdate).toHaveBeenCalled();

      // A null verdict (and an absent callback, every other caller) reserves exactly as before.
      const allowed = build();
      await expect(slotReservation.reserveSlot({ estimateId: 'estimate-456', slotId, selectedFrequency: 'quarterly', revalidateEstimate: async () => null }))
        .resolves.toEqual({ scheduledServiceId: 'scheduled-123', expiresAt: '2027-05-20T13:15:00.000Z' });
      expect(allowed.insertBuilder.insert).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  test('reserveSlot labels a one-time pest accept "Pest Control" and pins is_recurring=false', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2027-05-01T15:00:00Z'));
    try {
      // One-time profile: empty services, so the cadence is unknown — the old
      // behavior defaulted the pest label to "Quarterly Pest Control".
      estimateSlotAvailability.resolveEstimateSlotProfile.mockReturnValueOnce({
        serviceMode: 'one_time',
        serviceLabel: 'Pest Control',
        durationMinutes: 60,
        services: [],
      });
      const estimateBuilder = makeEstimateBuilder({
        id: 'estimate-789',
        status: 'sent',
        service_interest: 'Pest Control',
      });
      const technicianBuilder = makeTechnicianBuilder();
      const insertBuilder = makeInsertBuilder({
        id: 'scheduled-789',
        reservation_expires_at: '2027-05-20T13:15:00.000Z',
      });
      const scheduledBuilders = [makeLiveHoldsBuilder([]), makeConflictBuilder(null), makeGlobalProbeBuilder([]), insertBuilder];
      const trx = makeTrx({ estimateBuilder, technicianBuilder, scheduledBuilders });
      db.transaction = jest.fn(async (callback) => callback(trx));

      await slotReservation.reserveSlot({
        estimateId: 'estimate-789',
        slotId: signedSlotId({ estimateId: 'estimate-789', date: '2027-05-20', hhmm: '09:00', techId: 'tech-1', durationMinutes: 60 }),
        serviceMode: 'one_time',
      });

      expect(insertBuilder.insert).toHaveBeenCalledWith(expect.objectContaining({
        service_type: 'Pest Control',
        is_recurring: false,
      }));
    } finally {
      jest.useRealTimers();
    }
  });

  test('reserveSlot stamps the catalog specialty name on a one-time german roach accept (not the generic "Pest Control")', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2027-05-01T15:00:00Z'));
    try {
      estimateSlotAvailability.resolveEstimateSlotProfile.mockReturnValueOnce({
        serviceMode: 'one_time',
        serviceLabel: 'German Roach Cleanout Service',
        durationMinutes: 60,
        services: [{ service: 'pest_control', engineKey: 'german_roach', durationMinutes: 60 }],
      });
      const estimateBuilder = makeEstimateBuilder({
        id: 'estimate-790',
        status: 'sent',
        service_interest: 'Pest Control',
      });
      const technicianBuilder = makeTechnicianBuilder();
      const insertBuilder = makeInsertBuilder({
        id: 'scheduled-790',
        reservation_expires_at: '2027-05-20T13:15:00.000Z',
      });
      const scheduledBuilders = [makeLiveHoldsBuilder([]), makeConflictBuilder(null), makeGlobalProbeBuilder([]), insertBuilder];
      const trx = makeTrx({ estimateBuilder, technicianBuilder, scheduledBuilders });
      // Catalog lookup: engine-key containment resolves exactly one row.
      const servicesBuilder = {
        whereRaw: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        limit: jest.fn().mockReturnThis(),
        select: jest.fn().mockResolvedValue([
          { id: 'svc-german-roach', name: 'German Roach Cleanout Service', service_key: 'german_roach' },
        ]),
      };
      // The same savepoint hook also serves the occupancy raw read (no
      // interview conflicts here) — give the savepoint both shapes.
      const savepoint = Object.assign(() => servicesBuilder, { raw: jest.fn().mockResolvedValue({ rows: [] }) });
      trx.transaction = jest.fn(async (callback) => callback(savepoint));
      db.transaction = jest.fn(async (callback) => callback(trx));

      await slotReservation.reserveSlot({
        estimateId: 'estimate-790',
        slotId: signedSlotId({ estimateId: 'estimate-790', date: '2027-05-20', hhmm: '09:00', techId: 'tech-1', durationMinutes: 60 }),
        serviceMode: 'one_time',
      });

      expect(insertBuilder.insert).toHaveBeenCalledWith(expect.objectContaining({
        service_id: 'svc-german-roach',
        service_type: 'German Roach Cleanout Service',
        is_recurring: false,
      }));
    } finally {
      jest.useRealTimers();
    }
  });

  test('commitReservation refuses to graduate a hold whose technician was offboarded since the reserve (SLOT_UNAVAILABLE, no write)', async () => {
    const dateProbeBuilder = {
      where: jest.fn().mockReturnThis(),
      first: jest.fn().mockResolvedValue({ scheduled_date: '2027-05-20' }),
    };
    const reservationBuilder = {
      where: jest.fn().mockReturnThis(),
      select: jest.fn().mockReturnThis(),
      forUpdate: jest.fn().mockReturnThis(),
      first: jest.fn().mockResolvedValue({
        id: 'scheduled-123',
        source_estimate_id: 'estimate-456',
        scheduled_date: '2027-05-20',
        window_start: '09:00:00',
        window_end: '10:00:00',
        technician_id: 'tech-1',
        reservation_expires_at: '2027-05-20T13:15:00.000Z',
      }),
    };
    const updateBuilder = { where: jest.fn().mockReturnThis(), update: jest.fn().mockReturnThis(), returning: jest.fn() };
    const scheduledBuilders = [dateProbeBuilder, reservationBuilder, updateBuilder];
    const techBuilder = makeAssignableTechnicianBuilder({ id: 'tech-1', name: 'Tech One', employment_status: 'inactive', field_dispatchable: true });
    const trx = jest.fn((table) => {
      if (table === 'scheduled_services') return scheduledBuilders.shift();
      if (table === 'technicians') return techBuilder;
      if (table === 'technician_absences') return { where: () => ({ whereNull: () => ({ first: async () => null }) }) };
      throw new Error(`unexpected table ${table}`);
    });
    trx.raw = jest.fn((sql) => ({ raw: sql }));
    trx.isTransaction = true; // real knex transactions carry this; the assert locks only on a trx

    await expect(slotReservation.commitReservation({
      scheduledServiceId: 'scheduled-123',
      customerId: 'customer-1',
      paymentMethodPreference: 'card_on_file',
      estimatedPrice: 219.6,
      estimate: { id: 'estimate-456', service_interest: 'Pest Control' },
      trx,
    })).rejects.toMatchObject({ code: 'SLOT_UNAVAILABLE', slotId: '2027-05-20_09-00_tech-1' });
    // Locked on the writing trx so the offboarding cannot commit underneath.
    expect(techBuilder.forShare).toHaveBeenCalled();
    expect(updateBuilder.update).not.toHaveBeenCalled();
  });

  describe('commitReservation — self-serve notice window (owner ruling 2026-09-23)', () => {
    function wire({ reservationExpiresAt, customerId = null }) {
      const dateProbeBuilder = { where: jest.fn().mockReturnThis(), first: jest.fn().mockResolvedValue({ scheduled_date: '2027-05-20' }) };
      const reservationBuilder = {
        where: jest.fn().mockReturnThis(), select: jest.fn().mockReturnThis(), forUpdate: jest.fn().mockReturnThis(),
        first: jest.fn().mockResolvedValue({
          id: 'scheduled-123', source_estimate_id: 'estimate-456', scheduled_date: '2027-05-20',
          window_start: '09:00:00', window_end: '10:00:00', technician_id: 'tech-1',
          reservation_expires_at: reservationExpiresAt, customer_id: customerId,
        }),
      };
      const updateBuilder = { where: jest.fn().mockReturnThis(), update: jest.fn().mockReturnThis(), returning: jest.fn() };
      const scheduledBuilders = [dateProbeBuilder, reservationBuilder, updateBuilder];
      const techBuilder = makeAssignableTechnicianBuilder({ id: 'tech-1', name: 'Tech One', employment_status: 'active', field_dispatchable: true });
      const trx = jest.fn((table) => {
        if (table === 'scheduled_services') return scheduledBuilders.shift();
        if (table === 'technicians') return techBuilder;
        throw new Error(`unexpected table ${table}`);
      });
      trx.raw = jest.fn((sql) => ({ raw: sql }));
      trx.isTransaction = true;
      return { trx, updateBuilder };
    }

    test('a live hold whose start slid inside the window during checkout is refused SLOT_UNAVAILABLE, nothing written', async () => {
      jest.useFakeTimers();
      // 2027-05-19 15:00Z = 11:00 ET — the 09:00 ET start on 05-20 is 22 h away.
      jest.setSystemTime(new Date('2027-05-19T15:00:00Z'));
      try {
        const { trx, updateBuilder } = wire({ reservationExpiresAt: '2027-05-19T15:15:00.000Z' });
        await expect(slotReservation.commitReservation({
          scheduledServiceId: 'scheduled-123', customerId: 'customer-1', paymentMethodPreference: 'card_on_file',
          estimatedPrice: 219.6, estimate: { id: 'estimate-456', service_interest: 'Pest Control' }, trx,
        })).rejects.toMatchObject({ code: 'SLOT_UNAVAILABLE', message: expect.stringMatching(/notice window/) });
        expect(updateBuilder.update).not.toHaveBeenCalled();
      } finally { jest.useRealTimers(); }
    });

    test('a new-home estimate\'s hold the move-in date has moved past is refused SLOT_UNAVAILABLE on the locked move (moving PR B1)', async () => {
      jest.useFakeTimers();
      jest.setSystemTime(new Date('2027-05-10T15:00:00Z'));
      const { lockMoveForConversion } = require('../services/customer-moves');
      try {
        const { trx, updateBuilder } = wire({ reservationExpiresAt: '2027-05-10T15:15:00.000Z' });
        lockMoveForConversion.mockResolvedValueOnce({ id: 'move-1', move_in_date: '2027-05-21' });
        await expect(slotReservation.commitReservation({
          scheduledServiceId: 'scheduled-123', customerId: 'customer-1', paymentMethodPreference: 'card_on_file',
          estimatedPrice: 219.6, estimate: { id: 'estimate-456', service_interest: 'Pest Control', estimate_data: { move: { moveId: 'move-1' } } }, trx,
        })).rejects.toMatchObject({ code: 'SLOT_UNAVAILABLE', message: 'slot is before the move-in date' });
        expect(lockMoveForConversion).toHaveBeenCalledWith(trx, { move: { moveId: 'move-1' } });
        expect(updateBuilder.update).not.toHaveBeenCalled();
      } finally { jest.useRealTimers(); }
    });

    test('a plan offer estimate\'s hold dated before its first visit date is refused SLOT_UNAVAILABLE at commit (owner 2026-11-19)', async () => {
      jest.useFakeTimers();
      jest.setSystemTime(new Date('2027-05-10T15:00:00Z'));
      try {
        const { trx, updateBuilder } = wire({ reservationExpiresAt: '2027-05-10T15:15:00.000Z' });
        const estimate = { id: 'estimate-456', service_interest: 'Pest Control', estimate_data: { planStart: { offer: { jobId: 'job-1', endsAt: '2027-05-30T12:00:00.000Z', firstVisitFrom: '2027-05-21' } } } };
        await expect(slotReservation.commitReservation({
          scheduledServiceId: 'scheduled-123', customerId: 'customer-1', paymentMethodPreference: 'card_on_file',
          estimatedPrice: 219.6, estimate, trx,
        })).rejects.toMatchObject({ code: 'SLOT_UNAVAILABLE', message: "slot is before the offer's first visit date" });
        expect(updateBuilder.update).not.toHaveBeenCalled();
      } finally { jest.useRealTimers(); }
    });

    test.each([
      ['no customer and no hold timestamp', null, 'RESERVATION_EXPIRED'],
      ['a customer already on it', 'customer-1', 'SLOT_UNAVAILABLE'],
    ])('a row that is no longer a hold is never returned as a committed checkout (%s)', async (_label, customerId, code) => {
      jest.useFakeTimers();
      jest.setSystemTime(new Date('2027-05-19T15:00:00Z'));
      try {
        const { trx, updateBuilder } = wire({ reservationExpiresAt: null, customerId });
        await expect(slotReservation.commitReservation({
          scheduledServiceId: 'scheduled-123', customerId: 'customer-1', paymentMethodPreference: 'card_on_file',
          estimatedPrice: 219.6, estimate: { id: 'estimate-456', service_interest: 'Pest Control' }, trx,
        })).rejects.toMatchObject({ code });
        expect(updateBuilder.update).not.toHaveBeenCalled();
      } finally { jest.useRealTimers(); }
    });
  });

  describe('commitReservation — day-end bound on the FINAL resolved window (Codex r1 P2 on #4663)', () => {
    // The mocked resolveEstimateSlotProfile (top of file) resolves
    // durationMinutes: 90 with NO reservationServiceMix — a plain
    // single-service hold, not a combined visit. The older
    // reservationServiceMix-scoped day-end guard never covered this case:
    // a non-capacity hold whose accepted profile lengthens between reserve
    // and accept (e.g. 60->90 min on a 17:00 hold) graduated with no
    // day-end check at all. This is the gap the new, unconditional check
    // closes.
    function wire({ windowStart, windowEnd }) {
      const dateProbeBuilder = { where: jest.fn().mockReturnThis(), first: jest.fn().mockResolvedValue({ scheduled_date: '2027-05-20' }) };
      const reservationBuilder = {
        where: jest.fn().mockReturnThis(), select: jest.fn().mockReturnThis(), forUpdate: jest.fn().mockReturnThis(),
        first: jest.fn().mockResolvedValue({
          id: 'scheduled-123', source_estimate_id: 'estimate-456', scheduled_date: '2027-05-20',
          window_start: windowStart, window_end: windowEnd, technician_id: 'tech-1',
          reservation_expires_at: '2027-05-20T13:15:00.000Z',
        }),
      };
      const updateBuilder = { where: jest.fn().mockReturnThis(), update: jest.fn().mockReturnThis(), returning: jest.fn() };
      const scheduledBuilders = [dateProbeBuilder, reservationBuilder, updateBuilder];
      const techBuilder = makeAssignableTechnicianBuilder({ id: 'tech-1', name: 'Tech One', employment_status: 'active', field_dispatchable: true });
      const trx = jest.fn((table) => {
        if (table === 'scheduled_services') return scheduledBuilders.shift();
        if (table === 'technicians') return techBuilder;
        if (table === 'technician_absences') return { where: () => ({ whereNull: () => ({ first: async () => null }) }) };
        throw new Error(`unexpected table ${table}`);
      });
      trx.raw = jest.fn((sql) => ({ raw: sql }));
      trx.isTransaction = true;
      return { trx, updateBuilder };
    }
    const commit = (trx) => slotReservation.commitReservation({
      scheduledServiceId: 'scheduled-123', customerId: 'customer-1', paymentMethodPreference: 'card_on_file',
      estimatedPrice: 219.6, estimate: { id: 'estimate-456', service_interest: 'Pest Control' }, trx,
    });

    test('a 17:30 hold whose accepted 90-minute profile ends at 19:00 is refused SLOT_UNAVAILABLE, nothing written', async () => {
      jest.useFakeTimers(); jest.setSystemTime(new Date('2027-05-01T15:00:00Z'));
      try {
        // 17:30 + 90 = 19:00 — past the 18:00 close plus the 59-minute
        // round-up grace (ROUND_UP_GRACE_MINUTES), so this must reject even
        // though nothing here overlaps lunch or another visit.
        const { trx, updateBuilder } = wire({ windowStart: '17:30:00', windowEnd: '18:30:00' });
        await expect(commit(trx)).rejects.toMatchObject({ code: 'SLOT_UNAVAILABLE', message: 'slot runs past the end of the working day' });
        expect(updateBuilder.update).not.toHaveBeenCalled();
      } finally { jest.useRealTimers(); }
    });

    // Codex r2 P2 on #4663: this check used to allow ROUND_UP_GRACE_MINUTES
    // (59) past currentDayEndMinutes() on the FINAL resolved window, not just
    // the offer-rounding case it exists for. A 17:00 hold (a legitimately
    // offered start) whose accepted profile lengthens to 90 minutes ends at
    // 18:30 — inside the old dayEnd+59=18:59 bound, so it committed straight
    // through the 18:00 close. The exact bound must reject it.
    test('a 17:00 hold whose accepted 90-minute profile ends at 18:30 is refused SLOT_UNAVAILABLE, nothing written', async () => {
      jest.useFakeTimers(); jest.setSystemTime(new Date('2027-05-01T15:00:00Z'));
      try {
        const { trx, updateBuilder } = wire({ windowStart: '17:00:00', windowEnd: '18:00:00' });
        await expect(commit(trx)).rejects.toMatchObject({ code: 'SLOT_UNAVAILABLE', message: 'slot runs past the end of the working day' });
        expect(updateBuilder.update).not.toHaveBeenCalled();
      } finally { jest.useRealTimers(); }
    });

    // Same exact-bound fix, the reservationServiceMix (combined-visit, non-
    // capacity) branch: a 17:00 hold whose accepted mixed profile lengthens
    // to 90 minutes ends at 18:30 — inside the old dayEnd+59 bound, so it
    // committed straight through the 18:00 close. Codex r2 P2 on #4663.
    test('a 17:00 combined-visit hold whose accepted 90-minute mix ends at 18:30 is refused capacity_unavailable, nothing written', async () => {
      jest.useFakeTimers(); jest.setSystemTime(new Date('2027-05-01T15:00:00Z'));
      const capabilities = jest.spyOn(require('../services/technician-capabilities'), 'assertCapabilitiesActive')
        .mockResolvedValue();
      try {
        estimateSlotAvailability.resolveEstimateSlotProfile.mockReturnValueOnce({
          durationMinutes: 90, serviceLabel: 'Pest Control + Lawn Care',
          reservationServiceMix: { version: 2, services: ['pest_control', 'lawn_care'], durations: [40, 50], durationMinutes: 90 },
          services: [{ service: 'pest_control', visitsPerYear: 4 }, { service: 'lawn_care', visitsPerYear: 6 }],
        });
        const { trx, updateBuilder } = wire({ windowStart: '17:00:00', windowEnd: '18:00:00' });
        await expect(commit(trx)).rejects.toMatchObject({ code: 'COMBINED_VISIT_UNAVAILABLE', status: 409 });
        expect(updateBuilder.update).not.toHaveBeenCalled();
      } finally { capabilities.mockRestore(); jest.useRealTimers(); }
    });

    test('a winter hold committed under seasonal9 mosquito is refused SLOT_UNAVAILABLE, nothing written', async () => {
      jest.useFakeTimers(); jest.setSystemTime(new Date('2027-11-01T15:00:00Z'));
      const origSeasonalProfile = estimateSlotAvailability.seasonalSelectionProfile;
      const origInSeason = estimateSlotAvailability.inMosquitoSeason;
      estimateSlotAvailability.seasonalSelectionProfile = jest.fn(() => true);
      estimateSlotAvailability.inMosquitoSeason = jest.fn(() => false);
      try {
        const dateProbeBuilder = { where: jest.fn().mockReturnThis(), first: jest.fn().mockResolvedValue({ scheduled_date: '2027-11-20' }) };
        const reservationBuilder = {
          where: jest.fn().mockReturnThis(), select: jest.fn().mockReturnThis(), forUpdate: jest.fn().mockReturnThis(),
          first: jest.fn().mockResolvedValue({
            id: 'scheduled-123', source_estimate_id: 'estimate-456', scheduled_date: '2027-11-20',
            window_start: '09:00:00', window_end: '10:00:00', technician_id: 'tech-1',
            reservation_expires_at: '2027-11-20T13:15:00.000Z',
          }),
        };
        const updateBuilder = { where: jest.fn().mockReturnThis(), update: jest.fn().mockReturnThis(), returning: jest.fn() };
        const scheduledBuilders = [dateProbeBuilder, reservationBuilder, updateBuilder];
        const techBuilder = makeAssignableTechnicianBuilder({ id: 'tech-1', name: 'Tech One', employment_status: 'active', field_dispatchable: true });
        const trx = jest.fn((table) => {
          if (table === 'scheduled_services') return scheduledBuilders.shift();
          if (table === 'technicians') return techBuilder;
          if (table === 'technician_absences') return { where: () => ({ whereNull: () => ({ first: async () => null }) }) };
          throw new Error(`unexpected table ${table}`);
        });
        trx.raw = jest.fn((sql) => ({ raw: sql }));
        trx.isTransaction = true;
        await expect(slotReservation.commitReservation({
          scheduledServiceId: 'scheduled-123', customerId: 'customer-1', paymentMethodPreference: 'card_on_file',
          estimatedPrice: 99, estimate: { id: 'estimate-456', service_interest: 'Mosquito Control' },
          selectedFrequency: 'seasonal9', trx,
        })).rejects.toMatchObject({ code: 'SLOT_UNAVAILABLE', message: expect.stringMatching(/February through October/) });
        expect(estimateSlotAvailability.inMosquitoSeason).toHaveBeenCalledWith('2027-11-20');
        expect(updateBuilder.update).not.toHaveBeenCalled();
      } finally {
        estimateSlotAvailability.seasonalSelectionProfile = origSeasonalProfile;
        estimateSlotAvailability.inMosquitoSeason = origInSeason;
        jest.useRealTimers();
      }
    });
  });

  test('commitReservation rebinds the held row to the accepted service profile', async () => {
    // Unlocked pre-read that keys the date-occupancy lock (rung 1) — taken
    // before the FOR UPDATE so a writer already holding the date lock and
    // waiting on this row can't deadlock us.
    const dateProbeBuilder = {
      where: jest.fn().mockReturnThis(),
      first: jest.fn().mockResolvedValue({ scheduled_date: '2027-05-20' }),
    };
    const reservationBuilder = {
      where: jest.fn().mockReturnThis(),
      select: jest.fn().mockReturnThis(),
      forUpdate: jest.fn().mockReturnThis(),
      first: jest.fn().mockResolvedValue({
        id: 'scheduled-123',
        source_estimate_id: 'estimate-456',
        scheduled_date: '2027-05-20',
        window_start: '09:00:00',
        window_end: '10:00:00',
        technician_id: 'tech-1',
        notes: 'Gate code in customer profile.',
        reservation_expires_at: '2027-05-20T13:15:00.000Z',
      }),
    };
    const conflictBuilder = {
      where: jest.fn().mockReturnThis(),
      modify: jest.fn(function (callback) {
        callback(this);
        return this;
      }),
      whereNot: jest.fn().mockReturnThis(),
      whereNotIn: jest.fn().mockReturnThis(),
      andWhereRaw: jest.fn().mockReturnThis(),
      andWhere: jest.fn(function (callback) {
        callback(this);
        return this;
      }),
      whereNull: jest.fn().mockReturnThis(),
      orWhereRaw: jest.fn().mockReturnThis(),
      first: jest.fn().mockResolvedValue(null),
    };
    const updateBuilder = {
      where: jest.fn().mockReturnThis(),
      update: jest.fn().mockReturnThis(),
      returning: jest.fn().mockResolvedValue([{ id: 'scheduled-123', customer_id: 'customer-1' }]),
    };
    const globalProbeBuilder = makeGlobalProbeBuilder([]);
    const scheduledBuilders = [dateProbeBuilder, reservationBuilder, conflictBuilder, globalProbeBuilder, updateBuilder];
    const trx = jest.fn((table) => {
      if (table === 'scheduled_services') return scheduledBuilders.shift();
      // Commit-time eligibility re-check (technician-eligibility.js): the held
      // tech is still assignable in these fixtures.
      if (table === 'technicians') return makeAssignableTechnicianBuilder();
      if (table === 'technician_absences') return { where: () => ({ whereNull: () => ({ first: async () => null }) }) };
      throw new Error(`unexpected table ${table}`);
    });
    trx.raw = jest.fn((sql) => ({ raw: sql }));

    await expect(slotReservation.commitReservation({
      scheduledServiceId: 'scheduled-123',
      customerId: 'customer-1',
      paymentMethodPreference: 'card_on_file',
      estimatedPrice: 219.6,
      estimate: { id: 'estimate-456', service_interest: 'Pest Control + Lawn Care' },
      serviceMode: 'recurring',
      selectedFrequency: 'quarterly',
      trx,
    })).resolves.toEqual({ id: 'scheduled-123', customer_id: 'customer-1' });

    expect(estimateSlotAvailability.resolveEstimateSlotProfile).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'estimate-456' }),
      expect.objectContaining({ serviceMode: 'recurring', selectedFrequency: 'quarterly' }),
    );
    // Rung 1 is the FIRST advisory lock this path takes, keyed by the held
    // row's calendar date — commitReservation takes no tech or zone lock, so
    // it is the only thing serializing the commit against the rebooker and
    // the self-booking confirms (and the commit can WIDEN window_end).
    expect(trx.raw.mock.calls[0]).toEqual([
      'SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?::text))',
      ['slot-reserve', 'occupancy:2027-05-20'],
    ]);
    expect(conflictBuilder.where).toHaveBeenCalledWith({ scheduled_date: '2027-05-20' });
    expect(conflictBuilder.where).toHaveBeenCalledWith('technician_id', 'tech-1');
    expect(conflictBuilder.whereNot).toHaveBeenCalledWith('id', 'scheduled-123');
    expect(conflictBuilder.andWhereRaw).toHaveBeenCalledWith(
      expect.stringContaining('NULLIF(estimated_duration_minutes, 0)'),
      ['10:30:00', 60, '09:00:00'],
    );
    // GLOBAL probe before graduation: tech-blind, over the ACCEPT-time
    // window (the commit can widen window_end), excluding this hold's own
    // row, committed visits only (includeHolds:false).
    expect(globalProbeBuilder.where).toHaveBeenCalledWith('scheduled_date', '2027-05-20');
    expect(globalProbeBuilder.where).not.toHaveBeenCalledWith('technician_id', expect.anything());
    expect(globalProbeBuilder.whereRaw).toHaveBeenCalledWith(
      expect.stringContaining('NULLIF(estimated_duration_minutes, 0)'),
      ['10:30:00', 60, '09:00:00'],
    );
    expect(globalProbeBuilder.whereNotIn).toHaveBeenCalledWith('id', ['scheduled-123']);
    expect(globalProbeBuilder.whereNotNull).toHaveBeenCalledWith('customer_id');
    expect(globalProbeBuilder.orWhereNull).toHaveBeenCalledWith('reservation_expires_at');
    // Rung 1 (the FIRST trx.raw above) was granted before the probe read.
    expect(trx.raw.mock.invocationCallOrder[0])
      .toBeLessThan(globalProbeBuilder.where.mock.invocationCallOrder[0]);
    expect(updateBuilder.update).toHaveBeenCalledWith(expect.objectContaining({
      customer_id: 'customer-1',
      payment_method_preference: 'card_on_file',
      estimated_price: 219.6,
      window_end: '10:30:00',
      estimated_duration_minutes: 90,
      service_type: 'Quarterly Pest Control Service',
      notes: 'Gate code in customer profile.\nAccepted service mix: 4x Pest Control + 9x Lawn Care.',
      reservation_expires_at: null,
    }));
  });

  // Route check on estimate accepts (owner 2026-10-29, Route Check Everywhere
  // follow-up item 1): a graduating hold nothing numbered (capacity mode off)
  // gets its stop number in the accept's own transaction.
  describe('commitReservation — route check stop number', () => {
    const arrivalRoute = require('../services/scheduling/arrival-route');
    const { etDateString, addETDays } = require('../utils/datetime-et');
    // Relative to today (AGENTS.md: near-today date literals go red): a hold well past the booking notice window.
    const HOLD_DATE = etDateString(addETDays(new Date(), 30));
    let placeSpy;
    function wireCommit() {
      const chain = (extra) => ({ where: jest.fn().mockReturnThis(), ...extra });
      const reservationBuilder = chain({
        select: jest.fn().mockReturnThis(), forUpdate: jest.fn().mockReturnThis(),
        first: jest.fn().mockResolvedValue({
          id: 'scheduled-123', source_estimate_id: 'estimate-456', scheduled_date: HOLD_DATE,
          window_start: '09:00:00', window_end: '10:00:00', technician_id: 'tech-1',
          reservation_expires_at: `${HOLD_DATE}T13:15:00.000Z`,
        }),
      });
      const conflictBuilder = chain({
        modify: jest.fn(function (callback) { callback(this); return this; }),
        whereNot: jest.fn().mockReturnThis(), whereNotIn: jest.fn().mockReturnThis(), andWhereRaw: jest.fn().mockReturnThis(),
        andWhere: jest.fn(function (callback) { callback(this); return this; }),
        whereNull: jest.fn().mockReturnThis(), orWhereRaw: jest.fn().mockReturnThis(), first: jest.fn().mockResolvedValue(null),
      });
      const updateBuilder = chain({
        update: jest.fn().mockReturnThis(),
        returning: jest.fn().mockResolvedValue([{ id: 'scheduled-123', customer_id: 'customer-1', technician_id: null }]),
      });
      const scheduledBuilders = [
        chain({ first: jest.fn().mockResolvedValue({ scheduled_date: HOLD_DATE }) }),
        reservationBuilder, conflictBuilder, makeGlobalProbeBuilder([]), updateBuilder,
      ];
      const trx = jest.fn((table) => {
        if (table === 'scheduled_services') return scheduledBuilders.shift();
        if (table === 'technicians') return makeAssignableTechnicianBuilder();
        if (table === 'technician_absences') return { where: () => ({ whereNull: () => ({ first: async () => null }) }) };
        throw new Error(`unexpected table ${table}`);
      });
      trx.raw = jest.fn((sql) => ({ raw: sql }));
      trx.isTransaction = true;
      return trx;
    }
    const commit = (trx) => slotReservation.commitReservation({
      scheduledServiceId: 'scheduled-123', customerId: 'customer-1', paymentMethodPreference: 'card_on_file',
      estimatedPrice: 219.6, estimate: { id: 'estimate-456', service_interest: 'Pest Control' }, serviceMode: 'recurring',
      selectedFrequency: 'quarterly', trx,
    });
    const gateOn = () => {
      process.env.GATE_ADMIN_ARRIVAL_WINDOWS = 'true';
    };
    beforeEach(() => { placeSpy = jest.spyOn(arrivalRoute, 'placeMovedVisit').mockResolvedValue(['scheduled-123']); });
    afterEach(() => {
      placeSpy.mockRestore();
      delete process.env.GATE_ADMIN_ARRIVAL_WINDOWS;
    });

    test('arrival-window routing off: no placement, and the graduated row is returned as before', async () => {
      await expect(commit(wireCommit())).resolves.toMatchObject({ id: 'scheduled-123', customer_id: 'customer-1' });
      expect(placeSpy).not.toHaveBeenCalled();
    });

    test('one placement on the accept transaction, source estimate_accept, after the graduation update', async () => {
      gateOn();
      const trx = wireCommit();
      await expect(commit(trx)).resolves.toMatchObject({ id: 'scheduled-123', customer_id: 'customer-1' });
      expect(placeSpy).toHaveBeenCalledTimes(1);
      expect(placeSpy).toHaveBeenCalledWith(trx, { serviceId: 'scheduled-123', staffSave: true, source: 'estimate_accept' });
      expect(placeSpy.mock.calls[0][0].isTransaction).toBe(true);
    });

    test('a throwing placement never fails the accept', async () => {
      gateOn();
      placeSpy.mockRejectedValueOnce(new Error('route boom'));
      await expect(commit(wireCommit())).resolves.toMatchObject({ id: 'scheduled-123' });
      expect(require('../services/logger').warn).toHaveBeenCalledWith(expect.stringContaining('route boom'));
    });

    test('capacity mode: its own persisted order stands, so nothing places a second time', () => {
      const src = require('fs').readFileSync(require('path').join(__dirname, '../services/slot-reservation.js'), 'utf8');
      const fn = src.slice(src.indexOf('async function commitReservation('));
      expect(fn).toMatch(/if \(capacityFit\) await persistArrivalOrder\(client, capacityFit, scheduledServiceId\);[\s\S]{0,400}?else await require\('\.\/scheduling\/staff-save-route-check'\)\.placeAcceptedVisit\(client/);
    });
  });

  test('canonical service type emits exact catalog names per cadence', () => {
    expect(slotReservation._internals.canonicalServiceTypeForProfile({
      services: [{ service: 'pest_control', visitsPerYear: 12 }],
    }, 'Pest Control')).toBe('Monthly Pest Control Service');
    expect(slotReservation._internals.canonicalServiceTypeForProfile({
      services: [{ service: 'pest_control', visitsPerYear: 6 }],
    }, 'Pest Control')).toBe('Bi-Monthly Pest Control Service');
    // Semiannual (2/yr) previously had NO branch and mislabeled quarterly.
    expect(slotReservation._internals.canonicalServiceTypeForProfile({
      services: [{ service: 'pest_control', visitsPerYear: 2 }],
    }, 'Pest Control')).toBe('Semiannual Pest Control Service');
    expect(slotReservation._internals.canonicalServiceTypeForProfile({
      services: [{ service: 'lawn_care', visitsPerYear: 9 }],
    }, 'Lawn Care')).toBe('Every 6 Weeks Lawn Care Service');
    expect(slotReservation._internals.canonicalServiceTypeForProfile({
      services: [{ service: 'lawn_care' }],
    }, 'Lawn Care')).toBe('Lawn Care');
    expect(slotReservation._internals.canonicalServiceTypeForProfile({
      services: [{ service: 'mosquito', visitsPerYear: 9 }],
    }, 'Mosquito')).toBe('Seasonal Mosquito Control Service');
    expect(slotReservation._internals.canonicalServiceTypeForProfile({
      services: [{ service: 'tree_shrub', visitsPerYear: 4 }],
    }, 'Tree & Shrub')).toBe('Quarterly Tree & Shrub Care Service');
    expect(slotReservation._internals.canonicalServiceTypeForProfile(
      null,
      'Pest Control + Lawn Care',
    )).toBe('Quarterly Pest Control Service');
    // KNOWN off-catalog counts fail closed to the ambiguous legacy label —
    // a catalog-resolvable name would put an 8-visit plan onto the 6-visit
    // row's lane by NAME (codex #3485 r9 P2).
    expect(slotReservation._internals.canonicalServiceTypeForProfile({
      services: [{ service: 'pest_control', visitsPerYear: 8 }],
    }, 'Pest Control')).toBe('Pest Control');
    expect(slotReservation._internals.canonicalServiceTypeForProfile({
      services: [{ service: 'lawn_care', visitsPerYear: 10 }],
    }, 'Lawn Care')).toBe('Lawn Care');
    expect(slotReservation._internals.canonicalServiceTypeForProfile({
      services: [{ service: 'mosquito', visitsPerYear: 10 }],
    }, 'Mosquito')).toBe('Mosquito Treatment');
    expect(slotReservation._internals.canonicalServiceTypeForProfile({
      services: [{ service: 'tree_shrub', visitsPerYear: 5 }],
    }, 'Tree & Shrub')).toBe('Tree & Shrub');
  });

  test('service profile labels are capped to scheduled_services service_type length', () => {
    const longLabel = '4x Pest Control + 9x Lawn Care + 12x Mosquito + 4x Tree & Shrub + 4x Termite Bait + 2x Palm Injection';
    const capped = slotReservation._internals.cappedServiceType(longLabel);

    expect(capped).toHaveLength(100);
    expect(capped.endsWith('...')).toBe(true);
  });

  test('service mix notes preserve bundled accepted services separately from service_type', () => {
    const profile = {
      serviceLabel: '4x Pest Control + 9x Lawn Care',
      services: [
        { service: 'pest_control', visitsPerYear: 4 },
        { service: 'lawn_care', visitsPerYear: 9 },
      ],
    };

    expect(slotReservation._internals.notesWithServiceMix(null, profile, '')).toBe(
      'Accepted service mix: 4x Pest Control + 9x Lawn Care.',
    );
    expect(slotReservation._internals.notesWithServiceMix('Existing note', profile, '')).toBe(
      'Existing note\nAccepted service mix: 4x Pest Control + 9x Lawn Care.',
    );
  });

  test('releaseEstimateHolds deletes only this estimate\'s uncommitted holds (no customer, a reservation timestamp) and nothing else (B18 park)', async () => {
    const calls = [];
    const builder = {
      where: jest.fn((w) => { calls.push(['where', w]); return builder; }),
      whereNull: jest.fn((c) => { calls.push(['whereNull', c]); return builder; }),
      whereNotNull: jest.fn((c) => { calls.push(['whereNotNull', c]); return builder; }),
      del: jest.fn(async () => 2),
    };
    db.mockImplementation((table) => { calls.push(['table', table]); return builder; });
    await expect(slotReservation.releaseEstimateHolds({ estimateId: 'estimate-9' })).resolves.toEqual({ released: 2 });
    expect(calls).toEqual([
      ['table', 'scheduled_services'],
      ['where', { source_estimate_id: 'estimate-9' }],
      ['whereNull', 'customer_id'],
      ['whereNotNull', 'reservation_expires_at'],
    ]);
    await expect(slotReservation.releaseEstimateHolds({})).resolves.toEqual({ released: 0 });
  });

  test('releaseEstimateHolds runs on a caller\'s transaction when given one (the park release deletes under the estimate row lock)', async () => {
    const builder = { where: jest.fn(() => builder), whereNull: jest.fn(() => builder), whereNotNull: jest.fn(() => builder), del: jest.fn(async () => 1) };
    const trx = jest.fn(() => builder);
    db.mockImplementation(() => { throw new Error('the root handle must not be used'); });
    await expect(slotReservation.releaseEstimateHolds({ estimateId: 'estimate-9', database: trx })).resolves.toEqual({ released: 1 });
    expect(trx).toHaveBeenCalledWith('scheduled_services');
  });

  test('releaseReservation scopes deletes by source_estimate_id', async () => {
    const chain = {
      where: jest.fn().mockReturnThis(),
      whereNull: jest.fn().mockReturnThis(),
      whereNotNull: jest.fn().mockReturnThis(),
      modify: jest.fn(function (callback) {
        callback(this);
        return this;
      }),
      del: jest.fn().mockResolvedValue(1),
    };
    db.mockReturnValue(chain);

    await expect(slotReservation.releaseReservation({
      scheduledServiceId: 'scheduled-123',
      estimateId: 'estimate-456',
    })).resolves.toEqual({ released: true });

    expect(db).toHaveBeenCalledWith('scheduled_services');
    expect(chain.where).toHaveBeenCalledWith({ id: 'scheduled-123' });
    expect(chain.where).toHaveBeenCalledWith({ source_estimate_id: 'estimate-456' });
    expect(chain.where).not.toHaveBeenCalledWith({ estimate_id: 'estimate-456' });
    expect(chain.whereNull).toHaveBeenCalledWith('customer_id');
    expect(chain.whereNotNull).toHaveBeenCalledWith('reservation_expires_at');
    expect(chain.del).toHaveBeenCalledTimes(1);
  });

  test('reserveSlot rejects a slot inside the self-serve notice window (owner ruling 2026-09-23)', async () => {
    // The guard fires before any db work, so no query mocks are needed.
    jest.useFakeTimers();
    // 15:00Z = 11:00 ET (EDT): a same-day 12:30 ET start is only 90 minutes
    // out — well inside the default 24h notice window.
    jest.setSystemTime(new Date('2027-07-14T15:00:00Z'));
    try {
      await expect(slotReservation.reserveSlot({
        estimateId: 'estimate-456',
        slotId: signedSlotId({ estimateId: 'estimate-456', date: '2027-07-14', hhmm: '12:30', techId: 'tech-1' }),
      })).rejects.toMatchObject({ code: 'SLOT_UNAVAILABLE' });
      expect(db.transaction).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  test('reserveSlot lets a slot outside the self-serve notice window through the guard', async () => {
    jest.useFakeTimers();
    // 15:00Z = 11:00 ET on 2027-07-14. The notice floor (default 24h) is
    // therefore 11:00 ET on 2027-07-15 — a 13:00 ET start the next day is
    // 2 hours past it.
    jest.setSystemTime(new Date('2027-07-14T15:00:00Z'));
    // Sentinel transaction: reaching the db proves the notice guard passed.
    db.transaction = jest.fn(async () => { throw new Error('REACHED_DB'); });
    try {
      await expect(slotReservation.reserveSlot({
        estimateId: 'estimate-456',
        slotId: signedSlotId({ estimateId: 'estimate-456', date: '2027-07-15', hhmm: '13:00', techId: 'tech-1' }),
      })).rejects.toThrow('REACHED_DB');
      expect(db.transaction).toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  test('reserveSlot accepts a slot exactly at the notice boundary — the generator still offers it', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2027-07-14T15:00:00Z'));
    db.transaction = jest.fn(async () => { throw new Error('REACHED_DB'); });
    try {
      // 2027-07-15 11:00 ET is exactly 24h (the default notice) out; the
      // generator's startMin >= earliest offers it, so the guard must not
      // 409 it (equality passes, same convention as the old lead check).
      await expect(slotReservation.reserveSlot({
        estimateId: 'estimate-456',
        slotId: signedSlotId({ estimateId: 'estimate-456', date: '2027-07-15', hhmm: '11:00', techId: 'tech-1' }),
      })).rejects.toThrow('REACHED_DB');
      expect(db.transaction).toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  test('reserveSlot honors a custom SELF_SERVE_NOTICE_HOURS at call time', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2027-07-14T15:00:00Z')); // 11:00 ET
    const saved = process.env.SELF_SERVE_NOTICE_HOURS;
    process.env.SELF_SERVE_NOTICE_HOURS = '1';
    db.transaction = jest.fn(async () => { throw new Error('REACHED_DB'); });
    try {
      // With a 1-hour notice, same-day 12:30 ET (90 minutes out) now clears.
      await expect(slotReservation.reserveSlot({
        estimateId: 'estimate-456',
        slotId: signedSlotId({ estimateId: 'estimate-456', date: '2027-07-14', hhmm: '12:30', techId: 'tech-1' }),
      })).rejects.toThrow('REACHED_DB');
      expect(db.transaction).toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
      if (saved === undefined) delete process.env.SELF_SERVE_NOTICE_HOURS;
      else process.env.SELF_SERVE_NOTICE_HOURS = saved;
    }
  });

  test('reserveSlot rejects a forged slotId before the working day starts', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2027-05-01T15:00:00Z'));
    db.transaction = jest.fn();
    try {
      // 03:00 is format-valid but before the 8 AM day start — no generator
      // ever offers it, so it must be rejected before any db work. Signed
      // here so the DAY-START guard (not the signature gate) is what fires —
      // the coarse policy checks stay live as defense-in-depth.
      await expect(slotReservation.reserveSlot({
        estimateId: 'estimate-456',
        slotId: signedSlotId({ estimateId: 'estimate-456', date: '2027-05-20', hhmm: '03:00', techId: 'tech-1' }),
      })).rejects.toMatchObject({ code: 'SLOT_UNAVAILABLE' });
      expect(db.transaction).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  test('reserveSlot rejects a forged slotId beyond the 90-day offer horizon', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2027-05-01T15:00:00Z'));
    db.transaction = jest.fn(async () => { throw new Error('REACHED_DB'); });
    try {
      // 2027-09-01 is 123 days out — beyond every offer surface's clamp.
      await expect(slotReservation.reserveSlot({
        estimateId: 'estimate-456',
        slotId: signedSlotId({ estimateId: 'estimate-456', date: '2027-09-01', hhmm: '09:00', techId: 'tech-1' }),
      })).rejects.toMatchObject({ code: 'SLOT_UNAVAILABLE' });
      expect(db.transaction).not.toHaveBeenCalled();

      // Exactly 90 days out is the furthest legitimate offer — must pass the
      // pre-txn policy guards (sentinel proves the db was reached).
      await expect(slotReservation.reserveSlot({
        estimateId: 'estimate-456',
        slotId: signedSlotId({ estimateId: 'estimate-456', date: '2027-07-30', hhmm: '09:00', techId: 'tech-1' }),
      })).rejects.toThrow('REACHED_DB');
    } finally {
      jest.useRealTimers();
    }
  });

  test('reserveSlot rejects a slotId naming an inactive or unknown technician', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2027-05-01T15:00:00Z'));
    try {
      const estimateBuilder = makeEstimateBuilder({
        id: 'estimate-456',
        status: 'sent',
        service_interest: 'Pest Control',
      });
      const technicianBuilder = makeTechnicianBuilder(null); // no active match
      const scheduledBuilders = [];
      const trx = makeTrx({ estimateBuilder, technicianBuilder, scheduledBuilders });
      db.transaction = jest.fn(async (callback) => callback(trx));

      // Signed for tech-ghost (a signed offer's tech can be DEACTIVATED
      // between browse and reserve) — proves the active-tech check still
      // fires behind the signature gate.
      await expect(slotReservation.reserveSlot({
        estimateId: 'estimate-456',
        slotId: signedSlotId({ estimateId: 'estimate-456', date: '2027-05-20', hhmm: '09:00', techId: 'tech-ghost' }),
      })).rejects.toMatchObject({ code: 'SLOT_UNAVAILABLE' });
      expect(technicianBuilder.where).toHaveBeenCalledWith({ id: 'tech-ghost' });
      // Rejected before any scheduled_services query or insert.
      expect(scheduledBuilders).toHaveLength(0);
    } finally {
      jest.useRealTimers();
    }
  });

  test('reserveSlot refuses a hold on a tech marked out that date (technician_absences, GATE_TECH_OUT_REDISTRIBUTE, codex #4678 pre-push auditor P1)', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2027-05-01T15:00:00Z'));
    try {
      const estimateBuilder = makeEstimateBuilder({
        id: 'estimate-456',
        status: 'sent',
        service_interest: 'Pest Control',
      });
      const technicianBuilder = makeTechnicianBuilder(); // otherwise eligible
      const scheduledBuilders = [];
      const trx = jest.fn((table) => {
        if (table === 'estimates') return estimateBuilder;
        if (table === 'technicians') return technicianBuilder;
        if (table === 'scheduled_services') return scheduledBuilders.shift();
        // An uncleared absence on the requested date — same shape
        // assertAssignableTechnician's date-scoped read consumes.
        if (table === 'technician_absences') return { where: () => ({ whereNull: () => ({ first: async () => ({ id: 'abs-1' }) }) }) };
        throw new Error(`unexpected table ${table}`);
      });
      trx.raw = jest.fn((sql) => ({ raw: sql }));
      trx.isTransaction = true;
      db.transaction = jest.fn(async (callback) => callback(trx));

      await expect(slotReservation.reserveSlot({
        estimateId: 'estimate-456',
        slotId: signedSlotId({ estimateId: 'estimate-456', date: '2027-05-20', hhmm: '09:00', techId: 'tech-1' }),
      })).rejects.toMatchObject({ code: 'SLOT_UNAVAILABLE' });
      // Rejected before any scheduled_services query or insert — same as the
      // unknown/inactive technician case above; a hold is refused HERE, not
      // accepted and only caught by the identical commit-time re-check.
      expect(scheduledBuilders).toHaveLength(0);
    } finally {
      jest.useRealTimers();
    }
  });

  test('reserveSlot rejects a slot whose window runs past the working-day end', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2027-05-01T15:00:00Z'));
    try {
      // 180-minute profile starting 16:00 ends 19:00 — more than the 59-min
      // round-up grace past the 18:00 close (PR 2, 2026-09-23), so no
      // generator offers it.
      estimateSlotAvailability.resolveEstimateSlotProfile.mockReturnValueOnce({
        serviceMode: 'recurring',
        serviceLabel: 'Lawn Care',
        durationMinutes: 180,
        services: [{ service: 'lawn_care', visitsPerYear: 9 }],
      });
      const estimateBuilder = makeEstimateBuilder({
        id: 'estimate-456',
        status: 'sent',
        service_interest: 'Lawn Care',
      });
      const technicianBuilder = makeTechnicianBuilder();
      const scheduledBuilders = [];
      const trx = makeTrx({ estimateBuilder, technicianBuilder, scheduledBuilders });
      db.transaction = jest.fn(async (callback) => callback(trx));

      // Signed over the 180-minute profile duration so the HMAC passes and
      // the DAY-END guard is what rejects (defense-in-depth stays live).
      await expect(slotReservation.reserveSlot({
        estimateId: 'estimate-456',
        slotId: signedSlotId({ estimateId: 'estimate-456', date: '2027-05-20', hhmm: '16:00', techId: 'tech-1', durationMinutes: 180 }),
      })).rejects.toMatchObject({ code: 'SLOT_UNAVAILABLE' });
      // Rejected before the hold/conflict/insert queries ran.
      expect(scheduledBuilders).toHaveLength(0);
    } finally {
      jest.useRealTimers();
    }
  });

  test('reserveSlot accepts a 17:00 start with the standard 60-minute visit (ends exactly at the 18:00 day close, PR 2 2026-09-23)', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2027-05-01T15:00:00Z'));
    try {
      estimateSlotAvailability.resolveEstimateSlotProfile.mockReturnValueOnce({
        serviceMode: 'one_time',
        serviceLabel: 'Pest Control',
        durationMinutes: 60,
        services: [],
      });
      const estimateBuilder = makeEstimateBuilder({
        id: 'estimate-456',
        status: 'sent',
        service_interest: 'Pest Control',
      });
      const technicianBuilder = makeTechnicianBuilder();
      const insertBuilder = makeInsertBuilder({
        id: 'scheduled-1700',
        reservation_expires_at: '2027-05-20T21:15:00.000Z',
      });
      const scheduledBuilders = [makeLiveHoldsBuilder([]), makeConflictBuilder(null), makeGlobalProbeBuilder([]), insertBuilder];
      const trx = makeTrx({ estimateBuilder, technicianBuilder, scheduledBuilders });
      db.transaction = jest.fn(async (callback) => callback(trx));

      await expect(slotReservation.reserveSlot({
        estimateId: 'estimate-456',
        slotId: signedSlotId({ estimateId: 'estimate-456', date: '2027-05-20', hhmm: '17:00', techId: 'tech-1', durationMinutes: 60 }),
        serviceMode: 'one_time',
      })).resolves.toEqual({
        scheduledServiceId: 'scheduled-1700',
        expiresAt: '2027-05-20T21:15:00.000Z',
      });
      expect(insertBuilder.insert).toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  describe('last customer start 16:00 (GATE_CUSTOMER_LAST_START_16, owner ruling 2026-10-09) — a new hold mirrors the offer filter', () => {
    const ENV_KEY = 'GATE_CUSTOMER_LAST_START_16';
    let previous;
    beforeEach(() => { previous = process.env[ENV_KEY]; });
    afterEach(() => {
      if (previous === undefined) delete process.env[ENV_KEY];
      else process.env[ENV_KEY] = previous;
    });

    function profile() {
      estimateSlotAvailability.resolveEstimateSlotProfile.mockReturnValueOnce({
        serviceMode: 'one_time', serviceLabel: 'Pest Control', durationMinutes: 60, services: [],
      });
    }
    const reserve1700 = () => slotReservation.reserveSlot({
      estimateId: 'estimate-456',
      slotId: signedSlotId({ estimateId: 'estimate-456', date: '2027-05-20', hhmm: '17:00', techId: 'tech-1', durationMinutes: 60 }),
      serviceMode: 'one_time',
    });

    test('gate on: a 17:00 slot signed before the flip is refused; the estimate\'s other holds are not dropped', async () => {
      process.env[ENV_KEY] = 'true';
      jest.useFakeTimers();
      jest.setSystemTime(new Date('2027-05-01T15:00:00Z'));
      try {
        profile();
        const estimateBuilder = makeEstimateBuilder({ id: 'estimate-456', status: 'sent', service_interest: 'Pest Control' });
        const liveHoldsBuilder = makeLiveHoldsBuilder([{
          id: 'held-other', scheduled_date: '2027-05-21', window_start: '10:00:00', technician_id: 'tech-1',
          estimated_duration_minutes: 60, reservation_expires_at: '2027-05-20T13:05:00.000Z',
        }]);
        const scheduledBuilders = [liveHoldsBuilder];
        const trx = makeTrx({ estimateBuilder, technicianBuilder: makeTechnicianBuilder(), scheduledBuilders });
        db.transaction = jest.fn(async (callback) => callback(trx));

        await expect(reserve1700()).rejects.toMatchObject({ code: 'SLOT_UNAVAILABLE', message: 'slot starts after the last customer start' });
        // Only the live-holds read ran: no delete, probe or insert.
        expect(scheduledBuilders).toHaveLength(0);
        expect(trx.mock.calls.filter(([table]) => table === 'scheduled_services')).toHaveLength(1);
      } finally {
        jest.useRealTimers();
      }
    });

    test('gate on: a re-POST for a 17:00 hold the customer already has returns that hold (Codex #6220 r1)', async () => {
      process.env[ENV_KEY] = 'true';
      jest.useFakeTimers();
      jest.setSystemTime(new Date('2027-05-01T15:00:00Z'));
      try {
        profile();
        const estimateBuilder = makeEstimateBuilder({ id: 'estimate-456', status: 'sent', service_interest: 'Pest Control' });
        const liveHoldsBuilder = makeLiveHoldsBuilder([{
          id: 'held-1', scheduled_date: '2027-05-20', window_start: '17:00:00', technician_id: 'tech-1',
          estimated_duration_minutes: 60, reservation_expires_at: '2027-05-20T13:05:00.000Z',
        }]);
        const refreshBuilder = {
          where: jest.fn().mockReturnThis(), update: jest.fn().mockReturnThis(),
          returning: jest.fn().mockResolvedValue([{ id: 'held-1', reservation_expires_at: '2027-05-20T13:30:00.000Z' }]),
        };
        const scheduledBuilders = [liveHoldsBuilder, makeGlobalProbeBuilder([]), refreshBuilder];
        const trx = makeTrx({ estimateBuilder, technicianBuilder: makeTechnicianBuilder(), scheduledBuilders });
        db.transaction = jest.fn(async (callback) => callback(trx));

        await expect(reserve1700()).resolves.toEqual({ scheduledServiceId: 'held-1', expiresAt: '2027-05-20T13:30:00.000Z' });
      } finally {
        jest.useRealTimers();
      }
    });
  });

  describe('noon is an ordinary hour (owner ruling 2026-09-23)', () => {
    function noonProfile() {
      estimateSlotAvailability.resolveEstimateSlotProfile.mockReturnValueOnce({
        serviceMode: 'one_time',
        serviceLabel: 'Pest Control',
        durationMinutes: 60,
        services: [],
      });
    }

    test('a signed 12:00 slot reserves', async () => {
      jest.useFakeTimers();
      jest.setSystemTime(new Date('2027-05-01T15:00:00Z'));
      try {
        noonProfile();
        const estimateBuilder = makeEstimateBuilder({ id: 'estimate-456', status: 'sent', service_interest: 'Pest Control' });
        const technicianBuilder = makeTechnicianBuilder();
        const insertBuilder = makeInsertBuilder({ id: 'scheduled-noon', reservation_expires_at: '2027-05-20T21:15:00.000Z' });
        const scheduledBuilders = [makeLiveHoldsBuilder([]), makeConflictBuilder(null), makeGlobalProbeBuilder([]), insertBuilder];
        const trx = makeTrx({ estimateBuilder, technicianBuilder, scheduledBuilders });
        db.transaction = jest.fn(async (callback) => callback(trx));
        await expect(slotReservation.reserveSlot({
          estimateId: 'estimate-456',
          slotId: signedSlotId({ estimateId: 'estimate-456', date: '2027-05-20', hhmm: '12:00', techId: 'tech-1', durationMinutes: 60 }),
          serviceMode: 'one_time',
        })).resolves.toEqual({ scheduledServiceId: 'scheduled-noon', expiresAt: '2027-05-20T21:15:00.000Z' });
        expect(insertBuilder.insert).toHaveBeenCalled();
      } finally {
        jest.useRealTimers();
      }
    });
  });

  test('reserveSlot refreshes this estimate\'s own live hold for the same slot instead of 409ing', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2027-05-01T15:00:00Z'));
    try {
      const estimateBuilder = makeEstimateBuilder({
        id: 'estimate-456',
        status: 'sent',
        service_interest: 'Generic estimate service',
      });
      const technicianBuilder = makeTechnicianBuilder();
      const liveHoldsBuilder = makeLiveHoldsBuilder([{
        id: 'held-1',
        scheduled_date: '2027-05-20',
        window_start: '09:00:00',
        technician_id: 'tech-1',
        estimated_duration_minutes: 90,
        reservation_expires_at: '2027-05-20T13:05:00.000Z',
      }]);
      // Committed-visit probe (codex P1): the refresh leg runs the same
      // includeHolds:false probe as the fresh path before extending expiry.
      // Clean window here — the refresh must stay idempotent.
      const refreshProbeBuilder = makeGlobalProbeBuilder([]);
      const refreshBuilder = {
        where: jest.fn().mockReturnThis(),
        update: jest.fn().mockReturnThis(),
        returning: jest.fn().mockResolvedValue([{
          id: 'held-1',
          reservation_expires_at: '2027-05-20T13:30:00.000Z',
        }]),
      };
      const scheduledBuilders = [liveHoldsBuilder, refreshProbeBuilder, refreshBuilder];
      const trx = makeTrx({ estimateBuilder, technicianBuilder, scheduledBuilders });
      db.transaction = jest.fn(async (callback) => callback(trx));

      // The client re-POSTs /reserve with the same slotId after "go back" —
      // the estimate's own live hold must be returned (expiry extended), not
      // treated as a conflicting booking.
      await expect(slotReservation.reserveSlot({
        estimateId: 'estimate-456',
        slotId: signedSlotId({ estimateId: 'estimate-456', date: '2027-05-20', hhmm: '09:00', techId: 'tech-1', durationMinutes: 90 }),
        selectedFrequency: 'quarterly',
      })).resolves.toEqual({
        scheduledServiceId: 'held-1',
        expiresAt: '2027-05-20T13:30:00.000Z',
      });

      // The probe ran over the held window — committed visits only
      // (includeHolds:false shape), the held row itself excluded, under the
      // date lock granted before it.
      expect(refreshProbeBuilder.where).toHaveBeenCalledWith('scheduled_date', '2027-05-20');
      expect(refreshProbeBuilder.whereNotIn).toHaveBeenCalledWith('id', ['held-1']);
      expect(refreshProbeBuilder.whereNotNull).toHaveBeenCalledWith('customer_id');
      expect(refreshProbeBuilder.orWhereNull).toHaveBeenCalledWith('reservation_expires_at');
      const occupancyRawIdx = trx.raw.mock.calls.findIndex(
        (c) => Array.isArray(c[1]) && c[1][1] === 'occupancy:2027-05-20',
      );
      expect(trx.raw.mock.invocationCallOrder[occupancyRawIdx])
        .toBeLessThan(refreshProbeBuilder.where.mock.invocationCallOrder[0]);
      expect(refreshBuilder.where).toHaveBeenCalledWith({ id: 'held-1' });
      expect(refreshBuilder.update).toHaveBeenCalledWith(expect.objectContaining({
        reservation_expires_at: expect.anything(),
      }));
      // No conflict check / insert consumed — the hold was reused.
      expect(scheduledBuilders).toHaveLength(0);
    } finally {
      jest.useRealTimers();
    }
  });

  test('the same-slot refresh restamps the authoritative identity from the CURRENT profile (Codex #4664 r3 P1)', async () => {
    // Before this fix the refresh update carried ONLY reservation_expires_at
    // — a reselected profile's identity (service_id/service_key_snapshot/
    // service_type) never reached the row, so /extend's row-based credit
    // lookup (candidateExpectedMinutesFromRow) kept reading whatever the
    // hold was FIRST created with.
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2027-05-01T15:00:00Z'));
    try {
      const estimateBuilder = makeEstimateBuilder({
        id: 'estimate-456',
        status: 'sent',
        service_interest: 'Generic estimate service',
      });
      const technicianBuilder = makeTechnicianBuilder();
      // The held row's OWN stale stamp — a different identity than the
      // CURRENT reselected profile resolves to below.
      const liveHoldsBuilder = makeLiveHoldsBuilder([{
        id: 'held-1',
        scheduled_date: '2027-05-20',
        window_start: '09:00:00',
        technician_id: 'tech-1',
        estimated_duration_minutes: 90,
        reservation_expires_at: '2027-05-20T13:05:00.000Z',
        service_id: 'stale-service-id',
        service_key_snapshot: 'stale_key',
        service_type: 'Stale Service Label',
      }]);
      const refreshProbeBuilder = makeGlobalProbeBuilder([]);
      const refreshBuilder = {
        where: jest.fn().mockReturnThis(),
        update: jest.fn().mockReturnThis(),
        returning: jest.fn().mockResolvedValue([{
          id: 'held-1',
          reservation_expires_at: '2027-05-20T13:30:00.000Z',
        }]),
      };
      const scheduledBuilders = [liveHoldsBuilder, refreshProbeBuilder, refreshBuilder];
      const trx = makeTrx({ estimateBuilder, technicianBuilder, scheduledBuilders });
      db.transaction = jest.fn(async (callback) => callback(trx));

      await expect(slotReservation.reserveSlot({
        estimateId: 'estimate-456',
        slotId: signedSlotId({ estimateId: 'estimate-456', date: '2027-05-20', hhmm: '09:00', techId: 'tech-1', durationMinutes: 90 }),
        selectedFrequency: 'quarterly',
      })).resolves.toEqual({
        scheduledServiceId: 'held-1',
        expiresAt: '2027-05-20T13:30:00.000Z',
      });

      // The refresh update now restamps the identity fields from the
      // CURRENT profile alongside the expiry — this fixture's trx has no
      // .transaction() (catalogLinkForProfile short-circuits to null, as it
      // does for every other test in this file), so service_id/
      // service_key_snapshot resolve to null — but that null is now WRITTEN
      // (clearing the stale row's identity), and service_type is
      // recomputed from the reselected profile, never the stale label.
      expect(refreshBuilder.update).toHaveBeenCalledWith(expect.objectContaining({
        service_id: null,
        service_key_snapshot: null,
        service_type: expect.any(String),
      }));
      const [updateCall] = refreshBuilder.update.mock.calls;
      expect(updateCall[0].service_type).not.toBe('Stale Service Label');
    } finally {
      jest.useRealTimers();
    }
  });

  test('the same-slot refresh probe carries the hold pin when GATE_SLOT_TRAVEL_GAP is on (pre-push P1)', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2027-05-01T15:00:00Z'));
    const savedGate = process.env.GATE_SLOT_TRAVEL_GAP;
    process.env.GATE_SLOT_TRAVEL_GAP = 'true';
    estimateSlotAvailability.resolveEstimateCoords = jest.fn().mockResolvedValue({ lat: 27.545, lng: -82.545 });
    // Only the hold-coords pre-read needs a real estimates row; other
    // pre-transaction reads keep whatever the suite's db mock returns.
    const prevDbImpl = db.getMockImplementation();
    db.mockImplementation((table) => (table === 'estimates'
      ? {
        where: jest.fn().mockReturnThis(),
        first: jest.fn().mockResolvedValue({ id: 'estimate-456', customer_id: null, address: '1 Main St' }),
      }
      : (prevDbImpl ? prevDbImpl(table) : undefined)));
    try {
      const estimateBuilder = makeEstimateBuilder({
        id: 'estimate-456',
        status: 'sent',
        service_interest: 'Generic estimate service',
        address: '1 Main St',
      });
      const technicianBuilder = makeTechnicianBuilder();
      const liveHoldsBuilder = makeLiveHoldsBuilder([{
        id: 'held-1',
        scheduled_date: '2027-05-20',
        window_start: '09:00:00',
        technician_id: 'tech-1',
        estimated_duration_minutes: 90,
        reservation_expires_at: '2027-05-20T13:05:00.000Z',
      }]);
      // Gate on + travel → the guarded-coord date scan (customers join, no
      // overlap SQL) — the same predicate the fresh reserve and commit run.
      const refreshProbeBuilder = makeGlobalProbeBuilder([]);
      refreshProbeBuilder.leftJoin = jest.fn().mockReturnThis();
      const refreshBuilder = {
        where: jest.fn().mockReturnThis(),
        update: jest.fn().mockReturnThis(),
        returning: jest.fn().mockResolvedValue([{ id: 'held-1', reservation_expires_at: '2027-05-20T13:30:00.000Z' }]),
      };
      const scheduledBuilders = [liveHoldsBuilder, refreshProbeBuilder, refreshBuilder];
      const trx = makeTrx({ estimateBuilder, technicianBuilder, scheduledBuilders });
      db.transaction = jest.fn(async (callback) => callback(trx));

      await expect(slotReservation.reserveSlot({
        estimateId: 'estimate-456',
        slotId: signedSlotId({ estimateId: 'estimate-456', date: '2027-05-20', hhmm: '09:00', techId: 'tech-1', durationMinutes: 90 }),
        selectedFrequency: 'quarterly',
      })).resolves.toEqual({ scheduledServiceId: 'held-1', expiresAt: '2027-05-20T13:30:00.000Z' });

      expect(estimateSlotAvailability.resolveEstimateCoords).toHaveBeenCalled();
      expect(refreshProbeBuilder.leftJoin).toHaveBeenCalledWith('customers', 'scheduled_services.customer_id', 'customers.id');
      expect(refreshProbeBuilder.where).toHaveBeenCalledWith('scheduled_services.scheduled_date', '2027-05-20');
      expect(refreshProbeBuilder.whereNotIn).toHaveBeenCalledWith('scheduled_services.id', ['held-1']);
      expect(refreshProbeBuilder.whereRaw).not.toHaveBeenCalled();
      expect(scheduledBuilders).toHaveLength(0);
    } finally {
      jest.useRealTimers();
      db.mockImplementation(prevDbImpl);
      delete estimateSlotAvailability.resolveEstimateCoords;
      if (savedGate === undefined) delete process.env.GATE_SLOT_TRAVEL_GAP;
      else process.env.GATE_SLOT_TRAVEL_GAP = savedGate;
    }
  });

  test('reserveSlot refuses to refresh a hold whose window a COMMITTED visit has since taken (codex P1)', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2027-05-01T15:00:00Z'));
    try {
      const estimateBuilder = makeEstimateBuilder({
        id: 'estimate-456',
        status: 'sent',
        service_interest: 'Generic estimate service',
      });
      const technicianBuilder = makeTechnicianBuilder();
      const liveHoldsBuilder = makeLiveHoldsBuilder([{
        id: 'held-1',
        scheduled_date: '2027-05-20',
        window_start: '09:00:00',
        technician_id: 'tech-1',
        estimated_duration_minutes: 90,
        reservation_expires_at: '2027-05-20T13:05:00.000Z',
      }]);
      // The call-booking writer (the one commit exempt from blocking on
      // holds) landed a visit over the held window AFTER the hold was
      // created. Refreshing would extend a hold commitReservation is
      // guaranteed to reject — the offer→reserve→409 dead-end, moved to
      // the accept click.
      const refreshProbeBuilder = makeGlobalProbeBuilder([{
        id: 'svc-call-booked', technician_id: null, window_start: '09:30:00',
      }]);
      const supersedeBuilder = {
        where: jest.fn().mockReturnThis(),
        whereNull: jest.fn().mockReturnThis(),
        whereNotNull: jest.fn().mockReturnThis(),
        del: jest.fn().mockResolvedValue(1),
      };
      const scheduledBuilders = [liveHoldsBuilder, refreshProbeBuilder, supersedeBuilder];
      const trx = makeTrx({ estimateBuilder, technicianBuilder, scheduledBuilders });
      db.transaction = jest.fn(async (callback) => callback(trx));

      await expect(slotReservation.reserveSlot({
        estimateId: 'estimate-456',
        slotId: signedSlotId({ estimateId: 'estimate-456', date: '2027-05-20', hhmm: '09:00', techId: 'tech-1', durationMinutes: 90 }),
        selectedFrequency: 'quarterly',
      })).rejects.toMatchObject({ code: 'SLOT_UNAVAILABLE' });

      // The probe ran over the held window with the held row excluded,
      // committed visits only.
      expect(refreshProbeBuilder.where).toHaveBeenCalledWith('scheduled_date', '2027-05-20');
      expect(refreshProbeBuilder.whereNotIn).toHaveBeenCalledWith('id', ['held-1']);
      expect(refreshProbeBuilder.whereNotNull).toHaveBeenCalledWith('customer_id');
      expect(refreshProbeBuilder.orWhereNull).toHaveBeenCalledWith('reservation_expires_at');
      // The doomed hold was superseded with releaseReservation's narrow
      // still-uncommitted predicate (a committed row can never match)...
      expect(supersedeBuilder.where).toHaveBeenCalledWith({ id: 'held-1' });
      expect(supersedeBuilder.whereNull).toHaveBeenCalledWith('customer_id');
      expect(supersedeBuilder.whereNotNull).toHaveBeenCalledWith('reservation_expires_at');
      expect(supersedeBuilder.del).toHaveBeenCalledTimes(1);
      // ...and the hold's expiry was NEVER extended: every queued builder
      // was consumed and no refresh UPDATE (or insert) ran.
      expect(scheduledBuilders).toHaveLength(0);
    } finally {
      jest.useRealTimers();
    }
  });

  test('reserveSlot supersedes this estimate\'s live hold for a different slot and books the new one', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2027-05-01T15:00:00Z'));
    try {
      const estimateBuilder = makeEstimateBuilder({
        id: 'estimate-456',
        status: 'sent',
        service_interest: 'Generic estimate service',
      });
      const technicianBuilder = makeTechnicianBuilder();
      const liveHoldsBuilder = makeLiveHoldsBuilder([{
        id: 'held-old',
        scheduled_date: '2027-05-19',
        window_start: '11:00:00',
        technician_id: 'tech-1',
        estimated_duration_minutes: 90,
        reservation_expires_at: '2027-05-19T15:05:00.000Z',
      }]);
      const deleteBuilder = makeDeleteBuilder();
      const conflictBuilder = makeConflictBuilder(null);
      const insertBuilder = makeInsertBuilder({
        id: 'scheduled-new',
        reservation_expires_at: '2027-05-20T13:15:00.000Z',
      });
      const scheduledBuilders = [liveHoldsBuilder, deleteBuilder, conflictBuilder, makeGlobalProbeBuilder([]), insertBuilder];
      const trx = makeTrx({ estimateBuilder, technicianBuilder, scheduledBuilders });
      db.transaction = jest.fn(async (callback) => callback(trx));

      await expect(slotReservation.reserveSlot({
        estimateId: 'estimate-456',
        slotId: signedSlotId({ estimateId: 'estimate-456', date: '2027-05-20', hhmm: '09:00', techId: 'tech-1', durationMinutes: 90 }),
        selectedFrequency: 'quarterly',
      })).resolves.toEqual({
        scheduledServiceId: 'scheduled-new',
        expiresAt: '2027-05-20T13:15:00.000Z',
      });

      // The stale hold was released inside the txn before the conflict check.
      expect(deleteBuilder.whereIn).toHaveBeenCalledWith('id', ['held-old']);
      expect(deleteBuilder.del).toHaveBeenCalledTimes(1);
      expect(insertBuilder.insert).toHaveBeenCalledWith(expect.objectContaining({
        scheduled_date: '2027-05-20',
        window_start: '09:00:00',
      }));
    } finally {
      jest.useRealTimers();
    }
  });

  test('reselecting a same-total offer replaces stale combined member allowances', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2027-05-01T15:00:00Z'));
    const capabilities = jest.spyOn(require('../services/technician-capabilities'), 'assertCapabilitiesActive')
      .mockResolvedValue();
    try {
      const oldMix = { version: 2, services: ['pest_control', 'lawn_care'], durations: [30, 40], durationMinutes: 70 };
      const newMix = { ...oldMix, durations: [40, 30] };
      estimateSlotAvailability.resolveEstimateSlotProfile.mockReturnValueOnce({
        durationMinutes: 70, serviceLabel: 'Pest Control + Lawn Care', reservationServiceMix: newMix,
        services: [{ service: 'pest_control', visitsPerYear: 4 }, { service: 'lawn_care', visitsPerYear: 6 }],
      });
      const liveHoldsBuilder = makeLiveHoldsBuilder([{
        id: 'held-stale', scheduled_date: '2027-05-20', window_start: '09:00:00', technician_id: 'tech-1',
        estimated_duration_minutes: 70, reservation_service_mix: oldMix,
      }]);
      const deleted = makeDeleteBuilder();
      const inserted = makeInsertBuilder({ id: 'held-fresh', reservation_expires_at: '2027-05-20T13:15:00.000Z' });
      const trx = makeTrx({
        estimateBuilder: makeEstimateBuilder({ id: 'estimate-456', status: 'sent' }),
        technicianBuilder: makeTechnicianBuilder(),
        scheduledBuilders: [liveHoldsBuilder, deleted, makeConflictBuilder(null), makeGlobalProbeBuilder([]), inserted],
      });
      db.transaction = jest.fn(async callback => callback(trx));
      await expect(slotReservation.reserveSlot({ estimateId: 'estimate-456', slotId: signedSlotId({
        estimateId: 'estimate-456', date: '2027-05-20', hhmm: '09:00', techId: 'tech-1', durationMinutes: 70,
      }) })).resolves.toMatchObject({ scheduledServiceId: 'held-fresh' });
      expect(deleted.whereIn).toHaveBeenCalledWith('id', ['held-stale']);
      expect(deleted.del).toHaveBeenCalledTimes(1);
      expect(inserted.insert).toHaveBeenCalledWith(expect.objectContaining({ reservation_service_mix: newMix }));
    } finally { capabilities.mockRestore(); jest.useRealTimers(); }
  });

  test('reserveSlot: a COMMITTED visit the tech/zone checks never see blocks the hold (global probe, round-3 P1)', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2027-05-01T15:00:00Z'));
    try {
      const estimateBuilder = makeEstimateBuilder({
        id: 'estimate-456',
        status: 'sent',
        service_interest: 'Generic estimate service',
      });
      const technicianBuilder = makeTechnicianBuilder();
      // Narrow checks pass (no same-tech row, zone unresolved in this
      // harness) — but a committed DIFFERENT-tech visit overlaps. A hold
      // stacked over it would be the offer→409 dead-end at accept time.
      const globalProbeBuilder = makeGlobalProbeBuilder([{
        id: 'svc-other-tech', technician_id: 'tech-2', window_start: '09:30:00',
      }]);
      const scheduledBuilders = [makeLiveHoldsBuilder([]), makeConflictBuilder(null), globalProbeBuilder];
      const trx = makeTrx({ estimateBuilder, technicianBuilder, scheduledBuilders });
      db.transaction = jest.fn(async (callback) => callback(trx));

      await expect(slotReservation.reserveSlot({
        estimateId: 'estimate-456',
        slotId: signedSlotId({ estimateId: 'estimate-456', date: '2027-05-20', hhmm: '09:00', techId: 'tech-1', durationMinutes: 90 }),
        selectedFrequency: 'quarterly',
      })).rejects.toMatchObject({ code: 'SLOT_UNAVAILABLE' });

      // No hold row was inserted — every queued builder was consumed and
      // none beyond the probe was requested.
      expect(scheduledBuilders).toHaveLength(0);
    } finally {
      jest.useRealTimers();
    }
  });

  test('commitReservation probes even when no accept-time duration resolves (the narrow check is skipped then)', async () => {
    // Null profile → windowEnd null → the tech-scoped conflict check does
    // not run at all — but graduation still commits real occupancy, so the
    // global probe must still gate it, over the HELD window.
    estimateSlotAvailability.resolveEstimateSlotProfile.mockReturnValueOnce(null);
    const dateProbeBuilder = {
      where: jest.fn().mockReturnThis(),
      first: jest.fn().mockResolvedValue({ scheduled_date: '2027-05-20' }),
    };
    const reservationBuilder = {
      where: jest.fn().mockReturnThis(),
      select: jest.fn().mockReturnThis(),
      forUpdate: jest.fn().mockReturnThis(),
      first: jest.fn().mockResolvedValue({
        id: 'scheduled-123',
        source_estimate_id: 'estimate-456',
        scheduled_date: '2027-05-20',
        window_start: '09:00:00',
        window_end: '10:00:00',
        technician_id: 'tech-1',
        reservation_expires_at: '2027-05-20T13:15:00.000Z',
      }),
    };
    const globalProbeBuilder = makeGlobalProbeBuilder([]);
    const updateBuilder = {
      where: jest.fn().mockReturnThis(),
      update: jest.fn().mockReturnThis(),
      returning: jest.fn().mockResolvedValue([{ id: 'scheduled-123', customer_id: 'customer-1' }]),
    };
    const scheduledBuilders = [dateProbeBuilder, reservationBuilder, globalProbeBuilder, updateBuilder];
    const trx = jest.fn((table) => {
      if (table === 'scheduled_services') return scheduledBuilders.shift();
      // Commit-time eligibility re-check (technician-eligibility.js): the held
      // tech is still assignable in these fixtures.
      if (table === 'technicians') return makeAssignableTechnicianBuilder();
      if (table === 'technician_absences') return { where: () => ({ whereNull: () => ({ first: async () => null }) }) };
      throw new Error(`unexpected table ${table}`);
    });
    trx.raw = jest.fn((sql) => ({ raw: sql }));

    await expect(slotReservation.commitReservation({
      scheduledServiceId: 'scheduled-123',
      customerId: 'customer-1',
      estimate: { id: 'estimate-456', service_interest: 'Pest Control' },
      trx,
    })).resolves.toEqual({ id: 'scheduled-123', customer_id: 'customer-1' });

    // Probe ran over the held window (row.window_end fallback), tech-blind,
    // excluding the graduating row itself.
    expect(globalProbeBuilder.whereRaw).toHaveBeenCalledWith(
      expect.stringContaining('NULLIF(estimated_duration_minutes, 0)'),
      ['10:00:00', 60, '09:00:00'],
    );
    expect(globalProbeBuilder.whereNotIn).toHaveBeenCalledWith('id', ['scheduled-123']);
    expect(globalProbeBuilder.whereNotNull).toHaveBeenCalledWith('customer_id');
  });

  test('commitReservation refuses to graduate over a COMMITTED overlapping visit (tech-blind, round-3 P1)', async () => {
    const dateProbeBuilder = {
      where: jest.fn().mockReturnThis(),
      first: jest.fn().mockResolvedValue({ scheduled_date: '2027-05-20' }),
    };
    const reservationBuilder = {
      where: jest.fn().mockReturnThis(),
      select: jest.fn().mockReturnThis(),
      forUpdate: jest.fn().mockReturnThis(),
      first: jest.fn().mockResolvedValue({
        id: 'scheduled-123',
        source_estimate_id: 'estimate-456',
        scheduled_date: '2027-05-20',
        window_start: '09:00:00',
        window_end: '10:00:00',
        technician_id: 'tech-1',
        reservation_expires_at: '2027-05-20T13:15:00.000Z',
      }),
    };
    const conflictBuilder = {
      where: jest.fn().mockReturnThis(),
      modify: jest.fn(function (callback) {
        callback(this);
        return this;
      }),
      whereNot: jest.fn().mockReturnThis(),
      whereNotIn: jest.fn().mockReturnThis(),
      andWhereRaw: jest.fn().mockReturnThis(),
      andWhere: jest.fn(function (callback) {
        callback(this);
        return this;
      }),
      whereNull: jest.fn().mockReturnThis(),
      orWhereRaw: jest.fn().mockReturnThis(),
      first: jest.fn().mockResolvedValue(null),
    };
    // The rebooker parked an unassigned visit over this window while the
    // customer sat on the accept screen: the tech-scoped narrow check
    // (technician_id = tech-1) never sees the technician-NULL row.
    const globalProbeBuilder = makeGlobalProbeBuilder([{
      id: 'svc-unassigned', technician_id: null, window_start: '09:00:00',
    }]);
    const updateBuilder = {
      where: jest.fn().mockReturnThis(),
      update: jest.fn().mockReturnThis(),
      returning: jest.fn().mockResolvedValue([{ id: 'scheduled-123' }]),
    };
    const scheduledBuilders = [dateProbeBuilder, reservationBuilder, conflictBuilder, globalProbeBuilder, updateBuilder];
    const trx = jest.fn((table) => {
      if (table === 'scheduled_services') return scheduledBuilders.shift();
      // Commit-time eligibility re-check (technician-eligibility.js): the held
      // tech is still assignable in these fixtures.
      if (table === 'technicians') return makeAssignableTechnicianBuilder();
      if (table === 'technician_absences') return { where: () => ({ whereNull: () => ({ first: async () => null }) }) };
      throw new Error(`unexpected table ${table}`);
    });
    trx.raw = jest.fn((sql) => ({ raw: sql }));

    await expect(slotReservation.commitReservation({
      scheduledServiceId: 'scheduled-123',
      customerId: 'customer-1',
      estimate: { id: 'estimate-456', service_interest: 'Pest Control + Lawn Care' },
      serviceMode: 'recurring',
      selectedFrequency: 'quarterly',
      trx,
    })).rejects.toMatchObject({
      code: 'SLOT_UNAVAILABLE',
      slotId: '2027-05-20_09-00_tech-1',
    });
    // The graduation was refused — the row was never updated.
    expect(updateBuilder.update).not.toHaveBeenCalled();
  });

  // ── preLockedDate: the accept-txn pre-lock handshake ─────────────────────
  // The estimate-accept txn takes rung 1 on the hold's date as its FIRST
  // statement (before its estimate/customer row locks) and passes the locked
  // key down. commitReservation must (a) re-take the matching key — a
  // reentrant no-op for the owning txn — and (b) NEVER acquire a different
  // date's key mid-txn when the hold moved: that unsorted second key is the
  // exact inversion the ordering contract bans.

  function makeCommitHarness({ preReadDate, rowDate, preReadTechId = 'tech-1' }) {
    const dateProbeBuilder = {
      where: jest.fn().mockReturnThis(),
      first: jest.fn().mockResolvedValue({ scheduled_date: preReadDate, technician_id: preReadTechId }),
    };
    const reservationBuilder = {
      where: jest.fn().mockReturnThis(),
      select: jest.fn().mockReturnThis(),
      forUpdate: jest.fn().mockReturnThis(),
      first: jest.fn().mockResolvedValue({
        id: 'scheduled-123',
        source_estimate_id: 'estimate-456',
        scheduled_date: rowDate,
        window_start: '09:00:00',
        window_end: '10:00:00',
        technician_id: 'tech-1',
        reservation_expires_at: '2027-05-20T13:15:00.000Z',
      }),
    };
    const updateBuilder = {
      where: jest.fn().mockReturnThis(),
      update: jest.fn().mockReturnThis(),
      returning: jest.fn().mockResolvedValue([{ id: 'scheduled-123', customer_id: 'customer-1' }]),
    };
    const scheduledBuilders = [dateProbeBuilder, reservationBuilder, makeGlobalProbeBuilder([]), updateBuilder];
    const trx = jest.fn((table) => {
      if (table === 'scheduled_services') return scheduledBuilders.shift();
      // Commit-time eligibility re-check (technician-eligibility.js): the held
      // tech is still assignable in these fixtures.
      if (table === 'technicians') return makeAssignableTechnicianBuilder();
      if (table === 'technician_absences') return { where: () => ({ whereNull: () => ({ first: async () => null }) }) };
      throw new Error(`unexpected table ${table}`);
    });
    trx.raw = jest.fn((sql) => ({ raw: sql }));
    const advisoryCalls = () => trx.raw.mock.calls
      .filter((c) => String(c[0]).includes('pg_advisory_xact_lock'))
      .map((c) => c[1]);
    return { trx, scheduledBuilders, reservationBuilder, updateBuilder, advisoryCalls };
  }

  test('commitReservation with a MATCHING preLockedDate proceeds — the re-acquisition is the reentrant no-op', async () => {
    // Null profile keeps the harness narrow (no tech-scoped conflict query);
    // the pre-lock handshake is what is under test.
    estimateSlotAvailability.resolveEstimateSlotProfile.mockReturnValueOnce(null);
    const { trx, updateBuilder, advisoryCalls } = makeCommitHarness({
      preReadDate: '2027-05-20',
      rowDate: '2027-05-20',
    });

    await expect(slotReservation.commitReservation({
      scheduledServiceId: 'scheduled-123',
      customerId: 'customer-1',
      estimate: { id: 'estimate-456', service_interest: 'Pest Control' },
      preLockedDate: '2027-05-20',
      trx,
    })).resolves.toEqual({ id: 'scheduled-123', customer_id: 'customer-1' });

    // The key is still taken here (unconditional — pg advisory xact locks
    // stack for the owning txn), and it is the caller's exact key. The
    // shared invoice mint lock follows BEFORE the row FOR UPDATE
    // (PR #3476: canonical advisory-then-row order with invoice writers).
    expect(advisoryCalls()).toEqual([
      ['slot-reserve', 'occupancy:2027-05-20'],
      ['schedule.invoice.mint', 'scheduled-123'],
    ]);
    expect(updateBuilder.update).toHaveBeenCalledWith(expect.objectContaining({
      customer_id: 'customer-1',
      reservation_expires_at: null,
    }));
  });

  test('capacity commit rejects a changed pre-locked technician without acquiring another fence', async () => {
    const { trx, advisoryCalls, reservationBuilder } = makeCommitHarness({
      preReadDate: '2027-05-20', rowDate: '2027-05-20', preReadTechId: 'tech-2',
    });
    await expect(slotReservation.commitReservation({
      scheduledServiceId: 'scheduled-123', customerId: 'customer-1', trx,
      preparedCapacity: {}, preLockedDate: '2027-05-20', preLockedTechId: 'tech-1',
    })).rejects.toMatchObject({ code: 'RESERVATION_EXPIRED' });
    expect(advisoryCalls()).toEqual([]);
    expect(reservationBuilder.forUpdate).not.toHaveBeenCalled();
  });

  test('commitReservation with a STALE preLockedDate (hold moved dates) fails RESERVATION_EXPIRED without taking ANY lock', async () => {
    const { trx, scheduledBuilders, reservationBuilder, advisoryCalls } = makeCommitHarness({
      preReadDate: '2027-05-21', // moved after the accept txn pre-locked 05-20
      rowDate: '2027-05-21',
    });

    await expect(slotReservation.commitReservation({
      scheduledServiceId: 'scheduled-123',
      customerId: 'customer-1',
      estimate: { id: 'estimate-456', service_interest: 'Pest Control' },
      preLockedDate: '2027-05-20',
      trx,
    })).rejects.toMatchObject({ code: 'RESERVATION_EXPIRED' });

    // The caller holds occupancy:2027-05-20 — acquiring 2027-05-21 here,
    // mid-txn and unsorted, would open the two-key inversion. NO advisory
    // lock was taken, and the row was never even FOR UPDATE'd (the throw
    // fires from the unlocked pre-read).
    expect(advisoryCalls()).toEqual([]);
    expect(reservationBuilder.forUpdate).not.toHaveBeenCalled();
    expect(scheduledBuilders).toHaveLength(3); // only the pre-read builder was consumed
  });

  test('commitReservation re-checks the LOCKED row against the pre-read date (moved between read and FOR UPDATE) — RESERVATION_EXPIRED, never a second key', async () => {
    const { trx, scheduledBuilders, advisoryCalls } = makeCommitHarness({
      preReadDate: '2027-05-20',
      rowDate: '2027-05-21', // moved between the unlocked pre-read and the row lock
    });

    await expect(slotReservation.commitReservation({
      scheduledServiceId: 'scheduled-123',
      customerId: 'customer-1',
      estimate: { id: 'estimate-456', service_interest: 'Pest Control' },
      trx,
    })).rejects.toMatchObject({ code: 'RESERVATION_EXPIRED' });

    // Exactly the pre-read date's key (plus the visit's mint lock, taken
    // before the row lock per PR #3476) — the moved-to date's key never
    // was — and the commit never proceeded past the re-check.
    expect(advisoryCalls()).toEqual([
      ['slot-reserve', 'occupancy:2027-05-20'],
      ['schedule.invoice.mint', 'scheduled-123'],
    ]);
    expect(scheduledBuilders).toHaveLength(2); // probe + update never consumed
  });
});

describe('reserveSlot signed-offer gate (booking-audit round 2)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  // Local mini-harness (the shared builder factories live inside the first
  // describe's scope): estimate row loads fine, and any scheduled_services /
  // technicians touch is observable — the gate must fire before both.
  function makeVerifyHarness() {
    const estimateBuilder = {
      where: jest.fn().mockReturnThis(),
      select: jest.fn().mockReturnThis(),
      forUpdate: jest.fn().mockReturnThis(),
      first: jest.fn().mockResolvedValue({
        id: 'estimate-456',
        status: 'sent',
        service_interest: 'Pest Control',
      }),
    };
    const technicianBuilder = {
      where: jest.fn().mockReturnThis(),
      first: jest.fn().mockResolvedValue({ id: 'tech-1' }),
    };
    const scheduledBuilders = [];
    const trx = jest.fn((table) => {
      if (table === 'estimates') return estimateBuilder;
      if (table === 'technicians') return technicianBuilder;
      if (table === 'scheduled_services') return scheduledBuilders.shift();
      throw new Error(`unexpected table ${table}`);
    });
    trx.raw = jest.fn((sql) => ({ raw: sql }));
    db.transaction = jest.fn(async (callback) => callback(trx));
    return { technicianBuilder, scheduledBuilders };
  }

  test('an UNSIGNED slotId — including a crafted _unassigned one — is rejected before any db work', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2027-05-01T15:00:00Z'));
    db.transaction = jest.fn();
    try {
      for (const bare of ['2027-05-20_09-00_tech-1', '2027-05-20_09-00_unassigned']) {
        await expect(slotReservation.reserveSlot({
          estimateId: 'estimate-456',
          slotId: bare,
        })).rejects.toMatchObject({ code: 'SLOT_UNAVAILABLE' });
      }
      expect(db.transaction).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  test('an EXPIRED offer is rejected before any db work (409 → client refreshes slots)', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2027-05-01T15:00:00Z'));
    db.transaction = jest.fn();
    try {
      const stale = signedSlotId({ estimateId: 'estimate-456', date: '2027-05-20', hhmm: '09:00', techId: 'tech-1' });
      jest.setSystemTime(new Date('2027-05-01T15:46:00Z')); // 46 min later > 45-min TTL
      await expect(slotReservation.reserveSlot({
        estimateId: 'estimate-456',
        slotId: stale,
      })).rejects.toMatchObject({ code: 'SLOT_UNAVAILABLE' });
      expect(db.transaction).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  test('a TAMPERED signature fails the in-txn HMAC before any scheduling query', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2027-05-01T15:00:00Z'));
    try {
      const { technicianBuilder, scheduledBuilders } = makeVerifyHarness();
      const good = signedSlotId({ estimateId: 'estimate-456', date: '2027-05-20', hhmm: '09:00', techId: 'tech-1', durationMinutes: 90 });
      const tampered = good.slice(0, -1) + (good.slice(-1) === 'A' ? 'B' : 'A');
      await expect(slotReservation.reserveSlot({
        estimateId: 'estimate-456',
        slotId: tampered,
      })).rejects.toMatchObject({ code: 'SLOT_UNAVAILABLE' });
      expect(scheduledBuilders).toHaveLength(0);
      expect(technicianBuilder.where).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  test('a CAPACITY-policy offer redeemed with the gate OFF fails the in-txn HMAC — legacy path never books it', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2027-05-01T15:00:00Z'));
    const gate = process.env.GATE_SCHEDULING_CAPACITY;
    delete process.env.GATE_SCHEDULING_CAPACITY;
    try {
      const { technicianBuilder, scheduledBuilders } = makeVerifyHarness();
      const offer = signSlotOffer({ surface: 'estimate', scopeId: 'estimate-456', date: '2027-05-20',
        startMinutes: 9 * 60, technicianId: 'tech-1', durationMinutes: 90, policy: CAPACITY_OFFER_POLICY });
      await expect(slotReservation.reserveSlot({
        estimateId: 'estimate-456',
        slotId: appendOfferToSlotId('2027-05-20_09-00_tech-1', offer),
      })).rejects.toMatchObject({ code: 'SLOT_UNAVAILABLE' });
      expect(scheduledBuilders).toHaveLength(0);
      expect(technicianBuilder.where).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
      if (gate === undefined) delete process.env.GATE_SCHEDULING_CAPACITY;
      else process.env.GATE_SCHEDULING_CAPACITY = gate;
    }
  });

  test('a LEGACY offer redeemed with the gate ON is rejected before the transaction and the cached slot list is invalidated', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2027-05-01T15:00:00Z'));
    const gate = process.env.GATE_SCHEDULING_CAPACITY;
    process.env.GATE_SCHEDULING_CAPACITY = 'true';
    const estimateBuilder = {
      where: jest.fn().mockReturnThis(),
      first: jest.fn().mockResolvedValue({ id: 'estimate-456', status: 'sent', address: '1 Main St', service_interest: 'Pest Control' }),
    };
    const emptyBuilder = { where: jest.fn().mockReturnThis(), first: jest.fn().mockResolvedValue(null) };
    db.mockImplementation((table) => (table === 'estimates' ? estimateBuilder : emptyBuilder));
    db.transaction = jest.fn();
    estimateSlotAvailability.resolveEstimateCoords = jest.fn().mockResolvedValue({ lat: 27.4217, lng: -82.4065 });
    const travel = jest.spyOn(require('../services/route-optimizer'), 'createSchedulingTravel');
    try {
      await expect(slotReservation.reserveSlot({
        estimateId: 'estimate-456',
        slotId: signedSlotId({ estimateId: 'estimate-456', date: '2027-05-20', hhmm: '09:00', techId: 'tech-1', durationMinutes: 90 }),
      })).rejects.toMatchObject({ code: 'SLOT_UNAVAILABLE', reason: 'invalid_offer' });
      expect(db.transaction).not.toHaveBeenCalled();
      expect(travel).not.toHaveBeenCalled();
      // Pre-transaction rejections must still drop the wrapper cache so the
      // public 409 recovery payload re-signs fresh slots instead of re-serving
      // the stale list (codex #4346 P2), without flushing unrelated estimates.
      expect(estimateSlotAvailability.invalidateEstimate).toHaveBeenCalledWith('estimate-456');
      expect(estimateSlotAvailability.invalidateAllEstimates).not.toHaveBeenCalled();
    } finally {
      travel.mockRestore();
      delete estimateSlotAvailability.resolveEstimateCoords;
      db.mockReset();
      jest.useRealTimers();
      if (gate === undefined) delete process.env.GATE_SCHEDULING_CAPACITY;
      else process.env.GATE_SCHEDULING_CAPACITY = gate;
    }
  });

  test('an offer signed for ANOTHER estimate is rejected (scope binding)', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2027-05-01T15:00:00Z'));
    try {
      const { scheduledBuilders } = makeVerifyHarness();
      await expect(slotReservation.reserveSlot({
        estimateId: 'estimate-456',
        slotId: signedSlotId({ estimateId: 'estimate-OTHER', date: '2027-05-20', hhmm: '09:00', techId: 'tech-1', durationMinutes: 90 }),
      })).rejects.toMatchObject({ code: 'SLOT_UNAVAILABLE' });
      expect(scheduledBuilders).toHaveLength(0);
    } finally {
      jest.useRealTimers();
    }
  });

  test('a RETIMED signed offer (same estimate, shifted start) fails the HMAC', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2027-05-01T15:00:00Z'));
    try {
      const { scheduledBuilders } = makeVerifyHarness();
      // Take a legitimate 09:00 offer's exp+sig and splice them onto 10:00.
      const good = signedSlotId({ estimateId: 'estimate-456', date: '2027-05-20', hhmm: '09:00', techId: 'tech-1', durationMinutes: 90 });
      const [, exp, sig] = good.match(/^(?:.+?)\.(\d+)\.(.+)$/).slice(0);
      await expect(slotReservation.reserveSlot({
        estimateId: 'estimate-456',
        slotId: `2027-05-20_10-00_tech-1.${exp}.${sig}`,
      })).rejects.toMatchObject({ code: 'SLOT_UNAVAILABLE' });
      expect(scheduledBuilders).toHaveLength(0);
    } finally {
      jest.useRealTimers();
    }
  });

  test('an impossible calendar date (2027-09-31) is INVALID_SLOT_ID even when signed', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2027-05-01T15:00:00Z'));
    db.transaction = jest.fn();
    try {
      await expect(slotReservation.reserveSlot({
        estimateId: 'estimate-456',
        slotId: signedSlotId({ estimateId: 'estimate-456', date: '2027-09-31', hhmm: '09:00', techId: 'tech-1' }),
      })).rejects.toMatchObject({ code: 'INVALID_SLOT_ID' });
      expect(db.transaction).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  test('parseSlotId still reads SIGNED ids (accept-time reservation lookup) and rejects fake dates', () => {
    const { parseSlotId } = slotReservation._internals;
    const signed = signedSlotId({ estimateId: 'e', date: '2027-05-20', hhmm: '09:00', techId: 'tech-1' });
    expect(parseSlotId(signed)).toMatchObject({
      date: '2027-05-20',
      windowStart: '09:00:00',
      techId: 'tech-1',
      offerExp: expect.any(Number),
      offerSig: expect.any(String),
    });
    // Unsigned base ids still PARSE (enforcement is reserveSlot's job).
    expect(parseSlotId('2027-05-20_09-00_unassigned')).toMatchObject({
      date: '2027-05-20', techId: null, offerExp: null, offerSig: null,
    });
    expect(parseSlotId('2027-09-31_09-00_tech-1')).toBeNull();
    expect(parseSlotId('2027-02-29_09-00_tech-1')).toBeNull(); // 2027 is not a leap year
  });
});

describe('scheduled service reservation hold migration', () => {
  test('up allows customer_id to be null while a reservation is uncommitted', async () => {
    const knex = { raw: jest.fn(async () => {}) };

    await reservationHoldMigration.up(knex);

    expect(knex.raw.mock.calls.map(([sql]) => sql).join('\n')).toContain(
      'ALTER COLUMN customer_id DROP NOT NULL'
    );
  });

  test('down clears uncommitted reservation holds before restoring NOT NULL', async () => {
    const chain = {
      whereNull: jest.fn().mockReturnThis(),
      whereNotNull: jest.fn().mockReturnThis(),
      del: jest.fn().mockResolvedValue(1),
    };
    const knex = jest.fn(() => chain);
    knex.raw = jest.fn(async () => {});

    await reservationHoldMigration.down(knex);

    expect(knex).toHaveBeenCalledWith('scheduled_services');
    expect(chain.whereNull).toHaveBeenCalledWith('customer_id');
    expect(chain.whereNotNull).toHaveBeenCalledWith('reservation_expires_at');
    expect(chain.del).toHaveBeenCalledTimes(1);
    expect(knex.raw.mock.calls.map(([sql]) => sql).join('\n')).toContain(
      'ALTER COLUMN customer_id SET NOT NULL'
    );
  });
});

describe('releaseExpiredReservations', () => {
  test('never deletes a committed row — stale expiry is cleared under the date occupancy lock, not swept', async () => {
    // Committed rows carry no scheduled_date here, so the per-date lock and
    // collision probe short-circuit (their contracts live in occupancy.js).
    const committed = [{ id: 'visit-a', scheduled_date: null }, { id: 'visit-b', scheduled_date: null }];
    const swept = [
      { id: 'hold-1', source_estimate_id: '11111111-1111-4111-8111-111111111111', scheduled_date: '2026-11-10', window_start: '09:00:00', created_at: '2026-11-05T14:00:00Z' },
      { id: 'hold-2', source_estimate_id: null, scheduled_date: '2026-11-10', window_start: '10:00:00', created_at: '2026-11-05T14:01:00Z' },
      { id: 'hold-3', source_estimate_id: '22222222-2222-4222-8222-222222222222', scheduled_date: '2026-11-11', window_start: '13:30:00', created_at: '2026-11-05T14:02:00Z' },
    ];

    const selectChain = {
      where: jest.fn(() => selectChain),
      whereNotNull: jest.fn(() => selectChain),
      select: jest.fn(async () => committed),
    };
    const trxChain = {
      whereIn: jest.fn(() => trxChain),
      where: jest.fn(() => trxChain),
      whereNotNull: jest.fn(() => trxChain),
      whereNull: jest.fn(() => trxChain),
      whereRaw: jest.fn(() => trxChain),
      modify: jest.fn((fn) => { fn(trxChain); return trxChain; }),
      update: jest.fn(() => trxChain),
      returning: jest.fn(async () => committed),
    };
    const trx = jest.fn(() => trxChain);
    trx.raw = jest.fn(async () => {});
    const delChain = {
      // The grace-shifted cutoff is SQL, not a JS-computed Date, so app/DB
      // clock skew can't sweep a hold the DB still considers in-grace.
      whereRaw: jest.fn(() => delChain),
      where: jest.fn(() => delChain),
      whereNull: jest.fn(() => delChain),
      // DELETE ... RETURNING: the deleted holds, for their end records and the stuck alert.
      del: jest.fn(async () => swept),
    };
    db.mockImplementationOnce(() => selectChain) // expired-committed SELECT
      .mockImplementationOnce(() => delChain);   // uncommitted-hold DELETE
    db.transaction = jest.fn(async (fn) => fn(trx));

    const out = await slotReservation.releaseExpiredReservations();
    expect(out).toEqual({ rescued: 2, released: 3 });

    // Pass 1: committed rows (customer_id NOT NULL) get the stray timestamp
    // CLEARED via UPDATE inside a transaction — never deleted.
    expect(selectChain.whereNotNull).toHaveBeenCalledWith('customer_id');
    expect(db.transaction).toHaveBeenCalledTimes(1);
    expect(trxChain.update).toHaveBeenCalledWith(
      expect.objectContaining({ reservation_expires_at: null }),
    );
    expect(trxChain.returning).toHaveBeenCalled();
    expect(delChain.whereRaw).toHaveBeenCalledWith(
      'reservation_expires_at < NOW() - make_interval(mins => ?)',
      [expect.any(Number)],
    );

    // Pass 2: the DELETE is scoped to uncommitted holds only.
    expect(delChain.whereNull).toHaveBeenCalledWith('customer_id');
    expect(delChain.del).toHaveBeenCalledWith(['id', 'source_estimate_id', 'scheduled_date', 'window_start', 'created_at']);
    // Every deleted hold goes to the stuck alert, which records each estimate hold's end.
    expect(require('../services/estimate-stuck-alert').noteExpiredHolds).toHaveBeenCalledWith(swept);
  });

  test('a sweep that deleted nothing reports 0 and wakes no alert', async () => {
    const stuck = require('../services/estimate-stuck-alert');
    stuck.noteExpiredHolds.mockClear();
    const selectChain = {
      where: jest.fn(() => selectChain),
      whereNotNull: jest.fn(() => selectChain),
      select: jest.fn(async () => []),
    };
    const delChain = {
      whereRaw: jest.fn(() => delChain),
      whereNull: jest.fn(() => delChain),
      del: jest.fn(async () => []),
    };
    db.mockImplementationOnce(() => selectChain).mockImplementationOnce(() => delChain);
    await expect(slotReservation.releaseExpiredReservations()).resolves.toEqual({ rescued: 0, released: 0 });
    expect(stuck.noteExpiredHolds).not.toHaveBeenCalled();
  });
});

// Codex push-audit P1 on #4663: reserveSlot/commitReservation must fail
// closed (SLOT_UNAVAILABLE) rather than admitting a window against the
// guessed fixed constants when booking_config has NEVER been successfully
// read — otherwise a fresh process whose first read fails would silently
// treat every reservation as unrestricted (e.g. admitting an 11:00 booking
// against a configured 11:00-12:00 lunch) until some later read succeeds.
// Isolated in its own module registry (jest.resetModules()) so
// customer-windows.js's cache genuinely starts unknown — the rest of this
// file's tests establish a known (successful, if empty) config the moment
// they run, and that cache is shared module state for the whole file.
describe('reserveSlot/commitReservation fail closed when booking_config has never been read (push-audit P1 on #4663)', () => {
  let isolatedDb;
  let isolatedSlotReservation;

  beforeEach(() => {
    jest.resetModules();
    isolatedDb = require('../models/db');
    isolatedDb.mockImplementation((table) => {
      if (table === 'booking_config') throw new Error('simulated booking_config read failure');
      throw new Error(`unexpected table ${table}`);
    });
    isolatedSlotReservation = require('../services/slot-reservation');
  });

  test('reserveSlot rejects SLOT_UNAVAILABLE before any other query', async () => {
    // The fail-closed check runs before parseSlotId/verifySlotOffer, so
    // this never needs to be a validly-signed offer.
    await expect(isolatedSlotReservation.reserveSlot({
      estimateId: 'estimate-456', slotId: '2027-05-20_09-00_tech-1.exp.sig',
    })).rejects.toMatchObject({ code: 'SLOT_UNAVAILABLE' });
    // Only the booking_config attempt — parseSlotId/verifySlotOffer and every
    // later query never ran.
    expect(isolatedDb).toHaveBeenCalledTimes(1);
    expect(isolatedDb).toHaveBeenCalledWith('booking_config');
  });

  test('commitReservation rejects SLOT_UNAVAILABLE before any other query', async () => {
    await expect(isolatedSlotReservation.commitReservation({
      scheduledServiceId: 'scheduled-123', customerId: 'customer-1',
      estimate: { id: 'estimate-456', service_interest: 'Pest Control' },
    })).rejects.toMatchObject({ code: 'SLOT_UNAVAILABLE' });
    expect(isolatedDb).toHaveBeenCalledTimes(1);
    expect(isolatedDb).toHaveBeenCalledWith('booking_config');
  });

  // Codex push-audit P1 on #4663 (a later round, on the fail-closed commit
  // above): estimate acceptance and one-tap purchase call commitReservation
  // with an ACTIVE trx already holding scheduling locks. Reading
  // booking_config through the global pool on a cache miss there would try
  // to check out a SECOND pooled connection while the first sits held —
  // under load (every other connection similarly blocked behind those same
  // locks) that second checkout can stall until it times out. Must read
  // through the supplied trx instead.
  test('commitReservation with a caller-supplied trx reads booking_config through THAT trx, never the global pool', async () => {
    const trxMock = jest.fn((table) => {
      if (table === 'booking_config') return { first: jest.fn().mockResolvedValue(undefined) };
      throw new Error(`unexpected trx table ${table}`);
    });
    trxMock.isTransaction = true;
    // savepointRead (utils/savepoint-read.js) isolates the read in its own
    // SAVEPOINT whenever conn.isTransaction — exercise that path too.
    trxMock.raw = jest.fn().mockResolvedValue(undefined);
    // Fails later for an unrelated reason (no further trx table mocks
    // wired) — this test only cares that the fail-closed check passed and
    // that booking_config was read through trx, not isolatedDb.
    await expect(isolatedSlotReservation.commitReservation({
      scheduledServiceId: 'scheduled-123', customerId: 'customer-1',
      estimate: { id: 'estimate-456', service_interest: 'Pest Control' },
      trx: trxMock,
    })).rejects.toThrow();
    expect(isolatedDb).not.toHaveBeenCalledWith('booking_config');
    expect(trxMock).toHaveBeenCalledWith('booking_config');
  });

  // Codex push-audit P1 on #4663 (a later round, on the trx-routing fix
  // above): a caught JS error does NOT undo what PostgreSQL itself did — a
  // failed statement aborts the rest of that transaction until a ROLLBACK
  // (or, scoped tighter, a ROLLBACK TO SAVEPOINT). Reading booking_config
  // through the caller's trx without a savepoint would poison every later
  // query on that same trx (breaking estimate acceptance/one-tap purchase
  // entirely) the moment this optional read failed.
  test('a failing booking_config read on a caller-supplied trx rolls back to a savepoint, never poisoning the caller\'s transaction', async () => {
    const rawCalls = [];
    const trxMock = jest.fn((table) => {
      if (table === 'booking_config') throw new Error('simulated booking_config read failure');
      throw new Error(`unexpected trx table ${table}`);
    });
    trxMock.isTransaction = true;
    trxMock.raw = jest.fn(async (sql) => { rawCalls.push(sql); });
    await expect(isolatedSlotReservation.commitReservation({
      scheduledServiceId: 'scheduled-123', customerId: 'customer-1',
      estimate: { id: 'estimate-456', service_interest: 'Pest Control' },
      trx: trxMock,
    })).rejects.toMatchObject({ code: 'SLOT_UNAVAILABLE' });
    expect(rawCalls.some((sql) => /^SAVEPOINT /.test(sql))).toBe(true);
    expect(rawCalls.some((sql) => /^ROLLBACK TO SAVEPOINT /.test(sql))).toBe(true);
    expect(rawCalls.some((sql) => /^RELEASE SAVEPOINT /.test(sql))).toBe(true);
  });
});

// Codex r4 P2 on #4663: capacity-mode commits enforced the day-end bound
// only via verifyArrivalCapacity/placementFitsShift, which checks the FIXED
// SHIFT.endMinutes fallback (18:00) — never a preserved, non-18:00
// booking_config.day_end override. commitReservation's own day-end checks
// (the "day-end bound" describe above) now run unconditionally, in BOTH
// capacity modes. Isolated in its own module registry (jest.resetModules())
// for the same reason as the fail-closed describe above: this file's
// customer-windows.js cache is warmed by earlier tests' default (empty)
// booking_config and would otherwise mask a configured override for the
// rest of the file's run (the 60s TTL outlives the whole suite).
describe('commitReservation enforces a configured close in capacity mode (Codex r4 P2 on #4663)', () => {
  let isolatedSlotReservation;

  beforeEach(() => {
    jest.resetModules();
    isolatedSlotReservation = require('../services/slot-reservation');
  });

  function wire({ windowStart, windowEnd, dayEnd }) {
    const dateProbeBuilder = { where: jest.fn().mockReturnThis(), first: jest.fn().mockResolvedValue({ scheduled_date: '2027-05-20' }) };
    const reservationBuilder = {
      where: jest.fn().mockReturnThis(), select: jest.fn().mockReturnThis(), forUpdate: jest.fn().mockReturnThis(),
      first: jest.fn().mockResolvedValue({
        id: 'scheduled-123', source_estimate_id: 'estimate-456', scheduled_date: '2027-05-20',
        window_start: windowStart, window_end: windowEnd, technician_id: 'tech-1',
        reservation_expires_at: '2027-05-20T13:15:00.000Z',
        // Capacity-mode hold, independent of the (unset in this describe)
        // GATE_SCHEDULING_CAPACITY env — matches a hold minted while the
        // gate was on and later accepted after it flipped off.
        reservation_policy_version: 2,
        // Must match the mocked resolveEstimateSlotProfile's durationMinutes
        // (90) — resolveReservationServiceProfile's own duration-unchanged
        // guard for a version-2 hold throws service_duration_changed
        // otherwise, before this test's day-end check is ever reached.
        estimated_duration_minutes: 90,
      }),
    };
    const updateBuilder = { where: jest.fn().mockReturnThis(), update: jest.fn().mockReturnThis(), returning: jest.fn() };
    const bookingConfigBuilder = { first: jest.fn().mockResolvedValue({ day_end: dayEnd, lunch_start: null, lunch_end: null }) };
    const scheduledBuilders = [dateProbeBuilder, reservationBuilder, updateBuilder];
    const techBuilder = { where: jest.fn(function chain() { return this; }), forShare: jest.fn(function chain() { return this; }),
      first: jest.fn().mockResolvedValue({ id: 'tech-1', employment_status: 'active', field_dispatchable: true }) };
    const trx = jest.fn((table) => {
      if (table === 'scheduled_services') return scheduledBuilders.shift();
      if (table === 'technicians') return techBuilder;
      if (table === 'booking_config') return bookingConfigBuilder;
      if (table === 'technician_absences') return { where: () => ({ whereNull: () => ({ first: async () => null }) }) };
      throw new Error(`unexpected table ${table}`);
    });
    trx.raw = jest.fn((sql) => ({ raw: sql }));
    trx.isTransaction = true;
    return { trx, updateBuilder };
  }
  const commit = (trx) => isolatedSlotReservation.commitReservation({
    scheduledServiceId: 'scheduled-123', customerId: 'customer-1', paymentMethodPreference: 'card_on_file',
    estimatedPrice: 219.6, estimate: { id: 'estimate-456', service_interest: 'Pest Control' }, trx,
  });

  // The mocked resolveEstimateSlotProfile (re-registered fresh after
  // jest.resetModules(), same factory as the top of this file) always
  // resolves durationMinutes: 90 regardless of the stored row's window_end
  // — a 16:00 start + that accepted 90-minute profile ends at 17:30,
  // comfortably inside the fixed 18:00 shift but past a configured 16:00
  // close.
  test('a 16:00 hold whose accepted 90-minute profile ends at 17:30 is refused once booking_config.day_end is configured to 16:00, even though placementFitsShift\'s fixed 18:00 alone would admit it', async () => {
    jest.useFakeTimers(); jest.setSystemTime(new Date('2027-05-01T15:00:00Z'));
    try {
      const { trx, updateBuilder } = wire({ windowStart: '16:00:00', windowEnd: '17:30:00', dayEnd: '16:00:00' });
      await expect(commit(trx)).rejects.toMatchObject({ code: 'SLOT_UNAVAILABLE', message: 'slot runs past the end of the working day' });
      expect(updateBuilder.update).not.toHaveBeenCalled();
    } finally { jest.useRealTimers(); }
  });

  // Full success needs verifyArrivalCapacity + findInterviewConflicts (both
  // real, Postgres-backed functions imported by direct destructuring, not a
  // lazy require() — not spy-able after the fact, and out of scope for this
  // lightweight commit-path harness; the Postgres suites cover the full
  // capacity-mode commit path end to end). This asserts the narrower claim:
  // the SAME hold that the previous test's 16:00 close rejects at the
  // day-end check is NOT rejected there once the close is the default
  // 18:00 — whatever it fails on afterward is a different, expected gap in
  // this mock (a real DB call this harness doesn't wire).
  test('the same 16:00 hold is not rejected by the day-end check once booking_config.day_end is the default 18:00', async () => {
    jest.useFakeTimers(); jest.setSystemTime(new Date('2027-05-01T15:00:00Z'));
    try {
      const { trx, updateBuilder } = wire({ windowStart: '16:00:00', windowEnd: '17:30:00', dayEnd: '18:00:00' });
      await expect(commit(trx)).rejects.not.toMatchObject({ message: 'slot runs past the end of the working day' });
      expect(updateBuilder.update).not.toHaveBeenCalled();
    } finally { jest.useRealTimers(); }
  });
});

describe('global estimate cache invalidation on hold lifecycle writes', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test('releaseReservation and releaseEstimateHolds flush all estimate caches when rows are deleted', async () => {
    const delBuilder = {
      where: jest.fn().mockReturnThis(),
      whereNull: jest.fn().mockReturnThis(),
      whereNotNull: jest.fn().mockReturnThis(),
      del: jest.fn().mockResolvedValueOnce(1).mockResolvedValueOnce(0).mockResolvedValueOnce(2),
    };
    db.mockReturnValue(delBuilder);
    const r1 = await slotReservation.releaseReservation({ scheduledServiceId: 'hold-1', estimateId: 'est-1' });
    expect(r1).toEqual({ released: true });
    expect(estimateSlotAvailability.invalidateAllEstimates).toHaveBeenCalledTimes(1);

    // No-op delete does not unnecessarily flush.
    const r2 = await slotReservation.releaseReservation({ scheduledServiceId: 'hold-missing', estimateId: 'est-1' });
    expect(r2).toEqual({ released: false });
    expect(estimateSlotAvailability.invalidateAllEstimates).toHaveBeenCalledTimes(1);

    const r3 = await slotReservation.releaseEstimateHolds({ estimateId: 'est-2' });
    expect(r3).toEqual({ released: 2 });
    expect(estimateSlotAvailability.invalidateAllEstimates).toHaveBeenCalledTimes(2);
  });

  test('transactional releaseEstimateHolds defers cache flush until the outer transaction commits', async () => {
    let resolveCommit;
    const executionPromise = new Promise((resolve) => { resolveCommit = resolve; });
    const trx = jest.fn(() => ({
      where: jest.fn().mockReturnThis(),
      whereNull: jest.fn().mockReturnThis(),
      whereNotNull: jest.fn().mockReturnThis(),
      del: jest.fn().mockResolvedValue(1),
    }));
    trx.isTransaction = true;
    trx.executionPromise = executionPromise;

    const r = await slotReservation.releaseEstimateHolds({ estimateId: 'est-tx', database: trx });
    expect(r).toEqual({ released: 1 });
    expect(estimateSlotAvailability.invalidateAllEstimates).not.toHaveBeenCalled();

    resolveCommit();
    await executionPromise;
    await new Promise((resolve) => setImmediate(resolve));
    expect(estimateSlotAvailability.invalidateAllEstimates).toHaveBeenCalledTimes(1);
  });

  test('nested savepoint rollback does not flush caches even when the outer transaction commits', async () => {
    let resolveOuter;
    let rejectSavepoint;
    const outerPromise = new Promise((resolve) => { resolveOuter = resolve; });
    const savepointPromise = new Promise((_resolve, reject) => { rejectSavepoint = reject; });
    const outerTrx = { isTransaction: true, executionPromise: outerPromise };
    const savepointTrx = jest.fn(() => ({
      where: jest.fn().mockReturnThis(),
      whereNull: jest.fn().mockReturnThis(),
      whereNotNull: jest.fn().mockReturnThis(),
      del: jest.fn().mockResolvedValue(1),
    }));
    savepointTrx.isTransaction = true;
    savepointTrx.executionPromise = savepointPromise;
    savepointTrx.parentTransaction = outerTrx;

    await slotReservation.releaseEstimateHolds({ estimateId: 'est-sp', database: savepointTrx });
    rejectSavepoint(new Error('savepoint rolled back'));
    resolveOuter();
    await outerPromise;
    await new Promise((resolve) => setImmediate(resolve));
    expect(estimateSlotAvailability.invalidateAllEstimates).not.toHaveBeenCalled();
  });
});
