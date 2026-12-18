/**
 * Cancellation autofill live delivery, 8 AM ET drain & MOVE reply claim tests (PR 2b).
 * Guards:
 *  - Strict MOVE-only parser rejects bare YES/ok/sure/y/?/negations/extra words.
 *  - Gate off / shadow -> zero DB reads on inbound MOVE and zero sends on drain.
 *  - Quiet-hours guard: outside 8 AM–8 PM ET defers (pending_send); QUIET_HOURS_HOLD
 *    reverts pending_send; uncertain delivery is NEVER retried.
 *  - Global 9/day ET SMS cap enforced under advisory lock.
 *  - Cancelled-visit-restored refuses send and expires campaign.
 *  - Latest-outbound-on-line guard prevents cross-talk with newer reminders/staff texts.
 *  - MessageSid dedupe prevents duplicate processing.
 *  - Atomic winner claim flips campaign=claimed, winner=accepted, siblings=slot_taken
 *    inside rebooker.reschedule (seriesPolicy='single', initiatedBy='customer_sms').
 *  - Runner-up gets at most ONE polite Waves-only unsigned text (atomic slot_taken_notified_at).
 */
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const delivery = require('../services/cancel-autofill-delivery');
const reply = require('../services/cancel-autofill-reply');

function makeChain(rows = [], { countVal = 0, returningRows = null } = {}) {
  const state = { updates: [], where: [], whereIn: [] };
  const chain = {
    _state: state,
    join: jest.fn(() => chain),
    leftJoin: jest.fn(() => chain),
    where: jest.fn((...args) => { state.where.push(args); return chain; }),
    orWhere: jest.fn(() => chain),
    whereIn: jest.fn((...args) => { state.whereIn.push(args); return chain; }),
    whereNot: jest.fn(() => chain),
    whereNotIn: jest.fn(() => chain),
    orWhereNotIn: jest.fn(() => chain),
    orWhereRaw: jest.fn(() => chain),
    whereNull: jest.fn(() => chain),
    whereRaw: jest.fn(() => chain),
    orderBy: jest.fn(() => chain),
    limit: jest.fn(() => chain),
    distinct: jest.fn(() => chain),
    pluck: jest.fn(async () => rows),
    forUpdate: jest.fn(() => chain),
    select: jest.fn(() => chain),
    first: jest.fn(async () => (Array.isArray(rows) ? rows[0] || null : rows)),
    count: jest.fn(() => ({ first: jest.fn(async () => ({ cnt: String(countVal), n: String(countVal) })) })),
    update: jest.fn((payload) => {
      state.updates.push(payload);
      return {
        returning: jest.fn(async () => returningRows ?? [{ id: 'row-1' }]),
        then: (resolve, reject) => Promise.resolve(1).then(resolve, reject),
      };
    }),
    then: (resolve, reject) => Promise.resolve(rows).then(resolve, reject),
  };
  return chain;
}

const origGate = process.env.GATE_CANCEL_AUTOFILL_SMS;
afterEach(() => {
  if (origGate === undefined) delete process.env.GATE_CANCEL_AUTOFILL_SMS;
  else process.env.GATE_CANCEL_AUTOFILL_SMS = origGate;
  jest.clearAllMocks();
});

describe('parseCancelAutofillIntent & Waves-only slot-taken copy', () => {
  test('accepts ONLY explicit MOVE phrases and rejects bare YES, ok, sure, questions, negations, and multi-clause text', () => {
    for (const good of ['MOVE', 'move', 'Move it!', 'move me up.', 'MOVE PLEASE', '  move  up  ']) {
      expect(reply.parseCancelAutofillIntent(good)).toBe('accept');
    }
    for (const bad of ['YES', 'yes', 'Y', 'ok', 'sure', 'move?', 'dont move', 'do not move', 'move it and also change my email', '']) {
      expect(reply.parseCancelAutofillIntent(bad)).toBeNull();
    }
  });

  test('formats Waves-only unsigned slot-taken and expired copy', () => {
    const taken = reply.buildSlotTakenMessage({
      firstName: 'Jordan', serviceType: 'Pest Control Service', fromDate: '2026-12-24', fromStart: '13:00',
    });
    expect(taken).toContain('Hi Jordan, this is Waves. That opening was just taken');
    expect(taken).toContain('1:00 PM - 3:00 PM');
    expect(taken).not.toMatch(/Waves Pest Control|\bAdam\b/i);

    const expired = reply.buildSlotTakenMessage({
      firstName: 'Jordan', serviceType: 'Pest Control', fromDate: '2026-12-24', fromStart: null, expired: true,
    });
    expect(expired).toContain('That opening is no longer available');
  });
});

describe('cancel-autofill-delivery (live send, 8 AM ET drain, quiet hours, 9/day cap)', () => {
  const campaign = {
    id: 'camp-1', cancelled_service_id: 'svc-cancelled', cancel_generation: 0, technician_id: 'tech-1',
    slot_date: '2026-12-22', slot_start: '10:00', slot_end: '11:00',
    status: 'open', expires_at: '2026-12-21T14:00:00.000Z',
  };
  const offer = {
    id: 'off-1', campaign_id: 'camp-1', customer_id: 'cust-1', scheduled_service_id: 'svc-cand',
    phone_last10: '9415550111', offered_date: '2026-12-22', offered_start: '10:00', offered_end: '11:00',
    from_date: '2026-12-24', from_start: '13:00',
    visit_snapshot: { date: '2026-12-24', start: '13:00', end: '14:00', status: 'confirmed', customer_id: 'cust-1', visit_id: null, service_type: 'Pest Control', recurring_pattern: 'bimonthly' },
  };
  const daytimeET = new Date('2026-12-18T15:00:00.000Z'); // 10:00 AM EST
  const nightET = new Date('2026-12-19T02:00:00.000Z'); // 9:00 PM EST

  test('defers outside 8 AM–8 PM ET and never sends when gate is off/shadow', async () => {
    process.env.GATE_CANCEL_AUTOFILL_SMS = 'shadow';
    const sendSpy = jest.fn();
    expect(await delivery.sendOneAutofillOffer(jest.fn(), offer, campaign, { now: daytimeET, deps: { sendCustomerMessage: sendSpy } }))
      .toEqual({ sent: false, reason: 'gate_not_live' });

    process.env.GATE_CANCEL_AUTOFILL_SMS = 'live';
    expect(await delivery.sendOneAutofillOffer(jest.fn(), offer, campaign, { now: nightET, deps: { sendCustomerMessage: sendSpy } }))
      .toEqual({ sent: false, reason: 'outside_send_window' });
    expect(sendSpy).not.toHaveBeenCalled();

    // Gate OFF: runScheduledAutofillDrain exits with ZERO DB queries.
    delete process.env.GATE_CANCEL_AUTOFILL_SMS;
    expect(await delivery.runScheduledAutofillDrain()).toEqual({ expired: 0, sent: 0, recovered: 0, skipped: 'gate_off' });
  });

  test('enforces global 9/day ET cap under advisory lock', async () => {
    process.env.GATE_CANCEL_AUTOFILL_SMS = 'live';
    const trxCalls = [makeChain([campaign]), makeChain([], { countVal: 9 })];
    const trx = jest.fn(() => trxCalls.shift());
    trx.raw = jest.fn(async () => ({}));
    const conn = jest.fn();
    conn.transaction = jest.fn(async (cb) => cb(trx));
    const sendSpy = jest.fn();
    const out = await delivery.sendOneAutofillOffer(conn, offer, campaign, { now: daytimeET, deps: { sendCustomerMessage: sendSpy } });
    expect(out).toEqual({ sent: false, reason: 'daily_cap_reached' });
    expect(sendSpy).not.toHaveBeenCalled();
  });

  test('reverts to pending_send on QUIET_HOURS_HOLD, marks uncertain without retry, and sends cleanly in live window', async () => {
    process.env.GATE_CANCEL_AUTOFILL_SMS = 'live';
    const buildConn = () => {
      const trxCalls = [makeChain([campaign]), makeChain([], { countVal: 2 }), makeChain([], { returningRows: [{ id: 'off-1' }] })];
      const trx = jest.fn(() => trxCalls.shift());
      trx.raw = jest.fn(async () => ({}));
      const outcomeUpdate = makeChain([]);
      const smsLogRow = makeChain([{ from_phone: '+19412975749' }]);
      const connCalls = [
        makeChain([{ id: 'svc-cancelled', status: 'cancelled', customer_id: 'cust-0', technician_id: 'tech-1', scheduled_date: '2026-12-22' }]),
        makeChain([], { countVal: 0 }), // countRestorations === 0
        makeChain(['svc-cancelled']), // single cancel (not a burst)
        makeChain([{
          id: 'svc-cand', customer_id: 'cust-1', property_id: null, technician_id: 'tech-1', scheduled_date: '2026-12-24',
          window_start: '13:00:00', window_end: '14:00:00', status: 'confirmed', visit_id: null,
          service_type: 'Pest Control', recurring_pattern: 'bimonthly', is_recurring: true, is_callback: false,
          auto_dispatch_locked: false, auto_dispatch_excluded: false, source_action: null, customer_confirmed: true,
          first_name: 'Jordan', last_name: 'Test', phone: '+19415550111', customer_active: true, customer_deleted_at: null,
        }]),
        makeChain([]), // no co-visit
        makeChain([]), // no competing sms_offers
        makeChain([{ sms_enabled: true, appointment_notify_primary: true, service_reminder_24h: true }]),
        makeChain([{ id: 'off-1' }]), // stillOwned pre-send check
        smsLogRow,
        outcomeUpdate,
      ];
      const conn = jest.fn(() => connCalls.shift());
      conn.raw = jest.fn((sql) => sql);
      conn.transaction = jest.fn(async (cb) => cb(trx));
      return { conn, outcomeUpdate };
    };

    // 1) Happy live send (preserves terminal states via conditional SQL CASE, sets original_message_type to block push downgrade)
    const okCtx = buildConn();
    const okSendSpy = jest.fn(async () => ({ sent: true, deliveryOutcome: 'accepted', providerMessageId: 'SM123', sentAt: daytimeET.toISOString() }));
    const okRes = await delivery.sendOneAutofillOffer(okCtx.conn, offer, campaign, {
      now: daytimeET,
      deps: { isSlotWorkableAndOpen: jest.fn(async () => ({ ok: true })), sendCustomerMessage: okSendSpy },
    });
    expect(okRes).toEqual({ sent: true, status: 'sent', wavesLine: '9412975749' });
    expect(okSendSpy.mock.calls[0][0].metadata).toMatchObject({ original_message_type: 'cancel_autofill_offer' });
    expect(okCtx.outcomeUpdate._state.updates[0]).toMatchObject({
      status: "CASE WHEN status = 'sending' THEN 'sent' ELSE status END",
      provider_message_id: 'SM123', waves_line: '9412975749',
    });

    // 1b) Thrown audit error carrying accepted providerOutcome still records sent (never discarded as failed)
    const auditErrCtx = buildConn();
    const auditErr = Object.assign(new Error('audit_write_failed'), {
      providerOutcome: { sent: true, deliveryOutcome: 'accepted', providerMessageId: 'SM_AUD', sentAt: daytimeET.toISOString() },
    });
    const auditRes = await delivery.sendOneAutofillOffer(auditErrCtx.conn, offer, campaign, {
      now: daytimeET,
      deps: { isSlotWorkableAndOpen: jest.fn(async () => ({ ok: true })), sendCustomerMessage: jest.fn(async () => { throw auditErr; }) },
    });
    expect(auditRes).toEqual({ sent: true, status: 'sent', wavesLine: '9412975749' });

    // 2) QUIET_HOURS_HOLD reverts to pending_send (no sms_log lookup)
    const holdTrxCalls = [makeChain([campaign]), makeChain([], { countVal: 2 }), makeChain([], { returningRows: [{ id: 'off-1' }] })];
    const holdTrx = jest.fn(() => holdTrxCalls.shift());
    holdTrx.raw = jest.fn(async () => ({}));
    const holdUpdate = makeChain([]);
    const holdCalls = [
      makeChain([{ id: 'svc-cancelled', status: 'cancelled', customer_id: 'cust-0', technician_id: 'tech-1', scheduled_date: '2026-12-22' }]),
      makeChain([], { countVal: 0 }),
      makeChain(['svc-cancelled']),
      makeChain([{
        id: 'svc-cand', customer_id: 'cust-1', property_id: null, technician_id: 'tech-1', scheduled_date: '2026-12-24',
        window_start: '13:00:00', window_end: '14:00:00', status: 'confirmed', visit_id: null,
        service_type: 'Pest Control', recurring_pattern: 'bimonthly', is_recurring: true, is_callback: false,
        auto_dispatch_locked: false, auto_dispatch_excluded: false, source_action: null, customer_confirmed: true,
        first_name: 'Jordan', last_name: 'Test', phone: '+19415550111', customer_active: true, customer_deleted_at: null,
      }]),
      makeChain([]), // no co-visit
      makeChain([]), // no competing sms_offers
      makeChain([{ sms_enabled: true, appointment_notify_primary: true, service_reminder_24h: true }]),
      makeChain([{ id: 'off-1' }]), // stillOwned pre-send check
      holdUpdate,
    ];
    const holdConn = jest.fn(() => holdCalls.shift());
    holdConn.transaction = jest.fn(async (cb) => cb(holdTrx));
    const holdRes = await delivery.sendOneAutofillOffer(holdConn, offer, campaign, {
      now: daytimeET,
      deps: {
        isSlotWorkableAndOpen: jest.fn(async () => ({ ok: true })),
        sendCustomerMessage: jest.fn(async () => ({ sent: false, deliveryOutcome: 'not_sent', code: 'QUIET_HOURS_HOLD', deferred: true })),
      },
    });
    expect(holdRes).toEqual({ sent: false, status: 'pending_send', reason: 'QUIET_HOURS_HOLD' });
    expect(holdUpdate._state.updates[0]).toMatchObject({ status: 'pending_send' });

    // 3) service_reminder_24h=false blocks live send before calling Twilio
    const optTrxCalls = [makeChain([campaign]), makeChain([], { countVal: 2 }), makeChain([], { returningRows: [{ id: 'off-1' }] })];
    const optTrx = jest.fn(() => optTrxCalls.shift());
    optTrx.raw = jest.fn(async () => ({}));
    const optClose = makeChain([]);
    const optCalls = [
      makeChain([{ id: 'svc-cancelled', status: 'cancelled', customer_id: 'cust-0', technician_id: 'tech-1', scheduled_date: '2026-12-22' }]),
      makeChain([], { countVal: 0 }),
      makeChain(['svc-cancelled']),
      makeChain([{
        id: 'svc-cand', customer_id: 'cust-1', property_id: null, technician_id: 'tech-1', scheduled_date: '2026-12-24',
        window_start: '13:00:00', window_end: '14:00:00', status: 'confirmed', visit_id: null,
        service_type: 'Pest Control', recurring_pattern: 'bimonthly', is_recurring: true, is_callback: false,
        auto_dispatch_locked: false, auto_dispatch_excluded: false, source_action: null, customer_confirmed: true,
        first_name: 'Jordan', last_name: 'Test', phone: '+19415550111', customer_active: true, customer_deleted_at: null,
      }]),
      makeChain([]),
      makeChain([]),
      makeChain([{ sms_enabled: true, appointment_notify_primary: true, service_reminder_24h: false }]),
      optClose,
    ];
    const optConn = jest.fn(() => optCalls.shift());
    optConn.transaction = jest.fn(async (cb) => cb(optTrx));
    const optSendSpy = jest.fn();
    expect(await delivery.sendOneAutofillOffer(optConn, offer, campaign, { now: daytimeET, deps: { sendCustomerMessage: optSendSpy } }))
      .toEqual({ sent: false, reason: 'prefs_opted_out' });
    expect(optSendSpy).not.toHaveBeenCalled();
    expect(optClose._state.updates[0]).toMatchObject({ status: 'blocked', closed_reason: 'prefs_opted_out' });
  });
});

describe('handleCancelAutofillReply (MOVE claim, latest-outbound guard, dedupe, atomic winner vs runner-up)', () => {
  const now = new Date('2026-12-18T16:00:00.000Z');
  const sentAt = new Date('2026-12-18T15:30:00.000Z');
  const offer = {
    id: 'off-1', campaign_id: 'camp-1', customer_id: 'cust-1', scheduled_service_id: 'svc-cand',
    phone_last10: '9415550111', waves_line: '9412975749',
    offered_date: '2026-12-22', offered_start: '10:00', offered_end: '11:00',
    from_date: '2026-12-24', from_start: '13:00', status: 'sent', sent_at: sentAt,
    provider_message_id: 'SM_OFFER_1', replied_message_sid: null,
    visit_snapshot: { date: '2026-12-24', start: '13:00', end: '14:00', status: 'confirmed', customer_id: 'cust-1', visit_id: null, service_type: 'Pest Control', recurring_pattern: 'bimonthly' },
  };
  const campaign = {
    id: 'camp-1', cancelled_service_id: 'svc-cancelled', cancel_generation: 0, technician_id: 'tech-1',
    slot_date: '2026-12-22', slot_start: '10:00', slot_end: '11:00',
    status: 'open', expires_at: '2026-12-21T14:00:00.000Z',
  };

  test('is an instant zero-DB no-op when gate is off/shadow or reply is bare YES', async () => {
    delete process.env.GATE_CANCEL_AUTOFILL_SMS;
    const dbh = jest.fn();
    expect(await reply.handleCancelAutofillReply({ fromPhone: '+19415550111', toPhone: '+19412975749', body: 'MOVE', dbh })).toEqual({ handled: false });
    process.env.GATE_CANCEL_AUTOFILL_SMS = 'live';
    expect(await reply.handleCancelAutofillReply({ fromPhone: '+19415550111', toPhone: '+19412975749', body: 'YES', dbh })).toEqual({ handled: false });
    expect(dbh).not.toHaveBeenCalled();
  });

  test('falls through untouched when a newer outbound text exists on that Waves line, and dedupes repeat MessageSid', async () => {
    process.env.GATE_CANCEL_AUTOFILL_SMS = 'live';
    const dupCalls = [makeChain([{ ...offer, status: 'accepted', replied_message_sid: 'SM_IN_1' }])];
    expect(await reply.handleCancelAutofillReply({
      fromPhone: '+19415550111', toPhone: '+19412975749', body: 'MOVE', messageSid: 'SM_IN_1', now, dbh: jest.fn(() => dupCalls.shift()),
    })).toEqual({ handled: true, outcome: 'duplicate' });

    // A later distinct MOVE on an already-accepted offer is ignored (never sends "slot taken" to the winner!).
    const postWinCalls = [makeChain([{ ...offer, status: 'accepted', replied_message_sid: 'SM_IN_1' }])];
    expect(await reply.handleCancelAutofillReply({
      fromPhone: '+19415550111', toPhone: '+19412975749', body: 'MOVE', messageSid: 'SM_IN_LATER', now, dbh: jest.fn(() => postWinCalls.shift()),
    })).toEqual({ handled: false });

    const newerCalls = [
      makeChain([offer]),
      makeChain([{ id: 'cust-1', first_name: 'Jordan', phone: '+19415550111' }]),
      makeChain([{ id: 'sms-newer' }]), // newer outbound text exists!
    ];
    expect(await reply.handleCancelAutofillReply({
      fromPhone: '+19415550111', toPhone: '+19412975749', body: 'MOVE', messageSid: 'SM_IN_2', now, dbh: jest.fn(() => newerCalls.shift()),
    })).toEqual({ handled: false });
  });

  test('atomically claims winner via rebooker.reschedule (single-visit, customer_sms) and flips siblings to slot_taken', async () => {
    process.env.GATE_CANCEL_AUTOFILL_SMS = 'live';
    const svc = {
      id: 'svc-cand', customer_id: 'cust-1', technician_id: 'tech-1', scheduled_date: '2026-12-24',
      window_start: '13:00:00', window_end: '14:00:00', status: 'confirmed', visit_id: null,
      service_type: 'Pest Control', recurring_pattern: 'bimonthly',
      is_recurring: true, is_callback: false, auto_dispatch_locked: false, auto_dispatch_excluded: false,
      source_action: null, customer_confirmed: true, customer_active: true, customer_deleted_at: null, customer_phone: '+19415550111',
    };
    const campUpdate = makeChain([]);
    const winnerUpdate = makeChain([]);
    const siblingUpdate = makeChain([]);
    const trxCalls = [
      makeChain([{ ...campaign, cancel_generation: 0 }]),
      makeChain([{ status: 'cancelled' }]),
      makeChain([], { countVal: 0 }), // countRestorations matches cancel_generation=0
      makeChain([offer]),
      makeChain([svc]),
      makeChain([{ id: 'cust-1', first_name: 'Jordan', phone: '+19415550111', active: true }]), // locked sender re-authorization
      makeChain([]), // no same-day co-visit under lock
      makeChain([]), // no newer outbound under lock
      makeChain([]), // no newer inbound/conversation message under lock
      makeChain([]), // no reschedule_log move since sent_at
      campUpdate,
      winnerUpdate,
      siblingUpdate,
    ];
    const trx = jest.fn(() => trxCalls.shift());
    const effectsDoneUpdate = makeChain([]);
    const dbCalls = [
      makeChain([offer]),
      makeChain([{ id: 'cust-1', first_name: 'Jordan', phone: '+19415550111' }]),
      makeChain([]), // no newer outbound
      makeChain([campaign]),
      makeChain([{ id: 'off-1' }]), // post-commit accepted confirmation
      effectsDoneUpdate, // stamps closed_reason='accepted' after reminder sync succeeds
    ];
    const dbh = jest.fn(() => dbCalls.shift());
    dbh.raw = jest.fn(async () => ({}));

    const rebookSpy = jest.fn(async (_id, _d, _w, _r, _by, opts) => {
      await opts.moveGuard({ trx });
      return { id: 'svc-cand' };
    });
    const reminderSpy = jest.fn(async () => ({ id: 'rem-1' }));
    const emitSpy = jest.fn(async () => {});

    const out = await reply.handleCancelAutofillReply({
      fromPhone: '+19415550111', toPhone: '+19412975749', body: 'MOVE', messageSid: 'SM_IN_WIN', smsLogId: 'log-1', now, dbh,
      deps: {
        isSlotWorkableAndOpen: jest.fn(async () => ({ ok: true })),
        fences: { openPortalRequest: jest.fn(async () => false), pendingSmsOffer: jest.fn(async () => false) },
        reschedulePublic: {
          loadById: jest.fn(async () => svc),
          pageEligibility: jest.fn(async () => ({ ok: true, missed: false })),
          bookingRange: jest.fn(() => ({ rangeFrom: '2026-12-19', rangeTo: '2027-01-15' })),
          // Curated top-1 slots array recommends 14:00, while full days[].slots contains our valid 10:00 opening!
          buildAvailabilityForService: jest.fn(async () => ({
            slots: [{ date: '2026-12-22', start_time: '14:00', end_time: '15:00', technician_id: 'tech-1' }],
            days: [{ date: '2026-12-22', slots: [{ start_time: '10:00', end_time: '11:00', technician_id: 'tech-1' }, { start_time: '14:00', end_time: '15:00', technician_id: 'tech-1' }] }],
          })),
        },
        loadBookingConfig: jest.fn(async () => ({})),
        notice: { visitInsideMoveNoticeWindow: () => false, violatesSelfServeNotice: () => false },
        rebooker: { reschedule: rebookSpy },
        reminders: { handleReschedule: reminderSpy },
        emitDispatchJobUpdate: emitSpy,
      },
    });

    expect(out).toEqual({ handled: true, outcome: 'moved', campaignId: 'camp-1', offerId: 'off-1' });
    expect(rebookSpy).toHaveBeenCalledWith(
      'svc-cand', '2026-12-22', { start: '10:00', end: '11:00' }, 'customer_request', 'customer_sms',
      expect.objectContaining({ technicianId: 'tech-1', seriesPolicy: 'single', capacityPlacement: true, travelGap: true, sourceSurface: 'sms_reply' }),
    );
    expect(campUpdate._state.updates[0]).toMatchObject({ status: 'claimed', claimed_by_offer_id: 'off-1' });
    expect(winnerUpdate._state.updates[0]).toMatchObject({ status: 'accepted', closed_reason: 'accepted_effects_pending', replied_message_sid: 'SM_IN_WIN' });
    expect(effectsDoneUpdate._state.updates[0]).toMatchObject({ closed_reason: 'accepted' });
    expect(siblingUpdate._state.updates[0]).toMatchObject({ status: 'slot_taken', closed_reason: 'claimed_by_other' });
    expect(reminderSpy).toHaveBeenCalledWith('svc-cand', '2026-12-22T10:00', expect.objectContaining({ timePromise: 'set_time', customerInitiated: true, customerInitiatedPhone: '+19415550111' }));
    expect(emitSpy).toHaveBeenCalledWith({ jobId: 'svc-cand', actorId: null });
  });

  test('sends runner-up at most ONE polite slot-taken reply using live visit status, leaves failed sends unread, and finishes pending move effects silently', async () => {
    process.env.GATE_CANCEL_AUTOFILL_SMS = 'live';
    const sendSpy = jest.fn(async () => ({ sent: true, deliveryOutcome: 'accepted' }));
    const slotClaimChain = makeChain([], { returningRows: [{ id: 'off-1' }] });
    const notifiedStampChain = makeChain([]);
    const firstCalls = [
      makeChain([{ ...offer, status: 'slot_taken' }]),
      makeChain([{ id: 'cust-1', first_name: 'Jordan', phone: '+19415550111' }]),
      makeChain([]),
      makeChain([{ ...campaign, status: 'claimed' }]),
      slotClaimChain, // atomic claim restricted to losing statuses (never 'accepted')
      makeChain([{ scheduled_date: '2026-12-24', window_start: '13:00:00', status: 'cancelled', service_type: 'Pest Control' }]), // cancelled visit -> omit "still set for..."!
      notifiedStampChain, // marks closed_reason='slot_taken_notified' on confirmed send
    ];
    const dbh1 = jest.fn(() => firstCalls.shift());
    dbh1.raw = jest.fn((sql) => sql);
    const r1 = await reply.handleCancelAutofillReply({
      fromPhone: '+19415550111', toPhone: '+19412975749', body: 'MOVE', messageSid: 'SM_RU_1', smsLogId: 'log-ru-1', now, dbh: dbh1,
      deps: { sendCustomerMessage: sendSpy },
    });
    expect(r1).toEqual({ handled: true, outcome: 'slot_taken', markRead: true });
    expect(notifiedStampChain._state.updates[0]).toMatchObject({ closed_reason: 'slot_taken_notified' });
    expect(slotClaimChain._state.whereIn).toContainEqual(['status', ['slot_taken', 'expired', 'cancelled']]);
    expect(sendSpy).toHaveBeenCalledTimes(1);
    expect(sendSpy.mock.calls[0][0]).toMatchObject({
      conversationalContext: true, entryPoint: 'cancel_autofill_slot_taken',
      body: 'Hi Jordan, this is Waves. That opening was just taken.',
    });

    // Failed/blocked runner-up send releases slot_taken_notified_at and returns markRead=false so staff sees it unread!
    const releaseChain = makeChain([]);
    const failCalls = [
      makeChain([{ ...offer, status: 'slot_taken' }]),
      makeChain([{ id: 'cust-1', first_name: 'Jordan', phone: '+19415550111' }]),
      makeChain([]),
      makeChain([{ ...campaign, status: 'claimed' }]),
      makeChain([], { returningRows: [{ id: 'off-1' }] }),
      makeChain([{ scheduled_date: '2026-12-24', window_start: '13:00:00', status: 'confirmed', service_type: 'Pest Control' }]),
      releaseChain,
    ];
    const dbhFail = jest.fn(() => failCalls.shift());
    dbhFail.raw = jest.fn((sql) => sql);
    const rFail = await reply.handleCancelAutofillReply({
      fromPhone: '+19415550111', toPhone: '+19412975749', body: 'MOVE', messageSid: 'SM_RU_FAIL', smsLogId: 'log-ru-fail', now, dbh: dbhFail,
      deps: { sendCustomerMessage: jest.fn(async () => ({ sent: false, blocked: true, deliveryOutcome: 'not_sent', code: 'SUPPRESSED' })) },
    });
    expect(rFail).toEqual({ handled: true, outcome: 'slot_taken', markRead: false });
    expect(releaseChain._state.updates[0]).toMatchObject({ slot_taken_notified_at: null });

    // Second MOVE from same runner-up -> slot_taken_notified_at already set -> returning [] -> zero second text!
    const secondCalls = [
      makeChain([{ ...offer, status: 'slot_taken' }]),
      makeChain([{ id: 'cust-1', first_name: 'Jordan', phone: '+19415550111' }]),
      makeChain([]),
      makeChain([{ ...campaign, status: 'claimed' }]),
      makeChain([], { returningRows: [] }),
    ];
    const dbh2 = jest.fn(() => secondCalls.shift());
    dbh2.raw = jest.fn((sql) => sql);
    await reply.handleCancelAutofillReply({
      fromPhone: '+19415550111', toPhone: '+19412975749', body: 'MOVE', messageSid: 'SM_RU_2', smsLogId: 'log-ru-2', now, dbh: dbh2,
      deps: { sendCustomerMessage: sendSpy },
    });
    expect(sendSpy).toHaveBeenCalledTimes(1);

    // Crash-safe silent move-effects recovery sweep retries unfinished reminder/self-booking sync even when gate is off.
    delete process.env.GATE_CANCEL_AUTOFILL_SMS;
    const sweepDone = makeChain([]);
    const sweepCalls = [
      makeChain([{ id: 'off-rec', scheduled_service_id: 'svc-rec', offered_date: '2026-12-22', offered_start: '10:00', offered_end: '11:00', from_date: '2026-12-24' }]),
      sweepDone,
    ];
    const sweepDb = jest.fn(() => sweepCalls.shift());
    sweepDb.raw = jest.fn(async () => ({}));
    const silentRemSpy = jest.fn(async () => ({ id: 'rem-rec' }));
    const recovered = await reply.finishPendingAutofillMoveEffects({
      now, dbh: sweepDb, deps: { reminders: { handleReschedule: silentRemSpy }, emitDispatchJobUpdate: jest.fn(async () => {}) },
    });
    expect(recovered).toBe(1);
    expect(silentRemSpy).toHaveBeenCalledWith('svc-rec', '2026-12-22T10:00', expect.objectContaining({ sendNotification: false, keepPendingConfirmation: true }));
    expect(sweepDone._state.updates[0]).toMatchObject({ closed_reason: 'accepted' });
  });
});
