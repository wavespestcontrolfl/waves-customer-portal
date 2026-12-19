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

jest.mock('../services/notification-service', () => ({ notifyAdmin: jest.fn(async () => ({ id: 42, deduped: false })) }));

const db = require('../models/db');
const { notifyAdmin } = require('../services/notification-service');
const { composeAdminAlert } = require('../services/admin-alert-compose');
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

  test('hadCustomerDeliveryOrView distinguishes real delivery/view from pure unsent draft and suppressed deliveryState', () => {
    expect(hadCustomerDeliveryOrView({ status: 'draft', sent_at: null, viewed_at: null, view_count: 0 })).toBe(false);
    expect(hadCustomerDeliveryOrView({ status: 'draft', sent_at: '2026-12-10T00:00:00Z' })).toBe(true);
    expect(hadCustomerDeliveryOrView({ status: 'draft', viewed_at: '2026-12-10T00:00:00Z' })).toBe(true);
    expect(hadCustomerDeliveryOrView({ status: 'sent', sent_at: null })).toBe(true);
    // Delivery attempted by send path, but every channel was suppressed/failed and customer never viewed
    expect(hadCustomerDeliveryOrView({
      status: 'sent',
      sent_at: '2026-12-10T00:00:00Z',
      viewed_at: null,
      view_count: 0,
      estimate_data: { deliveryState: { firstDeliveredAt: null, lastDeliveredAt: null, failedChannels: ['sms', 'email'] } },
    })).toBe(false);
    // Real deliveryState handoff counts as reached
    expect(hadCustomerDeliveryOrView({
      status: 'sent',
      sent_at: '2026-12-10T00:00:00Z',
      viewed_at: null,
      view_count: 0,
      estimate_data: { deliveryState: { firstDeliveredAt: '2026-12-10T00:01:00Z' } },
    })).toBe(true);
  });
});

describe('PR 1A: runUnsentDraftAgingAlert morning digest', () => {
  const now = new Date('2026-12-18T12:11:30Z');

  test('filters duplicates, superseded drafts, contactless rows, and test customers; flags overdue and needs-price', () => {
    const drafts = [
      { id: '1', customer_id: 'c1', customer_name: 'Jordan Rivera', customer_phone: '9415551111', service_interest: 'Quarterly Pest', annual_total: 420, onetime_total: 0, created_at: '2026-12-14T10:00:00Z' },
      { id: '2', customer_id: 'c1', customer_name: 'Jordan Rivera', customer_phone: '9415551111', service_interest: 'Quarterly Pest', annual_total: 420, onetime_total: 0, created_at: '2026-12-16T10:00:00Z' },
      { id: '3', customer_id: 'c2', customer_name: 'Taylor Brooks', customer_phone: '9415552222', service_interest: 'Lawn Care', annual_total: 0, onetime_total: 0, created_at: '2026-12-17T08:00:00Z' },
      { id: '4', customer_id: 'c3', customer_name: 'Already Sent', customer_phone: '9415553333', address: '500 Bay Rd, Parrish, FL 34219', service_interest: 'Pest', annual_total: 400, onetime_total: 0, created_at: '2026-12-16T08:00:00Z' },
      { id: '5', customer_id: null, customer_name: 'No Contact', customer_phone: null, customer_email: null, service_interest: 'Pest', annual_total: 400, onetime_total: 0, created_at: '2026-12-15T08:00:00Z' },
      { id: '6', customer_id: 'c-test', customer_name: 'Shakedown Test', customer_phone: '9415553489', service_interest: 'Pest', annual_total: 400, onetime_total: 0, created_at: '2026-12-15T08:00:00Z' },
      { id: '7', customer_id: 'c4', customer_name: 'Followup Revision', customer_phone: '9415554444', address: '100 Main St, Bradenton, FL 34211', service_interest: 'Lawn Care', annual_total: 600, onetime_total: 0, created_at: '2026-12-16T14:00:00Z' },
      { id: '8', customer_id: 'c5', customer_name: 'Different Property', customer_phone: '9415555555', address: '200 Oak Rd, Parrish, FL 34219', service_interest: 'Pest', annual_total: 420, onetime_total: 0, created_at: '2026-12-16T08:00:00Z' },
      { id: '9', customer_id: 'c6', customer_name: 'Already Booked', customer_phone: '9415556666', address: '300 Pine St, Bradenton, FL 34211', service_interest: 'Pest', annual_total: 420, onetime_total: 0, created_at: '2026-12-16T08:00:00Z' },
      { id: '10', customer_id: 'c7', customer_name: 'Commercial Proposal', customer_phone: '9415557777', address: '400 Plaza Way, Sarasota, FL 34243', service_interest: 'Commercial Pest', annual_total: 0, monthly_total: 0, onetime_total: 0, estimate_data: { proposal: { buildings: [{ lineItems: [{ amount: 250 }] }] } }, created_at: '2026-12-16T09:00:00Z' },
    ];
    const delivered = [
      // Newer sent estimate on same property supersedes c3's older draft ('4')
      { id: 'sent-c3', customer_id: 'c3', customer_phone: '9415553333', address: '500 Bay Rd, Parrish, FL 34219', created_at: '2026-12-16T12:00:00Z', sent_at: '2026-12-16T12:05:00Z', status: 'sent' },
      // Older quote resent later MUST NOT suppress c4's newer follow-up draft ('7')
      { id: 'older-sent-c4', customer_id: 'c4', customer_phone: '9415554444', address: '100 Main St, Bradenton, FL 34211', created_at: '2026-12-14T09:00:00Z', sent_at: '2026-12-17T09:05:00Z', status: 'sent' },
      // Newer quote for a DIFFERENT property MUST NOT suppress c5's draft ('8')
      { id: 'other-prop-c5', customer_id: 'c5', customer_phone: '9415555555', address: '999 Beach Blvd, Sarasota, FL 34231', created_at: '2026-12-16T12:00:00Z', sent_at: '2026-12-16T12:05:00Z', status: 'sent' },
    ];
    const bookedByCustomer = new Map([
      ['c6', [{ customer_id: 'c6', service_address_line1: '300 Pine St', service_address_city: 'Bradenton', service_address_zip: '34211', created_at: '2026-12-17T09:00:00Z' }]],
    ]);

    const out = filterActionableUnsentDrafts(drafts, delivered, now, bookedByCustomer);
    expect(out.map((i) => i.id)).toEqual(['3', '7', '2', '10', '8']);
    expect(out.find((i) => i.id === '3')).toMatchObject({ needsPrice: true });
    expect(out.find((i) => i.id === '10')).toMatchObject({ needsPrice: false });
    expect(out.find((i) => i.id === '9')).toBeUndefined();
  });

  test('raises one deduped daily bell validated through real composeAdminAlert and raiseAdminAlert', async () => {
    notifyAdmin.mockClear();
    const draftRow = {
      id: 'd-old', customer_id: 'c9', customer_name: 'Casey Morgan',
      customer_phone: '9415559999', customer_email: 'casey@example.com',
      service_interest: 'Lawn Care', monthly_total: 0, annual_total: 0, onetime_total: 0,
      created_at: '2026-12-14T12:00:00Z', expires_at: '2026-12-21T12:00:00Z', source: 'field_spot_flag',
    };
    const qDrafts = makeQuery([draftRow]);
    const qDelivered = makeQuery([]);
    const qBooked = makeQuery([]);
    const qOpenKeys = makeQuery([]);
    const conn = jest.fn()
      .mockReturnValueOnce(qDrafts)
      .mockReturnValueOnce(qDelivered)
      .mockReturnValueOnce(qBooked)
      .mockReturnValueOnce(qOpenKeys);
    conn.raw = jest.fn((sql) => sql);

    const res = await runUnsentDraftAgingAlert({ now, conn });
    expect(res).toMatchObject({ count: 1, overdueCount: 1, needsPriceCount: 1, outcome: 'raised' });
    expect(notifyAdmin).toHaveBeenCalledWith(
      'estimate_stuck',
      'Estimates — 1 unsent draft waiting to send',
      expect.stringContaining('needs price'),
      expect.objectContaining({
        dedupeKey: 'unsent-estimate-drafts:2026-12-18',
        link: '/admin/estimates?filter=drafts',
        bell: true,
        metadata: expect.objectContaining({
          area: 'Estimates',
          severity: 'needs-you',
          doneWhen: 'reviewed',
          who: 'person',
        }),
      }),
    );
    expect(() => composeAdminAlert({
      area: 'Estimates', severity: 'needs-you', action: '1 unsent draft waiting to send',
      why: notifyAdmin.mock.calls[0][2], link: '/admin/estimates?filter=drafts',
      subject: { type: 'check', id: 'unsent-estimate-drafts' }, doneWhen: 'reviewed', who: 'person',
    })).not.toThrow();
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
    ['Commercial lead flag (is_commercial=true)', { lead: { service_interest: 'Quarterly Pest Control Service', is_commercial: true, is_residential: false } }],
    ['Non-residential lead flag (is_residential=false)', { lead: { service_interest: 'Recurring Pest Control', is_residential: false } }],
    ['Commercial estimateData payload', { lead: { service_interest: 'Quarterly Pest Control Service' }, estimateData: { propertyType: 'commercial', services: { pest: { frequency: 'quarterly' } } } }],
    ['Inspection cue in transcript_summary', { lead: { service_interest: 'Recurring Pest Control', transcript_summary: 'Caller asked for a free inspection before deciding' } }],
    ['Plural swarmers cue', { lead: { service_interest: 'Recurring Pest Control', transcript_summary: 'Found swarmers around the patio light' } }],
    ['Plural mosquitoes cue', { lead: { service_interest: 'Recurring Pest Control', transcript_summary: 'Heavy mosquitoes in the backyard' } }],
    ['Plural rodents cue', { lead: { service_interest: 'Recurring Pest Control', transcript_summary: 'Hearing rodents above the garage' } }],
    ['Specialty pain_points inside extracted_data', { lead: { service_interest: 'Quarterly Pest Control Service', extracted_data: { pain_points: ['wasp nest under eaves'] } } }],
    ['Inspection / come look request', { lead: { service_interest: 'Recurring Pest Control', notes: 'wants someone to come look first' } }],
    ['Missing / blank service_interest', { lead: { service_interest: '' } }],
    ['Multi-service estimate lineItems', { lead: { service_interest: 'Quarterly Pest Control Service' }, estimateData: { engineResult: { lineItems: [{ service: 'pest_control' }, { service: 'lawn_care' }] } } }],
  ])('gate ON keeps free Waves Assessment for %s', (_label, args) => {
    process.env.GATE_GENERAL_PEST_FIRST_VISIT_TREATS = 'true';
    expect(shouldSuppressGeneralPestConsultation(args)).toBe(false);
  });
});
