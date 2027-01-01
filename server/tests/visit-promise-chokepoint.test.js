'use strict';
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../utils/customer-comms-lock', () => ({
  tryLockCustomerComms: jest.fn(async () => true),
}));
jest.mock('../services/auto-dispatch/told-visits', () => ({
  NIGHT_FREEZE_ANY_PROMISE: false,
  loadSignupEmailToldVisitIds: jest.fn(async () => new Set()),
  loadToldVisitIds: jest.fn(async () => new Set()),
  loadPromiseFacts: jest.fn(async () => new Map()),
}));

const { tryLockCustomerComms } = require('../utils/customer-comms-lock');
const toldVisits = require('../services/auto-dispatch/told-visits');
const { isEligibleForAutoDispatch } = require('../services/auto-dispatch/eligibility');
const { _internals: dayReplanInternals } = require('../services/day-replan');
const { _internals: dayReplanApply } = require('../services/day-replan/apply');
const { makeDb, row } = require('./helpers/day-replan-db');
const {
  classifyInitiator,
  intrinsicProtectionReason,
  classifySlotChange,
  withinToldShiftMinutes,
  assertAutomatedVisitMovesAllowed,
} = require('../services/scheduling/visit-promise-chokepoint');

const NOW = new Date('2026-12-15T15:00:00Z');

function makeTrx(rows, reminders = []) {
  const { conn, db } = makeDb({ rows, reminders });
  const trx = Object.assign((table) => conn(table), conn, { isTransaction: true });
  return { trx, db };
}

beforeEach(() => {
  jest.clearAllMocks();
  tryLockCustomerComms.mockResolvedValue(true);
  toldVisits.loadSignupEmailToldVisitIds.mockResolvedValue(new Set());
  toldVisits.loadToldVisitIds.mockResolvedValue(new Set());
  toldVisits.loadPromiseFacts.mockResolvedValue(new Map());
});

describe('visit-promise-chokepoint (Step 3A writer backstop)', () => {
  test('classifies human/customer initiators as exempt, day_replan/booking_make_room as same_day_tolerant, and unknown/null as strict', () => {
    for (const human of ['admin', 'tech', 'technician', 'staff', 'customer', 'customer_self_serve', 'customer_sms', 'ai_call_pipeline', 'sms_offer_ai']) {
      expect(classifyInitiator(human)).toBe('exempt');
    }
    expect(classifyInitiator('day_replan')).toBe('same_day_tolerant');
    expect(classifyInitiator('booking_make_room')).toBe('same_day_tolerant');
    for (const strict of ['auto_dispatch', 'mystery_bot', '', null, undefined]) {
      expect(classifyInitiator(strict)).toBe('strict_automated');
    }
  });

  test('must-pass human & tech-out scenarios: customer Visit 1, staff drag, and same-slot tech reassignment', async () => {
    const visit1 = row('v1', 0.01, 10, { is_recurring: true, recurring_parent_id: null, scheduled_date: new Date('2026-12-18T00:00:00Z'), window_start: '10:00:00' });
    const { trx } = makeTrx([visit1]);
    toldVisits.loadToldVisitIds.mockResolvedValue(new Set(['v1']));

    // Customer moving their own Visit 1
    await expect(assertAutomatedVisitMovesAllowed(trx, [{ id: 'v1', date: '2026-12-20', windowStart: '14:00' }], { initiatedBy: 'customer_self_serve', now: NOW }))
      .resolves.toMatchObject({ checked: false, reason: 'exempt_initiator' });

    // Staff drag on Visit 1
    await expect(assertAutomatedVisitMovesAllowed(trx, [{ id: 'v1', date: '2026-12-20', windowStart: '14:00' }], { initiatedBy: 'admin', now: NOW }))
      .resolves.toMatchObject({ checked: false, reason: 'exempt_initiator' });

    // Same-slot reassignment (Date vs string + '10:00:00' vs '10:00') on a told Visit 1 -> unchanged, allowed
    expect(classifySlotChange(visit1, '2026-12-18', '10:00')).toBe('unchanged');
    await expect(assertAutomatedVisitMovesAllowed(trx, [{ id: 'v1', date: '2026-12-18', windowStart: '10:00' }], { initiatedBy: 'auto_dispatch', now: NOW }))
      .resolves.toMatchObject({ checked: true, changed: 0 });
  });

  test('refuses bare writeMoves calls bypassing recheckVisit for a first visit told a time, staff lock, multi-hour block, 24h reminder, signup email, and bad told shift', async () => {
    const baseDeps = { now: () => NOW, trackTokenExpiry: () => new Date('2026-12-20T00:00:00Z') };

    // 1. Recurring first visit told 10 AM: 9 AM is refused, 11 AM is inside the +2h window (owner 2027-01-01)
    const v1 = row('v1', 0.01, 10, { scheduled_date: '2026-12-18', is_recurring: true, recurring_parent_id: null });
    const w1 = makeTrx([v1]);
    const told10 = new Date('2026-12-18T15:00:00Z');
    toldVisits.loadPromiseFacts.mockResolvedValueOnce(new Map([['v1', { level: 'hour', start: told10, firstStart: told10 }]]));
    await expect(dayReplanApply.writeMoves(w1.trx, baseDeps, { dateStr: '2026-12-18', moves: [{ id: 'v1', toStart: 9 * 60, widthMin: 60 }] }))
      .rejects.toMatchObject({ code: 'NOT_MOVABLE', why: 'time_told' });
    expect(w1.db.updates).toHaveLength(0);
    toldVisits.loadPromiseFacts.mockResolvedValueOnce(new Map([['v1', { level: 'hour', start: told10, firstStart: told10 }]]));
    await expect(assertAutomatedVisitMovesAllowed(makeTrx([v1]).trx, [{ id: 'v1', date: '2026-12-18', windowStart: '11:00' }], { initiatedBy: 'day_replan', now: NOW }))
      .resolves.toMatchObject({ checked: true, changed: 1 });
    // Its day stays, and the day-moving run may not change its hour either.
    for (const [date, initiatedBy] of [['2026-12-19', 'day_replan'], ['2026-12-18', 'auto_dispatch']]) {
      await expect(assertAutomatedVisitMovesAllowed(makeTrx([v1]).trx, [{ id: 'v1', date, windowStart: '11:00' }], { initiatedBy, now: NOW }))
        .rejects.toMatchObject({ code: 'NOT_MOVABLE', why: 'recurring_first_visit' });
    }

    // 2. Staff locked / excluded
    const locked = row('v2', 0.01, 10, { scheduled_date: '2026-12-18', auto_dispatch_locked: true });
    await expect(dayReplanApply.writeMoves(makeTrx([locked]).trx, baseDeps, { dateStr: '2026-12-18', moves: [{ id: 'v2', toStart: 11 * 60, widthMin: 60 }] }))
      .rejects.toMatchObject({ code: 'NOT_MOVABLE', why: 'staff_lock' });

    // 3. Dedicated multi-hour block (>2h)
    const big = row('v3', 0.01, 10, { scheduled_date: '2026-12-18', estimated_duration_minutes: 180 });
    await expect(dayReplanApply.writeMoves(makeTrx([big]).trx, baseDeps, { dateStr: '2026-12-18', moves: [{ id: 'v3', toStart: 11 * 60, widthMin: 180 }] }))
      .rejects.toMatchObject({ code: 'NOT_MOVABLE', why: 'multi_hour_block' });

    // 4. 24h reminder already sent
    const child = row('v4', 0.01, 10, { scheduled_date: '2026-12-18' });
    await expect(dayReplanApply.writeMoves(makeTrx([child], [{ scheduled_service_id: 'v4', reminder_24h_sent: true }]).trx, baseDeps, { dateStr: '2026-12-18', moves: [{ id: 'v4', toStart: 11 * 60, widthMin: 60 }] }))
      .rejects.toMatchObject({ code: 'NOT_MOVABLE', why: 'reminder_24h_sent' });

    // 5. Signup confirmation email told-lock
    toldVisits.loadSignupEmailToldVisitIds.mockResolvedValueOnce(new Set(['v4']));
    await expect(dayReplanApply.writeMoves(makeTrx([child]).trx, baseDeps, { dateStr: '2026-12-18', moves: [{ id: 'v4', toStart: 11 * 60, widthMin: 60 }] }))
      .rejects.toMatchObject({ code: 'NOT_MOVABLE', why: 'signup_email_told' });

    // 6. Same-day told shift: earlier (9 AM vs 10 AM told) and >+2h (1 PM vs 10 AM told) REFUSED; +2h (12 PM) ALLOWED
    const toldDate = new Date('2026-12-18T15:00:00Z'); // 10:00 ET
    toldVisits.loadPromiseFacts.mockResolvedValue(new Map([['v4', { level: 'hour', start: toldDate, firstStart: toldDate }]]));
    await expect(dayReplanApply.writeMoves(makeTrx([child]).trx, baseDeps, { dateStr: '2026-12-18', moves: [{ id: 'v4', toStart: 9 * 60, widthMin: 60 }] }))
      .rejects.toMatchObject({ code: 'NOT_MOVABLE', why: 'time_told' });
    await expect(dayReplanApply.writeMoves(makeTrx([child]).trx, baseDeps, { dateStr: '2026-12-18', moves: [{ id: 'v4', toStart: 13 * 60, widthMin: 60 }] }))
      .rejects.toMatchObject({ code: 'NOT_MOVABLE', why: 'time_told' });
    const allowedWorld = makeTrx([child]);
    await expect(dayReplanApply.writeMoves(allowedWorld.trx, baseDeps, { dateStr: '2026-12-18', moves: [{ id: 'v4', toStart: 12 * 60, widthMin: 60 }] }))
      .resolves.toHaveLength(1);
    expect(withinToldShiftMinutes(12 * 60, 10 * 60, 10 * 60)).toBe(true);
  });

  test('enforces strict told-lock for auto_dispatch and unknown initiators, requires active trx, takes comms lock first, and fails closed on read errors', async () => {
    const child = row('v5', 0.01, 10, { scheduled_date: '2026-12-18' });

    // Non-transaction connection refused
    const nonTrx = Object.assign(() => ({}), { isTransaction: false, raw: jest.fn() });
    await expect(assertAutomatedVisitMovesAllowed(nonTrx, [{ id: 'v5', date: '2026-12-19', windowStart: '10:00' }], { initiatedBy: 'auto_dispatch', now: NOW }))
      .rejects.toMatchObject({ code: 'NOT_MOVABLE', why: 'missing_transaction' });

    // Unknown initiator treated strictly (refuses told visit even for same-day +1h)
    toldVisits.loadToldVisitIds.mockResolvedValueOnce(new Set(['v5']));
    await expect(assertAutomatedVisitMovesAllowed(makeTrx([child]).trx, [{ id: 'v5', date: '2026-12-18', windowStart: '11:00' }], { initiatedBy: 'new_unknown_cron', now: NOW }))
      .rejects.toMatchObject({ code: 'NOT_MOVABLE', why: 'time_told' });

    // Comms lock checked BEFORE reading promises
    toldVisits.loadSignupEmailToldVisitIds.mockClear();
    tryLockCustomerComms.mockResolvedValueOnce(false);
    await expect(assertAutomatedVisitMovesAllowed(makeTrx([child]).trx, [{ id: 'v5', date: '2026-12-19', windowStart: '11:00' }], { initiatedBy: 'auto_dispatch', now: NOW }))
      .rejects.toMatchObject({ code: 'NOT_MOVABLE', why: 'comms_in_flight' });
    expect(toldVisits.loadSignupEmailToldVisitIds).not.toHaveBeenCalled();

    // Read error fails closed
    toldVisits.loadToldVisitIds.mockRejectedValueOnce(new Error('db_down'));
    await expect(assertAutomatedVisitMovesAllowed(makeTrx([child]).trx, [{ id: 'v5', date: '2026-12-19', windowStart: '11:00' }], { initiatedBy: 'auto_dispatch', now: NOW }))
      .rejects.toMatchObject({ code: 'NOT_MOVABLE', why: 'promise_check_failed' });

    // Windowless recurring child first placement allowed (when not Visit 1 or signup-emailed)
    const unplaced = row('v6', 0.01, 10, { scheduled_date: '2026-12-22', window_start: null, window_end: null, recurring_dispatch_due_date: '2026-12-22' });
    toldVisits.loadToldVisitIds.mockResolvedValue(new Set(['v6']));
    await expect(assertAutomatedVisitMovesAllowed(makeTrx([unplaced]).trx, [{ id: 'v6', date: '2026-12-22', windowStart: '09:00' }], { initiatedBy: 'auto_dispatch', now: NOW }))
      .resolves.toMatchObject({ checked: true, changed: 1 });
  });

  describe('24h reminder of a house with two services at one time (the spare row is stored as sent)', () => {
    const DAY = '2026-12-30';
    const SLOT = '2026-12-30T15:00:00.000Z'; // 10:00 ET
    const house = { customer_id: 'cust-house', property_id: 'prop-1', scheduled_date: DAY };
    const pest = () => row('spare', 0.01, 10, house);
    const lawn = (extra = {}) => row('partner', 0.01, 10, { ...house, service_type: 'Lawn Care Service', ...extra });
    const spareRow = (extra = {}) => ({
      scheduled_service_id: 'spare', customer_id: 'cust-house', appointment_time: SLOT,
      reminder_24h_sent: true, suppressed_by_sibling: true, windows_preclosed: false, cancelled: false, ...extra,
    });
    const partnerRow = (extra = {}) => ({
      scheduled_service_id: 'partner', customer_id: 'cust-house', appointment_time: SLOT,
      reminder_24h_sent: false, suppressed_by_sibling: false, windows_preclosed: false, cancelled: false, ...extra,
    });
    const move = (trx, ids = ['spare'], initiatedBy = 'day_replan') => assertAutomatedVisitMovesAllowed(
      trx, ids.map((id) => ({ id, date: DAY, windowStart: '11:00' })), { initiatedBy, now: NOW },
    );
    const refused = (why) => ({ code: 'NOT_MOVABLE', why });

    test.each(['day_replan', 'booking_make_room'])('%s may move the pair when the partner reminder was not sent', async (initiatedBy) => {
      const { trx } = makeTrx([pest(), lawn()], [spareRow(), partnerRow()]);
      await expect(move(trx, ['spare', 'partner'], initiatedBy)).resolves.toMatchObject({ checked: true, changed: 2 });
    });

    test('refuses the spare visit when the partner reminder was sent', async () => {
      const { trx } = makeTrx([pest(), lawn()], [spareRow(), partnerRow({ reminder_24h_sent: true })]);
      await expect(move(trx)).rejects.toMatchObject(refused('reminder_24h_sent'));
    });

    test('refuses an ordinary visit whose own reminder was sent', async () => {
      const { trx } = makeTrx([lawn()], [partnerRow({ reminder_24h_sent: true })]);
      await expect(move(trx, ['partner'])).rejects.toMatchObject(refused('reminder_24h_sent'));
    });

    test.each([
      ['there is no partner row', [pest()], []],
      ['the partner reminder is cancelled', [pest(), lawn()], [partnerRow({ cancelled: true })]],
      ['the partner visit is cancelled', [pest(), lawn({ status: 'cancelled' })], [partnerRow()]],
      ['the partner is at another property', [pest(), lawn({ property_id: 'prop-2' })], [partnerRow()]],
    ])('refuses the spare visit when %s', async (_label, visits, partners) => {
      const { trx } = makeTrx(visits, [spareRow(), ...partners]);
      await expect(move(trx)).rejects.toMatchObject(refused('reminder_24h_sent'));
    });

    test('an hour the customer was told still limits the spare visit (also behind a pre-closed row)', async () => {
      const told = new Date('2026-12-30T17:00:00Z'); // 12:00 ET, so 11:00 is earlier than told
      toldVisits.loadPromiseFacts.mockResolvedValue(new Map([['spare', { level: 'hour', start: told, firstStart: told }]]));
      await expect(move(makeTrx([pest(), lawn()], [spareRow(), partnerRow()]).trx)).rejects.toMatchObject(refused('time_told'));
      await expect(move(makeTrx([pest()], [spareRow({ windows_preclosed: true })]).trx)).rejects.toMatchObject(refused('time_told'));
    });

    test.each(['appointment_reminders', 'partner lookup'])('refuses when the %s read fails', async (which) => {
      const { trx } = makeTrx([pest(), lawn()], [spareRow(), partnerRow()]);
      let reads = 0;
      const failing = Object.assign((table) => {
        if (table === 'appointment_reminders') {
          reads += 1;
          if (reads === (which === 'partner lookup' ? 2 : 1)) throw new Error('db_down');
        }
        return trx(table);
      }, trx, { isTransaction: true });
      await expect(move(failing)).rejects.toMatchObject(refused('promise_check_failed'));
    });
  });

  test('property parity (1,000 deterministic trials): intrinsicProtectionReason matches day-replan and never contradicts isEligibleForAutoDispatch', () => {
    let seed = 0x5eed1234;
    const next = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 0x100000000; };
    const pick = (arr) => arr[Math.floor(next() * arr.length)];
    const statuses = ['pending', 'confirmed', 'completed', 'cancelled', 'rescheduled', 'en_route'];
    const durations = [30, 45, 60, 90, 120, 150, 180];

    for (let i = 0; i < 1000; i += 1) {
      const isRecurring = next() < 0.7;
      const hasParent = next() < 0.65;
      const candidate = row(`p-${i}`, 0.01, 10, {
        status: pick(statuses),
        is_recurring: isRecurring,
        recurring_parent_id: hasParent ? `par-${i}` : null,
        auto_dispatch_locked: next() < 0.15,
        auto_dispatch_excluded: next() < 0.15,
        estimated_duration_minutes: pick(durations),
        reservation_expires_at: next() < 0.1 ? '2026-12-16T00:00:00Z' : null,
        source_action: next() < 0.1 ? 'voice_agent_booking' : null,
        customer_confirmed: next() < 0.5,
        scheduled_date: '2026-12-30',
        customer_active: true,
      });

      // Exact 1:1 parity with day-replan's fixedReason intrinsic check
      const dayReplanWhy = dayReplanInternals.fixedReason(candidate, {
        dateStr: '2026-12-30', now: NOW, visitCounts: new Map(), customerCounts: new Map(), sent24: new Set(), toldLock: false,
      });
      expect(intrinsicProtectionReason(candidate)).toBe(dayReplanWhy);

      // Every visit eligible for auto-dispatch (except reservation/office-review which eligibility doesn't model) must pass intrinsicProtectionReason
      const elig = isEligibleForAutoDispatch(candidate, { today: '2026-12-15', lockBoundary: '2026-12-20' });
      if (elig.eligible && !candidate.reservation_expires_at && candidate.source_action !== 'voice_agent_booking') {
        expect(intrinsicProtectionReason(candidate)).toBeNull();
      }
    }
  });
});
