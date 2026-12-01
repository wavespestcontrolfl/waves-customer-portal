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
    service_address_lat: 27.45,
    service_address_lng: -82.55,
    service_address_zip: '34211',
    first_name: overrides.first_name || 'Jane',
    last_name: overrides.last_name || 'Doe',
    phone: overrides.phone || '+19415551234',
    zip: '34211',
    customer_latitude: 27.45,
    customer_longitude: -82.55,
    customer_active: true,
    customer_deleted_at: null,
    property_latitude: null,
    property_longitude: null,
  };
}

function makeFakeConn() {
  const settings = new Map();
  const smsInserts = [];
  const conn = (table) => {
    if (table === 'system_settings') {
      return {
        where: ({ key }) => ({
          first: async () => (settings.has(key) ? { key, value: settings.get(key) } : null),
        }),
        insert: (row) => ({
          onConflict: () => ({
            merge: async ({ value }) => {
              settings.set(row.key, value);
              return 1;
            },
          }),
        }),
      };
    }
    if (table === 'sms_log') {
      return {
        insert: async (row) => {
          smsInserts.push(row);
          return [1];
        },
      };
    }
    throw new Error(`Unexpected table ${table}`);
  };
  conn._settings = settings;
  conn._smsInserts = smsInserts;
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

  test('outdoor hold blocks outdoor customer self-bookings while indoor/rain-OK bookings stay open', async () => {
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

    // Outdoor self-booking MUST respect hold; indoor (prefer) and non-customerFacing MUST stay open
    expect(OutdoorHold.isOutdoorSelfBooking({ customerFacing: true, serviceTypes: ['Quarterly Pest Control Service'] })).toBe(true);
    expect(OutdoorHold.isOutdoorSelfBooking({ customerFacing: true, serviceTypes: [{ name: 'Termite Inspection', serviceKey: 'termite_inspection' }] })).toBe(false);
    expect(OutdoorHold.isOutdoorSelfBooking({ customerFacing: true, serviceTypes: [{ name: 'Rodent Trapping', serviceKey: 'rodent_trapping' }] })).toBe(false);
    expect(OutdoorHold.isOutdoorSelfBooking({ customerFacing: false, serviceTypes: ['Quarterly Pest Control Service'] })).toBe(false);

    // Morning hours 08:00-13:00 blocked; dry afternoon 13:00-14:00 open
    expect(OutdoorHold.slotBlockedByOutdoorHold(holds, { date: '2026-12-01', technicianId: 'tech-1', startMin: 9 * 60, endMin: 10 * 60 })).toBe(true);
    expect(OutdoorHold.slotBlockedByOutdoorHold(holds, { date: '2026-12-01', technicianId: 'tech-1', startMin: 13 * 60, endMin: 14 * 60 })).toBe(false);
    expect(OutdoorHold.slotBlockedByOutdoorHold(holds, { date: '2026-12-01', technicianId: 'tech-2', startMin: 9 * 60, endMin: 10 * 60 })).toBe(false);
  });
});

describe('Guard #4: separate day-before copy vs same-day copy', () => {
  test('composeWeatherLead uses tomorrow wording when isDayBefore is true and never says today', () => {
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
    expect(rainHigh).toBe('storms are expected tomorrow (80% chance)');
    expect(rainHigh).not.toMatch(/today|this morning/i);

    const rainModerate = RainOut._test.composeWeatherLead({
      reasonCode: 'weather_rain',
      isSameDay: false,
      hour: 16,
      todayChance: 5,
      isDayBefore: true,
      sourceDate: '2026-12-02',
      sourceChance: 45,
      todayStr: '2026-12-01',
    });
    expect(rainModerate).toBe('rain is expected tomorrow (45% chance)');

    const sameDay = RainOut._test.composeWeatherLead({
      reasonCode: 'weather_rain',
      isSameDay: true,
      hour: 9,
      todayChance: 80,
    });
    expect(sameDay).toBe('rain is moving through your area this morning');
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
    expect(preview.isTomorrow).toBe(false);
    // Guard #1 preview signal: 6:15 AM ET is before 7:30 AM ET -> immediate=false, releaseAt = 7:30 AM ET
    expect(preview.textWindow.immediate).toBe(false);
    expect(preview.textWindow.releaseAt).toBe(AT_0730_ET.toISOString());

    // Indoor & afternoon kept untouched
    expect(preview.keptIndoor.map((s) => s.serviceId)).toEqual(['svc-indoor']);
    expect(preview.keptOutsideBlock.map((s) => s.serviceId)).toEqual(['svc-afternoon']);

    // Guard #2: Beatriz (reminders off) pre-split straight into Office Call List
    expect(preview.callList).toEqual([
      expect.objectContaining({ serviceId: 'svc-rem-off', reason: 'reminders_off' }),
    ]);

    // Movable stops auto-packed onto distinct dry afternoon slots (13:00 and 14:00, skipping occupied 15:00)
    expect(preview.movable).toHaveLength(2);
    expect(preview.movable[0]).toMatchObject({
      serviceId: 'svc-outdoor-1',
      pickLinkEligible: true,
      target: { date: '2026-12-01', window: { start: '13:00', end: '14:00' }, isSameDay: true },
    });
    // Guard #5: one-time visit is NOT Pick-Link eligible
    expect(preview.movable[1]).toMatchObject({
      serviceId: 'svc-outdoor-onetime',
      pickLinkEligible: false,
      pickLinkUnavailableReason: 'not_recurring_plan_visit',
      target: { date: '2026-12-01', window: { start: '14:00', end: '15:00' }, isSameDay: true },
    });
  });

  test('works for tomorrow and disables Pick-Link cleanly on future date', async () => {
    const conn = makeFakeConn();
    const stops = [makeStop({ id: 'svc-tmrw', scheduled_date: '2026-12-02', window_start: '09:00:00', window_end: '10:00:00' })];
    const preview = await RainOutBatch.previewBatchRainOut({
      date: '2026-12-02',
      block: 'full_day',
      now: MID_MORNING_ET,
      conn,
      deps: {
        rainOut: {
          loadOccupancy: async () => ({ byDate: {} }),
          conflictsForTarget: () => [],
          customerPickOffer: jest.fn(),
        },
        loadDayStops: async () => stops,
        loadReminderOffIds: async () => new Set(),
        withCatalogKeys: async (items) => items,
        hourlyRain: async () => makeHourly({ '2026-12-02T09': 85 }),
        blackoutDates: async () => new Set(),
        loadSeries: async () => new Map([['svc-tmrw', { id: 'svc-tmrw', is_recurring: true, scheduled_date: '2026-12-02', recurring_pattern: 'quarterly' }]]),
        loadActiveOutdoorHolds: async () => [],
      },
    });
    expect(preview.ok).toBe(true);
    expect(preview.isTomorrow).toBe(true);
    expect(preview.textWindow.immediate).toBe(true);
    expect(preview.movable[0]).toMatchObject({
      serviceId: 'svc-tmrw',
      pickLinkEligible: false,
      pickLinkUnavailableReason: 'future_scheduled_date',
      target: { date: '2026-12-03', window: { start: '08:00', end: '09:00' } },
    });
  });
});

describe('commitBatchRainOut (all 6 safety guards)', () => {
  test('Guards #1, #2, #3, #4, #6: holds 6:15 AM SMS until 07:30 ET, splits reminders-off before write, enforces overlapAdvisory:false, uses sourceDate for day-before copy, saves outdoor hold, and deduplicates retry by batchKey', async () => {
    const conn = makeFakeConn();
    const stopOk = makeStop({ id: 'svc-ok', scheduled_date: '2026-12-02', window_start: '08:00:00', window_end: '09:00:00', is_recurring: false });
    const stopOff = makeStop({ id: 'svc-off', scheduled_date: '2026-12-02', window_start: '09:00:00', window_end: '10:00:00', is_recurring: false });
    const stopClash = makeStop({ id: 'svc-clash', scheduled_date: '2026-12-02', window_start: '10:00:00', window_end: '11:00:00', is_recurring: false });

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
      ],
      notifyCustomer: true,
      pauseOutdoorSelfBook: true,
      actorUserId: 'admin-1',
      now: EARLY_MORNING_ET, // 6:15 AM ET!
      conn,
      deps: {
        rebooker: rebookerMock,
        rainOut: { sendMovedSms: sendMovedSmsMock, MOVABLE_STATUSES: RainOut.MOVABLE_STATUSES },
        loadDayStops: async () => [stopOk, stopOff, stopClash],
        loadReminderOffIds: async () => new Set(['svc-off']),
        saveOutdoorHold: saveHoldMock,
      },
    };

    const res = await RainOutBatch.commitBatchRainOut(commitArgs);
    expect(res.ok).toBe(true);
    expect(res.movedCount).toBe(1);
    expect(res.callListCount).toBe(1);
    expect(res.failedCount).toBe(1);
    expect(res.sentSmsCount).toBe(0);
    expect(res.deferredSmsCount).toBe(1);
    expect(res.outdoorHoldActive).toBe(true);

    // Guard #2: svc-off NEVER reached rebooker
    const movedIds = rebookerMock.reschedule.mock.calls.map((c) => c[0]);
    expect(movedIds).not.toContain('svc-off');
    expect(res.callList[0]).toMatchObject({ serviceId: 'svc-off', reason: 'reminders_off' });

    // Guard #3: strict overlapAdvisory: false passed to rebooker
    expect(rebookerMock.reschedule.mock.calls[0][5]).toMatchObject({ overlapAdvisory: false });

    // Guard #1 + #4: before 7:30 AM ET -> renderOnly:true, operatorInitiated:false, sourceDate:'2026-12-02', queued in sms_log for 07:30 ET!
    expect(sendMovedSmsMock).toHaveBeenCalledWith(expect.objectContaining({
      operatorInitiated: false,
      renderOnly: true,
      sourceDate: '2026-12-02',
    }));
    expect(conn._smsInserts).toHaveLength(1);
    expect(conn._smsInserts[0].status).toBe('scheduled');
    expect(conn._smsInserts[0].scheduled_for.toISOString()).toBe(AT_0730_ET.toISOString());
    const meta = JSON.parse(conn._smsInserts[0].metadata);
    expect(meta).toMatchObject({
      entry_point: 'rain_out_batch_deferred',
      scheduled_service_id: 'svc-ok',
      slot_scheduled_date: '2026-12-03',
      slot_window_start: '08:00',
      batch_key: 'batch-2026-12-02-am',
    });

    // Guard #6b: outdoor self-book hold written for the morning block
    expect(saveHoldMock).toHaveBeenCalledWith(expect.objectContaining({
      date: '2026-12-02',
      startMin: 480,
      endMin: 780,
      batchKey: 'batch-2026-12-02-am',
    }));

    // Guard #6a: idempotent retry with same batchKey does NOT re-move or re-text svc-ok!
    rebookerMock.reschedule.mockClear();
    sendMovedSmsMock.mockClear();
    const retryRes = await RainOutBatch.commitBatchRainOut({
      ...commitArgs,
      moves: [{ serviceId: 'svc-ok', target: { date: '2026-12-03', window: { start: '08:00', end: '09:00' } } }],
    });
    expect(retryRes.skippedIdempotentCount).toBe(1);
    expect(rebookerMock.reschedule).not.toHaveBeenCalled();
    expect(sendMovedSmsMock).not.toHaveBeenCalled();
    expect(conn._smsInserts).toHaveLength(1);
  });

  test('replayDeferredBatchSms holds before 07:30 ET / after 20:00 ET and dispatches at 07:30 ET', async () => {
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

    // Before 7:30 AM ET -> held, sendFn NOT called
    const early = await RainOutBatch.replayDeferredBatchSms(meta, { now: EARLY_MORNING_ET, sendFn });
    expect(early).toMatchObject({ sent: false, code: 'QUIET_HOURS_HOLD', deferred: true });
    expect(sendFn).not.toHaveBeenCalled();

    // After 8:00 PM ET -> held for tomorrow 07:30 ET
    const late = await RainOutBatch.replayDeferredBatchSms(meta, { now: LATE_EVENING_ET, sendFn });
    expect(late).toMatchObject({ sent: false, code: 'QUIET_HOURS_HOLD', deferred: true });
    expect(late.nextAllowedAt).toBe('2026-12-02T12:30:00.000Z');
    expect(sendFn).not.toHaveBeenCalled();

    // At 7:30 AM ET -> dispatches cleanly with operatorInitiated: true
    const ok = await RainOutBatch.replayDeferredBatchSms(meta, { now: AT_0730_ET, sendFn });
    expect(ok).toEqual({ sent: true });
    expect(sendFn).toHaveBeenCalledWith(expect.objectContaining({
      to: '+19415551234',
      operatorInitiated: true,
      enforceMoveHold: true,
      renderedSlot: { date: '2026-12-03', windowStart: '08:00' },
    }));
  });
});
