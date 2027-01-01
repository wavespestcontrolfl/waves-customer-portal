'use strict';

jest.mock('../services/admin-alert-compose', () => ({
  ...jest.requireActual('../services/admin-alert-compose'),
  raiseAdminAlert: jest.fn(async (cat, spec, opts) => ({ id: 'alert-1', category: cat, spec, opts })),
}));

jest.mock('../services/admin-alert-episodes', () => ({
  openAdminAlertKeys: jest.fn(async () => []),
  closeAdminAlertKeys: jest.fn(async () => 1),
}));

const { raiseAdminAlert } = require('../services/admin-alert-compose');
const { openAdminAlertKeys, closeAdminAlertKeys } = require('../services/admin-alert-episodes');
const {
  DEDUPE_PREFIX,
  ALERT_CATEGORY,
  ALERT_DONE_WHEN,
  isAssessmentVisit,
  dedupeKeyForDate,
  effectiveQuoteSentMs,
  runAssessmentUnquotedAlarm,
} = require('../services/assessment-unquoted-alarm');
const { INTERNAL_TEST_CUSTOMER_IDS } = require('../services/internal-test-customers');

function makeChain(rows = []) {
  const c = {
    leftJoin: jest.fn(() => c),
    where: jest.fn(() => c),
    whereIn: jest.fn(() => c),
    whereNull: jest.fn(() => c),
    whereNotNull: jest.fn(() => c),
    whereRaw: jest.fn(() => c),
    modify: jest.fn(() => c),
    select: jest.fn(() => c),
    then: (res, rej) => Promise.resolve(rows).then(res, rej),
  };
  return c;
}

function fakeDb({ scheduled = [], estimates = [] } = {}) {
  const scheduledRows = scheduled.map((r) => ({ status: 'completed', ...r }));
  return jest.fn((table) => {
    if (String(table).startsWith('scheduled_services')) return makeChain(scheduledRows);
    if (String(table).startsWith('estimates')) return makeChain(estimates);
    return makeChain([]);
  });
}

describe('assessment-unquoted-alarm', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    openAdminAlertKeys.mockResolvedValue([]);
    closeAdminAlertKeys.mockResolvedValue(1);
  });

  test('detects free Waves Assessment visits with catalog identity overriding stale labels', () => {
    expect(isAssessmentVisit({ service_type: 'Waves Assessment' })).toBe(true);
    expect(isAssessmentVisit({ service_type: 'Renamed Label', catalog_service_key: 'lawn_inspection' })).toBe(true);
    expect(isAssessmentVisit({ service_type: 'Waves Assessment', catalog_service_key: 'pest_control' })).toBe(false);
    expect(isAssessmentVisit({ service_type: 'Pest Control', catalog_service_key: 'pest_control' })).toBe(false);
  });

  test('effectiveQuoteSentMs enforces durable delivery evidence and legacy fallback boundaries', () => {
    // Suppressed modern staff send: sent_at + deliveryState without firstDeliveredAt must return null.
    expect(effectiveQuoteSentMs({
      source: 'manual',
      created_at: '2026-12-01T18:00:00.000Z',
      sent_at: '2026-12-01T19:00:00.000Z',
      estimate_data: { deliveryState: { suppressed: true } },
    })).toBeNull();

    // Unreadable firstDeliveredAt fails closed even if viewed_at is set.
    expect(effectiveQuoteSentMs({
      source: 'manual',
      created_at: '2026-12-01T18:00:00.000Z',
      viewed_at: '2026-12-01T20:00:00.000Z',
      estimate_data: { deliveryState: { firstDeliveredAt: '2026-12-01 12:00:00' } },
    })).toBeNull();

    // Website link text delivery, view, and acceptance count as durable delivery evidence.
    expect(effectiveQuoteSentMs({
      source: 'manual',
      created_at: '2026-12-01T18:00:00.000Z',
      estimate_data: { websiteLinkText: { at: '2026-12-01T19:15:00.000Z' } },
    })).toBe(Date.parse('2026-12-01T19:15:00.000Z'));

    expect(effectiveQuoteSentMs({
      source: 'manual',
      created_at: '2026-12-01T18:00:00.000Z',
      viewed_at: '2026-12-01T19:30:00.000Z',
      estimate_data: {},
    })).toBe(Date.parse('2026-12-01T19:30:00.000Z'));

    expect(effectiveQuoteSentMs({
      source: 'manual',
      created_at: '2026-12-01T18:00:00.000Z',
      accepted_at: '2026-12-01T19:45:00.000Z',
      estimate_data: {},
    })).toBe(Date.parse('2026-12-01T19:45:00.000Z'));

    // Legacy pre-2026-08-15 quote with no deliveryState falls back to sent_at.
    expect(effectiveQuoteSentMs({
      source: 'manual',
      created_at: '2026-07-01T12:00:00.000Z',
      sent_at: '2026-07-01T15:00:00.000Z',
      estimate_data: {},
    })).toBe(Date.parse('2026-07-01T15:00:00.000Z'));
  });

  test('raises alert for unquoted finished assessments and ignores suppressed/undelivered quotes', async () => {
    const now = new Date('2026-12-01T23:05:00.000Z'); // 6:05 PM ET
    const database = fakeDb({
      scheduled: [
        { id: 'v1', customer_id: 'cust-1', scheduled_date: new Date('2026-12-01T00:00:00.000Z'), service_type: 'Waves Assessment', catalog_service_key: 'lawn_inspection', catalog_service_name: 'Waves Assessment', first_name: 'Pat', last_name: 'Lee' },
        { id: 'v2', customer_id: 'cust-2', scheduled_date: '2026-12-01', service_type: 'Waves Assessment', catalog_service_key: 'lawn_inspection', catalog_service_name: 'Waves Assessment', first_name: 'Sam', last_name: 'Q. Ray' },
        { id: 'v3', customer_id: 'cust-3', scheduled_date: '2026-12-01', service_type: 'Waves Assessment', catalog_service_key: 'lawn_inspection', catalog_service_name: 'Waves Assessment', first_name: 'Quoted', last_name: 'One' },
        { id: 'v4', customer_id: INTERNAL_TEST_CUSTOMER_IDS[0], scheduled_date: '2026-12-01', service_type: 'Waves Assessment', catalog_service_key: 'lawn_inspection', catalog_service_name: 'Waves Assessment', first_name: 'Test', last_name: 'Acct' },
        // Repointed visit: stale service_type says Waves Assessment, but catalog_service_key is pest_control -> excluded.
        { id: 'v5', customer_id: 'cust-5', scheduled_date: '2026-12-01', service_type: 'Waves Assessment', catalog_service_key: 'pest_control', catalog_service_name: 'Pest Control', first_name: 'Repointed', last_name: 'Visit' },
        // Suppressed modern staff quote must keep cust-6 unquoted.
        { id: 'v6', customer_id: 'cust-6', scheduled_date: '2026-12-01', service_type: 'Waves Assessment', catalog_service_key: 'lawn_inspection', catalog_service_name: 'Waves Assessment', first_name: 'Blocked', last_name: 'Send' },
      ],
      estimates: [
        // Prior delivered quote sent days BEFORE the assessment date must not suppress today's assessment alert.
        { customer_id: 'cust-1', status: 'sent', source: 'manual', created_at: '2026-11-28T14:00:00.000Z', sent_at: '2026-11-28T15:00:00.000Z', estimate_data: { deliveryState: { firstDeliveredAt: '2026-11-28T15:00:00.000Z' } } },
        { customer_id: 'cust-1', status: 'draft', source: 'manual', created_at: '2026-12-01T18:00:00.000Z', sent_at: null, estimate_data: {} },
        // Undelivered self-serve row has sent status/sent_at on mint without deliveryState.firstDeliveredAt -> must NOT suppress alert!
        { customer_id: 'cust-2', status: 'sent', source: 'plan_restart', created_at: '2026-12-01T18:00:00.000Z', sent_at: '2026-12-01T19:00:00.000Z', estimate_data: {} },
        { customer_id: 'cust-3', status: 'sent', source: 'manual', created_at: '2026-12-01T18:30:00.000Z', sent_at: '2026-12-01T19:00:00.000Z', estimate_data: { deliveryState: { firstDeliveredAt: '2026-12-01T19:00:00.000Z' } } },
        // Suppressed modern staff send: sent_at + deliveryState without firstDeliveredAt -> must NOT suppress alert!
        { customer_id: 'cust-6', status: 'sent', source: 'manual', created_at: '2026-12-01T18:00:00.000Z', sent_at: '2026-12-01T19:00:00.000Z', estimate_data: { deliveryState: { suppressed: true } } },
      ],
    });

    const res = await runAssessmentUnquotedAlarm({ now, database });
    expect(res).toMatchObject({
      dateEt: '2026-12-01',
      totalCompleted: 4,
      unquotedCount: 3,
      draftCount: 1,
      raised: true,
      closed: 0,
    });

    expect(raiseAdminAlert).toHaveBeenCalledTimes(1);
    const [cat, spec, opts] = raiseAdminAlert.mock.calls[0];
    expect(cat).toBe(ALERT_CATEGORY);
    expect(spec.link).toBe('/admin/schedule?date=2026-12-01');
    expect(spec.doneWhen).toBe(ALERT_DONE_WHEN);
    expect(spec.why).toBe('Pat Lee, Sam Q Ray and 1 more had a free assessment on Dec 1 and no quote was sent.');
    expect(opts.dedupeKey).toBe(dedupeKeyForDate('2026-12-01'));
    expect(opts.dedupeOpenOnly).toBe(true);
    expect(opts.refreshOnDedupe).toBe(true);
    expect(opts.metadata.customerIds).toEqual(['cust-1', 'cust-2', 'cust-6']);
    expect(opts.ringOnRefresh(null, { customerIds: ['cust-1', 'cust-2', 'cust-6'] })).toBe(false);
    expect(opts.ringOnRefresh(null, { customerIds: ['cust-1'] })).toBe(true);
    expect(opts.detail).toContain('Pat L. (unsent draft on file)');
    expect(opts.detail).toContain('Sam Q. (no estimate created)');
    expect(opts.detail).toContain('Blocked S. (undelivered estimate on file)');
    expect(opts.detail).toContain('1 in unsent draft, 1 undelivered on file, 1 with no quote started');
    expect(opts.detail).not.toContain('Quoted');
    expect(opts.detail).not.toContain('Repointed');
    expect(opts.detail).not.toContain('Test A.');
  });

  test('auto-closes open EOD assessment alerts from today or earlier dates once every assessment has a delivered quote', async () => {
    const now = new Date('2026-12-01T23:05:00.000Z');
    openAdminAlertKeys.mockResolvedValue([`${DEDUPE_PREFIX}2026-11-30`, `${DEDUPE_PREFIX}2026-12-01`]);

    const database = fakeDb({
      scheduled: [
        { id: 'v0', customer_id: 'cust-0', scheduled_date: '2026-11-30', service_type: 'Waves Assessment', catalog_service_key: 'lawn_inspection', catalog_service_name: 'Waves Assessment', first_name: 'Old', last_name: 'Case' },
        { id: 'v1', customer_id: 'cust-1', scheduled_date: '2026-12-01', service_type: 'Waves Assessment', catalog_service_key: 'lawn_inspection', catalog_service_name: 'Waves Assessment', first_name: 'Pat', last_name: 'Lee' },
      ],
      estimates: [
        {
          customer_id: 'cust-0',
          status: 'sent',
          source: 'plan_restart',
          created_at: '2026-11-30T22:00:00.000Z',
          sent_at: '2026-11-30T23:30:00.000Z',
          estimate_data: { deliveryState: { firstDeliveredAt: '2026-11-30T23:30:00.000Z' } },
        },
        {
          customer_id: 'cust-1',
          status: 'sent',
          source: 'manual',
          created_at: '2026-12-01T22:00:00.000Z',
          sent_at: '2026-12-01T22:50:00.000Z',
          estimate_data: { deliveryState: { firstDeliveredAt: '2026-12-01T22:50:00.000Z' } },
        },
      ],
    });

    const res = await runAssessmentUnquotedAlarm({ now, database });
    expect(res).toMatchObject({
      dateEt: '2026-12-01',
      totalCompleted: 1,
      unquotedCount: 0,
      raised: false,
      closed: 2,
    });
    expect(raiseAdminAlert).not.toHaveBeenCalled();
    expect(closeAdminAlertKeys).toHaveBeenCalledWith(
      database,
      ['assessment-unquoted-eod:2026-11-30'],
      ALERT_DONE_WHEN,
      expect.objectContaining({ now }),
    );
    expect(closeAdminAlertKeys).toHaveBeenCalledWith(
      database,
      ['assessment-unquoted-eod:2026-12-01'],
      ALERT_DONE_WHEN,
      expect.objectContaining({ now }),
    );
  });

  test('matches quotes and drafts to individual assessments via scheduled_service_id and unambiguous fallback', async () => {
    const now = new Date('2026-12-01T23:05:00.000Z'); // 6:05 PM ET
    const database = fakeDb({
      scheduled: [
        // Customer has two assessments: v1 earlier on Nov 30, v2 on Dec 1.
        { id: 'v1', customer_id: 'cust-1', scheduled_date: '2026-11-30', service_type: 'Waves Assessment', catalog_service_key: 'lawn_inspection', catalog_service_name: 'Waves Assessment', first_name: 'Multi', last_name: 'Visit' },
        { id: 'v2', customer_id: 'cust-1', scheduled_date: '2026-12-01', service_type: 'Waves Assessment', catalog_service_key: 'lawn_inspection', catalog_service_name: 'Waves Assessment', first_name: 'Multi', last_name: 'Visit' },
        // Same-customer same-day second assessment with explicit visit-linked quote on v3 but NOT v4.
        { id: 'v3', customer_id: 'cust-2', scheduled_date: '2026-12-01', service_type: 'Waves Assessment', catalog_service_key: 'lawn_inspection', catalog_service_name: 'Waves Assessment', first_name: 'Two', last_name: 'Same' },
        { id: 'v4', customer_id: 'cust-2', scheduled_date: '2026-12-01', service_type: 'Waves Assessment', catalog_service_key: 'lawn_inspection', catalog_service_name: 'Waves Assessment', first_name: 'Two', last_name: 'Same' },
      ],
      estimates: [
        // Unlinked delivered quote on Dec 1 attributes cleanly to newest visit v2, leaving v1 unquoted.
        { customer_id: 'cust-1', status: 'sent', source: 'manual', created_at: '2026-12-01T18:00:00.000Z', estimate_data: { deliveryState: { firstDeliveredAt: '2026-12-01T18:10:00.000Z' } } },
        // Explicit link to v3 clears v3 only and draft linked to v3 does NOT mark v4 as having an unsent draft.
        { customer_id: 'cust-2', status: 'sent', source: 'manual', created_at: '2026-12-01T18:00:00.000Z', estimate_data: { scheduled_service_id: 'v3', deliveryState: { firstDeliveredAt: '2026-12-01T18:20:00.000Z' } } },
        { customer_id: 'cust-2', status: 'draft', source: 'manual', created_at: '2026-12-01T18:05:00.000Z', estimate_data: { scheduled_service_id: 'v3' } },
      ],
    });

    const res = await runAssessmentUnquotedAlarm({ now, database });
    expect(res).toMatchObject({
      dateEt: '2026-12-01',
      totalCompleted: 3,
      unquotedCount: 1,
      draftCount: 0,
      raisedDates: 2,
    });

    // First call = Nov 30 (v1 unquoted), second call = Dec 1 (v4 unquoted, no draft misattributed from v3).
    expect(raiseAdminAlert).toHaveBeenCalledTimes(2);
    expect(raiseAdminAlert.mock.calls[0][2].metadata).toMatchObject({
      dateEt: '2026-11-30',
      visitIds: ['v1'],
      customerIds: ['cust-1'],
    });
    expect(raiseAdminAlert.mock.calls[1][2].metadata).toMatchObject({
      dateEt: '2026-12-01',
      visitIds: ['v4'],
      customerIds: ['cust-2'],
    });
    expect(raiseAdminAlert.mock.calls[1][2].detail).toContain('Two S. (no estimate created)');
  });

  test('prevents morning quote from clearing afternoon assessment and leaves ambiguous same-day ties open', async () => {
    const now = new Date('2026-12-01T23:05:00.000Z'); // 6:05 PM ET
    const database = fakeDb({
      scheduled: [
        // Morning visit arrived 9:00 AM ET (14:00Z) and afternoon visit arrived 2:00 PM ET (19:00Z).
        { id: 'v-am', customer_id: 'cust-1', scheduled_date: '2026-12-01', arrived_at: '2026-12-01T14:00:00.000Z', service_type: 'Waves Assessment', catalog_service_key: 'lawn_inspection', catalog_service_name: 'Waves Assessment', first_name: 'Split', last_name: 'Day' },
        { id: 'v-pm', customer_id: 'cust-1', scheduled_date: '2026-12-01', arrived_at: '2026-12-01T19:00:00.000Z', service_type: 'Waves Assessment', catalog_service_key: 'lawn_inspection', catalog_service_name: 'Waves Assessment', first_name: 'Split', last_name: 'Day' },
        // Two same-day visits with identical timestamps and one unlinked quote -> ambiguous tie leaves both open.
        { id: 'v-tie-1', customer_id: 'cust-2', scheduled_date: '2026-12-01', service_type: 'Waves Assessment', catalog_service_key: 'lawn_inspection', catalog_service_name: 'Waves Assessment', first_name: 'Tie', last_name: 'Case' },
        { id: 'v-tie-2', customer_id: 'cust-2', scheduled_date: '2026-12-01', service_type: 'Waves Assessment', catalog_service_key: 'lawn_inspection', catalog_service_name: 'Waves Assessment', first_name: 'Tie', last_name: 'Case' },
      ],
      estimates: [
        // Unlinked quote sent at 10:00 AM ET (15:00Z) only clears v-am, leaving v-pm unquoted.
        { customer_id: 'cust-1', status: 'sent', source: 'manual', created_at: '2026-12-01T14:30:00.000Z', estimate_data: { deliveryState: { firstDeliveredAt: '2026-12-01T15:00:00.000Z' } } },
        // Unlinked quote on ambiguous same-day tie cannot choose by UUID -> both v-tie-1 and v-tie-2 stay unquoted.
        { customer_id: 'cust-2', status: 'sent', source: 'manual', created_at: '2026-12-01T16:00:00.000Z', estimate_data: { deliveryState: { firstDeliveredAt: '2026-12-01T17:00:00.000Z' } } },
      ],
    });

    const res = await runAssessmentUnquotedAlarm({ now, database });
    expect(res).toMatchObject({
      dateEt: '2026-12-01',
      totalCompleted: 4,
      unquotedCount: 3,
      raised: true,
    });
    expect(raiseAdminAlert).toHaveBeenCalledTimes(1);
    expect(raiseAdminAlert.mock.calls[0][2].metadata.visitIds).toEqual(['v-pm', 'v-tie-1', 'v-tie-2']);
  });

  test('does not let an unlinked quote for today ongoing assessment close yesterday completed alert', async () => {
    const now = new Date('2026-12-01T23:05:00.000Z'); // 6:05 PM ET
    const database = fakeDb({
      scheduled: [
        { id: 'v-yest', status: 'completed', customer_id: 'cust-1', scheduled_date: '2026-11-30', arrived_at: '2026-11-30T15:00:00.000Z', service_type: 'Waves Assessment', catalog_service_key: 'lawn_inspection', catalog_service_name: 'Waves Assessment', first_name: 'Open', last_name: 'Yest' },
        { id: 'v-live', status: 'in_progress', customer_id: 'cust-1', scheduled_date: '2026-12-01', arrived_at: '2026-12-01T18:00:00.000Z', service_type: 'Waves Assessment', catalog_service_key: 'lawn_inspection', catalog_service_name: 'Waves Assessment', first_name: 'Open', last_name: 'Yest' },
      ],
      estimates: [
        // Unlinked quote delivered during today's ongoing visit belongs to v-live, NOT yesterday's v-yest.
        { customer_id: 'cust-1', status: 'sent', source: 'manual', created_at: '2026-12-01T18:10:00.000Z', estimate_data: { deliveryState: { firstDeliveredAt: '2026-12-01T18:30:00.000Z' } } },
      ],
    });

    const res = await runAssessmentUnquotedAlarm({ now, database });
    expect(res).toMatchObject({
      dateEt: '2026-12-01',
      totalCompleted: 0,
      unquotedCount: 0,
      raisedDates: 1,
    });
    expect(raiseAdminAlert).toHaveBeenCalledTimes(1);
    expect(raiseAdminAlert.mock.calls[0][1].link).toBe('/admin/customers?customerId=cust-1');
    expect(raiseAdminAlert.mock.calls[0][2].metadata).toMatchObject({
      dateEt: '2026-11-30',
      visitIds: ['v-yest'],
    });
  });

  test('normalizes hour-only and compact timezone offsets identically to PostgreSQL', () => {
    const expected = Date.parse('2026-12-01T19:00:00.000Z');
    expect(effectiveQuoteSentMs({
      source: 'manual',
      created_at: '2026-12-01T18:00:00.000Z',
      estimate_data: { deliveryState: { firstDeliveredAt: '2026-12-01T14:00:00-05' } },
    })).toBe(expected);
    expect(effectiveQuoteSentMs({
      source: 'manual',
      created_at: '2026-12-01T18:00:00.000Z',
      estimate_data: { deliveryState: { firstDeliveredAt: '2026-12-01 19:00:00+00' } },
    })).toBe(expected);
    expect(effectiveQuoteSentMs({
      source: 'manual',
      created_at: '2026-12-01T18:00:00.000Z',
      estimate_data: { deliveryState: { firstDeliveredAt: '2026-12-01T14:00:00-0500' } },
    })).toBe(expected);
  });

  test('attaches Call button only for a single customer and explicitly clears buttons when 2+ customers are unquoted', async () => {
    const CUST_A = '00000000-0000-4000-8000-0000000000f1';
    const CUST_B = '00000000-0000-4000-8000-0000000000f2';
    const singleDb = fakeDb({
      scheduled: [
        { id: 'v1', customer_id: CUST_A, scheduled_date: '2026-12-01', service_type: 'Waves Assessment', status: 'completed', first_name: 'Pat', last_name: 'One' },
      ],
      estimates: [],
    });
    await runAssessmentUnquotedAlarm({ database: singleDb, now: new Date('2026-12-01T22:00:00Z') });
    expect(raiseAdminAlert).toHaveBeenCalledTimes(1);
    expect(raiseAdminAlert.mock.calls[0][1].buttons).toEqual({
      kind: 'call_back',
      items: [expect.objectContaining({ id: 'call', label: 'Call', args: { customerId: CUST_A } })],
    });
    expect(raiseAdminAlert.mock.calls[0][2].metadata.buttons).toBeUndefined();

    raiseAdminAlert.mockClear();
    const multiDb = fakeDb({
      scheduled: [
        { id: 'v1', customer_id: CUST_A, scheduled_date: '2026-12-01', service_type: 'Waves Assessment', status: 'completed', first_name: 'Pat', last_name: 'One' },
        { id: 'v2', customer_id: CUST_B, scheduled_date: '2026-12-01', service_type: 'Waves Assessment', status: 'completed', first_name: 'Sam', last_name: 'Two' },
      ],
      estimates: [],
    });
    await runAssessmentUnquotedAlarm({ database: multiDb, now: new Date('2026-12-01T22:00:00Z') });
    expect(raiseAdminAlert).toHaveBeenCalledTimes(1);
    expect(raiseAdminAlert.mock.calls[0][1].buttons).toBeUndefined();
    expect(raiseAdminAlert.mock.calls[0][2].metadata.buttons).toBeNull();
  });
});
