'use strict';

jest.mock('../services/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));

const mockRaiseAdminAlert = jest.fn(async () => ({ id: 'notif-1', suppressed: false }));
jest.mock('../services/admin-alert-compose', () => ({
  ...jest.requireActual('../services/admin-alert-compose'),
  raiseAdminAlert: (...args) => mockRaiseAdminAlert(...args),
}));

const mockNotifyDoneColumns = jest.fn(() => ({ done_at: new Date('2026-12-01T23:05:00Z'), done_by: 'closeout-sweeper' }));
jest.mock('../services/notification-service', () => ({
  _private: {
    doneColumns: (...args) => mockNotifyDoneColumns(...args),
  },
}));

const {
  isVisitWindowEnded,
  isUnbilledNonPrepayVisit,
  buildCloseoutWhy,
  runCloseoutSweep,
} = require('../services/closeout-sweeper');
const { composeAdminAlert } = require('../services/admin-alert-compose');
const { INTERNAL_TEST_CUSTOMER_IDS } = require('../services/internal-test-customers');

describe('closeout-sweeper (6 PM ET internal sweeper, $0, zero customer comms)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test('isVisitWindowEnded uses window_start + 120m arrival window first in ET', () => {
    const at6pmEt = new Date('2026-12-01T23:05:00Z'); // 6:05 PM EST
    expect(isVisitWindowEnded({ scheduled_date: '2026-12-01', window_start: '13:00:00', window_end: '15:00:00' }, at6pmEt)).toBe(true);
    expect(isVisitWindowEnded({ scheduled_date: '2026-12-01', window_start: '17:00:00', window_end: '17:30:00' }, at6pmEt)).toBe(false);
    expect(isVisitWindowEnded({ scheduled_date: '2026-12-01', window_start: '14:00:00' }, at6pmEt)).toBe(true);
  });

  test('isUnbilledNonPrepayVisit excludes annual prepay, prepaid, payer-billed, callbacks, void-held, free consultations, and test customers', () => {
    const base = {
      id: 'v-1',
      customer_id: 'cust-real-1',
      status: 'completed',
      estimated_price: '125.00',
      service_type: 'Quarterly Pest Control',
      annual_prepay_term_id: null,
      prepaid_at: null,
      prepaid_method: null,
      prepaid_amount: 0,
      is_callback: false,
      followup_included: false,
      held_at: null,
      hold_released_at: null,
    };
    expect(isUnbilledNonPrepayVisit(base)).toBe(true);
    expect(isUnbilledNonPrepayVisit({ ...base, payer_id: 'payer-1' })).toBe(false);
    expect(isUnbilledNonPrepayVisit({ ...base, customer_payer_id: 'payer-2' })).toBe(false);
    expect(isUnbilledNonPrepayVisit({ ...base, customer_payer_id: 'payer-2', self_pay_override: true })).toBe(true);
    expect(isUnbilledNonPrepayVisit({ ...base, annual_prepay_term_id: 'term-1' })).toBe(false);
    expect(isUnbilledNonPrepayVisit({ ...base, prepaid_method: 'annual_prepay' })).toBe(false);
    expect(isUnbilledNonPrepayVisit({ ...base, prepaid_amount: 125 })).toBe(false);
    expect(isUnbilledNonPrepayVisit({ ...base, is_callback: true })).toBe(false);
    expect(isUnbilledNonPrepayVisit({ ...base, followup_included: true })).toBe(false);
    expect(isUnbilledNonPrepayVisit({ ...base, held_at: '2026-12-01T12:00:00Z' })).toBe(false);
    expect(isUnbilledNonPrepayVisit({ ...base, service_record_status: 'incomplete' })).toBe(false);
    expect(isUnbilledNonPrepayVisit({ ...base, service_record_status: 'completed' })).toBe(true);
    expect(isUnbilledNonPrepayVisit({ ...base, service_type: 'Free Waves Assessment', estimated_price: 0 })).toBe(false);
    expect(isUnbilledNonPrepayVisit({ ...base, service_type: 'Waves Assessment', estimated_price: '75.00' })).toBe(true);
    expect(isUnbilledNonPrepayVisit({ ...base, customer_id: INTERNAL_TEST_CUSTOMER_IDS[0] })).toBe(false);
  });

  test('composed alert why text passes composeAdminAlert contract', () => {
    const why = buildCloseoutWhy(3, 2, 275.5);
    const composed = composeAdminAlert({
      area: 'Schedule',
      action: 'Close out open stops and unbilled visits',
      why,
      severity: 'needs-you',
      who: 'person',
      subject: { type: 'check', id: 'closeout-sweeper' },
      doneWhen: 'closeout_sweeper_resolved',
      link: '/admin/schedule',
    });
    expect(composed.headline).toContain('Schedule');
    expect(composed.why).toBe(why);
  });

  test('runCloseoutSweep raises one admin bell', async () => {
    const stuckRow = {
      id: 'v-stuck-1',
      customer_id: 'cust-1',
      technician_id: 'tech-1',
      scheduled_date: '2026-12-01',
      window_start: '13:00:00',
      window_end: '15:00:00',
      status: 'on_site',
      service_type: 'Quarterly Pest Control',
      estimated_price: '117.00',
    };
    const unbilledRow = {
      id: 'v-unbilled-1',
      customer_id: 'cust-2',
      technician_id: 'tech-1',
      scheduled_date: '2026-11-30',
      status: 'completed',
      service_type: 'Quarterly Pest Control',
      estimated_price: '140.00',
      annual_prepay_term_id: null,
      prepaid_at: null,
      prepaid_method: null,
      prepaid_amount: 0,
      is_callback: false,
      followup_included: false,
      held_at: null,
      hold_released_at: null,
    };

    let ssQueryIndex = 0;
    let stuckQueryChain = null;
    let unbilledQueryChain = null;
    const notifUpdates = [];
    const conn = Object.assign(
      jest.fn((table) => {
        const t = String(table);
        const chain = {
          leftJoin: jest.fn(() => chain),
          where: jest.fn((arg) => {
            if (typeof arg === 'function') arg.call(chain, chain);
            return chain;
          }),
          andWhere: jest.fn(() => chain),
          andWhereRaw: jest.fn(() => chain),
          whereIn: jest.fn(() => chain),
          orWhereIn: jest.fn(() => chain),
          orWhere: jest.fn((arg) => {
            if (typeof arg === 'function') arg.call(chain, chain);
            return chain;
          }),
          whereNull: jest.fn(() => chain),
          whereNotNull: jest.fn(() => chain),
          orWhereNotNull: jest.fn(() => chain),
          whereRaw: jest.fn(() => chain),
          whereNotExists: jest.fn(() => chain),
          update: jest.fn(async (patch) => {
            if (t === 'notifications') notifUpdates.push(patch);
            return 1;
          }),
          select: jest.fn(async () => {
            if (t.startsWith('scheduled_services')) {
              ssQueryIndex += 1;
              return ssQueryIndex === 1 ? [stuckRow] : [unbilledRow];
            }
            if (t === 'notifications') return [{ id: 'bell-prior-day' }];
            return [];
          }),
          first: jest.fn(async () => {
            if (t === 'technicians') return { id: 'tech-1', employment_status: 'active', field_dispatchable: true };
            return null;
          }),
          insert: jest.fn(() => ({
            onConflict: () => ({
              ignore: () => ({
                returning: async () => [{ id: 'tn-1' }],
              }),
            }),
          })),
        };
        if (t.startsWith('scheduled_services') && ssQueryIndex === 0) stuckQueryChain = chain;
        if (t.startsWith('scheduled_services') && ssQueryIndex === 1) unbilledQueryChain = chain;
        return chain;
      }),
      { raw: jest.fn((sql) => sql) },
    );

    const res = await runCloseoutSweep({ now: new Date('2026-12-01T23:05:00Z'), conn });
    expect(res).toMatchObject({
      skipped: false,
      stuckCount: 1,
      unbilledCount: 1,
      unbilledDollars: 140,
      alerted: true,
    });
    expect(stuckQueryChain.select.mock.calls.flat()).not.toContain('sr.status as service_record_status');
    expect(mockRaiseAdminAlert).toHaveBeenCalledTimes(1);
    expect(unbilledQueryChain.whereRaw).toHaveBeenCalledWith('COALESCE(ss.payer_id, c.payer_id) IS NULL');
    expect(unbilledQueryChain.whereRaw).toHaveBeenCalledWith(
      "(sr.status = 'completed' OR (sr.id IS NULL AND ss.status = 'completed'))",
    );
    expect(unbilledQueryChain.leftJoin).toHaveBeenCalledWith(
      { sr: 'service_records' },
      'sr.scheduled_service_id',
      'ss.id',
    );
    expect(unbilledQueryChain.leftJoin).toHaveBeenCalledWith(
      { d: 'visit_billing_dispositions' },
      'd.scheduled_service_id',
      'ss.id',
    );
    expect(unbilledQueryChain.whereRaw).toHaveBeenCalledWith(
      expect.stringContaining('visit_completion_packet_items'),
    );
    expect(unbilledQueryChain.whereRaw).toHaveBeenCalledWith(
      expect.stringContaining("c.billing_mode IN ('per_application', 'per_visit', 'one_time')"),
      [expect.any(String)],
    );
    expect(notifUpdates).toHaveLength(1);
    expect(mockNotifyDoneColumns).toHaveBeenCalledWith(expect.objectContaining({
      resolution: 'Superseded by newer closeout summary',
    }));
  });

  test('excludes recurring monthly_membership visits covered by collected dues for the visit scheduled month', async () => {
    const coveredRecurringRow = {
      id: 'v-member-1',
      customer_id: 'cust-member-1',
      technician_id: 'tech-1',
      scheduled_date: '2026-11-30',
      status: 'completed',
      service_type: 'Quarterly Pest Control',
      estimated_price: '125.00',
      is_recurring: true,
      annual_prepay_term_id: null,
      prepaid_at: null,
      prepaid_method: null,
      prepaid_amount: 0,
      is_callback: false,
      followup_included: false,
      held_at: null,
      hold_released_at: null,
      customer_billing_mode: 'monthly_membership',
      customer_waveguard_tier: 'Complete',
      customer_monthly_rate: '59.00',
    };
    let ssQueryIndex = 0;
    const paymentWhereRawCalls = [];
    const conn = Object.assign(
      jest.fn((table) => {
        const t = String(table);
        const chain = {
          leftJoin: jest.fn(() => chain),
          where: jest.fn((arg) => {
            if (typeof arg === 'function') arg.call(chain, chain);
            return chain;
          }),
          andWhere: jest.fn(() => chain),
          andWhereRaw: jest.fn(() => chain),
          whereIn: jest.fn(() => chain),
          whereNot: jest.fn(() => chain),
          orWhereIn: jest.fn(() => chain),
          orWhere: jest.fn((arg) => {
            if (typeof arg === 'function') arg.call(chain, chain);
            return chain;
          }),
          whereNull: jest.fn(() => chain),
          whereNotNull: jest.fn(() => chain),
          orWhereNotNull: jest.fn(() => chain),
          whereRaw: jest.fn((...args) => {
            if (t === 'payments') paymentWhereRawCalls.push(args);
            return chain;
          }),
          update: jest.fn(async () => 0),
          select: jest.fn(async () => {
            if (t.startsWith('scheduled_services')) {
              ssQueryIndex += 1;
              return ssQueryIndex === 1 ? [] : [coveredRecurringRow];
            }
            return [];
          }),
          first: jest.fn(async () => (t === 'payments' ? { id: 'pay-dues-1' } : null)),
        };
        return chain;
      }),
      { raw: jest.fn((sql) => sql) },
    );

    const res = await runCloseoutSweep({ now: new Date('2026-12-01T23:05:00Z'), conn });
    expect(res).toMatchObject({ skipped: false, stuckCount: 0, unbilledCount: 0, alerted: false });
    expect(paymentWhereRawCalls).toContainEqual(["metadata->>'billed_month' = ?", ['2026-11']]);
    expect(mockRaiseAdminAlert).not.toHaveBeenCalled();
  });

  test('queries 7-day lookback for stuck on_site stops while keeping confirmed scoped to today so prior bells do not auto-close while past on_site stops remain open', async () => {
    const fridayOnSiteRow = {
      id: 'v-fri-onsite',
      customer_id: 'cust-fri-1',
      technician_id: 'tech-1',
      scheduled_date: '2026-12-18',
      window_start: '11:00:00',
      window_end: '13:00:00',
      status: 'on_site',
      service_type: 'Quarterly Pest Control',
      estimated_price: '125.00',
    };
    let ssQueryIndex = 0;
    let stuckWhereRawCalls = [];
    const conn = Object.assign(
      jest.fn((table) => {
        const t = String(table);
        const chain = {
          leftJoin: jest.fn(() => chain),
          where: jest.fn((arg) => { if (typeof arg === 'function') arg.call(chain, chain); return chain; }),
          whereIn: jest.fn(() => chain),
          orWhereIn: jest.fn(() => chain),
          orWhere: jest.fn((arg) => { if (typeof arg === 'function') arg.call(chain, chain); return chain; }),
          whereNull: jest.fn(() => chain),
          orWhereNotNull: jest.fn(() => chain),
          whereRaw: jest.fn((...args) => {
            if (t.startsWith('scheduled_services') && ssQueryIndex === 0) stuckWhereRawCalls.push(args);
            return chain;
          }),
          update: jest.fn(async () => 0),
          select: jest.fn(async () => {
            if (t.startsWith('scheduled_services')) {
              ssQueryIndex += 1;
              return ssQueryIndex === 1 ? [fridayOnSiteRow] : [];
            }
            return [];
          }),
        };
        return chain;
      }),
      { raw: jest.fn((sql) => sql) },
    );

    const res = await runCloseoutSweep({ now: new Date('2026-12-19T23:05:00Z'), conn });
    expect(res).toMatchObject({ skipped: false, stuckCount: 1, unbilledCount: 0, alerted: true });
    expect(stuckWhereRawCalls[0]).toEqual([
      "(ss.scheduled_date::text = ? OR (ss.status = 'on_site' AND ss.scheduled_date::text >= ? AND ss.scheduled_date::text <= ?))",
      ['2026-12-19', '2026-12-12', '2026-12-19'],
    ]);
    expect(mockNotifyDoneColumns).not.toHaveBeenCalled();
  });

  test('an empty check closes the open alert without claiming its items were closed or billed', async () => {
    const chain = {
      select: jest.fn(async () => (conn.mock.calls.at(-1)[0] === 'notifications' ? [{ id: 'notif-old' }] : [])),
      update: jest.fn(async () => 1),
    };
    for (const method of ['leftJoin', 'where', 'whereIn', 'whereNull', 'whereRaw']) chain[method] = jest.fn(() => chain);
    const conn = Object.assign(jest.fn(() => chain), { raw: jest.fn((sql) => sql) });

    const res = await runCloseoutSweep({ now: new Date('2026-12-01T23:05:00Z'), conn });

    expect(res).toMatchObject({ stuckCount: 0, unbilledCount: 0, alerted: false, closedBells: 1 });
    expect(chain.update).toHaveBeenCalledTimes(1);
    expect(mockNotifyDoneColumns).toHaveBeenCalledWith(expect.objectContaining({
      resolution: 'Nothing to close out in the latest check',
    }));
  });
});
