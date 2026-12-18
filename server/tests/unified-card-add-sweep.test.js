const fs = require('fs');
const path = require('path');
const {
  SETTLE_AGE_MINUTES,
  UPDATE_SETTLE_MINUTES,
  TCPA_HOLD_REASON_CODES,
  isOvernightCreatedVisit,
  liveVisitMatchesClearedLock,
  evaluateUnifiedCardCandidate,
  hasOpenCrossCallConsentHold,
  runUnifiedCardAddSweep,
  runCardAddMissMonitor,
} = require('../services/unified-card-add-sweep');
const { cardAddCustomerInitiated } = require('../services/call-recording-processor');
const {
  unifiedCardAddTriggerMode,
  unifiedCardAddTriggerEnabled,
  unifiedCardAddTriggerLive,
  unifiedCardAddSinceDate,
} = require('../config/feature-gates');

function makeDb({
  candidates = [],
  disclaimedHeld = false,
  triageHold = null,
  triageError = null,
  lockCounts = {},
  monitorRows = [],
} = {}) {
  const makeChain = (table, isTx) => {
    let byId = null;
    const whereCalls = [];
    const chain = {
      join: () => chain,
      leftJoin: () => chain,
      where: (arg, ...rest) => {
        whereCalls.push([arg, ...rest]);
        if (arg && typeof arg === 'object' && Object.prototype.hasOwnProperty.call(arg, 'id')) {
          byId = arg.id;
        }
        return chain;
      },
      whereIn: () => chain,
      whereNull: () => chain,
      whereNotNull: () => chain,
      whereNotIn: () => chain,
      whereRaw: () => chain,
      whereBetween: () => chain,
      whereNotExists: () => chain,
      orderBy: () => chain,
      select: () => chain,
      limit: () => Promise.resolve(table.startsWith('scheduled_services') ? (monitorRows.length ? monitorRows : candidates) : []),
      then: (onFulfilled, onRejected) => {
        const res = table.startsWith('scheduled_services') ? candidates : [];
        return Promise.resolve(res).then(onFulfilled, onRejected);
      },
      first: async () => {
        if (table.startsWith('triage_items')) {
          if (triageError) throw triageError;
          return triageHold;
        }
        if (isTx) {
          if (table.startsWith('appointment_card_requests')) return lockCounts.reqRow || null;
          if (table === 'scheduled_services') {
            if (byId !== null) {
              if (lockCounts.liveVisit !== undefined) return lockCounts.liveVisit;
              return candidates.find((c) => c.id === byId) || { id: byId, customer_id: 'c-1', status: 'confirmed', estimated_price: '250' };
            }
            return lockCounts.stampRow || null;
          }
          if (table === 'estimate_card_holds') return lockCounts.holdRow || null;
          if (table === 'customers') return lockCounts.liveCustomer === undefined ? { id: 'cust-1', phone: '+19415550101' } : lockCounts.liveCustomer;
          if (table.startsWith('scheduled_services as rec')) return lockCounts.recurringRow || null;
        }
        return null;
      },
    };
    chain._whereCalls = whereCalls;
    return chain;
  };
  const triageChains = [];
  const dbh = jest.fn((table) => {
    const ch = makeChain(table, false);
    if (table.startsWith('triage_items')) triageChains.push(ch);
    return ch;
  });
  dbh.raw = jest.fn((sql) => sql);
  dbh.isTransaction = false;
  dbh.transaction = jest.fn(async (fn) => {
    const trx = jest.fn((table) => makeChain(table, true));
    trx.raw = jest.fn(async () => ({ rows: [] }));
    trx.isTransaction = true;
    return fn(trx);
  });
  return { dbh, disclaimedHeld, triageChains };
}

describe('GATE_UNIFIED_CARD_ADD_TRIGGER readers & cutoff', () => {
  const prevTrigger = process.env.GATE_UNIFIED_CARD_ADD_TRIGGER;
  const prevSince = process.env.GATE_UNIFIED_CARD_ADD_SINCE;
  afterEach(() => {
    if (prevTrigger === undefined) delete process.env.GATE_UNIFIED_CARD_ADD_TRIGGER;
    else process.env.GATE_UNIFIED_CARD_ADD_TRIGGER = prevTrigger;
    if (prevSince === undefined) delete process.env.GATE_UNIFIED_CARD_ADD_SINCE;
    else process.env.GATE_UNIFIED_CARD_ADD_SINCE = prevSince;
  });

  test('defaults strictly off and parses off|shadow|live only', () => {
    delete process.env.GATE_UNIFIED_CARD_ADD_TRIGGER;
    expect(unifiedCardAddTriggerMode()).toBe('off');
    expect(unifiedCardAddTriggerEnabled()).toBe(false);
    expect(unifiedCardAddTriggerLive()).toBe(false);

    process.env.GATE_UNIFIED_CARD_ADD_TRIGGER = 'true';
    expect(unifiedCardAddTriggerMode()).toBe('off');

    process.env.GATE_UNIFIED_CARD_ADD_TRIGGER = 'shadow';
    expect(unifiedCardAddTriggerMode()).toBe('shadow');
    expect(unifiedCardAddTriggerEnabled()).toBe(true);
    expect(unifiedCardAddTriggerLive()).toBe(false);

    process.env.GATE_UNIFIED_CARD_ADD_TRIGGER = 'live';
    expect(unifiedCardAddTriggerMode()).toBe('live');
    expect(unifiedCardAddTriggerEnabled()).toBe(true);
    expect(unifiedCardAddTriggerLive()).toBe(true);
  });

  test('GATE_UNIFIED_CARD_ADD_SINCE requires strict ISO-8601 with offset and rejects malformed strings', () => {
    delete process.env.GATE_UNIFIED_CARD_ADD_SINCE;
    expect(unifiedCardAddSinceDate()).toBeNull();
    for (const bad of ['0', 'not-a-date', '2026-12-04', '2026-12-04T13:00:00', '2026-02-31T13:00:00Z']) {
      process.env.GATE_UNIFIED_CARD_ADD_SINCE = bad;
      expect(unifiedCardAddSinceDate()).toBeNull();
    }
    process.env.GATE_UNIFIED_CARD_ADD_SINCE = '2026-12-04T13:00:00Z';
    expect(unifiedCardAddSinceDate().toISOString()).toBe('2026-12-04T13:00:00.000Z');
    process.env.GATE_UNIFIED_CARD_ADD_SINCE = '2026-12-04T08:00:00-05:00';
    expect(unifiedCardAddSinceDate().toISOString()).toBe('2026-12-04T13:00:00.000Z');
  });
});

describe('engaged-caller quiet-hours bypass (owner 2026-12-18: no 10-min cutoff; reprocesses/voicemails/outbound/stale stay fenced)', () => {
  const now = Date.parse('2026-12-04T06:20:00.000Z'); // 1:20 AM ET

  test('engaged live inbound calls bypass quiet hours past 10 minutes across off, shadow, and live modes', () => {
    const prev = process.env.GATE_UNIFIED_CARD_ADD_TRIGGER;
    const call19m = {
      direction: 'inbound',
      created_at: '2026-12-04T05:59:00.000Z',
      metadata: { ended_at: '2026-12-04T06:00:06.000Z' },
    };
    const call2h = {
      direction: 'inbound',
      created_at: '2026-12-04T04:15:00.000Z',
      metadata: { ended_at: '2026-12-04T04:20:00.000Z' },
    };
    try {
      for (const mode of [undefined, 'off', 'shadow', 'live']) {
        if (mode === undefined) delete process.env.GATE_UNIFIED_CARD_ADD_TRIGGER;
        else process.env.GATE_UNIFIED_CARD_ADD_TRIGGER = mode;
        expect(cardAddCustomerInitiated(call19m, now)).toBe(true);
        expect(cardAddCustomerInitiated(call2h, now)).toBe(true);
      }
    } finally {
      if (prev === undefined) delete process.env.GATE_UNIFIED_CARD_ADD_TRIGGER;
      else process.env.GATE_UNIFIED_CARD_ADD_TRIGGER = prev;
    }
  });

  test('manual force-reprocesses, voicemails, outbound calls, stale >24h rows, and undated rows stay fenced to 8 AM–8 PM ET', () => {
    const freshInbound = {
      direction: 'inbound',
      created_at: '2026-12-04T06:10:00.000Z',
      metadata: { ended_at: '2026-12-04T06:15:00.000Z' },
    };
    expect(cardAddCustomerInitiated(freshInbound, now, { isReprocess: true })).toBe(false);
    expect(cardAddCustomerInitiated(freshInbound, now, { isVoicemail: true })).toBe(false);
    expect(cardAddCustomerInitiated({ ...freshInbound, answered_by: 'voicemail' }, now)).toBe(false);
    expect(cardAddCustomerInitiated({ ...freshInbound, call_outcome: 'voicemail' }, now)).toBe(false);
    expect(cardAddCustomerInitiated({ direction: 'inbound', created_at: '2026-12-04T06:14:00.000Z', duration_seconds: 120, metadata: { source: 'twilio_recording_status_recovered' } }, now)).toBe(false);
    expect(cardAddCustomerInitiated({ direction: 'inbound', created_at: '2026-12-04T06:14:00.000Z', duration_seconds: 120, metadata: { source: 'twilio_studio_recording_status' } }, now)).toBe(false);
    expect(cardAddCustomerInitiated({ direction: 'inbound', created_at: '2026-12-04T06:14:00.000Z', duration_seconds: 120, metadata: { source: 'status_callback', inserted_on_status: 'completed' } }, now)).toBe(false);
    expect(cardAddCustomerInitiated({ direction: 'inbound', created_at: '2026-12-04T06:14:00.000Z', metadata: { source: 'twilio_recording_status_recovered', ended_at: '2026-12-01T06:14:00.000Z' } }, now)).toBe(false);
    // Missing or malformed ended_at with zero duration stays fenced; positive duration on normal /voice row passes
    expect(cardAddCustomerInitiated({ direction: 'inbound', created_at: '2026-12-04T06:14:00.000Z', duration_seconds: 0 }, now)).toBe(false);
    expect(cardAddCustomerInitiated({ direction: 'inbound', created_at: '2026-12-04T06:14:00.000Z', metadata: { ended_at: 'not-a-timestamp' } }, now)).toBe(false);
    expect(cardAddCustomerInitiated({ direction: 'inbound', created_at: '2026-12-04T06:14:00.000Z', duration_seconds: 90 }, now)).toBe(true);
    // Third-party recipient who never called (e.g. realtor booking for buyer) stays fenced; caller's own number (incl. ANI redirect) passes
    expect(cardAddCustomerInitiated({ ...freshInbound, from_phone: '+19415550999' }, now, { recipientPhone: '+19415550202' })).toBe(false);
    expect(cardAddCustomerInitiated({ ...freshInbound, from_phone: '+19415550999' }, now, { recipientPhone: '' })).toBe(false);
    expect(cardAddCustomerInitiated({ ...freshInbound, from_phone: '+19415550999' }, now, { recipientPhone: '941-555-0999' })).toBe(true);
    // Distinct international country code (signed or unsigned) sharing last 10 digits MUST NOT match US caller
    expect(cardAddCustomerInitiated({ ...freshInbound, from_phone: '+449415550999' }, now, { recipientPhone: '+19415550999' })).toBe(false);
    expect(cardAddCustomerInitiated({ ...freshInbound, from_phone: '+19415550999' }, now, { recipientPhone: '449415550999' })).toBe(false);
    expect(cardAddCustomerInitiated({ ...freshInbound, from_phone: '+4755550123' }, now, { recipientPhone: '+14755550123' })).toBe(false);
    expect(cardAddCustomerInitiated({ created_at: '2026-12-04T06:15:00.000Z' }, now)).toBe(false);
    expect(cardAddCustomerInitiated({ direction: 'unknown', created_at: '2026-12-04T06:15:00.000Z' }, now)).toBe(false);
    expect(cardAddCustomerInitiated({ direction: 'outbound-api', created_at: '2026-12-04T06:15:00.000Z' }, now)).toBe(false);
    expect(cardAddCustomerInitiated({ direction: 'inbound', created_at: '2026-12-03T06:19:00.000Z' }, now)).toBe(false);
    expect(cardAddCustomerInitiated({ direction: 'inbound' }, now)).toBe(false);
  });
});

describe('evaluateUnifiedCardCandidate guardrails', () => {
  const sinceDate = new Date('2026-12-04T13:00:00.000Z');
  const baseVisit = {
    id: 'ss-1',
    customer_id: 'cust-1',
    status: 'confirmed',
    estimated_price: '250.00',
    service_type: 'Rodent Trapping Service',
    is_callback: false,
    followup_included: false,
    created_at: '2026-12-04T14:00:00.000Z', // 9:00 AM ET
  };

  test('enforces flip-time cutoff fail-closed (never texts pre-flip backlog)', () => {
    expect(evaluateUnifiedCardCandidate({
      visit: baseVisit,
      apptTime: new Date('2026-12-05T15:00:00.000Z'),
      now: new Date('2026-12-04T14:10:00.000Z'),
      sinceDate: null,
    })).toEqual({ action: 'skip', reason: 'since_cutoff_missing' });

    expect(evaluateUnifiedCardCandidate({
      visit: { ...baseVisit, created_at: '2026-12-04T06:17:00.000Z' }, // before flip cutoff
      apptTime: new Date('2026-12-18T12:00:00.000Z'),
      now: new Date('2026-12-04T14:10:00.000Z'),
      sinceDate,
    })).toEqual({ action: 'skip', reason: 'before_flip_cutoff' });
  });

  test('blocks cross-call consent holds cleanly', () => {
    expect(evaluateUnifiedCardCandidate({
      visit: baseVisit,
      apptTime: new Date('2026-12-05T15:00:00.000Z'),
      now: new Date('2026-12-04T14:10:00.000Z'),
      sinceDate,
      openConsentHold: true,
    })).toEqual({ action: 'skip', reason: 'consent_hold' });
  });

  test('skips started daytime bookings and alerts admins for started overnight pre-8 AM bookings without saved card', () => {
    const overnightBeforeSince = new Date('2026-12-04T05:00:00.000Z');
    const overnightVisit = {
      ...baseVisit,
      created_at: '2026-12-04T06:17:00.000Z', // 1:17 AM ET
    };
    expect(isOvernightCreatedVisit(overnightVisit.created_at)).toBe(true);
    expect(isOvernightCreatedVisit(baseVisit.created_at)).toBe(false);

    // 7:00 AM ET stop evaluated at 8:00 AM ET without saved card -> overnight alert_pre8am
    expect(evaluateUnifiedCardCandidate({
      visit: overnightVisit,
      apptTime: new Date('2026-12-04T12:00:00.000Z'), // 7:00 AM ET
      now: new Date('2026-12-04T13:00:00.000Z'), // 8:00 AM ET
      sinceDate: overnightBeforeSince,
      hasSavedCard: false,
    })).toEqual({ action: 'alert_pre8am', reason: 'overnight_visit_started_before_8am' });

    // 7:00 AM ET stop WITH chargeable saved card -> plain visit_started skip (no false collect alert)
    expect(evaluateUnifiedCardCandidate({
      visit: overnightVisit,
      apptTime: new Date('2026-12-04T12:00:00.000Z'), // 7:00 AM ET
      now: new Date('2026-12-04T13:00:00.000Z'), // 8:00 AM ET
      sinceDate: overnightBeforeSince,
      hasSavedCard: true,
    })).toEqual({ action: 'skip', reason: 'visit_started' });

    // Overnight-created 10:00 AM ET visit evaluated at 10:15 AM ET -> plain visit_started skip (not pre-8 AM)
    expect(evaluateUnifiedCardCandidate({
      visit: overnightVisit,
      apptTime: new Date('2026-12-04T15:00:00.000Z'), // 10:00 AM ET
      now: new Date('2026-12-04T15:15:00.000Z'), // 10:15 AM ET
      sinceDate: overnightBeforeSince,
      hasSavedCard: false,
    })).toEqual({ action: 'skip', reason: 'visit_started' });

    // Daytime visit that already started -> plain visit_started skip (no overnight alert)
    expect(evaluateUnifiedCardCandidate({
      visit: { ...baseVisit, created_at: '2026-12-04T13:10:00.000Z' }, // 8:10 AM ET
      apptTime: new Date('2026-12-04T14:00:00.000Z'), // 9:00 AM ET
      now: new Date('2026-12-04T14:10:00.000Z'), // 9:10 AM ET
      sinceDate: overnightBeforeSince,
    })).toEqual({ action: 'skip', reason: 'visit_started' });
  });
});

describe('cross-call consent hold & runtime sweep orchestration', () => {
  const prevTrigger = process.env.GATE_UNIFIED_CARD_ADD_TRIGGER;
  const prevSince = process.env.GATE_UNIFIED_CARD_ADD_SINCE;

  afterEach(() => {
    jest.restoreAllMocks();
    if (prevTrigger === undefined) delete process.env.GATE_UNIFIED_CARD_ADD_TRIGGER;
    else process.env.GATE_UNIFIED_CARD_ADD_TRIGGER = prevTrigger;
    if (prevSince === undefined) delete process.env.GATE_UNIFIED_CARD_ADD_SINCE;
    else process.env.GATE_UNIFIED_CARD_ADD_SINCE = prevSince;
  });

  test('hasOpenCrossCallConsentHold matches SMS_ONLY_FLAGS + implied_consent_non_ani_recipient without 7d expiry', async () => {
    const { SMS_ONLY_FLAGS } = require('../services/call-triage-flags');
    expect(TCPA_HOLD_REASON_CODES).toEqual([...SMS_ONLY_FLAGS, 'implied_consent_non_ani_recipient']);
    expect(TCPA_HOLD_REASON_CODES).toContain('no_sms_consent_captured');
    expect(TCPA_HOLD_REASON_CODES).toContain('sms_consent_missing');
    expect(TCPA_HOLD_REASON_CODES).toContain('callback_number_needed');
    expect(TCPA_HOLD_REASON_CODES).toContain('implied_consent_non_ani_recipient');

    const holds = require('../services/disclaimed-number-holds');
    jest.spyOn(holds, 'disclaimedNumberHeld').mockResolvedValueOnce(true);
    const { dbh } = makeDb();
    await expect(hasOpenCrossCallConsentHold(dbh, { customerId: 'cust-1', phone: '+19415550101' })).resolves.toBe(true);

    jest.spyOn(holds, 'disclaimedNumberHeld').mockResolvedValueOnce(false);
    const whereInCalls = [];
    const triageChain = {
      join: () => triageChain,
      where: () => triageChain,
      whereIn: (...args) => { whereInCalls.push(args); return triageChain; },
      first: async () => ({ id: 'tr-1' }),
    };
    const dbhTriage = jest.fn(() => triageChain);
    await expect(hasOpenCrossCallConsentHold(dbhTriage, { customerId: 'cust-1', phone: '+19415550101' })).resolves.toBe(true);
    expect(whereInCalls).toContainEqual(['t.reason_code', expect.arrayContaining(['no_sms_consent_captured', 'sms_consent_missing', 'implied_consent_non_ani_recipient'])]);

    jest.spyOn(holds, 'disclaimedNumberHeld').mockResolvedValueOnce(false);
    const { dbh: dbhErr } = makeDb({ triageError: new Error('db down') });
    await expect(hasOpenCrossCallConsentHold(dbhErr, { customerId: 'cust-1', phone: '+19415550101' })).resolves.toBe(true);

    jest.spyOn(holds, 'disclaimedNumberHeld').mockResolvedValueOnce(false);
    await expect(hasOpenCrossCallConsentHold(dbhErr, { customerId: 'cust-1', phone: '+19415550101', throwOnError: true })).rejects.toThrow('db down');
  });

  test('off touches nothing; shadow separates wouldSend from wouldAutoSecure and exempt skips without writing job_health', async () => {
    delete process.env.GATE_UNIFIED_CARD_ADD_TRIGGER;
    const explodingDb = () => { throw new Error('must stay dark'); };
    await expect(runUnifiedCardAddSweep(explodingDb)).resolves.toEqual({ skipped: true, reason: 'gate_off' });

    process.env.GATE_UNIFIED_CARD_ADD_TRIGGER = 'shadow';
    process.env.GATE_UNIFIED_CARD_ADD_SINCE = '2026-12-04T05:00:00.000Z';
    const cardReq = require('../services/appointment-card-request');
    const reminders = require('../services/appointment-reminders');
    const holds = require('../services/disclaimed-number-holds');
    const notify = require('../services/notification-service');
    const pmConsents = require('../services/payment-method-consents');
    const reqSpy = jest.spyOn(cardReq, 'requestCardForAppointment');
    const notifySpy = jest.spyOn(notify, 'notifyAdmin');
    jest.spyOn(cardReq, 'isSecureCardLaneReady').mockResolvedValue(true);
    jest.spyOn(holds, 'disclaimedNumberHeld').mockResolvedValue(false);
    jest.spyOn(cardReq, 'resolveExemption').mockImplementation(async ({ customerId }) => (
      customerId === 'cust-exempt' ? { exempt: true, reason: 'autopay' } : { exempt: false }
    ));
    jest.spyOn(pmConsents, 'findConsentedChargeableCard').mockImplementation(async (custId) => (
      custId === 'cust-carded' ? { id: 'pm-card-1' } : null
    ));
    jest.spyOn(reminders, 'scheduledServiceApptTime')
      .mockResolvedValueOnce(new Date('2026-12-05T15:00:00.000Z')) // cust-day
      .mockResolvedValueOnce(new Date('2026-12-05T15:00:00.000Z')) // cust-exempt
      .mockResolvedValueOnce(new Date('2026-12-05T15:00:00.000Z')) // cust-carded
      .mockResolvedValueOnce(new Date('2026-12-04T12:00:00.000Z')); // cust-night

    const { dbh } = makeDb({
      candidates: [
        {
          id: 'v-day', customer_id: 'cust-day', customer_phone: '+19415550101', status: 'confirmed', estimated_price: '200',
          service_type: 'One-Time Pest Control Service', created_at: '2026-12-04T14:00:00.000Z',
        },
        {
          id: 'v-same-cust-2', customer_id: 'cust-day', customer_phone: '+19415550101', status: 'confirmed', estimated_price: '200',
          service_type: 'One-Time Pest Control Service', created_at: '2026-12-04T14:01:00.000Z',
        },
        {
          id: 'v-exempt', customer_id: 'cust-exempt', customer_phone: '+19415550101', status: 'confirmed', estimated_price: '200',
          service_type: 'One-Time Pest Control Service', created_at: '2026-12-04T14:02:00.000Z',
        },
        {
          id: 'v-carded', customer_id: 'cust-carded', customer_phone: '+19415550101', status: 'confirmed', estimated_price: '200',
          service_type: 'One-Time Pest Control Service', created_at: '2026-12-04T14:03:00.000Z',
        },
        {
          id: 'v-pre8', customer_id: 'cust-night', status: 'on_site', estimated_price: '175',
          service_type: 'Cockroach Treatment Service', created_at: '2026-12-04T06:17:00.000Z',
        },
      ],
    });

    const out = await runUnifiedCardAddSweep(dbh, { now: new Date('2026-12-04T14:15:00.000Z') });
    expect(out).toEqual({
      mode: 'shadow', considered: 4, attempts: 1, sent: 0, wouldSend: 1, wouldAutoSecure: 1, alertedPre8am: 1, autoSecured: 0, skipped: 1,
    });
    expect(reqSpy).not.toHaveBeenCalled();
    expect(notifySpy).not.toHaveBeenCalled();
  });

  test('live enforces per-customer dedupe only after attempt, checks chargeable card before pre-8 AM alert, and sends eligible', async () => {
    process.env.GATE_UNIFIED_CARD_ADD_TRIGGER = 'live';
    process.env.GATE_UNIFIED_CARD_ADD_SINCE = '2026-12-04T05:00:00.000Z';
    const cardReq = require('../services/appointment-card-request');
    const reminders = require('../services/appointment-reminders');
    const holds = require('../services/disclaimed-number-holds');
    const notify = require('../services/notification-service');
    const pmConsents = require('../services/payment-method-consents');
    jest.spyOn(cardReq, 'isSecureCardLaneReady').mockResolvedValue(true);
    jest.spyOn(holds, 'disclaimedNumberHeld').mockResolvedValue(false);
    jest.spyOn(pmConsents, 'findConsentedChargeableCard').mockImplementation(async (custId) => (
      custId === 'c-has-card' ? { id: 'pm-card-1' } : null
    ));
    jest.spyOn(cardReq, 'resolveExemption').mockImplementation(async ({ customerId }) => (
      customerId === 'c-pre8-ach' ? { exempt: true, reason: 'ach_autopay' } : { exempt: false }
    ));
    jest.spyOn(reminders, 'scheduledServiceApptTime')
      .mockResolvedValueOnce(new Date('2026-12-04T12:30:00.000Z')) // c-1's 7:30 AM started visit -> skipped, must NOT hide v-1!
      .mockResolvedValueOnce(new Date('2026-12-05T15:00:00.000Z')) // c-1's later eligible visit v-1 candidate
      .mockResolvedValueOnce(new Date('2026-12-05T15:00:00.000Z')) // c-1's in-lock arrival recheck -> still upcoming!
      .mockResolvedValueOnce(new Date('2026-12-04T12:00:00.000Z')) // c-2 overnight 7:00 AM en_route no card -> pre8am alert
      .mockResolvedValueOnce(new Date('2026-12-04T12:00:00.000Z')) // c-has-card overnight 7:00 AM with saved card -> skipped
      .mockResolvedValueOnce(new Date('2026-12-04T12:00:00.000Z')); // c-pre8-ach overnight 7:00 AM on ACH autopay -> skipped (no false alert)
    const reqSpy = jest.spyOn(cardReq, 'requestCardForAppointment').mockResolvedValue({ requested: true, action: 'sent', reason: 'sent' });
    const notifySpy = jest.spyOn(notify, 'notifyAdmin').mockResolvedValue({ id: 'n-1' });

    const { dbh } = makeDb({
      candidates: [
        {
          id: 'v-1-started', customer_id: 'c-1', status: 'confirmed', estimated_price: '250',
          service_type: 'Rodent Trapping Service', created_at: '2026-12-04T13:10:00.000Z',
        },
        {
          id: 'v-1', customer_id: 'c-1', customer_phone: '+19415550101', status: 'confirmed', estimated_price: '250',
          service_type: 'Rodent Trapping Service', created_at: '2026-12-04T14:00:00.000Z',
        },
        {
          id: 'v-1-second', customer_id: 'c-1', customer_phone: '+19415550101', status: 'confirmed', estimated_price: '250',
          service_type: 'Rodent Trapping Service', created_at: '2026-12-04T14:00:30.000Z',
        },
        {
          id: 'v-pre8', customer_id: 'c-2', status: 'en_route', estimated_price: '175',
          service_type: 'Cockroach Treatment Service', created_at: '2026-12-04T06:17:00.000Z',
        },
        {
          id: 'v-pre8-carded', customer_id: 'c-has-card', status: 'pending', estimated_price: '175',
          service_type: 'Cockroach Treatment Service', created_at: '2026-12-04T06:17:00.000Z',
        },
        {
          id: 'v-pre8-ach', customer_id: 'c-pre8-ach', status: 'pending', estimated_price: '175',
          service_type: 'Cockroach Treatment Service', created_at: '2026-12-04T06:17:00.000Z',
        },
      ],
    });

    const out = await runUnifiedCardAddSweep(dbh, { now: new Date('2026-12-04T14:15:00.000Z') });
    expect(out).toEqual({
      mode: 'live', considered: 5, attempts: 1, sent: 1, wouldSend: 0, wouldAutoSecure: 0, alertedPre8am: 1, autoSecured: 0, skipped: 3,
    });
    expect(reqSpy).toHaveBeenCalledTimes(1);
    expect(reqSpy).toHaveBeenCalledWith({
      scheduledServiceId: 'v-1',
      trigger: 'unified_card_add_sweep',
      recipientPhone: null,
    });
    expect(notifySpy).toHaveBeenCalledTimes(1);
    expect(notifySpy).toHaveBeenCalledWith(
      'billing',
      'Billing — Collect payment at door for early visit',
      expect.stringContaining('$175.00'),
      expect.objectContaining({ dedupeKey: 'unified-card-add:pre8am:v-pre8' }),
    );
    expect(SETTLE_AGE_MINUTES).toBe(3);
    expect(UPDATE_SETTLE_MINUTES).toBe(2);
  });

  test('P0 lock revalidation aborts if clearance, recipient, hold, arrival time, or ownership changes before send, and persistent exemptions do not exhaust BATCH_CAP', async () => {
    process.env.GATE_UNIFIED_CARD_ADD_TRIGGER = 'live';
    process.env.GATE_UNIFIED_CARD_ADD_SINCE = '2026-12-04T05:00:00.000Z';
    process.env.GATE_VISIT_HOLD = 'true';
    const cardReq = require('../services/appointment-card-request');
    const reminders = require('../services/appointment-reminders');
    const holds = require('../services/disclaimed-number-holds');
    jest.spyOn(cardReq, 'isSecureCardLaneReady').mockResolvedValue(true);
    jest.spyOn(holds, 'disclaimedNumberHeld').mockResolvedValue(false);
    jest.spyOn(cardReq, 'resolveExemption').mockResolvedValue({ exempt: false });
    jest.spyOn(reminders, 'scheduledServiceApptTime').mockResolvedValue(new Date('2026-12-05T15:00:00.000Z'));
    const reqSpy = jest.spyOn(cardReq, 'requestCardForAppointment').mockResolvedValue({ requested: true, action: 'sent' });

    const candidate = {
      id: 'v-lock', customer_id: 'c-1', status: 'confirmed', estimated_price: '250',
      service_type: 'Rodent Trapping Service', booking_source: 'phone_call',
      call_sms_cleared_at: '2026-12-04T14:00:00.000Z',
      call_sms_cleared_recipient: '+19415550111',
      created_at: '2026-12-04T14:00:00.000Z',
    };

    try {
      // Revoked clearance under lock -> aborted
      const revokedDb = makeDb({
        candidates: [candidate],
        lockCounts: {
          liveCustomer: { id: 'c-1', phone: '+19415550101' },
          liveVisit: { ...candidate, call_sms_cleared_at: null },
        },
      }).dbh;
      await expect(runUnifiedCardAddSweep(revokedDb, { now: new Date('2026-12-04T14:15:00.000Z') }))
        .resolves.toMatchObject({ mode: 'live', sent: 0, skipped: 1 });
      expect(reqSpy).not.toHaveBeenCalled();

      // Swapped recipient under lock -> aborted
      const swappedRecipientDb = makeDb({
        candidates: [candidate],
        lockCounts: {
          liveCustomer: { id: 'c-1', phone: '+19415550101' },
          liveVisit: { ...candidate, call_sms_cleared_recipient: '+19415550222' },
        },
      }).dbh;
      await expect(runUnifiedCardAddSweep(swappedRecipientDb, { now: new Date('2026-12-04T14:15:00.000Z') }))
        .resolves.toMatchObject({ mode: 'live', sent: 0, skipped: 1 });
      expect(reqSpy).not.toHaveBeenCalled();

      // Placed on hold before lock send -> aborted
      const heldDb = makeDb({
        candidates: [candidate],
        lockCounts: {
          liveCustomer: { id: 'c-1', phone: '+19415550101' },
          liveVisit: { ...candidate, held_at: '2026-12-04T14:14:00.000Z' },
        },
      }).dbh;
      await expect(runUnifiedCardAddSweep(heldDb, { now: new Date('2026-12-04T14:15:00.000Z') }))
        .resolves.toMatchObject({ mode: 'live', sent: 0, skipped: 1 });
      expect(reqSpy).not.toHaveBeenCalled();

      // Moved earlier / elapsed by the time lock runs -> aborted
      reminders.scheduledServiceApptTime
        .mockResolvedValueOnce(new Date('2026-12-05T15:00:00.000Z'))
        .mockResolvedValueOnce(new Date('2026-12-04T14:10:00.000Z')); // started before now (14:15)!
      const elapsedDb = makeDb({
        candidates: [candidate],
        lockCounts: {
          liveCustomer: { id: 'c-1', phone: '+19415550101' },
          liveVisit: candidate,
        },
      }).dbh;
      await expect(runUnifiedCardAddSweep(elapsedDb, { now: new Date('2026-12-04T14:15:00.000Z') }))
        .resolves.toMatchObject({ mode: 'live', sent: 0, skipped: 1 });
      expect(reqSpy).not.toHaveBeenCalled();

      // Ownership swap
      expect(liveVisitMatchesClearedLock(
        { ...candidate, customer_id: 'c-other' },
        candidate,
        { id: 'c-1' },
      )).toBe(false);

      // 26 exempt or phoneless/cardless visits ahead of 1 eligible visit must NOT exhaust BATCH_CAP (25)
      jest.spyOn(require('../services/payment-method-consents'), 'findConsentedChargeableCard').mockResolvedValue(null);
      reminders.scheduledServiceApptTime.mockResolvedValue(new Date('2026-12-05T15:00:00.000Z'));
      cardReq.resolveExemption.mockImplementation(async ({ customerId }) => (
        customerId === 'c-final' || customerId.startsWith('c-nophone') ? { exempt: false } : { exempt: true, reason: 'existing_autopay' }
      ));
      const exemptFlood = Array.from({ length: 13 }, (_, i) => ({
        id: `v-ex-${i}`, customer_id: `c-ex-${i}`, customer_phone: '+19415550101', status: 'confirmed', estimated_price: '200',
        service_type: 'One-Time Pest Control Service', created_at: '2026-12-04T14:00:00.000Z',
      }));
      const noPhoneFlood = Array.from({ length: 13 }, (_, i) => ({
        id: `v-np-${i}`, customer_id: `c-nophone-${i}`, customer_phone: null, status: 'confirmed', estimated_price: '200',
        service_type: 'One-Time Pest Control Service', created_at: '2026-12-04T14:00:00.000Z',
      }));
      const finalVisit = {
        id: 'v-final', customer_id: 'c-final', customer_phone: '+19415550101', status: 'confirmed', estimated_price: '200',
        service_type: 'One-Time Pest Control Service', created_at: '2026-12-04T14:05:00.000Z',
      };
      const starvDb = makeDb({
        candidates: [...exemptFlood, ...noPhoneFlood, finalVisit],
        lockCounts: {
          liveCustomer: { id: 'c-final', phone: '+19415550101' },
          liveVisit: finalVisit,
        },
      }).dbh;
      await expect(runUnifiedCardAddSweep(starvDb, { now: new Date('2026-12-04T14:15:00.000Z') }))
        .resolves.toMatchObject({ mode: 'live', skipped: 26, attempts: 1, sent: 1 });
      expect(reqSpy).toHaveBeenCalledTimes(1);
    } finally {
      delete process.env.GATE_VISIT_HOLD;
    }
  });

  test('miss monitor fails closed without cutoff, skips unknown card lookup errors, checks 48h instants, and alerts at >=2 uncovered stops', async () => {
    delete process.env.GATE_UNIFIED_CARD_ADD_TRIGGER;
    delete process.env.GATE_UNIFIED_CARD_ADD_SINCE;
    await expect(runCardAddMissMonitor(() => { throw new Error('dark'); })).resolves.toEqual({ skipped: true, reason: 'gate_off' });

    process.env.GATE_UNIFIED_CARD_ADD_TRIGGER = 'live';
    await expect(runCardAddMissMonitor(() => ({}), { now: new Date('2026-12-04T13:17:00.000Z') }))
      .resolves.toEqual({ skipped: true, reason: 'since_cutoff_missing' });

    process.env.GATE_UNIFIED_CARD_ADD_SINCE = '2026-12-04T05:00:00.000Z';
    const notify = require('../services/notification-service');
    const reminders = require('../services/appointment-reminders');
    const pmConsents = require('../services/payment-method-consents');
    const holds = require('../services/disclaimed-number-holds');
    const cardReq = require('../services/appointment-card-request');
    const notifySpy = jest.spyOn(notify, 'notifyAdmin').mockResolvedValue({ id: 'n-2' });
    const now = new Date('2026-12-04T13:17:00.000Z');
    jest.spyOn(reminders, 'scheduledServiceApptTime')
      .mockResolvedValueOnce(new Date('2026-12-04T13:00:00.000Z')) // a: already elapsed (<= now) -> excluded
      .mockResolvedValueOnce(new Date('2026-12-07T14:00:00.000Z')) // b: >48h ahead -> excluded
      .mockResolvedValueOnce(new Date('2026-12-05T15:00:00.000Z')) // c: in 48h, chargeable card -> excluded
      .mockResolvedValueOnce(new Date('2026-12-05T15:30:00.000Z')) // f: in 48h, card lookup throws -> unknown -> excluded
      .mockResolvedValueOnce(new Date('2026-12-05T16:00:00.000Z')) // g: in 48h, consent hold -> excluded
      .mockResolvedValueOnce(new Date('2026-12-05T16:30:00.000Z')) // h: in 48h, exempt ACH autopay -> excluded
      .mockResolvedValueOnce(new Date('2026-12-05T17:00:00.000Z')) // d: in 48h, expired/no chargeable card -> counted
      .mockResolvedValueOnce(new Date('2026-12-06T12:00:00.000Z')); // e: in 48h, no chargeable card -> counted
    jest.spyOn(pmConsents, 'findConsentedChargeableCard').mockImplementation(async (custId) => {
      if (custId === 'cust-carded') return { id: 'pm-valid' };
      if (custId === 'cust-err') throw new Error('stripe cache err');
      return null;
    });
    jest.spyOn(holds, 'disclaimedNumberHeld').mockImplementation(async (phone) => phone === '+19415550777');
    jest.spyOn(cardReq, 'resolveExemption').mockImplementation(async ({ customerId }) => (
      customerId === 'cust-ach' ? { exempt: true, reason: 'ach_autopay' } : { exempt: false }
    ));
    const { dbh } = makeDb({
      monitorRows: [
        { id: 'a', customer_id: 'cust-a' },
        { id: 'b', customer_id: 'cust-b' },
        { id: 'c', customer_id: 'cust-carded' },
        { id: 'f', customer_id: 'cust-err' },
        { id: 'g', customer_id: 'cust-held', customer_phone: '+19415550777' },
        { id: 'h', customer_id: 'cust-ach' },
        { id: 'd', customer_id: 'cust-expired' },
        { id: 'e', customer_id: 'cust-none' },
      ],
    });

    const out = await runCardAddMissMonitor(dbh, { now });
    expect(out).toEqual({ mode: 'live', uncovered: 2 });
    expect(notifySpy).toHaveBeenCalledWith(
      'system',
      'Billing — 2 stops in 48 hours lack a card link',
      expect.any(String),
      expect.objectContaining({
        dedupeKey: 'unified-card-add:miss-monitor:2026-12-04',
        metadata: expect.objectContaining({ feed: 'activity', severity: 'fyi' }),
      }),
    );
  });

  test('scheduler 10:26 AM backstop defers only when live + valid cutoff and shadow passes recordHealth: false', () => {
    const schedSrc = fs.readFileSync(path.join(__dirname, '../services/scheduler.js'), 'utf8');
    const backstopBlock = schedSrc.slice(schedSrc.indexOf("cron.schedule('26 10 * * *'"), schedSrc.indexOf("cron.schedule('*/10 8-19 * * *'"));
    expect(backstopBlock).toContain('unifiedCardAddTriggerLive()');
    expect(backstopBlock).toContain('unifiedCardAddSinceDate()');
    const unifiedBlock = schedSrc.slice(schedSrc.indexOf("cron.schedule('*/10 8-19 * * *'"), schedSrc.indexOf('HALF-HOURLY :19/:49'));
    expect(unifiedBlock).toContain("{ recordHealth: false }");
  });
});
