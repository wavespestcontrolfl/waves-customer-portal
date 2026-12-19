'use strict';

const { composeAdminAlert } = require('../services/admin-alert-compose');
const NotificationService = require('../services/notification-service');
const {
  OFFICE_RESCUE_GRACE_MINUTES,
  RESCUE_BOOKING_PREFIX,
  RESCUE_DRAFT_PREFIX,
  isThirdPartyDraftEligible,
  buildHeldRescueSpec,
  buildThirdPartyDraftRescueSpec,
  queryUnalertedThirdPartyDrafts,
  closeResolvedCallBookingRescues,
  runHeldBookingRescuePass,
} = require('../services/call-booking-rescue');

describe('Phase 1a: 3-minute office rescue alerts (call-booking-rescue)', () => {
  const NOW = new Date('2026-12-18T16:10:00Z');
  const spokenSlot = () => 'Sun Dec 20 at 5:00 PM';

  test('lock-screen-safe held residential & commercial rescue alerts pass composeAdminAlert with zero PII in headline/why', () => {
    const call = { id: 'call-1', customer_id: 'cust-1' };
    const slot = { dateET: '2026-12-20', minutes: 17 * 60, service: 'Waves Assessment', name: 'Alex Sample' };

    const resSpec = buildHeldRescueSpec(call, slot, { commercial: false, holdReason: 'the address is not confirmed', spokenSlot });
    const resComposed = composeAdminAlert({ ...resSpec });
    expect(resComposed.headline).not.toMatch(/Alex|Sample|941|34210/);
    expect(resComposed.why).not.toMatch(/Alex|Sample|941|34210/);
    expect(resSpec.link).toBe('/admin/dispatch?tab=schedule&date=2026-12-20');

    const commSpec = buildHeldRescueSpec(call, slot, { commercial: true, holdReason: 'a commercial job needs a quote first', spokenSlot });
    const commComposed = composeAdminAlert({ ...commSpec });
    expect(commComposed.headline).toContain('commercial');
    expect(commComposed.headline).not.toMatch(/Alex|Sample|941|34210/);

    const draftSpec = buildThirdPartyDraftRescueSpec(call, { id: 'est-1', estimate_slug: 'est-abc123' });
    const draftComposed = composeAdminAlert({ ...draftSpec });
    expect(draftComposed.headline).toContain('third-party quote draft');
    expect(draftSpec.detail).toContain('est-abc123');
    expect(draftSpec.link).toBe('/admin/estimates?editEstimateId=est-1');
  });

  test('fires 3 minutes after call end, persists confirmed_minutes, and skips calls under 3m or already alerted', async () => {
    const raised = [];
    const deps = {
      wd: { liveDecision: () => null, classifyOpenBookingMiss: () => ({ verdict: 'still_missed', closes: [] }) },
      callHoldReason: () => 'the address is not confirmed',
      heldWaitStart: (c) => new Date(c.ended_at),
      extractConfirmedSlot: () => ({ dateET: '2026-12-20', minutes: 17 * 60, service: 'Waves Assessment', name: 'Alex Sample' }),
      clearingRow: () => false,
      alreadyAlerted: jest.fn(async (key) => key === `${RESCUE_BOOKING_PREFIX}call-already` || key === 'agreed-one-time-job:call-onetime'),
      spokenSlot,
      raiseAdminAlert: jest.fn(async (_cat, spec, opts) => {
        raised.push({ spec, opts });
        return { id: 'notif-1' };
      }),
    };

    const calls = [
      { id: 'call-fresh', processing_status: 'processed', created_at: '2026-12-18T16:06:00Z', ended_at: '2026-12-18T16:08:00Z', ai_extraction_enriched: {} },
      { id: 'call-due', processing_status: 'processed', created_at: '2026-12-18T16:04:00Z', ended_at: '2026-12-18T16:06:00Z', ai_extraction_enriched: {} },
      { id: 'call-already', processing_status: 'processed', created_at: '2026-12-18T16:03:00Z', ended_at: '2026-12-18T16:05:00Z', ai_extraction_enriched: {} },
      { id: 'call-onetime', processing_status: 'processed', created_at: '2026-12-18T16:03:00Z', ended_at: '2026-12-18T16:05:00Z', ai_extraction_enriched: {} },
      { id: 'call-vm', processing_status: 'voicemail', answered_by: 'voicemail', created_at: '2026-12-18T16:03:00Z', ended_at: '2026-12-18T16:05:00Z', ai_extraction_enriched: { meta: { is_voicemail: true } } },
    ];

    const count = await runHeldBookingRescuePass({ calls, bookedRows: [], namesakes: new Map(), now: NOW, budget: 6, deps });
    expect(OFFICE_RESCUE_GRACE_MINUTES).toBe(3);
    expect(count).toBe(1);
    expect(raised).toHaveLength(1);
    expect(raised[0].opts.dedupeKey).toBe(`${RESCUE_BOOKING_PREFIX}call-due`);
    expect(raised[0].opts.metadata.confirmed_minutes).toBe(17 * 60);
    expect(RESCUE_DRAFT_PREFIX).toBe('call-third-party-draft-rescue:');
  });

  test('third-party draft eligibility relies on enforce liveDecision (honoring authorization exceptions)', () => {
    const wd = { liveDecision: (c) => c.live_decision };
    expect(isThirdPartyDraftEligible({ live_decision: { blocked_reasons: ['caller_not_authorized'] } }, wd)).toBe(true);
    expect(isThirdPartyDraftEligible({ live_decision: { blocked_reasons: [] }, ai_extraction_enriched: { triage_flags: ['caller_not_authorized'] } }, wd)).toBe(false);
    expect(isThirdPartyDraftEligible({ live_decision: null }, wd)).toBe(false);
  });

  test('queryUnalertedThirdPartyDrafts uses valid SQL columns (c.source, estimate_slug, callLogId join) without premature limit', async () => {
    const calls = { joins: [], whereRaws: [], whereNulls: [], whereNots: [], selects: [], limits: [] };
    const qb = {
      join(...a) { calls.joins.push(a); return qb; },
      modify(fn) { fn(qb); return qb; },
      where(arg) { if (typeof arg === 'function') arg(qb); return qb; },
      whereNull(col) { calls.whereNulls.push(col); return qb; },
      whereNot(col) { calls.whereNots.push(col); return qb; },
      orWhereNot(col) { calls.whereNots.push(col); return qb; },
      whereRaw(...a) { calls.whereRaws.push(a); return qb; },
      orderBy() { return qb; },
      limit(n) { calls.limits.push(n); return qb; },
      select(...a) { calls.selects.push(a); return Promise.resolve([]); },
    };
    const mockDb = () => qb;
    mockDb.raw = (sql) => sql;

    await queryUnalertedThirdPartyDrafts(mockDb, new Date('2026-12-16T00:00:00Z'), NOW);
    expect(calls.joins[0][1]).toContain("e.estimate_data->'estimatorEngine'->>'callLogId'");
    expect(calls.whereRaws.some((w) => Array.isArray(w[1]) && w[1][0] === 'c.source')).toBe(true);
    expect(calls.whereRaws.some((w) => String(w[0]).includes('NOT EXISTS'))).toBe(true);
    expect(calls.selects[0]).toContain('e.estimate_slug');
    expect(calls.selects[0]).not.toContain('e.estimate_number');
    expect(calls.limits).toHaveLength(0);
  });

  test('closeResolvedCallBookingRescues closes via NotificationService doneColumns (no updated_at) and rejects unrelated same-day visits', async () => {
    const updates = [];
    const openToCloserSpy = jest.spyOn(NotificationService._private, 'openToCloser').mockImplementation((q) => q);
    const doneColsSpy = jest.spyOn(NotificationService._private, 'doneColumns').mockReturnValue({
      done_at: NOW, done_by: 'call-booking-rescue', resolution: 'Appointment booked on schedule',
    });
    try {
      const makeDb = (openRows, callRows) => {
        const d = (table) => {
          const q = {
            where() { return q; },
            whereIn() { return q; },
            whereNull() { return q; },
            whereRaw() { return q; },
            orWhereRaw() { return q; },
            select() {
              if (table === 'notifications') return Promise.resolve(openRows);
              if (table === 'call_log') return Promise.resolve(callRows);
              return Promise.resolve([]);
            },
            update(payload) { updates.push({ table, payload }); return Promise.resolve(1); },
          };
          return q;
        };
        d.raw = (s) => s;
        return d;
      };

      const openRow = {
        id: 'n-1',
        dedupe_key: `${RESCUE_BOOKING_PREFIX}call-1`,
        call_log_id: 'call-1',
        confirmed_date_et: '2026-12-20',
        confirmed_minutes: '1020',
      };
      const callRow = { id: 'call-1', customer_id: 'cust-1', metadata: {}, ai_extraction_enriched: null };

      // Unrelated same-day visit (classifyOpenBookingMiss still_missed) must NOT close the rescue alert
      const wdUnmatched = {
        extractConfirmedSlot: () => null,
        loadNamesakeAccounts: async () => ({ namesakes: new Map() }),
        loadBookingRows: async () => [{ id: 'v-unrelated', customer_id: 'cust-1', scheduled_date: '2026-12-20', window_start: '08:00:00' }],
        classifyOpenBookingMiss: () => ({ verdict: 'still_missed', closes: [] }),
      };
      expect(await closeResolvedCallBookingRescues({ db: makeDb([openRow], [callRow]), now: NOW, wd: wdUnmatched })).toBe(0);
      expect(updates).toHaveLength(0);

      // Matching booked slot (or booked_other_day/done_other_day) closes cleanly without writing updated_at
      const wdMatched = {
        ...wdUnmatched,
        classifyOpenBookingMiss: () => ({ verdict: 'booked', closes: [{ ids: ['n-1'], resolution: 'Appointment booked on schedule' }] }),
      };
      expect(await closeResolvedCallBookingRescues({ db: makeDb([openRow], [callRow]), now: NOW, wd: wdMatched })).toBe(1);
      expect(updates).toHaveLength(1);
      expect(updates[0].payload).not.toHaveProperty('updated_at');
      expect(openToCloserSpy).toHaveBeenCalled();
      expect(doneColsSpy).toHaveBeenCalled();
    } finally {
      openToCloserSpy.mockRestore();
      doneColsSpy.mockRestore();
    }
  });
});
