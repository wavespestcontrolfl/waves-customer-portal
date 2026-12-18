'use strict';

jest.mock('../models/db', () => jest.fn());

jest.mock('../utils/customer-comms-lock', () => ({
  withCustomerCommsLock: jest.fn(async (dbConn, _customerId, fn) => fn(dbConn)),
}));

jest.mock('../utils/cron-lock', () => ({
  getHeldConnection: jest.fn(() => null),
}));

jest.mock('../services/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));

const db = require('../models/db');
const { sameDayReminderDigestLive } = require('../config/feature-gates');
const {
  MAX_DIGEST_BODY_CHARS,
  isPureGsm7,
  buildDigestBody,
  buildDigestAuditMeta,
  runSameDayReminderDigests,
  hasDeliveredDigestReminder,
} = require('../services/same-day-reminder-digest');

function makeReminder(overrides = {}) {
  return {
    id: overrides.id || 'ar-1',
    customer_id: overrides.customer_id || 'cust-1',
    scheduled_service_id: overrides.scheduled_service_id || 'svc-1',
    appointment_time: overrides.appointment_time || '2026-12-16T17:00:00.000Z', // 12:00 PM EST
    created_at: overrides.created_at || '2026-12-01T15:00:00.000Z',
    cancelled: false,
    confirmation_sent: true,
    windows_preclosed: false,
    suppressed_by_sibling: false,
    reminder_72h_sent: false,
    reminder_24h_sent: false,
    move_hold_until: null,
    ...overrides,
  };
}

function makeService(overrides = {}) {
  const propId = overrides.property_id || 'prop-1';
  return {
    id: overrides.id || 'svc-1',
    customer_id: overrides.customer_id || 'cust-1',
    status: 'confirmed',
    visit_id: null,
    property_id: propId,
    technician_id: 'tech-1',
    service_address_line1: overrides.service_address_line1 !== undefined ? overrides.service_address_line1 : `101 ${propId} Oak St`,
    service_address_line2: overrides.service_address_line2 || null,
    customer_confirmed: true,
    source_action: 'recurring',
    customer_pick_by: null,
    last_auto_dispatch_at: null,
    window_start: overrides.window_start || '12:00:00',
    is_held: false,
    ...overrides,
  };
}

function mockDbFor({ servicesById = {}, lockedRows = null, deliveredAuditRows = [], templatesByKey = {} } = {}) {
  const updates = [];
  const makeQuery = (table) => {
    const state = { whereObj: {}, whereInIds: null, apptTime: null };
    const chain = {
      join() { return chain; },
      where(arg1, arg2) {
        if (typeof arg1 === 'object' && arg1 !== null) Object.assign(state.whereObj, arg1);
        else if (arg1 === 'appointment_time') state.apptTime = arg2;
        return chain;
      },
      whereIn(_col, ids) { state.whereInIds = ids; return chain; },
      whereNotNull() { return chain; },
      whereRaw() { return chain; },
      orderBy() { return chain; },
      limit() { return chain; },
      first: jest.fn(async () => {
        if (table === 'sms_templates') return templatesByKey[state.whereObj.template_key] || null;
        if (table === 'scheduled_services') {
          const svc = servicesById[state.whereObj.id];
          if (!svc) return null;
          if (state.whereObj.customer_id && svc.customer_id !== state.whereObj.customer_id) return null;
          return svc;
        }
        return null;
      }),
      select: jest.fn(async () => {
        if (table === 'messaging_audit_log') return deliveredAuditRows;
        if (table === 'appointment_reminders as ar') {
          if (lockedRows) return lockedRows;
          return (state.whereInIds || []).map((id) => {
            const svc = Object.values(servicesById).find((s) => s._arId === id) || {};
            return {
              id,
              appointment_time: svc._apptTime || '2026-12-16T17:00:00.000Z',
              status: svc.status || 'confirmed',
              visit_id: svc.visit_id ?? null,
              property_id: svc.property_id ?? null,
              service_address_line1: svc.service_address_line1 ?? null,
              service_address_line2: svc.service_address_line2 ?? null,
              service_address_zip: svc.service_address_zip ?? null,
              is_held: svc.is_held === true,
            };
          });
        }
        return [];
      }),
      update: jest.fn(async (patch) => {
        updates.push({ table, whereObj: { ...state.whereObj }, apptTime: state.apptTime, patch });
        return 1;
      }),
    };
    return chain;
  };
  db.mockImplementation((table) => makeQuery(table));
  return { updates };
}

function makeHelpers(overrides = {}) {
  const sentMessages = [];
  const visitOnlyCalls = [];
  const handOffCalls = [];
  const helpers = {
    REMINDER_BLOCKING_STATUSES: new Set(['cancelled', 'completed', 'skipped', 'no_show', 'rescheduled']),
    heldColumn: () => ['is_held'],
    rowIsHeld: (svc) => svc?.is_held === true,
    isStreetLevelHoldVisit: jest.fn(async () => false),
    isBookedAfterNoPick: jest.fn(() => false),
    holdFreshCallBookedRow: jest.fn(() => false),
    getReminderPrefs: jest.fn(async () => ({
      unavailable: false,
      smsEnabled: true,
      emailEnabled: true,
      serviceReminder72h: true,
      serviceReminder24h: true,
      reminder72hChannel: 'sms',
      reminder72hChannelExplicit: false,
      reminder24hChannel: 'sms',
      raw: { appointment_notify_primary: true },
    })),
    resolve72hChannel: jest.fn(async (ch) => ch),
    reminder24hWillSend: jest.fn((p) => Boolean(p?.serviceReminder24h && p?.smsEnabled)),
    callbackNumberHoldActiveForVisit: jest.fn(async () => false),
    resolveNoticeContacts: jest.fn(async (customer) => ({
      contacts: [{ name: customer.first_name, phone: customer.phone, role: 'primary' }],
      allowedContacts: [{ name: customer.first_name, phone: customer.phone, role: 'primary' }],
    })),
    lastTenDigits: (p) => String(p || '').replace(/\D/g, '').slice(-10),
    reminderSendWindowHold: jest.fn(() => false),
    liveReminderServiceLabel: jest.fn(async () => 'Quarterly Pest Control'),
    formatArrivalWindow: jest.fn((dt) => {
      const hr = new Date(dt).getUTCHours() - 5;
      const fmt = (h) => `${h % 12 || 12}:00 ${h >= 12 ? 'PM' : 'AM'}`;
      return `between ${fmt(hr)} and ${fmt(hr + 2)}`;
    }),
    dayOnlyForSend: jest.fn(async () => false),
    appointmentSendHeld: jest.fn(async () => false),
    heldCardForScheduledService: jest.fn(async () => null),
    lawnPrevisitLineForVisit: jest.fn(async () => ''),
    getCustomerAndTech: jest.fn(async (id) => ({
      customer: { id, first_name: 'Alex', phone: '+19415550100', line_type: 'mobile' },
      techName: 'Tech',
    })),
    safeSendAppointment: jest.fn(async (customer, _prefs, renderBody, messageType, purpose, metaExtra, sendOptions) => {
      const body = await renderBody({ name: customer.first_name, phone: customer.phone });
      sentMessages.push({ customerId: customer.id, body, messageType, purpose, metaExtra, sendOptions });
      if (sendOptions?.sendOutcome) {
        sendOptions.sendOutcome.providerAccepted = true;
        sendOptions.sendOutcome.servedPhones = [customer.phone];
      }
      return true;
    }),
    firstNameFrom: (name) => String(name || '').trim().split(/\s+/)[0] || '',
    dispatchVisitOnlyLeg: jest.fn(async (args) => { visitOnlyCalls.push(args); }),
    handOffToOffice: jest.fn(async (...args) => { handOffCalls.push(args); return true; }),
    ...overrides,
  };
  return { helpers, sentMessages, visitOnlyCalls, handOffCalls };
}

describe('GATE_SAME_DAY_REMINDER_DIGEST & same-day-reminder-digest', () => {
  const prevGate = process.env.GATE_SAME_DAY_REMINDER_DIGEST;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.GATE_SAME_DAY_REMINDER_DIGEST = 'true';
  });

  afterAll(() => {
    if (prevGate === undefined) delete process.env.GATE_SAME_DAY_REMINDER_DIGEST;
    else process.env.GATE_SAME_DAY_REMINDER_DIGEST = prevGate;
  });

  test('gate is strict === "true" and dark by default', () => {
    expect(sameDayReminderDigestLive({})).toBe(false);
    expect(sameDayReminderDigestLive({ GATE_SAME_DAY_REMINDER_DIGEST: '1' })).toBe(false);
    expect(sameDayReminderDigestLive({ GATE_SAME_DAY_REMINDER_DIGEST: 'shadow' })).toBe(false);
    expect(sameDayReminderDigestLive({ GATE_SAME_DAY_REMINDER_DIGEST: 'true' })).toBe(true);
  });

  test('gate OFF returns empty handled sets with zero DB or SMS calls', async () => {
    delete process.env.GATE_SAME_DAY_REMINDER_DIGEST;
    const { helpers, sentMessages } = makeHelpers();
    const res = await runSameDayReminderDigests({
      reminders: [makeReminder({ id: 'ar-1' }), makeReminder({ id: 'ar-2', scheduled_service_id: 'svc-2' })],
      now: new Date('2026-12-13T17:00:00.000Z'),
      results: { sent72h: 0, sent24h: 0, skipped: 0, errors: 0 },
      helpers,
    });
    expect(res.handled72.size).toBe(0);
    expect(res.handled24.size).toBe(0);
    expect(db).not.toHaveBeenCalled();
    expect(sentMessages).toHaveLength(0);
  });

  test('3-property same-day account sends ONE 72h GSM-7 list with addresses + units and marks all 3 sent after delivery', async () => {
    const r1 = makeReminder({ id: 'ar-1', scheduled_service_id: 'svc-1', appointment_time: '2026-12-16T17:00:00.000Z' });
    const r2 = makeReminder({ id: 'ar-2', scheduled_service_id: 'svc-2', appointment_time: '2026-12-16T18:00:00.000Z' });
    const r3 = makeReminder({ id: 'ar-3', scheduled_service_id: 'svc-3', appointment_time: '2026-12-16T19:00:00.000Z' });
    const { updates } = mockDbFor({
      servicesById: {
        'svc-1': makeService({ id: 'svc-1', property_id: 'p1', service_address_line1: '101 Oak St', _arId: 'ar-1', _apptTime: r1.appointment_time }),
        'svc-2': makeService({ id: 'svc-2', property_id: 'p2', service_address_line1: '202 Pine Ave', service_address_line2: 'Unit B', _arId: 'ar-2', _apptTime: r2.appointment_time }),
        'svc-3': makeService({ id: 'svc-3', property_id: 'p3', service_address_line1: '303 Maple Dr', _arId: 'ar-3', _apptTime: r3.appointment_time }),
      },
    });
    const { helpers, sentMessages, visitOnlyCalls } = makeHelpers();
    const results = { sent72h: 0, sent24h: 0, skipped: 0, errors: 0 };

    const handled = await runSameDayReminderDigests({
      reminders: [r3, r1, r2],
      now: new Date('2026-12-13T17:00:00.000Z'),
      results,
      helpers,
    });

    expect(results.sent72h).toBe(1);
    expect([...handled.handled72].sort()).toEqual(['ar-1', 'ar-2', 'ar-3']);
    expect(sentMessages).toHaveLength(1);
    const msg = sentMessages[0];
    expect(msg.messageType).toBe('reminder_72h');
    expect(msg.purpose).toBe('appointment_reminder_72h');
    expect(msg.sendOptions.noDeferredQueue).toBe(true);
    expect(isPureGsm7(msg.body)).toBe(true);
    expect(msg.body).toContain('Hi Alex, you have 3 Waves services on Wednesday, December 16:');
    expect(msg.body).toContain('- 101 Oak St: Quarterly Pest Control, between 12:00 PM and 2:00 PM');
    expect(msg.body).toContain('- 202 Pine Ave, Unit B: Quarterly Pest Control, between 1:00 PM and 3:00 PM');
    expect(msg.body).toContain('- 303 Maple Dr: Quarterly Pest Control, between 2:00 PM and 4:00 PM');
    expect(msg.body).toContain('Need a change? Reply here or call.');
    expect(msg.body).not.toMatch(/https?:\/\//);
    expect(msg.metaExtra.digest_service_ids).toEqual(['svc-1', 'svc-2', 'svc-3']);
    expect(msg.metaExtra.linked_scheduled_service_ids).toEqual(['svc-1', 'svc-2', 'svc-3']);
    expect(typeof msg.sendOptions.preDispatchCheck).toBe('function');
    expect(await msg.sendOptions.preDispatchCheck()).toEqual({ ok: true });
    expect(updates).toHaveLength(3);
    expect(updates[0].whereObj.customer_id).toBe('cust-1');
    expect(visitOnlyCalls).toHaveLength(3);
    expect(visitOnlyCalls[0].servedPhones).not.toBe(visitOnlyCalls[1].servedPhones);
  });

  test('same-home multi-service at different start times omits repeated street address', async () => {
    const r1 = makeReminder({ id: 'ar-1', scheduled_service_id: 'svc-1', appointment_time: '2026-12-16T13:00:00.000Z' });
    const r2 = makeReminder({ id: 'ar-2', scheduled_service_id: 'svc-2', appointment_time: '2026-12-16T14:00:00.000Z' });
    mockDbFor({
      servicesById: {
        'svc-1': makeService({ id: 'svc-1', property_id: 'p1', service_address_line1: '100 Elm Ct', _arId: 'ar-1', _apptTime: r1.appointment_time }),
        'svc-2': makeService({ id: 'svc-2', property_id: 'p1', service_address_line1: '100 Elm Ct', _arId: 'ar-2', _apptTime: r2.appointment_time }),
      },
    });
    const labels = { 'svc-1': 'Monthly Lawn Care', 'svc-2': 'Bi-Monthly Tree & Shrub Care' };
    const { helpers, sentMessages } = makeHelpers({
      getCustomerAndTech: jest.fn(async (id) => ({ customer: { id, first_name: 'Jordan', phone: '+19415550101', line_type: 'mobile' } })),
      liveReminderServiceLabel: jest.fn(async (r) => labels[r.scheduled_service_id]),
    });
    const results = { sent72h: 0, sent24h: 0, skipped: 0, errors: 0 };

    await runSameDayReminderDigests({
      reminders: [r1, r2],
      now: new Date('2026-12-13T13:00:00.000Z'),
      results,
      helpers,
    });

    expect(results.sent72h).toBe(1);
    expect(sentMessages[0].body).toContain('- Monthly Lawn Care, between 8:00 AM and 10:00 AM');
    expect(sentMessages[0].body).toContain('- Bi-Monthly Tree & Shrub Care, between 9:00 AM and 11:00 AM');
    expect(sentMessages[0].body).not.toContain('100 Elm Ct');
  });

  test('24h digest defers until LATEST member enters <= 24.25h and falls back per-row if waiting would miss 8 PM ET', async () => {
    const r1 = makeReminder({ id: 'ar-1', scheduled_service_id: 'svc-1', appointment_time: '2026-12-16T13:00:00.000Z', reminder_72h_sent: true }); // 8 AM EST
    const r2 = makeReminder({ id: 'ar-2', scheduled_service_id: 'svc-2', appointment_time: '2026-12-16T20:00:00.000Z', reminder_72h_sent: true }); // 3 PM EST
    mockDbFor({
      servicesById: {
        'svc-1': makeService({ id: 'svc-1', property_id: 'p1', _arId: 'ar-1', _apptTime: r1.appointment_time }),
        'svc-2': makeService({ id: 'svc-2', property_id: 'p1', _arId: 'ar-2', _apptTime: r2.appointment_time }),
      },
    });
    const { helpers, sentMessages } = makeHelpers();
    const results = { sent72h: 0, sent24h: 0, skipped: 0, errors: 0 };

    // 8 AM day before: 3 PM visit is 31h out, due at 2:45 PM (< 8 PM) -> defers both
    const early = await runSameDayReminderDigests({ reminders: [r1, r2], now: new Date('2026-12-15T13:00:00.000Z'), results, helpers });
    expect(sentMessages).toHaveLength(0);
    expect([...early.handled24].sort()).toEqual(['ar-1', 'ar-2']);

    // 2:45 PM day before: 3 PM visit is 24.25h out -> sends ONE 24h list
    const ready = await runSameDayReminderDigests({ reminders: [r1, r2], now: new Date('2026-12-15T19:45:00.000Z'), results, helpers });
    expect(results.sent24h).toBe(1);
    expect(sentMessages).toHaveLength(1);
    expect([...ready.handled24].sort()).toEqual(['ar-1', 'ar-2']);

    // Late evening visit (9 PM EST tomorrow -> 24.25h out is 8:45 PM today > 8 PM cutoff): falls back per-row!
    const rLate = makeReminder({ id: 'ar-3', scheduled_service_id: 'svc-3', appointment_time: '2026-12-17T02:00:00.000Z', reminder_72h_sent: true }); // 9 PM EST Dec 16
    mockDbFor({
      servicesById: {
        'svc-1': makeService({ id: 'svc-1', property_id: 'p1', _arId: 'ar-1', _apptTime: r1.appointment_time }),
        'svc-3': makeService({ id: 'svc-3', property_id: 'p1', _arId: 'ar-3', _apptTime: rLate.appointment_time }),
      },
    });
    const lateRes = await runSameDayReminderDigests({ reminders: [r1, rLate], now: new Date('2026-12-15T19:30:00.000Z'), results, helpers });
    expect(sentMessages).toHaveLength(1);
    expect(lateRes.handled24.size).toBe(0);
  });

  test('NEVER merges across different customer_ids sharing the same phone', async () => {
    const r1 = makeReminder({ id: 'ar-1', customer_id: 'cust-A', scheduled_service_id: 'svc-1', appointment_time: '2026-12-16T17:00:00.000Z' });
    const r2 = makeReminder({ id: 'ar-2', customer_id: 'cust-B', scheduled_service_id: 'svc-2', appointment_time: '2026-12-16T18:00:00.000Z' });
    mockDbFor({
      servicesById: {
        'svc-1': makeService({ id: 'svc-1', customer_id: 'cust-A', property_id: 'p1' }),
        'svc-2': makeService({ id: 'svc-2', customer_id: 'cust-B', property_id: 'p2' }),
      },
    });
    const { helpers, sentMessages } = makeHelpers();
    const handled = await runSameDayReminderDigests({
      reminders: [r1, r2],
      now: new Date('2026-12-13T17:00:00.000Z'),
      results: { sent72h: 0, sent24h: 0, skipped: 0, errors: 0 },
      helpers,
    });
    expect(sentMessages).toHaveLength(0);
    expect(handled.handled72.size).toBe(0);
  });

  test('rechecks customer ownership under lock and aborts if a member was reassigned or moved', async () => {
    const r1 = makeReminder({ id: 'ar-1', scheduled_service_id: 'svc-1', appointment_time: '2026-12-16T17:00:00.000Z' });
    const r2 = makeReminder({ id: 'ar-2', scheduled_service_id: 'svc-2', appointment_time: '2026-12-16T18:00:00.000Z' });
    // Locked query returns only 1 of 2 rows (simulating reassignment/cancellation under lock)
    const { updates } = mockDbFor({
      servicesById: {
        'svc-1': makeService({ id: 'svc-1', property_id: 'p1' }),
        'svc-2': makeService({ id: 'svc-2', property_id: 'p2' }),
      },
      lockedRows: [{ id: 'ar-1', appointment_time: r1.appointment_time, status: 'confirmed', visit_id: null, is_held: false }],
    });
    const { helpers, sentMessages } = makeHelpers();
    const handled = await runSameDayReminderDigests({
      reminders: [r1, r2],
      now: new Date('2026-12-13T17:00:00.000Z'),
      results: { sent72h: 0, sent24h: 0, skipped: 0, errors: 0 },
      helpers,
    });
    expect(sentMessages).toHaveLength(0);
    expect(updates).toHaveLength(0);
    expect([...handled.handled72].sort()).toEqual(['ar-1', 'ar-2']);
  });

  test('excludes short-notice (<72h) bookings and card-hold visits from digest', async () => {
    const r1 = makeReminder({ id: 'ar-1', scheduled_service_id: 'svc-1', appointment_time: '2026-12-16T17:00:00.000Z', created_at: '2026-12-01T15:00:00.000Z' });
    const rShort = makeReminder({ id: 'ar-2', scheduled_service_id: 'svc-2', appointment_time: '2026-12-16T18:00:00.000Z', created_at: '2026-12-14T10:00:00.000Z' }); // <72h before appt
    mockDbFor({
      servicesById: {
        'svc-1': makeService({ id: 'svc-1', property_id: 'p1', _arId: 'ar-1', _apptTime: r1.appointment_time }),
        'svc-2': makeService({ id: 'svc-2', property_id: 'p2', _arId: 'ar-2', _apptTime: rShort.appointment_time }),
      },
    });
    const { helpers, sentMessages } = makeHelpers();
    const resShort = await runSameDayReminderDigests({
      reminders: [r1, rShort],
      now: new Date('2026-12-13T17:00:00.000Z'),
      results: { sent72h: 0, sent24h: 0, skipped: 0, errors: 0 },
      helpers,
    });
    expect(sentMessages).toHaveLength(0);
    expect(resShort.handled72.size).toBe(0);

    // Card-hold visit is excluded so it keeps its visit-bound disclosure; DB read errors fail closed
    const r2 = makeReminder({ id: 'ar-2', scheduled_service_id: 'svc-2', appointment_time: '2026-12-16T18:00:00.000Z' });
    const { helpers: cardH, sentMessages: mCard } = makeHelpers({
      heldCardForScheduledService: jest.fn(async (sid) => (sid === 'svc-2' ? { id: 'hold-1' } : null)),
    });
    const resCard = await runSameDayReminderDigests({
      reminders: [r1, r2],
      now: new Date('2026-12-13T17:00:00.000Z'),
      results: { sent72h: 0, sent24h: 0, skipped: 0, errors: 0 },
      helpers: cardH,
    });
    expect(mCard).toHaveLength(0);
    expect(resCard.handled72.size).toBe(0);

    const { helpers: cardErrH, sentMessages: mCardErr } = makeHelpers({
      heldCardForScheduledService: jest.fn(async () => { throw new Error('card_hold lookup unavailable'); }),
    });
    const cardErrResults = { sent72h: 0, sent24h: 0, skipped: 0, errors: 0 };
    const resCardErr = await runSameDayReminderDigests({
      reminders: [r1, r2],
      now: new Date('2026-12-13T17:00:00.000Z'),
      results: cardErrResults,
      helpers: cardErrH,
    });
    expect(mCardErr).toHaveLength(0);
    expect(resCardErr.handled72.size).toBe(0);
    expect(cardErrResults.errors).toBe(1);
  });

  test('uncertain throw during send retains sent mark and notifies office; transient non-send leaves rows unmarked', async () => {
    const r1 = makeReminder({ id: 'ar-1', scheduled_service_id: 'svc-1', appointment_time: '2026-12-16T17:00:00.000Z' });
    const r2 = makeReminder({ id: 'ar-2', scheduled_service_id: 'svc-2', appointment_time: '2026-12-16T18:00:00.000Z' });
    const { updates: u1 } = mockDbFor({
      servicesById: {
        'svc-1': makeService({ id: 'svc-1', property_id: 'p1', _arId: 'ar-1', _apptTime: r1.appointment_time }),
        'svc-2': makeService({ id: 'svc-2', property_id: 'p2', _arId: 'ar-2', _apptTime: r2.appointment_time }),
      },
    });
    const { helpers: hUncertain, handOffCalls } = makeHelpers({
      safeSendAppointment: jest.fn(async (c, _p, renderBody) => {
        await renderBody({ name: c.first_name, phone: c.phone });
        throw new Error('network timeout after handoff');
      }),
    });
    const resUncertain = await runSameDayReminderDigests({
      reminders: [r1, r2],
      now: new Date('2026-12-13T17:00:00.000Z'),
      results: { sent72h: 0, sent24h: 0, skipped: 0, errors: 0 },
      helpers: hUncertain,
    });
    expect([...resUncertain.handled72].sort()).toEqual(['ar-1', 'ar-2']);
    expect(u1.filter((u) => u.patch.reminder_72h_sent === true)).toHaveLength(2);
    expect(handOffCalls).toHaveLength(1);
    expect(handOffCalls[0][1]).toContain('customer cust-1');
    expect(handOffCalls[0][1]).not.toContain('Alex');

    // Pre-handoff throw (before renderBody) leaves rows unmarked for retry
    const { updates: uPre } = mockDbFor({
      servicesById: {
        'svc-1': makeService({ id: 'svc-1', property_id: 'p1', _arId: 'ar-1', _apptTime: r1.appointment_time }),
        'svc-2': makeService({ id: 'svc-2', property_id: 'p2', _arId: 'ar-2', _apptTime: r2.appointment_time }),
      },
    });
    const { helpers: hPre, handOffCalls: hoPre } = makeHelpers({
      safeSendAppointment: jest.fn(async () => { throw new Error('pre-dispatch db failure'); }),
    });
    const resPre = await runSameDayReminderDigests({
      reminders: [r1, r2],
      now: new Date('2026-12-13T17:00:00.000Z'),
      results: { sent72h: 0, sent24h: 0, skipped: 0, errors: 0 },
      helpers: hPre,
    });
    expect(uPre).toHaveLength(0);
    expect(hoPre).toHaveLength(0);
    expect([...resPre.handled72].sort()).toEqual(['ar-1', 'ar-2']);

    // Post-accept throw with providerOutcome.deliveryOutcome='accepted' marks sent and dispatches visit-only legs
    const { updates: uAcc } = mockDbFor({
      servicesById: {
        'svc-1': makeService({ id: 'svc-1', property_id: 'p1', _arId: 'ar-1', _apptTime: r1.appointment_time }),
        'svc-2': makeService({ id: 'svc-2', property_id: 'p2', _arId: 'ar-2', _apptTime: r2.appointment_time }),
      },
    });
    const { helpers: hAcc, visitOnlyCalls: voAcc, handOffCalls: hoAcc } = makeHelpers({
      safeSendAppointment: jest.fn(async () => {
        const err = new Error('post-accept audit write failed');
        err.providerOutcome = { deliveryOutcome: 'accepted' };
        throw err;
      }),
    });
    const resAccResults = { sent72h: 0, sent24h: 0, skipped: 0, errors: 0 };
    await runSameDayReminderDigests({
      reminders: [r1, r2], now: new Date('2026-12-13T17:00:00.000Z'), results: resAccResults, helpers: hAcc,
    });
    expect(resAccResults.sent72h).toBe(1);
    expect(uAcc.filter((u) => u.patch.reminder_72h_sent === true)).toHaveLength(2);
    expect(voAcc).toHaveLength(2);
    expect(hoAcc).toHaveLength(0);

    // Quiet-hours reject leaves DB rows unmarked (0 updates) and defers this tick
    const { updates: u2 } = mockDbFor({
      servicesById: {
        'svc-1': makeService({ id: 'svc-1', property_id: 'p1', _arId: 'ar-1', _apptTime: r1.appointment_time }),
        'svc-2': makeService({ id: 'svc-2', property_id: 'p2', _arId: 'ar-2', _apptTime: r2.appointment_time }),
      },
    });
    const { helpers: hHold } = makeHelpers({
      safeSendAppointment: jest.fn(async (_c, _p, _r, _mt, _pu, _m, opts) => {
        opts.sendOutcome.blockedCode = 'QUIET_HOURS_HOLD';
        return false;
      }),
    });
    const resHold = await runSameDayReminderDigests({
      reminders: [r1, r2],
      now: new Date('2026-12-13T17:00:00.000Z'),
      results: { sent72h: 0, sent24h: 0, skipped: 0, errors: 0 },
      helpers: hHold,
    });
    expect(u2).toHaveLength(0);
    expect([...resHold.handled72].sort()).toEqual(['ar-1', 'ar-2']);
  });

  test('excludes suppressed_by_sibling, respects recipient buckets, isolates held visits, and enforces 900-char cap', async () => {
    const r1 = makeReminder({ id: 'ar-1', scheduled_service_id: 'svc-1', appointment_time: '2026-12-16T17:00:00.000Z' });
    const rSup = makeReminder({ id: 'ar-2', scheduled_service_id: 'svc-2', suppressed_by_sibling: true });
    const { helpers, sentMessages } = makeHelpers();
    const resSup = await runSameDayReminderDigests({
      reminders: [r1, rSup],
      now: new Date('2026-12-13T17:00:00.000Z'),
      results: { sent72h: 0, sent24h: 0, skipped: 0, errors: 0 },
      helpers,
    });
    expect(sentMessages).toHaveLength(0);
    expect(resSup.handled72.size).toBe(0);

    // Held sibling does not starve 2 healthy siblings
    const r2 = makeReminder({ id: 'ar-2', scheduled_service_id: 'svc-2', appointment_time: '2026-12-16T18:00:00.000Z' });
    const r3 = makeReminder({ id: 'ar-3', scheduled_service_id: 'svc-3', appointment_time: '2026-12-16T19:00:00.000Z' });
    mockDbFor({
      servicesById: {
        'svc-1': makeService({ id: 'svc-1', property_id: 'p1', service_address_line1: '111 First St', _arId: 'ar-1', _apptTime: r1.appointment_time }),
        'svc-2': makeService({ id: 'svc-2', property_id: 'p2', service_address_line1: '222 Second St', is_held: true, _arId: 'ar-2', _apptTime: r2.appointment_time }),
        'svc-3': makeService({ id: 'svc-3', property_id: 'p3', service_address_line1: '333 Third St', _arId: 'ar-3', _apptTime: r3.appointment_time }),
      },
    });
    const handledHeld = await runSameDayReminderDigests({
      reminders: [r1, r2, r3],
      now: new Date('2026-12-13T17:00:00.000Z'),
      results: { sent72h: 0, sent24h: 0, skipped: 0, errors: 0 },
      helpers,
    });
    expect(sentMessages).toHaveLength(1);
    expect([...handledHeld.handled72].sort()).toEqual(['ar-1', 'ar-3']);
    expect(sentMessages[0].body).not.toContain('222 Second St');

    // Over 900 chars returns null
    const longMembers = Array.from({ length: 12 }, (_, idx) => ({
      r: makeReminder({ id: `ar-${idx}`, scheduled_service_id: `svc-${idx}` }),
      apptTime: new Date(Date.UTC(2026, 11, 16, 13 + idx, 0)),
      address: `${1000 + idx} Long Subdivision Parkway Boulevard East Unit ${idx}`,
      serviceLabel: 'Quarterly General Pest Control & Rodent Bait Station Service',
      windowPhrase: 'between 12:00 PM and 2:00 PM',
      dayOnly: false,
    }));
    expect(buildDigestBody({ tier: '72h', firstName: 'Alex', members: longMembers, multiProperty: true })).toBeNull();
    expect(MAX_DIGEST_BODY_CHARS).toBe(900);
  });

  test('per-bullet dayOnly omits window only for day-only member', () => {
    const members = [
      {
        r: makeReminder({ id: 'ar-1', scheduled_service_id: 'svc-1' }),
        apptTime: new Date('2026-12-16T17:00:00.000Z'),
        address: '101 Oak St',
        serviceLabel: 'Quarterly Pest Control',
        windowPhrase: 'between 12:00 PM and 2:00 PM',
        dayOnly: true,
      },
      {
        r: makeReminder({ id: 'ar-2', scheduled_service_id: 'svc-2' }),
        apptTime: new Date('2026-12-16T18:00:00.000Z'),
        address: '202 Pine Ave',
        serviceLabel: 'One-Time Mosquito',
        windowPhrase: 'between 1:00 PM and 3:00 PM',
        dayOnly: false,
      },
    ];
    const body = buildDigestBody({ tier: '72h', firstName: 'Alex', members, multiProperty: true });
    expect(body).toContain('- 101 Oak St: Quarterly Pest Control\n');
    expect(body).toContain('- 202 Pine Ave: One-Time Mosquito, between 1:00 PM and 3:00 PM');
    expect(body).toContain("We'll text your arrival window the day before.");

    const meta = buildDigestAuditMeta('72h', members);
    expect(meta.digest_members[0]).toMatchObject({ scheduled_service_id: 'svc-1', rendered_slot_ms: null, window_unknown: true, promise_level: 'day', promised_date: '2026-12-16' });
    expect(meta.digest_members[1]).toEqual({ scheduled_service_id: 'svc-2', rendered_slot_ms: new Date('2026-12-16T18:00:00.000Z').getTime() });
  });

  test('no-show-detector loadPromiseEvents and promisedVisitIds cover secondary digest members', async () => {
    const { loadPromiseEvents, promisedVisitIds } = require('../services/no-show-detector');
    const slot1 = new Date('2026-12-16T17:00:00.000Z').getTime();
    const slot2 = new Date('2026-12-16T18:00:00.000Z').getTime();
    const auditRow = {
      id: 'mal-1',
      appointment_id: 'svc-1',
      meta_visit_id: 'svc-1',
      purpose: 'appointment_reminder_24h',
      sent_at: new Date('2026-12-15T18:00:00.000Z'),
      digest_members: [
        { scheduled_service_id: 'svc-1', rendered_slot_ms: slot1 },
        { scheduled_service_id: 'svc-2', rendered_slot_ms: slot2 },
      ],
      metadata: {
        scheduled_service_id: 'svc-1',
        rendered_slot_ms: slot1,
        digest_members: [
          { scheduled_service_id: 'svc-1', rendered_slot_ms: slot1 },
          { scheduled_service_id: 'svc-2', rendered_slot_ms: slot2 },
        ],
      },
    };
    const fakeConn = (table) => {
      const chain = {};
      for (const m of ['join', 'leftJoin', 'where', 'whereIn', 'whereRaw', 'whereBetween', 'whereNull', 'whereNotNull', 'orWhereRaw', 'orderBy', 'distinct']) {
        chain[m] = () => chain;
      }
      chain.select = () => Promise.resolve(table === 'messaging_audit_log as a' || table === 'messaging_audit_log' ? [auditRow] : []);
      return chain;
    };
    fakeConn.raw = (sql) => sql;

    const recalled = await promisedVisitIds(fakeConn, { now: new Date('2026-12-16T19:00:00.000Z') });
    expect(recalled).toEqual(expect.arrayContaining(['svc-1', 'svc-2']));

    const events = await loadPromiseEvents(fakeConn, ['svc-1', 'svc-2'], { now: new Date('2026-12-16T15:00:00.000Z') });
    const byVisit = Object.fromEntries(events.map((e) => [e.visit_id, e]));
    expect(byVisit['svc-1'].start_at).toBe(new Date(slot1).toISOString());
    expect(byVisit['svc-2'].start_at).toBe(new Date(slot2).toISOString());
  });

  test('bounced digest SMS recovers emails only for owned, active, unmoved members', async () => {
    const AppointmentEmail = require('../services/appointment-email');
    const sendEmailSpy = jest.spyOn(AppointmentEmail, 'sendAppointmentReminderEmail')
      .mockResolvedValue({ ok: true, messageId: 'em-1' });
    const AppointmentReminders = require('../services/appointment-reminders');

    const slot1 = new Date('2026-12-16T17:00:00.000Z');
    const slot2 = new Date('2026-12-16T18:00:00.000Z');
    const slot3Moved = new Date('2026-12-19T18:00:00.000Z');
    const rowsBySid = {
      'svc-1': { scheduled_service_id: 'svc-1', customer_id: 'cust-1', status: 'confirmed', appointment_time: slot1.toISOString(), service_type: 'Quarterly Pest Control', cancelled: false },
      'svc-2': { scheduled_service_id: 'svc-2', customer_id: 'cust-1', status: 'confirmed', appointment_time: slot2.toISOString(), service_type: 'Quarterly Pest Control', cancelled: true },
      'svc-3': { scheduled_service_id: 'svc-3', customer_id: 'cust-1', status: 'confirmed', appointment_time: slot3Moved.toISOString(), service_type: 'Quarterly Pest Control', cancelled: false },
      'svc-4': { scheduled_service_id: 'svc-4', customer_id: 'cust-1', status: 'confirmed', appointment_time: new Date('2026-12-16T19:00:00.000Z').toISOString(), service_type: 'Quarterly Pest Control', cancelled: false },
      'svc-5': { scheduled_service_id: 'svc-5', customer_id: 'cust-other', status: 'confirmed', appointment_time: new Date('2026-12-16T19:30:00.000Z').toISOString(), service_type: 'Quarterly Pest Control', cancelled: false },
      'svc-6': { scheduled_service_id: 'svc-6', customer_id: 'cust-1', status: 'cancelled', appointment_time: new Date('2026-12-16T20:00:00.000Z').toISOString(), service_type: 'Quarterly Pest Control', cancelled: false },
    };

    db.mockImplementation((table) => {
      const state = { whereObj: {} };
      const chain = {
        where(arg) { if (typeof arg === 'object' && arg) Object.assign(state.whereObj, arg); return chain; },
        orderBy() { return chain; },
        first: jest.fn(async () => {
          if (table === 'messaging_audit_log') {
            return {
              channel: 'sms',
              purpose: 'appointment_reminder_24h',
              customer_id: 'cust-1',
              metadata: {
                scheduled_service_id: 'svc-1',
                rendered_slot_ms: slot1.getTime(),
                digest_members: [
                  { scheduled_service_id: 'svc-1', rendered_slot_ms: slot1.getTime() },
                  { scheduled_service_id: 'svc-2', rendered_slot_ms: slot2.getTime() },
                  { scheduled_service_id: 'svc-3', rendered_slot_ms: new Date('2026-12-16T18:30:00.000Z').getTime() },
                  { scheduled_service_id: 'svc-4', rendered_slot_ms: new Date('2026-12-16T19:00:00.000Z').getTime() },
                  { scheduled_service_id: 'svc-5', rendered_slot_ms: new Date('2026-12-16T19:30:00.000Z').getTime() },
                  { scheduled_service_id: 'svc-6', rendered_slot_ms: new Date('2026-12-16T20:00:00.000Z').getTime() },
                ],
              },
            };
          }
          if (table === 'customers') return { id: 'cust-1', first_name: 'Alex', phone: '+19415550100', email: 'alex@example.com', line_type: 'mobile' };
          if (table === 'appointment_reminders') {
            const row = rowsBySid[state.whereObj.scheduled_service_id];
            return row && (!state.whereObj.customer_id || row.customer_id === state.whereObj.customer_id) ? row : null;
          }
          if (table === 'scheduled_services') {
            const row = rowsBySid[state.whereObj.id];
            return row && (!state.whereObj.customer_id || row.customer_id === state.whereObj.customer_id) ? { id: row.scheduled_service_id, status: row.status, is_held: false } : null;
          }
          return null;
        }),
      };
      return chain;
    });

    await AppointmentReminders.handleUndeliveredSms({ sid: 'SM-digest-bounce', status: 'undelivered', errorCode: '30005', to: '+19415550100' });

    expect(sendEmailSpy).toHaveBeenCalledTimes(2);
    expect(sendEmailSpy.mock.calls.map((c) => c[0].scheduledServiceId)).toEqual(['svc-1', 'svc-4']);
    sendEmailSpy.mockRestore();
  });

  test('non-throwing dispatchUncertain and post-accept DB commit failure both suppress per-row resend and alert office', async () => {
    const { withCustomerCommsLock } = require('../utils/customer-comms-lock');
    const r1 = makeReminder({ id: 'ar-1', scheduled_service_id: 'svc-1', appointment_time: '2026-12-16T17:00:00.000Z' });
    const r2 = makeReminder({ id: 'ar-2', scheduled_service_id: 'svc-2', appointment_time: '2026-12-16T18:00:00.000Z' });
    const { updates } = mockDbFor({
      servicesById: {
        'svc-1': makeService({ id: 'svc-1', property_id: 'p1', _arId: 'ar-1', _apptTime: r1.appointment_time }),
        'svc-2': makeService({ id: 'svc-2', property_id: 'p2', _arId: 'ar-2', _apptTime: r2.appointment_time }),
      },
    });
    const { helpers: hUncertain, handOffCalls: ho1 } = makeHelpers({
      safeSendAppointment: jest.fn(async (_c, _p, _r, _mt, _pu, _m, opts) => {
        opts.sendOutcome.dispatchUncertain = true;
        return false;
      }),
    });
    const res1 = await runSameDayReminderDigests({
      reminders: [r1, r2], now: new Date('2026-12-13T17:00:00.000Z'),
      results: { sent72h: 0, sent24h: 0, skipped: 0, errors: 0 }, helpers: hUncertain,
    });
    expect([...res1.handled72].sort()).toEqual(['ar-1', 'ar-2']);
    expect(updates.filter((u) => u.patch.reminder_72h_sent === true)).toHaveLength(2);
    expect(ho1).toHaveLength(1);

    // Post-accept DB commit failure still suppresses per-row resend and hands off to office
    withCustomerCommsLock.mockImplementationOnce(async (dbConn, _cid, fn) => {
      await fn(dbConn);
      throw new Error('commit failed after provider accept');
    });
    const { helpers: hCommitFail, handOffCalls: ho2 } = makeHelpers();
    const res2 = await runSameDayReminderDigests({
      reminders: [r1, r2], now: new Date('2026-12-13T17:00:00.000Z'),
      results: { sent72h: 0, sent24h: 0, skipped: 0, errors: 0 }, helpers: hCommitFail,
    });
    expect([...res2.handled72].sort()).toEqual(['ar-1', 'ar-2']);
    expect(ho2).toHaveLength(1);

    // hasDeliveredDigestReminder checks customer-scoped digest_service_ids
    const fakeConn = () => {
      const chain = {};
      for (const m of ['where', 'whereIn', 'whereNotNull', 'whereRaw']) chain[m] = () => chain;
      chain.first = jest.fn(async () => ({ id: 'mal-1' }));
      return chain;
    };
    expect(await hasDeliveredDigestReminder(fakeConn, { customerId: 'cust-1', serviceIds: ['svc-2'] })).toBe(true);
  });

  test('second scan reconciles prior delivered digest even when the group shrank to 1 remaining visit', async () => {
    const r1 = makeReminder({ id: 'ar-1', scheduled_service_id: 'svc-1', appointment_time: '2026-12-16T17:00:00.000Z' });
    const r2 = makeReminder({ id: 'ar-2', scheduled_service_id: 'svc-2', appointment_time: '2026-12-16T18:00:00.000Z' });
    const deliveredAuditRows = [{
      customer_id: 'cust-1',
      metadata: {
        digest_members: [
          { scheduled_service_id: 'svc-1', rendered_slot_ms: new Date(r1.appointment_time).getTime() },
          { scheduled_service_id: 'svc-2', rendered_slot_ms: new Date(r2.appointment_time).getTime() },
        ],
      },
    }];
    const { updates } = mockDbFor({
      servicesById: {
        'svc-1': makeService({ id: 'svc-1', property_id: 'p1', _arId: 'ar-1', _apptTime: r1.appointment_time }),
        'svc-2': makeService({ id: 'svc-2', property_id: 'p2', _arId: 'ar-2', _apptTime: r2.appointment_time }),
      },
      deliveredAuditRows,
    });
    const { helpers, sentMessages } = makeHelpers();
    // Only r1 remains (r2 cancelled after prior digest succeeded & DB commit rolled back)
    const res = await runSameDayReminderDigests({
      reminders: [r1], now: new Date('2026-12-13T17:00:00.000Z'),
      results: { sent72h: 0, sent24h: 0, skipped: 0, errors: 0 }, helpers,
    });
    expect(sentMessages).toHaveLength(0);
    expect(updates.filter((u) => u.patch.reminder_72h_sent === true)).toHaveLength(1);
    expect([...res.handled72]).toEqual(['ar-1']);
  });

  test('preDispatchCheck guards secondary slot moves, day-only 24h opt-out, and retryable non-send falls back per-row', async () => {
    const r1 = makeReminder({ id: 'ar-1', scheduled_service_id: 'svc-1', appointment_time: '2026-12-16T17:00:00.000Z' });
    const r2 = makeReminder({ id: 'ar-2', scheduled_service_id: 'svc-2', appointment_time: '2026-12-16T18:00:00.000Z' });
    mockDbFor({
      servicesById: {
        'svc-1': makeService({ id: 'svc-1', property_id: 'p1', _arId: 'ar-1', _apptTime: r1.appointment_time }),
        'svc-2': makeService({ id: 'svc-2', property_id: 'p2', _arId: 'ar-2', _apptTime: r2.appointment_time }),
      },
    });
    let preCheckSlot = null;
    const { helpers: hSlot } = makeHelpers({
      appointmentSendHeld: jest.fn(async (sid) => sid === 'svc-2'),
      safeSendAppointment: jest.fn(async (_c, _p, _r, _mt, _pu, _m, opts) => {
        preCheckSlot = await opts.preDispatchCheck();
        opts.sendOutcome.retryable = true;
        return false;
      }),
    });
    const resSlot = await runSameDayReminderDigests({
      reminders: [r1, r2], now: new Date('2026-12-13T17:00:00.000Z'),
      results: { sent72h: 0, sent24h: 0, skipped: 0, errors: 0 }, helpers: hSlot,
    });
    expect(preCheckSlot).toEqual(expect.objectContaining({ ok: false, code: 'MOVE_HOLD' }));
    // Retryable definite non-send without a TRANSIENT_HOLDS code leaves rows unmarked so per-row / email fallback can run
    expect(resSlot.handled72.size).toBe(0);

    // Day-only 72h member aborts if 24h reminder is disabled before handoff
    let calls24 = 0;
    let preCheckDayOnly = null;
    const { helpers: hDayOnly } = makeHelpers({
      dayOnlyForSend: jest.fn(async () => true),
      reminder24hWillSend: jest.fn(() => ++calls24 <= 2),
      safeSendAppointment: jest.fn(async (_c, _p, _r, _mt, _pu, _m, opts) => {
        preCheckDayOnly = await opts.preDispatchCheck();
        return false;
      }),
    });
    await runSameDayReminderDigests({
      reminders: [r1, r2], now: new Date('2026-12-13T17:00:00.000Z'),
      results: { sent72h: 0, sent24h: 0, skipped: 0, errors: 0 }, helpers: hDayOnly,
    });
    expect(preCheckDayOnly).toEqual(expect.objectContaining({ ok: false, code: 'REMINDER_PREFERENCES_HOLD' }));
  });

  test('recordPromiseEvidenceFallback writes fallback evidence for secondary digest members when audit write fails', async () => {
    const noShow = require('../services/no-show-detector');
    const spy = jest.spyOn(noShow, 'recordSentWindowFallback').mockResolvedValue(true);
    const { _internals: { recordPromiseEvidenceFallback } } = require('../services/messaging/send-customer-message');
    const slot1 = new Date('2026-12-16T17:00:00.000Z').getTime();
    const slot2 = new Date('2026-12-16T18:00:00.000Z').getTime();
    await recordPromiseEvidenceFallback(
      {
        appointmentId: 'svc-1',
        renderedSlotMs: slot1,
        promisedWindowUnknown: false,
        metadata: {
          digest_members: [
            { scheduled_service_id: 'svc-1', rendered_slot_ms: slot1 },
            { scheduled_service_id: 'svc-2', rendered_slot_ms: slot2 },
            { scheduled_service_id: 'svc-3', rendered_slot_ms: null, window_unknown: true, promise_level: 'day' },
          ],
        },
      },
      { provider: 'twilio', providerMessageId: 'SM0123456789abcdef0123456789abcdef', sentAt: new Date('2026-12-15T18:00:00.000Z') },
      { id: null },
    );
    expect(spy).toHaveBeenCalledTimes(3);
    expect(spy.mock.calls.map((c) => [c[0].visitId, c[0].startAtMs, c[0].promiseLevel])).toEqual([
      ['svc-1', slot1, null],
      ['svc-2', slot2, null],
      ['svc-3', null, 'day'],
    ]);
    spy.mockRestore();
  });

  test('future >72.25h groups skip eligibility queries, partial delivery alerts office, same-day bounce time mismatch skips email, and legacy ZIP collision falls back per-row', async () => {
    // 1. Future >72.25h group does zero eligibility/DB queries
    const rFar1 = makeReminder({ id: 'ar-far-1', scheduled_service_id: 'svc-far-1', appointment_time: '2026-12-25T17:00:00.000Z' });
    const rFar2 = makeReminder({ id: 'ar-far-2', scheduled_service_id: 'svc-far-2', appointment_time: '2026-12-25T18:00:00.000Z' });
    const { helpers: hFar } = makeHelpers();
    const resFar = await runSameDayReminderDigests({
      reminders: [rFar1, rFar2], now: new Date('2026-12-13T17:00:00.000Z'),
      results: { sent72h: 0, sent24h: 0, skipped: 0, errors: 0 }, helpers: hFar,
    });
    expect(resFar.handled72.size).toBe(0);
    expect(hFar.getCustomerAndTech).not.toHaveBeenCalled();
    expect(db).not.toHaveBeenCalled();

    // 2. Partial multi-contact delivery (windowHeldAny / failedRecipients) hands off to office without PII
    const r1 = makeReminder({ id: 'ar-1', scheduled_service_id: 'svc-1', appointment_time: '2026-12-16T17:00:00.000Z' });
    const r2 = makeReminder({ id: 'ar-2', scheduled_service_id: 'svc-2', appointment_time: '2026-12-16T18:00:00.000Z' });
    mockDbFor({
      servicesById: {
        'svc-1': makeService({ id: 'svc-1', property_id: 'p1', _arId: 'ar-1', _apptTime: r1.appointment_time }),
        'svc-2': makeService({ id: 'svc-2', property_id: 'p2', _arId: 'ar-2', _apptTime: r2.appointment_time }),
      },
    });
    const { helpers: hPartial, handOffCalls } = makeHelpers({
      safeSendAppointment: jest.fn(async (c, _p, renderBody, _mt, _pu, _m, opts) => {
        await renderBody({ name: c.first_name, phone: c.phone });
        opts.sendOutcome.providerAccepted = true;
        opts.sendOutcome.windowHeldAny = true;
        opts.sendOutcome.failedRecipients = ['service contact'];
        return true;
      }),
    });
    await runSameDayReminderDigests({
      reminders: [r1, r2], now: new Date('2026-12-13T17:00:00.000Z'),
      results: { sent72h: 0, sent24h: 0, skipped: 0, errors: 0 }, helpers: hPartial,
    });
    expect(handOffCalls).toHaveLength(1);
    expect(handOffCalls[0][1]).toContain('customer cust-1');
    expect(handOffCalls[0][1]).not.toContain('Alex');

    // 3. Legacy properties with same street address in different ZIPs are distinct properties -> ambiguous display falls back per-row
    mockDbFor({
      servicesById: {
        'svc-1': makeService({ id: 'svc-1', property_id: null, service_address_line1: '101 Main St', service_address_zip: '34202', _arId: 'ar-1', _apptTime: r1.appointment_time }),
        'svc-2': makeService({ id: 'svc-2', property_id: null, service_address_line1: '101 Main St', service_address_zip: '34232', _arId: 'ar-2', _apptTime: r2.appointment_time }),
      },
    });
    const { helpers: hZip, sentMessages: mZip } = makeHelpers();
    const resZip = await runSameDayReminderDigests({
      reminders: [r1, r2], now: new Date('2026-12-13T17:00:00.000Z'),
      results: { sent72h: 0, sent24h: 0, skipped: 0, errors: 0 }, helpers: hZip,
    });
    expect(mZip).toHaveLength(0);
    expect(resZip.handled72.size).toBe(0);

    // 4. Same-day bounce after slot moved to a later hour on the SAME ET day skips stale email recovery
    const { recoverBouncedDigestSms } = require('../services/same-day-reminder-digest');
    const recoverSpy = jest.fn(async () => {});
    const slotOrig = new Date('2026-12-16T15:00:00.000Z');
    const slotSameDayMoved = new Date('2026-12-16T19:00:00.000Z');
    db.mockImplementation((table) => ({
      where() { return this; },
      first: jest.fn(async () => (table === 'appointment_reminders'
        ? { scheduled_service_id: 'svc-1', customer_id: 'cust-1', appointment_time: slotSameDayMoved.toISOString(), service_type: 'Quarterly Pest', cancelled: false }
        : { id: 'svc-1', status: 'confirmed', is_held: false })),
    }));
    await recoverBouncedDigestSms({
      audit: { metadata: { digest_members: [{ scheduled_service_id: 'svc-1', rendered_slot_ms: slotOrig.getTime() }, { scheduled_service_id: 'svc-2', rendered_slot_ms: slotOrig.getTime() }] } },
      kind: '24h', customerId: 'cust-1',
      helpers: {
        heldColumn: () => ['is_held'], rowIsHeld: () => false,
        REMINDER_BLOCKING_STATUSES: new Set(['cancelled']),
        bouncedOccurrenceDate: () => '2026-12-16',
        smsServiceLabelStored: (s) => s,
        recoverBouncedNotice: recoverSpy,
      },
    });
    expect(recoverSpy).not.toHaveBeenCalled();

    // 5. Re-armed reminder (updated_at newer than old digest sent_at) is NOT suppressed by obsolete digest evidence
    const rRearmed = makeReminder({ id: 'ar-rearm', scheduled_service_id: 'svc-1', appointment_time: '2026-12-16T17:00:00.000Z', updated_at: '2026-12-13T16:00:00.000Z' });
    const { updates: uRearm } = mockDbFor({
      servicesById: { 'svc-1': makeService({ id: 'svc-1', property_id: 'p1', _arId: 'ar-rearm', _apptTime: rRearmed.appointment_time }) },
      deliveredAuditRows: [{
        customer_id: 'cust-1',
        sent_at: '2026-12-13T12:00:00.000Z',
        metadata: { digest_members: [{ scheduled_service_id: 'svc-1', rendered_slot_ms: new Date(rRearmed.appointment_time).getTime() }] },
      }],
    });
    const resRearm = await runSameDayReminderDigests({
      reminders: [rRearmed], now: new Date('2026-12-13T17:00:00.000Z'),
      results: { sent72h: 0, sent24h: 0, skipped: 0, errors: 0 }, helpers: hZip,
    });
    expect(uRearm).toHaveLength(0);
    expect(resRearm.handled72.size).toBe(0);

    // 6. Bounce recovery DB lookup failure hands off to office and continues recovering remaining members
    const recoverOk = jest.fn(async () => {});
    const bounceHandoff = jest.fn(async () => true);
    db.mockImplementation((table) => {
      let sid = null;
      return {
        where(obj) { sid = obj?.scheduled_service_id || obj?.id; return this; },
        first: jest.fn(async () => {
          if (sid === 'svc-err') throw new Error('db timeout');
          return table === 'appointment_reminders'
            ? { scheduled_service_id: 'svc-ok', customer_id: 'cust-1', appointment_time: slotOrig.toISOString(), service_type: 'Quarterly Pest', cancelled: false }
            : { id: 'svc-ok', status: 'confirmed', is_held: false };
        }),
      };
    });
    await recoverBouncedDigestSms({
      audit: { metadata: { digest_members: [{ scheduled_service_id: 'svc-err', rendered_slot_ms: slotOrig.getTime() }, { scheduled_service_id: 'svc-ok', rendered_slot_ms: slotOrig.getTime() }] } },
      kind: '24h', customerId: 'cust-1',
      helpers: {
        heldColumn: () => ['is_held'], rowIsHeld: () => false,
        REMINDER_BLOCKING_STATUSES: new Set(['cancelled']),
        bouncedOccurrenceDate: () => '2026-12-16',
        smsServiceLabelStored: (s) => s,
        recoverBouncedNotice: recoverOk,
        handOffToOffice: bounceHandoff,
      },
    });
    expect(bounceHandoff).toHaveBeenCalledTimes(1);
    expect(recoverOk).toHaveBeenCalledTimes(1);
  });

  test('respects reminder_24h_v2 / reminder_72h_v2 template kill switches when GATE_APPOINTMENT_PAGE=true', async () => {
    const prevApptPage = process.env.GATE_APPOINTMENT_PAGE;
    process.env.GATE_APPOINTMENT_PAGE = 'true';
    try {
      const r1 = makeReminder({ id: 'ar-1', scheduled_service_id: 'svc-1', appointment_time: '2026-12-16T17:00:00.000Z', reminder_72h_sent: true });
      const r2 = makeReminder({ id: 'ar-2', scheduled_service_id: 'svc-2', appointment_time: '2026-12-16T18:00:00.000Z', reminder_72h_sent: true });
      mockDbFor({
        servicesById: {
          'svc-1': makeService({ id: 'svc-1', property_id: 'p1', _arId: 'ar-1', _apptTime: r1.appointment_time }),
          'svc-2': makeService({ id: 'svc-2', property_id: 'p2', _arId: 'ar-2', _apptTime: r2.appointment_time }),
        },
        templatesByKey: { reminder_24h_v2: { id: 'tpl-24-v2', is_active: false } },
      });
      const { helpers, sentMessages } = makeHelpers();
      const res = await runSameDayReminderDigests({
        reminders: [r1, r2], now: new Date('2026-12-15T19:00:00.000Z'),
        results: { sent72h: 0, sent24h: 0, skipped: 0, errors: 0 }, helpers,
      });
      expect(sentMessages).toHaveLength(0);
      expect(res.handled24.size).toBe(0);
    } finally {
      if (prevApptPage === undefined) delete process.env.GATE_APPOINTMENT_PAGE;
      else process.env.GATE_APPOINTMENT_PAGE = prevApptPage;
    }
  });

  test('preDispatchCheck reloads fresh customer and aborts if primary phone changed before handoff', async () => {
    const r1 = makeReminder({ id: 'ar-1', scheduled_service_id: 'svc-1', appointment_time: '2026-12-16T17:00:00.000Z' });
    const r2 = makeReminder({ id: 'ar-2', scheduled_service_id: 'svc-2', appointment_time: '2026-12-16T18:00:00.000Z' });
    mockDbFor({
      servicesById: {
        'svc-1': makeService({ id: 'svc-1', property_id: 'p1', _arId: 'ar-1', _apptTime: r1.appointment_time }),
        'svc-2': makeService({ id: 'svc-2', property_id: 'p2', _arId: 'ar-2', _apptTime: r2.appointment_time }),
      },
    });
    let calls = 0;
    let preCheckResult = null;
    const { helpers } = makeHelpers({
      getCustomerAndTech: jest.fn(async (id) => ({
        customer: { id, first_name: 'Alex', phone: ++calls === 1 ? '+19415550100' : '+19415559999', line_type: 'mobile' },
      })),
      safeSendAppointment: jest.fn(async (_c, _p, _r, _mt, _pu, _m, opts) => {
        preCheckResult = await opts.preDispatchCheck();
        return false;
      }),
    });
    await runSameDayReminderDigests({
      reminders: [r1, r2], now: new Date('2026-12-13T17:00:00.000Z'),
      results: { sent72h: 0, sent24h: 0, skipped: 0, errors: 0 }, helpers,
    });
    expect(preCheckResult).toEqual(expect.objectContaining({ ok: false, code: 'REMINDER_PREFERENCES_HOLD' }));
  });

  test('multi-property address uses customer home fallback via effectiveServiceAddress and rejects blank/colliding addresses', () => {
    const base = {
      r: makeReminder({ id: 'ar-1', scheduled_service_id: 'svc-1' }),
      apptTime: new Date('2026-12-16T17:00:00.000Z'),
      serviceLabel: 'Quarterly Pest Control',
      windowPhrase: 'between 12:00 PM and 2:00 PM',
      dayOnly: false,
    };
    expect(buildDigestBody({
      tier: '72h', firstName: 'Alex', multiProperty: true,
      members: [
        { ...base, propertyKey: 'prop:p1', address: '' },
        { ...base, r: makeReminder({ id: 'ar-2', scheduled_service_id: 'svc-2' }), propertyKey: 'prop:p2', address: '202 Pine Ave' },
      ],
    })).toBeNull();
    expect(buildDigestBody({
      tier: '72h', firstName: 'Alex', multiProperty: true,
      members: [
        { ...base, propertyKey: 'prop:p1', address: '101 Oak St' },
        { ...base, r: makeReminder({ id: 'ar-2', scheduled_service_id: 'svc-2' }), propertyKey: 'prop:p2', address: '101 Oak St' },
      ],
    })).toBeNull();
  });

  test('Knex PG SQL compilation for all digest jsonb queries has zero unescaped ? binding errors', async () => {
    const pgKnex = require('knex')({ client: 'pg' });
    const compiledQueries = [];
    const wrapBuilder = (qb) => {
      const origFirst = qb.first.bind(qb);
      const origSelect = qb.select.bind(qb);
      qb.first = (...args) => { compiledQueries.push(origFirst(...args).toSQL()); return Promise.resolve(null); };
      qb.select = (...args) => { compiledQueries.push(origSelect(...args).toSQL()); return Promise.resolve([]); };
      return qb;
    };
    const compilingConn = (table) => wrapBuilder(pgKnex(table));
    compilingConn.raw = (...args) => pgKnex.raw(...args);

    await hasDeliveredDigestReminder(compilingConn, { customerId: 'cust-1', serviceIds: ['svc-1', 'svc-2'] });
    const { loadPromiseEvents, promisedVisitIds } = require('../services/no-show-detector');
    await promisedVisitIds(compilingConn, { now: new Date('2026-12-16T19:00:00.000Z') });
    await loadPromiseEvents(compilingConn, ['svc-1', 'svc-2'], { now: new Date('2026-12-16T15:00:00.000Z') });

    expect(compiledQueries.some((q) => q.sql.includes("jsonb_exists_any(metadata->'digest_service_ids', ?::text[])"))).toBe(true);
    expect(compiledQueries.some((q) => q.sql.includes("jsonb_exists(metadata, 'digest_members')"))).toBe(true);
    expect(compiledQueries.some((q) => q.sql.includes("jsonb_exists_any(a.metadata->'digest_service_ids', ?::text[])"))).toBe(true);

    const { readArrivalOnTime } = require('../services/tech-scorecard-arrival');
    const captured = [];
    const fakeRawDb = {
      raw: (sql, bindings) => {
        const compiled = pgKnex.raw(sql, bindings).toSQL();
        captured.push(compiled);
        return Promise.resolve({ rows: [] });
      },
    };
    await readArrivalOnTime(
      '11111111-1111-4111-8111-111111111111',
      { from: '2026-12-16', to: '2026-12-17' },
      {},
      fakeRawDb,
    );
    expect(captured.some((c) => c.sql.includes("jsonb_exists(a.metadata, 'digest_members')"))).toBe(true);
    await pgKnex.destroy();
  });
});
