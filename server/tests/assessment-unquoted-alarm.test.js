'use strict';

jest.mock('../services/admin-alert-compose', () => ({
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
    select: jest.fn(() => c),
    then: (res, rej) => Promise.resolve(rows).then(res, rej),
  };
  return c;
}

function fakeDb({ scheduled = [], estimates = [] } = {}) {
  return jest.fn((table) => {
    if (String(table).startsWith('scheduled_services')) return makeChain(scheduled);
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

  test('detects free Waves Assessment visits via service_type or service_key_snapshot', () => {
    expect(isAssessmentVisit({ service_type: 'Free Waves Assessment', service_key_snapshot: '' })).toBe(true);
    expect(isAssessmentVisit({ service_type: 'Inspection', service_key_snapshot: 'lawn_inspection' })).toBe(true);
    expect(isAssessmentVisit({ service_type: 'Pest Control', service_key_snapshot: 'pest_control' })).toBe(false);
  });

  test('raises alert for unquoted finished assessments and ignores undelivered self-serve stamps', async () => {
    const now = new Date('2026-12-01T23:05:00.000Z'); // 6:05 PM ET
    const database = fakeDb({
      scheduled: [
        { id: 'v1', customer_id: 'cust-1', scheduled_date: new Date('2026-12-01T00:00:00.000Z'), service_type: 'Waves Assessment', service_key_snapshot: 'lawn_inspection', first_name: 'Pat', last_name: 'Lee' },
        { id: 'v2', customer_id: 'cust-2', scheduled_date: '2026-12-01', service_type: 'Waves Assessment', service_key_snapshot: 'lawn_inspection', first_name: 'Sam', last_name: 'Ray' },
        { id: 'v3', customer_id: 'cust-3', scheduled_date: '2026-12-01', service_type: 'Waves Assessment', service_key_snapshot: 'lawn_inspection', first_name: 'Quoted', last_name: 'One' },
        { id: 'v4', customer_id: INTERNAL_TEST_CUSTOMER_IDS[0], scheduled_date: '2026-12-01', service_type: 'Waves Assessment', service_key_snapshot: 'lawn_inspection', first_name: 'Test', last_name: 'Acct' },
        { id: 'v5', customer_id: 'cust-5', scheduled_date: '2026-12-01', service_type: 'Quarterly Pest Control', service_key_snapshot: 'pest_control', first_name: 'Regular', last_name: 'Visit' },
      ],
      estimates: [
        // Prior quote sent days BEFORE the assessment date must not suppress today's assessment alert.
        { customer_id: 'cust-1', status: 'sent', source: 'manual', sent_at: '2026-11-28T15:00:00.000Z', estimate_data: {} },
        { customer_id: 'cust-1', status: 'draft', source: 'manual', sent_at: null, estimate_data: {} },
        // Undelivered self-serve row has sent status/sent_at on mint without deliveryState.firstDeliveredAt -> must NOT suppress alert!
        { customer_id: 'cust-2', status: 'sent', source: 'plan_restart', sent_at: '2026-12-01T19:00:00.000Z', estimate_data: {} },
        { customer_id: 'cust-3', status: 'sent', source: 'manual', sent_at: '2026-12-01T19:00:00.000Z', estimate_data: {} },
      ],
    });

    const res = await runAssessmentUnquotedAlarm({ now, database });
    expect(res).toMatchObject({
      dateEt: '2026-12-01',
      totalCompleted: 3,
      unquotedCount: 2,
      draftCount: 1,
      raised: true,
      closed: 0,
    });

    expect(raiseAdminAlert).toHaveBeenCalledTimes(1);
    const [cat, spec, opts] = raiseAdminAlert.mock.calls[0];
    expect(cat).toBe(ALERT_CATEGORY);
    expect(spec.link).toBe('/admin/estimates?filter=drafts');
    expect(spec.doneWhen).toBe(ALERT_DONE_WHEN);
    expect(spec.why.length).toBeLessThanOrEqual(110);
    expect(opts.dedupeKey).toBe(dedupeKeyForDate('2026-12-01'));
    expect(opts.dedupeOpenOnly).toBe(true);
    expect(opts.refreshOnDedupe).toBe(true);
    expect(opts.metadata.customerIds).toEqual(['cust-1', 'cust-2']);
    expect(opts.ringOnRefresh(null, { customerIds: ['cust-1', 'cust-2'] })).toBe(false);
    expect(opts.ringOnRefresh(null, { customerIds: ['cust-1'] })).toBe(true);
    expect(opts.detail).toContain('Pat L. (unsent draft on file)');
    expect(opts.detail).toContain('Sam R. (no estimate created)');
    expect(opts.detail).not.toContain('Quoted');
    expect(opts.detail).not.toContain('Test A.');
  });

  test('auto-closes open EOD assessment alerts from today or earlier dates once every assessment has a delivered quote', async () => {
    const now = new Date('2026-12-01T23:05:00.000Z');
    openAdminAlertKeys.mockResolvedValue([`${DEDUPE_PREFIX}2026-11-30`, `${DEDUPE_PREFIX}2026-12-01`]);

    const database = fakeDb({
      scheduled: [
        { id: 'v0', customer_id: 'cust-0', scheduled_date: '2026-11-30', service_type: 'Waves Assessment', service_key_snapshot: 'lawn_inspection', first_name: 'Old', last_name: 'Case' },
        { id: 'v1', customer_id: 'cust-1', scheduled_date: '2026-12-01', service_type: 'Waves Assessment', service_key_snapshot: 'lawn_inspection', first_name: 'Pat', last_name: 'Lee' },
      ],
      estimates: [
        {
          customer_id: 'cust-0',
          status: 'sent',
          source: 'plan_restart',
          sent_at: '2026-11-30T23:30:00.000Z',
          estimate_data: { deliveryState: { firstDeliveredAt: '2026-11-30T23:30:00.000Z' } },
        },
        { customer_id: 'cust-1', status: 'sent', source: 'manual', sent_at: '2026-12-01T22:50:00.000Z', estimate_data: {} },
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
});
