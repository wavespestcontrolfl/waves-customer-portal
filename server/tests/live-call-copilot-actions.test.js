'use strict';

jest.mock('../models/db', () => jest.fn());

const { callLiveCopilotActionsLive } = require('../config/feature-gates');
const {
  bookLiveCallSlot,
  previewLiveCallEstimate,
  sendLiveCallEstimate,
} = require('../services/live-call-copilot-actions');

const CALL_ID = '11111111-1111-4111-8111-111111111111';
const EST_ID = '22222222-2222-4222-8222-222222222222';
const CUST_ID = '33333333-3333-4333-8333-333333333333';
const PROP_ID = '44444444-4444-4444-8444-444444444444';

const CATALOG = [
  { id: 'svc-1', service_key: 'one_time_pest', name: 'One-Time Pest Control Service', short_name: 'One-Time Pest', billing_type: 'one_time', default_duration_minutes: 60 },
  { id: 'svc-2', service_key: 'lawn_inspection', name: 'Waves Assessment', short_name: 'Waves Assessment', billing_type: 'one_time', default_duration_minutes: 45 },
  { id: 'svc-3', service_key: 'quarterly_pest', name: 'Quarterly Pest Control', short_name: 'Quarterly Pest', billing_type: 'recurring', default_duration_minutes: 60 },
];

function makeFakeConn({
  call = {
    id: CALL_ID,
    twilio_call_sid: 'CA_test_1',
    customer_id: CUST_ID,
    from_phone: '+19415550101',
    direction: 'inbound',
    status: 'in-progress',
    created_at: '2026-12-02T13:30:00.000Z',
    metadata: { live_transcription: { live_at: '2026-12-02T13:30:05.000Z' } },
  },
  customer = { id: CUST_ID, first_name: 'Casey', last_name: 'Sample', phone: '+19415550101', email: 'casey@example.com', property_type: 'residential', waveguard_tier: null, address_line1: '123 Maplewood Rd', city: 'Bradenton', zip: '34202', latitude: 27.49, longitude: -82.57 },
  properties = [{ id: PROP_ID, address_line1: '123 Maplewood Rd', city: 'Bradenton', zip: '34202', latitude: 27.49, longitude: -82.57 }],
  utterances = [],
  existingBooking = null,
  estimate = { id: EST_ID, customer_id: CUST_ID, customer_phone: '+19415550101', status: 'draft' },
} = {}) {
  return jest.fn((table) => {
    const chain = {
      where: () => chain,
      whereNull: () => chain,
      whereNot: () => chain,
      whereRaw: () => chain,
      orderBy: () => chain,
      limit: () => chain,
      select: () => {
        if (table === 'customer_properties') return Promise.resolve(properties);
        if (table === 'call_live_utterances') return Promise.resolve(utterances);
        return Promise.resolve([]);
      },
      first: () => {
        if (table === 'call_log') return Promise.resolve(call);
        if (table === 'customers') return Promise.resolve(customer);
        if (table === 'scheduled_services') return Promise.resolve(existingBooking);
        if (table === 'estimates') return Promise.resolve(estimate);
        return Promise.resolve(null);
      },
    };
    return chain;
  });
}

describe('GATE_CALL_LIVE_COPILOT_ACTIONS strict opt-in gate', () => {
  const prev = process.env.GATE_CALL_LIVE_COPILOT_ACTIONS;
  afterEach(() => {
    if (prev === undefined) delete process.env.GATE_CALL_LIVE_COPILOT_ACTIONS;
    else process.env.GATE_CALL_LIVE_COPILOT_ACTIONS = prev;
  });

  test('is strict === "true" and defaults dark', () => {
    delete process.env.GATE_CALL_LIVE_COPILOT_ACTIONS;
    expect(callLiveCopilotActionsLive()).toBe(false);
    process.env.GATE_CALL_LIVE_COPILOT_ACTIONS = 'shadow';
    expect(callLiveCopilotActionsLive()).toBe(false);
    process.env.GATE_CALL_LIVE_COPILOT_ACTIONS = 'true';
    expect(callLiveCopilotActionsLive()).toBe(true);
  });

  test('refuses 409 for booking and estimate actions while gate is off', async () => {
    delete process.env.GATE_CALL_LIVE_COPILOT_ACTIONS;
    const conn = makeFakeConn();
    expect((await bookLiveCallSlot({ callId: CALL_ID, body: {}, conn })).status).toBe(409);
    expect((await previewLiveCallEstimate({ callId: CALL_ID, estimateId: EST_ID, conn })).status).toBe(409);
    expect((await sendLiveCallEstimate({ callId: CALL_ID, estimateId: EST_ID, body: { sendMethod: 'both' }, conn })).status).toBe(409);
  });
});

describe('bookLiveCallSlot', () => {
  const now = new Date('2026-12-02T14:00:00.000Z');
  const actor = { technicianId: 'tech-admin', technicianName: 'Office Admin' };

  test('books exact slot via canonical createScheduleBooking with rejectOnConflict=true and customerAskedTime=true', async () => {
    const createScheduleBookingFn = jest.fn(async () => ({ status: 201, json: { appointments: [{ id: 'svc-created-1', scheduled_date: '2026-12-03', window_start: '10:00' }] } }));
    const res = await bookLiveCallSlot({
      callId: CALL_ID,
      actor,
      conn: makeFakeConn(),
      body: {
        date: '2026-12-03',
        windowStart: '10:00',
        serviceType: 'One-Time Pest Control Service',
        expectedCustomerId: CUST_ID,
        expectedPropertyId: PROP_ID,
        idempotencyKey: 'livecall-11111111-exact-1',
        sendConfirmation: true,
        sendConfirmationSms: true,
      },
      deps: {
        actionsEnabledFn: () => true,
        loadCatalogFn: async () => CATALOG,
        createScheduleBookingFn,
        now,
      },
    });
    expect(res.status).toBe(201);
    expect(createScheduleBookingFn).toHaveBeenCalledWith({
      actor: { technicianId: 'tech-admin', technicianName: 'Office Admin' },
      rejectOnConflict: true,
      attemptIdempotencyMarker: '[live-call-ref:livecall-11111111-exact-1]',
      sourceCallLogId: CALL_ID,
      body: {
        customerId: CUST_ID,
        propertyId: PROP_ID,
        serviceId: 'svc-1',
        serviceType: 'One-Time Pest Control Service',
        scheduledDate: '2026-12-03',
        windowStart: '10:00',
        windowEnd: '11:00',
        customerAskedTime: true,
        sendConfirmation: true,
        sendConfirmationSms: true,
        internalNotes: '[live-call-ref:livecall-11111111-exact-1]',
      },
    });
  });

  test('books flex range via auto-dispatch slot selector, stamping customerAskedTime=false for routine and true for Waves Assessment', async () => {
    const createScheduleBookingFn = jest.fn(async () => ({ status: 201, json: { service: { id: 'svc-flex-1' } } }));
    const selectFlexSlotFn = jest.fn(async () => ({
      reason: 'selected',
      slot: {
        date: '2026-12-03',
        windowStart: '14:00',
        windowEnd: '15:00',
        technicianId: 'tech-2',
        dateFrom: '2026-12-02',
        dateTo: '2026-12-03',
        preferredTimeOfDay: 'afternoon',
      },
    }));

    const routineRes = await bookLiveCallSlot({
      callId: CALL_ID,
      actor,
      conn: makeFakeConn(),
      body: {
        flexMode: true,
        dateFrom: '2026-12-02',
        dateTo: '2026-12-03',
        preferredTimeOfDay: 'afternoon',
        serviceType: 'One-Time Pest Control Service',
        expectedCustomerId: CUST_ID,
        expectedPropertyId: PROP_ID,
        idempotencyKey: 'livecall-11111111-flex-1',
      },
      deps: {
        actionsEnabledFn: () => true,
        loadCatalogFn: async () => CATALOG,
        selectFlexSlotFn,
        createScheduleBookingFn,
        now,
      },
    });
    expect(routineRes.status).toBe(201);
    expect(selectFlexSlotFn).toHaveBeenCalledWith(expect.objectContaining({ respectCommitOccupancy: true }));
    expect(createScheduleBookingFn).toHaveBeenLastCalledWith(expect.objectContaining({
      attemptIdempotencyMarker: '[live-call-ref:livecall-11111111-flex-1]',
      sourceCallLogId: CALL_ID,
      body: expect.objectContaining({
        scheduledDate: '2026-12-03',
        windowStart: '14:00',
        windowEnd: '15:00',
        technicianId: 'tech-2',
        customerAskedTime: false,
      }),
    }));

    await bookLiveCallSlot({
      callId: CALL_ID,
      actor,
      conn: makeFakeConn(),
      body: {
        flexMode: true,
        dateFrom: '2026-12-02',
        dateTo: '2026-12-03',
        preferredTimeOfDay: 'any',
        serviceType: 'Waves Assessment',
        expectedCustomerId: CUST_ID,
        expectedPropertyId: PROP_ID,
        idempotencyKey: 'livecall-11111111-flex-2',
      },
      deps: {
        actionsEnabledFn: () => true,
        loadCatalogFn: async () => CATALOG,
        selectFlexSlotFn,
        createScheduleBookingFn,
        now,
      },
    });
    expect(createScheduleBookingFn).toHaveBeenLastCalledWith(expect.objectContaining({
      body: expect.objectContaining({
        serviceId: 'svc-2',
        customerAskedTime: true,
      }),
    }));
  });

  test('refuses ended/completed call (409), unknown caller (400), commercial account (400), multi-property/spoken other address (409), and resolves unlinked phone in right arg order', async () => {
    const findKnownCallerFn = jest.fn(async () => null);
    const baseDeps = {
      actionsEnabledFn: () => true,
      loadCatalogFn: async () => CATALOG,
      findKnownCallerFn,
      now,
    };
    const endedRes = await bookLiveCallSlot({
      callId: CALL_ID,
      conn: makeFakeConn({
        call: { id: CALL_ID, status: 'completed', created_at: '2026-12-02T13:30:00.000Z', metadata: { live_transcription: { live_at: '2026-12-02T13:30:00.000Z', stopped_at: '2026-12-02T13:35:00.000Z' } } },
      }),
      body: { date: '2026-12-03', windowStart: '09:00', serviceType: 'One-Time Pest Control Service', expectedCustomerId: CUST_ID, expectedPropertyId: PROP_ID, idempotencyKey: 'k-ended' },
      deps: baseDeps,
    });
    expect(endedRes.status).toBe(409);

    const panQuarantinedRes = await bookLiveCallSlot({
      callId: CALL_ID,
      conn: makeFakeConn({
        call: {
          id: CALL_ID,
          customer_id: CUST_ID,
          status: 'in-progress',
          created_at: '2026-12-02T13:30:00.000Z',
          metadata: { live_transcription: { live_at: '2026-12-02T13:30:05.000Z' } },
          transcription_metadata: { pan_detected: true },
        },
      }),
      body: { date: '2026-12-03', windowStart: '09:00', serviceType: 'One-Time Pest Control Service', expectedCustomerId: CUST_ID, expectedPropertyId: PROP_ID, idempotencyKey: 'k-pan' },
      deps: baseDeps,
    });
    expect(panQuarantinedRes.status).toBe(409);

    const connUnknown = makeFakeConn({
      call: {
        id: CALL_ID,
        customer_id: null,
        from_phone: '+19415550199',
        status: 'in-progress',
        created_at: '2026-12-02T13:30:00.000Z',
        metadata: { live_transcription: { live_at: '2026-12-02T13:30:05.000Z' } },
      },
      customer: null,
    });
    const unknownRes = await bookLiveCallSlot({
      callId: CALL_ID,
      conn: connUnknown,
      body: { date: '2026-12-03', windowStart: '09:00', serviceType: 'One-Time Pest Control Service', expectedCustomerId: CUST_ID, expectedPropertyId: PROP_ID, idempotencyKey: 'k-unk' },
      deps: baseDeps,
    });
    expect(unknownRes.status).toBe(400);
    expect(findKnownCallerFn).toHaveBeenCalledWith(connUnknown, '+19415550199', ['id']);

    const commercialRes = await bookLiveCallSlot({
      callId: CALL_ID,
      conn: makeFakeConn({
        customer: { id: CUST_ID, property_type: 'commercial', address_line1: '123 Maplewood Rd', city: 'Bradenton', zip: '34202', latitude: 27.49, longitude: -82.57 },
      }),
      body: { date: '2026-12-03', windowStart: '09:00', serviceType: 'One-Time Pest Control Service', expectedCustomerId: CUST_ID, expectedPropertyId: PROP_ID, idempotencyKey: 'k-comm' },
      deps: baseDeps,
    });
    expect(commercialRes.status).toBe(400);

    const commercialPropRes = await bookLiveCallSlot({
      callId: CALL_ID,
      conn: makeFakeConn({
        properties: [{ id: PROP_ID, property_type: 'commercial', address_line1: '500 Plaza Pkwy', city: 'Bradenton', zip: '34202', latitude: 27.49, longitude: -82.57 }],
      }),
      body: { date: '2026-12-03', windowStart: '09:00', serviceType: 'One-Time Pest Control Service', expectedCustomerId: CUST_ID, expectedPropertyId: PROP_ID, idempotencyKey: 'k-comm-prop' },
      deps: baseDeps,
    });
    expect(commercialPropRes.status).toBe(400);

    const multiPropRes = await bookLiveCallSlot({
      callId: CALL_ID,
      conn: makeFakeConn({
        properties: [{ id: 'p1', zip: '34202' }, { id: 'p2', zip: '34205' }],
      }),
      body: { date: '2026-12-03', windowStart: '09:00', serviceType: 'One-Time Pest Control Service', expectedCustomerId: CUST_ID, expectedPropertyId: PROP_ID, idempotencyKey: 'k-multi' },
      deps: baseDeps,
    });
    expect(multiPropRes.status).toBe(409);

    const otherSpokenRes = await bookLiveCallSlot({
      callId: CALL_ID,
      conn: makeFakeConn({
        utterances: [{ text: 'Can you spray my rental property in Sarasota 34232?' }],
      }),
      body: { date: '2026-12-03', windowStart: '09:00', serviceType: 'One-Time Pest Control Service', expectedCustomerId: CUST_ID, expectedPropertyId: PROP_ID, idempotencyKey: 'k-spoken' },
      deps: baseDeps,
    });
    expect(otherSpokenRes.status).toBe(409);

    const custDriftRes = await bookLiveCallSlot({
      callId: CALL_ID,
      conn: makeFakeConn(),
      body: { date: '2026-12-03', windowStart: '09:00', serviceType: 'One-Time Pest Control Service', expectedCustomerId: '99999999-9999-4999-8999-999999999999', expectedPropertyId: PROP_ID, idempotencyKey: 'k-drift-c' },
      deps: baseDeps,
    });
    expect(custDriftRes.status).toBe(409);

    const propDriftRes = await bookLiveCallSlot({
      callId: CALL_ID,
      conn: makeFakeConn(),
      body: { date: '2026-12-03', windowStart: '09:00', serviceType: 'One-Time Pest Control Service', expectedCustomerId: CUST_ID, expectedPropertyId: '88888888-8888-4888-8888-888888888888', idempotencyKey: 'k-drift-p' },
      deps: baseDeps,
    });
    expect(propDriftRes.status).toBe(409);

    const missingKeyRes = await bookLiveCallSlot({
      callId: CALL_ID,
      conn: makeFakeConn(),
      body: { date: '2026-12-03', windowStart: '09:00', serviceType: 'One-Time Pest Control Service', expectedCustomerId: CUST_ID, expectedPropertyId: PROP_ID },
      deps: baseDeps,
    });
    expect(missingKeyRes.status).toBe(400);

    // Same-day exact slot whose ET start time (09:00 AM ET = 14:00Z, equal to now) has already arrived/passed -> 400
    const pastSlotRes = await bookLiveCallSlot({
      callId: CALL_ID,
      conn: makeFakeConn(),
      body: { date: '2026-12-02', windowStart: '09:00', serviceType: 'One-Time Pest Control Service', expectedCustomerId: CUST_ID, expectedPropertyId: PROP_ID, idempotencyKey: 'k-past' },
      deps: baseDeps,
    });
    expect(pastSlotRes.status).toBe(400);

    // Property missing lat/lng must fail 409 rather than falling back to customer lat/lng
    const noPropCoordsRes = await bookLiveCallSlot({
      callId: CALL_ID,
      conn: makeFakeConn({
        properties: [{ id: PROP_ID, address_line1: '123 Maplewood Rd', city: 'Bradenton', zip: '34202', latitude: null, longitude: null }],
      }),
      body: { flexMode: true, dateFrom: '2026-12-02', dateTo: '2026-12-03', preferredTimeOfDay: 'any', serviceType: 'One-Time Pest Control Service', expectedCustomerId: CUST_ID, expectedPropertyId: PROP_ID, idempotencyKey: 'k-nocoord' },
      deps: baseDeps,
    });
    expect(noPropCoordsRes.status).toBe(409);

    const badSvcRes = await bookLiveCallSlot({
      callId: CALL_ID,
      conn: makeFakeConn(),
      body: { date: '2026-12-03', windowStart: '09:00', serviceType: 'Custom Made Up Work', expectedCustomerId: CUST_ID, expectedPropertyId: PROP_ID, idempotencyKey: 'k-badsvc' },
      deps: baseDeps,
    });
    expect(badSvcRes.status).toBe(400);

    const recurringRes = await bookLiveCallSlot({
      callId: CALL_ID,
      conn: makeFakeConn(),
      body: { date: '2026-12-03', windowStart: '09:00', serviceType: 'Quarterly Pest Control', expectedCustomerId: CUST_ID, expectedPropertyId: PROP_ID, idempotencyKey: 'k-rec' },
      deps: baseDeps,
    });
    expect(recurringRes.status).toBe(400);
  });

  test('ignores spoofed windowEnd on exact slot, stamps internalNotes idempotency ref, returns booked_slot, replays flex retry and DUPLICATE_BOOKING_ATTEMPT race without double-booking', async () => {
    const createScheduleBookingFn = jest.fn(async () => ({
      status: 201,
      json: { id: 'svc-created-2', appointments: [{ id: 'svc-created-2', date: '2026-12-03', confirmation: true }] },
    }));
    const exactRes = await bookLiveCallSlot({
      callId: CALL_ID,
      actor,
      conn: makeFakeConn(),
      body: {
        date: '2026-12-03',
        windowStart: '10:00',
        windowEnd: '17:00',
        expectedCustomerId: CUST_ID,
        expectedPropertyId: PROP_ID,
        idempotencyKey: 'livecall-11111111-slot-abc',
        serviceType: 'Waves Assessment',
      },
      deps: { actionsEnabledFn: () => true, loadCatalogFn: async () => CATALOG, createScheduleBookingFn, now },
    });
    expect(exactRes.status).toBe(201);
    expect(exactRes.json.booked_slot).toEqual({
      date: '2026-12-03',
      window_start: '10:00',
      window_end: '10:45',
      technician_id: null,
    });
    expect(createScheduleBookingFn).toHaveBeenCalledWith(expect.objectContaining({
      attemptIdempotencyMarker: '[live-call-ref:livecall-11111111-slot-abc]',
      body: expect.objectContaining({
        windowEnd: '10:45',
        internalNotes: '[live-call-ref:livecall-11111111-slot-abc]',
      }),
    }));

    const selectFlexSlotFn = jest.fn();
    const createOnRetryFn = jest.fn();
    const replayRes = await bookLiveCallSlot({
      callId: CALL_ID,
      actor,
      conn: makeFakeConn({
        existingBooking: {
          id: 'svc-existing-9',
          scheduled_date: '2026-12-04',
          window_start: '13:00',
          window_end: '14:00',
          technician_id: 'tech-2',
        },
      }),
      body: {
        flexMode: true,
        dateFrom: '2026-12-02',
        dateTo: '2026-12-04',
        preferredTimeOfDay: 'any',
        expectedCustomerId: CUST_ID,
        expectedPropertyId: PROP_ID,
        idempotencyKey: 'livecall-11111111-flex-xyz',
        serviceType: 'One-Time Pest Control Service',
      },
      deps: {
        actionsEnabledFn: () => true,
        loadCatalogFn: async () => CATALOG,
        selectFlexSlotFn,
        createScheduleBookingFn: createOnRetryFn,
        now,
      },
    });
    expect(replayRes.status).toBe(200);
    expect(replayRes.json).toEqual({
      id: 'svc-existing-9',
      replayed: true,
      appointments: [{ id: 'svc-existing-9', date: '2026-12-04', confirmation: false }],
      booked_slot: {
        date: '2026-12-04',
        window_start: '13:00',
        window_end: '14:00',
        technician_id: 'tech-2',
      },
    });
    expect(selectFlexSlotFn).not.toHaveBeenCalled();
    expect(createOnRetryFn).not.toHaveBeenCalled();

    // Concurrent race where first request commits after second's pre-check misses -> trx returns DUPLICATE_BOOKING_ATTEMPT -> replays winner
    let seqCalls = 0;
    const raceConn = makeFakeConn();
    const baseImpl = raceConn.getMockImplementation();
    raceConn.mockImplementation((table) => {
      const chain = baseImpl(table);
      if (table === 'scheduled_services') {
        chain.first = () => {
          seqCalls += 1;
          return seqCalls === 1
            ? Promise.resolve(null)
            : Promise.resolve({
              id: 'svc-winner-7',
              scheduled_date: '2026-12-03',
              window_start: '15:00',
              window_end: '16:00',
              technician_id: 'tech-1',
            });
        };
      }
      return chain;
    });
    const raceCreateFn = jest.fn(async () => ({ status: 409, json: { error: 'Booking attempt already committed.', code: 'DUPLICATE_BOOKING_ATTEMPT' } }));
    const raceSelectFlexFn = jest.fn(async () => ({
      reason: 'selected',
      slot: { date: '2026-12-03', windowStart: '16:00', windowEnd: '17:00', technicianId: 'tech-2', dateFrom: '2026-12-02', dateTo: '2026-12-03', preferredTimeOfDay: 'any' },
    }));
    const raceRes = await bookLiveCallSlot({
      callId: CALL_ID,
      actor,
      conn: raceConn,
      body: {
        flexMode: true,
        dateFrom: '2026-12-02',
        dateTo: '2026-12-03',
        preferredTimeOfDay: 'any',
        expectedCustomerId: CUST_ID,
        expectedPropertyId: PROP_ID,
        idempotencyKey: 'livecall-11111111-race-1',
        serviceType: 'One-Time Pest Control Service',
      },
      deps: {
        actionsEnabledFn: () => true,
        loadCatalogFn: async () => CATALOG,
        selectFlexSlotFn: raceSelectFlexFn,
        createScheduleBookingFn: raceCreateFn,
        now,
      },
    });
    expect(raceRes.status).toBe(200);
    expect(raceRes.json.replayed).toBe(true);
    expect(raceRes.json.id).toBe('svc-winner-7');
    expect(raceRes.json.booked_slot.window_start).toBe('15:00');
  });
});

describe('previewLiveCallEstimate & sendLiveCallEstimate', () => {
  const now = new Date('2026-12-02T14:00:00.000Z');
  test('blocks cross-customer estimate IDOR (403), non-draft estimates (409), missing preview versions (400), and delegates valid send cleanly', async () => {
    const estimateSendPreviewFn = jest.fn(async () => ({ status: 200, json: { id: EST_ID, customerEmail: 'casey@example.com' } }));
    const sendEstimateFn = jest.fn(async () => ({ status: 200, json: { sent: true, emailSent: true } }));

    const idorPreview = await previewLiveCallEstimate({
      callId: CALL_ID,
      estimateId: EST_ID,
      conn: makeFakeConn({ estimate: { id: EST_ID, customer_id: 'other-cust', status: 'draft' } }),
      deps: { actionsEnabledFn: () => true, estimateSendPreviewFn, now },
    });
    expect(idorPreview.status).toBe(403);
    expect(estimateSendPreviewFn).not.toHaveBeenCalled();

    const nonDraftPreview = await previewLiveCallEstimate({
      callId: CALL_ID,
      estimateId: EST_ID,
      conn: makeFakeConn({ estimate: { id: EST_ID, customer_id: CUST_ID, status: 'sent' } }),
      deps: { actionsEnabledFn: () => true, estimateSendPreviewFn, now },
    });
    expect(nonDraftPreview.status).toBe(409);

    const missingVersionsSend = await sendLiveCallEstimate({
      callId: CALL_ID,
      estimateId: EST_ID,
      body: { sendMethod: 'email' },
      conn: makeFakeConn(),
      deps: { actionsEnabledFn: () => true, sendEstimateFn, now },
    });
    expect(missingVersionsSend.status).toBe(400);
    expect(sendEstimateFn).not.toHaveBeenCalled();

    const okPreview = await previewLiveCallEstimate({
      callId: CALL_ID,
      estimateId: EST_ID,
      conn: makeFakeConn(),
      deps: { actionsEnabledFn: () => true, estimateSendPreviewFn, now },
    });
    expect(okPreview.status).toBe(200);
    expect(estimateSendPreviewFn).toHaveBeenCalledWith({ estimateId: EST_ID });

    const okSend = await sendLiveCallEstimate({
      callId: CALL_ID,
      estimateId: EST_ID,
      body: { sendEmail: true, sendSms: true, expectedEditVersion: 'v1', messageVersion: 'm1' },
      conn: makeFakeConn(),
      deps: { actionsEnabledFn: () => true, sendEstimateFn, now },
    });
    expect(okSend.status).toBe(200);
    expect(sendEstimateFn).toHaveBeenCalledWith({
      estimateId: EST_ID,
      body: { sendMethod: 'both', expectedEditVersion: 'v1', messageVersion: 'm1' },
    });
  });
});
