const RainOut = require('../services/rain-out');
const RainOutBatch = require('../services/rain-out-batch');
const OutdoorHold = require('../services/scheduling/rain-outdoor-hold');
const { rainoutBatchMoverLive } = require('../config/feature-gates');

// 6:15 AM ET on Tue Dec 1, 2026 (EST = UTC-5 -> 11:15Z)
const EARLY_MORNING_ET = new Date('2026-12-01T11:15:00Z');
// 7:30 AM ET on Tue Dec 1, 2026 (12:30Z)
const AT_0730_ET = new Date('2026-12-01T12:30:00Z');
// 10:15 AM ET on Tue Dec 1, 2026 (15:15Z)
const MID_MORNING_ET = new Date('2026-12-01T15:15:00Z');
// 8:15 PM ET on Tue Dec 1, 2026 (01:15Z next day)
const LATE_EVENING_ET = new Date('2026-12-02T01:15:00Z');

function makeHourly(wetHours = {}) {
  const out = [];
  for (const day of ['2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04']) {
    for (let h = 6; h <= 20; h += 1) {
      const hh = String(h).padStart(2, '0');
      const key = `${day}T${hh}`;
      out.push({
        startTime: `${key}:00:00-05:00`,
        rainChance: wetHours[key] ?? 10,
        hasThunder: false,
      });
    }
  }
  return out;
}

function makeStop(overrides = {}) {
  return {
    id: overrides.id || 'svc-1',
    customer_id: overrides.customer_id || 'cust-1',
    property_id: overrides.property_id || 'prop-1',
    technician_id: overrides.technician_id || 'tech-1',
    visit_id: overrides.visit_id || null,
    service_type: overrides.service_type || 'Quarterly Pest Control Service',
    service_key_snapshot: overrides.service_key_snapshot || null,
    scheduled_date: overrides.scheduled_date || '2026-12-01',
    window_start: overrides.window_start || '08:00:00',
    window_end: overrides.window_end || '09:00:00',
    estimated_duration_minutes: overrides.estimated_duration_minutes || 60,
    status: overrides.status || 'confirmed',
    is_recurring: overrides.is_recurring ?? true,
    recurring_parent_id: overrides.recurring_parent_id || 'parent-1',
    recurring_pattern: overrides.recurring_pattern || 'quarterly',
    recurring_dispatch_due_date: null,
    date_exception: false,
    date_exception_cadence_date: null,
    lat: overrides.lat ?? 27.45,
    lng: overrides.lng ?? -82.55,
    service_address_zip: '34211',
    first_name: overrides.first_name || 'Jane',
    last_name: overrides.last_name || 'Doe',
    phone: overrides.phone || '+19415551234',
    zip: '34211',
    customer_latitude: overrides.customer_latitude ?? 27.45,
    customer_longitude: overrides.customer_longitude ?? -82.55,
    customer_active: true,
    customer_deleted_at: null,
    property_latitude: null,
    property_longitude: null,
  };
}

function makeFakeConn() {
  const settings = new Map();
  const smsInserts = [];
  const rawCalls = [];
  const txCalls = [];
  const conn = (table) => {
    if (table === 'system_settings') {
      return {
        whereIn: (_col, keys = []) => ({
          select: async () => keys.filter((k) => settings.has(k)).map((k) => ({ key: k, value: settings.get(k) })),
        }),
        where: (filter) => ({
          first: async () => (settings.has(filter.key) ? { key: filter.key, value: settings.get(filter.key) } : null),
          delete: async () => {
            if (!settings.has(filter.key)) return 0;
            if ('value' in filter && settings.get(filter.key) !== filter.value) return 0;
            settings.delete(filter.key);
            return 1;
          },
          update: (patch) => ({
            returning: async () => {
              if (!settings.has(filter.key)) return [];
              if ('value' in filter && settings.get(filter.key) !== filter.value) return [];
              settings.set(filter.key, patch.value);
              return [{ key: filter.key }];
            },
          }),
        }),
        insert: (row) => ({
          onConflict: () => ({
            merge: async ({ value }) => {
              settings.set(row.key, value);
              return 1;
            },
            ignore: () => ({
              returning: async () => {
                if (settings.has(row.key)) return [];
                settings.set(row.key, row.value);
                return [{ key: row.key }];
              },
            }),
          }),
        }),
      };
    }
    if (table === 'sms_log') {
      return {
        whereRaw: (_sql, bindings = []) => ({
          whereIn: (_col, statuses = []) => ({
            first: async () => {
              const key = bindings[0];
              const match = smsInserts.find((r) => {
                const meta = typeof r.metadata === 'string' ? JSON.parse(r.metadata) : (r.metadata || {});
                return meta.notificationEventKey === key && statuses.includes(r.status);
              });
              return match ? { id: match.id || 'sms-existing', status: match.status, scheduled_for: match.scheduled_for || null } : null;
            },
          }),
        }),
        insert: async (row) => {
          smsInserts.push(row);
          return [1];
        },
      };
    }
    if (table === 'technicians' || table === 'technician_absences' || table === 'property_preferences'
      || table === 'scheduled_services' || table === 'scheduled_services as ss'
      || table === 'scheduled_service_addons' || table === 'technician_capabilities') {
      const rows = table === 'technicians' ? [{ id: 'tech-1', name: 'Tech One', work_days: null }] : [];
      const chain = {
        where: () => chain,
        whereIn: () => chain,
        whereBetween: () => chain,
        whereNotNull: () => chain,
        whereNull: () => chain,
        leftJoin: () => chain,
        join: () => chain,
        forShare: () => chain,
        first: async () => rows[0] || null,
        select: async () => rows,
        then: (resolve) => resolve(rows),
      };
      return chain;
    }
    throw new Error(`Unexpected table ${table}`);
  };
  conn.raw = jest.fn(async (sql, bindings) => {
    rawCalls.push({ sql, bindings });
    return { rows: [] };
  });
  conn.transaction = jest.fn(async (fn) => {
    txCalls.push(1);
    const trx = (table) => conn(table);
    trx.raw = conn.raw;
    trx.isTransaction = true;
    return fn(trx);
  });
  conn._settings = settings;
  conn._smsInserts = smsInserts;
  conn._rawCalls = rawCalls;
  conn._txCalls = txCalls;
  return conn;
}

describe('GATE_RAINOUT_BATCH_MOVER gate & outdoor-only self-book holds', () => {
  const prevGate = process.env.GATE_RAINOUT_BATCH_MOVER;
  afterEach(() => {
    if (prevGate === undefined) delete process.env.GATE_RAINOUT_BATCH_MOVER;
    else process.env.GATE_RAINOUT_BATCH_MOVER = prevGate;
  });

  test('gate defaults OFF and loadActiveOutdoorHolds makes zero DB reads while OFF', async () => {
    delete process.env.GATE_RAINOUT_BATCH_MOVER;
    expect(rainoutBatchMoverLive()).toBe(false);
    const spyConn = jest.fn();
    const holds = await OutdoorHold.loadActiveOutdoorHolds({ conn: spyConn, todayEt: '2026-12-01' });
    expect(holds).toEqual([]);
    expect(spyConn).not.toHaveBeenCalled();
  });

  test('outdoor hold blocks outdoor self-bookings at offer & commit time while indoor bookings stay open', async () => {
    process.env.GATE_RAINOUT_BATCH_MOVER = 'true';
    const conn = makeFakeConn();
    await OutdoorHold.saveOutdoorHold({
      date: '2026-12-01',
      startMin: 8 * 60,
      endMin: 13 * 60,
      technicianId: 'tech-1',
      batchKey: 'batch-hold-1',
      actorUserId: 'admin-1',
      conn,
      todayEt: '2026-12-01',
    });
    const holds = await OutdoorHold.loadActiveOutdoorHolds({ conn, todayEt: '2026-12-01' });
    expect(holds).toHaveLength(1);

    // Outdoor self-booking blocked at commit time; indoor (prefer) stays open
    expect(await OutdoorHold.isCommitBlockedByOutdoorHold({
      date: '2026-12-01', startHHMM: '09:00', endHHMM: '10:00', technicianId: 'tech-1',
      serviceType: 'Quarterly Pest Control Service', conn, todayEt: '2026-12-01',
    })).toBe(true);
    expect(await OutdoorHold.isCommitBlockedByOutdoorHold({
      date: '2026-12-01', startHHMM: '09:00', endHHMM: '10:00', technicianId: 'tech-1',
      serviceTypes: [{ name: 'Termite Inspection', serviceKey: 'termite_inspection' }], conn, todayEt: '2026-12-01',
    })).toBe(false);
    expect(await OutdoorHold.isCommitBlockedByOutdoorHold({
      date: '2026-12-01', startHHMM: '13:00', endHHMM: '14:00', technicianId: 'tech-1',
      serviceType: 'Quarterly Pest Control Service', conn, todayEt: '2026-12-01',
    })).toBe(false);
    expect(OutdoorHold.isOutdoorSelfBooking({ customerFacing: false, serviceTypes: ['Quarterly Pest Control Service'] })).toBe(false);
  });
});

describe('Schema alignment: loadDayStops uses customer_properties, ss.lat/lng, c.active', () => {
  test('loadDayStops builds valid query against real tables/columns', async () => {
    const calls = [];
    const chain = {
      join: (...a) => { calls.push(['join', a]); return chain; },
      leftJoin: (...a) => { calls.push(['leftJoin', a]); return chain; },
      where: (...a) => { calls.push(['where', a]); return chain; },
      whereIn: (...a) => { calls.push(['whereIn', a]); return chain; },
      whereNotNull: (...a) => { calls.push(['whereNotNull', a]); return chain; },
      whereNull: (...a) => { calls.push(['whereNull', a]); return chain; },
      select: (...a) => { calls.push(['select', a]); return chain; },
      orderBy: (...a) => { calls.push(['orderBy', a]); return chain; },
      then: (resolve) => resolve([]),
    };
    const fakeDb = jest.fn(() => chain);
    await RainOutBatch._test.loadDayStops(fakeDb, '2026-12-01', null);
    const leftJoin = calls.find(([op]) => op === 'leftJoin');
    expect(leftJoin[1][0]).toBe('customer_properties as p');
    const selected = calls.find(([op]) => op === 'select')[1];
    expect(selected).toContain('ss.*');
    expect(selected).toContain('c.id as cust_id');
    expect(selected).toContain('c.active as customer_active');
    expect(selected).not.toContain('ss.service_address_lat');
    expect(selected).not.toContain('c.is_active as customer_active');
  });
});

describe('Guard #4: separate day-before copy vs same-day copy', () => {
  test('composeWeatherLead and composeReasonClause use tomorrow wording without percentages when isDayBefore is true and never say today', () => {
    const rainHigh = RainOut._test.composeWeatherLead({
      reasonCode: 'weather_rain',
      isSameDay: false,
      hour: 16,
      todayChance: 10,
      isDayBefore: true,
      sourceDate: '2026-12-02',
      sourceChance: 80,
      todayStr: '2026-12-01',
    });
    expect(rainHigh).toBe('rain is expected tomorrow');
    expect(rainHigh).not.toMatch(/today|this morning|%|chance/i);

    const rainClause = RainOut._test.composeReasonClause({
      reasonCode: 'weather_rain',
      isDayBefore: true,
      sourceDate: '2026-12-02',
      todayStr: '2026-12-01',
    });
    expect(rainClause).toBe(' because rain is expected tomorrow');

    const sameDay = RainOut._test.composeWeatherLead({
      reasonCode: 'weather_rain',
      isSameDay: true,
      hour: 9,
      todayChance: 80,
    });
    expect(sameDay).toBe('rain is affecting our route today');
    expect(sameDay).not.toMatch(/%|chance/i);
  });
});

describe('previewBatchRainOut (today/tomorrow, $0 packer, pre-split reminders-off, Pick-Link eligibility)', () => {
  test('keeps indoor & dry afternoon stops, pre-splits reminders-off to Office Call List, packs outdoor stops cleanly without overlaps, and checks Pick-Link per stop', async () => {
    const conn = makeFakeConn();
    const stops = [
      makeStop({ id: 'svc-outdoor-1', window_start: '08:00:00', window_end: '09:00:00', service_type: 'Quarterly Pest Control Service', is_recurring: true }),
      makeStop({ id: 'svc-outdoor-onetime', window_start: '09:00:00', window_end: '10:00:00', service_type: 'One-Time Pest Control', is_recurring: false, recurring_parent_id: null }),
      makeStop({ id: 'svc-rem-off', window_start: '10:00:00', window_end: '11:00:00', service_type: 'Lawn Care Service', first_name: 'Beatriz', last_name: 'Phelps' }),
      makeStop({ id: 'svc-indoor', window_start: '11:00:00', window_end: '12:00:00', service_type: 'Termite Inspection Service', service_key_snapshot: 'termite_inspection' }),
      makeStop({ id: 'svc-afternoon', window_start: '15:00:00', window_end: '16:00:00', service_type: 'Quarterly Pest Control Service' }),
    ];
    const rainOutMock = {
      loadOccupancy: jest.fn(async () => ({ byDate: {} })),
      conflictsForTarget: jest.fn((_occ, _id, date, win) => (date === '2026-12-01' && win.start === '15:00' ? [{ id: 'svc-afternoon' }] : [])),
      customerPickOffer: jest.fn(async (svc) => (
        svc.is_recurring
          ? { available: true, unavailableReason: null }
          : { available: false, unavailableReason: 'not_recurring_plan_visit' }
      )),
    };

    const preview = await RainOutBatch.previewBatchRainOut({
      date: '2026-12-01',
      block: 'morning',
      now: EARLY_MORNING_ET,
      conn,
      deps: {
        rainOut: rainOutMock,
        loadDayStops: async () => stops,
        loadStopAddons: async () => [],
        loadReminderOffIds: async () => new Set(['svc-rem-off']),
        withCatalogKeys: async (items) => items,
        hourlyRain: async () => makeHourly({ '2026-12-01T08': 80, '2026-12-01T09': 85, '2026-12-01T10': 75 }),
        blackoutDates: async () => new Set(),
        loadSeries: async () => new Map([
          ['svc-outdoor-1', { id: 'svc-outdoor-1', is_recurring: true, scheduled_date: '2026-12-01', recurring_pattern: 'quarterly' }],
          ['svc-outdoor-onetime', { id: 'svc-outdoor-onetime', is_recurring: false, scheduled_date: '2026-12-01' }],
        ]),
        loadActiveOutdoorHolds: async () => [],
      },
    });

    expect(preview.ok).toBe(true);
    expect(preview.textWindow.immediate).toBe(false);
    expect(preview.textWindow.releaseAt).toBe(AT_0730_ET.toISOString());
    expect(preview.keptIndoor.map((s) => s.serviceId)).toEqual(['svc-indoor']);
    expect(preview.keptOutsideBlock.map((s) => s.serviceId)).toEqual(['svc-afternoon']);
    expect(preview.callList).toEqual([expect.objectContaining({ serviceId: 'svc-rem-off', reason: 'reminders_off' })]);
    expect(preview.movable[0]).toMatchObject({
      serviceId: 'svc-outdoor-1',
      pickLinkEligible: true,
      target: { date: '2026-12-01', window: { start: '13:00', end: '14:00' }, isSameDay: true },
    });
    expect(preview.movable[1]).toMatchObject({
      serviceId: 'svc-outdoor-onetime',
      pickLinkEligible: false,
      pickLinkUnavailableReason: 'not_recurring_plan_visit',
      target: { date: '2026-12-01', window: { start: '14:00', end: '15:00' }, isSameDay: true },
    });
  });
});

describe('visits on hold (GATE_VISIT_HOLD)', () => {
  const held = { ...makeStop({ id: 'svc-held', window_start: '08:00:00', window_end: '09:00:00' }), held_at: '2026-11-30T15:00:00Z' };
  const open = makeStop({ id: 'svc-open', window_start: '09:00:00', window_end: '10:00:00' });
  const before = process.env.GATE_VISIT_HOLD;
  afterEach(() => {
    if (before === undefined) delete process.env.GATE_VISIT_HOLD;
    else process.env.GATE_VISIT_HOLD = before;
  });

  test.each([
    ['true', ['svc-open']],
    ['false', ['svc-held', 'svc-open']],
  ])('gate %s: the preview lists %j', async (gate, listed) => {
    process.env.GATE_VISIT_HOLD = gate;
    const preview = await RainOutBatch.previewBatchRainOut({
      date: '2026-12-01',
      now: EARLY_MORNING_ET,
      conn: makeFakeConn(),
      deps: {
        rainOut: {
          loadOccupancy: async () => ({ byDate: {} }),
          conflictsForTarget: () => [],
          customerPickOffer: async () => ({ available: true, unavailableReason: null }),
        },
        loadDayStops: async () => [held, open],
        loadStopAddons: async () => [],
        loadReminderOffIds: async () => new Set(),
        withCatalogKeys: async (items) => items,
        hourlyRain: async () => makeHourly({}),
        blackoutDates: async () => new Set(),
        loadSeries: async () => new Map(),
        loadActiveOutdoorHolds: async () => [],
      },
    });
    const { movable, needsAttention = [], keptIndoor, keptOutsideBlock, callList } = preview;
    const ids = [movable, needsAttention, keptIndoor, keptOutsideBlock, callList].flat().map((s) => s.serviceId);
    expect([...new Set(ids)].sort()).toEqual(listed);
  });

  test('a visit put on hold after the preview is refused at commit, not reported as already moved, and gets no text', async () => {
    process.env.GATE_VISIT_HOLD = 'true';
    const reschedule = jest.fn(async () => {
      throw Object.assign(new Error('That visit is on hold'), { statusCode: 409, code: 'VISIT_ON_HOLD' });
    });
    const sendSms = jest.fn();
    const oneTime = { ...held, is_recurring: false, recurring_parent_id: null };
    const committed = await RainOutBatch.commitBatchRainOut({
      date: '2026-12-01',
      batchKey: 'batch-held',
      now: EARLY_MORNING_ET,
      conn: makeFakeConn(),
      moves: [{ serviceId: 'svc-held', target: { date: '2026-12-02', window: { start: '13:00', end: '14:00' }, technicianId: 'tech-1' } }],
      deps: {
        rainOut: { loadOccupancy: async () => ({ byDate: {} }), conflictsForTarget: () => [] },
        rebooker: { reschedule, rescheduleSeries: reschedule },
        loadDayStops: async () => [oneTime],
        loadStopById: async () => oneTime,
        loadReminderOffIds: async () => new Set(),
        sendSms,
      },
    });
    expect(committed.results).toEqual([expect.objectContaining({ id: 'svc-held', ok: false })]);
    expect(committed.results[0].alreadyMoved).toBeUndefined();
    expect(reschedule).toHaveBeenCalledTimes(1);
    expect(sendSms).not.toHaveBeenCalled();
  });
});

describe('commitBatchRainOut (all 6 safety guards + Codex P1 regressions)', () => {
  test('Guards #1-#6: 07:30 ET deferral, reminders-off split, strict non-overlap, day-before sourceDate, outdoor hold, atomic per-stop idempotency, and block check', async () => {
    const conn = makeFakeConn();
    const stopOk = makeStop({ id: 'svc-ok', scheduled_date: '2026-12-02', window_start: '08:00:00', window_end: '09:00:00', is_recurring: false });
    const stopOff = makeStop({ id: 'svc-off', scheduled_date: '2026-12-02', window_start: '09:00:00', window_end: '10:00:00', is_recurring: false });
    const stopClash = makeStop({ id: 'svc-clash', scheduled_date: '2026-12-02', window_start: '10:00:00', window_end: '11:00:00', is_recurring: false });
    const stopAfternoon = makeStop({ id: 'svc-pm', scheduled_date: '2026-12-02', window_start: '15:00:00', window_end: '16:00:00', is_recurring: false });

    const rebookerMock = {
      reschedule: jest.fn(async (id) => {
        if (id === 'svc-clash') {
          const err = new Error('Slot taken');
          err.code = 'SLOT_TAKEN';
          err.statusCode = 409;
          throw err;
        }
        return { ok: true };
      }),
      rescheduleSeries: jest.fn(),
    };
    const sendMovedSmsMock = jest.fn(async ({ renderOnly, sourceDate }) => ({
      sent: false,
      rendered: renderOnly === true,
      body: `Rain is expected tomorrow (from ${sourceDate}) — moved to Thu 8-10 AM.`,
      renderedKey: 'rain_out_moved_v2',
      templateKey: 'rain_out_moved_v2',
    }));
    const saveHoldMock = jest.fn(async (args) => ({ ...args, saved: true }));

    const commitArgs = {
      date: '2026-12-02',
      block: 'morning',
      reasonCode: 'weather_rain',
      batchKey: 'batch-2026-12-02-am',
      moves: [
        { serviceId: 'svc-ok', target: { date: '2026-12-03', window: { start: '08:00', end: '09:00' } } },
        { serviceId: 'svc-off', target: { date: '2026-12-03', window: { start: '09:00', end: '10:00' } } },
        { serviceId: 'svc-clash', target: { date: '2026-12-03', window: { start: '10:00', end: '11:00' } } },
        { serviceId: 'svc-pm', target: { date: '2026-12-03', window: { start: '11:00', end: '12:00' } } },
      ],
      notifyCustomer: true,
      pauseOutdoorSelfBook: true,
      actorUserId: 'admin-1',
      now: EARLY_MORNING_ET,
      conn,
      deps: {
        rebooker: rebookerMock,
        rainOut: { sendMovedSms: sendMovedSmsMock, MOVABLE_STATUSES: RainOut.MOVABLE_STATUSES },
        loadDayStops: async () => [stopOk, stopOff, stopClash, stopAfternoon],
        loadGroupMembers: async () => [],
        loadReminderOffIds: async () => new Set(['svc-off']),
        saveOutdoorHold: saveHoldMock,
        syncRescheduleReminder: async () => true,
      },
    };

    const res = await RainOutBatch.commitBatchRainOut(commitArgs);
    expect(res.ok).toBe(true);
    expect(res.movedCount).toBe(1);
    expect(res.callListCount).toBe(1);
    expect(res.failedCount).toBe(2); // svc-clash + svc-pm (outside_block)
    expect(res.deferredSmsCount).toBe(1);
    expect(res.results.find((r) => r.id === 'svc-pm')).toMatchObject({ ok: false, reason: 'outside_block' });
    // Atomic per-stop claim persisted for svc-ok immediately, released for svc-clash so retry can try again
    expect(conn._settings.has(RainOutBatch.stopClaimKey('batch-2026-12-02-am', 'svc-ok'))).toBe(true);
    expect(conn._settings.has(RainOutBatch.stopClaimKey('batch-2026-12-02-am', 'svc-clash'))).toBe(false);

    // Idempotent retry skips svc-ok without re-moving or re-texting
    rebookerMock.reschedule.mockClear();
    sendMovedSmsMock.mockClear();
    const retryRes = await RainOutBatch.commitBatchRainOut({
      ...commitArgs,
      moves: [{ serviceId: 'svc-ok', target: { date: '2026-12-03', window: { start: '08:00', end: '09:00' } } }],
    });
    expect(retryRes.skippedIdempotentCount).toBe(1);
    expect(rebookerMock.reschedule).not.toHaveBeenCalled();
    expect(sendMovedSmsMock).not.toHaveBeenCalled();
  });

  test('expands grouped stops at commit time and refuses whole visit when any sibling has reminders off', async () => {
    const conn = makeFakeConn();
    const anchor = makeStop({ id: 'svc-anchor', visit_id: 'visit-grp-1', window_start: '08:00:00', window_end: '09:00:00' });
    const sibling = makeStop({ id: 'svc-sibling', visit_id: 'visit-grp-1', window_start: '08:30:00', window_end: '09:00:00' });
    const rebookerMock = { reschedule: jest.fn(), rescheduleSeries: jest.fn() };
    const loadReminderOffIds = jest.fn(async () => new Set(['svc-sibling']));

    const res = await RainOutBatch.commitBatchRainOut({
      date: '2026-12-01',
      block: 'morning',
      reasonCode: 'weather_rain',
      batchKey: 'batch-grouped-1',
      moves: [{ serviceId: 'svc-anchor', target: { date: '2026-12-02', window: { start: '08:00', end: '09:00' } } }],
      now: MID_MORNING_ET,
      conn,
      deps: {
        rebooker: rebookerMock,
        loadDayStops: async () => [anchor],
        loadGroupMembers: async () => [anchor, sibling],
        loadReminderOffIds,
      },
    });
    expect(loadReminderOffIds.mock.calls[0][1].map((r) => r.id).sort()).toEqual(['svc-anchor', 'svc-sibling']);
    expect(rebookerMock.reschedule).not.toHaveBeenCalled();
    expect(res.callList).toEqual([expect.objectContaining({ serviceId: 'svc-anchor', reason: 'reminders_off' })]);
  });

  test('runs applySeriesMoveEffects when whole-plan recurring shift commits', async () => {
    const prevAnchor = process.env.GATE_COLLECTIVE_SERIES_ANCHOR;
    process.env.GATE_COLLECTIVE_SERIES_ANCHOR = 'true';
    try {
      const conn = makeFakeConn();
      const recurringStop = makeStop({ id: 'svc-rec', scheduled_date: '2026-12-01', window_start: '08:00:00', window_end: '09:00:00', is_recurring: true });
      const seriesResult = { seriesMoveId: 'sm-1', rescheduledOccurrences: [{ id: 'svc-rec' }, { id: 'svc-future' }] };
      const rebookerMock = { rescheduleSeries: jest.fn(async () => seriesResult), reschedule: jest.fn() };
      const applySeriesEffectsMock = jest.fn(async () => {});

      const res = await RainOutBatch.commitBatchRainOut({
        date: '2026-12-01',
        block: 'morning',
        reasonCode: 'weather_rain',
        batchKey: 'batch-series-1',
        moves: [{ serviceId: 'svc-rec', target: { date: '2026-12-03', window: { start: '09:00', end: '10:00' } } }],
        notifyCustomer: false,
        now: MID_MORNING_ET,
        conn,
        deps: {
          rebooker: rebookerMock,
          loadDayStops: async () => [recurringStop],
          loadGroupMembers: async () => [],
          loadReminderOffIds: async () => new Set(),
          applySeriesMoveEffects: applySeriesEffectsMock,
          syncRescheduleReminder: async () => true,
        },
      });
      expect(res.movedCount).toBe(1);
      expect(res.results[0]).toMatchObject({ shiftedSeries: true, boardBroadcastBySeriesEffects: true });
      expect(applySeriesEffectsMock).toHaveBeenCalledWith(expect.objectContaining({
        serviceId: 'svc-rec',
        newDate: '2026-12-03',
        notify: false,
      }));
    } finally {
      if (prevAnchor === undefined) delete process.env.GATE_COLLECTIVE_SERIES_ANCHOR;
      else process.env.GATE_COLLECTIVE_SERIES_ANCHOR = prevAnchor;
    }
  });

  test('replayDeferredBatchSms holds before 07:30 ET / after 20:00 ET and passes renderedSlotMs at 07:30 ET', async () => {
    const meta = {
      operator_approved_at: EARLY_MORNING_ET.toISOString(),
      to_phone: '+19415551234',
      message_body: 'Moved due to rain.',
      customer_id: 'cust-1',
      scheduled_service_id: 'svc-ok',
      slot_scheduled_date: '2026-12-03',
      slot_window_start: '08:00',
    };
    const sendFn = jest.fn(async () => ({ sent: true }));

    const lookupCustomerPhoneFn = jest.fn(async () => '+19415551234');
    const early = await RainOutBatch.replayDeferredBatchSms(meta, { now: EARLY_MORNING_ET, sendFn, lookupCustomerPhoneFn });
    expect(early).toMatchObject({ sent: false, code: 'QUIET_HOURS_HOLD', deferred: true });
    expect(sendFn).not.toHaveBeenCalled();

    const late = await RainOutBatch.replayDeferredBatchSms(meta, { now: LATE_EVENING_ET, sendFn, lookupCustomerPhoneFn });
    expect(late).toMatchObject({ sent: false, code: 'QUIET_HOURS_HOLD', deferred: true });
    expect(late.nextAllowedAt).toBe('2026-12-02T12:30:00.000Z');
    expect(sendFn).not.toHaveBeenCalled();

    const ok = await RainOutBatch.replayDeferredBatchSms(meta, { now: AT_0730_ET, sendFn, lookupCustomerPhoneFn });
    expect(ok).toEqual({ sent: true });
    expect(sendFn).toHaveBeenCalledWith(expect.objectContaining({
      to: '+19415551234',
      operatorInitiated: true,
      enforceMoveHold: true,
      renderedSlotMs: new Date('2026-12-03T13:00:00.000Z').getTime(),
    }));
    expect(sendFn.mock.calls[0][0].renderedSlot).toBeUndefined();
  });
});

describe('Codex Round 2 regressions (duration, partial grouped stops, day-only promises, interrupted claims, catalog holds, hold lock)', () => {
  const prevGate = process.env.GATE_RAINOUT_BATCH_MOVER;
  afterEach(() => {
    if (prevGate === undefined) delete process.env.GATE_RAINOUT_BATCH_MOVER;
    else process.env.GATE_RAINOUT_BATCH_MOVER = prevGate;
  });

  test('preserves exact non-hour service durations (75m, 90m, 45m) while aligning candidate starts on whole hours', async () => {
    const conn = makeFakeConn();
    const stops = [
      makeStop({ id: 'svc-75', window_start: '08:00:00', window_end: '09:15:00', estimated_duration_minutes: 75 }),
      makeStop({ id: 'svc-90', window_start: '09:30:00', window_end: '11:00:00', estimated_duration_minutes: 90 }),
      makeStop({ id: 'svc-45', window_start: '11:00:00', window_end: '11:45:00', estimated_duration_minutes: 45 }),
    ];
    const preview = await RainOutBatch.previewBatchRainOut({
      date: '2026-12-01',
      block: 'morning',
      now: EARLY_MORNING_ET,
      conn,
      deps: {
        rainOut: {
          loadOccupancy: async () => ({ byDate: {} }),
          conflictsForTarget: () => [],
          customerPickOffer: async () => ({ available: false, unavailableReason: 'not_recurring_plan_visit' }),
        },
        loadDayStops: async () => stops,
        loadStopAddons: async () => [],
        loadReminderOffIds: async () => new Set(),
        withCatalogKeys: async (items) => items,
        hourlyRain: async () => makeHourly({ '2026-12-01T08': 80, '2026-12-01T09': 80, '2026-12-01T10': 80, '2026-12-01T11': 80 }),
        blackoutDates: async () => new Set(),
        loadSeries: async () => new Map(),
        loadActiveOutdoorHolds: async () => [],
      },
    });
    expect(preview.movable.find((m) => m.serviceId === 'svc-75').target).toMatchObject({ date: '2026-12-01', window: { start: '13:00', end: '14:15' } });
    expect(preview.movable.find((m) => m.serviceId === 'svc-90').target).toMatchObject({ date: '2026-12-01', window: { start: '15:00', end: '16:30' } });
    // 17:00 is DAY_CLOSE, so the 45-minute stop rolls cleanly to tomorrow 08:00-08:45 preserving its exact 45m span
    expect(preview.movable.find((m) => m.serviceId === 'svc-45').target).toMatchObject({ date: '2026-12-02', window: { start: '08:00', end: '08:45' } });
  });

  test('surfaces partial grouped-stop moves as incomplete, suppresses SMS, and never locks claim as done', async () => {
    const conn = makeFakeConn();
    const anchor = makeStop({ id: 'svc-grp-a', visit_id: 'vis-1', window_start: '08:00:00', window_end: '09:00:00', is_recurring: false });
    const rebookerMock = {
      reschedule: jest.fn(async () => ({
        ok: true,
        visitMove: {
          visitId: 'vis-1',
          moved: ['svc-grp-a'],
          failed: [{ id: 'svc-grp-b', reason: 'locked' }],
          parentRetargetFailed: false,
        },
      })),
    };
    const sendMovedSmsMock = jest.fn();

    const res = await RainOutBatch.commitBatchRainOut({
      date: '2026-12-01',
      block: 'morning',
      reasonCode: 'weather_rain',
      batchKey: 'batch-partial-1',
      moves: [{ serviceId: 'svc-grp-a', target: { date: '2026-12-02', window: { start: '08:00', end: '09:00' } } }],
      notifyCustomer: true,
      now: MID_MORNING_ET,
      conn,
      deps: {
        rebooker: rebookerMock,
        rainOut: { sendMovedSms: sendMovedSmsMock, MOVABLE_STATUSES: RainOut.MOVABLE_STATUSES },
        loadDayStops: async () => [anchor],
        loadGroupMembers: async () => [anchor],
        loadReminderOffIds: async () => new Set(),
      },
    });
    expect(sendMovedSmsMock).not.toHaveBeenCalled();
    expect(res.needsAttentionCount).toBe(1);
    expect(res.results[0]).toMatchObject({
      id: 'svc-grp-a',
      incomplete: true,
      smsSent: false,
      smsReason: 'visit_move_incomplete',
      needsAttention: expect.objectContaining({ code: 'VISIT_MOVE_INCOMPLETE', memberIds: ['svc-grp-b'] }),
    });
    const stored = JSON.parse(conn._settings.get(RainOutBatch.stopClaimKey('batch-partial-1', 'svc-grp-a')));
    expect(stored.state).toBe('incomplete');

    // Retrying after anchor moved off sourceDate still surfaces needsAttention instead of clean skippedIdempotent
    const retry = await RainOutBatch.commitBatchRainOut({
      date: '2026-12-01',
      block: 'morning',
      reasonCode: 'weather_rain',
      batchKey: 'batch-partial-1',
      moves: [{ serviceId: 'svc-grp-a', target: { date: '2026-12-02', window: { start: '08:00', end: '09:00' } } }],
      notifyCustomer: true,
      now: MID_MORNING_ET,
      conn,
      deps: {
        rebooker: rebookerMock,
        rainOut: { sendMovedSms: sendMovedSmsMock, MOVABLE_STATUSES: RainOut.MOVABLE_STATUSES },
        loadDayStops: async () => [],
        loadStopById: async () => makeStop({ id: 'svc-recov', scheduled_date: '2026-12-02', window_start: '08:00:00', window_end: '09:00:00', is_recurring: false }),
        loadGroupMembers: async () => [],
        loadReminderOffIds: async () => new Set(),
      },
    });
    expect(retry.skippedIdempotentCount).toBe(0);
    expect(retry.needsAttentionCount).toBe(1);
  });

  test('preserves day-only promise markers through deferred queue and 07:30 ET replay', async () => {
    const conn = makeFakeConn();
    const stop = makeStop({ id: 'svc-day-1', scheduled_date: '2026-12-01', window_start: '08:00:00', window_end: '09:00:00', is_recurring: false });
    const guardSlotMs = new Date('2026-12-04T13:00:00.000Z').getTime();
    const sendMovedSmsMock = jest.fn(async () => ({
      sent: false,
      rendered: true,
      body: 'Rain expected — moved to Fri Dec 4. Exact arrival window follows the day before.',
      renderedKey: 'rain_out_moved_day_v1',
      templateKey: 'rain_out_moved_day_v1',
      dayRungSendArgs: { promisedWindowUnknown: true },
      metadata: {
        promise_level: 'day',
        window_unknown: true,
        guard_slot_ms: guardSlotMs,
        promised_date: '2026-12-04',
        move_notice_slot_ms: guardSlotMs,
      },
    }));

    const res = await RainOutBatch.commitBatchRainOut({
      date: '2026-12-01',
      block: 'morning',
      reasonCode: 'weather_rain',
      batchKey: 'batch-day-promise-1',
      moves: [{ serviceId: 'svc-day-1', target: { date: '2026-12-04', window: { start: '08:00', end: '09:00' } } }],
      notifyCustomer: true,
      now: EARLY_MORNING_ET,
      conn,
      deps: {
        rebooker: { reschedule: jest.fn(async () => ({ ok: true })) },
        rainOut: { sendMovedSms: sendMovedSmsMock, MOVABLE_STATUSES: RainOut.MOVABLE_STATUSES },
        loadDayStops: async () => [stop],
        loadGroupMembers: async () => [],
        loadReminderOffIds: async () => new Set(),
        syncRescheduleReminder: async () => true,
      },
    });
    expect(res.deferredSmsCount).toBe(1);
    const queuedMeta = JSON.parse(conn._smsInserts[0].metadata);
    expect(queuedMeta).toMatchObject({
      promise_level: 'day',
      window_unknown: true,
      guard_slot_ms: guardSlotMs,
      promised_date: '2026-12-04',
      move_notice_slot_ms: guardSlotMs,
      promised_window_unknown: true,
    });

    const sendFn = jest.fn(async () => ({ sent: true }));
    await RainOutBatch.replayDeferredBatchSms(queuedMeta, {
      now: AT_0730_ET,
      sendFn,
      lookupCustomerPhoneFn: async () => '+19415551234',
      lookupServiceSlotFn: async () => ({ scheduled_date: '2026-12-04', window_start: '08:00:00', status: 'rescheduled' }),
    });
    expect(sendFn).toHaveBeenCalledWith(expect.objectContaining({
      promisedWindowUnknown: true,
      renderedSlotMs: guardSlotMs,
      metadata: expect.objectContaining({
        promise_level: 'day',
        window_unknown: true,
        guard_slot_ms: guardSlotMs,
        promised_date: '2026-12-04',
        move_notice_slot_ms: guardSlotMs,
      }),
    }));
  });

  test('recovers expired in_progress and moved stop claims without double-moving or treating active claims as complete', async () => {
    const conn = makeFakeConn();
    const stop = makeStop({ id: 'svc-recov', scheduled_date: '2026-12-01', window_start: '08:00:00', window_end: '09:00:00', is_recurring: false });
    const target = { date: '2026-12-02', window: { start: '08:00', end: '09:00' } };
    const claimKey = RainOutBatch.stopClaimKey('batch-recov', 'svc-recov');

    // 1. Active non-expired in_progress claim must return ok:false stop_in_progress (NOT skippedIdempotent)
    conn._settings.set(claimKey, JSON.stringify({
      state: 'in_progress',
      batchKey: 'batch-recov',
      serviceId: 'svc-recov',
      leaseToken: 'live-worker',
      leaseExpiresAt: new Date(MID_MORNING_ET.getTime() + 60_000).toISOString(),
      at: MID_MORNING_ET.toISOString(),
    }));
    const rebookerMock = { reschedule: jest.fn(async () => ({ ok: true })) };
    const sendMovedSmsMock = jest.fn(async () => ({ sent: true }));
    const activeRes = await RainOutBatch.commitBatchRainOut({
      date: '2026-12-01',
      block: 'morning',
      reasonCode: 'weather_rain',
      batchKey: 'batch-recov',
      moves: [{ serviceId: 'svc-recov', target }],
      notifyCustomer: true,
      now: MID_MORNING_ET,
      conn,
      deps: {
        rebooker: rebookerMock,
        rainOut: { sendMovedSms: sendMovedSmsMock, MOVABLE_STATUSES: RainOut.MOVABLE_STATUSES },
        loadDayStops: async () => [stop],
        loadGroupMembers: async () => [],
        loadReminderOffIds: async () => new Set(),
        syncRescheduleReminder: async () => true,
      },
    });
    expect(activeRes.skippedIdempotentCount).toBe(0);
    expect(activeRes.results[0]).toMatchObject({ id: 'svc-recov', ok: false, inProgress: true, reason: 'stop_in_progress' });
    expect(rebookerMock.reschedule).not.toHaveBeenCalled();

    // 2. Expired `moved` claim (crashed after DB move, before SMS) resumes ONLY SMS without re-moving
    conn._settings.set(claimKey, JSON.stringify({
      state: 'moved',
      mode: 'moved',
      batchKey: 'batch-recov',
      serviceId: 'svc-recov',
      leaseToken: 'dead-worker',
      leaseExpiresAt: new Date(MID_MORNING_ET.getTime() - 10_000).toISOString(),
      at: new Date(MID_MORNING_ET.getTime() - 180_000).toISOString(),
      newDate: '2026-12-02',
      newWindow: { start: '08:00', end: '09:00' },
      sourceDate: '2026-12-01',
      reasonCode: 'weather_rain',
      notifyCustomer: true,
      jobSnapshot: { id: 'svc-recov', customer_id: 'cust-1', phone: '+19415551234', first_name: 'Jane', zip: '34211' },
      target,
    }));
    const resumedMoved = await RainOutBatch.commitBatchRainOut({
      date: '2026-12-01',
      block: 'morning',
      reasonCode: 'weather_rain',
      batchKey: 'batch-recov',
      moves: [{ serviceId: 'svc-recov', target }],
      notifyCustomer: true,
      now: MID_MORNING_ET,
      conn,
      deps: {
        rebooker: rebookerMock,
        rainOut: { sendMovedSms: sendMovedSmsMock, MOVABLE_STATUSES: RainOut.MOVABLE_STATUSES },
        loadDayStops: async () => [],
        loadStopById: async () => makeStop({ id: 'svc-recov', scheduled_date: '2026-12-02', window_start: '08:00:00', window_end: '09:00:00', is_recurring: false }),
        loadGroupMembers: async () => [],
        loadReminderOffIds: async () => new Set(),
      },
    });
    expect(rebookerMock.reschedule).not.toHaveBeenCalled();
    expect(sendMovedSmsMock).toHaveBeenCalledTimes(1);
    expect(resumedMoved.results[0]).toMatchObject({ id: 'svc-recov', ok: true, recovered: true, smsSent: true });
    expect(JSON.parse(conn._settings.get(claimKey)).state).toBe('done');

    // 3. Expired `in_progress` claim (crashed before move) reclaims and executes move + SMS
    conn._settings.set(claimKey, JSON.stringify({
      state: 'in_progress',
      batchKey: 'batch-recov',
      serviceId: 'svc-recov',
      leaseToken: 'dead-worker-2',
      leaseExpiresAt: new Date(MID_MORNING_ET.getTime() - 10_000).toISOString(),
      at: new Date(MID_MORNING_ET.getTime() - 180_000).toISOString(),
    }));
    sendMovedSmsMock.mockClear();
    const resumedInProgress = await RainOutBatch.commitBatchRainOut({
      date: '2026-12-01',
      block: 'morning',
      reasonCode: 'weather_rain',
      batchKey: 'batch-recov',
      moves: [{ serviceId: 'svc-recov', target }],
      notifyCustomer: true,
      now: MID_MORNING_ET,
      conn,
      deps: {
        rebooker: rebookerMock,
        rainOut: { sendMovedSms: sendMovedSmsMock, MOVABLE_STATUSES: RainOut.MOVABLE_STATUSES },
        loadDayStops: async () => [stop],
        loadGroupMembers: async () => [],
        loadReminderOffIds: async () => new Set(),
        syncRescheduleReminder: async () => true,
      },
    });
    expect(rebookerMock.reschedule).toHaveBeenCalledTimes(1);
    expect(sendMovedSmsMock).toHaveBeenCalledTimes(1);
    expect(resumedInProgress.movedCount).toBe(1);
    expect(JSON.parse(conn._settings.get(claimKey)).state).toBe('done');
  });

  test('resolves catalog keys for plain indoor service labels and serializes outdoor-hold writes with advisory lock', async () => {
    process.env.GATE_RAINOUT_BATCH_MOVER = 'true';
    const conn = makeFakeConn();
    await OutdoorHold.saveOutdoorHold({
      date: '2026-12-01',
      startMin: 8 * 60,
      endMin: 13 * 60,
      technicianId: 'tech-1',
      batchKey: 'batch-lock-1',
      conn,
      todayEt: '2026-12-01',
    });
    expect(conn._txCalls.length).toBeGreaterThanOrEqual(1);
    expect(conn._rawCalls.some((c) => c.sql.includes('pg_advisory_xact_lock'))).toBe(true);

    // Plain estimate labels without serviceKey resolve via withCatalogKeys so indoor services stay open
    const fakeCatalogResolver = jest.fn(async (items) => items.map((item) => {
      if (/rodent trapping/i.test(item.name)) return { ...item, serviceKey: 'rodent_trapping' };
      if (/rodent bait/i.test(item.name)) return { ...item, serviceKey: 'rodent_bait_setup' };
      if (/termite bait/i.test(item.name)) return { ...item, serviceKey: 'termite_bait' };
      return item;
    }));
    expect(await OutdoorHold.loadOutdoorHoldsForBooking(
      { customerFacing: true, serviceTypes: ['Rodent Trapping Service'] },
      { conn, todayEt: '2026-12-01', withCatalogKeysFn: fakeCatalogResolver },
    )).toEqual([]);
    expect(await OutdoorHold.isCommitBlockedByOutdoorHold({
      date: '2026-12-01', startHHMM: '09:00', endHHMM: '10:00', technicianId: 'tech-1',
      serviceTypes: ['Rodent Bait Station Setup'], conn, todayEt: '2026-12-01', withCatalogKeysFn: fakeCatalogResolver,
    })).toBe(false);
    // Termite bait stations wait for dry hours again (owner 2026-12-24).
    expect(await OutdoorHold.isCommitBlockedByOutdoorHold({
      date: '2026-12-01', startHHMM: '09:00', endHHMM: '10:00', technicianId: 'tech-1',
      serviceTypes: ['Termite Bait Stations'], conn, todayEt: '2026-12-01', withCatalogKeysFn: fakeCatalogResolver,
    })).toBe(true);
    expect(await OutdoorHold.isCommitBlockedByOutdoorHold({
      date: '2026-12-01', startHHMM: '09:00', endHHMM: '10:00', technicianId: 'tech-1',
      serviceTypes: ['Lawn Care Service'], conn, todayEt: '2026-12-01', withCatalogKeysFn: fakeCatalogResolver,
    })).toBe(true);
  });

  test('Codex Round 3: preserves scheduled_sms_log_id lineage on deferred replay and refuses Pick-Link when notifyCustomer is false', async () => {
    const sendFn = jest.fn(async () => ({ sent: true }));
    await RainOutBatch.replayDeferredBatchSms({
      operator_approved_at: EARLY_MORNING_ET.toISOString(),
      to_phone: '+19415551234',
      message_body: 'Moved due to rain.',
      customer_id: 'cust-1',
      scheduled_service_id: 'svc-lineage',
      scheduled_sms_log_id: 'sms-queue-row-42',
      notificationEventKey: 'evt-key-42',
      slot_scheduled_date: '2026-12-03',
      slot_window_start: '08:00',
    }, { now: AT_0730_ET, sendFn, lookupCustomerPhoneFn: async () => '+19415551234' });
    expect(sendFn).toHaveBeenCalledWith(expect.objectContaining({
      metadata: expect.objectContaining({
        scheduled_sms_log_id: 'sms-queue-row-42',
        notificationEventKey: 'evt-key-42',
      }),
    }));

    const conn = makeFakeConn();
    const handOffSpy = jest.fn();
    const res = await RainOutBatch.commitBatchRainOut({
      date: '2026-12-01',
      block: 'morning',
      reasonCode: 'weather_rain',
      batchKey: 'batch-pick-no-notify',
      moves: [],
      sendPickLinkIds: ['svc-pick-1'],
      notifyCustomer: false,
      now: MID_MORNING_ET,
      conn,
      deps: {
        rainOut: { handOffToCustomer: handOffSpy, MOVABLE_STATUSES: RainOut.MOVABLE_STATUSES },
        loadDayStops: async () => [makeStop({ id: 'svc-pick-1' })],
      },
    });
    expect(res).toEqual({ ok: false, reason: 'pick_link_requires_notify' });
    expect(handOffSpy).not.toHaveBeenCalled();
  });

  test('Codex Round 4: finalizes grouped move hold before sending SMS, keeps MOVE_HOLD retryable, refreshes across-midnight copy, and scopes multi-tech packing', async () => {
    const conn = makeFakeConn();
    const stop = makeStop({ id: 'svc-grp-sync', visit_id: 'vis-sync-1', scheduled_date: '2026-12-01', window_start: '08:00:00', window_end: '09:00:00', is_recurring: false });
    const callOrder = [];
    const syncReminderMock = jest.fn(async () => {
      callOrder.push('sync');
      return true;
    });
    const sendMovedSmsMock = jest.fn(async () => {
      callOrder.push('sms');
      return { sent: true };
    });

    const syncedRes = await RainOutBatch.commitBatchRainOut({
      date: '2026-12-01',
      block: 'morning',
      reasonCode: 'weather_rain',
      batchKey: 'batch-sync-order-1',
      moves: [{ serviceId: 'svc-grp-sync', target: { date: '2026-12-02', window: { start: '08:00', end: '09:00' } } }],
      notifyCustomer: true,
      now: MID_MORNING_ET,
      conn,
      deps: {
        rebooker: { reschedule: jest.fn(async () => ({ ok: true, visitMove: { visitId: 'vis-sync-1', moved: ['svc-grp-sync'], failed: [] } })) },
        rainOut: { sendMovedSms: sendMovedSmsMock, MOVABLE_STATUSES: RainOut.MOVABLE_STATUSES },
        syncRescheduleReminder: syncReminderMock,
        loadDayStops: async () => [stop],
        loadGroupMembers: async () => [stop],
        loadReminderOffIds: async () => new Set(),
      },
    });
    expect(callOrder).toEqual(['sync', 'sms']);
    expect(syncedRes.results[0]).toMatchObject({ ok: true, smsSent: true, reminderSynced: true });

    // If sendMovedSms still returns MOVE_HOLD, claim stays in state 'moved' (retryable) rather than 'done'
    const holdConn = makeFakeConn();
    const holdRes = await RainOutBatch.commitBatchRainOut({
      date: '2026-12-01',
      block: 'morning',
      reasonCode: 'weather_rain',
      batchKey: 'batch-hold-retry-1',
      moves: [{ serviceId: 'svc-grp-sync', target: { date: '2026-12-02', window: { start: '08:00', end: '09:00' } } }],
      notifyCustomer: true,
      now: MID_MORNING_ET,
      conn: holdConn,
      deps: {
        rebooker: { reschedule: jest.fn(async () => ({ ok: true })) },
        rainOut: { sendMovedSms: jest.fn(async () => ({ sent: false, reason: 'MOVE_HOLD' })), MOVABLE_STATUSES: RainOut.MOVABLE_STATUSES },
        syncRescheduleReminder: jest.fn(async () => false),
        loadDayStops: async () => [stop],
        loadGroupMembers: async () => [stop],
        loadReminderOffIds: async () => new Set(),
      },
    });
    expect(holdRes.results[0]).toMatchObject({ ok: true, smsSent: false, smsReason: 'MOVE_HOLD', moveHoldPending: true });
    expect(JSON.parse(holdConn._settings.get(RainOutBatch.stopClaimKey('batch-hold-retry-1', 'svc-grp-sync'))).state).toBe('moved');

    // Evening move (8:15 PM ET Tue Dec 1 for Wed Dec 2 route): renderOnly receives tomorrow's 07:30 ET delivery timestamp
    const eveConn = makeFakeConn();
    const eveStop = makeStop({ id: 'svc-eve', scheduled_date: '2026-12-02', window_start: '08:00:00', window_end: '09:00:00', is_recurring: false });
    const eveSendSpy = jest.fn(async () => ({ sent: false, rendered: true, body: 'Rain today...', renderedKey: 'rain_out_moved_v2' }));
    await RainOutBatch.commitBatchRainOut({
      date: '2026-12-02',
      block: 'morning',
      reasonCode: 'weather_rain',
      batchKey: 'batch-midnight-1',
      moves: [{ serviceId: 'svc-eve', target: { date: '2026-12-03', window: { start: '08:00', end: '09:00' } } }],
      notifyCustomer: true,
      now: LATE_EVENING_ET,
      conn: eveConn,
      deps: {
        rebooker: { reschedule: jest.fn(async () => ({ ok: true })) },
        rainOut: { sendMovedSms: eveSendSpy, MOVABLE_STATUSES: RainOut.MOVABLE_STATUSES },
        syncRescheduleReminder: jest.fn(async () => true),
        loadDayStops: async () => [eveStop],
        loadGroupMembers: async () => [],
        loadReminderOffIds: async () => new Set(),
      },
    });
    expect(eveSendSpy).toHaveBeenCalledWith(expect.objectContaining({
      renderOnly: true,
      now: new Date('2026-12-02T12:30:00.000Z'),
    }));

    // Multi-tech packing honors GATE_MULTI_TECH_CONFIRM (off = tech-blind, so 2 techs cannot share 13:00)
    const prevMultiTech = process.env.GATE_MULTI_TECH_CONFIRM;
    delete process.env.GATE_MULTI_TECH_CONFIRM;
    try {
      const twoTechStops = [
        makeStop({ id: 'svc-t1', technician_id: 'tech-1', window_start: '08:00:00', window_end: '09:00:00' }),
        makeStop({ id: 'svc-t2', technician_id: 'tech-2', window_start: '08:00:00', window_end: '09:00:00' }),
      ];
      const preview = await RainOutBatch.previewBatchRainOut({
        date: '2026-12-01',
        block: 'morning',
        now: EARLY_MORNING_ET,
        conn: makeFakeConn(),
        deps: {
          rainOut: {
            loadOccupancy: async () => ({ byDate: {} }),
            conflictsForTarget: () => [],
            customerPickOffer: async () => ({ available: false, unavailableReason: 'not_recurring_plan_visit' }),
          },
          loadDayStops: async () => twoTechStops,
          loadStopAddons: async () => [],
          loadReminderOffIds: async () => new Set(),
          withCatalogKeys: async (items) => items,
          hourlyRain: async () => makeHourly({ '2026-12-01T08': 80 }),
          blackoutDates: async () => new Set(),
          loadSeries: async () => new Map(),
          loadActiveOutdoorHolds: async () => [],
        },
      });
      expect(preview.movable.map((m) => m.target.window.start)).toEqual(['13:00', '14:00']);
    } finally {
      if (prevMultiTech === undefined) delete process.env.GATE_MULTI_TECH_CONFIRM;
      else process.env.GATE_MULTI_TECH_CONFIRM = prevMultiTech;
    }
  });

  test('Codex Round 5: preserves anchor own duration on grouped stops while packing full stop span, and resolves funnel Termite Inspection label as indoor', async () => {
    const conn = makeFakeConn();
    const anchor = makeStop({ id: 'svc-grp-1h', visit_id: 'vis-span', window_start: '08:00:00', window_end: '09:00:00', estimated_duration_minutes: 60, is_recurring: false });
    const sibling = makeStop({ id: 'svc-grp-2h', visit_id: 'vis-span', window_start: '08:00:00', window_end: '10:00:00', estimated_duration_minutes: 120, is_recurring: false });

    // Packing reserves the full 120m grouped span (13:00-15:00)
    const preview = await RainOutBatch.previewBatchRainOut({
      date: '2026-12-01',
      block: 'morning',
      now: EARLY_MORNING_ET,
      conn,
      deps: {
        rainOut: {
          loadOccupancy: async () => ({ byDate: {} }),
          conflictsForTarget: () => [],
          customerPickOffer: async () => ({ available: false, unavailableReason: 'grouped_stop' }),
        },
        loadDayStops: async () => [anchor, sibling],
        loadGroupMembers: async () => [anchor, sibling],
        loadStopAddons: async () => [],
        loadReminderOffIds: async () => new Set(),
        withCatalogKeys: async (items) => items,
        hourlyRain: async () => makeHourly({ '2026-12-01T08': 80, '2026-12-01T09': 80 }),
        blackoutDates: async () => new Set(),
        loadSeries: async () => new Map(),
        loadActiveOutdoorHolds: async () => [],
      },
    });
    expect(preview.movable[0].target.window).toEqual({ start: '13:00', end: '15:00' });

    // Writing passes the anchor's own 60m duration (13:00-14:00), not the 2h grouped span
    const rebookerMock = { reschedule: jest.fn(async () => ({ ok: true })) };
    await RainOutBatch.commitBatchRainOut({
      date: '2026-12-01',
      block: 'morning',
      reasonCode: 'weather_rain',
      batchKey: 'batch-grp-anchor-dur',
      moves: [{ serviceId: 'svc-grp-1h', target: preview.movable[0].target }],
      notifyCustomer: false,
      now: MID_MORNING_ET,
      conn,
      deps: {
        rebooker: rebookerMock,
        syncRescheduleReminder: async () => true,
        loadDayStops: async () => [anchor, sibling],
        loadGroupMembers: async () => [anchor, sibling],
        loadReminderOffIds: async () => new Set(),
      },
    });
    expect(rebookerMock.reschedule).toHaveBeenCalledWith(
      'svc-grp-1h',
      '2026-12-01',
      { start: '13:00', end: '14:00' },
      'weather_rain',
      'admin',
      expect.any(Object),
    );

    // Funnel label 'Termite Inspection' with serviceKey: null resolves via withCatalogKeys to indoor (not blocked)
    process.env.GATE_RAINOUT_BATCH_MOVER = 'true';
    const holdConn = makeFakeConn();
    await OutdoorHold.saveOutdoorHold({
      date: '2026-12-01', startMin: 8 * 60, endMin: 13 * 60, technicianId: 'tech-1',
      batchKey: 'batch-termite-label', conn: holdConn, todayEt: '2026-12-01',
    });
    const catalogResolver = jest.fn(async (items) => items.map((i) => (/termite inspection/i.test(i.name) ? { ...i, serviceKey: 'termite_inspection' } : i)));
    expect(await OutdoorHold.isCommitBlockedByOutdoorHold({
      date: '2026-12-01', startHHMM: '09:00', endHHMM: '10:00', technicianId: 'tech-1',
      serviceTypes: [{ name: 'Termite Inspection', serviceKey: null }],
      conn: holdConn, todayEt: '2026-12-01', withCatalogKeysFn: catalogResolver,
    })).toBe(false);
    expect(catalogResolver).toHaveBeenCalledTimes(1);
  });

  test('Codex Round 6: classifies indoor primary + outdoor add-on as outdoor, rechecks live clock per stop across 8 PM ET, and filters ASAP estimate slots against outdoor holds', async () => {
    // 1. Indoor primary service with an outdoor add-on must be treated as outdoor (NOT keptIndoor)
    const indoorWithOutdoorAddon = makeStop({
      id: 'svc-addon-mix',
      service_type: 'Termite Inspection Service',
      service_key_snapshot: 'termite_inspection',
      window_start: '08:00:00',
      window_end: '09:00:00',
    });
    const preview = await RainOutBatch.previewBatchRainOut({
      date: '2026-12-01',
      block: 'morning',
      now: EARLY_MORNING_ET,
      conn: makeFakeConn(),
      deps: {
        rainOut: {
          loadOccupancy: async () => ({ byDate: {} }),
          conflictsForTarget: () => [],
          customerPickOffer: async () => ({ available: false, unavailableReason: 'not_recurring_plan_visit' }),
        },
        loadDayStops: async () => [indoorWithOutdoorAddon],
        loadStopAddons: async () => [
          { scheduled_service_id: 'svc-addon-mix', service_name: 'Mosquito Control Treatment', service_key_snapshot: 'mosquito_treatment' },
        ],
        loadReminderOffIds: async () => new Set(),
        withCatalogKeys: async (items) => items,
        hourlyRain: async () => makeHourly({ '2026-12-01T08': 85 }),
        blackoutDates: async () => new Set(),
        loadSeries: async () => new Map(),
        loadActiveOutdoorHolds: async () => [],
      },
    });
    expect(preview.keptIndoor).toEqual([]);
    expect(preview.movable.map((m) => m.serviceId)).toEqual(['svc-addon-mix']);

    // 2. Live clock crossing 20:00 ET mid-batch: stop 1 sends immediately (19:59:55 ET), stop 2 defers to 07:30 ET tomorrow (20:00:05 ET)
    let fakeClock = new Date('2026-12-02T00:59:55Z'); // 19:59:55 ET Tue Dec 1
    const nowFn = () => fakeClock;
    const stop1 = makeStop({ id: 'svc-tick-1', scheduled_date: '2026-12-02', window_start: '08:00:00', window_end: '09:00:00', is_recurring: false });
    const stop2 = makeStop({ id: 'svc-tick-2', scheduled_date: '2026-12-02', window_start: '09:00:00', window_end: '10:00:00', is_recurring: false });
    const tickConn = makeFakeConn();
    const tickSendMock = jest.fn(async ({ renderOnly }) => (
      renderOnly ? { sent: false, rendered: true, body: 'Deferred text', renderedKey: 'rain_out_moved_v2' } : { sent: true }
    ));
    const tickRes = await RainOutBatch.commitBatchRainOut({
      date: '2026-12-02',
      block: 'morning',
      reasonCode: 'weather_rain',
      batchKey: 'batch-clock-cross-1',
      moves: [
        { serviceId: 'svc-tick-1', target: { date: '2026-12-03', window: { start: '08:00', end: '09:00' } } },
        { serviceId: 'svc-tick-2', target: { date: '2026-12-03', window: { start: '09:00', end: '10:00' } } },
      ],
      notifyCustomer: true,
      conn: tickConn,
      deps: {
        nowFn,
        rebooker: {
          reschedule: jest.fn(async (id) => {
            if (id === 'svc-tick-2') fakeClock = new Date('2026-12-02T01:00:05Z'); // 20:00:05 ET!
            return { ok: true };
          }),
        },
        rainOut: { sendMovedSms: tickSendMock, MOVABLE_STATUSES: RainOut.MOVABLE_STATUSES },
        syncRescheduleReminder: async () => true,
        captureReminderGuards: async () => [],
        rearmReminderWindows: async () => {},
        loadDayStops: async () => [stop1, stop2],
        loadGroupMembers: async () => [],
        loadReminderOffIds: async () => new Set(),
      },
    });
    expect(tickRes.results.find((r) => r.id === 'svc-tick-1')).toMatchObject({ smsSent: true, smsDeferred: false });
    expect(tickRes.results.find((r) => r.id === 'svc-tick-2')).toMatchObject({ smsSent: false, smsDeferred: true });

    // 3. filterOutdoorHeldSlots drops held morning ASAP estimate slots for outdoor services while keeping indoor open
    process.env.GATE_RAINOUT_BATCH_MOVER = 'true';
    const holds = [{ date: '2026-12-01', startMin: 8 * 60, endMin: 13 * 60, technicianId: 'tech-1' }];
    const asapSlots = [
      { slotId: 'am', date: '2026-12-01', windowStart: '09:00', windowEnd: '10:00', techId: 'tech-1' },
      { slotId: 'pm', date: '2026-12-01', windowStart: '14:00', windowEnd: '15:00', techId: 'tech-1' },
    ];
    const outdoorKept = await OutdoorHold.filterOutdoorHeldSlots(asapSlots, {
      serviceTypes: [{ name: 'Quarterly Pest Control', serviceKey: 'pest_control' }],
      holds,
      todayEt: '2026-12-01',
    });
    expect(outdoorKept.map((s) => s.slotId)).toEqual(['pm']);
    const indoorKept = await OutdoorHold.filterOutdoorHeldSlots(asapSlots, {
      serviceTypes: [{ name: 'Termite Inspection', serviceKey: 'termite_inspection' }],
      holds,
      todayEt: '2026-12-01',
    });
    expect(indoorKept.map((s) => s.slotId)).toEqual(['am', 'pm']);

    // 4. makeRoomAdmit-style outdoor-hold predicate drops held morning make-room candidates while allowing afternoon
    expect(OutdoorHold.slotBlockedByOutdoorHold(holds, { date: '2026-12-01', technicianId: 'tech-1', startMin: 9 * 60, endMin: 10 * 60 })).toBe(true);
    expect(OutdoorHold.slotBlockedByOutdoorHold(holds, { date: '2026-12-01', technicianId: 'tech-1', startMin: 14 * 60, endMin: 15 * 60 })).toBe(false);
  });

  test('Codex Round 8: stops notifying when fenced claim CAS loses ownership, and covers/re-arms reminder windows around immediate daytime SMS', async () => {
    // 1. Lost ownership on fenced CAS after move commits must NOT send or queue SMS
    const conn = makeFakeConn();
    const stop = makeStop({ id: 'svc-lease-lost', scheduled_date: '2026-12-01', window_start: '08:00:00', window_end: '09:00:00', is_recurring: false });
    const claimKey = RainOutBatch.stopClaimKey('batch-lease-lost', 'svc-lease-lost');
    const sendMovedSmsMock = jest.fn(async () => ({ sent: true }));
    const resLost = await RainOutBatch.commitBatchRainOut({
      date: '2026-12-01',
      block: 'morning',
      reasonCode: 'weather_rain',
      batchKey: 'batch-lease-lost',
      moves: [{ serviceId: 'svc-lease-lost', target: { date: '2026-12-02', window: { start: '08:00', end: '09:00' } } }],
      notifyCustomer: true,
      now: MID_MORNING_ET,
      conn,
      deps: {
        rebooker: {
          reschedule: jest.fn(async () => {
            // Simulate a recovering worker taking over the expired lease mid-move!
            conn._settings.set(claimKey, JSON.stringify({ state: 'in_progress', leaseToken: 'other-worker' }));
            return { ok: true };
          }),
        },
        rainOut: { sendMovedSms: sendMovedSmsMock, MOVABLE_STATUSES: RainOut.MOVABLE_STATUSES },
        syncRescheduleReminder: async () => true,
        captureReminderGuards: async () => [],
        rearmReminderWindows: async () => {},
        loadDayStops: async () => [stop],
        loadGroupMembers: async () => [],
        loadReminderOffIds: async () => new Set(),
      },
    });
    expect(sendMovedSmsMock).not.toHaveBeenCalled();
    expect(resLost.results[0]).toMatchObject({ id: 'svc-lease-lost', ok: true, leaseLost: true, smsSent: false, smsReason: 'lease_lost' });

    // 2. Daytime immediate send passes willNotify: true to syncRescheduleReminder and re-arms windows if SMS fails
    const syncSpy = jest.fn(async () => true);
    const guardsSpy = jest.fn(async () => [{ id: 'rem-1', appointmentTime: new Date('2026-12-02T13:00:00Z'), updatedAt: new Date() }]);
    const rearmSpy = jest.fn(async () => {});
    const resFailedSms = await RainOutBatch.commitBatchRainOut({
      date: '2026-12-01',
      block: 'morning',
      reasonCode: 'weather_rain',
      batchKey: 'batch-rearm-1',
      moves: [{ serviceId: 'svc-lease-lost', target: { date: '2026-12-02', window: { start: '08:00', end: '09:00' } } }],
      notifyCustomer: true,
      now: MID_MORNING_ET,
      conn: makeFakeConn(),
      deps: {
        rebooker: { reschedule: jest.fn(async () => ({ ok: true })) },
        rainOut: { sendMovedSms: jest.fn(async () => ({ sent: false, reason: 'provider_error' })), MOVABLE_STATUSES: RainOut.MOVABLE_STATUSES },
        syncRescheduleReminder: syncSpy,
        captureReminderGuards: guardsSpy,
        rearmReminderWindows: rearmSpy,
        loadDayStops: async () => [stop],
        loadGroupMembers: async () => [],
        loadReminderOffIds: async () => new Set(),
      },
    });
    expect(syncSpy).toHaveBeenCalledWith('svc-lease-lost', '2026-12-02', { start: '08:00', end: '09:00' }, {
      willNotify: true,
      expectSchedule: { date: '2026-12-02', windowStart: '08:00' },
    });
    expect(guardsSpy).toHaveBeenCalledWith('svc-lease-lost');
    expect(rearmSpy).toHaveBeenCalledTimes(1);
    expect(resFailedSms.results[0]).toMatchObject({ ok: true, smsSent: false, reminderSynced: true });
  });

  test('Codex Round 9: honors scheduler-resolved recipient phone corrections, blocks unauthorized phones, and preserves tech shift/work-day warnings', async () => {
    // 1. Deferred enqueue stamps refresh_customer_phone: true so scheduler refreshes live customer phone
    const conn = makeFakeConn();
    const stop = makeStop({ id: 'svc-r9-1', phone: '+19415551111', is_recurring: false });
    await RainOutBatch.commitBatchRainOut({
      date: '2026-12-01',
      block: 'morning',
      reasonCode: 'weather_rain',
      batchKey: 'batch-r9-refresh',
      moves: [{ serviceId: 'svc-r9-1', target: { date: '2026-12-02', window: { start: '08:00', end: '09:00' } } }],
      notifyCustomer: true,
      now: EARLY_MORNING_ET,
      conn,
      deps: {
        rebooker: { reschedule: jest.fn(async () => ({ ok: true })) },
        rainOut: {
          sendMovedSms: jest.fn(async () => ({ sent: false, rendered: true, body: 'Moved due to rain.', renderedKey: 'rain_out_moved_v2' })),
          MOVABLE_STATUSES: RainOut.MOVABLE_STATUSES,
        },
        loadDayStops: async () => [stop],
        loadGroupMembers: async () => [],
        loadReminderOffIds: async () => new Set(),
        syncRescheduleReminder: async () => true,
      },
    });
    const queuedMeta = JSON.parse(conn._smsInserts[0].metadata);
    expect(queuedMeta.refresh_customer_phone).toBe(true);

    // 2. Scheduler passes resolved_to_phone (corrected phone); replay sends to corrected phone and ignores stale meta.to_phone
    const sendFn = jest.fn(async () => ({ sent: true }));
    const correctedRes = await RainOutBatch.replayDeferredBatchSms(
      { ...queuedMeta, resolved_to_phone: '(941) 555-9876' },
      { now: AT_0730_ET, sendFn, lookupCustomerPhoneFn: async () => '+19415559876' },
    );
    expect(correctedRes).toEqual({ sent: true });
    expect(sendFn).toHaveBeenCalledWith(expect.objectContaining({
      to: '+19415559876',
      identityTrustLevel: 'phone_matches_customer',
    }));

    // 3. Cleared customer phone blocks terminally; never texts stale snapshot under verified trust
    sendFn.mockClear();
    const clearedRes = await RainOutBatch.replayDeferredBatchSms(
      queuedMeta,
      { now: AT_0730_ET, sendFn, lookupCustomerPhoneFn: async () => null },
    );
    expect(clearedRes).toMatchObject({ sent: false, blocked: true, code: 'RECIPIENT_NOT_AUTHORIZED' });
    expect(clearedRes.retryable).toBeUndefined();
    expect(sendFn).not.toHaveBeenCalled();

    // 4. Mismatched live phone with refresh_customer_phone fails closed retryably; legacy non-refresh row blocks terminally
    const raceRes = await RainOutBatch.replayDeferredBatchSms(
      { ...queuedMeta, resolved_to_phone: '+19415551111' },
      { now: AT_0730_ET, sendFn, lookupCustomerPhoneFn: async () => '+19415559876' },
    );
    expect(raceRes).toMatchObject({ sent: false, blocked: true, code: 'RECIPIENT_PHONE_CHANGED', retryable: true });
    const legacyMismatch = await RainOutBatch.replayDeferredBatchSms(
      { ...queuedMeta, refresh_customer_phone: false },
      { now: AT_0730_ET, sendFn, lookupCustomerPhoneFn: async () => '+19415559876' },
    );
    expect(legacyMismatch).toMatchObject({ sent: false, blocked: true, code: 'RECIPIENT_NOT_AUTHORIZED' });
    expect(legacyMismatch.retryable).toBeUndefined();

    // 5. Lookup failure fails closed retryably
    const dbErrRes = await RainOutBatch.replayDeferredBatchSms(
      queuedMeta,
      { now: AT_0730_ET, sendFn, lookupCustomerPhoneFn: async () => { throw new Error('db timeout'); } },
    );
    expect(dbErrRes).toMatchObject({ sent: false, blocked: true, code: 'RECIPIENT_LOOKUP_FAILED', retryable: true });
    expect(sendFn).not.toHaveBeenCalled();

    // 6. Preserves technician work-day & shift warnings on both single and series moves (and across idempotent retries)
    const prevSeriesGate = process.env.GATE_COLLECTIVE_SERIES_ANCHOR;
    process.env.GATE_COLLECTIVE_SERIES_ANCHOR = 'true';
    try {
      const singleStop = makeStop({ id: 'svc-warn-1', is_recurring: false });
      const seriesStop = makeStop({ id: 'svc-warn-2', is_recurring: true, window_start: '09:00:00', window_end: '10:00:00' });
      const warnConn = makeFakeConn();
      const warnRes = await RainOutBatch.commitBatchRainOut({
        date: '2026-12-01',
        block: 'morning',
        reasonCode: 'weather_rain',
        batchKey: 'batch-r9-warnings',
        moves: [
          { serviceId: 'svc-warn-1', target: { date: '2026-12-02', window: { start: '16:00', end: '17:00' } } },
          { serviceId: 'svc-warn-2', target: { date: '2026-12-05', window: { start: '08:00', end: '09:00' } } },
        ],
        notifyCustomer: false,
        now: MID_MORNING_ET,
        conn: warnConn,
        deps: {
          rebooker: {
            reschedule: jest.fn(async () => ({
              ok: true,
              warnings: ["Outside Alex's shift hours (ends 16:00)."],
            })),
            rescheduleSeries: jest.fn(async () => ({
              rescheduledOccurrences: [{ id: 'svc-warn-2' }],
              warnings: ["Alex doesn't usually work Saturdays."],
            })),
          },
          applySeriesMoveEffects: jest.fn(async () => {}),
          syncRescheduleReminder: async () => true,
          loadDayStops: async () => [singleStop, seriesStop],
          loadGroupMembers: async () => [],
          loadReminderOffIds: async () => new Set(),
        },
      });
      expect(warnRes.warningCount).toBe(2);
      expect(warnRes.warnings).toEqual([
        "Outside Alex's shift hours (ends 16:00).",
        "Alex doesn't usually work Saturdays.",
      ]);
      expect(warnRes.results[0].warnings).toEqual(["Outside Alex's shift hours (ends 16:00)."]);
      expect(warnRes.results[1].warnings).toEqual(["Alex doesn't usually work Saturdays."]);

      // Idempotent retry also surfaces preserved warnings
      const retryWarn = await RainOutBatch.commitBatchRainOut({
        date: '2026-12-01',
        block: 'morning',
        reasonCode: 'weather_rain',
        batchKey: 'batch-r9-warnings',
        moves: [
          { serviceId: 'svc-warn-1', target: { date: '2026-12-02', window: { start: '16:00', end: '17:00' } } },
          { serviceId: 'svc-warn-2', target: { date: '2026-12-05', window: { start: '08:00', end: '09:00' } } },
        ],
        notifyCustomer: false,
        now: MID_MORNING_ET,
        conn: warnConn,
        deps: {
          loadDayStops: async () => [],
          loadGroupMembers: async () => [],
          loadReminderOffIds: async () => new Set(),
        },
      });
      expect(retryWarn.warningCount).toBe(2);
      expect(retryWarn.warnings).toEqual([
        "Outside Alex's shift hours (ends 16:00).",
        "Alex doesn't usually work Saturdays.",
      ]);
    } finally {
      if (prevSeriesGate === undefined) delete process.env.GATE_COLLECTIVE_SERIES_ANCHOR;
      else process.env.GATE_COLLECTIVE_SERIES_ANCHOR = prevSeriesGate;
    }

    // 7. Weather hold check uses lengthened final endHHMM (e.g. 60m -> 90m upgrade overlapping 10:00 hold)
    process.env.GATE_RAINOUT_BATCH_MOVER = 'true';
    const holdConn = makeFakeConn();
    await OutdoorHold.saveOutdoorHold({
      date: '2026-12-01', startMin: 10 * 60, endMin: 13 * 60, technicianId: 'tech-1', batchKey: 'b-r9-hold', conn: holdConn, todayEt: '2026-12-01',
    });
    // Original 60m window (09:00-10:00) cleared the 10:00 hold, but accepted 90m window (09:00-10:30) overlaps!
    expect(await OutdoorHold.isCommitBlockedByOutdoorHold({
      date: '2026-12-01', startHHMM: '09:00', endHHMM: '10:00', durationMinutes: 90, technicianId: 'tech-1',
      serviceTypes: [{ name: 'Lawn Care Service', serviceKey: 'lawn_care' }], conn: holdConn, todayEt: '2026-12-01',
    })).toBe(false);
    expect(await OutdoorHold.isCommitBlockedByOutdoorHold({
      date: '2026-12-01', startHHMM: '09:00', endHHMM: '10:30', durationMinutes: 90, technicianId: 'tech-1',
      serviceTypes: [{ name: 'Lawn Care Service', serviceKey: 'lawn_care' }], conn: holdConn, todayEt: '2026-12-01',
    })).toBe(true);
  });

  test('Codex Round 10: bounds claim key <= 100 chars, selects full ss.* lock fields, and expands windowless group members before classifying', async () => {
    // 1. Bounded per-stop claim key always fits system_settings.key VARCHAR(100)
    const maxBatchKey = `rain-2026-12-01-morning-${'t'.repeat(104)}`;
    expect(maxBatchKey.length).toBe(128);
    const uuid = '123e4567-e89b-12d3-a456-426614174000';
    const keyA = RainOutBatch.stopClaimKey(maxBatchKey, uuid);
    const keyB = RainOutBatch.stopClaimKey(maxBatchKey, '123e4567-e89b-12d3-a456-426614174001');
    expect(keyA.length).toBe(89);
    expect(keyA.length).toBeLessThanOrEqual(100);
    expect(keyA).not.toBe(keyB);

    // 2. STOP_SELECT_COLS includes ss.* (auto_dispatch_locked, auto_dispatch_excluded, held_at, source_action, customer_confirmed) and cust_id
    expect(RainOutBatch._test.STOP_SELECT_COLS).toContain('ss.*');
    expect(RainOutBatch._test.STOP_SELECT_COLS).toContain('c.id as cust_id');

    // 3. Preview expands windowless outdoor group sibling attached to a windowed indoor stop BEFORE classifying & reminder-off splitting
    const windowedIndoor = makeStop({
      id: 'svc-win-in',
      visit_id: 'vis-mixed-1',
      service_type: 'Termite Inspection',
      service_key_snapshot: 'termite_inspection',
      window_start: '08:00:00',
      window_end: '09:00:00',
      is_recurring: false,
    });
    const windowlessOutdoor = {
      id: 'svc-winless-out',
      customer_id: 'cust-1',
      property_id: 'prop-1',
      visit_id: 'vis-mixed-1',
      service_type: 'Quarterly Pest Control Service',
      service_key_snapshot: 'pest_control',
      window_start: null,
      window_end: null,
      estimated_duration_minutes: 60,
      status: 'confirmed',
    };
    const preview = await RainOutBatch.previewBatchRainOut({
      date: '2026-12-01',
      block: 'morning',
      reasonCode: 'weather_rain',
      now: MID_MORNING_ET,
      conn: makeFakeConn(),
      deps: {
        loadDayStops: async () => [windowedIndoor],
        loadGroupMembers: async () => [windowedIndoor, windowlessOutdoor],
        loadStopAddons: async () => [],
        loadReminderOffIds: async () => new Set(),
        hourlyRain: async () => makeHourly({ '2026-12-01T08': 80 }),
        blackoutDates: async () => new Set(),
        rainOut: {
          loadOccupancy: async () => [],
          conflictsForTarget: () => [],
          customerPickOffer: async () => ({ available: false, unavailableReason: 'grouped_stop' }),
          MOVABLE_STATUSES: RainOut.MOVABLE_STATUSES,
        },
        withCatalogKeys: async (items) => items,
        loadSeries: async () => new Map(),
        loadActiveOutdoorHolds: async () => [],
      },
    });
    expect(preview.keptIndoor).toHaveLength(0);
    expect(preview.movable).toHaveLength(1);
    expect(preview.movable[0].serviceId).toBe('svc-win-in');
    expect(preview.movable[0].memberIds).toEqual(['svc-win-in', 'svc-winless-out']);
    expect(preview.movable[0].currentWindow).toEqual({ start: '08:00', end: '09:00' });

    // 4. Windowless sibling with reminders off routes the entire grouped visit to Office Call List
    const previewOff = await RainOutBatch.previewBatchRainOut({
      date: '2026-12-01',
      block: 'morning',
      reasonCode: 'weather_rain',
      now: MID_MORNING_ET,
      conn: makeFakeConn(),
      deps: {
        loadDayStops: async () => [windowedIndoor],
        loadGroupMembers: async () => [windowedIndoor, windowlessOutdoor],
        loadStopAddons: async () => [],
        loadReminderOffIds: async (_conn, rows) => (rows.some((r) => r.id === 'svc-winless-out') ? new Set(['svc-winless-out']) : new Set()),
        hourlyRain: async () => makeHourly({ '2026-12-01T08': 80 }),
        blackoutDates: async () => new Set(),
        rainOut: {
          loadOccupancy: async () => [],
          conflictsForTarget: () => [],
          customerPickOffer: async () => ({ available: false, unavailableReason: 'grouped_stop' }),
          MOVABLE_STATUSES: RainOut.MOVABLE_STATUSES,
        },
        withCatalogKeys: async (items) => items,
        loadSeries: async () => new Map(),
        loadActiveOutdoorHolds: async () => [],
      },
    });
    expect(previewOff.movable).toHaveLength(0);
    expect(previewOff.callList).toEqual([expect.objectContaining({ serviceId: 'svc-win-in', reason: 'reminders_off' })]);
  });

  test('Codex Round 11: deferred notice queueing is atomic with claim completion and idempotent across claim recovery', async () => {
    const conn = makeFakeConn();
    const stop = makeStop({ id: 'svc-r11-idem', is_recurring: false });
    const sendMovedSmsMock = jest.fn(async () => ({
      sent: false,
      rendered: true,
      body: 'Moved due to rain.',
      renderedKey: 'rain_out_moved_v2',
    }));
    const deps = {
      rebooker: { reschedule: jest.fn(async () => ({ ok: true })) },
      rainOut: { sendMovedSms: sendMovedSmsMock, MOVABLE_STATUSES: RainOut.MOVABLE_STATUSES },
      loadDayStops: async () => [stop],
      loadGroupMembers: async () => [],
      loadReminderOffIds: async () => new Set(),
      syncRescheduleReminder: async () => true,
    };

    // 1. Early-morning commit atomically persists the deferred sms_log row and flips claim to 'done' under an advisory lock
    const first = await RainOutBatch.commitBatchRainOut({
      date: '2026-12-01',
      block: 'morning',
      reasonCode: 'weather_rain',
      batchKey: 'batch-r11-1',
      moves: [{ serviceId: 'svc-r11-idem', target: { date: '2026-12-02', window: { start: '08:00', end: '09:00' } } }],
      notifyCustomer: true,
      now: EARLY_MORNING_ET,
      conn,
      deps,
    });
    expect(first.deferredSmsCount).toBe(1);
    expect(conn._smsInserts).toHaveLength(1);
    expect(conn._txCalls.length).toBeGreaterThanOrEqual(1);
    expect(conn._rawCalls.some((c) => /pg_advisory_xact_lock/.test(c.sql))).toBe(true);
    const claimKey = RainOutBatch.stopClaimKey('batch-r11-1', 'svc-r11-idem');
    expect(JSON.parse(conn._settings.get(claimKey)).state).toBe('done');
    const insertedMeta = JSON.parse(conn._smsInserts[0].metadata);
    expect(insertedMeta.notificationEventKey).toMatch(/^rain_out_batch:[a-f0-9]{64}:move$/);

    // 2. Even if the claim were reset to expired 'moved' after the sms_log insert, recovery MUST NOT enqueue a second row
    conn._settings.set(claimKey, JSON.stringify({
      state: 'moved',
      mode: 'moved',
      newDate: '2026-12-02',
      newWindow: { start: '08:00', end: '09:00' },
      sourceDate: '2026-12-01',
      reasonCode: 'weather_rain',
      notifyCustomer: true,
      jobSnapshot: stop,
      target: { date: '2026-12-02', window: { start: '08:00', end: '09:00' } },
      leaseToken: 'stale-lease',
      leaseExpiresAt: new Date(EARLY_MORNING_ET.getTime() - 1000).toISOString(),
      at: new Date(EARLY_MORNING_ET.getTime() - 60000).toISOString(),
    }));
    const recovered = await RainOutBatch.commitBatchRainOut({
      date: '2026-12-01',
      block: 'morning',
      reasonCode: 'weather_rain',
      batchKey: 'batch-r11-1',
      moves: [{ serviceId: 'svc-r11-idem', target: { date: '2026-12-02', window: { start: '08:00', end: '09:00' } } }],
      notifyCustomer: true,
      now: EARLY_MORNING_ET,
      conn,
      deps: { ...deps, loadDayStops: async () => [] },
    });
    expect(recovered.deferredSmsCount).toBe(1);
    expect(conn._smsInserts).toHaveLength(1);
    expect(JSON.parse(conn._settings.get(claimKey)).state).toBe('done');

    // 3. If a worker loses its fenced lease while rendering deferred SMS, it MUST NOT insert any sms_log row
    const raceConn = makeFakeConn();
    const raceKey = RainOutBatch.stopClaimKey('batch-r11-race', 'svc-r11-idem');
    const raceRes = await RainOutBatch.commitBatchRainOut({
      date: '2026-12-01',
      block: 'morning',
      reasonCode: 'weather_rain',
      batchKey: 'batch-r11-race',
      moves: [{ serviceId: 'svc-r11-idem', target: { date: '2026-12-02', window: { start: '08:00', end: '09:00' } } }],
      notifyCustomer: true,
      now: EARLY_MORNING_ET,
      conn: raceConn,
      deps: {
        ...deps,
        rainOut: {
          sendMovedSms: jest.fn(async () => {
            raceConn._settings.set(raceKey, JSON.stringify({ state: 'done', leaseToken: 'winner-worker' }));
            return { sent: false, rendered: true, body: 'Moved due to rain.', renderedKey: 'rain_out_moved_v2' };
          }),
          MOVABLE_STATUSES: RainOut.MOVABLE_STATUSES,
        },
      },
    });
    expect(raceConn._smsInserts).toHaveLength(0);
    expect(raceRes.results[0]).toMatchObject({ id: 'svc-r11-idem', leaseLost: true, smsDeferred: false, smsReason: 'lease_lost' });
  });

  test('Codex Round 12: stamps batch notificationEventKey on daytime notices and reconciles accepted sends before recovering moved stops', async () => {
    const stop = makeStop({ id: 'svc-r12-day', is_recurring: false });
    const eventKey = RainOutBatch.batchNotificationEventKey('batch-r12-day', 'svc-r12-day', false);

    // 1. Daytime sendMovedSms receives the deterministic batch notificationEventKey
    const conn = makeFakeConn();
    const sendMovedSmsMock = jest.fn(async ({ notificationEventKey }) => {
      conn._smsInserts.push({
        id: 'sms-day-1',
        status: 'sent',
        metadata: JSON.stringify({ notificationEventKey }),
      });
      return { sent: true };
    });
    const first = await RainOutBatch.commitBatchRainOut({
      date: '2026-12-01',
      block: 'morning',
      reasonCode: 'weather_rain',
      batchKey: 'batch-r12-day',
      moves: [{ serviceId: 'svc-r12-day', target: { date: '2026-12-02', window: { start: '08:00', end: '09:00' } } }],
      notifyCustomer: true,
      now: MID_MORNING_ET,
      conn,
      deps: {
        rebooker: { reschedule: jest.fn(async () => ({ ok: true })) },
        rainOut: { sendMovedSms: sendMovedSmsMock, MOVABLE_STATUSES: RainOut.MOVABLE_STATUSES },
        loadDayStops: async () => [stop],
        loadGroupMembers: async () => [],
        loadReminderOffIds: async () => new Set(),
        syncRescheduleReminder: async () => true,
        captureReminderGuards: async () => [],
        rearmReminderWindows: async () => {},
      },
    });
    expect(first.sentSmsCount).toBe(1);
    expect(sendMovedSmsMock).toHaveBeenCalledWith(expect.objectContaining({ notificationEventKey: eventKey }));

    // 2. Simulate crash after Twilio accepted SMS (status 'sent' in sms_log) before claim flipped to 'done'
    const claimKey = RainOutBatch.stopClaimKey('batch-r12-day', 'svc-r12-day');
    const expiredMoved = JSON.stringify({
      state: 'moved',
      mode: 'moved',
      newDate: '2026-12-02',
      newWindow: { start: '08:00', end: '09:00' },
      sourceDate: '2026-12-01',
      reasonCode: 'weather_rain',
      notifyCustomer: true,
      jobSnapshot: stop,
      target: { date: '2026-12-02', window: { start: '08:00', end: '09:00' } },
      leaseToken: 'crashed-worker',
      leaseExpiresAt: new Date(MID_MORNING_ET.getTime() - 1000).toISOString(),
      at: new Date(MID_MORNING_ET.getTime() - 60000).toISOString(),
    });
    conn._settings.set(claimKey, expiredMoved);
    sendMovedSmsMock.mockClear();

    const recovered = await RainOutBatch.commitBatchRainOut({
      date: '2026-12-01',
      block: 'morning',
      reasonCode: 'weather_rain',
      batchKey: 'batch-r12-day',
      moves: [{ serviceId: 'svc-r12-day', target: { date: '2026-12-02', window: { start: '08:00', end: '09:00' } } }],
      notifyCustomer: true,
      now: MID_MORNING_ET,
      conn,
      deps: {
        rebooker: { reschedule: jest.fn() },
        rainOut: { sendMovedSms: sendMovedSmsMock, MOVABLE_STATUSES: RainOut.MOVABLE_STATUSES },
        loadDayStops: async () => [],
        loadGroupMembers: async () => [],
        loadReminderOffIds: async () => new Set(),
        syncRescheduleReminder: async () => true,
        captureReminderGuards: async () => [],
        rearmReminderWindows: async () => {},
      },
    });
    expect(sendMovedSmsMock).not.toHaveBeenCalled();
    expect(recovered.sentSmsCount).toBe(1);
    expect(recovered.results[0]).toMatchObject({ id: 'svc-r12-day', recovered: true, smsSent: true, deduplicatedNotice: true });
    expect(JSON.parse(conn._settings.get(claimKey)).state).toBe('done');

    // 3. A prior FAILED attempt in sms_log does NOT suppress recovery retry
    const retryConn = makeFakeConn();
    const retryKey = RainOutBatch.stopClaimKey('batch-r12-retry', 'svc-r12-day');
    const retryEventKey = RainOutBatch.batchNotificationEventKey('batch-r12-retry', 'svc-r12-day', false);
    retryConn._smsInserts.push({ id: 'sms-failed-1', status: 'failed', metadata: JSON.stringify({ notificationEventKey: retryEventKey }) });
    retryConn._settings.set(retryKey, expiredMoved);
    const retrySendSpy = jest.fn(async () => ({ sent: true }));
    const retried = await RainOutBatch.commitBatchRainOut({
      date: '2026-12-01',
      block: 'morning',
      reasonCode: 'weather_rain',
      batchKey: 'batch-r12-retry',
      moves: [{ serviceId: 'svc-r12-day', target: { date: '2026-12-02', window: { start: '08:00', end: '09:00' } } }],
      notifyCustomer: true,
      now: MID_MORNING_ET,
      conn: retryConn,
      deps: {
        rebooker: { reschedule: jest.fn() },
        rainOut: { sendMovedSms: retrySendSpy, MOVABLE_STATUSES: RainOut.MOVABLE_STATUSES },
        loadDayStops: async () => [],
        loadStopById: async () => ({ ...stop, scheduled_date: '2026-12-02', window_start: '08:00:00', window_end: '09:00:00' }),
        loadGroupMembers: async () => [],
        loadReminderOffIds: async () => new Set(),
        syncRescheduleReminder: async () => true,
        captureReminderGuards: async () => [],
        rearmReminderWindows: async () => {},
      },
    });
    expect(retrySendSpy).toHaveBeenCalledTimes(1);
    expect(retried.sentSmsCount).toBe(1);

    // 4. Reconciliation lookup failure fails closed (no resend, keeps claim retryable in 'moved')
    const failConn = makeFakeConn();
    const failKey = RainOutBatch.stopClaimKey('batch-r12-err', 'svc-r12-day');
    failConn._settings.set(failKey, expiredMoved);
    const wrappedFailConn = (table) => {
      if (table === 'sms_log') {
        return { whereRaw: () => ({ whereIn: () => ({ first: async () => { throw new Error('sms_log read timeout'); } }) }) };
      }
      return failConn(table);
    };
    const errSendSpy = jest.fn(async () => ({ sent: true }));
    const errRes = await RainOutBatch.commitBatchRainOut({
      date: '2026-12-01',
      block: 'morning',
      reasonCode: 'weather_rain',
      batchKey: 'batch-r12-err',
      moves: [{ serviceId: 'svc-r12-day', target: { date: '2026-12-02', window: { start: '08:00', end: '09:00' } } }],
      notifyCustomer: true,
      now: MID_MORNING_ET,
      conn: wrappedFailConn,
      deps: {
        rebooker: { reschedule: jest.fn() },
        rainOut: { sendMovedSms: errSendSpy, MOVABLE_STATUSES: RainOut.MOVABLE_STATUSES },
        loadDayStops: async () => [],
        loadGroupMembers: async () => [],
        loadReminderOffIds: async () => new Set(),
        syncRescheduleReminder: async () => true,
        captureReminderGuards: async () => [],
        rearmReminderWindows: async () => {},
      },
    });
    expect(errSendSpy).not.toHaveBeenCalled();
    expect(errRes.results[0]).toMatchObject({ smsSent: false, smsReason: 'notice_reconcile_failed', moveHoldPending: true });
    expect(JSON.parse(failConn._settings.get(failKey)).state).toBe('moved');
  });

  test('Codex Round 13: skips same-day packing on source-date blackouts and surfaces unsuccessful Pick-Link texts in needsAttention', async () => {
    // 1. Source-date blackout excludes same-day afternoon slots and packs onto the next open dry day
    const stop = makeStop({ id: 'svc-r13-blk', scheduled_date: '2026-12-01', window_start: '08:00:00', window_end: '09:00:00', is_recurring: false });
    const blackoutsSpy = jest.fn(async () => new Set(['2026-12-01']));
    const preview = await RainOutBatch.previewBatchRainOut({
      date: '2026-12-01',
      block: 'morning',
      reasonCode: 'weather_rain',
      now: EARLY_MORNING_ET,
      conn: makeFakeConn(),
      deps: {
        loadDayStops: async () => [stop],
        loadStopAddons: async () => [],
        loadReminderOffIds: async () => new Set(),
        hourlyRain: async () => makeHourly({ '2026-12-01T08': 80 }),
        blackoutDates: blackoutsSpy,
        rainOut: {
          loadOccupancy: async () => ({ byDate: {} }),
          conflictsForTarget: () => [],
          customerPickOffer: async () => ({ available: false, unavailableReason: 'not_recurring_plan_visit' }),
          MOVABLE_STATUSES: RainOut.MOVABLE_STATUSES,
        },
        withCatalogKeys: async (items) => items,
        loadSeries: async () => new Map(),
        loadActiveOutdoorHolds: async () => [],
      },
    });
    expect(blackoutsSpy).toHaveBeenCalledWith('2026-12-01', '2026-12-08');
    expect(preview.movable[0].target).toMatchObject({ date: '2026-12-02', isSameDay: false, window: { start: '08:00', end: '09:00' } });

    // 2. Daytime Pick-Link whose text fails preserves CUSTOMER_NOT_TEXTED in needsAttention (and across idempotent retry)
    const pickStop = makeStop({ id: 'svc-r13-pick-day', first_name: 'Amy', last_name: 'Weinfurtner', is_recurring: true });
    const dayConn = makeFakeConn();
    const dayPickRes = await RainOutBatch.commitBatchRainOut({
      date: '2026-12-01',
      block: 'morning',
      reasonCode: 'weather_rain',
      batchKey: 'batch-r13-pick-day',
      moves: [],
      sendPickLinkIds: ['svc-r13-pick-day'],
      notifyCustomer: true,
      now: MID_MORNING_ET,
      conn: dayConn,
      deps: {
        rainOut: {
          MOVABLE_STATUSES: RainOut.MOVABLE_STATUSES,
          PICK_TEMPLATE_KEY: 'rain_out_pick_v1',
          customerPickOffer: async () => ({ available: true }),
          pickDates: () => ({ dueDate: '2026-12-08', pickBy: new Date('2026-12-04T23:59:00Z') }),
          preparePickText: async () => ({ ok: true, templateBody: 'Pick a day: {{link}}' }),
          writeHandOff: async () => ({ ok: true, locked: pickStop }),
          afterHandOffCommit: async () => {},
          renderPickBody: async ({ url }) => `Pick a day: ${url}`,
          fitPickBody: (b) => b,
        },
        buildRescheduleLink: async () => ({ url: 'https://wavespestcontrol.com/l/abc123' }),
        sendSms: async () => ({ sent: false, blocked: true, code: 'send_failed' }),
        loadDayStops: async () => [pickStop],
        loadGroupMembers: async () => [],
        loadReminderOffIds: async () => new Set(),
      },
    });
    expect(dayPickRes.pickHandoffCount).toBe(1);
    expect(dayPickRes.needsAttentionCount).toBe(1);
    expect(dayPickRes.results[0].needsAttention).toMatchObject({
      code: 'CUSTOMER_NOT_TEXTED',
      reason: 'send_failed',
    });
    expect(dayPickRes.results[0].needsAttention.message).toContain('Amy Weinfurtner');

    // Idempotent retry also surfaces the persisted CUSTOMER_NOT_TEXTED attention entry
    const dayPickRetry = await RainOutBatch.commitBatchRainOut({
      date: '2026-12-01',
      block: 'morning',
      reasonCode: 'weather_rain',
      batchKey: 'batch-r13-pick-day',
      moves: [],
      sendPickLinkIds: ['svc-r13-pick-day'],
      notifyCustomer: true,
      now: MID_MORNING_ET,
      conn: dayConn,
      deps: {
        loadDayStops: async () => [],
        loadGroupMembers: async () => [],
        loadReminderOffIds: async () => new Set(),
      },
    });
    expect(dayPickRetry.needsAttentionCount).toBe(1);
    expect(dayPickRetry.results[0].needsAttention).toMatchObject({ code: 'CUSTOMER_NOT_TEXTED', reason: 'send_failed' });

    // 3. Early-morning deferred Pick-Link whose text build/queue fails ALSO surfaces CUSTOMER_NOT_TEXTED in needsAttention
    const earlyStop = makeStop({ id: 'svc-r13-pick-am', first_name: 'Omar', last_name: 'Cruz', phone: null, is_recurring: true });
    earlyStop.phone = null;
    const earlyConn = makeFakeConn();
    const earlyPickRes = await RainOutBatch.commitBatchRainOut({
      date: '2026-12-01',
      block: 'morning',
      reasonCode: 'weather_rain',
      batchKey: 'batch-r13-pick-am',
      moves: [],
      sendPickLinkIds: ['svc-r13-pick-am'],
      notifyCustomer: true,
      now: EARLY_MORNING_ET,
      conn: earlyConn,
      deps: {
        rainOut: {
          MOVABLE_STATUSES: RainOut.MOVABLE_STATUSES,
          PICK_TEMPLATE_KEY: 'rain_out_pick_v1',
          customerPickOffer: async () => ({ available: true }),
          pickDates: () => ({ dueDate: '2026-12-08', pickBy: new Date('2026-12-04T23:59:00Z') }),
          preparePickText: async () => ({ ok: true, templateBody: 'Pick a day: {{link}}' }),
          writeHandOff: async () => ({ ok: true, locked: earlyStop }),
          afterHandOffCommit: async () => {},
        },
        loadDayStops: async () => [earlyStop],
        loadGroupMembers: async () => [],
        loadReminderOffIds: async () => new Set(),
      },
    });
    expect(earlyPickRes.pickHandoffCount).toBe(1);
    expect(earlyPickRes.needsAttentionCount).toBe(1);
    expect(earlyPickRes.results[0].needsAttention).toMatchObject({ code: 'CUSTOMER_NOT_TEXTED' });
    expect(earlyPickRes.results[0].needsAttention.message).toContain('Omar Cruz');
  });

  test('Codex Round 14: recovers same-day morning->afternoon moves already at target without rejecting as outside_block', async () => {
    const conn = makeFakeConn();
    // Stop was already moved to 13:00 on the SAME date before the previous worker crashed in state 'in_progress'
    const movedSameDay = makeStop({
      id: 'svc-r14-sameday',
      scheduled_date: '2026-12-01',
      window_start: '13:00:00',
      window_end: '14:00:00',
      is_recurring: false,
    });
    const claimKey = RainOutBatch.stopClaimKey('batch-r14-sameday', 'svc-r14-sameday');
    conn._settings.set(claimKey, JSON.stringify({
      state: 'in_progress',
      batchKey: 'batch-r14-sameday',
      serviceId: 'svc-r14-sameday',
      leaseToken: 'crashed-worker',
      leaseExpiresAt: new Date(MID_MORNING_ET.getTime() - 1000).toISOString(),
      at: new Date(MID_MORNING_ET.getTime() - 60000).toISOString(),
    }));
    const rebookerSpy = { reschedule: jest.fn(), rescheduleSeries: jest.fn() };
    const sendMovedSmsSpy = jest.fn(async () => ({ sent: true }));

    const res = await RainOutBatch.commitBatchRainOut({
      date: '2026-12-01',
      block: 'morning',
      reasonCode: 'weather_rain',
      batchKey: 'batch-r14-sameday',
      moves: [{ serviceId: 'svc-r14-sameday', target: { date: '2026-12-01', window: { start: '13:00', end: '14:00' } } }],
      notifyCustomer: true,
      now: MID_MORNING_ET,
      conn,
      deps: {
        rebooker: rebookerSpy,
        rainOut: { sendMovedSms: sendMovedSmsSpy, MOVABLE_STATUSES: RainOut.MOVABLE_STATUSES },
        loadDayStops: async () => [movedSameDay],
        loadGroupMembers: async () => [],
        loadReminderOffIds: async () => new Set(),
        syncRescheduleReminder: async () => true,
        captureReminderGuards: async () => [],
        rearmReminderWindows: async () => {},
      },
    });
    expect(rebookerSpy.reschedule).not.toHaveBeenCalled();
    expect(sendMovedSmsSpy).toHaveBeenCalledTimes(1);
    expect(res.movedCount).toBe(1);
    expect(res.sentSmsCount).toBe(1);
    expect(res.failedCount).toBe(0);
    expect(res.results[0]).toMatchObject({ id: 'svc-r14-sameday', ok: true, mode: 'moved', recovered: true, smsSent: true });
    expect(JSON.parse(conn._settings.get(claimKey)).state).toBe('done');
  });

  test('Codex Round 15: daytime Pick-Link persists pick_moved checkpoint before sending and recovers crashes both before and after send', async () => {
    const pickStop = makeStop({ id: 'svc-r15-pick', first_name: 'Fibi', last_name: 'Rental', is_recurring: true });
    const claimKey = RainOutBatch.stopClaimKey('batch-r15-pick', 'svc-r15-pick');
    const eventKey = RainOutBatch.batchNotificationEventKey('batch-r15-pick', 'svc-r15-pick', true);

    // 1. Daytime Pick-Link persists durable state='pick_moved' BEFORE sendSms runs
    const conn = makeFakeConn();
    let stateSeenAtSendTime = null;
    const sendSmsSpy = jest.fn(async (payload) => {
      stateSeenAtSendTime = JSON.parse(conn._settings.get(claimKey)).state;
      conn._smsInserts.push({ id: 'sms-pick-r15', status: 'sent', metadata: JSON.stringify(payload.metadata) });
      return { sent: true, providerMessageId: 'SM1234567890' };
    });
    const baseRainOut = {
      MOVABLE_STATUSES: RainOut.MOVABLE_STATUSES,
      PICK_TEMPLATE_KEY: 'rain_out_pick_v1',
      customerPickOffer: async () => ({ available: true }),
      pickDates: () => ({ dueDate: '2026-12-08', pickBy: new Date('2026-12-04T23:59:00Z') }),
      preparePickText: async () => ({ ok: true, templateBody: 'Pick a day: {{link}}' }),
      pickTemplateSnapshot: async () => 'Pick a day: {{link}}',
      writeHandOff: jest.fn(async () => ({ ok: true, locked: pickStop })),
      afterHandOffCommit: async () => {},
      renderPickBody: async ({ url }) => `Pick a day: ${url}`,
      fitPickBody: (b) => b,
    };
    const okRes = await RainOutBatch.commitBatchRainOut({
      date: '2026-12-01',
      block: 'morning',
      reasonCode: 'weather_rain',
      batchKey: 'batch-r15-pick',
      moves: [],
      sendPickLinkIds: ['svc-r15-pick'],
      notifyCustomer: true,
      now: MID_MORNING_ET,
      conn,
      deps: {
        rainOut: baseRainOut,
        buildRescheduleLink: async () => ({ url: 'https://wavespestcontrol.com/l/r15' }),
        sendSms: sendSmsSpy,
        loadDayStops: async () => [pickStop],
        loadGroupMembers: async () => [],
        loadReminderOffIds: async () => new Set(),
      },
    });
    expect(stateSeenAtSendTime).toBe('pick_moved');
    expect(okRes.pickHandoffCount).toBe(1);
    expect(okRes.sentSmsCount).toBe(1);
    expect(sendSmsSpy).toHaveBeenCalledWith(expect.objectContaining({
      metadata: expect.objectContaining({ notificationEventKey: eventKey }),
    }));
    expect(JSON.parse(conn._settings.get(claimKey)).state).toBe('done');

    // 2. Crash AFTER writeHandOff + pick_moved + accepted SMS (before 'done') reconciles without resending
    conn._settings.set(claimKey, JSON.stringify({
      state: 'pick_moved',
      mode: 'pick_link',
      dueDate: '2026-12-08',
      pickBy: '2026-12-04T23:59:00.000Z',
      templateBody: 'Pick a day: {{link}}',
      qualityDates: ['2026-12-01', '2026-12-08'],
      reasonCode: 'weather_rain',
      jobSnapshot: pickStop,
      leaseToken: 'crashed-worker',
      leaseExpiresAt: new Date(MID_MORNING_ET.getTime() - 1000).toISOString(),
      at: new Date(MID_MORNING_ET.getTime() - 60000).toISOString(),
    }));
    sendSmsSpy.mockClear();
    const deduped = await RainOutBatch.commitBatchRainOut({
      date: '2026-12-01',
      block: 'morning',
      reasonCode: 'weather_rain',
      batchKey: 'batch-r15-pick',
      moves: [],
      sendPickLinkIds: ['svc-r15-pick'],
      notifyCustomer: true,
      now: MID_MORNING_ET,
      conn,
      deps: {
        rainOut: baseRainOut,
        buildRescheduleLink: async () => ({ url: 'https://wavespestcontrol.com/l/r15' }),
        sendSms: sendSmsSpy,
        loadDayStops: async () => [],
        loadGroupMembers: async () => [],
        loadReminderOffIds: async () => new Set(),
      },
    });
    expect(sendSmsSpy).not.toHaveBeenCalled();
    expect(deduped.sentSmsCount).toBe(1);
    expect(deduped.results[0]).toMatchObject({ id: 'svc-r15-pick', recovered: true, deduplicatedNotice: true, smsSent: true });

    // 3. Crash even BETWEEN writeHandOff and pick_moved (claim still 'in_progress', row now windowless on dueDate) still recovers & texts
    const gapConn = makeFakeConn();
    const gapKey = RainOutBatch.stopClaimKey('batch-r15-gap', 'svc-r15-pick');
    gapConn._settings.set(gapKey, JSON.stringify({
      state: 'in_progress',
      batchKey: 'batch-r15-gap',
      serviceId: 'svc-r15-pick',
      leaseToken: 'crashed-worker',
      leaseExpiresAt: new Date(MID_MORNING_ET.getTime() - 1000).toISOString(),
      at: new Date(MID_MORNING_ET.getTime() - 60000).toISOString(),
    }));
    const gapSendSpy = jest.fn(async () => ({ sent: true, providerMessageId: 'SM9999999999' }));
    const windowlessRow = {
      ...pickStop,
      scheduled_date: '2026-12-08',
      window_start: null,
      window_end: null,
      customer_pick_by: '2026-12-04T23:59:00.000Z',
    };
    const gapRes = await RainOutBatch.commitBatchRainOut({
      date: '2026-12-01',
      block: 'morning',
      reasonCode: 'weather_rain',
      batchKey: 'batch-r15-gap',
      moves: [],
      sendPickLinkIds: ['svc-r15-pick'],
      notifyCustomer: true,
      now: MID_MORNING_ET,
      conn: gapConn,
      deps: {
        rainOut: baseRainOut,
        buildRescheduleLink: async () => ({ url: 'https://wavespestcontrol.com/l/r15-gap' }),
        sendSms: gapSendSpy,
        loadDayStops: async () => [],
        loadStopById: async () => windowlessRow,
        loadGroupMembers: async () => [],
        loadReminderOffIds: async () => new Set(),
      },
    });
    expect(gapSendSpy).toHaveBeenCalledTimes(1);
    expect(gapRes.pickHandoffCount).toBe(1);
    expect(gapRes.sentSmsCount).toBe(1);
    expect(gapRes.results[0]).toMatchObject({ id: 'svc-r15-pick', mode: 'pick_link', recovered: true, smsSent: true });
    expect(JSON.parse(gapConn._settings.get(gapKey)).state).toBe('done');
  });

  test('Codex Round 16: revalidates live Pick-Link handoff before recovery and keeps unheld truck slots when collapsing shared starts', async () => {
    const pickStop = makeStop({ id: 'svc-r16-settled', first_name: 'Karen', last_name: 'Rossi', is_recurring: true });
    const expiredPickMoved = JSON.stringify({
      state: 'pick_moved',
      mode: 'pick_link',
      dueDate: '2026-12-08',
      pickBy: '2026-12-04T23:59:00.000Z',
      templateBody: 'Pick a day: {{link}}',
      qualityDates: ['2026-12-01', '2026-12-08'],
      reasonCode: 'weather_rain',
      jobSnapshot: pickStop,
      leaseToken: 'crashed-worker',
      leaseExpiresAt: new Date(MID_MORNING_ET.getTime() - 1000).toISOString(),
      at: new Date(MID_MORNING_ET.getTime() - 60000).toISOString(),
    });
    const baseRainOut = {
      MOVABLE_STATUSES: RainOut.MOVABLE_STATUSES,
      PICK_TEMPLATE_KEY: 'rain_out_pick_v1',
      renderPickBody: async ({ url }) => `Pick a day: ${url}`,
      fitPickBody: (b) => b,
    };

    // 1. Office already booked the visit before retry (window_start set, customer_pick_by cleared) -> skip obsolete invite, mark done, no false needsAttention
    const settledConn = makeFakeConn();
    const settledKey = RainOutBatch.stopClaimKey('batch-r16-settled', 'svc-r16-settled');
    settledConn._settings.set(settledKey, expiredPickMoved);
    const sendSmsSpy = jest.fn(async () => ({ sent: true, providerMessageId: 'SM1' }));
    const settledRes = await RainOutBatch.commitBatchRainOut({
      date: '2026-12-01',
      block: 'morning',
      reasonCode: 'weather_rain',
      batchKey: 'batch-r16-settled',
      moves: [],
      sendPickLinkIds: ['svc-r16-settled'],
      notifyCustomer: true,
      now: MID_MORNING_ET,
      conn: settledConn,
      deps: {
        rainOut: baseRainOut,
        sendSms: sendSmsSpy,
        loadDayStops: async () => [],
        loadStopById: async () => ({ ...pickStop, scheduled_date: '2026-12-03', window_start: '10:00:00', customer_pick_by: null }),
        loadGroupMembers: async () => [],
        loadReminderOffIds: async () => new Set(),
      },
    });
    expect(sendSmsSpy).not.toHaveBeenCalled();
    expect(settledRes.needsAttentionCount).toBe(0);
    expect(settledRes.results[0]).toMatchObject({
      id: 'svc-r16-settled', recovered: true, pickHandoffSettled: true, smsSent: false, smsReason: 'pick_handoff_settled',
    });
    expect(JSON.parse(settledConn._settings.get(settledKey)).state).toBe('done');

    // 2. Expired deadline (customer_pick_by <= now) also skips obsolete invite without false attention
    const expConn = makeFakeConn();
    const expKey = RainOutBatch.stopClaimKey('batch-r16-exp', 'svc-r16-settled');
    expConn._settings.set(expKey, expiredPickMoved);
    const expRes = await RainOutBatch.commitBatchRainOut({
      date: '2026-12-01',
      block: 'morning',
      reasonCode: 'weather_rain',
      batchKey: 'batch-r16-exp',
      moves: [],
      sendPickLinkIds: ['svc-r16-settled'],
      notifyCustomer: true,
      now: MID_MORNING_ET,
      conn: expConn,
      deps: {
        rainOut: baseRainOut,
        sendSms: sendSmsSpy,
        loadDayStops: async () => [],
        loadStopById: async () => ({ ...pickStop, scheduled_date: '2026-12-08', window_start: null, customer_pick_by: '2026-12-01T14:00:00.000Z' }),
        loadGroupMembers: async () => [],
        loadReminderOffIds: async () => new Set(),
      },
    });
    expect(sendSmsSpy).not.toHaveBeenCalled();
    expect(expRes.needsAttentionCount).toBe(0);
    expect(expRes.results[0]).toMatchObject({ pickHandoffSettled: true, smsReason: 'pick_handoff_expired' });

    // 3. Live DB recheck error fails closed (no send, keeps pick_moved retryable)
    const errConn = makeFakeConn();
    const errKey = RainOutBatch.stopClaimKey('batch-r16-err', 'svc-r16-settled');
    errConn._settings.set(errKey, expiredPickMoved);
    const errRes = await RainOutBatch.commitBatchRainOut({
      date: '2026-12-01',
      block: 'morning',
      reasonCode: 'weather_rain',
      batchKey: 'batch-r16-err',
      moves: [],
      sendPickLinkIds: ['svc-r16-settled'],
      notifyCustomer: true,
      now: MID_MORNING_ET,
      conn: errConn,
      deps: {
        rainOut: baseRainOut,
        sendSms: sendSmsSpy,
        loadDayStops: async () => [],
        loadStopById: async () => { throw new Error('db blip'); },
        loadGroupMembers: async () => [],
        loadReminderOffIds: async () => new Set(),
      },
    });
    expect(sendSmsSpy).not.toHaveBeenCalled();
    expect(errRes.needsAttentionCount).toBe(0);
    expect(errRes.results[0]).toMatchObject({ smsSent: false, smsReason: 'pick_recheck_failed' });
    expect(JSON.parse(errConn._settings.get(errKey)).state).toBe('pick_moved');

    // 4. Filtering weather-held tech A before collapsing shared 09:00 start preserves unheld tech B
    process.env.GATE_RAINOUT_BATCH_MOVER = 'true';
    const holds = [{ date: '2026-12-01', technicianId: 'tech-a', startMin: 8 * 60, endMin: 13 * 60 }];
    const sharedStartSlots = [
      { slotId: '2026-12-01_09-00_tech-a', date: '2026-12-01', windowStart: '09:00', windowEnd: '10:00', techId: 'tech-a' },
      { slotId: '2026-12-01_09-00_tech-b', date: '2026-12-01', windowStart: '09:00', windowEnd: '10:00', techId: 'tech-b' },
    ];
    const remaining = await OutdoorHold.filterOutdoorHeldSlots(sharedStartSlots, {
      serviceTypes: [{ name: 'Quarterly Pest Control', serviceKey: 'pest_control' }],
      holds,
      todayEt: '2026-12-01',
    });
    expect(remaining.map((s) => s.techId)).toEqual(['tech-b']);
  });

  test('Codex Round 17: starts deferred Pick-Link deadlines from 07:30 ET release time and blocks outdoor public make-room slots inside weather holds', async () => {
    // 1. Evening commit at 8:15 PM ET (LATE_EVENING_ET = 2026-12-02T01:15:00Z -> next 07:30 ET = 2026-12-02T12:30:00Z)
    // computes pickBy from 2026-12-02T12:30:00Z (giving full 24h until 2026-12-03T12:30:00Z)
    const stop = makeStop({ id: 'svc-r17-eve', scheduled_date: '2026-12-01', is_recurring: true });
    const conn = makeFakeConn();
    const expectedReleaseIso = '2026-12-02T12:30:00.000Z';
    const expectedPickByIso = '2026-12-03T12:30:00.000Z';
    const pickDatesSpy = jest.fn((clock) => ({
      dueDate: '2026-12-09',
      pickBy: new Date(clock.getTime() + 24 * 60 * 60 * 1000),
    }));
    const writeHandOffSpy = jest.fn(async () => ({ ok: true, locked: stop }));
    const renderPickSpy = jest.fn(async ({ now: renderNow, pickBy }) => `Pick by ${pickBy.toISOString()} (sent ${renderNow.toISOString()})`);

    const res = await RainOutBatch.commitBatchRainOut({
      date: '2026-12-01',
      block: 'morning',
      reasonCode: 'weather_rain',
      batchKey: 'batch-r17-eve',
      moves: [],
      sendPickLinkIds: ['svc-r17-eve'],
      notifyCustomer: true,
      now: LATE_EVENING_ET,
      conn,
      deps: {
        rainOut: {
          MOVABLE_STATUSES: RainOut.MOVABLE_STATUSES,
          PICK_TEMPLATE_KEY: 'rain_out_pick_v1',
          customerPickOffer: async () => ({ available: true }),
          pickDates: pickDatesSpy,
          preparePickText: async () => ({ ok: true, templateBody: 'Pick a day' }),
          writeHandOff: writeHandOffSpy,
          afterHandOffCommit: async () => {},
          renderPickBody: renderPickSpy,
          fitPickBody: (b) => b,
        },
        buildRescheduleLink: async () => ({ url: 'https://wavespestcontrol.com/l/r17' }),
        loadDayStops: async () => [stop],
        loadGroupMembers: async () => [],
        loadReminderOffIds: async () => new Set(),
      },
    });
    expect(res.deferredSmsCount).toBe(1);
    expect(pickDatesSpy).toHaveBeenCalledWith(new Date(expectedReleaseIso));
    expect(writeHandOffSpy.mock.calls[0][0].pickBy.toISOString()).toBe(expectedPickByIso);
    expect(renderPickSpy.mock.calls[0][0].now.toISOString()).toBe(expectedReleaseIso);
    expect(renderPickSpy.mock.calls[0][0].pickBy.toISOString()).toBe(expectedPickByIso);
    expect(conn._smsInserts[0].scheduled_for.toISOString()).toBe(expectedReleaseIso);

    // 2. Public /book bookingMakeRoomAdmit rejects outdoor make-room slots overlapping an active morning weather hold
    const { bookingMakeRoomAdmit } = require('../routes/booking')._internals;
    const holds = [{ date: '2026-12-01', technicianId: 'tech-1', startMin: 8 * 60, endMin: 13 * 60 }];
    const admit = bookingMakeRoomAdmit({
      today: new Date('2026-11-30T15:00:00Z'),
      duration: 60,
      config: { dayStartHour: 8, dayEndHour: 18 },
      shiftOf: () => null,
      selfServeNotice: false,
      outdoorHolds: holds,
    });
    expect(admit({ date: '2026-12-01', windowStart: '09:00', techId: 'tech-1' })).toBe(false);
    expect(admit({ date: '2026-12-01', windowStart: '14:00', techId: 'tech-1' })).toBe(true);
    expect(admit({ date: '2026-12-01', windowStart: '09:00', techId: 'tech-2' })).toBe(true);
  });

  test('Codex Round 18: reloads and authorizes the live recipient before recovering a daytime moved notice', async () => {
    const staleSnapshot = makeStop({
      id: 'svc-r18-recov',
      phone: '+19415551111',
      scheduled_date: '2026-12-01',
      window_start: '08:00:00',
      window_end: '09:00:00',
      is_recurring: false,
    });
    const target = { date: '2026-12-02', window: { start: '08:00', end: '09:00' } };
    const expiredMoved = JSON.stringify({
      state: 'moved',
      mode: 'moved',
      newDate: '2026-12-02',
      newWindow: { start: '08:00', end: '09:00' },
      sourceDate: '2026-12-01',
      reasonCode: 'weather_rain',
      notifyCustomer: true,
      jobSnapshot: staleSnapshot,
      target,
      leaseToken: 'crashed-worker',
      leaseExpiresAt: new Date(MID_MORNING_ET.getTime() - 1000).toISOString(),
      at: new Date(MID_MORNING_ET.getTime() - 60000).toISOString(),
    });

    // 1. Office corrected phone before retry -> sends to LIVE corrected phone (+19415559999), never stale snapshot (+19415551111)
    const conn1 = makeFakeConn();
    const key1 = RainOutBatch.stopClaimKey('batch-r18-corrected', 'svc-r18-recov');
    conn1._settings.set(key1, expiredMoved);
    const sendSpy = jest.fn(async () => ({ sent: true }));
    const res1 = await RainOutBatch.commitBatchRainOut({
      date: '2026-12-01',
      block: 'morning',
      reasonCode: 'weather_rain',
      batchKey: 'batch-r18-corrected',
      moves: [{ serviceId: 'svc-r18-recov', target }],
      notifyCustomer: true,
      now: MID_MORNING_ET,
      conn: conn1,
      deps: {
        rainOut: { sendMovedSms: sendSpy, MOVABLE_STATUSES: RainOut.MOVABLE_STATUSES },
        loadDayStops: async () => [],
        loadStopById: async () => ({ ...staleSnapshot, phone: '+19415559999', scheduled_date: '2026-12-02', window_start: '08:00:00', window_end: '09:00:00' }),
        loadGroupMembers: async () => [],
        loadReminderOffIds: async () => new Set(),
        syncRescheduleReminder: async () => true,
        captureReminderGuards: async () => [],
        rearmReminderWindows: async () => {},
      },
    });
    expect(res1.sentSmsCount).toBe(1);
    expect(sendSpy).toHaveBeenCalledWith(expect.objectContaining({
      customer: expect.objectContaining({ phone: '+19415559999' }),
    }));

    // 2. Office cleared customer phone -> refuses stale snapshot phone, marks done without sending
    const conn2 = makeFakeConn();
    const key2 = RainOutBatch.stopClaimKey('batch-r18-cleared', 'svc-r18-recov');
    conn2._settings.set(key2, expiredMoved);
    sendSpy.mockClear();
    const res2 = await RainOutBatch.commitBatchRainOut({
      date: '2026-12-01',
      block: 'morning',
      reasonCode: 'weather_rain',
      batchKey: 'batch-r18-cleared',
      moves: [{ serviceId: 'svc-r18-recov', target }],
      notifyCustomer: true,
      now: MID_MORNING_ET,
      conn: conn2,
      deps: {
        rainOut: { sendMovedSms: sendSpy, MOVABLE_STATUSES: RainOut.MOVABLE_STATUSES },
        loadDayStops: async () => [],
        loadStopById: async () => ({ ...staleSnapshot, phone: null, scheduled_date: '2026-12-02', window_start: '08:00:00', window_end: '09:00:00' }),
        loadGroupMembers: async () => [],
        loadReminderOffIds: async () => new Set(),
        syncRescheduleReminder: async () => true,
        captureReminderGuards: async () => [],
        rearmReminderWindows: async () => {},
      },
    });
    expect(sendSpy).not.toHaveBeenCalled();
    expect(res2.results[0]).toMatchObject({ smsSent: false, smsReason: 'recipient_not_authorized' });
    expect(JSON.parse(conn2._settings.get(key2)).state).toBe('done');

    // 3. Visit already moved elsewhere before retry -> skips obsolete rain-out notice
    const conn3 = makeFakeConn();
    const key3 = RainOutBatch.stopClaimKey('batch-r18-moved', 'svc-r18-recov');
    conn3._settings.set(key3, expiredMoved);
    const res3 = await RainOutBatch.commitBatchRainOut({
      date: '2026-12-01',
      block: 'morning',
      reasonCode: 'weather_rain',
      batchKey: 'batch-r18-moved',
      moves: [{ serviceId: 'svc-r18-recov', target }],
      notifyCustomer: true,
      now: MID_MORNING_ET,
      conn: conn3,
      deps: {
        rainOut: { sendMovedSms: sendSpy, MOVABLE_STATUSES: RainOut.MOVABLE_STATUSES },
        loadDayStops: async () => [],
        loadStopById: async () => ({ ...staleSnapshot, phone: '+19415559999', scheduled_date: '2026-12-04', window_start: '14:00:00' }),
        loadGroupMembers: async () => [],
        loadReminderOffIds: async () => new Set(),
        syncRescheduleReminder: async () => true,
        captureReminderGuards: async () => [],
        rearmReminderWindows: async () => {},
      },
    });
    expect(sendSpy).not.toHaveBeenCalled();
    expect(res3.results[0]).toMatchObject({ smsSent: false, smsReason: 'slot_changed' });

    // 4. Live DB reload error fails closed (never falls back to stale jobSnapshot; keeps claim retryable in 'moved')
    const conn4 = makeFakeConn();
    const key4 = RainOutBatch.stopClaimKey('batch-r18-err', 'svc-r18-recov');
    conn4._settings.set(key4, expiredMoved);
    const res4 = await RainOutBatch.commitBatchRainOut({
      date: '2026-12-01',
      block: 'morning',
      reasonCode: 'weather_rain',
      batchKey: 'batch-r18-err',
      moves: [{ serviceId: 'svc-r18-recov', target }],
      notifyCustomer: true,
      now: MID_MORNING_ET,
      conn: conn4,
      deps: {
        rainOut: { sendMovedSms: sendSpy, MOVABLE_STATUSES: RainOut.MOVABLE_STATUSES },
        loadDayStops: async () => [],
        loadStopById: async () => { throw new Error('db connection lost'); },
        loadGroupMembers: async () => [],
        loadReminderOffIds: async () => new Set(),
        syncRescheduleReminder: async () => true,
        captureReminderGuards: async () => [],
        rearmReminderWindows: async () => {},
      },
    });
    expect(sendSpy).not.toHaveBeenCalled();
    expect(res4.results[0]).toMatchObject({ smsSent: false, smsReason: 'recipient_recheck_failed', moveHoldPending: true });
    expect(JSON.parse(conn4._settings.get(key4)).state).toBe('moved');
  });

  test('Codex Round 19: validates recovered moves before reminder sync and guards sync with expectSchedule', async () => {
    const staleSnapshot = makeStop({
      id: 'svc-r19-recov',
      phone: '+19415551111',
      scheduled_date: '2026-12-01',
      window_start: '08:00:00',
      window_end: '09:00:00',
      is_recurring: false,
    });
    const target = { date: '2026-12-02', window: { start: '08:00', end: '09:00' } };
    const expiredMoved = JSON.stringify({
      state: 'moved',
      mode: 'moved',
      newDate: '2026-12-02',
      newWindow: { start: '08:00', end: '09:00' },
      sourceDate: '2026-12-01',
      reasonCode: 'weather_rain',
      notifyCustomer: true,
      jobSnapshot: staleSnapshot,
      target,
      leaseToken: 'crashed-worker',
      leaseExpiresAt: new Date(MID_MORNING_ET.getTime() - 1000).toISOString(),
      at: new Date(MID_MORNING_ET.getTime() - 60000).toISOString(),
    });

    // 1. Office already moved visit to Dec 4 14:00 before retry -> MUST NOT sync reminders, capture guards, rearm, or send SMS
    const connMoved = makeFakeConn();
    const keyMoved = RainOutBatch.stopClaimKey('batch-r19-moved', 'svc-r19-recov');
    connMoved._settings.set(keyMoved, expiredMoved);
    const syncSpy = jest.fn(async () => true);
    const guardsSpy = jest.fn(async () => []);
    const rearmSpy = jest.fn(async () => {});
    const sendSpy = jest.fn(async () => ({ sent: true }));
    const resMoved = await RainOutBatch.commitBatchRainOut({
      date: '2026-12-01',
      block: 'morning',
      reasonCode: 'weather_rain',
      batchKey: 'batch-r19-moved',
      moves: [{ serviceId: 'svc-r19-recov', target }],
      notifyCustomer: true,
      now: MID_MORNING_ET,
      conn: connMoved,
      deps: {
        rainOut: { sendMovedSms: sendSpy, MOVABLE_STATUSES: RainOut.MOVABLE_STATUSES },
        loadDayStops: async () => [],
        loadStopById: async () => ({ ...staleSnapshot, scheduled_date: '2026-12-04', window_start: '14:00:00', window_end: '15:00:00' }),
        loadGroupMembers: async () => [],
        loadReminderOffIds: async () => new Set(),
        syncRescheduleReminder: syncSpy,
        captureReminderGuards: guardsSpy,
        rearmReminderWindows: rearmSpy,
      },
    });
    expect(syncSpy).not.toHaveBeenCalled();
    expect(guardsSpy).not.toHaveBeenCalled();
    expect(rearmSpy).not.toHaveBeenCalled();
    expect(sendSpy).not.toHaveBeenCalled();
    expect(resMoved.results[0]).toMatchObject({ reminderSynced: false, smsSent: false, smsReason: 'slot_changed' });
    expect(JSON.parse(connMoved._settings.get(keyMoved)).state).toBe('done');

    // 2. Live DB reload error fails closed BEFORE reminder sync and keeps claim retryable
    const connErr = makeFakeConn();
    const keyErr = RainOutBatch.stopClaimKey('batch-r19-err', 'svc-r19-recov');
    connErr._settings.set(keyErr, expiredMoved);
    const resErr = await RainOutBatch.commitBatchRainOut({
      date: '2026-12-01',
      block: 'morning',
      reasonCode: 'weather_rain',
      batchKey: 'batch-r19-err',
      moves: [{ serviceId: 'svc-r19-recov', target }],
      notifyCustomer: true,
      now: MID_MORNING_ET,
      conn: connErr,
      deps: {
        rainOut: { sendMovedSms: sendSpy, MOVABLE_STATUSES: RainOut.MOVABLE_STATUSES },
        loadDayStops: async () => [],
        loadStopById: async () => { throw new Error('db timeout'); },
        loadGroupMembers: async () => [],
        loadReminderOffIds: async () => new Set(),
        syncRescheduleReminder: syncSpy,
        captureReminderGuards: guardsSpy,
        rearmReminderWindows: rearmSpy,
      },
    });
    expect(syncSpy).not.toHaveBeenCalled();
    expect(guardsSpy).not.toHaveBeenCalled();
    expect(rearmSpy).not.toHaveBeenCalled();
    expect(sendSpy).not.toHaveBeenCalled();
    expect(resErr.results[0]).toMatchObject({ reminderSynced: false, moveHoldPending: true, smsReason: 'recipient_recheck_failed' });
    expect(JSON.parse(connErr._settings.get(keyErr)).state).toBe('moved');

    // 3. Cleared phone on still-live recovered slot syncs reminder with willNotify: false (keeps pending confirmation, never rearms) and sends no SMS
    const connNoPhone = makeFakeConn();
    const keyNoPhone = RainOutBatch.stopClaimKey('batch-r19-nophone', 'svc-r19-recov');
    connNoPhone._settings.set(keyNoPhone, expiredMoved);
    const resNoPhone = await RainOutBatch.commitBatchRainOut({
      date: '2026-12-01',
      block: 'morning',
      reasonCode: 'weather_rain',
      batchKey: 'batch-r19-nophone',
      moves: [{ serviceId: 'svc-r19-recov', target }],
      notifyCustomer: true,
      now: MID_MORNING_ET,
      conn: connNoPhone,
      deps: {
        rainOut: { sendMovedSms: sendSpy, MOVABLE_STATUSES: RainOut.MOVABLE_STATUSES },
        loadDayStops: async () => [],
        loadStopById: async () => ({ ...staleSnapshot, phone: null, scheduled_date: '2026-12-02', window_start: '08:00:00', window_end: '09:00:00' }),
        loadGroupMembers: async () => [],
        loadReminderOffIds: async () => new Set(),
        syncRescheduleReminder: syncSpy,
        captureReminderGuards: guardsSpy,
        rearmReminderWindows: rearmSpy,
      },
    });
    expect(syncSpy).toHaveBeenCalledWith('svc-r19-recov', '2026-12-02', { start: '08:00', end: '09:00' }, {
      willNotify: false,
      expectSchedule: { date: '2026-12-02', windowStart: '08:00' },
    });
    expect(guardsSpy).not.toHaveBeenCalled();
    expect(rearmSpy).not.toHaveBeenCalled();
    expect(sendSpy).not.toHaveBeenCalled();
    expect(resNoPhone.results[0]).toMatchObject({ reminderSynced: true, smsSent: false, smsReason: 'recipient_not_authorized' });

    // 4. Concurrent race caught by expectSchedule ('stale') aborts notice + guard capture + re-arm cleanly
    syncSpy.mockClear();
    const staleSyncSpy = jest.fn(async () => 'stale');
    const connRace = makeFakeConn();
    const keyRace = RainOutBatch.stopClaimKey('batch-r19-race', 'svc-r19-recov');
    connRace._settings.set(keyRace, expiredMoved);
    const resRace = await RainOutBatch.commitBatchRainOut({
      date: '2026-12-01',
      block: 'morning',
      reasonCode: 'weather_rain',
      batchKey: 'batch-r19-race',
      moves: [{ serviceId: 'svc-r19-recov', target }],
      notifyCustomer: true,
      now: MID_MORNING_ET,
      conn: connRace,
      deps: {
        rainOut: { sendMovedSms: sendSpy, MOVABLE_STATUSES: RainOut.MOVABLE_STATUSES },
        loadDayStops: async () => [],
        loadStopById: async () => ({ ...staleSnapshot, scheduled_date: '2026-12-02', window_start: '08:00:00', window_end: '09:00:00' }),
        loadGroupMembers: async () => [],
        loadReminderOffIds: async () => new Set(),
        syncRescheduleReminder: staleSyncSpy,
        captureReminderGuards: guardsSpy,
        rearmReminderWindows: rearmSpy,
      },
    });
    expect(staleSyncSpy).toHaveBeenCalledWith('svc-r19-recov', '2026-12-02', { start: '08:00', end: '09:00' }, {
      willNotify: true,
      expectSchedule: { date: '2026-12-02', windowStart: '08:00' },
    });
    expect(guardsSpy).not.toHaveBeenCalled();
    expect(rearmSpy).not.toHaveBeenCalled();
    expect(sendSpy).not.toHaveBeenCalled();
    expect(resRace.results[0]).toMatchObject({ reminderSynced: false, smsSent: false, smsReason: 'slot_changed' });
    expect(JSON.parse(connRace._settings.get(keyRace)).state).toBe('done');
  });

  test('Codex Round 20: route side-effects guard expectSchedule & skip stale/deduped, past-date retries recover existing claims, and preview planMoves matches writer gate', async () => {
    // 1. Route-level applyBatchRainOutSideEffects skips stale/deduped items and passes expectSchedule to sync + markNotified
    const { applyBatchRainOutSideEffects } = require('../routes/admin-dispatch')._test;
    const syncSpy = jest.fn(async () => true);
    const markSpy = jest.fn(async () => true);
    const emitSpy = jest.fn(async () => {});
    const flushSpy = jest.fn(async () => {});
    await applyBatchRainOutSideEffects(
      { technicianId: 'admin-1' },
      {
        qualityDates: ['2026-12-02'],
        results: [
          // Stale recovered visit (even without skipReminderEffects set): MUST NOT call sync or markNotified
          { id: 'svc-stale', ok: true, mode: 'moved', recovered: true, reminderSynced: false, smsSent: false, smsReason: 'slot_changed', newDate: '2026-12-02', newWindow: { start: '08:00', end: '09:00' } },
          // Reconciled already-sent notice: MUST NOT call sync or markNotified
          { id: 'svc-dedup', ok: true, mode: 'moved', recovered: true, reminderSynced: false, smsSent: true, deduplicatedNotice: true, newDate: '2026-12-02', newWindow: { start: '09:00', end: '10:00' } },
          // Valid fresh move whose pre-send sync failed transiently: syncs & marks notified WITH expectSchedule
          { id: 'svc-valid', ok: true, mode: 'moved', reminderSynced: false, smsSent: true, newDate: '2026-12-02', newWindow: { start: '10:00', end: '11:00' } },
        ],
      },
      { syncRescheduleReminder: syncSpy, markRescheduleReminderNotified: markSpy, emitDispatchJobUpdate: emitSpy, flushDispatchQualityDates: flushSpy },
    );
    expect(syncSpy).toHaveBeenCalledTimes(1);
    expect(syncSpy).toHaveBeenCalledWith('svc-valid', '2026-12-02', { start: '10:00', end: '11:00' }, {
      willNotify: true,
      expectSchedule: { date: '2026-12-02', windowStart: '10:00' },
    });
    expect(markSpy).toHaveBeenCalledTimes(1);
    expect(markSpy).toHaveBeenCalledWith('svc-valid', { expectSchedule: { date: '2026-12-02', windowStart: '10:00' } });

    // If fallback syncRescheduleReminder reports 'stale', markRescheduleReminderNotified is skipped
    markSpy.mockClear();
    const staleRouteSync = jest.fn(async () => 'stale');
    await applyBatchRainOutSideEffects(
      { technicianId: 'admin-1' },
      { results: [{ id: 'svc-race', ok: true, mode: 'moved', reminderSynced: false, smsSent: true, newDate: '2026-12-02', newWindow: { start: '11:00', end: '12:00' } }] },
      { syncRescheduleReminder: staleRouteSync, markRescheduleReminderNotified: markSpy, emitDispatchJobUpdate: emitSpy, flushDispatchQualityDates: flushSpy },
    );
    expect(markSpy).not.toHaveBeenCalled();

    // 2. Past source-date retry: fresh calls still fail with past_date, while existing claims recover on the next ET day
    const NEXT_DAY_MORNING_ET = new Date('2026-12-02T14:00:00Z'); // Wed Dec 2 09:00 ET
    const freshPast = await RainOutBatch.commitBatchRainOut({
      date: '2026-12-01',
      block: 'morning',
      reasonCode: 'weather_rain',
      batchKey: 'batch-r20-fresh-past',
      moves: [{ serviceId: 'svc-unclaimed', target: { date: '2026-12-03', window: { start: '08:00', end: '09:00' } } }],
      notifyCustomer: true,
      pauseOutdoorSelfBook: true,
      now: NEXT_DAY_MORNING_ET,
      conn: makeFakeConn(),
    });
    expect(freshPast).toEqual({ ok: false, reason: 'past_date' });

    const recovConn = makeFakeConn();
    const movedTarget = { date: '2026-12-03', window: { start: '08:00', end: '09:00' } };
    const movedStop = makeStop({ id: 'svc-r20-moved', scheduled_date: '2026-12-03', window_start: '08:00:00', window_end: '09:00:00', is_recurring: false });
    const pickStop = {
      ...makeStop({ id: 'svc-r20-pick', scheduled_date: '2026-12-09', is_recurring: true }),
      window_start: null,
      window_end: null,
      customer_pick_by: '2026-12-03T12:30:00.000Z',
    };
    recovConn._settings.set(RainOutBatch.stopClaimKey('batch-r20-nextday', 'svc-r20-moved'), JSON.stringify({
      state: 'moved', mode: 'moved', newDate: '2026-12-03', newWindow: { start: '08:00', end: '09:00' },
      sourceDate: '2026-12-01', reasonCode: 'weather_rain', notifyCustomer: true, jobSnapshot: movedStop, target: movedTarget,
      leaseToken: 'dead', leaseExpiresAt: '2026-12-02T01:00:00.000Z', at: '2026-12-02T00:55:00.000Z',
    }));
    recovConn._settings.set(RainOutBatch.stopClaimKey('batch-r20-nextday', 'svc-r20-pick'), JSON.stringify({
      state: 'pick_moved', mode: 'pick_link', dueDate: '2026-12-09', pickBy: '2026-12-03T12:30:00.000Z',
      templateBody: 'Pick a new day', qualityDates: ['2026-12-01', '2026-12-09'], reasonCode: 'weather_rain', jobSnapshot: pickStop,
      leaseToken: 'dead', leaseExpiresAt: '2026-12-02T01:00:00.000Z', at: '2026-12-02T00:55:00.000Z',
    }));
    const movedSmsSpy = jest.fn(async () => ({ sent: true }));
    const pickSmsSpy = jest.fn(async () => ({ sent: true, providerMessageId: 'SM-R20' }));
    const saveHoldSpy = jest.fn(async () => ({ id: 'should-not-run' }));
    const recovRes = await RainOutBatch.commitBatchRainOut({
      date: '2026-12-01',
      block: 'morning',
      reasonCode: 'weather_rain',
      batchKey: 'batch-r20-nextday',
      moves: [
        { serviceId: 'svc-r20-moved', target: movedTarget },
        { serviceId: 'svc-r20-unclaimed', target: movedTarget },
      ],
      sendPickLinkIds: ['svc-r20-pick'],
      notifyCustomer: true,
      pauseOutdoorSelfBook: true,
      now: NEXT_DAY_MORNING_ET,
      conn: recovConn,
      deps: {
        rainOut: {
          MOVABLE_STATUSES: RainOut.MOVABLE_STATUSES,
          sendMovedSms: movedSmsSpy,
          renderPickBody: async () => 'Pick your new slot',
          fitPickBody: (b) => b,
        },
        sendSms: pickSmsSpy,
        buildRescheduleLink: async () => ({ url: 'https://wavespestcontrol.com/l/r20' }),
        loadStopById: async (_c, sid) => (sid === 'svc-r20-moved' ? movedStop : pickStop),
        loadGroupMembers: async () => [],
        loadReminderOffIds: async () => new Set(),
        syncRescheduleReminder: async () => true,
        captureReminderGuards: async () => [],
        rearmReminderWindows: async () => {},
        saveOutdoorHold: saveHoldSpy,
      },
    });
    expect(recovRes.ok).toBe(true);
    expect(movedSmsSpy).toHaveBeenCalledTimes(1);
    expect(pickSmsSpy).toHaveBeenCalledTimes(1);
    expect(saveHoldSpy).not.toHaveBeenCalled();
    expect(recovRes.results.find((r) => r.id === 'svc-r20-moved')).toMatchObject({ ok: true, recovered: true, smsSent: true });
    expect(recovRes.results.find((r) => r.id === 'svc-r20-pick')).toMatchObject({ ok: true, recovered: true, smsSent: true });
    expect(recovRes.results.find((r) => r.id === 'svc-r20-unclaimed')).toEqual({ id: 'svc-r20-unclaimed', ok: false, reason: 'past_date' });

    // 3. Preview planMoves follows GATE_COLLECTIVE_SERIES_ANCHOR just like moveStopStrict
    const prevSeriesGate = process.env.GATE_COLLECTIVE_SERIES_ANCHOR;
    const recurringPest = makeStop({
      id: 'svc-r20-rec',
      service_type: 'Quarterly Pest Control',
      is_recurring: true,
      recurring_pattern: 'quarterly',
      scheduled_date: '2026-12-01',
      window_start: '08:00:00',
      window_end: '09:00:00',
    });
    const previewDeps = {
      loadDayStops: async () => [recurringPest],
      loadGroupMembers: async () => [],
      loadReminderOffIds: async () => new Set(),
      blackoutDates: async () => new Set(),
      rainOut: {
        MOVABLE_STATUSES: RainOut.MOVABLE_STATUSES,
        loadOccupancy: async () => [],
        conflictsForTarget: () => [],
        customerPickOffer: async () => ({ available: false, reason: 'not_needed' }),
      },
      loadSeries: async () => new Map([['svc-r20-rec', recurringPest]]),
      hourlyRain: async () => makeHourly({
        '2026-12-01T13': 80, '2026-12-01T14': 80, '2026-12-01T15': 80, '2026-12-01T16': 80, '2026-12-01T17': 80,
      }),
      loadActiveOutdoorHolds: async () => [],
      withCatalogKeys: async (rows) => rows.map((r) => ({ ...r, catalog_service_key: 'pest_control' })),
      loadStopAddons: async () => new Map(),
    };
    try {
      delete process.env.GATE_COLLECTIVE_SERIES_ANCHOR;
      const previewOff = await RainOutBatch.previewBatchRainOut({
        date: '2026-12-01', block: 'full_day', now: MID_MORNING_ET, conn: makeFakeConn(), deps: previewDeps,
      });
      expect(previewOff.movable[0].target.date).toBe('2026-12-02');
      expect(previewOff.movable[0].planMoves).toBe('one_visit');

      process.env.GATE_COLLECTIVE_SERIES_ANCHOR = 'true';
      const previewOn = await RainOutBatch.previewBatchRainOut({
        date: '2026-12-01', block: 'full_day', now: MID_MORNING_ET, conn: makeFakeConn(), deps: previewDeps,
      });
      expect(previewOn.movable[0].target.date).toBe('2026-12-02');
      expect(previewOn.movable[0].planMoves).toBe('whole_plan');
    } finally {
      if (prevSeriesGate === undefined) delete process.env.GATE_COLLECTIVE_SERIES_ANCHOR;
      else process.env.GATE_COLLECTIVE_SERIES_ANCHOR = prevSeriesGate;
    }
  });

  test('Codex Round 21: persists outdoor hold before vacating stops and passes expectSchedule in deferred finalize', async () => {
    // 1. Outdoor hold is written BEFORE rebooker.reschedule vacates the washed-out morning block
    const order = [];
    const stop = makeStop({ id: 'svc-r21-order', scheduled_date: '2026-12-01', window_start: '08:00:00', window_end: '09:00:00', is_recurring: false });
    const res = await RainOutBatch.commitBatchRainOut({
      date: '2026-12-01',
      block: 'morning',
      reasonCode: 'weather_rain',
      batchKey: 'batch-r21-hold-first',
      moves: [{ serviceId: 'svc-r21-order', target: { date: '2026-12-02', window: { start: '08:00', end: '09:00' } } }],
      notifyCustomer: false,
      pauseOutdoorSelfBook: true,
      now: MID_MORNING_ET,
      conn: makeFakeConn(),
      deps: {
        saveOutdoorHold: jest.fn(async () => {
          order.push('save_hold');
          return { date: '2026-12-01', startMin: 480, endMin: 780 };
        }),
        rebooker: {
          reschedule: jest.fn(async () => {
            order.push('reschedule');
            return { ok: true };
          }),
        },
        loadDayStops: async () => [stop],
        loadGroupMembers: async () => [],
        loadReminderOffIds: async () => new Set(),
        syncRescheduleReminder: async () => true,
      },
    });
    expect(res.ok).toBe(true);
    expect(res.outdoorHoldActive).toBe(true);
    expect(order).toEqual(['save_hold', 'reschedule']);

    // 2. rain_out_batch_deferred.finalize passes expectSchedule for window & day-only notices, and skips Pick-Link rows
    const { _registry } = require('../services/messaging/deferred-replay-registry');
    const AppointmentReminders = require('../services/appointment-reminders');
    const markSpy = jest.spyOn(AppointmentReminders, 'markRescheduleNoticeSent').mockResolvedValue({ updated: 1 });
    try {
      await _registry.rain_out_batch_deferred.finalize({
        scheduled_service_id: 'svc-r21-win',
        slot_scheduled_date: '2026-12-02',
        slot_window_start: '08:00',
      });
      expect(markSpy).toHaveBeenLastCalledWith(['svc-r21-win'], {
        expectSchedule: { date: '2026-12-02', windowStart: '08:00' },
      });

      await _registry.rain_out_batch_deferred.finalize({
        scheduled_service_id: 'svc-r21-day',
        slot_scheduled_date: '2026-12-02',
        slot_window_start: '08:00',
        promise_level: 'day',
      });
      expect(markSpy).toHaveBeenLastCalledWith(['svc-r21-day'], {
        expectSchedule: { date: '2026-12-02' },
      });

      markSpy.mockClear();
      await _registry.rain_out_batch_deferred.finalize({
        scheduled_service_id: 'svc-r21-pick',
        slot_scheduled_date: '2026-12-09',
        is_pick_link: true,
      });
      expect(markSpy).not.toHaveBeenCalled();
    } finally {
      markSpy.mockRestore();
    }
  });

  test('Codex Round 22: surfaces failed moved notices for manual follow-up, broadcasts carried grouped siblings, and preserves canonical indoor serviceIdentity in hold checks', async () => {
    // 1. Definitive moved-notice send failure records CUSTOMER_NOT_TEXTED in needsAttention (and survives idempotent retry)
    const connFail = makeFakeConn();
    const failStop = makeStop({ id: 'svc-r22-fail', first_name: 'Maya', last_name: 'Lin', is_recurring: false });
    const moveTarget = { date: '2026-12-02', window: { start: '08:00', end: '09:00' } };
    const failRes = await RainOutBatch.commitBatchRainOut({
      date: '2026-12-01',
      block: 'morning',
      reasonCode: 'weather_rain',
      batchKey: 'batch-r22-fail-sms',
      moves: [{ serviceId: 'svc-r22-fail', target: moveTarget }],
      notifyCustomer: true,
      now: MID_MORNING_ET,
      conn: connFail,
      deps: {
        rebooker: { reschedule: jest.fn(async () => ({ ok: true })) },
        rainOut: { sendMovedSms: jest.fn(async () => ({ sent: false, reason: 'template_disabled' })), MOVABLE_STATUSES: RainOut.MOVABLE_STATUSES },
        loadDayStops: async () => [failStop],
        loadGroupMembers: async () => [],
        loadReminderOffIds: async () => new Set(),
        syncRescheduleReminder: async () => true,
        captureReminderGuards: async () => [],
        rearmReminderWindows: async () => {},
      },
    });
    expect(failRes.needsAttentionCount).toBe(1);
    expect(failRes.results[0].needsAttention).toMatchObject({
      code: 'CUSTOMER_NOT_TEXTED',
      reason: 'template_disabled',
    });
    const retryRes = await RainOutBatch.commitBatchRainOut({
      date: '2026-12-01',
      block: 'morning',
      reasonCode: 'weather_rain',
      batchKey: 'batch-r22-fail-sms',
      moves: [{ serviceId: 'svc-r22-fail', target: moveTarget }],
      notifyCustomer: true,
      now: MID_MORNING_ET,
      conn: connFail,
      deps: {
        loadDayStops: async () => [],
        loadGroupMembers: async () => [],
        loadReminderOffIds: async () => new Set(),
      },
    });
    expect(retryRes.needsAttentionCount).toBe(1);
    expect(retryRes.results[0].needsAttention).toMatchObject({ code: 'CUSTOMER_NOT_TEXTED' });

    // 2. Grouped move records carriedIds and applyBatchRainOutSideEffects broadcasts BOTH anchor and carried siblings
    const connGrp = makeFakeConn();
    const anchor = makeStop({ id: 'svc-r22-anc', visit_id: 'vis-r22', is_recurring: false });
    const sibling = makeStop({ id: 'svc-r22-sib', visit_id: 'vis-r22', is_recurring: false });
    const grpRes = await RainOutBatch.commitBatchRainOut({
      date: '2026-12-01',
      block: 'morning',
      reasonCode: 'weather_rain',
      batchKey: 'batch-r22-grp',
      moves: [{ serviceId: 'svc-r22-anc', target: moveTarget }],
      notifyCustomer: false,
      now: MID_MORNING_ET,
      conn: connGrp,
      deps: {
        rebooker: {
          reschedule: jest.fn(async () => ({
            ok: true,
            visitMove: { visitId: 'vis-r22', moved: ['svc-r22-anc', 'svc-r22-sib'], failed: [] },
          })),
        },
        loadDayStops: async () => [anchor],
        loadGroupMembers: async () => [anchor, sibling],
        loadReminderOffIds: async () => new Set(),
        syncRescheduleReminder: async () => true,
      },
    });
    expect(grpRes.results[0].carriedIds).toEqual(['svc-r22-sib']);

    const { applyBatchRainOutSideEffects } = require('../routes/admin-dispatch')._test;
    const emitSpy = jest.fn(async () => {});
    await applyBatchRainOutSideEffects(
      { technicianId: 'admin-1' },
      grpRes,
      {
        syncRescheduleReminder: jest.fn(async () => true),
        markRescheduleReminderNotified: jest.fn(async () => true),
        emitDispatchJobUpdate: emitSpy,
        flushDispatchQualityDates: jest.fn(async () => {}),
      },
    );
    expect(emitSpy.mock.calls.map(([arg]) => arg.jobId)).toEqual(['svc-r22-anc', 'svc-r22-sib']);

    // 3. Canonical indoor serviceIdentity (e.g. bed_bug_treatment with empty funnel serviceTypes) is NOT blocked by outdoor holds
    const prevGate = process.env.GATE_RAINOUT_BATCH_MOVER;
    process.env.GATE_RAINOUT_BATCH_MOVER = 'true';
    try {
      const holdConn = makeFakeConn();
      await OutdoorHold.saveOutdoorHold({
        date: '2026-12-01',
        startMin: 8 * 60,
        endMin: 13 * 60,
        technicianId: null,
        batchKey: 'batch-r22-hold',
        conn: holdConn,
        todayEt: '2026-12-01',
      });
      const holdsForBedBug = await OutdoorHold.loadOutdoorHoldsForBooking(
        {
          customerFacing: true,
          serviceTypes: [],
          serviceIdentity: { catalogServiceKey: 'bed_bug_treatment', serviceType: 'Bed Bug Treatment' },
        },
        { conn: holdConn, todayEt: '2026-12-01' },
      );
      expect(holdsForBedBug).toEqual([]);

      const holdsForOutdoor = await OutdoorHold.loadOutdoorHoldsForBooking(
        {
          customerFacing: true,
          serviceTypes: [],
          serviceIdentity: { catalogServiceKey: 'pest_control', serviceType: 'Quarterly Pest Control' },
        },
        { conn: holdConn, todayEt: '2026-12-01' },
      );
      expect(holdsForOutdoor).toHaveLength(1);
    } finally {
      if (prevGate === undefined) delete process.env.GATE_RAINOUT_BATCH_MOVER;
      else process.env.GATE_RAINOUT_BATCH_MOVER = prevGate;
    }
  });

  test('Codex Round 23: refreshes renderedSlotMs for deferred day-only notices after a same-day hour shift and blocks cross-day shifts', async () => {
    const baseMeta = {
      scheduled_service_id: 'svc-r23-day',
      customer_id: 'cust-1',
      to_phone: '+19415551234',
      operator_approved_at: EARLY_MORNING_ET.toISOString(),
      message_body: 'Waves moved your service to Fri Dec 4 due to rain.',
      slot_scheduled_date: '2026-12-04',
      slot_window_start: '08:00',
      promise_level: 'day',
      promised_window_unknown: true,
    };
    const sendFn = jest.fn(async () => ({ sent: true }));

    // 1. Office silently shifted same-day hour 08:00 -> 14:00 before 07:30 ET replay -> refreshes renderedSlotMs to 14:00 ET
    const shifted1400Ms = new Date('2026-12-04T19:00:00.000Z').getTime(); // 14:00 EST
    await RainOutBatch.replayDeferredBatchSms(baseMeta, {
      now: AT_0730_ET,
      sendFn,
      lookupCustomerPhoneFn: async () => '+19415551234',
      lookupServiceSlotFn: async () => ({ scheduled_date: '2026-12-04', window_start: '14:00:00', status: 'rescheduled' }),
    });
    expect(sendFn).toHaveBeenCalledWith(expect.objectContaining({
      promisedWindowUnknown: true,
      renderedSlotMs: shifted1400Ms,
    }));

    // 2. Visit moved to a DIFFERENT date (Dec 5) -> blocked as SLOT_CHANGED without sending
    sendFn.mockClear();
    const diffDay = await RainOutBatch.replayDeferredBatchSms(baseMeta, {
      now: AT_0730_ET,
      sendFn,
      lookupCustomerPhoneFn: async () => '+19415551234',
      lookupServiceSlotFn: async () => ({ scheduled_date: '2026-12-05', window_start: '08:00:00', status: 'rescheduled' }),
    });
    expect(sendFn).not.toHaveBeenCalled();
    expect(diffDay).toMatchObject({ sent: false, blocked: true, code: 'SLOT_CHANGED' });

    // 3. Live slot lookup failure fails closed retryable
    const errRes = await RainOutBatch.replayDeferredBatchSms(baseMeta, {
      now: AT_0730_ET,
      sendFn,
      lookupCustomerPhoneFn: async () => '+19415551234',
      lookupServiceSlotFn: async () => { throw new Error('pg timeout'); },
    });
    expect(sendFn).not.toHaveBeenCalled();
    expect(errRes).toMatchObject({ sent: false, blocked: true, code: 'SLOT_GUARD_LOOKUP_FAILED', retryable: true });
  });
});

describe('Weather auto-dispatch fixes & route-optimized cross-tech spillover (2026-12-04)', () => {
  const prevWorkDays = process.env.GATE_TECH_WORK_DAYS;
  const prevSeries = process.env.GATE_COLLECTIVE_SERIES_ANCHOR;
  afterEach(() => {
    if (prevWorkDays === undefined) delete process.env.GATE_TECH_WORK_DAYS;
    else process.env.GATE_TECH_WORK_DAYS = prevWorkDays;
    if (prevSeries === undefined) delete process.env.GATE_COLLECTIVE_SERIES_ANCHOR;
    else process.env.GATE_COLLECTIVE_SERIES_ANCHOR = prevSeries;
  });

  function baseWeatherDeps(overrides = {}) {
    return {
      loadGroupMembers: async () => [],
      loadStopAddons: async () => [],
      loadReminderOffIds: async () => new Set(),
      withCatalogKeys: async (items) => items,
      blackoutDates: async () => new Set(),
      loadSeries: async () => new Map(),
      loadActiveOutdoorHolds: async () => [],
      loadTechShifts: async () => () => null,
      loadAbsentTechDays: async () => new Set(),
      loadTechBlockedCategories: async () => new Map(),
      loadMowingPrefs: async () => [],
      loadOccupancyCoords: async () => [],
      categoriesForServices: async () => [],
      activeAlerts: async () => [],
      rainOut: {
        loadOccupancy: async () => ({ byDate: {} }),
        conflictsForTarget: () => [],
        customerPickOffer: async () => ({ available: false, unavailableReason: 'not_recurring_plan_visit' }),
        MOVABLE_STATUSES: RainOut.MOVABLE_STATUSES,
      },
      ...overrides,
    };
  }

  test('respects technician work_days (skips Matt Fri/Sat, allows Adam Sunday, blank work_days unrestricted)', async () => {
    process.env.GATE_TECH_WORK_DAYS = 'true';
    // Thu Dec 3 full day wet; Fri Dec 4 & Sat Dec 5 off for Matt [1,2,3,4], Sun Dec 6 off for Matt, Mon Dec 7 open;
    // Adam [0,3,4,5,6] works Sun Dec 6 when Fri/Sat are wet.
    const mattStop = makeStop({
      id: 'svc-matt-thu', technician_id: 'tech-matt', scheduled_date: '2026-12-03', window_start: '08:00:00', window_end: '09:00:00',
    });
    const hoursAll = [];
    for (let d = 3; d <= 10; d += 1) {
      const ymd = `2026-12-${String(d).padStart(2, '0')}`;
      for (let h = 6; h <= 20; h += 1) {
        hoursAll.push({ startTime: `${ymd}T${String(h).padStart(2, '0')}:00:00-05:00`, rainChance: d === 3 ? 85 : 10, hasThunder: false });
      }
    }
    const previewMatt = await RainOutBatch.previewBatchRainOut({
      date: '2026-12-03',
      block: 'full_day',
      allowCrossTech: false,
      now: new Date('2026-12-03T11:15:00Z'),
      conn: makeFakeConn(),
      deps: baseWeatherDeps({
        loadDayStops: async () => [mattStop],
        loadAssignableTechs: async () => [{ id: 'tech-matt', name: 'Matt', work_days: [1, 2, 3, 4], employment_status: 'active', field_dispatchable: true }],
        hourlyRain: async () => hoursAll,
      }),
    });
    // Fri Dec 4, Sat Dec 5, Sun Dec 6 are off for Matt -> lands on Mon Dec 7
    expect(previewMatt.movable[0].target.date).toBe('2026-12-07');

    // Adam works Sun Dec 6 (Wed-Sun [0,3,4,5,6]); when Sat Dec 5 full day rains out, Sun Dec 6 is allowed!
    const adamStop = makeStop({
      id: 'svc-adam-sat', technician_id: 'tech-adam', scheduled_date: '2026-12-05', window_start: '08:00:00', window_end: '09:00:00',
    });
    const previewAdam = await RainOutBatch.previewBatchRainOut({
      date: '2026-12-05',
      block: 'full_day',
      allowCrossTech: false,
      now: new Date('2026-12-05T11:15:00Z'),
      conn: makeFakeConn(),
      deps: baseWeatherDeps({
        loadDayStops: async () => [adamStop],
        loadAssignableTechs: async () => [{ id: 'tech-adam', name: 'Adam', work_days: [0, 3, 4, 5, 6], employment_status: 'active', field_dispatchable: true }],
        hourlyRain: async () => hoursAll,
      }),
    });
    expect(previewAdam.movable[0].target.date).toBe('2026-12-06');
  });

  test('blocks customer mowing day and day before for Lawn Care (day after allowed), leaves Pest untouched', async () => {
    // Source Tue Dec 1 full day wet; Lawn Care customer mows Thu Dec 3 -> Wed Dec 2 (day before) & Thu Dec 3 blocked -> lands Fri Dec 4!
    const lawnStop = makeStop({
      id: 'svc-lawn-mow', customer_id: 'cust-mow', service_type: 'Every 6 Weeks Lawn Care Service', scheduled_date: '2026-12-01',
    });
    const pestStop = makeStop({
      id: 'svc-pest-mow', customer_id: 'cust-mow', service_type: 'Quarterly Pest Control Service', scheduled_date: '2026-12-01', window_start: '09:00:00', window_end: '10:00:00',
    });
    const sharedDeps = (stops) => baseWeatherDeps({
      loadDayStops: async () => stops,
      loadAssignableTechs: async () => [{ id: 'tech-1', name: 'Adam', work_days: null }],
      loadMowingPrefs: async () => [{ customer_id: 'cust-mow', mowing_days: ['Thu'], preferred_day: null }],
      hourlyRain: async () => makeHourly({ '2026-12-01T08': 80 }),
    });
    const previewLawn = await RainOutBatch.previewBatchRainOut({
      date: '2026-12-01', block: 'full_day', now: EARLY_MORNING_ET, conn: makeFakeConn(), deps: sharedDeps([lawnStop]),
    });
    const previewPest = await RainOutBatch.previewBatchRainOut({
      date: '2026-12-01', block: 'full_day', now: EARLY_MORNING_ET, conn: makeFakeConn(), deps: sharedDeps([pestStop]),
    });
    expect(previewLawn.movable[0].target.date).toBe('2026-12-04');
    expect(previewPest.movable[0].target.date).toBe('2026-12-02');
  });

  test('blocks landing slot on active NWS severe storm alert while keeping heat/wind advisories alert-only', async () => {
    const stop = makeStop({ id: 'svc-alert-1', scheduled_date: '2026-12-01', window_start: '08:00:00', window_end: '09:00:00' });
    const preview = await RainOutBatch.previewBatchRainOut({
      date: '2026-12-01',
      block: 'morning',
      now: EARLY_MORNING_ET,
      conn: makeFakeConn(),
      deps: baseWeatherDeps({
        loadDayStops: async () => [stop],
        loadAssignableTechs: async () => [{ id: 'tech-1', name: 'Adam', work_days: null }],
        hourlyRain: async () => makeHourly({ '2026-12-01T08': 80 }),
        activeAlerts: async () => [
          {
            event: 'Severe Thunderstorm Warning',
            category: 'severe_storm',
            moveTrigger: true,
            onset: '2026-12-01T18:00:00Z', // 13:00 ET
            expires: '2026-12-01T19:00:00Z', // 14:00 ET
          },
          {
            event: 'Heat Advisory',
            category: 'heat_advisory',
            moveTrigger: false,
            onset: '2026-12-01T19:00:00Z', // 14:00 ET
            expires: '2026-12-01T22:00:00Z',
          },
        ],
      }),
    });
    // 13:00 blocked by Severe Thunderstorm Warning (overlaps 13:00-14:00); 14:00 has Heat Advisory only -> lands at 14:00!
    expect(preview.movable[0].target).toMatchObject({ date: '2026-12-01', window: { start: '14:00', end: '15:00' } });
  });

  test('fails closed to forecast_unknown (never dry) when hourly forecast is null or incomplete', async () => {
    const stop = makeStop({ id: 'svc-unknown-wx', scheduled_date: '2026-12-01', window_start: '08:00:00', window_end: '09:00:00' });
    const preview = await RainOutBatch.previewBatchRainOut({
      date: '2026-12-01',
      block: 'morning',
      now: EARLY_MORNING_ET,
      conn: makeFakeConn(),
      deps: baseWeatherDeps({
        loadDayStops: async () => [stop],
        loadAssignableTechs: async () => [{ id: 'tech-1', name: 'Adam', work_days: null }],
        hourlyRain: async () => null,
      }),
    });
    expect(preview.movable).toEqual([]);
    expect(preview.callList).toEqual([expect.objectContaining({ serviceId: 'svc-unknown-wx', reason: 'forecast_unknown' })]);
    expect(preview.summary.forecastUnknownCount).toBe(1);
  });

  test('enforces per-product label dry times on landing slots (4h spray avoids 16:00 storm, 0h granular allows 13:00)', async () => {
    const sprayStop = makeStop({ id: 'svc-4h-spray', service_type: 'Every 6 Weeks Lawn Care Service', window_start: '08:00:00', window_end: '09:00:00' });
    const granularStop = makeStop({ id: 'svc-0h-gran', service_type: 'Granular Lawn Feed', service_key_snapshot: 'lawn_granular', window_start: '09:00:00', window_end: '10:00:00' });
    const preview = await RainOutBatch.previewBatchRainOut({
      date: '2026-12-01',
      block: 'morning',
      now: EARLY_MORNING_ET,
      conn: makeFakeConn(),
      deps: baseWeatherDeps({
        loadDayStops: async () => [sprayStop, granularStop],
        loadAssignableTechs: async () => [{ id: 'tech-1', name: 'Adam', work_days: null }],
        resolveDryHours: async (_conn, { serviceKey, serviceType }) => (serviceKey === 'lawn_granular' ? { hours: 0, source: 'service_rule' } : (/lawn/i.test(serviceType) ? { hours: 4, source: 'last_visit_products' } : { hours: 2, source: 'service_rule' })),
        // Dec 1 16:00 is wet (80%) -> 13:00-14:00 + 4h = 18:00 hits 16:00 rain, so 4h spray skips Dec 1 and goes to Dec 2! 0h granular fits Dec 1 13:00!
        hourlyRain: async () => makeHourly({ '2026-12-01T08': 80, '2026-12-01T16': 80 }),
      }),
    });
    expect(preview.movable.find((m) => m.serviceId === 'svc-4h-spray').target).toMatchObject({ date: '2026-12-02', dryAfterHours: 4 });
    expect(preview.movable.find((m) => m.serviceId === 'svc-0h-gran').target).toMatchObject({ date: '2026-12-01', window: { start: '13:00', end: '14:00' }, dryAfterHours: 0 });
  });

  test('routes cross-tech spillover by free local GPS drive minutes (0 Google Maps calls) and forces single-visit on commit', async () => {
    process.env.GATE_COLLECTIVE_SERIES_ANCHOR = 'true';
    // Guard: Google route client & paid Google Maps fetch must NEVER be called by rain-out batch preview or commit
    const routeOptimizer = require('../services/route-optimizer');
    const matrixSpy = typeof routeOptimizer.getRouteMatrix === 'function'
      ? jest.spyOn(routeOptimizer, 'getRouteMatrix').mockImplementation(() => { throw new Error('PAID_GOOGLE_ROUTES_CALLED'); })
      : null;
    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      throw new Error(`UNEXPECTED_NETWORK_FETCH:${url}`);
    });

    // Wet stop in Parrish (27.58, -82.41) on Adam's morning route.
    // Dec 2: Adam is working in far south Venice (27.08, -82.44), whereas Matt is already in Parrish (27.585, -82.415)!
    const wetStop = makeStop({
      id: 'svc-parrish-wet', technician_id: 'tech-adam', scheduled_date: '2026-12-01',
      window_start: '08:00:00', window_end: '09:00:00', is_recurring: true, recurring_pattern: 'quarterly',
      lat: 27.58, lng: -82.41, customer_latitude: 27.58, customer_longitude: -82.41,
    });
    let preview;
    let commitRes;
    const rebookerMock = { reschedule: jest.fn(async () => ({ ok: true })), rescheduleSeries: jest.fn() };
    try {
      preview = await RainOutBatch.previewBatchRainOut({
        date: '2026-12-01',
        block: 'full_day',
        now: EARLY_MORNING_ET,
        conn: makeFakeConn(),
        deps: baseWeatherDeps({
          loadDayStops: async () => [wetStop],
          loadAssignableTechs: async () => [
            { id: 'tech-adam', name: 'Adam', work_days: null },
            { id: 'tech-matt', name: 'Matt', work_days: null },
          ],
          loadOccupancyCoords: async () => [
            { id: 'occ-adam-venice', visitId: null, technicianId: 'tech-adam', date: '2026-12-02', startMin: 8 * 60, point: { lat: 27.08, lng: -82.44 } },
            { id: 'occ-matt-parrish', visitId: null, technicianId: 'tech-matt', date: '2026-12-02', startMin: 8 * 60, point: { lat: 27.585, lng: -82.415 } },
          ],
          hourlyRain: async () => makeHourly({ '2026-12-01T08': 80 }),
          loadSeries: async () => new Map([['svc-parrish-wet', wetStop]]),
        }),
      });
      commitRes = await RainOutBatch.commitBatchRainOut({
        date: '2026-12-01',
        block: 'full_day',
        reasonCode: 'weather_rain',
        batchKey: 'batch-cross-tech-1',
        moves: [{ serviceId: 'svc-parrish-wet', target: preview.movable[0].target }],
        notifyCustomer: false,
        now: MID_MORNING_ET,
        conn: makeFakeConn(),
        deps: {
          rebooker: rebookerMock,
          syncRescheduleReminder: async () => true,
          loadDayStops: async () => [wetStop],
          loadGroupMembers: async () => [],
          loadReminderOffIds: async () => new Set(),
        },
      });
    } finally {
      expect(fetchSpy).not.toHaveBeenCalled();
      if (matrixSpy) expect(matrixSpy).not.toHaveBeenCalled();
      if (matrixSpy) matrixSpy.mockRestore();
      fetchSpy.mockRestore();
    }

    expect(preview.movable[0]).toMatchObject({
      serviceId: 'svc-parrish-wet',
      planMoves: 'one_visit',
      target: {
        date: '2026-12-02',
        technicianId: 'tech-matt',
        technicianName: 'Matt',
        isCrossTech: true,
      },
    });
    expect(preview.movable[0].target.addedDriveMinutes).toBeLessThan(10);

    // Commit forces single-visit reschedule (never rescheduleSeries!) with target technicianId
    expect(commitRes.ok).toBe(true);
    expect(rebookerMock.rescheduleSeries).not.toHaveBeenCalled();
    expect(rebookerMock.reschedule).toHaveBeenCalledWith(
      'svc-parrish-wet',
      '2026-12-02',
      preview.movable[0].target.window,
      'weather_rain',
      'admin',
      expect.objectContaining({ seriesPolicy: 'single', technicianId: 'tech-matt' }),
    );
  });

  test('enforces real tech shifts, default capability checks including add-ons, excludes unassignable original tech, fails closed on null alerts, and checks >4h dry time across midnight', async () => {
    const prevJobChecks = process.env.GATE_TECH_JOB_TYPE_CHECKS;
    process.env.GATE_TECH_JOB_TYPE_CHECKS = 'true';
    try {
      // 1) Configured shift + unassignable original tech + Pest stop with Lawn add-on blocking Adam (lawn off)
      const pestWithLawnAddon = makeStop({
        id: 'svc-pest-addon', technician_id: 'tech-inactive', scheduled_date: '2026-12-01',
        window_start: '08:00:00', window_end: '09:00:00', service_type: 'Quarterly Pest Control Service',
      });
      const fakeCapabilitiesConn = (table) => {
        if (table === 'technician_capabilities') {
          const q = {
            whereIn() { return q; },
            where() { return q; },
            select: async () => [{ technician_id: 'tech-adam', service_category: 'lawn' }],
          };
          return q;
        }
        return makeFakeConn()(table);
      };
      const shiftPreview = await RainOutBatch.previewBatchRainOut({
        date: '2026-12-01',
        block: 'full_day',
        now: EARLY_MORNING_ET,
        conn: fakeCapabilitiesConn,
        deps: baseWeatherDeps({
          loadDayStops: async () => [pestWithLawnAddon],
          loadStopAddons: async () => [{ scheduled_service_id: 'svc-pest-addon', service_name: 'Lawn Care Service', service_key_snapshot: 'lawn_care' }],
          loadAssignableTechs: async () => [
            { id: 'tech-adam', name: 'Adam', work_days: null }, // blocked by lawn add-on capability!
            { id: 'tech-matt', name: 'Matt', work_days: null }, // shift 10:00-14:00 only!
          ],
          loadTechBlockedCategories: undefined, // exercise REAL defaultLoadTechBlockedCategories + featureGates.techJobTypeChecksLive
          categoriesForServices: undefined, // exercise REAL technician-capabilities.categoriesForServices on primary + add-on
          loadTechShifts: async () => () => ({ startMin: 10 * 60, endMin: 14 * 60 }),
          hourlyRain: async () => makeHourly({ '2026-12-01T08': 80 }),
        }),
      });
      // Must NOT move to inactive original tech, Adam (blocked by lawn add-on), or Matt 08:00 (outside 10:00-14:00 shift).
      expect(shiftPreview.movable[0].target).toMatchObject({
        date: '2026-12-02',
        technicianId: 'tech-matt',
        window: { start: '10:00', end: '11:00' },
      });

      // 2) Unavailable active alert feed (null) fails closed to forecast_unknown
      const alertFailPreview = await RainOutBatch.previewBatchRainOut({
        date: '2026-12-01',
        block: 'morning',
        now: EARLY_MORNING_ET,
        conn: makeFakeConn(),
        deps: baseWeatherDeps({
          loadDayStops: async () => [makeStop({ id: 'svc-alert-null', scheduled_date: '2026-12-01', window_start: '08:00:00', window_end: '09:00:00' })],
          hourlyRain: async () => makeHourly({ '2026-12-01T08': 80 }),
          activeAlerts: async () => null,
        }),
      });
      expect(alertFailPreview.movable).toHaveLength(0);
      expect(alertFailPreview.callList[0]).toMatchObject({ serviceId: 'svc-alert-null', reason: 'forecast_unknown' });

      // 3) >4h dry time (24h Blindside Herbicide) checks overnight rain across midnight and rejects 12-01 13:00 before 12-02 02:00 rain
      const hoursCrossMidnight = [];
      for (let d = 1; d <= 3; d += 1) {
        const ymd = `2026-12-0${d}`;
        for (let h = 0; h <= 23; h += 1) {
          const rain = (ymd === '2026-12-01' && h === 8) || (ymd === '2026-12-02' && h === 2) ? 80 : 10;
          hoursCrossMidnight.push({ startTime: `${ymd}T${String(h).padStart(2, '0')}:00:00-05:00`, rainChance: rain });
        }
      }
      const dry24Preview = await RainOutBatch.previewBatchRainOut({
        date: '2026-12-01',
        block: 'morning',
        now: EARLY_MORNING_ET,
        conn: makeFakeConn(),
        deps: baseWeatherDeps({
          loadDayStops: async () => [makeStop({ id: 'svc-blindside', scheduled_date: '2026-12-01', window_start: '08:00:00', window_end: '09:00:00', service_type: 'Lawn Care Service' })],
          resolveDryHours: async () => ({ hours: 24, source: 'last_visit_products' }),
          hourlyRain: async () => hoursCrossMidnight,
        }),
      });
      expect(dry24Preview.movable[0].target).toMatchObject({ date: '2026-12-02', dryAfterHours: 24 });
    } finally {
      if (prevJobChecks === undefined) delete process.env.GATE_TECH_JOB_TYPE_CHECKS;
      else process.env.GATE_TECH_JOB_TYPE_CHECKS = prevJobChecks;
    }
  });

  test('round-0 guards: empty assignable roster lands on callList, startPoints + unassigned drive exclusion, backup:null, stale source & approvedScope, and live moveGuard/memberGuard rejections', async () => {
    // 1) Empty assignable roster puts both assigned & unassigned stops on Call List
    const emptyPoolPreview = await RainOutBatch.previewBatchRainOut({
      date: '2026-12-01',
      block: 'morning',
      now: EARLY_MORNING_ET,
      conn: makeFakeConn(),
      deps: baseWeatherDeps({
        loadDayStops: async () => [
          makeStop({ id: 'svc-assigned', technician_id: 'tech-adam', scheduled_date: '2026-12-01', window_start: '08:00:00', window_end: '09:00:00' }),
          makeStop({ id: 'svc-unassigned', technician_id: null, scheduled_date: '2026-12-01', window_start: '09:00:00', window_end: '10:00:00' }),
        ],
        loadAssignableTechs: async () => [],
        hourlyRain: async () => makeHourly({ '2026-12-01T08': 80, '2026-12-01T09': 80 }),
      }),
    });
    expect(emptyPoolPreview.movable).toHaveLength(0);
    expect(emptyPoolPreview.callList.map((c) => c.serviceId)).toEqual(['svc-assigned', 'svc-unassigned']);

    // 2) Technician start points rank routes AND unassigned stops do not lower a tech's drive score
    const homePreview = await RainOutBatch.previewBatchRainOut({
      date: '2026-12-01',
      block: 'full_day',
      now: EARLY_MORNING_ET,
      conn: makeFakeConn(),
      deps: baseWeatherDeps({
        loadDayStops: async () => [makeStop({
          id: 'svc-south-venice', technician_id: 'tech-adam', scheduled_date: '2026-12-01',
          window_start: '08:00:00', window_end: '09:00:00', lat: 27.08, lng: -82.44, customer_latitude: 27.08, customer_longitude: -82.44,
        })],
        loadAssignableTechs: async () => [
          { id: 'tech-adam', name: 'Adam', work_days: null },
          { id: 'tech-matt', name: 'Matt', work_days: null },
        ],
        // Adam has a nearby UNASSIGNED stop on Dec 2 in Venice, which must NOT count toward Adam's drive!
        // Meanwhile Matt's home start point is right next to Venice (27.085, -82.445) while Adam starts in Parrish!
        loadOccupancyCoords: async () => [
          { id: 'occ-unassigned', visitId: null, technicianId: null, date: '2026-12-02', startMin: 8 * 60, point: { lat: 27.081, lng: -82.441 } },
        ],
        loadTechStartPoints: async () => new Map([
          ['tech-adam', { lat: 27.58, lng: -82.41 }],
          ['tech-matt', { lat: 27.085, lng: -82.445 }],
        ]),
        hourlyRain: async () => makeHourly({ '2026-12-01T08': 80 }),
      }),
    });
    expect(homePreview.movable[0].target).toMatchObject({
      date: '2026-12-02',
      technicianId: 'tech-matt',
      sourceTechnicianId: 'tech-adam',
      approvedScope: 'one_visit',
    });

    // 3) Default NWS reader always sets backup: null (zero Open-Meteo calls)
    const wf = require('../services/weather-forecast');
    const nwsSpy = jest.spyOn(wf, 'getNwsHourlyRainPatient').mockResolvedValue(makeHourly({ '2026-12-01T08': 80 }));
    try {
      await RainOutBatch.previewBatchRainOut({
        date: '2026-12-01',
        block: 'morning',
        now: EARLY_MORNING_ET,
        conn: makeFakeConn(),
        deps: baseWeatherDeps({
          loadDayStops: async () => [makeStop({ id: 'svc-nws-only', technician_id: 'tech-1', scheduled_date: '2026-12-01', window_start: '08:00:00', window_end: '09:00:00' })],
          activeAlerts: async () => [],
        }),
      });
      expect(nwsSpy).toHaveBeenCalledWith(expect.any(Number), expect.any(Number), expect.objectContaining({ backup: null }));
    } finally {
      nwsSpy.mockRestore();
    }

    // 4) Stale sourceTechnicianId refuses commit & approvedScope='one_visit' blocks rescheduleSeries even when reassigned
    process.env.GATE_COLLECTIVE_SERIES_ANCHOR = 'true';
    const rebookMock = { reschedule: jest.fn(async () => ({ ok: true })), rescheduleSeries: jest.fn() };
    const preAssignedStop = makeStop({
      id: 'svc-reassigned', technician_id: 'tech-matt', scheduled_date: '2026-12-01', window_start: '08:00:00', window_end: '09:00:00',
      is_recurring: true, recurring_pattern: 'quarterly', service_type: 'Lawn Care Service',
    });
    const staleRes = await RainOutBatch.commitBatchRainOut({
      date: '2026-12-01',
      block: 'morning',
      reasonCode: 'weather_rain',
      batchKey: 'batch-stale-src',
      moves: [{ serviceId: 'svc-reassigned', target: { date: '2026-12-02', window: { start: '10:00', end: '11:00' }, technicianId: 'tech-matt', sourceTechnicianId: 'tech-adam', approvedScope: 'one_visit' } }],
      notifyCustomer: false,
      now: MID_MORNING_ET,
      conn: makeFakeConn(),
      deps: { rebooker: rebookMock, loadDayStops: async () => [preAssignedStop], loadGroupMembers: async () => [], loadReminderOffIds: async () => new Set() },
    });
    expect(staleRes.results[0]).toMatchObject({ id: 'svc-reassigned', ok: false, reason: 'SLOT_TAKEN' });
    expect(staleRes.failedCount).toBe(1);
    expect(rebookMock.rescheduleSeries).not.toHaveBeenCalled();
    expect(rebookMock.reschedule).not.toHaveBeenCalled();

    const scopedSingleRes = await RainOutBatch.commitBatchRainOut({
      date: '2026-12-01',
      block: 'morning',
      reasonCode: 'weather_rain',
      batchKey: 'batch-scope-single',
      moves: [{ serviceId: 'svc-reassigned', target: { date: '2026-12-02', window: { start: '10:00', end: '11:00' }, technicianId: 'tech-matt', approvedScope: 'one_visit' } }],
      notifyCustomer: false,
      now: MID_MORNING_ET,
      conn: makeFakeConn(),
      deps: { rebooker: rebookMock, syncRescheduleReminder: async () => true, loadDayStops: async () => [preAssignedStop], loadGroupMembers: async () => [], loadReminderOffIds: async () => new Set() },
    });
    expect(scopedSingleRes.results[0]).toMatchObject({ id: 'svc-reassigned', ok: true, shiftedSeries: false });
    expect(rebookMock.rescheduleSeries).not.toHaveBeenCalled();
    const { moveGuard, memberGuard } = rebookMock.reschedule.mock.calls[0][5];

    // Verify moveGuard rejects mowing-day conflict inside trx & capability check runs via memberGuard
    const prevJobChecks = process.env.GATE_TECH_JOB_TYPE_CHECKS;
    process.env.GATE_TECH_JOB_TYPE_CHECKS = 'true';
    try {
      const guardTrx = (tbl) => {
        const rowsMap = {
          technicians: [{ id: 'tech-matt', name: 'Matt', role: 'technician', employment_status: 'active', field_dispatchable: true, active: true, work_days: null }],
          technician_absences: [],
          technician_shifts: [],
          scheduled_services: [preAssignedStop],
          scheduled_service_addons: [],
          technician_capabilities: [{ technician_id: 'tech-matt', service_category: 'lawn', active: true, capability_level: 'qualified' }],
          property_preferences: [{ customer_id: 'cust-1', mowing_days: ['Wed'], preferred_day: null }],
        };
        const r = rowsMap[tbl] || [];
        const q = { where: () => q, whereIn: () => q, whereNull: () => q, orWhereIn: () => q, forShare: () => q, select: async () => r, first: async () => r[0] || null };
        return q;
      };
      guardTrx.isTransaction = true;
      await expect(moveGuard({ trx: guardTrx, technicianId: 'tech-matt', service: preAssignedStop }))
        .rejects.toMatchObject({ code: 'RAIN_OUT_MOWING_DAY_BLOCKED', statusCode: 409 });
      await expect(memberGuard({ trx: guardTrx, members: [{ id: preAssignedStop.id, customer_id: 'cust-1' }] }))
        .rejects.toMatchObject({ code: 'RAIN_OUT_MOWING_DAY_BLOCKED', statusCode: 409 });
    } finally {
      if (prevJobChecks === undefined) delete process.env.GATE_TECH_JOB_TYPE_CHECKS;
      else process.env.GATE_TECH_JOB_TYPE_CHECKS = prevJobChecks;
    }

    // 5) Unreadable add-ons hold affected outdoor/unknown-dry stops in callList with reason addons_unreadable
    delete process.env.GATE_TECH_JOB_TYPE_CHECKS;
    const ungroupedAddonErr = await RainOutBatch.previewBatchRainOut({
      date: '2026-12-01',
      block: 'morning',
      now: EARLY_MORNING_ET,
      conn: makeFakeConn(),
      deps: baseWeatherDeps({
        loadDayStops: async () => [makeStop({ id: 'svc-addon-err', technician_id: 'tech-1', service_type: 'Quarterly Pest Control Service', scheduled_date: '2026-12-01', window_start: '08:00:00', window_end: '09:00:00' })],
        loadStopAddons: async () => { throw new Error('addons table timeout'); },
        hourlyRain: async () => makeHourly({ '2026-12-01T08': 80 }),
      }),
    });
    expect(ungroupedAddonErr.keptIndoor).toHaveLength(0);
    expect(ungroupedAddonErr.movable).toHaveLength(0);
    expect(ungroupedAddonErr.callList[0]).toMatchObject({ serviceId: 'svc-addon-err', reason: 'addons_unreadable' });

    // 6) Grouped cross-tech occupancy matches tech-blind commit & memberGuard checks derived sibling hours
    const prevMultiTech = process.env.GATE_MULTI_TECH_CONFIRM;
    const prevWorkDays = process.env.GATE_TECH_WORK_DAYS;
    process.env.GATE_MULTI_TECH_CONFIRM = 'true';
    process.env.GATE_TECH_WORK_DAYS = 'true';
    try {
      const groupedPreview = await RainOutBatch.previewBatchRainOut({
        date: '2026-12-01',
        block: 'morning',
        now: EARLY_MORNING_ET,
        conn: makeFakeConn(),
        deps: baseWeatherDeps({
          loadDayStops: async () => [
            makeStop({ id: 'svc-g1', visit_id: 'vis-g', technician_id: 'tech-adam', scheduled_date: '2026-12-01', window_start: '08:00:00', window_end: '09:00:00' }),
            makeStop({ id: 'svc-g2', visit_id: 'vis-g', technician_id: 'tech-adam', scheduled_date: '2026-12-01', window_start: '09:00:00', window_end: '10:00:00' }),
          ],
          loadAssignableTechs: async () => [
            { id: 'tech-adam', name: 'Adam', work_days: [3, 4, 5, 6, 0] }, // off Tue Dec 1 & blocked after -> crosses to Matt
            { id: 'tech-matt', name: 'Matt', work_days: null },
          ],
          hourlyRain: async () => makeHourly({ '2026-12-01T08': 80 }),
          rainOut: {
            loadOccupancy: async () => ({ rows: [], byDate: {} }),
            conflictsForTarget: (occ, id, d, win, opts) => {
              // Tech-blind grouped cross-tech move to Matt must pass technicianId: null even when GATE_MULTI_TECH_CONFIRM is true
              expect(opts.technicianId).toBeNull();
              return d === '2026-12-01' && win.start === '13:00' ? [{ id: 'other-tech-clash' }] : [];
            },
            customerPickOffer: async () => ({ available: false, unavailableReason: 'grouped_stop' }),
            MOVABLE_STATUSES: RainOut.MOVABLE_STATUSES,
          },
        }),
      });
      expect(groupedPreview.movable[0].target).toMatchObject({ technicianId: 'tech-matt', date: '2026-12-01', window: { start: '14:00' } });
    } finally {
      if (prevMultiTech === undefined) delete process.env.GATE_MULTI_TECH_CONFIRM;
      else process.env.GATE_MULTI_TECH_CONFIRM = prevMultiTech;
      if (prevWorkDays === undefined) delete process.env.GATE_TECH_WORK_DAYS;
      else process.env.GATE_TECH_WORK_DAYS = prevWorkDays;
    }

    // memberGuard rejects if second sibling's derived window extends past shift end
    const prevShiftGate = process.env.GATE_TECH_SHIFT_HOURS;
    process.env.GATE_TECH_SHIFT_HOURS = 'true';
    try {
      await expect(memberGuard({
        trx: (tbl) => {
          const rowsMap = {
            technicians: [{ id: 'tech-matt', name: 'Matt', role: 'technician', employment_status: 'active', field_dispatchable: true, active: true, work_days: null, shift_start: '08:00:00', shift_end: '15:00:00' }],
            technician_absences: [],
            scheduled_services: [
              makeStop({ id: 'svc-m1', customer_id: 'cust-pest', service_type: 'Quarterly Pest Control Service' }),
              makeStop({ id: 'svc-m2', customer_id: 'cust-pest', service_type: 'Quarterly Pest Control Service' }),
            ],
            scheduled_service_addons: [],
            technician_capabilities: [],
          };
          const r = rowsMap[tbl] || [];
          const q = { where: () => q, whereIn: () => q, whereNull: () => q, whereNotNull: () => q, orWhereIn: () => q, forShare: () => q, select: async () => r, first: async () => r[0] || null };
          return q;
        },
        members: [{ id: 'svc-m1' }, { id: 'svc-m2' }],
        targets: [
          { id: 'svc-m1', window: '10:00-11:00' },
          { id: 'svc-m2', window: '14:30-15:30' },
        ],
      })).rejects.toMatchObject({ code: 'TECH_NOT_ASSIGNABLE', outsideShift: true });
    } finally {
      if (prevShiftGate === undefined) delete process.env.GATE_TECH_SHIFT_HOURS;
      else process.env.GATE_TECH_SHIFT_HOURS = prevShiftGate;
    }

    // 7) Shared forecast deadline fails closed & stops dequeuing later uncached points cleanly
    let fetchedSecond = false;
    const deadlinePreview = await RainOutBatch.previewBatchRainOut({
      date: '2026-12-01',
      block: 'morning',
      now: EARLY_MORNING_ET,
      conn: makeFakeConn(),
      deps: baseWeatherDeps({
        forecastDeadlineMs: 40,
        loadDayStops: async () => [
          ...Array.from({ length: 5 }, (_, i) => makeStop({
            id: `svc-slow-${i}`, technician_id: 'tech-1', scheduled_date: '2026-12-01',
            window_start: '08:00:00', window_end: '09:00:00',
            lat: 27.1 + i * 0.1, lng: -82.4, customer_latitude: 27.1 + i * 0.1, customer_longitude: -82.4,
          })),
        ],
        hourlyRain: (lat) => {
          if (lat > 27.45) fetchedSecond = true;
          return new Promise(() => {});
        },
      }),
    });
    await new Promise((r) => setTimeout(r, 60));
    expect(fetchedSecond).toBe(false);
    expect(deadlinePreview.movable).toHaveLength(0);
    expect(deadlinePreview.callList[0]).toMatchObject({ serviceId: 'svc-slow-0', reason: 'forecast_unknown' });

    // 8) Pest stop with a Lawn Care add-on blocks mowing day in BOTH preview and commit transaction guards
    const pestAddonLawnPreview = await RainOutBatch.previewBatchRainOut({
      date: '2026-12-01',
      block: 'morning',
      now: EARLY_MORNING_ET,
      conn: makeFakeConn(),
      deps: baseWeatherDeps({
        loadDayStops: async () => [makeStop({ id: 'svc-pest-lawn-addon', technician_id: 'tech-1', service_type: 'Quarterly Pest Control Service', scheduled_date: '2026-12-01', window_start: '08:00:00', window_end: '09:00:00' })],
        loadStopAddons: async () => [{ scheduled_service_id: 'svc-pest-lawn-addon', service_name: 'Lawn Care Service', service_key_snapshot: 'lawn_care' }],
        loadMowingPrefs: async () => [{ customer_id: 'cust-1', mowing_days: ['Wed'], preferred_day: null }],
        hourlyRain: async () => makeHourly({ '2026-12-01T08': 80 }),
      }),
    });
    // Cannot move same-day afternoon Dec 1 (day before Wed Dec 2 mowing) or Dec 2 (Wed mowing) -> lands Thu Dec 3
    expect(pestAddonLawnPreview.movable[0].target.date).toBe('2026-12-03');

    // 9) Ungrouped moveGuard enforces atomic DB sourceTechnicianId pin, sibling destination window vs alignMember window, and series nextVisit mowing block
    const ungroupedMove = await RainOutBatch.commitBatchRainOut({
      date: '2026-12-01',
      block: 'morning',
      reasonCode: 'weather_rain',
      batchKey: 'batch-ungrouped-pin',
      moves: [{ serviceId: 'svc-reassigned', target: { date: '2026-12-02', window: { start: '10:00', end: '11:00' }, technicianId: 'tech-adam', sourceTechnicianId: 'tech-matt', approvedScope: 'one_visit' } }],
      notifyCustomer: false,
      now: MID_MORNING_ET,
      conn: makeFakeConn(),
      deps: { rebooker: rebookMock, syncRescheduleReminder: async () => true, loadDayStops: async () => [preAssignedStop], loadGroupMembers: async () => [], loadReminderOffIds: async () => new Set() },
    });
    expect(ungroupedMove.results[0].ok).toBe(true);
    const uGuard = rebookMock.reschedule.mock.calls[1][5].moveGuard;
    const stalePinTrx = (tbl) => {
      const r = tbl === 'scheduled_services' ? [{ ...preAssignedStop, technician_id: 'tech-other' }] : [];
      const q = { where: () => q, whereIn: () => q, whereNot: () => q, whereRaw: () => q, forShare: () => q, select: async () => r, first: async () => r[0] || null };
      return q;
    };
    await expect(uGuard({ trx: stalePinTrx, technicianId: 'tech-adam', service: preAssignedStop }))
      .rejects.toMatchObject({ code: 'SLOT_TAKEN' });

    // Series nextVisit landing on customer mowing day refuses before writing occurrences
    const seriesTrx = (tbl) => {
      const rowsMap = {
        scheduled_services: [preAssignedStop],
        technicians: [{ id: 'tech-matt', name: 'Matt', role: 'technician', employment_status: 'active', field_dispatchable: true, active: true, work_days: null }],
        technician_absences: [],
        scheduled_service_addons: [],
        technician_capabilities: [],
        property_preferences: [{ customer_id: 'cust-1', mowing_days: ['Thu'], preferred_day: null }],
      };
      const r = rowsMap[tbl] || [];
      const q = { where: () => q, whereIn: () => q, whereNot: () => q, whereNull: () => q, whereNotNull: () => q, whereRaw: () => q, orWhereIn: () => q, forShare: () => q, select: async () => r, first: async () => r[0] || null };
      return q;
    };
    seriesTrx.isTransaction = true;
    // Anchor moves cleanly to Tue Dec 2 (Thu mowing blocks Wed Dec 3 / Thu Dec 4), but nextVisit lands Wed Dec 9 (day before Thu mowing) -> rejected!
    await expect(moveGuard({
      trx: seriesTrx,
      technicianId: 'tech-matt',
      service: preAssignedStop,
      nextVisit: { id: 'svc-fut-1', currentDate: '2026-12-08', newDate: '2026-12-09' },
    })).rejects.toMatchObject({ code: 'RAIN_OUT_MOWING_DAY_BLOCKED' });

    // 10) Duration extension (90-min job in 14:00-15:00), strict series 422 stop, and previewSeriesMove follower + anchor hours
    const prevShift = process.env.GATE_TECH_SHIFT_HOURS;
    const prevJobCheck = process.env.GATE_TECH_JOB_TYPE_CHECKS;
    process.env.GATE_TECH_SHIFT_HOURS = 'true';
    process.env.GATE_TECH_JOB_TYPE_CHECKS = 'true';
    try {
      const longJob = makeStop({
        id: 'svc-long-90', technician_id: 'tech-short', service_type: 'Quarterly Pest Control Service',
        scheduled_date: '2026-12-01', window_start: '08:00:00', window_end: '09:00:00', estimated_duration_minutes: 90,
      });
      const previewLong = await RainOutBatch.previewBatchRainOut({
        date: '2026-12-01',
        block: 'morning',
        now: EARLY_MORNING_ET,
        conn: makeFakeConn(),
        deps: baseWeatherDeps({
          loadDayStops: async () => [longJob],
          loadTechShifts: async () => () => ({ startMin: 8 * 60, endMin: 15 * 60, source: 'roster' }),
          loadAssignableTechs: async () => [{
            id: 'tech-short', name: 'ShortShift', role: 'technician', employment_status: 'active',
            field_dispatchable: true, active: true, work_days: null, shift_start: '08:00:00', shift_end: '15:00:00',
          }],
          hourlyRain: async () => makeHourly({ '2026-12-01T08': 80 }),
          rainOut: {
            loadOccupancy: async () => ({ rows: [], byDate: {} }),
            conflictsForTarget: (occ, id, d, win) => (d === '2026-12-01' && win.start < '14:00' ? [{ id: 'busy-1300' }] : []),
            customerPickOffer: async () => ({ available: false }),
            MOVABLE_STATUSES: RainOut.MOVABLE_STATUSES,
          },
        }),
      });
      // 13:00 busy, 14:00 + 90m = 15:30 exceeds 15:00 shift end -> cannot land at 14:00 on 2026-12-01
      expect(previewLong.movable[0].target.date).toBe('2026-12-02');

      // Series 422 TECH_NOT_ASSIGNABLE stays fatal (no single fallback) & previewSeriesMove forwards expectOccurrences
      const seriesOccurrences = [
        { id: 'svc-series-anchor', to_date: '2026-12-02', to_start: '14:30:00', to_end: '15:30:00' },
        { id: 'svc-series-fol', to_date: '2026-12-16', to_start: '10:00:00', to_end: '11:00:00' },
      ];
      const seriesRebooker = {
        previewSeriesMove: jest.fn(async () => ({ collective: true, occurrences: seriesOccurrences })),
        rescheduleSeries: jest.fn(async () => {
          throw Object.assign(new Error('Outside shift'), { statusCode: 422, code: 'TECH_NOT_ASSIGNABLE', outsideShift: true });
        }),
        reschedule: jest.fn(async () => ({ ok: true })),
      };
      const seriesJob = makeStop({
        id: 'svc-series-anchor', is_recurring: true, recurring_pattern: 'quarterly', technician_id: 'tech-matt',
        scheduled_date: '2026-12-01', window_start: '09:00:00', window_end: '10:00:00',
      });
      const seriesCommit = await RainOutBatch.commitBatchRainOut({
        date: '2026-12-01',
        block: 'morning',
        reasonCode: 'weather_rain',
        batchKey: 'batch-series-strict-422',
        moves: [{ serviceId: 'svc-series-anchor', target: { date: '2026-12-02', window: { start: '14:30', end: '15:30' } } }],
        notifyCustomer: false,
        now: MID_MORNING_ET,
        conn: makeFakeConn(),
        deps: { rebooker: seriesRebooker, syncRescheduleReminder: async () => true, loadDayStops: async () => [seriesJob], loadGroupMembers: async () => [], loadReminderOffIds: async () => new Set() },
      });
      expect(seriesRebooker.previewSeriesMove).toHaveBeenCalledTimes(1);
      expect(seriesRebooker.rescheduleSeries.mock.calls[0][5].expectOccurrences).toEqual(seriesOccurrences);
      expect(seriesRebooker.reschedule).not.toHaveBeenCalled();
      expect(seriesCommit.results[0]).toMatchObject({ ok: false, reason: 'TECH_NOT_ASSIGNABLE' });

      // moveGuard checks anchor newWindow when destination is omitted AND validates only previewSeriesMove follower's OWN tech
      const sGuard = seriesRebooker.rescheduleSeries.mock.calls[0][5].moveGuard;
      const makeSeriesGuardTrx = (techRows, serviceRows) => {
        const rowsMap = {
          scheduled_services: serviceRows,
          technicians: techRows,
          technician_absences: [],
          scheduled_service_addons: [],
          technician_capabilities: [],
          property_preferences: [],
        };
        const fn = (tbl) => {
          const rows = rowsMap[tbl] || [];
          let filtered = rows;
          const q = {
            where: (cond) => {
              if (cond && typeof cond === 'object' && cond.id != null) {
                filtered = rows.filter((r) => String(r.id) === String(cond.id));
              }
              return q;
            },
            whereIn: (col, vals) => {
              if (col === 'id' && Array.isArray(vals)) {
                const set = new Set(vals.map(String));
                filtered = rows.filter((r) => set.has(String(r.id)));
              }
              return q;
            },
            whereNot: () => q,
            whereNull: () => q,
            whereNotNull: () => q,
            whereRaw: () => q,
            orWhereIn: () => q,
            forShare: () => q,
            select: async () => filtered,
            first: async () => filtered[0] || null,
          };
          return q;
        };
        return fn;
      };
      // Anchor moved from 09:00 to 14:30-15:30 on a tech ending 15:00 -> rejected on anchor's newWindow
      await expect(sGuard({
        trx: makeSeriesGuardTrx([{ id: 'tech-matt', role: 'technician', employment_status: 'active', field_dispatchable: true, active: true, shift_start: '08:00:00', shift_end: '15:00:00' }], [seriesJob]),
        technicianId: 'tech-matt',
        service: seriesJob,
        nextVisit: { id: 'svc-series-fol', currentDate: '2026-12-15', newDate: '2026-12-16' },
      })).rejects.toMatchObject({ code: 'TECH_NOT_ASSIGNABLE', outsideShift: true });

      // Anchor fits 08:00-17:00, unassigned follower (technician_id: null) is NOT rejected against anchor's tech-matt shift/capability
      await expect(sGuard({
        trx: makeSeriesGuardTrx(
          [{ id: 'tech-matt', role: 'technician', employment_status: 'active', field_dispatchable: true, active: true, shift_start: '08:00:00', shift_end: '17:00:00' }],
          [seriesJob, { ...makeStop({ id: 'svc-series-fol', scheduled_date: '2026-12-15', window_start: '10:00:00', window_end: '11:00:00' }), technician_id: null }],
        ),
        technicianId: 'tech-matt',
        service: seriesJob,
        nextVisit: { id: 'svc-series-fol', currentDate: '2026-12-15', newDate: '2026-12-16' },
      })).resolves.toBeUndefined();

      // Follower with its own distinct tech ('tech-other') checks tech-other's 10:30 shift end against occ 10:00-11:00
      const distinctFollowerTrx = makeSeriesGuardTrx(
        [
          { id: 'tech-other', role: 'technician', employment_status: 'active', field_dispatchable: true, active: true, shift_start: '08:00:00', shift_end: '10:30:00' },
          { id: 'tech-matt', role: 'technician', employment_status: 'active', field_dispatchable: true, active: true, shift_start: '08:00:00', shift_end: '17:00:00' },
        ],
        [seriesJob, makeStop({ id: 'svc-series-fol', technician_id: 'tech-other', scheduled_date: '2026-12-15', window_start: '10:00:00', window_end: '11:00:00' })],
      );
      await expect(sGuard({
        trx: distinctFollowerTrx,
        technicianId: 'tech-matt',
        service: seriesJob,
        nextVisit: { id: 'svc-series-fol', currentDate: '2026-12-15', newDate: '2026-12-16' },
      })).rejects.toMatchObject({ code: 'TECH_NOT_ASSIGNABLE', outsideShift: true });

      // Long 90m moveGuard checks 14:00 + 90m = 15:30 against 15:00 shift end on single move
      const singleGuardTrx = makeSeriesGuardTrx(
        [{ id: 'tech-short', role: 'technician', employment_status: 'active', field_dispatchable: true, active: true, shift_start: '08:00:00', shift_end: '15:00:00' }],
        [longJob],
      );
      const longGuardRebooker = { reschedule: jest.fn(async () => ({ ok: true })), rescheduleSeries: jest.fn() };
      const longGuardCommit = await RainOutBatch.commitBatchRainOut({
        date: '2026-12-01',
        block: 'morning',
        reasonCode: 'weather_rain',
        batchKey: 'batch-long-90-guard',
        moves: [{ serviceId: 'svc-long-90', target: { date: '2026-12-02', window: { start: '14:00', end: '15:00' } } }],
        notifyCustomer: false,
        now: MID_MORNING_ET,
        conn: makeFakeConn(),
        deps: {
          rebooker: longGuardRebooker,
          syncRescheduleReminder: async () => true,
          loadDayStops: async () => [longJob],
          loadGroupMembers: async () => [],
          loadReminderOffIds: async () => new Set(),
        },
      });
      expect(longGuardCommit.results[0].ok).toBe(true);
      const longMoveGuard = longGuardRebooker.reschedule.mock.calls[0][5].moveGuard;
      await expect(longMoveGuard({
        trx: singleGuardTrx,
        technicianId: 'tech-short',
        service: longJob,
        destination: { date: '2026-12-02', windowStart: '14:00:00' },
      })).rejects.toMatchObject({ code: 'TECH_NOT_ASSIGNABLE', outsideShift: true });

      // 11) Carried grouped partner on a future series occurrence refuses mowing-day collision
      const prevWorkDays2 = process.env.GATE_TECH_WORK_DAYS;
      process.env.GATE_TECH_WORK_DAYS = 'true';
      let carriedGuard;
      try {
        const carriedRebooker = {
          previewSeriesMove: jest.fn(async (_id, _d, _w, opts) => ({
            collective: true,
            occurrences: opts?.conn?._mode === 'windowless'
              ? [{ id: 'svc-series-anchor', to_date: '2026-12-02', to_start: '09:00:00', to_end: '10:00:00' }, { id: 'svc-series-fol', to_date: '2026-12-16', to_start: null, to_end: null }]
              : seriesOccurrences,
          })),
          rescheduleSeries: jest.fn(async () => ({ rescheduledOccurrences: seriesOccurrences })),
          reschedule: jest.fn(async () => ({ ok: true })),
        };
        await RainOutBatch.commitBatchRainOut({
          date: '2026-12-01',
          block: 'morning',
          reasonCode: 'weather_rain',
          batchKey: 'batch-carried-partner',
          moves: [{ serviceId: 'svc-series-anchor', target: { date: '2026-12-02', window: { start: '09:00', end: '10:00' } } }],
          notifyCustomer: false,
          now: MID_MORNING_ET,
          conn: makeFakeConn(),
          deps: { rebooker: carriedRebooker, syncRescheduleReminder: async () => true, loadDayStops: async () => [seriesJob], loadGroupMembers: async () => [], loadReminderOffIds: async () => new Set() },
        });
        carriedGuard = carriedRebooker.rescheduleSeries.mock.calls[0][5].moveGuard;
        const makePartnerTrx = ({ mode = 'carried', folTechWorkDays = null, mowingDaysList = ['Wed'] } = {}) => {
          const rowsMap = {
            scheduled_services: [
              seriesJob,
              makeStop({ id: 'svc-series-fol', visit_id: mode === 'carried' ? 'vis-fut' : null, technician_id: 'tech-matt', scheduled_date: '2026-12-15', window_start: '10:00:00', window_end: '11:00:00' }),
              ...(mode === 'carried' ? [makeStop({ id: 'svc-fut-lawn', visit_id: 'vis-fut', service_type: 'Lawn Care Service', technician_id: 'tech-matt', scheduled_date: '2026-12-15', window_start: '11:00:00', window_end: '12:00:00' })] : []),
            ],
            technicians: [{ id: 'tech-matt', role: 'technician', employment_status: 'active', field_dispatchable: true, active: true, work_days: folTechWorkDays, shift_start: '08:00:00', shift_end: '17:00:00' }],
            technician_absences: [],
            scheduled_service_addons: [],
            technician_capabilities: [],
            property_preferences: [{ customer_id: 'cust-1', mowing_days: mowingDaysList, preferred_day: null }],
          };
          const fn = (tbl) => {
            const rows = rowsMap[tbl] || [];
            let filtered = rows;
            const q = {
              where: (cond) => { if (cond?.id != null) filtered = rows.filter((r) => String(r.id) === String(cond.id)); return q; },
              whereIn: (col, vals) => {
                if ((col === 'id' || col === 'visit_id') && Array.isArray(vals)) {
                  const set = new Set(vals.map(String));
                  filtered = rows.filter((r) => set.has(String(r[col])));
                }
                return q;
              },
              whereNot: () => q, whereNull: () => q, whereNotNull: () => q, whereRaw: () => q, orWhereIn: () => q, forShare: () => q,
              select: async () => filtered,
              first: async () => filtered[0] || null,
            };
            return q;
          };
          fn._mode = mode;
          return fn;
        };
        await expect(carriedGuard({
          trx: makePartnerTrx({ mode: 'carried', mowingDaysList: ['Wed'] }),
          technicianId: 'tech-matt',
          service: seriesJob,
          nextVisit: { id: 'svc-series-fol', currentDate: '2026-12-15', newDate: '2026-12-16' },
        })).rejects.toMatchObject({ code: 'RAIN_OUT_MOWING_DAY_BLOCKED' });

        // Windowless assigned follower still checks workDays for occDate (2026-12-16 is Wed=3; [1,2] rejects off-day)
        await expect(carriedGuard({
          trx: makePartnerTrx({ mode: 'windowless', folTechWorkDays: [1, 2], mowingDaysList: [] }),
          technicianId: 'tech-matt',
          service: seriesJob,
          nextVisit: { id: 'svc-series-fol', currentDate: '2026-12-15', newDate: '2026-12-16' },
        })).rejects.toMatchObject({ code: 'TECH_NOT_ASSIGNABLE', statusCode: 422 });
      } finally {
        if (prevWorkDays2 === undefined) delete process.env.GATE_TECH_WORK_DAYS;
        else process.env.GATE_TECH_WORK_DAYS = prevWorkDays2;
      }

      // 12) Crashed grouped cross-tech resumeInProgressStop refuses completion SMS when sibling stayed on old tech
      const crashedConn = makeFakeConn();
      const crashedClaimKey = RainOutBatch.stopClaimKey('batch-grp-crash', 'svc-g-anchor');
      crashedConn._settings.set(crashedClaimKey, JSON.stringify({
        state: 'in_progress',
        batchKey: 'batch-grp-crash',
        serviceId: 'svc-g-anchor',
        leaseToken: 'dead-worker-grp',
        leaseExpiresAt: new Date(MID_MORNING_ET.getTime() - 10_000).toISOString(),
        at: new Date(MID_MORNING_ET.getTime() - 120_000).toISOString(),
      }));
      const crashedAnchor = makeStop({
        id: 'svc-g-anchor', visit_id: 'vis-crash', technician_id: 'tech-matt',
        scheduled_date: '2026-12-02', window_start: '10:00:00', window_end: '11:00:00',
      });
      const crashedSibling = makeStop({
        id: 'svc-g-sib', visit_id: 'vis-crash', technician_id: 'tech-adam',
        scheduled_date: '2026-12-02', window_start: '11:00:00', window_end: '12:00:00',
      });
      const sendSmsCrashMock = jest.fn(async () => ({ sent: true }));
      const crashedRes = await RainOutBatch.commitBatchRainOut({
        date: '2026-12-01',
        block: 'morning',
        reasonCode: 'weather_rain',
        batchKey: 'batch-grp-crash',
        moves: [{ serviceId: 'svc-g-anchor', target: { date: '2026-12-02', window: { start: '10:00', end: '11:00' }, technicianId: 'tech-matt' } }],
        notifyCustomer: true,
        now: MID_MORNING_ET,
        conn: crashedConn,
        deps: {
          rebooker: { reschedule: jest.fn(), rescheduleSeries: jest.fn() },
          rainOut: { sendMovedSms: sendSmsCrashMock, MOVABLE_STATUSES: RainOut.MOVABLE_STATUSES },
          loadDayStops: async () => [],
          loadStopById: async () => crashedAnchor,
          loadGroupMembers: async () => [crashedAnchor, crashedSibling],
          loadReminderOffIds: async () => new Set(),
        },
      });
      expect(sendSmsCrashMock).not.toHaveBeenCalled();
      expect(crashedRes.results[0]).toMatchObject({ id: 'svc-g-anchor', ok: false, incompleteGroupRecovery: true, reason: 'visit_move_incomplete' });

      // Transient lookup error during grouped recovery preserves the claim (does not delete/drop notice)
      const recheckFailConn = makeFakeConn();
      const recheckKey = RainOutBatch.stopClaimKey('batch-grp-recheck', 'svc-g-anchor');
      recheckFailConn._settings.set(recheckKey, JSON.stringify({
        state: 'in_progress',
        batchKey: 'batch-grp-recheck',
        serviceId: 'svc-g-anchor',
        leaseToken: 'dead-worker-grp2',
        leaseExpiresAt: new Date(MID_MORNING_ET.getTime() - 10_000).toISOString(),
        at: new Date(MID_MORNING_ET.getTime() - 120_000).toISOString(),
        plannedMembers: [{ id: 'svc-g-anchor', offsetMin: 0 }, { id: 'svc-g-sib', offsetMin: 60 }],
      }));
      const recheckFailRes = await RainOutBatch.commitBatchRainOut({
        date: '2026-12-01',
        block: 'morning',
        reasonCode: 'weather_rain',
        batchKey: 'batch-grp-recheck',
        moves: [{ serviceId: 'svc-g-anchor', target: { date: '2026-12-02', window: { start: '10:00', end: '11:00' }, technicianId: 'tech-matt' } }],
        notifyCustomer: true,
        now: MID_MORNING_ET,
        conn: recheckFailConn,
        deps: {
          rebooker: { reschedule: jest.fn(), rescheduleSeries: jest.fn() },
          rainOut: { sendMovedSms: sendSmsCrashMock, MOVABLE_STATUSES: RainOut.MOVABLE_STATUSES },
          loadDayStops: async () => [],
          loadStopById: async () => crashedAnchor,
          loadGroupMembers: async () => { throw new Error('db connection reset'); },
          loadReminderOffIds: async () => new Set(),
        },
      });
      expect(sendSmsCrashMock).not.toHaveBeenCalled();
      expect(recheckFailRes.results[0]).toMatchObject({ id: 'svc-g-anchor', ok: false, retryable: true, reason: 'group_recheck_failed' });
      expect(recheckFailConn._settings.get(recheckKey)).toBeDefined();

      // Detached sibling missing from loadGroupMembers is still caught by plannedMembers
      const detachedConn = makeFakeConn();
      const detachedKey = RainOutBatch.stopClaimKey('batch-grp-detached', 'svc-g-anchor');
      detachedConn._settings.set(detachedKey, JSON.stringify({
        state: 'in_progress',
        batchKey: 'batch-grp-detached',
        serviceId: 'svc-g-anchor',
        leaseToken: 'dead-worker-grp3',
        leaseExpiresAt: new Date(MID_MORNING_ET.getTime() - 10_000).toISOString(),
        at: new Date(MID_MORNING_ET.getTime() - 120_000).toISOString(),
        plannedMembers: [{ id: 'svc-g-anchor', offsetMin: 0 }, { id: 'svc-g-detached', offsetMin: 60 }],
      }));
      const detachedRes = await RainOutBatch.commitBatchRainOut({
        date: '2026-12-01',
        block: 'morning',
        reasonCode: 'weather_rain',
        batchKey: 'batch-grp-detached',
        moves: [{ serviceId: 'svc-g-anchor', target: { date: '2026-12-02', window: { start: '10:00', end: '11:00' }, technicianId: 'tech-matt' } }],
        notifyCustomer: true,
        now: MID_MORNING_ET,
        conn: detachedConn,
        deps: {
          rebooker: { reschedule: jest.fn(), rescheduleSeries: jest.fn() },
          rainOut: { sendMovedSms: sendSmsCrashMock, MOVABLE_STATUSES: RainOut.MOVABLE_STATUSES },
          loadDayStops: async () => [],
          loadStopById: async (_conn, stopId) => (stopId === 'svc-g-detached'
            ? makeStop({ id: 'svc-g-detached', visit_id: null, technician_id: 'tech-adam', scheduled_date: '2026-12-01', window_start: '09:00:00' })
            : crashedAnchor),
          loadGroupMembers: async () => [crashedAnchor],
          loadReminderOffIds: async () => new Set(),
        },
      });
      expect(detachedRes.results[0]).toMatchObject({ id: 'svc-g-anchor', ok: false, incompleteGroupRecovery: true, reason: 'visit_move_incomplete' });

      // 13) Anchor's own visit_id partner with NULL status is retained by reloadServiceForGuard & blocks mowing day
      const anchorWithPartner = makeStop({
        id: 'svc-series-anchor', visit_id: 'vis-anchor', is_recurring: true, recurring_pattern: 'quarterly',
        technician_id: 'tech-matt', scheduled_date: '2026-12-01', window_start: '09:00:00', window_end: '10:00:00',
      });
      await expect(carriedGuard({
        trx: (tbl) => {
          const nullStatusPartner = { ...makeStop({ id: 'svc-anch-lawn', visit_id: 'vis-anchor', service_type: 'Lawn Care Service', technician_id: 'tech-matt', scheduled_date: '2026-12-01', window_start: '10:00:00', window_end: '11:00:00' }), status: null };
          const rowsMap = {
            scheduled_services: [anchorWithPartner, nullStatusPartner],
            technicians: [{ id: 'tech-matt', role: 'technician', employment_status: 'active', field_dispatchable: true, active: true, shift_start: '08:00:00', shift_end: '17:00:00' }],
            technician_absences: [],
            scheduled_service_addons: [],
            technician_capabilities: [],
            property_preferences: [{ customer_id: 'cust-1', mowing_days: ['Wed'], preferred_day: null }],
          };
          const rows = rowsMap[tbl] || [];
          let filtered = rows;
          const q = {
            where: (cond) => { if (cond?.id != null) filtered = rows.filter((r) => String(r.id) === String(cond.id)); return q; },
            whereIn: (col, vals) => {
              if ((col === 'id' || col === 'visit_id') && Array.isArray(vals)) {
                const set = new Set(vals.map(String));
                filtered = rows.filter((r) => set.has(String(r[col])));
              }
              return q;
            },
            whereNot: () => q, whereNull: () => q, whereNotNull: () => q, whereRaw: () => q, orWhereIn: () => q, forShare: () => q,
            select: async () => filtered,
            first: async () => filtered[0] || null,
          };
          return q;
        },
        technicianId: 'tech-matt',
        // Simulate caller passing a thin service row without visit_id so reloadServiceForGuard must restore visit_id!
        service: { id: 'svc-series-anchor', customer_id: 'cust-1', technician_id: 'tech-matt' },
        nextVisit: { id: 'svc-series-fol', currentDate: '2026-12-15', newDate: '2026-12-16' },
      })).rejects.toMatchObject({ code: 'RAIN_OUT_MOWING_DAY_BLOCKED' });

      // Transient previewSeriesMove failure returns SERIES_PREVIEW_FAILED without single fallback
      const prevErrRebooker = {
        previewSeriesMove: jest.fn(async () => { throw new Error('preview db timeout'); }),
        rescheduleSeries: jest.fn(),
        reschedule: jest.fn(),
      };
      const prevErrCommit = await RainOutBatch.commitBatchRainOut({
        date: '2026-12-01',
        block: 'morning',
        reasonCode: 'weather_rain',
        batchKey: 'batch-preview-err',
        moves: [{ serviceId: 'svc-series-anchor', target: { date: '2026-12-02', window: { start: '09:00', end: '10:00' } } }],
        notifyCustomer: false,
        now: MID_MORNING_ET,
        conn: makeFakeConn(),
        deps: { rebooker: prevErrRebooker, syncRescheduleReminder: async () => true, loadDayStops: async () => [seriesJob], loadGroupMembers: async () => [], loadReminderOffIds: async () => new Set() },
      });
      expect(prevErrRebooker.rescheduleSeries).not.toHaveBeenCalled();
      expect(prevErrRebooker.reschedule).not.toHaveBeenCalled();
      expect(prevErrCommit.results[0]).toMatchObject({ ok: false, reason: 'SERIES_PREVIEW_FAILED' });

      // Interrupted cross-tech future-date move (date/window moved, still on old tech-adam) marks claim incomplete (not alreadyMoved)
      const splitTechConn = makeFakeConn();
      const splitTechKey = RainOutBatch.stopClaimKey('batch-split-tech', 'svc-split-tech');
      splitTechConn._settings.set(splitTechKey, JSON.stringify({
        state: 'in_progress',
        batchKey: 'batch-split-tech',
        serviceId: 'svc-split-tech',
        leaseToken: 'dead-worker-split',
        leaseExpiresAt: new Date(MID_MORNING_ET.getTime() - 10_000).toISOString(),
        at: new Date(MID_MORNING_ET.getTime() - 120_000).toISOString(),
      }));
      const splitTechRes = await RainOutBatch.commitBatchRainOut({
        date: '2026-12-01',
        block: 'morning',
        reasonCode: 'weather_rain',
        batchKey: 'batch-split-tech',
        moves: [{ serviceId: 'svc-split-tech', target: { date: '2026-12-02', window: { start: '10:00', end: '11:00' }, technicianId: 'tech-matt' } }],
        notifyCustomer: true,
        now: MID_MORNING_ET,
        conn: splitTechConn,
        deps: {
          rebooker: { reschedule: jest.fn(), rescheduleSeries: jest.fn() },
          rainOut: { sendMovedSms: sendSmsCrashMock, MOVABLE_STATUSES: RainOut.MOVABLE_STATUSES },
          loadDayStops: async () => [],
          loadStopById: async () => makeStop({ id: 'svc-split-tech', visit_id: 'vis-split', technician_id: 'tech-adam', scheduled_date: '2026-12-02', window_start: '10:00:00' }),
          loadGroupMembers: async () => [],
          loadReminderOffIds: async () => new Set(),
        },
      });
      expect(splitTechRes.results[0]).toMatchObject({ id: 'svc-split-tech', ok: false, incompleteGroupRecovery: true, reason: 'visit_move_incomplete' });
      expect(JSON.parse(splitTechConn._settings.get(splitTechKey)).state).toBe('incomplete');
    } finally {
      if (prevShift === undefined) delete process.env.GATE_TECH_SHIFT_HOURS;
      else process.env.GATE_TECH_SHIFT_HOURS = prevShift;
      if (prevJobCheck === undefined) delete process.env.GATE_TECH_JOB_TYPE_CHECKS;
      else process.env.GATE_TECH_JOB_TYPE_CHECKS = prevJobCheck;
    }
  });
});

describe('linked jobs in the rain mover (owner 2026-12-30: linked jobs are one visit)', () => {
  const GATES = ['GATE_LINKED_VISITS_TOGETHER', 'GATE_LINKED_JOBS_ONE_INVOICE'];
  const before = GATES.map((gate) => process.env[gate]);
  beforeEach(() => GATES.forEach((gate) => { process.env[gate] = 'true'; }));
  afterAll(() => GATES.forEach((gate, i) => { if (before[i] === undefined) delete process.env[gate]; else process.env[gate] = before[i]; }));

  const pest = makeStop({ id: 'pest', is_recurring: false });
  const lawn = makeStop({ id: 'lawn', window_start: '09:00:00', window_end: '10:00:00', service_type: 'Lawn Care Service', is_recurring: false });
  const other = makeStop({ id: 'other', customer_id: 'cust-2', property_id: 'prop-2', window_start: '08:30:00', window_end: '09:30:00', is_recurring: false, lat: 27.5 });
  const wetMorning = { '2026-12-01T08': 80, '2026-12-01T09': 85, '2026-12-01T10': 75 };
  const hoursOf = (win) => Array.from({ length: Math.ceil(Number(win.end.slice(0, 2)) + Number(win.end.slice(3)) / 60) - Number(win.start.slice(0, 2)) }, (_, i) => `${String(Number(win.start.slice(0, 2)) + i).padStart(2, '0')}:00`);
  // Booked already: today only these hours are open; tomorrow is open all day.
  const todayOpenAt = (...open) => (_occ, _id, date, win) => (date === '2026-12-01' && !hoursOf(win).every((hour) => open.includes(hour)) ? [{ id: 'booked' }] : []);
  const placesOf = async ({ stops = [pest, lawn], linkedVisitIds = async () => new Map([['pest', 'lawn'], ['lawn', 'lawn'], ['other', null]]), conflicts = todayOpenAt('13:00'), hourly = makeHourly(wetMorning) } = {}) => {
    const preview = await RainOutBatch.previewBatchRainOut({
      date: '2026-12-01', block: 'morning', now: EARLY_MORNING_ET, conn: makeFakeConn(),
      deps: {
        rainOut: { loadOccupancy: async () => ({ byDate: {} }), conflictsForTarget: conflicts, customerPickOffer: async () => ({ available: false }) },
        loadDayStops: async () => stops, loadStopAddons: async () => [], loadReminderOffIds: async () => new Set(),
        withCatalogKeys: async (items) => items, hourlyRain: async () => hourly, blackoutDates: async () => new Set(),
        loadSeries: async () => new Map(), loadActiveOutdoorHolds: async () => [], linkedVisitIds,
      },
    });
    expect(preview.ok).toBe(true);
    return Object.fromEntries([
      ...preview.movable.map((s) => [s.serviceId, `${s.target.date.slice(5)} ${s.target.window.start}-${s.target.window.end}`]),
      ...preview.callList.map((s) => [s.serviceId, s.reason]),
    ]);
  };

  test('both go to the first dry opening that holds both, not one today and one tomorrow', async () => {
    const places = await placesOf();
    expect(places).toEqual({ pest: '12-02 08:00-09:00', lawn: '12-02 09:00-10:00' });
    process.env.GATE_LINKED_VISITS_TOGETHER = 'false';
    expect(await placesOf()).toEqual({ pest: '12-01 13:00-14:00', lawn: '12-02 08:00-09:00' });
  });

  test('another customer between them in the list does not take the second hour', async () => {
    const places = await placesOf({ stops: [pest, other, lawn], conflicts: todayOpenAt('13:00', '14:00') });
    expect(places).toMatchObject({ pest: '12-01 13:00-14:00', lawn: '12-01 14:00-15:00' });
    expect(places.other).toMatch(/^12-02/);
  });

  test('no opening holds both: each is still placed on its own', async () => {
    const everyOtherHour = (_occ, _id, _date, win) => (['09:00', '11:00', '13:00', '15:00'].includes(win.start) && Number(win.end.slice(0, 2)) === Number(win.start.slice(0, 2)) + 1 ? [] : [{ id: 'booked' }]);
    const places = await placesOf({ conflicts: everyOtherHour });
    expect(places).toEqual({ pest: '12-01 13:00-14:00', lawn: '12-01 15:00-16:00' });
  });

  test('the links of the day are read once, however many homes have linked jobs', async () => {
    const twin = makeStop({ id: 'twin', customer_id: 'cust-2', property_id: 'prop-2', window_start: '09:30:00', window_end: '10:30:00', is_recurring: false, lat: 27.5 });
    const linkedVisitIds = jest.fn(async () => new Map([['pest', 'lawn'], ['lawn', 'lawn'], ['other', 'other'], ['twin', 'other']]));
    await placesOf({ stops: [pest, other, lawn, twin], linkedVisitIds });
    expect(linkedVisitIds.mock.calls.map(([, days]) => days)).toEqual([['2026-12-01']]);
  });

  test('a longer first job: the second starts on the next whole hour', async () => {
    const long = { ...pest, window_start: '08:00:00', window_end: '09:30:00', estimated_duration_minutes: 90 };
    expect(await placesOf({ stops: [long, lawn] })).toEqual({ pest: '12-02 08:00-09:30', lawn: '12-02 10:00-11:00' });
  });

  test.each([
    ['not linked', { linkedVisitIds: async () => new Map([['pest', null], ['lawn', null]]) }],
    ['the links cannot be read', { linkedVisitIds: async () => { throw new Error('down'); } }],
    ['another technician', { stops: [pest, { ...lawn, technician_id: 'tech-2' }] }],
    ['two homes of one customer that the map puts on one point', { stops: [pest, { ...lawn, property_id: 'prop-9' }] }],
    ['no saved home', { stops: [pest, lawn].map((stop) => ({ ...stop, property_id: null })) }],
    ['an old grouped stop', { stops: [pest, { ...lawn, visit_id: 'visit-1' }] }],
  ])('%s: placed one by one, as before', async (_name, options) => {
    expect((await placesOf(options)).pest).toBe('12-01 13:00-14:00');
  });
});

describe('one text for linked jobs the rain mover moved (owner 2026-12-30: one text naming both)', () => {
  const GATES = ['GATE_LINKED_VISITS_TOGETHER', 'GATE_LINKED_JOBS_ONE_INVOICE'];
  const before = GATES.map((gate) => process.env[gate]);
  beforeEach(() => GATES.forEach((gate) => { process.env[gate] = 'true'; }));
  afterAll(() => GATES.forEach((gate, i) => { if (before[i] === undefined) delete process.env[gate]; else process.env[gate] = before[i]; }));

  const DAY = '2026-12-02';
  const run = async ({ now = MID_MORNING_ET, lawnStart = '09', linked = ['pest', 'lawn'], sent = { sent: true }, conn = makeFakeConn(), reschedule = async () => ({ ok: true }), labelOf = async () => 'Pest Control and Lawn Care', ...rest } = {}) => {
    const at = { pest: '08', lawn: lawnStart };
    const target = (id) => ({ date: DAY, window: { start: `${at[id]}:00`, end: `${String(Number(at[id]) + 1).padStart(2, '0')}:00` } });
    const sendMovedSms = jest.fn(async ({ renderOnly, job }) => (renderOnly ? { sent: false, rendered: true, body: `Moved: ${job.service_type}`, renderedKey: 'rain_out_moved_v4', templateKey: 'rain_out_moved_v4' } : sent));
    const syncReminder = jest.fn(async () => true);
    const args = {
      date: '2026-12-01', block: 'morning', batchKey: 'rain-1', now, conn,
      moves: [{ serviceId: 'pest', target: target('pest') }, { serviceId: 'lawn', target: target('lawn') }],
      deps: {
        rebooker: { reschedule: jest.fn(reschedule), rescheduleSeries: jest.fn() },
        rainOut: { sendMovedSms, MOVABLE_STATUSES: RainOut.MOVABLE_STATUSES },
        loadDayStops: async () => [
          makeStop({ id: 'pest', service_type: 'Pest Control', is_recurring: false }),
          makeStop({ id: 'lawn', service_type: 'Lawn Care', is_recurring: false, window_start: '09:00:00', window_end: '10:00:00' }),
        ],
        loadGroupMembers: async () => [], loadReminderOffIds: async () => new Set(), syncRescheduleReminder: syncReminder,
        captureReminderGuards: async () => [], rearmReminderWindows: async () => {}, labelOf,
        openLinkedJobs: async () => linked.map((id) => ({ id, scheduled_date: DAY, window_start: `${at[id]}:00:00` })),
      },
      ...rest,
    };
    const result = await RainOutBatch.commitBatchRainOut(args);
    return { result, conn, sendMovedSms, args, texts: sendMovedSms.mock.calls.map(([a]) => a).filter((a) => !a.renderOnly).map((a) => a.job.service_type) };
  };
  const heldRows = (conn) => conn._smsInserts.map((row) => ({ ...row, meta: JSON.parse(row.metadata) }));

  test('sent now: one text, both reported as told, counted once', async () => {
    const { result, texts, sendMovedSms, conn, args } = await run();
    expect(texts).toEqual(['Pest Control and Lawn Care']);
    expect(sendMovedSms.mock.calls[0][0]).toMatchObject({ serviceId: 'pest', chosen: { date: DAY, window: { start: '08:00' } } });
    expect(result).toMatchObject({ movedCount: 2, sentSmsCount: 1 });
    expect(result.results).toEqual([expect.objectContaining({ id: 'pest', smsSent: true }), expect.objectContaining({ id: 'lawn', smsSent: true, toldWith: 'pest' })]);
    for (const id of ['pest', 'lawn']) expect(JSON.parse(conn._settings.get(RainOutBatch.stopClaimKey('rain-1', id)))).toMatchObject({ state: 'done', smsSent: true });
    sendMovedSms.mockClear();
    await RainOutBatch.commitBatchRainOut(args);
    expect(sendMovedSms).not.toHaveBeenCalled();
  });

  test.each([
    ['not linked where they landed', { linked: ['pest'] }],
    ['two hours or more apart', { lawnStart: '10' }],
    ['no name for them', { labelOf: async () => { throw new Error('down'); } }],
  ])('%s: each job its own text', async (_name, options) => {
    const { texts, result } = await run(options);
    expect(texts).toEqual(['Pest Control', 'Lawn Care']);
    expect(result.sentSmsCount).toBe(2);
  });

  test('only one could move: its own text, about that one', async () => {
    const { texts } = await run({ reschedule: async (id) => { if (id === 'lawn') throw Object.assign(new Error('Slot taken'), { code: 'SLOT_TAKEN', statusCode: 409 }); return { ok: true }; } });
    expect(texts).toEqual(['Pest Control']);
  });

  test('switch off: each job its own text', async () => {
    process.env.GATE_LINKED_VISITS_TOGETHER = 'false';
    expect((await run()).texts).toEqual(['Pest Control', 'Lawn Care']);
  });

  test('held until 7:30: the first names both and keeps its own words beside them; the other waits for it', async () => {
    const { conn, result } = await run({ now: EARLY_MORNING_ET });
    const [pest, lawn] = heldRows(conn);
    expect(pest).toMatchObject({ message_body: 'Moved: Pest Control and Lawn Care', meta: { message_body: 'Moved: Pest Control and Lawn Care', alone_body: 'Moved: Pest Control' } });
    expect(lawn).toMatchObject({ message_body: 'Moved: Lawn Care', meta: { told_with_key: pest.meta.notificationEventKey } });
    expect(lawn.scheduled_for.getTime()).toBeGreaterThan(pest.scheduled_for.getTime());
    expect(pest.meta.told_members.map((m) => `${m.id} ${m.date} ${m.start}`)).toEqual([`pest ${DAY} 08:00`, `lawn ${DAY} 09:00`]);
    expect(result.deferredSmsCount).toBe(1);
  });
});
