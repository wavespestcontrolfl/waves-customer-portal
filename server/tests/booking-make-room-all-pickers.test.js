/**
 * Unit coverage for PR: Make Room across all customer picker lanes (/book, /reschedule,
 * /reservice, /inspection, commercial-first-visit) plus opt-in saving-pass fallback.
 *
 * Uses synthetic Sarasota-area coordinates and synthetic test ids only (no customer PII).
 */
const { mintSlotOfferField } = require('../utils/slot-offer-token');
const { _internals: bookingInternals } = require('../routes/booking');

const DAY1 = '2027-06-15';
const DAY2 = '2027-06-16';
const TECH = 'tech-1';
const SYNTH_HOME = { lat: 27.38, lng: -82.48 };
const LOC_NEAR_A = { lat: 27.39, lng: -82.49 };
const LOC_MID_B = { lat: 27.40, lng: -82.50 };
const LOC_NEW = { lat: 27.395, lng: -82.495 };
const LOC_FAR_C = { lat: 27.45, lng: -82.55 };

const POINT_OF = new Map([
  ['visit-a', LOC_MID_B],
  ['visit-b', LOC_FAR_C],
  ['visit-c', LOC_NEAR_A],
  ['visit-d', LOC_MID_B],
]);

function key(p) {
  return `${p.lat.toFixed(4)},${p.lng.toFixed(4)}`;
}

// Synthetic leg durations designed cleanly so:
//  - Taking 09:00 before B adds tiny detour (5 min)
//  - Taking free 11:00 after B adds large detour (40 min)
function buildSynthLegMin() {
  const legs = new Map([
    [`${key(LOC_NEAR_A)}->${key(LOC_MID_B)}`, 10],
    [`${key(LOC_NEAR_A)}->${key(LOC_NEW)}`, 11],
    [`${key(LOC_NEW)}->${key(LOC_MID_B)}`, 4],
    [`${key(LOC_MID_B)}->${key(LOC_FAR_C)}`, 10],
    [`${key(LOC_MID_B)}->${key(LOC_NEW)}`, 20],
    [`${key(LOC_NEW)}->${key(LOC_FAR_C)}`, 30],
    [`${key(LOC_FAR_C)}->${key(LOC_NEW)}`, 30],
    [`${key(LOC_NEW)}->${key(LOC_NEAR_A)}`, 20],
    [`${key(LOC_FAR_C)}->${key(LOC_NEAR_A)}`, 10],
    [`${key(SYNTH_HOME)}->${key(LOC_NEAR_A)}`, 5],
    [`${key(SYNTH_HOME)}->${key(LOC_MID_B)}`, 8],
    [`${key(SYNTH_HOME)}->${key(LOC_NEW)}`, 7],
    [`${key(SYNTH_HOME)}->${key(LOC_FAR_C)}`, 15],
  ]);
  return (from, to) => {
    const k = `${key(from)}->${key(to)}`;
    if (legs.has(k)) return legs.get(k);
    if (key(from) === key(to)) return 0;
    return 12;
  };
}

function fakeConn() {
  const fn = jest.fn(() => ({ insert: jest.fn(async () => undefined) }));
  fn.raw = jest.fn(async () => undefined);
  return fn;
}

function makeOfferDeps({ rows, toldIds = [] } = {}) {
  const told = new Set(toldIds);
  const legMin = buildSynthLegMin();
  const stopWithCoords = rows.map((r) => {
    const p = POINT_OF.get(r.id) || LOC_MID_B;
    return { ...r, lat: p.lat, lng: p.lng };
  });
  return {
    loadDayStops: async (_conn, dateStr) => stopWithCoords.filter((r) => r.scheduled_date === dateStr),
    loadDayContext: async (_conn, dateStr) => ({
      allRows: stopWithCoords.filter((r) => r.scheduled_date === dateStr),
      toldIds: told,
    }),
    fixedReason: (row, day) => {
      if (!row?.is_recurring) return 'first_or_one_time';
      if (told.has(row.id)) return 'time_told';
      void day;
      return null;
    },
    skipReason: () => null,
    loadBlocks: async () => [],
    loadPref: async () => null,
    legMin,
    loadTechStartPoints: async () => new Map([[TECH, SYNTH_HOME]]),
    homeFromMap: (map, techId) => map.get(String(techId)) || SYNTH_HOME,
    loadArrivalRouteContext: async (_args) => ({ rows: stopWithCoords }),
    evaluateArrivalPlacement: () => ({ feasible: true, detourMinutes: 5 }),
    arrivalWindowsOn: () => true,
    getReminderPrefs: async () => ({
      smsEnabled: true,
      serviceReminder72h: true,
      serviceReminder24h: true,
      reminder72hChannel: 'sms',
      reminder24hChannel: 'sms',
    }),
    resolve72hChannel: async () => 'sms',
    assignableTechIds: async () => [TECH],
    absentTechDays: async () => new Set(),
    getBlackoutDates: async () => new Set(),
    capacityOn: () => false,
    customerMaxDetourMinutes: () => 30,
    zoneRouteDaysLive: () => false,
    inactiveCapabilities: async () => [],
    techBlind: () => false,
    closeMin: 17 * 60,
    ownHoldIds: async () => new Set(),
    otherChainClash: async () => false,
    makeRoomMovedIds: async () => new Set(),
    travelGapEnabled: () => false,
    travelGapConflicts: () => false,
    stopExpectedMinutesSync: (_r, fallback) => fallback || 60,
    ensureCatalogLoaded: async () => undefined,
    multiTechConfirmLive: () => false,
    emptyHourOn: () => false,
    shiftHoursOn: () => false,
    loadTechShifts: async () => new Map(),
    laterDaysOn: () => false,
  };
}

function stopRow(id, date, start, extra = {}) {
  return {
    id,
    customer_id: `cust-${id}`,
    scheduled_date: date,
    technician_id: TECH,
    window_start: start,
    window_end: `${String(Number(start.slice(0, 2)) + 1).padStart(2, '0')}:00`,
    estimated_duration_minutes: 60,
    status: 'confirmed',
    is_recurring: true,
    recurring_parent_id: `parent-${id}`,
    customer_confirmed: false,
    ...extra,
  };
}

describe('findMakeRoomOffers: saving-pass opt-in and excludeServiceIds', () => {
  const { findMakeRoomOffers } = require('../services/scheduling/booking-make-room');
  const SAVED_ENV = { ...process.env };

  beforeEach(() => {
    process.env.GATE_BOOKING_MAKE_ROOM = 'true';
    process.env.GATE_SCHEDULING_CAPACITY = 'false';
    process.env.GATE_MAKE_ROOM_EMPTY_HOUR = 'false';
    process.env.GATE_MAKE_ROOM_LATER_DAYS = 'false';
  });

  afterEach(() => {
    process.env = { ...SAVED_ENV };
  });

  test('includeSavingPass=false skips saving fallback when Day1 already has a free hour; true finds the tighter swap', async () => {
    const rows = [
      stopRow('visit-c', DAY1, '08:00'),
      stopRow('visit-a', DAY1, '09:00'),
      // 10:00 is free in pool
      stopRow('visit-b', DAY1, '11:00'),
    ];
    const pool = [{ date: DAY1, windowStart: '10:00', techId: TECH }];
    const baseArgs = {
      surface: 'booking',
      conn: fakeConn(),
      pool,
      coords: LOC_NEW,
      durationMinutes: 60,
      dateFrom: DAY1,
      dateTo: DAY1,
      admit: ({ date }) => date === DAY1,
      placement: async () => true,
      deps: makeOfferDeps({ rows }),
    };

    const withoutSaving = await findMakeRoomOffers(baseArgs);
    expect(withoutSaving.hours).toEqual([]);

    const withSaving = await findMakeRoomOffers({ ...baseArgs, includeSavingPass: true });
    expect(withSaving.hours.length).toBeGreaterThanOrEqual(1);
    expect(withSaving.hours[0]).toMatchObject({ date: DAY1, start: '09:00', techId: TECH });
    expect(withSaving.hours[0].moves).toEqual([
      expect.objectContaining({ id: 'visit-a', from: '09:00', to: '10:00' }),
    ]);

    // Codex P2: saving-pass must honor confirmation soonerCap so offered slots can actually book.
    const cappedOut = await findMakeRoomOffers({
      ...baseArgs,
      includeSavingPass: true,
      deps: { ...makeOfferDeps({ rows }), customerMaxDetourMinutes: () => 2 },
    });
    expect(cappedOut.hours).toEqual([]);
  });

  test('excludeServiceIds removes the caller stop so reschedule targets are not blocked by their own stop', async () => {
    const rowsTwoStops = [
      stopRow('visit-c', DAY1, '08:00', { is_recurring: false }),
      stopRow('visit-a', DAY1, '09:00'),
      stopRow('visit-b', DAY1, '10:00'),
      stopRow('visit-d', DAY1, '11:00'),
    ];
    const pool = [{ date: DAY2, windowStart: '10:00', techId: TECH }];
    const baseArgs = {
      surface: 'reschedule',
      conn: fakeConn(),
      pool,
      coords: LOC_NEW,
      durationMinutes: 60,
      dateFrom: DAY1,
      dateTo: DAY2,
      admit: ({ date }) => date === DAY1,
      placement: async () => true,
      deps: makeOfferDeps({ rows: rowsTwoStops, toldIds: ['visit-b'] }),
    };

    // Moving 09:00 would push visit-a -> 10:00 -> needs visit-b at 10:00 to move (blocked: fixed_time_told).
    const blocked = await findMakeRoomOffers(baseArgs);
    expect(blocked.hours.some((h) => h.start === '09:00')).toBe(false);

    // Excluding visit-b leaves 10:00 open for visit-a to shift into!
    const unblocked = await findMakeRoomOffers({ ...baseArgs, excludeServiceIds: ['visit-b'] });
    expect(unblocked.hours).toEqual([
      expect.objectContaining({ date: DAY1, start: '09:00', techId: TECH }),
    ]);
  });
});

describe('applyMakeRoomAtConfirm: re-verify, locks, chain checks, and fail-closed guards', () => {
  const MOCKED_PATHS = [
    '../models/db',
    '../services/logger',
    '../services/scheduling/booking-make-room',
    '../services/scheduling/policy',
    '../services/scheduling/tech-day-lock',
    '../services/slot-reservation',
    '../services/day-replan',
    '../services/day-replan/apply',
    '../services/customer-credit',
    '../services/day-replan/after-move',
    '../services/scheduling/zone-route-days',
    '../services/scheduling/booking-make-room-accept',
    '../services/tech-status',
    '../sockets',
    '../services/call-booking-catalog',
    '../services/scheduling/occupancy',
    '../services/scheduling/day-stops',
    '../routes/booking',
  ];

  afterEach(() => {
    for (const p of MOCKED_PATHS) jest.dontMock(p);
    jest.resetModules();
  });

  async function runIsolatedAccept({
    mode = 'on',
    capacity = false,
    verifyResults = [],
    chainClash = false,
    writeMovesImpl = null,
  } = {}, fn) {
    return jest.isolateModulesAsync(async () => {
      const verifyMakeRoomHour = jest.fn();
      for (const r of verifyResults) verifyMakeRoomHour.mockResolvedValueOnce(r);

      const lockTechDays = jest.fn(async () => undefined);
      const makeRoomChainClash = jest.fn(async () => chainClash);
      const writeMoves = jest.fn(writeMovesImpl || (async () => [{ id: 'visit-a' }]));
      const recheckVisit = jest.fn(async () => undefined);
      const assertNoClash = jest.fn(async () => undefined);
      const scheduleAfterCommit = jest.fn();
      const select = jest.fn(async () => [{ id: 'visit-a', window_end: null }]);
      const builder = {
        whereIn: jest.fn(() => builder),
        orderBy: jest.fn(() => builder),
        forUpdate: jest.fn(() => builder),
        select,
      };
      const trx = jest.fn(() => builder);

      jest.doMock('../models/db', () => jest.fn());
      jest.doMock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
      jest.doMock('../services/scheduling/booking-make-room', () => ({
        bookingMakeRoomMode: jest.fn(() => mode),
        verifyMakeRoomHour,
        _internals: { MOVED_BY: 'booking_make_room' },
      }));
      jest.doMock('../services/scheduling/policy', () => ({
        ...jest.requireActual('../services/scheduling/policy'),
        capacityEnabled: jest.fn(() => capacity),
      }));
      jest.doMock('../services/scheduling/tech-day-lock', () => ({ lockTechDays }));
      jest.doMock('../services/slot-reservation', () => ({
        _internals: { makeRoomChainClash },
      }));
      jest.doMock('../services/day-replan', () => ({ _internals: { applyDeps: jest.fn(() => ({ writerDeps: true })) } }));
      jest.doMock('../services/day-replan/apply', () => ({
        _internals: { recheckVisit, writeMoves, assertNoClash, reconcileReminders: jest.fn(async () => undefined) },
      }));
      jest.doMock('../services/customer-credit', () => ({
        outermostTransaction: (t) => t,
        runAfterCommit: scheduleAfterCommit,
      }));
      jest.doMock('../services/day-replan/after-move', () => ({ afterMoveEffects: jest.fn(), repairMoved: jest.fn() }));

      const mod = require('../services/scheduling/booking-make-room-accept');
      await fn({
        applyMakeRoomAtConfirm: mod.applyMakeRoomAtConfirm,
        trx,
        verifyMakeRoomHour,
        lockTechDays,
        makeRoomChainClash,
        writeMoves,
        assertNoClash,
      });
    });
  }

  const baseCall = {
    date: DAY1,
    startTime: '09:00',
    techId: TECH,
    durationMinutes: 60,
    point: LOC_NEW,
    candidateExpectedMinutes: 60,
    excludeServiceIds: ['svc-self'],
    admit: () => true,
    placement: async () => true,
  };

  test('fails closed when GATE_BOOKING_MAKE_ROOM is off or capacityEnabled is true', async () => {
    await runIsolatedAccept({ mode: 'shadow' }, async (offCtx) => {
      await expect(offCtx.applyMakeRoomAtConfirm(offCtx.trx, baseCall)).resolves.toEqual({ applied: false, reason: 'mode_not_on' });
      expect(offCtx.verifyMakeRoomHour).not.toHaveBeenCalled();
    });

    await runIsolatedAccept({ mode: 'on', capacity: true }, async (capCtx) => {
      await expect(capCtx.applyMakeRoomAtConfirm(capCtx.trx, baseCall)).resolves.toEqual({ applied: false, reason: 'mode_not_on' });
      expect(capCtx.verifyMakeRoomHour).not.toHaveBeenCalled();
    });
  });

  test('fails closed when chain changes after locks or collides with another make-room hold', async () => {
    const proof1 = { shiftMin: 60, moves: [{ id: 'visit-a', from: '09:00', to: '10:00', widthMin: 60 }] };
    const proof2Changed = { shiftMin: 60, moves: [{ id: 'visit-a', from: '09:00', to: '11:00', widthMin: 60 }] };

    await runIsolatedAccept({ verifyResults: [proof1, proof2Changed] }, async (changedCtx) => {
      await expect(changedCtx.applyMakeRoomAtConfirm(changedCtx.trx, baseCall)).resolves.toEqual({ applied: false, reason: 'chain_changed' });
      expect(changedCtx.lockTechDays).toHaveBeenCalledWith(changedCtx.trx, [{ techId: TECH, date: DAY1 }, { techId: null, date: DAY1 }]);
      expect(changedCtx.writeMoves).not.toHaveBeenCalled();
    });

    await runIsolatedAccept({ verifyResults: [proof1, proof1], chainClash: true }, async (clashCtx) => {
      await expect(clashCtx.applyMakeRoomAtConfirm(clashCtx.trx, baseCall)).resolves.toEqual({ applied: false, reason: 'chain_clash' });
      expect(clashCtx.writeMoves).not.toHaveBeenCalled();
    });
  });

  test('maps operational move refusal codes to { applied: false, reason } and commits cleanly when valid', async () => {
    const proof = { shiftMin: 60, moves: [{ id: 'visit-a', from: '09:00', to: '10:00', widthMin: 60 }] };
    await runIsolatedAccept({
      verifyResults: [proof, proof],
      writeMovesImpl: async () => { throw Object.assign(new Error('taken'), { code: 'SLOT_TAKEN' }); },
    }, async (refusedCtx) => {
      await expect(refusedCtx.applyMakeRoomAtConfirm(refusedCtx.trx, baseCall)).resolves.toEqual({ applied: false, reason: 'move_SLOT_TAKEN' });
    });

    await runIsolatedAccept({ verifyResults: [proof, proof] }, async (okCtx) => {
      const res = await okCtx.applyMakeRoomAtConfirm(okCtx.trx, baseCall);
      expect(res).toEqual({ applied: true, written: [{ id: 'visit-a' }] });
      expect(okCtx.verifyMakeRoomHour).toHaveBeenCalledTimes(2);
      expect(okCtx.verifyMakeRoomHour.mock.calls[0][0].excludeServiceIds).toEqual(['svc-self']);
      expect(okCtx.writeMoves).toHaveBeenCalledTimes(1);
      expect(okCtx.assertNoClash).toHaveBeenCalledTimes(1);
      expect(okCtx.assertNoClash).toHaveBeenCalledWith(
        okCtx.trx,
        { writerDeps: true },
        expect.objectContaining({ excludeServiceIds: ['svc-self'] })
      );
    });
  });
});

describe('booking.js stripMakeRoomFlag & MAKE_ROOM_OFFER_POLICY confirm gate', () => {
  const SAVED_ENV = { ...process.env };

  afterEach(() => {
    for (const p of ['../models/db', '../services/scheduling/booking-make-room-accept', '../services/scheduling/zone-route-days']) {
      jest.dontMock(p);
    }
    jest.resetModules();
    process.env = { ...SAVED_ENV };
  });

  test('stripMakeRoomFlag removes internal make_room flag from top-level slots and days[].slots', () => {
    const cleaned = bookingInternals.stripMakeRoomFlag({
      slots: [
        { date: DAY1, start: '09:00', end: '10:00', technician_id: TECH, make_room: true, slot_sig: 'sig-1' },
        { date: DAY1, start: '11:00', end: '12:00', technician_id: TECH, make_room: false, slot_sig: 'sig-2' },
      ],
      days: [
        {
          date: DAY1,
          slots: [{ date: DAY1, start: '09:00', make_room: true, slot_sig: 'sig-1' }],
        },
      ],
      extra: 'kept',
    });

    expect(cleaned.extra).toBe('kept');
    expect(cleaned.slots[0]).toEqual({ date: DAY1, start: '09:00', end: '10:00', technician_id: TECH, slot_sig: 'sig-1' });
    expect(cleaned.slots[1]).toEqual({ date: DAY1, start: '11:00', end: '12:00', technician_id: TECH, slot_sig: 'sig-2' });
    expect(Object.prototype.hasOwnProperty.call(cleaned.slots[0], 'make_room')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(cleaned.days[0].slots[0], 'make_room')).toBe(false);
  });

  test('verifyBookingOfferAuth rejects MAKE_ROOM_OFFER_POLICY signature when GATE_BOOKING_MAKE_ROOM != on or tampered, and accepts when on', async () => {
    process.env.GATE_BOOK_SIGNED_OFFER = 'true';
    process.env.SLOT_OFFER_HMAC_SECRET = 'test-make-room-secret-key-0123456789';

    let isolatedBooking;
    await jest.isolateModulesAsync(async () => {
      jest.doMock('../models/db', () => jest.fn());
      isolatedBooking = require('../routes/booking')._internals;
    });

    const locationKey = isolatedBooking.bookingOfferLocationKey(LOC_NEW.lat, LOC_NEW.lng);
    const offerParams = {
      surface: 'booking',
      scopeId: '',
      serviceKey: 'pest_control',
      locationKey,
      date: DAY1,
      startMinutes: 9 * 60,
      technicianId: TECH,
      durationMinutes: 60,
    };
    const sig = mintSlotOfferField({
      ...offerParams,
      policy: isolatedBooking.MAKE_ROOM_OFFER_POLICY,
    });

    process.env.GATE_BOOKING_MAKE_ROOM = 'shadow';
    expect(isolatedBooking.verifyBookingOfferAuth({
      callbackVisit: null,
      serviceKey: 'pest_control',
      offerParams,
      slotSig: sig,
    })).toEqual({ ok: false, signedMakeRoom: false, allowMakeRoomCommit: false });

    process.env.GATE_BOOKING_MAKE_ROOM = 'true';
    expect(isolatedBooking.verifyBookingOfferAuth({
      callbackVisit: null,
      serviceKey: 'pest_control',
      offerParams,
      slotSig: `${sig.slice(0, -1)}Z`,
    })).toEqual({ ok: false, signedMakeRoom: false, allowMakeRoomCommit: false });

    expect(isolatedBooking.verifyBookingOfferAuth({
      callbackVisit: null,
      serviceKey: 'pest_control',
      offerParams,
      slotSig: sig,
    })).toEqual({ ok: true, signedMakeRoom: true, allowMakeRoomCommit: true });
  });

  test('maybeApplyBookingMakeRoom resolves route-day zoneSlug and calls applyMakeRoomAtConfirm (409 SLOT_TAKEN when declined)', async () => {
    process.env.GATE_BOOKING_MAKE_ROOM = 'true';
    process.env.GATE_SCHEDULING_CAPACITY = 'false';

    await jest.isolateModulesAsync(async () => {
      const applyMakeRoomAtConfirm = jest.fn(async () => ({ applied: true, written: [{ id: 'visit-a' }] }));
      const resolveZoneRouteDaySlug = jest.fn(async () => 'parrish');
      jest.doMock('../models/db', () => jest.fn());
      jest.doMock('../services/scheduling/booking-make-room-accept', () => ({ applyMakeRoomAtConfirm }));
      jest.doMock('../services/scheduling/zone-route-days', () => ({
        ...jest.requireActual('../services/scheduling/zone-route-days'),
        resolveZoneRouteDaySlug,
      }));
      const { maybeApplyBookingMakeRoom } = require('../routes/booking')._internals;

      const trx = jest.fn(() => ({
        where: jest.fn().mockReturnThis(),
        select: jest.fn(async () => []),
      }));
      await maybeApplyBookingMakeRoom(trx, {
        allowMakeRoom: true,
        slotDateStr: DAY1,
        slotStart: '09:00',
        techId: TECH,
        duration: 60,
        bookingLat: LOC_NEW.lat,
        bookingLng: LOC_NEW.lng,
        resolvedServiceType: 'Pest Control',
        serviceKey: 'pest_control',
        config: { max_booking_days: 60 },
        expectedMinutes: 60,
      });

      expect(resolveZoneRouteDaySlug).toHaveBeenCalledWith({ lat: LOC_NEW.lat, lng: LOC_NEW.lng, conn: trx });
      expect(applyMakeRoomAtConfirm).toHaveBeenCalledWith(
        trx,
        expect.objectContaining({ date: DAY1, startTime: '09:00', techId: TECH, zoneSlug: 'parrish' })
      );

      applyMakeRoomAtConfirm.mockResolvedValueOnce({ applied: false, reason: 'chain_changed' });
      await expect(maybeApplyBookingMakeRoom(trx, {
        allowMakeRoom: true,
        slotDateStr: DAY1,
        slotStart: '09:00',
        techId: TECH,
        duration: 60,
        bookingLat: LOC_NEW.lat,
        bookingLng: LOC_NEW.lng,
        resolvedServiceType: 'Pest Control',
        serviceKey: 'pest_control',
        config: { max_booking_days: 60 },
        expectedMinutes: 60,
      })).rejects.toMatchObject({ statusCode: 409, code: 'SLOT_TAKEN' });
    });
  });

  test('bookingMakeRoomAdmit preserves south-zone clustered and seeded funnel boundaries', async () => {
    const mod = require('../routes/booking');
    const { bookingMakeRoomAdmit } = mod._internals;
    const offerFunnel = {
      days: new Set([DAY2]),
      techDays: new Map([[DAY2, new Set([TECH])]]),
    };
    const common = {
      today: new Date(`${DAY1}T08:00:00Z`),
      duration: 60,
      config: { day_start: '08:00', day_end: '18:00', advance_days_min: 0 },
      shiftOf: () => null,
      selfServeNotice: false,
    };

    const clusteredAdmit = bookingMakeRoomAdmit({ ...common, offerFunnel, funnelSeedDate: null });
    expect(clusteredAdmit({ date: DAY1, windowStart: '09:00', techId: TECH })).toBe(false);
    expect(clusteredAdmit({ date: DAY2, windowStart: '09:00', techId: TECH })).toBe(true);
    expect(clusteredAdmit({ date: DAY2, windowStart: '09:00', techId: 'other-tech' })).toBe(false);

    const seededAdmit = bookingMakeRoomAdmit({ ...common, offerFunnel, funnelSeedDate: DAY1 });
    expect(seededAdmit({ date: DAY1, windowStart: '09:00', techId: TECH })).toBe(true);
    expect(seededAdmit({ date: '2027-06-17', windowStart: '09:00', techId: TECH })).toBe(false);
  });

  test('maybeAddBookingMakeRoomSlot directly revalidates makeRoomTargetStart on callback confirm rebuilds without losing afternoon Make Room slots', async () => {
    process.env.GATE_BOOKING_MAKE_ROOM = 'true';
    process.env.GATE_SCHEDULING_CAPACITY = 'false';

    await jest.isolateModulesAsync(async () => {
      const findMakeRoomOffers = jest.fn();
      const verifyMakeRoomHour = jest.fn(async ({ techId }) => (
        techId === 'tech-2'
          ? { shiftMin: 60, moves: [{ id: 'visit-afternoon', from: '13:00', to: '14:00', widthMin: 60 }] }
          : { reason: 'no_move' }
      ));
      const makeRoomChainClash = jest.fn(async () => false);
      const select = jest.fn(async () => [{ id: 'tech-2' }, { id: TECH }]);
      const applyAssignable = jest.fn(() => ({ select }));

      jest.doMock('../models/db', () => jest.fn(() => ({})));
      jest.doMock('../services/scheduling/booking-make-room', () => ({
        bookingMakeRoomMode: jest.fn(() => 'on'),
        findMakeRoomOffers,
        verifyMakeRoomHour,
        _internals: { MOVED_BY: 'booking_make_room' },
      }));
      jest.doMock('../services/slot-reservation', () => ({
        _internals: { makeRoomChainClash },
      }));
      jest.doMock('../services/technician-eligibility', () => ({
        ...jest.requireActual('../services/technician-eligibility'),
        applyAssignable,
      }));

      const { maybeAddBookingMakeRoomSlot, bookingOfferLocationKey } = require('../routes/booking')._internals;
      const candidateMap = new Map([
        [`${DAY1}|09:00`, { date: DAY1, start_time: '09:00', technician_id: TECH }],
      ]);
      const lineRanking = { rankOf: (id) => ({ 'tech-1': 1, 'tech-2': 0 }[id] ?? null) };

      await maybeAddBookingMakeRoomSlot({
        allowMakeRoom: true,
        makeRoomTargetStart: '13:00',
        surface: undefined,
        noCustomerReads: false,
        verifiedOnly: false,
        lat: LOC_NEW.lat,
        lng: LOC_NEW.lng,
        duration: 60,
        rangeFrom: DAY1,
        rangeTo: DAY1,
        excludeServiceIds: [],
        candidateMap,
        offerFunnel: null,
        zoneSlug: null,
        serviceKey: 'pest_control',
        serviceIdentity: null,
        serviceLabels: null,
        candidateExpectedMinutes: 60,
        config: { day_start: '08:00', day_end: '18:00', advance_days_min: 0 },
        today: new Date(`${DAY1}T08:00:00Z`),
        shiftOf: () => null,
        selfServeNotice: false,
        timeOfDay: 'any',
        technicianId: null,
        offerLocationKey: bookingOfferLocationKey(LOC_NEW.lat, LOC_NEW.lng),
        lineRanking,
      });

      expect(findMakeRoomOffers).not.toHaveBeenCalled();
      expect(verifyMakeRoomHour).toHaveBeenCalledWith(expect.objectContaining({
        date: DAY1,
        startMin: 13 * 60,
        techId: 'tech-2',
      }));
      expect(candidateMap.get(`${DAY1}|13:00`)).toMatchObject({
        date: DAY1,
        start_time: '13:00',
        technician_id: 'tech-2',
        make_room: true,
      });
    });
  });
});

describe('rebooker rescheduleOnce: allowMakeRoom wiring with excludeServiceIds', () => {
  const SAVED_ENV = { ...process.env };
  afterEach(() => {
    for (const p of [
      '../models/db', '../services/logger', '../services/tech-status', '../sockets',
      '../services/call-booking-catalog', '../services/scheduling/occupancy', '../services/scheduling/day-stops',
      '../services/scheduling/zone-route-days', '../services/scheduling/booking-make-room-accept', '../routes/booking',
      '../services/technician-eligibility',
    ]) {
      jest.dontMock(p);
    }
    jest.resetModules();
    process.env = { ...SAVED_ENV };
  });

  test('maybeApplyRescheduleMakeRoom passes excludeServiceIds=[serviceId] & route-day zone to applyMakeRoomAtConfirm and rejects 409 on refusal', async () => {
    await jest.isolateModulesAsync(async () => {
      const applyMakeRoomAtConfirm = jest.fn(async () => ({ applied: true, written: [{ id: 'visit-b' }] }));
      const findConflictingVisits = jest.fn(async () => []);
      process.env.GATE_BOOKING_MAKE_ROOM = 'true';
      process.env.GATE_SCHEDULING_CAPACITY = 'false';

      const serviceRow = {
        id: 'svc-1',
        customer_id: 'cust-1',
        service_type: 'Pest Control',
        service_key_snapshot: 'pest_control',
        scheduled_date: DAY2,
        window_start: '11:00:00',
        window_end: '12:00:00',
        status: 'confirmed',
        technician_id: TECH,
        estimated_duration_minutes: 60,
        visit_id: null,
        lat: LOC_NEW.lat,
        lng: LOC_NEW.lng,
      };
      const updatedRow = { ...serviceRow, scheduled_date: DAY1, window_start: '09:00', window_end: '10:00' };

      const builder = (table) => {
        const b = {
          where: jest.fn(() => b),
          andWhere: jest.fn(() => b),
          orWhere: jest.fn(() => b),
          whereIn: jest.fn(() => b),
          whereNotIn: jest.fn(() => b),
          whereNull: jest.fn(() => b),
          whereNotNull: jest.fn(() => b),
          whereRaw: jest.fn(() => b),
          limit: jest.fn(() => b),
          offset: jest.fn(() => b),
          orderBy: jest.fn(() => b),
          forUpdate: jest.fn(() => b),
          select: jest.fn(async () => []),
          first: jest.fn(async (...cols) => {
            if (table === 'scheduled_services') return cols[0] === 'id' ? null : serviceRow;
            if (table === 'customers') return { latitude: LOC_NEW.lat, longitude: LOC_NEW.lng };
            if (table === 'technicians') return { id: TECH, name: 'Tech One', is_active: true };
            return null;
          }),
          update: jest.fn(() => ({
            then: Promise.resolve(1).then.bind(Promise.resolve(1)),
            catch: Promise.resolve(1).catch.bind(Promise.resolve(1)),
            returning: jest.fn(async () => [updatedRow]),
          })),
          insert: jest.fn(async () => [{ id: 'log-1' }]),
        };
        return b;
      };
      const trx = jest.fn(builder);
      trx.raw = jest.fn((sql) => sql);
      trx.fn = { now: jest.fn(() => 'NOW()') };
      const dbMock = jest.fn(builder);
      dbMock.transaction = jest.fn(async (cb) => cb(trx));

      jest.doMock('../models/db', () => dbMock);
      jest.doMock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
      jest.doMock('../services/tech-status', () => ({ clearTechCurrentJob: jest.fn(async () => null) }));
      jest.doMock('../sockets', () => ({ getIo: jest.fn(() => ({ to: jest.fn(() => ({ emit: jest.fn() })) })) }));
      jest.doMock('../services/call-booking-catalog', () => ({
        ...jest.requireActual('../services/call-booking-catalog'),
        shiftCallFollowUpsForParentMove: jest.fn(async () => 0),
        planCallFollowUpShift: jest.fn(async () => []),
      }));
      jest.doMock('../services/scheduling/occupancy', () => ({
        ...jest.requireActual('../services/scheduling/occupancy'),
        findConflictingVisits,
      }));
      jest.doMock('../services/scheduling/day-stops', () => ({
        ...jest.requireActual('../services/scheduling/day-stops'),
        resolveStopCoords: jest.fn(async () => ({ lat: LOC_NEW.lat, lng: LOC_NEW.lng })),
        preloadServiceLocations: jest.fn(async () => undefined),
      }));
      jest.doMock('../services/scheduling/zone-route-days', () => ({
        ...jest.requireActual('../services/scheduling/zone-route-days'),
        resolveZoneRouteDaySlug: jest.fn(async () => 'parrish'),
      }));
      jest.doMock('../services/scheduling/booking-make-room-accept', () => ({
        applyMakeRoomAtConfirm,
      }));
      jest.doMock('../services/technician-eligibility', () => ({
        ...jest.requireActual('../services/technician-eligibility'),
        assertAssignableTechnician: jest.fn(async () => undefined),
        shiftLostByDayChange: jest.fn(async () => false),
        shiftExcluding: jest.fn(async () => false),
        loadTechShifts: jest.fn(async () => new Map()),
      }));
      jest.doMock('../routes/booking', () => ({
        _internals: {
          bookInsertionOffersLive: jest.fn(() => false),
          loadBookingConfig: jest.fn(async () => ({ max_booking_days: 60 })),
          bookingExpectedMinutes: jest.fn(async () => 60),
          bookingMakeRoomAdmit: jest.fn(() => () => true),
          bookingMakeRoomPlacement: jest.fn(() => async () => true),
          bookingProspectiveService: jest.fn(() => null),
          bookingCapabilityRows: jest.fn(() => null),
        },
      }));

      const SmartRebooker = require('../services/rebooker');
      await expect(
        SmartRebooker.rescheduleOnce('svc-1', DAY1, { start: '09:00', end: '10:00' }, 'customer_request', 'customer', { allowMakeRoom: true })
      ).resolves.toMatchObject({ success: true });

      expect(applyMakeRoomAtConfirm).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          date: DAY1,
          startTime: '09:00',
          techId: TECH,
          zoneSlug: 'parrish',
          excludeServiceIds: ['svc-1'],
        })
      );
      expect(applyMakeRoomAtConfirm.mock.invocationCallOrder[0]).toBeLessThan(findConflictingVisits.mock.invocationCallOrder[0]);

      applyMakeRoomAtConfirm.mockResolvedValueOnce({ applied: false, reason: 'chain_changed' });
      await expect(
        SmartRebooker.rescheduleOnce('svc-1', DAY1, { start: '09:00', end: '10:00' }, 'customer_request', 'customer', { allowMakeRoom: true })
      ).rejects.toMatchObject({ statusCode: 409, code: 'SLOT_TAKEN' });
    });
  });
});
