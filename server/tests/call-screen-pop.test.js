'use strict';

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';

const http = require('node:http');
const express = require('express');

const mockRole = { role: 'admin' };
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, _res, next) => {
    req.technicianId = 'admin-1';
    req.techRole = mockRole.role;
    req.technician = { id: 'admin-1', role: mockRole.role, name: 'Fixture Admin' };
    next();
  },
  requireAdmin: (req, res, next) => {
    if (req.techRole !== 'admin') return res.status(403).json({ error: 'Admin access required' });
    return next();
  },
  requireTechOrAdmin: (_req, _res, next) => next(),
}));

const mockDb = jest.fn();
jest.mock('../models/db', () => mockDb);
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../utils/known-caller-phone', () => ({
  findOnlyKnownCallerCustomer: jest.fn(async () => null),
  findOnlyVoiceKnownCallerCustomer: jest.fn(async () => null),
}));

const router = require('../routes/admin-call-screen-pop');
const { stampInvalidReason } = require('../services/call-invalid-reason');
const { chemicalAddonHoldStamp } = require('../services/invoice-helpers');
const {
  ADMIN_ROOM,
  SCREEN_POP_EVENT,
  SCREEN_POP_END_EVENT,
  SCREEN_POP_CLEAR_EVENT,
  buildScreenPopForCall,
  listActiveScreenPopCalls,
  notifyInboundCallScreenPop,
  notifyInboundCallEnded,
  clearLabeledCall,
  _test: { leadPlace, deriveUnansweredTexts, pickFiveBestSlots },
} = require('../services/call-screen-pop');

const CALL_ID = '11111111-1111-4111-8111-111111111111';
const app = express();
app.use(express.json());
app.use('/api/admin/call-screen-pop', router);

let server;
let baseUrl;
beforeAll(async () => {
  await new Promise((resolve) => {
    server = http.createServer(app).listen(0, '127.0.0.1', () => {
      baseUrl = `http://127.0.0.1:${server.address().port}`;
      resolve();
    });
  });
});
afterAll(async () => {
  await new Promise((resolve) => (server ? server.close(resolve) : resolve()));
});
async function getJson(path) {
  const res = await fetch(`${baseUrl}${path}`);
  return { status: res.status, body: await res.json() };
}

function makeChain(result) {
  const chain = {
    where: jest.fn(() => chain),
    whereNull: jest.fn(() => chain),
    whereNotNull: jest.fn(() => chain),
    whereIn: jest.fn(() => chain),
    whereNotIn: jest.fn(() => chain),
    whereNot: jest.fn(() => chain),
    whereRaw: jest.fn(() => chain),
    join: jest.fn(() => chain),
    leftJoin: jest.fn(() => chain),
    modify: jest.fn(() => chain),
    orderBy: jest.fn(() => chain),
    orderByRaw: jest.fn(() => chain),
    limit: jest.fn(() => chain),
    offset: jest.fn(() => chain),
    sum: jest.fn(() => chain),
    first: jest.fn(async () => (Array.isArray(result) ? result[0] || null : result)),
    select: jest.fn(async () => (Array.isArray(result) ? result : (result ? [result] : []))),
  };
  return chain;
}

describe('GATE_CALL_SCREEN_POP dark-by-default and admin-only isolation', () => {
  const savedGate = process.env.GATE_CALL_SCREEN_POP;
  beforeEach(() => {
    delete process.env.GATE_CALL_SCREEN_POP;
    mockRole.role = 'admin';
    mockDb.mockReset();
  });
  afterAll(() => {
    if (savedGate === undefined) delete process.env.GATE_CALL_SCREEN_POP;
    else process.env.GATE_CALL_SCREEN_POP = savedGate;
  });

  test('dark by default: /active returns enabled:false with zero DB queries and /:callId returns 404', async () => {
    const active = await getJson('/api/admin/call-screen-pop/active');
    expect(active.status).toBe(200);
    expect(active.body).toEqual({ ok: true, enabled: false, calls: [] });
    const detail = await getJson(`/api/admin/call-screen-pop/${CALL_ID}`);
    expect(detail.status).toBe(404);
    expect(detail.body).toEqual({ ok: false, enabled: false });
    expect(mockDb).not.toHaveBeenCalled();
  });

  test('technician role is hard-blocked 403 even when GATE_CALL_SCREEN_POP=true', async () => {
    process.env.GATE_CALL_SCREEN_POP = 'true';
    mockRole.role = 'technician';
    const active = await getJson('/api/admin/call-screen-pop/active');
    expect(active.status).toBe(403);
    const detail = await getJson(`/api/admin/call-screen-pop/${CALL_ID}`);
    expect(detail.status).toBe(403);
    expect(mockDb).not.toHaveBeenCalled();
  });

  test('/times is closed while dark and to technicians, and needs a real point', async () => {
    const at = '/api/admin/call-screen-pop/times';
    expect((await getJson(`${at}?lat=27.58&lng=-82.42`)).status).toBe(404);
    process.env.GATE_CALL_SCREEN_POP = 'true';
    expect((await getJson(at)).status).toBe(400);
    expect((await getJson(`${at}?lat=abc&lng=-82.42`)).status).toBe(400);
    expect((await getJson(`${at}?leadId=1`)).status).toBe(400);
    expect((await getJson(`${at}?lat=27.58&lng=-82.42&serviceId=1`)).status).toBe(400);
    expect((await getJson(`${at}?lat=27.58&lng=-82.42&customerId=1`)).status).toBe(400);
    expect((await getJson(`${at}?lat=27.58&lng=-82.42&propertyId=1`)).status).toBe(400);
    expect(await getJson(`${at}?lat=0&lng=0`)).toEqual({ status: 200, body: { ok: true, best_slots: [] } });
    mockRole.role = 'technician';
    expect((await getJson(`${at}?lat=27.58&lng=-82.42`)).status).toBe(403);
    expect(mockDb).not.toHaveBeenCalled();
  });

  test('notifyInboundCallScreenPop is a complete no-op while dark', async () => {
    const io = { to: jest.fn(() => ({ emit: jest.fn() })) };
    const push = { sendToAdmins: jest.fn() };
    const res = await notifyInboundCallScreenPop({ callSid: 'CA123', stage: 'ring', db: mockDb, io, push });
    expect(res).toEqual({ skipped: 'gate_off' });
    expect(mockDb).not.toHaveBeenCalled();
    expect(io.to).not.toHaveBeenCalled();
    expect(push.sendToAdmins).not.toHaveBeenCalled();
  });

  test('spam guard: known customer pushes on ring (adminOnly); unknown caller stays silent on ring and pushes on answered', async () => {
    process.env.GATE_CALL_SCREEN_POP = 'true';
    const emit = jest.fn();
    const io = { to: jest.fn(() => ({ emit })) };
    const push = { sendToAdmins: jest.fn(async () => ({ sent: 1 })) };

    // Known customer on ring -> socket emit to admins:only + adminOnly push
    const knownDb = jest.fn((table) => {
      if (table === 'call_log') return makeChain({ id: CALL_ID, twilio_call_sid: 'CA-KNOWN', customer_id: 'cust-1', from_phone: '+19415550101', status: 'ringing', created_at: new Date().toISOString() });
      if (table === 'customers') return makeChain({ id: 'cust-1', first_name: 'Tom', last_name: 'Miller', address_line1: '1240 Palm Ct', city: 'Bradenton', zip: '34211' });
      return makeChain([]);
    });
    const r1 = await notifyInboundCallScreenPop({ callSid: 'CA-KNOWN', stage: 'ring', db: knownDb, io, push });
    expect(r1).toMatchObject({ ok: true, emitted: true, pushed: true, caller_type: 'existing' });
    expect(io.to).toHaveBeenCalledWith('admins:only');
    expect(ADMIN_ROOM).toBe('admins:only');
    expect(emit).toHaveBeenCalledWith(SCREEN_POP_EVENT, expect.objectContaining({ call_id: CALL_ID, caller_name: 'Tom Miller', stage: 'ring' }));
    expect(push.sendToAdmins).toHaveBeenCalledWith(expect.objectContaining({ title: 'Incoming call: Tom Miller', priority: 'high', ephemeral: true }), { adminOnly: true });

    // Unknown caller on ring -> completely silent (zero socket popup, zero push — blocks spam!)
    push.sendToAdmins.mockClear();
    io.to.mockClear();
    const unknownDb = jest.fn((table) => {
      if (table === 'call_log') return makeChain({ id: CALL_ID, twilio_call_sid: 'CA-UNK', customer_id: null, from_phone: '+19415550199', status: 'ringing', created_at: new Date().toISOString() });
      return makeChain([]);
    });
    const r2 = await notifyInboundCallScreenPop({ callSid: 'CA-UNK', stage: 'ring', db: unknownDb, io, push });
    expect(r2).toMatchObject({ ok: true, emitted: false, pushed: false, caller_type: 'new' });
    expect(io.to).not.toHaveBeenCalled();
    expect(push.sendToAdmins).not.toHaveBeenCalled();

    // Unknown caller after Press 1 ('answered') -> adminOnly push fires!
    const r3 = await notifyInboundCallScreenPop({ callSid: 'CA-UNK', stage: 'answered', db: unknownDb, io, push });
    expect(r3).toMatchObject({ ok: true, emitted: true, pushed: true, caller_type: 'new' });
    expect(push.sendToAdmins).toHaveBeenCalledWith(expect.objectContaining({ title: 'Answered call: +19415550199' }), { adminOnly: true });
  });
});

describe('call end signal', () => {
  const savedGate = process.env.GATE_CALL_SCREEN_POP;
  beforeEach(() => { process.env.GATE_CALL_SCREEN_POP = 'true'; });
  afterAll(() => {
    if (savedGate === undefined) delete process.env.GATE_CALL_SCREEN_POP;
    else process.env.GATE_CALL_SCREEN_POP = savedGate;
  });
  const endCall = async (row) => {
    const emit = jest.fn();
    const io = { to: jest.fn(() => ({ emit })) };
    const chain = makeChain(row);
    const db = jest.fn(() => chain);
    const res = await notifyInboundCallEnded({ callSid: 'CA-END', db, io });
    return { res, emit, io, db, chain };
  };

  test('goes to the admin room on its own event with only the call id and hang-up time', async () => {
    const { res, emit, io, chain } = await endCall({ id: CALL_ID, customer_id: 'cust-1', from_phone: '+19415550101', status: 'completed', created_at: '2035-01-02T15:00:00Z', metadata: { ended_at: '2035-01-02T15:04:00.000Z' } });
    expect(res).toEqual({ ok: true, emitted: true });
    expect(io.to).toHaveBeenCalledWith(ADMIN_ROOM);
    expect(SCREEN_POP_END_EVENT).not.toBe(SCREEN_POP_EVENT);
    expect(emit.mock.calls).toEqual([[SCREEN_POP_END_EVENT, { call_id: CALL_ID, ended_at: '2035-01-02T15:04:00.000Z' }]]);
    expect(chain.where).toHaveBeenCalledWith({ twilio_call_sid: 'CA-END' });
    expect(chain.where).toHaveBeenCalledWith({ direction: 'inbound' });
    expect(chain.whereRaw).toHaveBeenCalledWith(expect.stringMatching(/^NOT /));
  });

  test('does nothing while the gate is off', async () => {
    delete process.env.GATE_CALL_SCREEN_POP;
    const { res, io, db } = await endCall({ id: CALL_ID });
    expect(res).toEqual({ skipped: 'gate_off' });
    expect(db).not.toHaveBeenCalled();
    expect(io.to).not.toHaveBeenCalled();
  });

  test('a call saved without a Twilio time still gives a reconnecting card its closing time', async () => {
    const row = { id: CALL_ID, customer_id: null, from_phone: '+19415550101', status: 'completed', created_at: '2035-01-02T15:00:00Z', metadata: { hangup_seen_at: '2035-01-02T15:04:00.000Z' } };
    const detail = await buildScreenPopForCall(row, { now: new Date('2035-01-02T15:30:00Z'), db: jest.fn(() => makeChain([])) });
    expect(detail).toMatchObject({ state: 'ended', ended_at: '2035-01-02T15:04:00.000Z' });
    // The list measures its 15 minutes from the same time, not from the start of a call with no length.
    const accepted = { ...row, duration_seconds: 0, metadata: { ...row.metadata, forward_acceptance: { accepted_at: '2035-01-02T15:00:08Z' } } };
    const activeAt = async (now) => (await listActiveScreenPopCalls({ now: new Date(now), db: jest.fn((table) => makeChain(table === 'call_log' ? [accepted] : [])) })).calls;
    expect(await activeAt('2035-01-02T15:18:00Z')).toMatchObject([{ call_id: CALL_ID, state: 'ended', ended_at: '2035-01-02T15:04:00.000Z' }]);
    expect(await activeAt('2035-01-02T15:20:00Z')).toEqual([]);
    // A row first written when the call ended started earlier than it was written.
    const late = { ...accepted, created_at: '2035-01-02T15:04:00Z', duration_seconds: 240, metadata: { ...accepted.metadata, source: 'status_callback', inserted_on_status: 'completed' } };
    expect((await buildScreenPopForCall(late, { now: new Date('2035-01-02T15:05:00Z'), db: jest.fn(() => makeChain([])) })).started_at).toEqual(new Date('2035-01-02T15:00:00Z'));
    accepted.status = 'in-progress'; // a late write put the finished call back in flight
    expect(await activeAt('2035-01-02T15:20:00Z')).toEqual([]);
  });

  test('uses the current time when the row has no hang-up stamp, and stays silent when no call matches', async () => {
    const before = Date.now();
    const { emit } = await endCall({ id: CALL_ID, status: 'no-answer', created_at: '2035-01-02T15:00:00Z', metadata: {} });
    expect(Date.parse(emit.mock.calls[0][1].ended_at)).toBeGreaterThanOrEqual(before);
    const none = await endCall(null);
    expect(none.res).toEqual({ skipped: 'not_found' });
    expect(none.emit).not.toHaveBeenCalled();
  });

  test('a missed dial with no hang-up stamp gives the card no closing time (the caller may be leaving a voicemail)', async () => {
    const row = { id: CALL_ID, customer_id: null, from_phone: '+19415550101', status: 'no-answer', created_at: '2035-01-02T15:00:00Z', metadata: {} };
    const now = new Date('2035-01-02T15:01:00Z');
    expect(await buildScreenPopForCall(row, { now, db: jest.fn(() => makeChain([])) })).toMatchObject({ state: 'ended', ended_at: null });
  });
});

describe('a call labeled spam or a wrong number', () => {
  const savedGate = process.env.GATE_CALL_SCREEN_POP;
  beforeEach(() => { process.env.GATE_CALL_SCREEN_POP = 'true'; });
  afterAll(() => {
    if (savedGate === undefined) delete process.env.GATE_CALL_SCREEN_POP;
    else process.env.GATE_CALL_SCREEN_POP = savedGate;
  });
  const cleared = async (invalidReason) => {
    const emit = jest.fn();
    await clearLabeledCall({ callId: CALL_ID, invalidReason, io: { to: jest.fn(() => ({ emit })) } });
    return emit.mock.calls;
  };

  test.each(['spam', 'solicitor', 'wrong_number'])('%s clears the card', async (reason) => {
    expect(await cleared(reason)).toEqual([[SCREEN_POP_CLEAR_EVENT, { call_id: CALL_ID }]]);
  });

  test.each([null, 'out_of_area', 'service_not_offered', 'silent'])('%s leaves the card up', async (reason) => {
    expect(await cleared(reason)).toEqual([]);
  });

  test('saving the label clears the card, and a label that was not saved does not', async () => {
    const emit = jest.fn();
    const sockets = jest.spyOn(require('../sockets'), 'getIo').mockReturnValue({ to: () => ({ emit }) });
    const dbSaving = (update) => jest.fn(() => ({ where: () => ({ update }) }));
    await stampInvalidReason(dbSaving(async () => { throw new Error('connection reset'); }), CALL_ID, { legacy: { is_spam: true } });
    expect(emit).not.toHaveBeenCalled();
    await stampInvalidReason(dbSaving(async () => 1), CALL_ID, { legacy: { is_spam: true } });
    expect(emit.mock.calls).toEqual([[SCREEN_POP_CLEAR_EVENT, { call_id: CALL_ID }]]);
    sockets.mockRestore();
  });

  test('sends nothing while the gate is off', async () => {
    delete process.env.GATE_CALL_SCREEN_POP;
    expect(await cleared('spam')).toEqual([]);
  });
});

describe("an open lead's address", () => {
  test.each([
    ['100 Example Ct', '100 Example Ct'],
    ['100 Example Ct, Parrish, FL 34219, USA', '100 Example Ct'],
    ['100 Example Ct, FL 34219', '100 Example Ct'],
    ['100 Example Ct, Unit 4, parrish, FL', '100 Example Ct, Unit 4'],
    [null, ''],
  ])('%s keeps its street and unit only', (address, line1) => {
    expect(leadPlace({ address, city: 'Parrish', zip: '34219' })).toEqual({ line1, city: 'Parrish', state: 'FL', zip: '34219' });
  });
});

describe('where a call came from', () => {
  const sourceOf = async (to_phone, metadata = {}, customer = null, over = {}) => {
    const row = { id: CALL_ID, customer_id: customer?.id || null, from_phone: '+19415550101', to_phone, status: 'completed', created_at: '2035-01-02T15:00:00Z', metadata, ...over };
    const db = jest.fn((table) => makeChain(customer && table === 'customers' ? customer : []));
    return (await buildScreenPopForCall(row, { now: new Date('2035-01-02T15:01:00Z'), db, findSlotsFn: async () => ({ slots: [] }) })).source;
  };

  test.each([
    ['+19413840224', { numberType: 'gbp_tracking', location: 'GBP — Parrish' }, { kind: 'google_business', label: 'Google Business, Parrish' }],
    ['+19412691697', { numberType: 'google_ads' }, { kind: 'google_ads', label: 'Google Ads' }],
    ['+19418775491', { numberType: 'facebook' }, { kind: 'meta_ads', label: 'Meta Ads' }],
    ['+19412135203', { numberType: 'domain_tracking' }, { kind: 'website', label: 'Website, Palmetto' }],
    ['+19412542617', { numberType: 'domain_tracking' }, { kind: 'website', label: 'Website' }],
    // Shared lines: the website, Local Services and some Google Ads calls all ring these, so no source is claimed.
    ['+19413187612', { numberType: 'location' }, { kind: 'unknown', label: 'Bradenton line' }],
    ['+19412975749', { numberType: 'domain_tracking' }, { kind: 'unknown', label: 'Waves Main Line' }],
    ['+19415550000', {}, null],
  ])('%s %j', async (to, metadata, expected) => {
    expect(await sourceOf(to, metadata)).toEqual(expected);
  });

  test.each([
    [{ google_ads_call_resource_name: 'customers/1/callViews/2' }, 'Google Ads'],
    [{ _lsa_matched: true }, 'Google LSA'],
  ])('a call Google confirmed on a shared line names Google: %j', async (confirmed, label) => {
    expect(await sourceOf('+19413187612', { numberType: 'location' }, null, confirmed)).toEqual({ kind: 'google_ads', label });
  });

  test('is left off for a customer', async () => {
    expect(await sourceOf('+19413840224', { numberType: 'gbp_tracking' }, { id: 'cust-1', first_name: 'Tom', last_name: 'Miller' })).toBeNull();
  });
});

describe('Priority 1 & Priority 2 pure logic and builder', () => {
  test('pickFiveBestSlots picks 5 lowest-drive slots and preserves the true earliest morning slot even when a later hour has lower drive', () => {
    const slots = [
      { date: '2035-01-02', start_time: '09:00', end_time: '10:00', detour_minutes: 28, technician: { id: 't1', name: 'Adam' } },
      { date: '2035-01-02', start_time: '16:00', end_time: '17:00', detour_minutes: 15, technician: { id: 't1', name: 'Adam' } },
      { date: '2035-01-03', start_time: '09:00', end_time: '10:00', detour_minutes: 4, technician: { id: 't1', name: 'Adam' } },
      { date: '2035-01-04', start_time: '10:00', end_time: '11:00', detour_minutes: 6, technician: { id: 't1', name: 'Adam' } },
      { date: '2035-01-05', start_time: '11:00', end_time: '12:00', detour_minutes: 8, technician: { id: 't1', name: 'Adam' } },
      { date: '2035-01-06', start_time: '12:00', end_time: '13:00', detour_minutes: 10, technician: { id: 't1', name: 'Adam' } },
      { date: '2035-01-07', start_time: '13:00', end_time: '14:00', detour_minutes: 12, technician: { id: 't1', name: 'Adam' } },
    ];
    const picked = pickFiveBestSlots(slots);
    expect(picked).toHaveLength(5);
    expect(picked[0]).toMatchObject({ date: '2035-01-03', detour_minutes: 4, is_best: true, drive_source: 'estimate' });
    expect(picked[4]).toMatchObject({ date: '2035-01-02', window_start: '09:00', soonest_pinned: true });
  });

  test('deriveUnansweredTexts respects draft linkage (ai_approved answers linked inbound, ignores click_followup/reminders/failed)', () => {
    const draftMap = new Map([
      ['d1111111-1111-4111-8111-111111111111', { id: 'd1111111-1111-4111-8111-111111111111', intent: 'reply', sms_log_id: 'in-answered' }],
      ['d2222222-2222-4222-8222-222222222222', { id: 'd2222222-2222-4222-8222-222222222222', intent: 'click_followup', sms_log_id: 'in-open' }],
    ]);
    const rows = [
      { id: 'out-1', direction: 'outbound', message_type: 'reminder', status: 'delivered', message_body: 'Reminder: visit tomorrow', created_at: '2035-01-02T14:30:00Z' },
      { id: 'out-2', direction: 'outbound', message_type: 'manual', status: 'failed', message_body: 'Failed reply', created_at: '2035-01-02T14:20:00Z' },
      { id: 'out-3', direction: 'outbound', message_type: 'ai_approved', status: 'delivered', metadata: { draft_id: 'd2222222-2222-4222-8222-222222222222' }, message_body: 'Checking in on quote', created_at: '2035-01-02T14:15:00Z' },
      { id: 'out-4', direction: 'outbound', message_type: 'ai_approved', status: 'delivered', metadata: { draft_id: 'd1111111-1111-4111-8111-111111111111' }, message_body: 'Yes we can', created_at: '2035-01-02T14:10:00Z' },
      { id: 'in-answered', direction: 'inbound', message_type: 'inbound', message_body: 'Already answered by linked draft', created_at: '2035-01-02T14:05:00Z' },
      { id: 'in-open', direction: 'inbound', message_type: 'inbound', message_body: 'Gate code 4821 — can you spray the pool cage too?', created_at: '2035-01-02T14:00:00Z' },
      { id: 'out-5', direction: 'outbound', message_type: 'manual', status: 'delivered', message_body: 'See you Friday!', created_at: '2035-01-02T12:00:00Z' },
      { id: 'in-old', direction: 'inbound', message_type: 'inbound', message_body: 'Earlier answered message', created_at: '2035-01-02T11:00:00Z' },
    ];
    const res = deriveUnansweredTexts(rows, draftMap);
    expect(res).toHaveLength(1);
    expect(res[0].text).not.toContain('4821');
    expect(res[0].text).toContain('pool cage');
  });

  test('buildScreenPopForCall returns Priority 1 open visits + 5 free slots and Priority 2 open questions + previous context', async () => {
    const findSlotsFn = jest.fn(async (opts) => {
      expect(opts.providerTravel).toBe(false);
      expect(opts.waterCrossingCalibration).toBe(true);
      expect(opts.includeBlackoutDates).toBe(false);
      return {
        slots: [
          { date: '2035-01-03', start_time: '09:00', end_time: '10:00', latest_start_min: 660, detour_minutes: 6, technician: { id: 't1', name: 'Adam' } },
        ],
      };
    });
    const guardSlotsFn = jest.fn(async (slots, opts) => {
      expect(opts.every).toBe(true);
      expect(opts.perTech).toBe(true);
      // Simulates gap-walking past an occupied 09:00 unassigned visit to clear 10:00 hour
      return { every: [{ ...slots[0], start_time: '10:00', end_time: '11:00' }], ranked: [] };
    });
    const fakeDb = jest.fn((table) => {
      if (table === 'customers') return makeChain({ id: 'cust-1', first_name: 'Tom', last_name: 'Miller', address_line1: '1240 Palm Ct', city: 'Bradenton', zip: '34211', latitude: 27.49, longitude: -82.57, waveguard_tier: 'silver', property_sqft: 6200 });
      if (table === 'customer_properties') return makeChain([]);
      if (table === 'scheduled_services as ss') return makeChain([{ id: 'visit-1', scheduled_date: '2035-01-11', window_start: '10:00:00', window_end: '12:00:00', service_type: 'Quarterly Pest', status: 'confirmed', technician_name: 'Adam' }]);
      if (table === 'sms_log') return makeChain([{ direction: 'inbound', message_body: 'Can you spray the pool cage too?', created_at: '2035-01-02T12:00:00Z' }]);
      if (table === 'call_commitments as cc') return makeChain([{ id: 'cm-1', party: 'waves', kind: 'send_estimate', description: 'Send 9x Lawn Care quote', due_at: null }]);
      if (table === 'call_log') return makeChain([{ id: 'prev-call', call_summary: 'Asked about chinch bugs in front yard', created_at: '2034-12-28T15:00:00Z' }]);
      if (table === 'estimates') return makeChain([{ id: 'est-1', status: 'draft', service_interest: 'Lawn Care', annual_total: 492 }]);
      if (table === 'invoices') return makeChain([
        { id: 'inv-1', status: 'sent', total: '150.00', credit_applied: '20.00', amount_paid: '30.00', payer_id: null, scheduled_send_error: null, payer_statement_id: null },
        { id: 'inv-held', status: 'sent', total: '200.00', credit_applied: '0', amount_paid: '0', payer_id: null, scheduled_send_error: chemicalAddonHoldStamp(), payer_statement_id: null },
        { id: 'inv-stmt', status: 'sent', total: '90.00', credit_applied: '0', amount_paid: '0', payer_id: null, scheduled_send_error: null, payer_statement_id: 'stmt-1' },
        { id: 'inv-2', status: 'draft', total: '500.00', credit_applied: '0', amount_paid: '0', payer_id: null, scheduled_send_error: null, payer_statement_id: null },
      ]);
      if (table === 'scheduled_services') return makeChain({ scheduled_date: '2034-10-14', service_type: 'Quarterly Pest' });
      if (table === 'property_preferences') return makeChain({ pets_secured_plan: 'Two dogs in backyard' });
      if (table === 'home_people as h') return makeChain([{ id: 'cust-2', first_name: 'Pat', last_name: 'Renter', phone: '+19415550199', pipeline_stage: 'new_lead', home_id: 'cust-1', role: 'tenant', source: 'agent' }]);
      return makeChain([]);
    });
    fakeDb.raw = (sql) => sql;

    const detail = await buildScreenPopForCall(
      { id: CALL_ID, customer_id: 'cust-1', from_phone: '+19415550101', status: 'completed', created_at: '2035-01-02T15:00:00Z', duration_seconds: 300 },
      { now: new Date('2035-01-02T15:10:00Z'), db: fakeDb, findSlotsFn, guardSlotsFn },
    );
    expect(detail.state).toBe('ended');
    expect(detail.caller_name).toBe('Tom Miller');
    expect(detail.open_visits).toHaveLength(1);
    expect(detail.open_visits[0]).toMatchObject({ id: 'visit-1', service_type: 'Quarterly Pest', technician_name: 'Adam' });
    expect(detail.best_slots).toHaveLength(1);
    expect(detail.best_slots[0]).toMatchObject({ date: '2035-01-03', window_start: '10:00', is_best: true });
    expect(detail.open_questions.map((q) => q.kind)).toEqual(['unanswered_text', 'open_commitment']);
    expect(detail.previous_context.recent_calls[0].summary).toContain('chinch bugs');
    expect(detail.previous_context.open_estimates[0].price_summary).toBe('$492/yr');
    expect(detail.previous_context.balance_due).toBe(100);
    expect(detail.previous_context.property_notes).toEqual(['Pets: Two dogs in backyard']);
    // A name and a role: no phone, bill, note or code of the other person.
    expect(detail.home_people).toEqual([{ name: 'Pat Renter', role: 'Tenant', is_home: true }]);
  });

  test('with two homes, the card names the people at the picked one, and a person whose home is not known', async () => {
    const person = (id, first_name, address_key, home_id = 'cust-1') => ({ id, first_name, last_name: 'Fixture', home_id, role: 'tenant', source: 'person', address_key });
    const tables = {
      customers: { id: 'cust-1', first_name: 'Tom', last_name: 'Miller', address_line1: '1240 Palm Ct' },
      customer_properties: [{ id: 'prop-1', address_line1: '1240 Palm Ct', address_key: 'palm', latitude: '27.5', longitude: '-82.5' }, { id: 'prop-2', address_line1: '810 Bayview Dr', address_line2: 'Unit 4', address_key: 'bay', latitude: '27.6', longitude: '-82.6' }],
      'home_people as h': [person('a', 'Ann', 'palm'), person('b', 'Bob', 'bay'), person('c', 'Cy', null), person('d', 'Dee', 'palm', 'd')],
    };
    const fakeDb = jest.fn((table) => makeChain(tables[table] || []));
    fakeDb.raw = (sql) => sql;
    const detail = await buildScreenPopForCall(
      { id: CALL_ID, customer_id: 'cust-1', from_phone: '+19415550101', status: 'completed', created_at: '2035-01-02T15:00:00Z', duration_seconds: 300 },
      { now: new Date('2035-01-02T15:10:00Z'), db: fakeDb, propertyId: 'prop-2', findSlotsFn: async () => ({ slots: [] }), guardSlotsFn: async () => ({ every: [], ranked: [] }) },
    );
    expect(detail.selected_property_id).toBe('prop-2');
    expect(detail.place).toEqual({ lat: 27.6, lng: -82.6 });
    expect(detail.customer.address).toBe('810 Bayview Dr, Unit 4');
    expect(detail.home_people.map(({ name }) => name)).toEqual(['Bob Fixture', 'Cy Fixture']);
  });

  test('listActiveScreenPopCalls keeps long live calls and measures ended-call 15m grace from hang-up (not updated_at)', async () => {
    process.env.GATE_CALL_SCREEN_POP = 'true';
    const now = new Date('2035-01-02T15:10:00Z');
    const fakeDb = jest.fn((table) => {
      if (table === 'call_log') {
        return makeChain([
          // Long 35-minute staff-accepted live call stays visible even if live transcription stream stopped
          { id: '33333333-3333-4333-8333-333333333333', customer_id: null, from_phone: '+19415550100', status: 'in-progress', created_at: '2035-01-02T14:35:00Z', metadata: { forward_acceptance: { accepted_at: '2035-01-02T14:35:05Z' }, live_transcription: { live_at: '2035-01-02T14:35:10Z', stopped_at: '2035-01-02T14:40:00Z' } } },
          // Unanswered unknown ringing call is suppressed (anti-spam)
          { id: '44444444-4444-4444-8444-444444444444', customer_id: null, from_phone: '+19415550199', status: 'ringing', created_at: '2035-01-02T15:09:30Z', metadata: {} },
          // AI-agent / voicemail completed unknown call (positive duration, NO staff acceptance) is suppressed
          { id: '55555555-5555-4555-8555-555555555555', customer_id: null, from_phone: '+19415550188', status: 'completed', created_at: '2035-01-02T15:02:00Z', duration_seconds: 120, metadata: { ended_at: '2035-01-02T15:04:00Z' } },
          // Staff-accepted call ended 6 minutes ago via metadata.ended_at -> kept
          { id: CALL_ID, customer_id: null, from_phone: '+19415550101', status: 'completed', created_at: '2035-01-02T15:00:00Z', duration_seconds: 240, metadata: { forward_acceptance: { accepted_at: '2035-01-02T15:00:08Z' }, ended_at: '2035-01-02T15:04:00Z' } },
          // Ended 25 minutes ago -> dropped
          { id: '22222222-2222-4222-8222-222222222222', customer_id: null, from_phone: '+19415550102', status: 'completed', created_at: '2035-01-02T14:42:00Z', duration_seconds: 180, metadata: { forward_acceptance: { accepted_at: '2035-01-02T14:42:08Z' }, ended_at: '2035-01-02T14:45:00Z' } },
        ]);
      }
      return makeChain([]);
    });
    const res = await listActiveScreenPopCalls({ now, db: fakeDb });
    expect(res.enabled).toBe(true);
    expect(res.calls.map((c) => [c.call_id, c.state, c.ended_at])).toEqual([
      ['33333333-3333-4333-8333-333333333333', 'live', null],
      [CALL_ID, 'ended', '2035-01-02T15:04:00Z'],
    ]);
    delete process.env.GATE_CALL_SCREEN_POP;
  });
});
