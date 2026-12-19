'use strict';

jest.mock('../models/db', () => {
  const fn = jest.fn();
  fn.transaction = jest.fn(async (run) => run(fn));
  fn.raw = jest.fn((sql, bindings) => ({ __raw: sql, bindings }));
  return fn;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/estimate-conversion-guard', () => ({ excludePendingFirstBookings: jest.fn((q) => q) }));
jest.mock('../services/estimate-deposits', () => ({ sweepTerminalEstimateDeposits: jest.fn(async () => undefined) }));
jest.mock('../services/notification-triggers', () => ({ triggerNotification: jest.fn(async () => undefined) }));
jest.mock('../services/estimate-expiry-reply-guard', () => ({
  evaluateReplyExpiryPause: jest.fn(async () => ({ pause: false, replied: false })),
  shouldPauseEstimateExpiry: jest.fn(async () => false),
}));

const db = require('../models/db');
const { triggerNotification } = require('../services/notification-triggers');
const { runEstimateExpiration, _private: { hadCustomerDeliveryOrView } } = require('../services/estimate-expiration');
const {
  leadWantsRecurringPlan,
  shouldSuppressGeneralPestConsultation,
} = require('../services/lead-recurring-intent');
const {
  runUnsentDraftAgingAlert,
  _private: { filterActionableUnsentDrafts },
} = require('../services/estimate-stuck-alert');

function makeQuery(selectRows, updateRows = []) {
  const q = {};
  const chain = () => q;
  ['where', 'whereRaw', 'whereIn', 'whereNot', 'whereNotIn', 'whereNull', 'whereNotNull', 'orWhere', 'orWhereRaw', 'modify', 'forUpdate']
    .forEach((m) => { q[m] = jest.fn(chain); });
  q.select = jest.fn(() => Promise.resolve(selectRows));
  q.first = jest.fn(() => Promise.resolve(selectRows[0] || null));
  q.update = jest.fn(() => Promise.resolve(updateRows));
  return q;
}

describe('PR 1A: estimate-expiration unsent-draft notification guard', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test('never-sent, never-viewed draft expires in DB without firing customer walk-away bell (even with a prior staff disposition)', async () => {
    const unsentDraft = {
      id: 'd1', status: 'draft', customer_name: 'Unsent Draft',
      sent_at: null, viewed_at: null, last_viewed_at: null, view_count: 0,
      disposition: 'declined_other',
    };
    const r1Sel = makeQuery([]);
    const r2Sel = makeQuery([unsentDraft]);
    const r2Row = makeQuery([unsentDraft], [{ ...unsentDraft, status: 'expired' }]);
    const upcoming = makeQuery([]);
    const queue = [r1Sel, r2Sel, r2Row, r2Row, upcoming];
    db.mockImplementation(() => queue.shift());

    const result = await runEstimateExpiration();
    expect(result).toEqual({ aged: 0, dateExpired: 1 });
    expect(triggerNotification).not.toHaveBeenCalled();
  });

  test('copied-link viewed draft (viewed_at set, sent_at null) still fires walk-away notification', async () => {
    const copiedLinkDraft = {
      id: 'd2', status: 'draft', customer_name: 'Copied Link Viewer',
      sent_at: null, viewed_at: '2026-12-10T15:00:00Z', last_viewed_at: null, view_count: 1,
      disposition: 'expired_viewed', monthly_total: 40, annual_total: 480, onetime_total: 0,
    };
    const r1Sel = makeQuery([]);
    const r2Sel = makeQuery([copiedLinkDraft]);
    const r2Row = makeQuery([copiedLinkDraft], [{ ...copiedLinkDraft, status: 'expired' }]);
    const upcoming = makeQuery([]);
    const queue = [r1Sel, r2Sel, r2Row, r2Row, upcoming];
    db.mockImplementation(() => queue.shift());

    await runEstimateExpiration();
    expect(triggerNotification).toHaveBeenCalledTimes(1);
    expect(triggerNotification).toHaveBeenCalledWith('estimate_expired', expect.objectContaining({
      count: 1,
      customerName: 'Copied Link Viewer',
    }));
  });

  test('hadCustomerDeliveryOrView distinguishes sent/viewed from pure unsent draft', () => {
    expect(hadCustomerDeliveryOrView({ status: 'draft', sent_at: null, viewed_at: null, view_count: 0 })).toBe(false);
    expect(hadCustomerDeliveryOrView({ status: 'draft', sent_at: '2026-12-10T00:00:00Z' })).toBe(true);
    expect(hadCustomerDeliveryOrView({ status: 'draft', viewed_at: '2026-12-10T00:00:00Z' })).toBe(true);
    expect(hadCustomerDeliveryOrView({ status: 'sent', sent_at: null })).toBe(true);
  });
});

describe('PR 1A: runUnsentDraftAgingAlert morning digest', () => {
  const now = new Date('2026-12-18T12:11:30Z');

  test('filters duplicates, superseded drafts, contactless rows, and test customers; flags overdue and needs-price', () => {
    const drafts = [
      { id: '1', customer_id: 'c1', customer_name: 'Jordan Rivera', customer_phone: '9415551111', service_interest: 'Quarterly Pest', annual_total: 420, onetime_total: 0, created_at: '2026-12-14T10:00:00Z' },
      { id: '2', customer_id: 'c1', customer_name: 'Jordan Rivera', customer_phone: '9415551111', service_interest: 'Quarterly Pest', annual_total: 420, onetime_total: 0, created_at: '2026-12-16T10:00:00Z' },
      { id: '3', customer_id: 'c2', customer_name: 'Taylor Brooks', customer_phone: '9415552222', service_interest: 'Lawn Care', annual_total: 0, onetime_total: 0, created_at: '2026-12-17T08:00:00Z' },
      { id: '4', customer_id: 'c3', customer_name: 'Already Sent', customer_phone: '9415553333', service_interest: 'Pest', annual_total: 400, onetime_total: 0, created_at: '2026-12-16T08:00:00Z' },
      { id: '5', customer_id: null, customer_name: 'No Contact', customer_phone: null, customer_email: null, service_interest: 'Pest', annual_total: 400, onetime_total: 0, created_at: '2026-12-15T08:00:00Z' },
      { id: '6', customer_id: 'c-test', customer_name: 'Shakedown Test', customer_phone: '9415553489', service_interest: 'Pest', annual_total: 400, onetime_total: 0, created_at: '2026-12-15T08:00:00Z' },
    ];
    const delivered = [
      { id: 'sent-c3', customer_id: 'c3', customer_phone: '9415553333', created_at: '2026-12-16T12:00:00Z', status: 'sent' },
    ];

    const out = filterActionableUnsentDrafts(drafts, delivered, now);
    expect(out).toHaveLength(2);
    // Dedupes c1 keeping newest ('2'), skips superseded c3, skips contactless & test customer
    expect(out.map((i) => i.id)).toEqual(['3', '2']);
    expect(out[0]).toMatchObject({ id: '3', needsPrice: true, overdue: false });
    expect(out[1]).toMatchObject({ id: '2', needsPrice: false, overdue: false });
  });

  test('raises one deduped daily bell when actionable drafts exist', async () => {
    const draftRow = {
      id: 'd-old', customer_id: 'c9', customer_name: 'Casey Morgan',
      customer_phone: '9415559999', customer_email: 'casey@example.com',
      service_interest: 'Lawn Care', monthly_total: 0, annual_total: 0, onetime_total: 0,
      created_at: '2026-12-14T12:00:00Z', expires_at: '2026-12-21T12:00:00Z', source: 'field_spot_flag',
    };
    const qDrafts = makeQuery([draftRow]);
    const qDelivered = makeQuery([]);
    const qOpenKeys = makeQuery([]);
    const conn = jest.fn()
      .mockReturnValueOnce(qDrafts)
      .mockReturnValueOnce(qDelivered)
      .mockReturnValueOnce(qOpenKeys);
    conn.raw = jest.fn((sql) => sql);
    const raise = jest.fn(async () => ({ id: 42, deduped: false }));

    const res = await runUnsentDraftAgingAlert({ now, conn, raise });
    expect(res).toMatchObject({ count: 1, overdueCount: 1, needsPriceCount: 1, outcome: 'raised' });
    expect(raise).toHaveBeenCalledWith('estimate_stuck', expect.objectContaining({
      headline: '1 unsent estimate draft waiting to send',
      why: expect.stringContaining('needs price'),
      link: '/admin/estimates?status=draft',
    }), expect.objectContaining({
      dedupeKey: 'unsent-estimate-drafts:2026-12-18',
      bell: true,
    }));
  });
});

describe('PR 1B: GATE_GENERAL_PEST_FIRST_VISIT_TREATS consultation suppression', () => {
  const prevGate = process.env.GATE_GENERAL_PEST_FIRST_VISIT_TREATS;
  afterEach(() => {
    if (prevGate === undefined) delete process.env.GATE_GENERAL_PEST_FIRST_VISIT_TREATS;
    else process.env.GATE_GENERAL_PEST_FIRST_VISIT_TREATS = prevGate;
  });

  test('gate OFF keeps byte-identical behavior (never suppresses) and leaves leadWantsRecurringPlan unchanged', () => {
    delete process.env.GATE_GENERAL_PEST_FIRST_VISIT_TREATS;
    const lead = { service_interest: 'Quarterly Pest Control Service' };
    expect(leadWantsRecurringPlan(lead)).toBe(true);
    expect(shouldSuppressGeneralPestConsultation({ lead })).toBe(false);
  });

  test('gate ON suppresses ONLY positively identified standard residential general pest', () => {
    process.env.GATE_GENERAL_PEST_FIRST_VISIT_TREATS = 'true';
    expect(shouldSuppressGeneralPestConsultation({
      lead: { service_interest: 'Quarterly Pest Control Service' },
      estimate: { category: 'RESIDENTIAL', service_interest: 'Quarterly Pest Control' },
      estimateData: { engineInputs: { services: { pest: { frequency: 'quarterly', roachType: 'none' } } } },
    })).toBe(true);
    expect(shouldSuppressGeneralPestConsultation({
      lead: { service_interest: 'Recurring Pest Control' },
    })).toBe(true);
  });

  test('gate ON returns empty consultation email block for standard residential general pest', async () => {
    const prevInsp = process.env.GATE_LEAD_INSPECTION_LINK;
    process.env.GATE_LEAD_INSPECTION_LINK = 'true';
    process.env.GATE_GENERAL_PEST_FIRST_VISIT_TREATS = 'true';
    try {
      const leadRow = {
        id: '11111111-1111-4111-8111-111111111111',
        phone: '+19415550199',
        email: 'homeowner@example.com',
        service_interest: 'Recurring Pest Control',
        status: 'new',
        converted_at: null,
        customer_id: null,
      };
      const leadQuery = makeQuery([leadRow]);
      db.mockImplementation(() => leadQuery);
      const { buildConsultationEmailBlock } = require('../services/lead-consultation-email-block');
      const block = await buildConsultationEmailBlock({ leadId: leadRow.id, recipientEmail: leadRow.email });
      expect(block).toEqual({ html: '', text: '' });
    } finally {
      if (prevInsp === undefined) delete process.env.GATE_LEAD_INSPECTION_LINK;
      else process.env.GATE_LEAD_INSPECTION_LINK = prevInsp;
    }
  });

  test.each([
    ['Lawn Care', { lead: { service_interest: 'Recurring Lawn Care' } }],
    ['Compound Pest + Lawn', { lead: { service_interest: 'Quarterly Pest Control Service + Lawn Care Service' } }],
    ['Termite swarmers / flying ants', { lead: { service_interest: 'Recurring Pest Control', notes: 'Seeing flying ants with wings near door' } }],
    ['Wood / termite cue', { lead: { service_interest: 'Quarterly Pest Control Service' }, estimate: { notes: 'wood shavings on sill' } }],
    ['German roach infestation', { lead: { service_interest: 'Quarterly Pest Control Service' }, estimateData: { engineInputs: { services: { pest: { frequency: 'quarterly', roachType: 'german' } } } } }],
    ['Bed bugs / fleas / bees / wasps', { lead: { service_interest: 'Recurring Pest Control', notes: 'wasp nest and fleas' } }],
    ['Rodent / attic / exclusion', { lead: { service_interest: 'Recurring Pest Control', notes: 'noise in attic' } }],
    ['Commercial category', { lead: { service_interest: 'Quarterly Pest Control Service' }, estimate: { category: 'COMMERCIAL' } }],
    ['Inspection / come look request', { lead: { service_interest: 'Recurring Pest Control', notes: 'wants someone to come look first' } }],
    ['Missing / blank service_interest', { lead: { service_interest: '' } }],
    ['Multi-service estimate lineItems', { lead: { service_interest: 'Quarterly Pest Control Service' }, estimateData: { engineResult: { lineItems: [{ service: 'pest_control' }, { service: 'lawn_care' }] } } }],
  ])('gate ON keeps free Waves Assessment for %s', (_label, args) => {
    process.env.GATE_GENERAL_PEST_FIRST_VISIT_TREATS = 'true';
    expect(shouldSuppressGeneralPestConsultation(args)).toBe(false);
  });
});
