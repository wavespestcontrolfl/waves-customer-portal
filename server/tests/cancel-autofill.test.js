/**
 * Cancellation autofill SMS — Slice 1 (shadow foundation, GATE_CANCEL_AUTOFILL_SMS).
 * Guards:
 *  - Gate off -> instant no-op with zero DB queries.
 *  - Gate mode parser supports off (default), shadow, and live/true.
 *  - Short cadences (monthly/biweekly/weekly/lawn_rounds_9/<=35d) cap pull-up at 3 days;
 *    bi-monthly/quarterly cap at 7 days.
 *  - Campaigns expire 25h before slot start (strictly before 24h lock) and skip
 *    cancellations inside the 24h cutoff.
 *  - Mass/series cancellations (>=2 cancels in 5m on same tech-day or customer) and
 *    tech-day cap (max 2) are skipped.
 *  - Candidate finder excludes cancelling customer, oversized durations, >15m drive detour,
 *    suppressed/opted-out/cooldown/open-offer phones, duplicate shared phones, and caps at 3.
 *  - Offer copy says "Waves" only, unsigned, no owner name, arrival window formatted, MOVE keyword.
 *  - Slice 1 records shadow rows only (zero sends) and never throws on DB errors.
 */
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/scheduling/gap-candidates', () => ({
  analyzeGapCandidate: jest.fn(),
  loadGapCandidate: jest.fn(),
}));
jest.mock('../services/scheduling/blackout-dates', () => ({
  getBlackoutDates: jest.fn(async () => new Set()),
}));
jest.mock('../services/technician-eligibility', () => ({
  applyAssignable: jest.fn((q) => q),
  absentTechDays: jest.fn(async () => new Set()),
  shiftExcluding: jest.fn(async () => null),
  loadTechShifts: jest.fn(async () => () => null),
}));
jest.mock('../services/scheduling/day-blocks', () => ({
  loadDayBlocks: jest.fn(async () => []),
}));
jest.mock('../services/disclaimed-number-holds', () => ({
  disclaimedNumberBlocksSend: jest.fn(async () => false),
}));

const featureGates = require('../config/feature-gates');
const { analyzeGapCandidate } = require('../services/scheduling/gap-candidates');
const { shiftExcluding } = require('../services/technician-eligibility');
const cancelAutofill = require('../services/cancel-autofill');

function makeChain(rows = [], { countVal = 0, returningRows = null } = {}) {
  const state = { inserts: [], updates: [], where: [], whereIn: [], firstArgs: [] };
  const chain = {
    _state: state,
    join: jest.fn(() => chain),
    leftJoin: jest.fn(() => chain),
    where: jest.fn((...args) => { state.where.push(args); return chain; }),
    orWhere: jest.fn(() => chain),
    orWhereRaw: jest.fn(() => chain),
    whereIn: jest.fn((...args) => { state.whereIn.push(args); return chain; }),
    whereNot: jest.fn(() => chain),
    whereNotIn: jest.fn((...args) => { state.whereNotIn = state.whereNotIn || []; state.whereNotIn.push(args); return chain; }),
    orWhereNotIn: jest.fn((...args) => { state.orWhereNotIn = state.orWhereNotIn || []; state.orWhereNotIn.push(args); return chain; }),
    whereNull: jest.fn(() => chain),
    whereNotNull: jest.fn(() => chain),
    forUpdate: jest.fn(() => chain),
    distinct: jest.fn(() => chain),
    select: jest.fn(() => chain),
    pluck: jest.fn(async () => rows),
    first: jest.fn(async (...args) => { state.firstArgs.push(args); return Array.isArray(rows) ? rows[0] || null : rows; }),
    count: jest.fn(() => ({ first: jest.fn(async () => ({ cnt: String(countVal), n: String(countVal) })) })),
    update: jest.fn((payload) => {
      state.updates.push(payload);
      return {
        returning: jest.fn(async () => returningRows ?? []),
        then: (resolve, reject) => Promise.resolve(1).then(resolve, reject),
      };
    }),
    insert: jest.fn((payload) => {
      state.inserts.push(payload);
      return {
        returning: jest.fn(async () => returningRows ?? [{ id: 'row-1', ...payload }]),
        onConflict: jest.fn(() => ({
          ignore: jest.fn(() => ({
            returning: jest.fn(async () => returningRows ?? [{ id: 'camp-1', ...payload }]),
          })),
        })),
        then: (resolve, reject) => Promise.resolve([1]).then(resolve, reject),
      };
    }),
    then: (resolve, reject) => Promise.resolve(rows).then(resolve, reject),
  };
  return chain;
}

const origGate = process.env.GATE_CANCEL_AUTOFILL_SMS;
const origHoldGate = process.env.GATE_VISIT_HOLD;
const origPropScope = process.env.GATE_APP_PROPERTY_SCOPE;
const origPropTexts = process.env.GATE_APP_PROPERTY_TEXTS;
afterEach(() => {
  if (origGate === undefined) delete process.env.GATE_CANCEL_AUTOFILL_SMS;
  else process.env.GATE_CANCEL_AUTOFILL_SMS = origGate;
  if (origHoldGate === undefined) delete process.env.GATE_VISIT_HOLD;
  else process.env.GATE_VISIT_HOLD = origHoldGate;
  if (origPropScope === undefined) delete process.env.GATE_APP_PROPERTY_SCOPE;
  else process.env.GATE_APP_PROPERTY_SCOPE = origPropScope;
  if (origPropTexts === undefined) delete process.env.GATE_APP_PROPERTY_TEXTS;
  else process.env.GATE_APP_PROPERTY_TEXTS = origPropTexts;
  jest.clearAllMocks();
  analyzeGapCandidate.mockReset();
  shiftExcluding.mockReset();
  shiftExcluding.mockResolvedValue(null);
});

describe('GATE_CANCEL_AUTOFILL_SMS gate readers', () => {
  test('defaults to off and maps shadow / live / true cleanly', () => {
    delete process.env.GATE_CANCEL_AUTOFILL_SMS;
    expect(featureGates.cancelAutofillSmsMode()).toBe('off');
    expect(featureGates.cancelAutofillSmsEnabled()).toBe(false);
    expect(featureGates.cancelAutofillSmsLive()).toBe(false);

    expect(featureGates.cancelAutofillSmsMode({ GATE_CANCEL_AUTOFILL_SMS: 'shadow' })).toBe('shadow');
    expect(featureGates.cancelAutofillSmsEnabled({ GATE_CANCEL_AUTOFILL_SMS: 'shadow' })).toBe(true);
    expect(featureGates.cancelAutofillSmsLive({ GATE_CANCEL_AUTOFILL_SMS: 'shadow' })).toBe(false);

    expect(featureGates.cancelAutofillSmsMode({ GATE_CANCEL_AUTOFILL_SMS: 'live' })).toBe('live');
    expect(featureGates.cancelAutofillSmsLive({ GATE_CANCEL_AUTOFILL_SMS: 'true' })).toBe(true);
    expect(featureGates.cancelAutofillSmsMode({ GATE_CANCEL_AUTOFILL_SMS: 'yes' })).toBe('off');
  });
});

describe('pure scheduling & copy rules', () => {
  test('caps pull-up at 3 days for monthly/monthly_nth_weekday/seasonal_feb_oct/biweekly/weekly/lawn cadences and 7 days for bi-monthly/quarterly', () => {
    expect(cancelAutofill.maxMoveUpDaysForVisit({ recurring_pattern: 'monthly' })).toBe(3);
    expect(cancelAutofill.maxMoveUpDaysForVisit({ recurring_pattern: 'monthly_nth_weekday', recurring_interval_days: null })).toBe(3);
    expect(cancelAutofill.maxMoveUpDaysForVisit({ recurring_pattern: 'seasonal_feb_oct', recurring_interval_days: null })).toBe(3);
    expect(cancelAutofill.maxMoveUpDaysForVisit({ recurring_pattern: 'lawn_rounds_9' })).toBe(3);
    expect(cancelAutofill.maxMoveUpDaysForVisit({ recurring_pattern: 'every_6_weeks' })).toBe(3);
    expect(cancelAutofill.maxMoveUpDaysForVisit({ recurring_pattern: 'custom', recurring_interval_days: 42 })).toBe(3);
    expect(cancelAutofill.maxMoveUpDaysForVisit({ service_type: 'Monthly Pest Control Service' })).toBe(3);
    expect(cancelAutofill.maxMoveUpDaysForVisit({ service_type: 'Lawn Care Service' })).toBe(3);
    expect(cancelAutofill.maxMoveUpDaysForVisit({ recurring_interval_days: 30 })).toBe(3);
    expect(cancelAutofill.maxMoveUpDaysForVisit({ service_type: 'Bi-Monthly Pest Control Service', recurring_pattern: 'bimonthly', recurring_interval_days: 60 })).toBe(7);
    expect(cancelAutofill.maxMoveUpDaysForVisit({ recurring_pattern: 'quarterly' })).toBe(7);
  });

  test('expires campaigns 25 hours before slot start (strictly ahead of 24h route lock)', () => {
    const exp = cancelAutofill.campaignExpiresAt('2026-12-22', '10:00');
    // 2026-12-22 10:00 EST (UTC-5) = 2026-12-22T15:00:00Z; minus 25h = 2026-12-21T14:00:00Z (9:00 AM EST)
    expect(exp.toISOString()).toBe('2026-12-21T14:00:00.000Z');
  });

  test('preserves short stored durations when window_end is missing (occupancyBlockFor)', () => {
    const slot = cancelAutofill.resolveSlotBounds({
      scheduled_date: '2026-12-22', window_start: '10:00:00', window_end: null, estimated_duration_minutes: 30,
    });
    expect(slot).toMatchObject({ slotDate: '2026-12-22', slotStart: '10:00', slotEnd: '10:30', durationMin: 30 });
  });

  test('spreads real heldColumn() cleanly in both GATE_VISIT_HOLD off and on modes and skips held visits when on', async () => {
    process.env.GATE_CANCEL_AUTOFILL_SMS = 'shadow';
    delete process.env.GATE_VISIT_HOLD;
    const offVisit = makeChain([{
      id: 'job-off', customer_id: 'cust-0', technician_id: 'tech-1',
      scheduled_date: '2026-12-19', window_start: '09:00:00', window_end: '10:00:00',
      estimated_duration_minutes: 60, status: 'cancelled', held_at: '2026-12-10T12:00:00Z',
    }]);
    const offCalls = [offVisit, makeChain(['job-off'])];
    await cancelAutofill.onVisitCancelledForAutofill('job-off', { conn: jest.fn(() => offCalls.shift()), now: new Date('2026-12-18T15:00:00.000Z') });
    expect(offVisit._state.firstArgs[0].every((c) => typeof c === 'string')).toBe(true);
    expect(offVisit._state.firstArgs[0]).not.toContain('held_at');

    process.env.GATE_VISIT_HOLD = 'true';
    const onVisit = makeChain([{
      id: 'job-held', customer_id: 'cust-0', technician_id: 'tech-1',
      scheduled_date: '2026-12-22', window_start: '10:00:00', window_end: '11:00:00',
      estimated_duration_minutes: 60, status: 'cancelled', held_at: '2026-12-10T12:00:00Z',
    }]);
    const onCalls = [onVisit, makeChain(['job-held'])];
    const res = await cancelAutofill.onVisitCancelledForAutofill('job-held', { conn: jest.fn(() => onCalls.shift()), now: new Date('2026-12-18T15:00:00.000Z') });
    expect(onVisit._state.firstArgs[0].every((c) => typeof c === 'string')).toBe(true);
    expect(onVisit._state.firstArgs[0]).toContain('held_at');
    expect(res).toEqual({ skipped: 'visit_was_held' });
  });

  test('formats Waves-only unsigned GSM-7 copy with arrival window and MOVE keyword (no bare YES, no owner name)', () => {
    const msg = cancelAutofill.buildOfferMessage({
      firstName: 'Jordan',
      serviceType: 'Pest Control Service',
      slotDate: '2026-12-22',
      slotStart: '09:00',
      fromDate: '2026-12-24',
    });
    expect(msg).toContain('Hi Jordan, this is Waves.');
    expect(msg).toContain('9:00 AM - 11:00 AM');
    expect(msg).toContain('Reply MOVE to take it.');
    expect(msg).not.toMatch(/Waves Pest Control/i);
    expect(msg).not.toMatch(/\bAdam\b/i);
    expect(msg).not.toMatch(/Reply YES/i);
    expect(msg.length).toBeLessThanOrEqual(160);
  });
});

describe('onVisitCancelledForAutofill guards', () => {
  test('returns gate_off with ZERO DB queries when GATE_CANCEL_AUTOFILL_SMS is unset', async () => {
    delete process.env.GATE_CANCEL_AUTOFILL_SMS;
    const conn = jest.fn();
    const res = await cancelAutofill.onVisitCancelledForAutofill('job-1', { conn });
    expect(res).toEqual({ skipped: 'gate_off' });
    expect(conn).not.toHaveBeenCalled();
  });

  test('skips cancellations inside the 25h pre-lock cutoff', async () => {
    process.env.GATE_CANCEL_AUTOFILL_SMS = 'shadow';
    const calls = [
      makeChain([{
        id: 'job-1', customer_id: 'cust-0', technician_id: 'tech-1',
        scheduled_date: '2026-12-19', window_start: '09:00:00', window_end: '10:00:00',
        estimated_duration_minutes: 60, status: 'cancelled',
      }]),
      makeChain(['job-1']),
    ];
    const conn = jest.fn(() => calls.shift());
    // Dec 18 10:00 AM EST -> Dec 19 09:00 AM EST is 23h away (inside 25h cutoff)
    const now = new Date('2026-12-18T15:00:00.000Z');
    const res = await cancelAutofill.onVisitCancelledForAutofill('job-1', { conn, now });
    expect(res).toEqual({ skipped: 'inside_24h_cutoff' });
  });

  test('skips mass/series cancellations (route-occupying transitions only) and invalidates earlier burst campaigns even when 2nd cancel is beyond horizon', async () => {
    process.env.GATE_CANCEL_AUTOFILL_SMS = 'shadow';
    const historyChain = makeChain(['job-1', 'job-2']);
    const campCancel = makeChain([], { returningRows: [{ id: 'camp-earlier' }] });
    const offerCancel = makeChain([]);
    const calls = [
      makeChain([{
        id: 'job-2', customer_id: 'cust-0', technician_id: null,
        scheduled_date: '2027-01-15', window_start: '10:00:00', window_end: '11:00:00',
        estimated_duration_minutes: 60, status: 'cancelled',
      }]),
      historyChain,
      campCancel,
      offerCancel,
    ];
    const conn = jest.fn(() => calls.shift());
    const now = new Date('2026-12-18T15:00:00.000Z');
    const res = await cancelAutofill.onVisitCancelledForAutofill('job-2', { conn, now });
    expect(res).toEqual({ skipped: 'mass_or_series_cancel' });
    expect(historyChain._state.whereIn).toContainEqual(['h.from_status', expect.arrayContaining(['pending', 'confirmed', 'en_route', 'on_site'])]);
    expect(campCancel._state.updates[0]).toMatchObject({ status: 'cancelled', skip_reason: 'mass_or_series_cancel' });
    expect(offerCancel._state.updates[0]).toMatchObject({ status: 'cancelled', closed_reason: 'mass_or_series_cancel' });
  });

  test('suppressed cancellations still run burst invalidation without creating a new campaign', async () => {
    process.env.GATE_CANCEL_AUTOFILL_SMS = 'shadow';
    const campCancel = makeChain([], { returningRows: [{ id: 'camp-prev' }] });
    const offerCancel = makeChain([]);
    const burstCalls = [
      makeChain([{
        id: 'job-bulk', customer_id: 'cust-0', technician_id: 'tech-1',
        scheduled_date: '2026-12-22', window_start: '10:00:00', window_end: '11:00:00',
        estimated_duration_minutes: 60, status: 'cancelled',
      }]),
      makeChain(['job-single', 'job-bulk']),
      campCancel,
      offerCancel,
    ];
    const rBurst = await cancelAutofill.onVisitCancelledForAutofill('job-bulk', {
      conn: jest.fn(() => burstCalls.shift()), now: new Date('2026-12-18T15:00:00.000Z'), suppressNewCampaign: true,
    });
    expect(rBurst).toEqual({ skipped: 'mass_or_series_cancel' });
    expect(campCancel._state.updates[0]).toMatchObject({ status: 'cancelled' });

    const singleCalls = [
      makeChain([{
        id: 'job-bulk-only', customer_id: 'cust-0', technician_id: 'tech-1',
        scheduled_date: '2026-12-22', window_start: '10:00:00', window_end: '11:00:00',
        estimated_duration_minutes: 60, status: 'cancelled',
      }]),
      makeChain(['job-bulk-only']),
    ];
    const rSupp = await cancelAutofill.onVisitCancelledForAutofill('job-bulk-only', {
      conn: jest.fn(() => singleCalls.shift()), now: new Date('2026-12-18T15:00:00.000Z'), suppressNewCampaign: true,
    });
    expect(rSupp).toEqual({ skipped: 'suppressed' });
  });

  test('enforces MAX_CAMPAIGNS_PER_TECH_DAY cap', async () => {
    process.env.GATE_CANCEL_AUTOFILL_SMS = 'shadow';
    const calls = [
      makeChain([{
        id: 'job-3', customer_id: 'cust-0', technician_id: 'tech-1',
        scheduled_date: '2026-12-22', window_start: '10:00:00', window_end: '11:00:00',
        estimated_duration_minutes: 60, status: 'cancelled',
      }]),
      makeChain(['job-3']), // single cancel
      makeChain([], { countVal: 2 }), // already at cap 2
    ];
    const conn = jest.fn(() => calls.shift());
    const now = new Date('2026-12-18T15:00:00.000Z');
    const res = await cancelAutofill.onVisitCancelledForAutofill('job-3', { conn, now });
    expect(res).toEqual({ skipped: 'tech_day_cap' });
  });

  test('records shadow campaign & offers under canonical occupancy/tech-day/sms_offers locks, rechecks slot & cooldown in trx, and NEVER throws', async () => {
    process.env.GATE_CANCEL_AUTOFILL_SMS = 'shadow';
    const cancelledRecheck = makeChain([{ status: 'cancelled', technician_id: 'tech-1', scheduled_date: '2026-12-22', window_start: '10:00:00' }]);
    const burstRecheck = makeChain(['job-9']);
    const restorationCount = makeChain([], { countVal: 1 }); // restored once earlier -> cancel_generation = 1
    const lockedDayCap = makeChain([], { countVal: 0 });
    const cooldownRecheck = makeChain([{ phone_last10: '9415550222', customer_id: 'cust-2' }]); // concurrently claimed!
    const smsOfferRecheck = makeChain(['9415550333']); // competing sms_offers opened concurrently!
    const cancellingCustPhones = makeChain([{ phone: '9415550999' }]);
    const lockedVisits = makeChain([{
      id: 'svc-1', customer_id: 'cust-1', property_id: null, technician_id: 'tech-1', scheduled_date: '2026-12-24',
      window_start: '13:00:00', window_end: '14:00:00', status: 'confirmed', visit_id: null,
      is_recurring: true, is_callback: false, estimated_duration_minutes: 60, auto_dispatch_locked: false, auto_dispatch_excluded: false,
      source_action: null, customer_confirmed: true,
      phone: '9415550111', first_name: 'Pat', last_name: 'Sample', customer_active: true, customer_deleted_at: null,
    }]);
    const coVisitsRecheck = makeChain([]);
    const lockedPrefs = makeChain([{ customer_id: 'cust-1', sms_enabled: true, appointment_notify_primary: true, service_reminder_24h: true }]);
    const campInsert = makeChain([], { returningRows: [{ id: 'camp-99' }] });
    const offerInsert = makeChain([]);
    const trxCalls = [cancelledRecheck, burstRecheck, restorationCount, lockedDayCap, cooldownRecheck, smsOfferRecheck, cancellingCustPhones, lockedVisits, coVisitsRecheck, lockedPrefs, campInsert, offerInsert];
    const trx = jest.fn(() => trxCalls.shift());
    trx.raw = jest.fn(async () => ({}));
    const calls = [
      makeChain([{
        id: 'job-9', customer_id: 'cust-0', technician_id: 'tech-1',
        scheduled_date: '2026-12-22', window_start: '10:00:00', window_end: '11:30:00',
        estimated_duration_minutes: 90, status: 'cancelled',
      }]),
      makeChain(['job-9']),
      makeChain([], { countVal: 0 }),
    ];
    const conn = jest.fn(() => calls.shift());
    conn.transaction = jest.fn(async (cb) => cb(trx));

    const now = new Date('2026-12-18T15:00:00.000Z');
    const workableSpy = jest.fn(async () => ({ ok: true }));
    const res = await cancelAutofill.onVisitCancelledForAutofill('job-9', {
      conn,
      now,
      deps: {
        isSlotWorkableAndOpen: workableSpy,
        loadSuppressionState: jest.fn(async () => ({ suppressionLoaded: true, suppression: null })),
        findCandidates: jest.fn(async () => [
          {
            customerId: 'cust-1', scheduledServiceId: 'svc-1', phoneLast10: '9415550111',
            fromDate: '2026-12-24', fromStart: '13:00', offeredEnd: '11:00', addedDriveMin: 6,
            visitSnapshot: { date: '2026-12-24', start: '13:00', end: '14:00', status: 'confirmed', customer_id: 'cust-1', visit_id: null },
          },
          {
            customerId: 'cust-2', scheduledServiceId: 'svc-2', phoneLast10: '9415550222',
            fromDate: '2026-12-24', fromStart: '14:00', offeredEnd: '11:00', addedDriveMin: 8,
            visitSnapshot: { date: '2026-12-24', start: '14:00', end: '15:00', status: 'confirmed', customer_id: 'cust-2', visit_id: null },
          },
          {
            customerId: 'cust-3', scheduledServiceId: 'svc-3', phoneLast10: '9415550333',
            fromDate: '2026-12-24', fromStart: '15:00', offeredEnd: '11:00', addedDriveMin: 9,
            visitSnapshot: { date: '2026-12-24', start: '15:00', end: '16:00', status: 'confirmed', customer_id: 'cust-3', visit_id: null },
          },
        ]),
      },
    });
    expect(res).toEqual({ mode: 'shadow', campaignId: 'camp-99', offerCount: 1 });
    expect(workableSpy).toHaveBeenCalledTimes(2); // initial check + locked recheck inside trx!
    expect(trx.raw).toHaveBeenCalledWith('SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?::text))', ['sms_offers', '9415550111']);
    expect(trx.raw).toHaveBeenCalledWith(expect.stringContaining('pg_advisory_xact_lock'), ['p:9415550111']);
    expect(campInsert._state.inserts[0]).toMatchObject({ mode: 'shadow', status: 'open', cancel_generation: 1, slot_date: '2026-12-22', slot_start: '10:00', slot_end: '11:30' });
    expect(offerInsert._state.inserts[0]).toMatchObject({ campaign_id: 'camp-99', status: 'shadow', phone_last10: '9415550111', offered_end: '11:00' });
    expect(lockedPrefs.select).toHaveBeenCalledWith('customer_id', 'sms_enabled', 'appointment_notify_primary', 'service_reminder_24h');

    const failingConn = jest.fn(() => { throw new Error('db_down'); });
    const errRes = await cancelAutofill.onVisitCancelledForAutofill('job-9', { conn: failingConn, now });
    expect(errRes.skipped).toBe('error');

    const restoreCamp = makeChain([], { returningRows: [{ id: 'camp-99' }] });
    const restoreOffers = makeChain([]);
    const restoreCalls = [restoreCamp, restoreOffers];
    const restoreTrx = jest.fn(() => restoreCalls.shift());
    const restoreConn = jest.fn();
    restoreConn.transaction = jest.fn(async (cb) => cb(restoreTrx));
    const invalidated = await cancelAutofill.invalidateRestoredVisitCampaign('job-9', { conn: restoreConn, now, beforeGeneration: 1 });
    expect(restoreConn.transaction).toHaveBeenCalledTimes(1);
    expect(restoreCamp._state.where).toContainEqual(['cancel_generation', '<', 1]);
    expect(invalidated).toBe(1);

    // Delayed cancel hook from generation 0 is fenced out BEFORE burst cleanup once restoration count advances to 1.
    const staleOuter = [
      makeChain([{ id: 'job-9', customer_id: 'cust-0', technician_id: 'tech-1', scheduled_date: '2026-12-22', window_start: '10:00:00', window_end: '11:00:00', estimated_duration_minutes: 60, status: 'cancelled' }]),
      makeChain([], { countVal: 1 }),
    ];
    const staleConn = jest.fn(() => staleOuter.shift());
    const staleRes = await cancelAutofill.onVisitCancelledForAutofill('job-9', {
      conn: staleConn, now, expectedGeneration: 0,
      deps: { isSlotWorkableAndOpen: jest.fn(async () => ({ ok: true })), findCandidates: jest.fn(async () => []) },
    });
    expect(staleRes).toEqual({ skipped: 'stale_cancel_generation' });
    expect(staleConn).toHaveBeenCalledTimes(2); // never reached burst cleanup!
    expect(restoreCamp._state.updates[0]).toMatchObject({ status: 'cancelled', skip_reason: 'cancelled_visit_restored' });
    expect(restoreOffers._state.updates[0]).toMatchObject({ status: 'cancelled', closed_reason: 'cancelled_visit_restored' });
  });
});

describe('findCancellationFillCandidates filtering & ranking', () => {
  test('filters cancelling customer, short-cadence >3d, oversized duration, >15m drive, suppressed, cooldown, shared phone, and caps at 3', async () => {
    const slot = { slotDate: '2026-12-22', slotStart: '10:00', slotEnd: '11:00', startMin: 600, endMin: 660, durationMin: 60 };
    const cancelledVisit = { id: 'job-x', customer_id: 'cust-canceller', technician_id: 'tech-1' };
    const mkVisit = (id, custId, phone, day, extra = {}) => ({
      day,
      row: { id, customer_id: custId, phone, window_start: '13:00:00' },
      candidate: {
        dayOpen: () => true,
        service: {
          id, customer_id: custId, technician_id: 'tech-1', scheduled_date: day, window_start: '13:00:00', window_end: '14:00:00',
          estimated_duration_minutes: 60, status: 'confirmed', service_type: 'Pest Control',
          recurring_pattern: 'bimonthly', ...extra,
        },
      },
    });

    const visits = [
      mkVisit('v-self', 'cust-canceller', '9415550001', '2026-12-24'), // excluded: same customer
      mkVisit('v-other-tech', 'cust-other-tech', '9415550098', '2026-12-24', { technician_id: 'tech-2' }), // excluded: assigned to another tech!
      mkVisit('v-self-phone', 'cust-spouse', '9415550001', '2026-12-24'), // excluded: shares cancelling customer's phone
      mkVisit('v-short-far', 'cust-2', '9415550002', '2026-12-27', { recurring_pattern: 'monthly' }), // excluded: 5d > 3d monthly cap
      mkVisit('v-too-long', 'cust-3', '9415550003', '2026-12-24', { estimated_duration_minutes: 90 }), // excluded: 90m > 60m slot
      mkVisit('v-far-drive', 'cust-4', '9415550004', '2026-12-24'), // excluded: 22m > 15m drive
      mkVisit('v-suppressed', 'cust-5', '9415550005', '2026-12-24'), // excluded: suppressed
      mkVisit('v-disclaimed', 'cust-5b', '9415550055', '2026-12-24'), // excluded: disclaimed number hold
      mkVisit('v-cooldown', 'cust-6', '9415550006', '2026-12-24'), // excluded: recent autofill cooldown
      mkVisit('v-open-offer', 'cust-7', '9415550007', '2026-12-24'), // excluded: open sms_offers
      mkVisit('v-optout', 'cust-8', '9415550008', '2026-12-24'), // excluded: sms_enabled=false
      mkVisit('v-good-1', 'cust-10', '9415550010', '2026-12-25'), // 12m drive
      mkVisit('v-good-2', 'cust-11', '9415550011', '2026-12-24'), // 4m drive (best!)
      mkVisit('v-shared-dup', 'cust-12', '9415550011', '2026-12-26'), // same phone as cust-11 -> deduped!
      mkVisit('v-good-3', 'cust-13', '9415550013', '2026-12-24'), // 8m drive
      mkVisit('v-good-4', 'cust-14', '9415550014', '2026-12-24'), // 14m drive (4th -> cut by max 3!)
    ];

    const driveById = {
      'v-far-drive': 22, 'v-suppressed': 5, 'v-disclaimed': 3, 'v-good-1': 12, 'v-good-2': 4,
      'v-shared-dup': 6, 'v-good-3': 8, 'v-good-4': 14,
    };
    analyzeGapCandidate.mockImplementation((cand) => ({
      routeFits: [{
        windowStart: '10:00',
        windowEnd: '11:00',
        estimatedArrival: '10:00',
        estimatedDeparture: '11:00',
        addedDriveMinutes: driveById[cand.service.id] ?? 10,
      }],
    }));

    const calls = [
      makeChain([{ phone_last10: '9415550006', customer_id: 'cust-6' }]), // recent autofill cooldown
      makeChain(['9415550007']), // open sms_offers
      makeChain([{ phone: '9415550001' }]), // cancelling customer's phones (blocks spouse sharing phone!)
      makeChain([
        { customer_id: 'cust-8', sms_enabled: false, appointment_notify_primary: true },
        { customer_id: 'cust-14', sms_enabled: true, appointment_notify_primary: false },
      ]),
    ];
    const conn = jest.fn(() => calls.shift());

    const picked = await cancelAutofill.findCancellationFillCandidates(conn, cancelledVisit, slot, {
      now: new Date('2026-12-18T15:00:00.000Z'),
      deps: {
        fillList: {
          movableVisits: jest.fn(async () => ({ visits })),
          fitInside: require('../services/day-replan/fill-list')._internals.fitInside,
        },
        loadVisitProperties: jest.fn(async () => new Map()),
        loadDayRouteContext: jest.fn(async () => ({ stops: [], scheduleBlocks: [], departure: 480, targetReturnMinutes: 1020, home: null, rampExtraMinutes: 0 })),
        loadSuppressionState: jest.fn(async ({ to }) => ({
          suppressionLoaded: true,
          suppression: to === '+19415550005' ? { active: true } : null,
        })),
        disclaimedNumberBlocksSend: jest.fn(async ({ to }) => to === '+19415550055'),
      },
    });

    expect(picked.map((p) => p.scheduledServiceId)).toEqual(['v-good-2', 'v-good-3', 'v-good-1']);
    expect(picked.map((p) => p.addedDriveMin)).toEqual([4, 8, 12]);
    // 60m visit filling a 90m (10:00-11:30) opening derives offeredEnd='11:00' from fitInside.length, NOT 11:30.
    const wideSlot = { slotDate: '2026-12-22', slotStart: '10:00', slotEnd: '11:30', startMin: 600, endMin: 690, durationMin: 90 };
    analyzeGapCandidate.mockReturnValueOnce({
      routeFits: [{ windowStart: '10:00', windowEnd: '11:00', estimatedArrival: '10:00', estimatedDeparture: '11:00', addedDriveMinutes: 4 }],
    });
    const wideCalls = [makeChain([]), makeChain([]), makeChain([]), makeChain([])];
    const widePicked = await cancelAutofill.findCancellationFillCandidates(jest.fn(() => wideCalls.shift()), cancelledVisit, wideSlot, {
      now: new Date('2026-12-18T15:00:00.000Z'),
      deps: {
        fillList: { movableVisits: jest.fn(async () => ({ visits: [mkVisit('v-60m', 'cust-20', '9415550020', '2026-12-24')] })), fitInside: require('../services/day-replan/fill-list')._internals.fitInside },
        loadDayRouteContext: jest.fn(async () => ({ stops: [], scheduleBlocks: [], departure: 480, targetReturnMinutes: 1020, home: null, rampExtraMinutes: 0 })),
        loadSuppressionState: jest.fn(async () => ({ suppressionLoaded: true, suppression: null })),
      },
    });
    expect(widePicked[0].offeredEnd).toBe('11:00');
  });

  test('honors propertyTextsEnforced gate: ignores property overrides when off, enforces when scope + texts gates are on', async () => {
    const slot = { slotDate: '2026-12-22', slotStart: '10:00', slotEnd: '11:00', startMin: 600, endMin: 660, durationMin: 60 };
    const cancelledVisit = { id: 'job-x', customer_id: 'cust-0', technician_id: 'tech-1' };
    const visits = [{
      day: '2026-12-24',
      row: { id: 'v-prop', customer_id: 'cust-1', property_id: 'prop-2', phone: '9415550099', window_start: '13:00:00' },
      candidate: {
        dayOpen: () => true,
        service: { id: 'v-prop', customer_id: 'cust-1', technician_id: 'tech-1', estimated_duration_minutes: 60, recurring_pattern: 'bimonthly' },
      },
    }];
    // Gates OFF: property true must NOT override account appointment_notify_primary=false, and loadVisitProperties isn't called.
    delete process.env.GATE_APP_PROPERTY_SCOPE;
    delete process.env.GATE_APP_PROPERTY_TEXTS;
    const loadPropsSpy = jest.fn(async () => new Map([[
      'v-prop',
      { property: { id: 'prop-2', is_primary: false, active: true, relationship: 'rental_owned' }, row: { appointment_notify_primary: true } },
    ]]));
    const offCalls = [
      makeChain([]), makeChain([]), makeChain([]),
      makeChain([{ customer_id: 'cust-1', sms_enabled: true, appointment_notify_primary: false }]),
    ];
    const pickedOff = await cancelAutofill.findCancellationFillCandidates(jest.fn(() => offCalls.shift()), cancelledVisit, slot, {
      now: new Date('2026-12-18T15:00:00.000Z'),
      deps: {
        fillList: { movableVisits: jest.fn(async () => ({ visits })), fitInside: require('../services/day-replan/fill-list')._internals.fitInside },
        loadVisitProperties: loadPropsSpy,
        loadDayRouteContext: jest.fn(async () => ({ stops: [], scheduleBlocks: [], departure: 480, targetReturnMinutes: 1020, home: null, rampExtraMinutes: 0 })),
        loadSuppressionState: jest.fn(async () => ({ suppressionLoaded: true, suppression: null })),
      },
    });
    expect(loadPropsSpy).not.toHaveBeenCalled();
    expect(pickedOff).toEqual([]);

    // Gates ON: property appointment_notify_primary=false overrides account true and excludes candidate.
    process.env.GATE_APP_PROPERTY_SCOPE = 'true';
    process.env.GATE_APP_PROPERTY_TEXTS = 'true';
    const onCalls = [
      makeChain([]), makeChain([]), makeChain([]),
      makeChain([{ customer_id: 'cust-1', sms_enabled: true, appointment_notify_primary: true }]),
    ];
    const pickedOn = await cancelAutofill.findCancellationFillCandidates(jest.fn(() => onCalls.shift()), cancelledVisit, slot, {
      now: new Date('2026-12-18T15:00:00.000Z'),
      deps: {
        fillList: { movableVisits: jest.fn(async () => ({ visits })), fitInside: require('../services/day-replan/fill-list')._internals.fitInside },
        loadVisitProperties: jest.fn(async () => new Map([[
          'v-prop',
          { property: { id: 'prop-2', is_primary: false, active: true, relationship: 'rental_owned' }, row: { appointment_notify_primary: false } },
        ]])),
        loadDayRouteContext: jest.fn(async () => ({ stops: [], scheduleBlocks: [], departure: 480, targetReturnMinutes: 1020, home: null, rampExtraMinutes: 0 })),
        loadSuppressionState: jest.fn(async () => ({ suppressionLoaded: true, suppression: null })),
      },
    });
    expect(pickedOn).toEqual([]);
  });

  test('rejects a placement whose modeled arrival/departure overruns the freed opening (fitInside)', async () => {
    const slot = { slotDate: '2026-12-22', slotStart: '10:00', slotEnd: '11:00', startMin: 600, endMin: 660, durationMin: 60 };
    const cancelledVisit = { id: 'job-x', customer_id: 'cust-0', technician_id: 'tech-1' };
    const visits = [{
      day: '2026-12-24',
      row: { id: 'v-overrun', customer_id: 'cust-1', phone: '9415550099', window_start: '13:00:00' },
      candidate: {
        dayOpen: () => true,
        service: {
          id: 'v-overrun', customer_id: 'cust-1', technician_id: 'tech-1', scheduled_date: '2026-12-24',
          window_start: '13:00:00', window_end: '14:00:00', estimated_duration_minutes: 60,
          status: 'confirmed', service_type: 'Pest Control', recurring_pattern: 'bimonthly',
        },
      },
    }];
    analyzeGapCandidate.mockReturnValueOnce({
      routeFits: [{
        windowStart: '10:00', windowEnd: '11:00',
        estimatedArrival: '10:30', estimatedDeparture: '11:30',
        addedDriveMinutes: 5,
      }],
    });
    const calls = [makeChain([]), makeChain([]), makeChain([]), makeChain([])];
    const conn = jest.fn(() => calls.shift());
    const picked = await cancelAutofill.findCancellationFillCandidates(conn, cancelledVisit, slot, {
      now: new Date('2026-12-18T15:00:00.000Z'),
      deps: {
        fillList: {
          movableVisits: jest.fn(async () => ({ visits })),
          fitInside: require('../services/day-replan/fill-list')._internals.fitInside,
        },
        loadVisitProperties: jest.fn(async () => new Map()),
        loadDayRouteContext: jest.fn(async () => ({ stops: [], scheduleBlocks: [], departure: 480, targetReturnMinutes: 1020, home: null, rampExtraMinutes: 0 })),
        loadSuppressionState: jest.fn(async () => ({ suppressionLoaded: true, suppression: null })),
      },
    });
    expect(picked).toEqual([]);
  });

  test('fails closed when opt-out or open-offer DB lookups error', async () => {
    const slot = { slotDate: '2026-12-22', slotStart: '10:00', slotEnd: '11:00', startMin: 600, endMin: 660, durationMin: 60 };
    const cancelledVisit = { id: 'job-x', customer_id: 'cust-0', technician_id: 'tech-1' };
    const visits = [{
      day: '2026-12-24',
      row: { id: 'v-1', customer_id: 'cust-1', phone: '9415550099', window_start: '13:00:00' },
      candidate: { dayOpen: () => true, service: { id: 'v-1', customer_id: 'cust-1', technician_id: 'tech-1', estimated_duration_minutes: 60, recurring_pattern: 'bimonthly' } },
    }];
    const failingSelect = { whereIn: () => failingSelect, select: jest.fn(async () => { throw new Error('prefs_down'); }) };
    const calls = [makeChain([]), makeChain([]), makeChain([]), failingSelect];
    const conn = jest.fn(() => calls.shift());
    await expect(cancelAutofill.findCancellationFillCandidates(conn, cancelledVisit, slot, {
      now: new Date('2026-12-18T15:00:00.000Z'),
      deps: { fillList: { movableVisits: jest.fn(async () => ({ visits })) } },
    })).rejects.toThrow('prefs_down');
  });

  test('rejects openings outside technician shift hours and blocks colliding timed reminders', async () => {
    shiftExcluding.mockResolvedValueOnce({ startMin: 540, endMin: 900 });
    const conn = jest.fn(() => makeChain([{ id: 'tech-1' }]));
    const shiftRes = await cancelAutofill.isSlotWorkableAndOpen(conn, {
      technicianId: 'tech-1', slotDate: '2026-12-22', startMin: 960, endMin: 1020,
    });
    expect(shiftRes).toEqual({ ok: false, reason: 'outside_tech_shift' });

    const collision = cancelAutofill.slotCollidesWithRoute({
      stops: [],
      scheduleBlocks: [{ source: 'calendar_reminder', startMin: 615, endMin: 645 }],
    }, { technicianId: 'tech-1', startMin: 600, endMin: 660 });
    expect(collision).toBe('tech_schedule_blocked');

    const conflictRes = await cancelAutofill.isSlotWorkableAndOpen(conn, {
      technicianId: 'tech-1', slotDate: '2026-12-22', startMin: 600, endMin: 660,
      deps: { findConflictingVisits: jest.fn(async () => [{ id: 'interview-1' }]) },
    });
    expect(conflictRes).toEqual({ ok: false, reason: 'slot_already_occupied' });
  });

  test('applies property-scoped scheduling prefs (blackout/mowing) for secondary properties and runs planVisitCandidate + NOT_A_ROUTE_STOP_STATUSES under lock', async () => {
    const slot = { slotDate: '2026-12-22', slotStart: '10:00', slotEnd: '11:00', startMin: 600, endMin: 660, durationMin: 60 };
    const cancelledVisit = { id: 'job-prop', customer_id: 'cust-0', technician_id: 'tech-1' };
    const visits = [
      {
        day: '2026-12-24',
        row: { id: 'v-sec-mow', customer_id: 'cust-1', property_id: 'prop-sec-1', phone: '9415550088', window_start: '13:00:00' },
        candidate: {
          dayOpen: () => true,
          preferences: { blackout: null, mowing: null },
          service: { id: 'v-sec-mow', customer_id: 'cust-1', technician_id: 'tech-1', scheduled_date: '2026-12-24', service_type: 'Lawn Care Service', estimated_duration_minutes: 60, recurring_pattern: 'bimonthly' },
        },
      },
      {
        day: '2026-12-24',
        row: { id: 'v-sec-override-open', customer_id: 'cust-3', property_id: 'prop-sec-3', phone: '9415550090', window_start: '13:00:00' },
        candidate: {
          dayOpen: () => false, // Primary home mowed Tue, but secondary home overrides mowing to Thu!
          preferences: { blackout: null, mowing: { blocked_weekdays: [2] } },
          service: { id: 'v-sec-override-open', customer_id: 'cust-3', technician_id: 'tech-1', scheduled_date: '2026-12-24', service_type: 'Lawn Care Service', estimated_duration_minutes: 60, recurring_pattern: 'bimonthly' },
        },
      },
      {
        day: '2026-12-24',
        row: { id: 'v-sec-blk', customer_id: 'cust-2', property_id: 'prop-sec-2', phone: '9415550089', window_start: '13:00:00' },
        candidate: {
          dayOpen: () => true,
          preferences: { blackout: null, mowing: null },
          service: { id: 'v-sec-blk', customer_id: 'cust-2', technician_id: 'tech-1', scheduled_date: '2026-12-24', service_type: 'Pest Control', estimated_duration_minutes: 60, recurring_pattern: 'bimonthly' },
        },
      },
      {
        day: '2026-12-24',
        row: { id: 'v-unreviewed', customer_id: 'cust-4', property_id: null, phone: '9415550091', window_start: '13:00:00' },
        candidate: {
          dayOpen: () => true,
          preferences: { blackout: null, mowing: null },
          service: { id: 'v-unreviewed', customer_id: 'cust-4', technician_id: 'tech-1', scheduled_date: '2026-12-24', service_type: 'Pest Control', estimated_duration_minutes: 60, recurring_pattern: 'bimonthly', status: 'pending', source_action: require('../services/call-booking-source-actions').OFFICE_REVIEW_PENDING_SOURCE_ACTIONS[0], customer_confirmed: false },
        },
      },
    ];
    const propPrefsSpy = jest.fn(async (custId) => {
      if (custId === 'cust-1') return { blackout: null, mowing: { blocked_weekdays: [2] } }; // Tue 2026-12-22 blocked!
      if (custId === 'cust-3') return { blackout: null, mowing: { blocked_weekdays: [4] } }; // Thu only -> Tue OPEN!
      return { blackout: { start: '2026-12-20', end: '2026-12-25' }, mowing: null };
    });
    analyzeGapCandidate
      .mockReturnValueOnce({ routeFits: [{ windowStart: '10:00', windowEnd: '11:00', estimatedArrival: '10:00', estimatedDeparture: '11:00', addedDriveMinutes: 6 }] })
      .mockReturnValueOnce({ routeFits: [] });
    const calls = [
      makeChain([]), makeChain([]), makeChain([]),
      makeChain([
        { customer_id: 'cust-1', sms_enabled: true, appointment_notify_primary: true, service_reminder_24h: true },
        { customer_id: 'cust-2', sms_enabled: true, appointment_notify_primary: true, service_reminder_24h: true },
        { customer_id: 'cust-3', sms_enabled: true, appointment_notify_primary: true, service_reminder_24h: true },
      ]),
      makeChain([]), // scheduled_service_addons for v-sec-mow
      makeChain([]), // scheduled_service_addons for v-sec-override-open
      makeChain([]), // scheduled_service_addons for v-sec-blk
    ];
    const picked = await cancelAutofill.findCancellationFillCandidates(jest.fn(() => calls.shift()), cancelledVisit, slot, {
      now: new Date('2026-12-18T15:00:00.000Z'),
      deps: {
        fillList: { movableVisits: jest.fn(async () => ({ visits })), fitInside: require('../services/day-replan/fill-list')._internals.fitInside },
        getCustomerSchedulingPreferences: propPrefsSpy,
        loadDayRouteContext: jest.fn(async () => ({ stops: [], scheduleBlocks: [], departure: 480, targetReturnMinutes: 1020, home: null, rampExtraMinutes: 0 })),
        loadSuppressionState: jest.fn(async () => ({ suppressionLoaded: true, suppression: null })),
      },
    });
    expect(propPrefsSpy).toHaveBeenCalledWith('cust-1', 'Lawn Care Service', expect.any(Function), expect.objectContaining({ propertyId: 'prop-sec-1' }));
    expect(propPrefsSpy).toHaveBeenCalledWith('cust-3', 'Lawn Care Service', expect.any(Function), expect.objectContaining({ propertyId: 'prop-sec-3' }));
    expect(propPrefsSpy).toHaveBeenCalledWith('cust-2', 'Pest Control', expect.any(Function), expect.objectContaining({ propertyId: 'prop-sec-2' }));
    expect(analyzeGapCandidate).toHaveBeenCalledTimes(2); // v-sec-mow blocked; v-unreviewed filtered pre-rank; v-sec-override-open + v-sec-blk checked!
    expect(analyzeGapCandidate).toHaveBeenCalledWith(expect.objectContaining({ preferences: expect.objectContaining({ blackout: { start: '2026-12-20', end: '2026-12-25' } }) }), expect.any(Array), expect.any(Object));
    expect(picked.map((p) => p.scheduledServiceId)).toEqual(['v-sec-override-open']);

    // Locked revalidation uses planVisitCandidate (catching add-on / seasonal / mowing rejections) and excludes rescheduled co-visits.
    process.env.GATE_CANCEL_AUTOFILL_SMS = 'shadow';
    const cancelledRecheck = makeChain([{ status: 'cancelled', technician_id: 'tech-1', scheduled_date: '2026-12-22', window_start: '10:00:00' }]);
    const burstRecheck = makeChain(['job-lock']);
    const lockRestoreCount = makeChain([], { countVal: 0 });
    const lockDayCap = makeChain([], { countVal: 0 });
    const cooldownRecheck = makeChain([]);
    const smsOfferRecheck = makeChain([]);
    const lockCancellingCust = makeChain([{ phone: '9415550999' }]);
    const lockedVisits = makeChain([{
      id: 'svc-addon', customer_id: 'cust-1', property_id: null, technician_id: 'tech-1', scheduled_date: '2026-12-24',
      window_start: '13:00:00', window_end: '14:00:00', status: 'confirmed', visit_id: null, service_type: 'Pest Control',
      is_recurring: true, is_callback: false, estimated_duration_minutes: 60, auto_dispatch_locked: false, auto_dispatch_excluded: false,
      source_action: null, customer_confirmed: true,
      phone: '9415550111', first_name: 'Pat', last_name: 'Sample', customer_active: true, customer_deleted_at: null,
    }]);
    const coVisitsRecheck = makeChain([]);
    const origWhere = coVisitsRecheck.where;
    coVisitsRecheck.where = jest.fn((arg) => {
      if (typeof arg === 'function') arg(coVisitsRecheck);
      return origWhere(arg);
    });
    const lockedPrefs = makeChain([{ customer_id: 'cust-1', sms_enabled: true, appointment_notify_primary: true, service_reminder_24h: true }]);
    const lockedAddOns = makeChain([{ scheduled_service_id: 'svc-addon', service_id: 7, service_name: 'Termite', service_key_snapshot: 'termite' }]);
    const campInsert = makeChain([], { returningRows: [{ id: 'camp-lock' }] });
    const trxCalls = [cancelledRecheck, burstRecheck, lockRestoreCount, lockDayCap, cooldownRecheck, smsOfferRecheck, lockCancellingCust, lockedVisits, coVisitsRecheck, lockedPrefs, lockedAddOns, campInsert];
    const trx = jest.fn(() => trxCalls.shift());
    trx.raw = jest.fn(async () => ({}));
    const outerCalls = [
      makeChain([{ id: 'job-lock', customer_id: 'cust-0', technician_id: 'tech-1', scheduled_date: '2026-12-22', window_start: '10:00:00', window_end: '11:00:00', estimated_duration_minutes: 60, status: 'cancelled' }]),
      makeChain(['job-lock']),
      makeChain([], { countVal: 0 }),
    ];
    const conn = jest.fn(() => outerCalls.shift());
    conn.transaction = jest.fn(async (cb) => cb(trx));
    const planVisitSpy = jest.fn(async () => ({
      service: { id: 'svc-addon', customer_id: 'cust-1', scheduled_date: '2026-12-24', estimated_duration_minutes: 60, recurring_pattern: 'bimonthly' },
      dayOpen: () => false, // add-on / seasonal / mowing rule disqualifies under lock!
    }));
    const res = await cancelAutofill.onVisitCancelledForAutofill('job-lock', {
      conn,
      now: new Date('2026-12-18T15:00:00.000Z'),
      deps: {
        isSlotWorkableAndOpen: jest.fn(async () => ({ ok: true, ctx: { stops: [], scheduleBlocks: [], departure: 480, targetReturnMinutes: 1020, home: null, rampExtraMinutes: 0 } })),
        loadSuppressionState: jest.fn(async () => ({ suppressionLoaded: true, suppression: null })),
        fillList: { planVisitCandidate: planVisitSpy, fitInside: require('../services/day-replan/fill-list')._internals.fitInside },
        findCandidates: jest.fn(async () => [{
          customerId: 'cust-1', scheduledServiceId: 'svc-addon', phoneLast10: '9415550111',
          fromDate: '2026-12-24', fromStart: '13:00', offeredEnd: '11:00', addedDriveMin: 5,
          visitSnapshot: { date: '2026-12-24', start: '13:00', end: '14:00', status: 'confirmed', customer_id: 'cust-1', visit_id: null, service_type: 'Pest Control' },
        }]),
      },
    });
    expect(planVisitSpy).toHaveBeenCalledWith(trx, expect.objectContaining({ id: 'svc-addon', service_type: 'Pest Control' }), '2026-12-24', expect.arrayContaining([expect.objectContaining({ service_name: 'Termite' })]));
    expect(coVisitsRecheck._state.orWhereNotIn).toContainEqual(['status', expect.arrayContaining(['cancelled', 'skipped', 'no_show', 'rescheduled'])]);
    expect(res).toEqual({ mode: 'shadow', campaignId: 'camp-lock', offerCount: 0 });
    expect(campInsert._state.inserts[0]).toMatchObject({ status: 'skipped', skip_reason: 'no_eligible_candidates' });
  });

  test('job-status invokes runCancelAutofillHook on both post-commit paths so cancelled -> confirmed restores invalidate campaigns', () => {
    const fs = require('fs');
    const path = require('path');
    const src = fs.readFileSync(path.join(__dirname, '../services/job-status.js'), 'utf8');
    expect(src.match(/runCancelAutofillHook\(jobId, fromStatus, toStatus, \{ suppressCancelAutofill, generation:/g)).toHaveLength(2);
  });
});
