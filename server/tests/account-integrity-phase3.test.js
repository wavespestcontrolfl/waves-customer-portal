'use strict';

jest.mock('../models/db', () => {
  const fn = jest.fn();
  fn.fn = { now: jest.fn(() => 'NOW()') };
  fn.raw = jest.fn((sql, bindings) => ({ sql, bindings }));
  fn.transaction = jest.fn();
  return fn;
});

jest.mock('../services/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
}));

const mockNotifyAdmin = jest.fn();
jest.mock('../services/notification-service', () => ({
  notifyAdmin: (...args) => mockNotifyAdmin(...args),
  markAdminDone: jest.fn(async () => 1),
}));

const mockRecordAuditEvent = jest.fn(async () => 'audit-1');
const mockAuditHygieneProposalApply = jest.fn(async () => 'audit-apply-1');
jest.mock('../services/audit-log', () => ({
  recordAuditEvent: (...args) => mockRecordAuditEvent(...args),
  auditHygieneProposalApply: (...args) => mockAuditHygieneProposalApply(...args),
}));

const mockUpsertProposal = jest.fn(async () => ({ inserted: true, id: 'prop-new' }));
jest.mock('../services/data-hygiene/proposal-store', () => ({
  upsertProposal: (...args) => mockUpsertProposal(...args),
  buildIdempotencyKey: (...args) => jest.requireActual('../services/data-hygiene/proposal-store').buildIdempotencyKey(...args),
}));

const mockFindBillingCoveredVisits = jest.fn(async () => new Map());
const mockFindCompletingCardRequestVisitId = jest.fn(async () => null);
const mockFindEstimateScopedCommitment = jest.fn(async () => null);
jest.mock('../routes/admin-schedule', () => ({
  findBillingCoveredVisits: (...args) => mockFindBillingCoveredVisits(...args),
  findCompletingCardRequestVisitId: (...args) => mockFindCompletingCardRequestVisitId(...args),
  findEstimateScopedCommitment: (...args) => mockFindEstimateScopedCommitment(...args),
}));

const mockTryAcquireScheduledInvoiceMintLock = jest.fn(async () => true);
jest.mock('../services/scheduled-invoice-mint', () => ({
  tryAcquireScheduledInvoiceMintLock: (...args) => mockTryAcquireScheduledInvoiceMintLock(...args),
}));

const db = require('../models/db');
const dataHygiene = require('../services/data-hygiene');
const { enrichUnbilledArrivedAlerts, buildCloseoutUrl } = require('../services/not-closed-out');
const { etDateString } = require('../utils/datetime-et');
const tierButton = require('../services/account-integrity-tier-button');
const integrityPhase3 = require('../services/data-hygiene/integrity-phase3');
const adminDataHygiene = require('../routes/admin-data-hygiene');
const { RERING } = require('../services/admin-alert-retention');
const { _private: { KINDS } } = require('../services/admin-alert-buttons');
const NotificationService = require('../services/notification-service');

function makeChain(rows = [], firstRow = undefined) {
  let filteredRows = rows;
  const resolveFirst = () => (firstRow !== undefined ? firstRow : filteredRows[0] || null);
  const chain = {
    join: jest.fn(() => chain),
    leftJoin: jest.fn(() => chain),
    where: jest.fn((arg) => {
      if (arg && typeof arg === 'object' && Object.prototype.hasOwnProperty.call(arg, 'id')) {
        filteredRows = rows.filter((r) => r && String(r.id) === String(arg.id));
      }
      return chain;
    }),
    whereIn: jest.fn(() => chain),
    whereNot: jest.fn(() => chain),
    whereNotIn: jest.fn(() => chain),
    whereNull: jest.fn(() => chain),
    whereNotNull: jest.fn(() => chain),
    whereRaw: jest.fn(() => chain),
    modify: jest.fn((fn) => { fn(chain); return chain; }),
    orderBy: jest.fn(() => chain),
    orderByRaw: jest.fn(() => chain),
    distinct: jest.fn(() => chain),
    pluck: jest.fn(async () => []),
    forShare: jest.fn(() => chain),
    columnInfo: jest.fn(async () => ({
      id: {}, customer_id: {}, scheduled_date: {}, source_action: {}, booking_source: {},
      service_id: {}, service_key_snapshot: {}, service_category_snapshot: {}, idempotency_key: {},
      property_id: {}, service_address_line1: {}, service_address_city: {}, service_address_state: {},
      service_address_zip: {}, lat: {}, lng: {}, zone: {}, annual_prepay_term_id: {},
    })),
    forUpdate: jest.fn(() => chain),
    noWait: jest.fn(() => chain),
    select: jest.fn(async () => filteredRows),
    count: jest.fn(() => chain),
    first: jest.fn(async () => resolveFirst()),
    update: jest.fn(() => ({
      returning: jest.fn(async () => (Array.isArray(filteredRows) && filteredRows.length ? filteredRows : [{ id: 'updated-1' }])),
    })),
  };
  return chain;
}

describe('Account Integrity Phase 3 (Option A rescoped)', () => {
  const prevGate = process.env.GATE_INTEGRITY_PROPOSAL_BUTTONS;

  beforeEach(() => {
    jest.clearAllMocks();
    mockFindBillingCoveredVisits.mockResolvedValue(new Map());
    mockFindCompletingCardRequestVisitId.mockResolvedValue(null);
    mockFindEstimateScopedCommitment.mockResolvedValue(null);
    mockTryAcquireScheduledInvoiceMintLock.mockResolvedValue(true);
    delete process.env.GATE_INTEGRITY_PROPOSAL_BUTTONS;
  });

  afterAll(() => {
    if (prevGate === undefined) delete process.env.GATE_INTEGRITY_PROPOSAL_BUTTONS;
    else process.env.GATE_INTEGRITY_PROPOSAL_BUTTONS = prevGate;
  });

  describe('Part 1: Option A Action Queue unbilled-arrived enrichment', () => {
    it('leaves alerts untouched and runs zero queries while gate is off', async () => {
      const mockDb = jest.fn();
      const input = [{ id: 'a1', type: 'visit_not_closed_out', job_id: 'v1', scheduled_date: '2026-11-28' }];
      const out = await enrichUnbilledArrivedAlerts(input, { database: mockDb });
      expect(out).toEqual(input);
      expect(mockDb).not.toHaveBeenCalled();
    });

    it('attaches unbilled_arrived_amount and closeout_url only for matching non-monthly on-site unbilled visits when gate is on', async () => {
      process.env.GATE_INTEGRITY_PROPOSAL_BUTTONS = 'true';
      const chain = makeChain([
        { id: 'v1', estimated_price: '145.00', scheduled_date: '2026-11-28', billing_mode: 'per_visit', waveguard_tier: null, monthly_rate: 0 },
        { id: 'v3', estimated_price: '95.00', scheduled_date: '2026-11-28', billing_mode: null, waveguard_tier: 'Gold', monthly_rate: 95 },
      ]);
      const mockDb = jest.fn(() => chain);

      const input = [
        { id: 'a1', type: 'visit_not_closed_out', job_id: 'v1', scheduled_date: '2026-11-28' },
        { id: 'a2', type: 'visit_not_closed_out', job_id: 'v2', scheduled_date: '2026-11-28' },
        { id: 'a3', type: 'tech_late', job_id: 'v1', scheduled_date: '2026-11-28' },
        { id: 'a4', type: 'visit_not_closed_out', job_id: 'v3', scheduled_date: '2026-11-28' },
      ];
      const out = await enrichUnbilledArrivedAlerts(input, { database: mockDb });

      expect(out[0]).toMatchObject({
        id: 'a1',
        unbilled_arrived_amount: 145,
        closeout_url: '/admin/dispatch?tab=schedule&date=2026-11-28&completeService=v1',
      });
      expect(out[1].unbilled_arrived_amount).toBeUndefined();
      expect(out[2].unbilled_arrived_amount).toBeUndefined();
      expect(out[3].unbilled_arrived_amount).toBeUndefined();
      expect(buildCloseoutUrl('v1', '2026-11-28')).toBe('/admin/dispatch?tab=schedule&date=2026-11-28&completeService=v1');
      const today = etDateString();
      expect(buildCloseoutUrl('v1', today)).toBe(`/admin/dispatch?tab=schedule&date=${today}&completeService=v1&completeSheet=1`);
      expect(buildCloseoutUrl('v1', null)).toBe('/admin/dispatch?tab=schedule&completeService=v1');

      mockFindBillingCoveredVisits.mockResolvedValueOnce(new Map([['v1', 'covered by first-application invoice']]));
      const coveredOut = await enrichUnbilledArrivedAlerts(
        [{ id: 'a1', type: 'visit_not_closed_out', job_id: 'v1', scheduled_date: '2026-11-28' }],
        { database: mockDb },
      );
      expect(coveredOut[0].unbilled_arrived_amount).toBeUndefined();
      expect(coveredOut[0].closeout_url).toBeUndefined();

      expect(chain.select.mock.calls[0].flat()).toEqual(
        expect.arrayContaining([
          's.window_start',
          's.service_type',
          's.service_id',
          's.service_key_snapshot',
          's.status',
          's.is_recurring',
          's.recurring_pattern',
          's.recurring_parent_id',
          's.property_id',
          's.is_callback',
          's.prepaid_method',
          's.source_estimate_id',
        ]),
      );

      mockFindBillingCoveredVisits.mockRejectedValueOnce(Object.assign(new Error('busy'), {
        statusCode: 409, code: 'VISIT_BUSY_RETRY',
      }));
      const busyInput = [{ id: 'a1', type: 'visit_not_closed_out', job_id: 'v1', scheduled_date: '2026-11-28' }];
      const busyOut = await enrichUnbilledArrivedAlerts(busyInput, { database: mockDb });
      expect(busyOut).toEqual(busyInput);
      expect(busyOut[0].unbilled_arrived_amount).toBeUndefined();
    });

    it('falls back to base alerts in GET /admin/dispatch/alerts if enrichment throws a DB error', async () => {
      process.env.GATE_INTEGRITY_PROPOSAL_BUTTONS = 'true';
      const notClosedOutSvc = require('../services/not-closed-out');
      const alertRow = {
        id: 'a-route-1',
        type: 'visit_not_closed_out',
        severity: 'warn',
        tech_id: 'tech-1',
        tech_name: 'Sam',
        job_id: 'v-route-1',
        customer_first_name: 'Jane',
        customer_last_name: 'Doe',
        address_line1: '100 Main St',
        city: 'Sarasota',
        state: 'FL',
        zip: '34236',
        service_type: 'Pest Control',
        scheduled_date: '2026-12-01',
        window_start: '09:00',
        window_end: '11:00',
        payload: { billed: false },
        created_at: '2026-12-01T15:00:00Z',
        resolved_at: null,
        resolved_by: null,
      };
      db.mockImplementation((table) => {
        if (table === 'dispatch_alerts as a') {
          const chain = makeChain([alertRow], { count: '1' });
          chain.select = jest.fn(() => chain);
          chain.limit = jest.fn(() => chain);
          chain.offset = jest.fn(() => chain);
          chain.then = (resolve, reject) => Promise.resolve([alertRow]).then(resolve, reject);
          return chain;
        }
        return makeChain([]);
      });
      const spy = jest.spyOn(notClosedOutSvc, 'enrichUnbilledArrivedAlerts')
        .mockRejectedValueOnce(new Error('connection reset'));
      try {
        const dispatchRouter = require('../routes/admin-dispatch');
        const layer = dispatchRouter.stack.find((l) => l.route && l.route.path === '/alerts' && l.route.methods.get);
        const handler = layer.route.stack[layer.route.stack.length - 1].handle;
        const json = jest.fn();
        const next = jest.fn();
        await handler({ query: {} }, { json }, next);
        expect(next).not.toHaveBeenCalled();
        expect(json).toHaveBeenCalledWith({
          total: 1,
          alerts: [expect.objectContaining({ id: 'a-route-1', job_id: 'v-route-1' })],
        });
      } finally {
        spy.mockRestore();
      }
    });
  });

  describe('Part 2: Morning Bell tier-badge sync (label-only, max 6/day)', () => {
    it('registers integrity_tier_badge handler and RERING entry', () => {
      expect(typeof KINDS.integrity_tier_badge).toBe('function');
      expect(RERING.some((entry) => entry.prefixes.includes('integrity-tier-badge:'))).toBe(true);
    });

    it('detects residential multi-family tier drift and excludes commercial or inactive accounts', async () => {
      const today = '2026-12-02';
      const drift = tierButton.evaluateCustomerTierDrift(
        { id: 'c1', active: true, waveguard_tier: 'Bronze', property_type: 'residential' },
        [
          { scheduled_date: '2026-12-10', status: 'pending', is_recurring: true, service_key: 'pest_control_quarterly' },
          { scheduled_date: '2026-12-12', status: 'confirmed', is_recurring: true, service_key: 'lawn_care_6week' },
        ],
        today,
      );
      expect(drift).toEqual({
        customerId: 'c1',
        currentTier: 'Bronze',
        targetTier: 'Silver',
        families: ['pest_control', 'lawn_care'],
      });

      const commercial = tierButton.evaluateCustomerTierDrift(
        { id: 'c2', active: true, waveguard_tier: 'commercial', property_type: 'commercial' },
        [{ scheduled_date: '2026-12-10', status: 'pending', is_recurring: true, service_key: 'pest_control_quarterly' }],
        today,
      );
      expect(commercial).toBeNull();

      const churnedCustomer = {
        id: 'c-churn',
        active: true,
        deleted_at: null,
        churned_at: '2026-12-01T00:00:00Z',
        pipeline_stage: 'active_customer',
        waveguard_tier: null,
        property_type: 'residential',
      };
      expect(tierButton.evaluateCustomerTierDrift(
        churnedCustomer,
        [{ scheduled_date: '2026-12-10', status: 'pending', is_recurring: true, service_key: 'pest_control_quarterly' }],
        today,
      )).toBeNull();

      const visibleDb = jest.fn((table) => {
        if (table === 'customers') return makeChain([churnedCustomer]);
        if (table.startsWith('scheduled_services')) {
          return makeChain([{ customer_id: 'c-churn', scheduled_date: '2099-12-10', status: 'pending', is_recurring: true, service_key: 'pest_control_quarterly' }]);
        }
        return makeChain([]);
      });
      const vis = await tierButton.buttonHandler.visibleItems(
        [{ id: 'notif-churn', metadata: { customerId: 'c-churn', expectedFromTier: null, targetTier: 'Bronze' } }],
        { database: visibleDb },
      );
      expect(vis.get('notif-churn')).toEqual(['skip_tier_badge']);
    });

    it('enforces 6/day bell cap and passes customerId/targetTier in metadata', async () => {
      process.env.GATE_INTEGRITY_PROPOSAL_BUTTONS = 'true';
      const customers = [
        { id: 'c1', first_name: 'Sample', last_name: 'One', active: true, waveguard_tier: null, property_type: 'residential' },
        { id: 'c2', first_name: 'Sample', last_name: 'Two', active: true, waveguard_tier: 'Bronze', property_type: 'residential' },
        { id: 'c3', first_name: 'Sample', last_name: 'Three', active: true, waveguard_tier: 'Bronze', property_type: 'residential' },
      ];
      const services = [
        { customer_id: 'c1', scheduled_date: '2099-12-10', status: 'pending', is_recurring: true, service_key: 'pest_control_quarterly' },
        { customer_id: 'c2', scheduled_date: '2099-12-10', status: 'pending', is_recurring: true, service_key: 'pest_control_quarterly' },
        { customer_id: 'c2', scheduled_date: '2099-12-11', status: 'pending', is_recurring: true, service_key: 'lawn_care_6week' },
        { customer_id: 'c3', scheduled_date: '2099-12-10', status: 'pending', is_recurring: true, service_key: 'pest_control_quarterly' },
        { customer_id: 'c3', scheduled_date: '2099-12-11', status: 'pending', is_recurring: true, service_key: 'mosquito_seasonal' },
      ];

      let notifCalls = 0;
      const tierPricingConfig = {
        data: { bronze: { discount: 0 }, silver: { discount: 0 }, gold: { discount: 0.1 }, platinum: { discount: 0.15 } },
      };
      const mockRaw = jest.fn(async () => ({ rows: [] }));
      const mockDb = Object.assign(
        jest.fn((table) => {
          if (table === 'notifications') {
            notifCalls += 1;
            if (notifCalls === 1) return makeChain([], { count: '4' }); // 4 emitted today -> cap allows 2 more
            return makeChain([]);
          }
          if (table === 'pricing_config') return makeChain([], tierPricingConfig);
          if (table === 'customers') return makeChain(customers);
          if (table.startsWith('scheduled_services')) return makeChain(services);
          return makeChain([]);
        }),
        {
          raw: mockRaw,
          transaction: async (cb) => cb(mockDb),
        },
      );
      mockNotifyAdmin.mockResolvedValue({ id: 'bell-1' });

      const result = await tierButton.raiseTierBadgeBells({ database: mockDb, now: new Date('2026-12-02T14:00:00Z') });
      expect(result).toEqual({ raised: 2, emittedToday: 6, cap: 6 });
      expect(mockRaw).toHaveBeenCalledWith(
        'SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?))',
        ['integrity-tier-badge-bells', '2026-12-02'],
      );
      expect(mockNotifyAdmin).toHaveBeenCalledTimes(2);
      const firstOpts = mockNotifyAdmin.mock.calls[0][3];
      expect(firstOpts.trx).toBe(mockDb);
      expect(firstOpts.metadata.customerId).toBe('c1');
      expect(firstOpts.metadata.targetTier).toBe('Bronze');
      expect(firstOpts.metadata.buttons).toBeUndefined();
      const secondOpts = mockNotifyAdmin.mock.calls[1][3];
      expect(secondOpts.trx).toBe(mockDb);
      expect(secondOpts.metadata.customerId).toBe('c2');
      expect(secondOpts.metadata.targetTier).toBe('Silver');
      expect(secondOpts.metadata.buttons.kind).toBe('integrity_tier_badge');
    });

    it('updates ONLY waveguard_tier on zero-discount sync tap and blocks membership or discount changes', async () => {
      process.env.GATE_INTEGRITY_PROPOSAL_BUTTONS = 'true';
      const tierPricingConfig = {
        data: { bronze: { discount: 0 }, silver: { discount: 0 }, gold: { discount: 0.1 }, platinum: { discount: 0.15 } },
      };
      const buildSyncDb = ({ customerRow, svcRows }) => {
        const custUpdate = jest.fn(async () => 1);
        const mockDb = {
          transaction: async (fn) => fn(Object.assign(
            jest.fn((table) => {
              if (table === 'customers') {
                return {
                  where: jest.fn(() => ({
                    forUpdate: jest.fn(() => ({
                      first: jest.fn(async () => customerRow),
                    })),
                    update: custUpdate,
                  })),
                };
              }
              if (table === 'pricing_config') return makeChain([], tierPricingConfig);
              return makeChain(svcRows);
            }),
            { fn: { now: jest.fn(() => 'NOW()') } },
          )),
        };
        return { mockDb, custUpdate };
      };

      const { mockDb, custUpdate } = buildSyncDb({
        customerRow: { id: 'c1', active: true, waveguard_tier: 'Bronze', waveguard_tier_source: 'auto', billing_mode: 'per_visit', property_type: 'residential' },
        svcRows: [
          { customer_id: 'c1', scheduled_date: '2099-12-10', status: 'pending', is_recurring: true, service_key: 'pest_control_quarterly' },
          { customer_id: 'c1', scheduled_date: '2099-12-11', status: 'pending', is_recurring: true, service_key: 'lawn_care_6week' },
        ],
      });

      const res = await tierButton._private.runSyncTierBadgeButton({
        row: { id: 'notif-1', metadata: { customerId: 'c1', expectedFromTier: 'Bronze', targetTier: 'Silver' } },
        technicianId: 'tech-admin',
        claimedVersion: 'v1',
        database: mockDb,
      });

      expect(res.ok).toBe(true);
      expect(custUpdate).toHaveBeenCalledTimes(1);
      const written = custUpdate.mock.calls[0][0];
      expect(written.waveguard_tier).toBe('Silver');
      expect(written.waveguard_tier_source).toBeUndefined();
      expect(written.monthly_rate).toBeUndefined();
      expect(written.estimated_price).toBeUndefined();
      expect(mockRecordAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
        action: 'integrity.tier_badge_sync',
        resource_id: 'c1',
      }));
      expect(NotificationService.markAdminDone).toHaveBeenCalledTimes(1);

      const { mockDb: enrollDb, custUpdate: enrollBlockedUpdate } = buildSyncDb({
        customerRow: {
          id: 'c-enroll',
          active: true,
          waveguard_tier: null,
          waveguard_tier_source: null,
          billing_mode: 'per_visit',
          property_type: 'residential',
        },
        svcRows: [
          { customer_id: 'c-enroll', scheduled_date: '2099-12-10', status: 'pending', is_recurring: true, service_key: 'pest_control_quarterly' },
        ],
      });
      const enrollBlocked = await tierButton._private.runSyncTierBadgeButton({
        row: { id: 'notif-enroll', metadata: { customerId: 'c-enroll', expectedFromTier: null, targetTier: 'Bronze' } },
        technicianId: 'tech-admin',
        claimedVersion: 'v1',
        database: enrollDb,
      });
      expect(enrollBlocked.ok).toBe(false);
      expect(enrollBlocked.code).toBe('tier_discount_would_change');
      expect(enrollBlockedUpdate).not.toHaveBeenCalled();

      const { mockDb: discountDb, custUpdate: blockedDiscountUpdate } = buildSyncDb({
        customerRow: { id: 'c2', active: true, waveguard_tier: 'Bronze', waveguard_tier_source: 'auto', billing_mode: 'per_visit', property_type: 'residential' },
        svcRows: [
          { customer_id: 'c2', scheduled_date: '2099-12-10', status: 'pending', is_recurring: true, service_key: 'pest_control_quarterly' },
          { customer_id: 'c2', scheduled_date: '2099-12-11', status: 'pending', is_recurring: true, service_key: 'lawn_care_6week' },
          { customer_id: 'c2', scheduled_date: '2099-12-12', status: 'pending', is_recurring: true, service_key: 'mosquito_seasonal' },
        ],
      });
      const discountBlocked = await tierButton._private.runSyncTierBadgeButton({
        row: { id: 'notif-discount', metadata: { customerId: 'c2', expectedFromTier: 'Bronze', targetTier: 'Gold' } },
        technicianId: 'tech-admin',
        claimedVersion: 'v1',
        database: discountDb,
      });
      expect(discountBlocked.ok).toBe(false);
      expect(discountBlocked.code).toBe('tier_discount_would_change');
      expect(blockedDiscountUpdate).not.toHaveBeenCalled();

      const billingLaneDrift = tierButton.evaluateCustomerTierDrift(
        { id: 'c3', active: true, waveguard_tier: null, billing_mode: null, monthly_rate: 95, property_type: 'residential' },
        [{ scheduled_date: '2099-12-10', status: 'pending', is_recurring: true, service_key: 'pest_control_quarterly' }],
        '2026-12-02',
      );
      expect(billingLaneDrift).toBeNull();

      const { mockDb: laneGuardDb, custUpdate: blockedUpdate } = buildSyncDb({
        customerRow: { id: 'c3', active: true, waveguard_tier: null, billing_mode: null, monthly_rate: 95, property_type: 'residential' },
        svcRows: [
          { customer_id: 'c3', scheduled_date: '2099-12-10', status: 'pending', is_recurring: true, service_key: 'pest_control_quarterly' },
        ],
      });
      const laneRes = await tierButton._private.runSyncTierBadgeButton({
        row: { id: 'notif-2', metadata: { customerId: 'c3', expectedFromTier: null, targetTier: 'Bronze' } },
        technicianId: 'tech-admin',
        claimedVersion: 'v1',
        database: laneGuardDb,
      });
      expect(laneRes.ok).toBe(false);
      expect(blockedUpdate).not.toHaveBeenCalled();
    });
  });

  describe('Part 3: Base-price fix (fee stripping, no division, NOWAIT + invoice guard)', () => {
    it('strips $99 setup fee and 2.9% card surcharge without division and rejects list-only/ambiguous/discounted proofs', () => {
      expect(integrityPhase3.extractProvenBasePrice({
        estimateItems: [
          { service: 'waveguard_setup', name: 'WaveGuard Setup Fee', price: 99 },
          { service: 'pest_control_quarterly', name: 'Quarterly Pest Control', perVisit: 95 },
        ],
        serviceKey: 'pest_control_quarterly',
        serviceType: 'Pest Control',
      })).toBeNull();

      expect(integrityPhase3.extractProvenBasePrice({
        estimateItems: [
          { service: 'pest_control_quarterly', name: 'Quarterly Pest Control', perApp: 95 },
        ],
        serviceKey: 'pest_control_quarterly',
        serviceType: 'Pest Control',
        recurringPattern: 'quarterly',
      })).toBeNull();

      const est = integrityPhase3.extractProvenBasePrice({
        estimateItems: [
          { service: 'waveguard_setup', name: 'WaveGuard Setup Fee', price: 99 },
          { service: 'pest_control_quarterly', name: 'Quarterly Pest Control', perApp: 95, perApplicationPrice: 80.75 },
        ],
        serviceKey: 'pest_control_quarterly',
        serviceType: 'Pest Control',
        recurringPattern: 'quarterly',
      });
      expect(est).toEqual({
        amount: 80.75,
        proof_source: 'accepted_estimate',
        stripped_setup_fee: true,
        stripped_card_fee: false,
      });

      const inv = integrityPhase3.extractProvenBasePrice({
        invoiceLineItems: [
          { description: 'Quarterly Pest Control', amount: 95 },
          { description: 'WaveGuard Setup Fee', amount: 99 },
          { description: 'Credit card processing fee (2.9%)', amount: 5.63 },
        ],
        serviceKey: 'pest_control_quarterly',
        serviceType: 'Pest Control',
      });
      expect(inv).toEqual({
        amount: 95,
        proof_source: 'prior_paid_invoice',
        stripped_setup_fee: true,
        stripped_card_fee: true,
      });

      const ambiguous = integrityPhase3.extractProvenBasePrice({
        invoiceLineItems: [
          { description: 'General Service', amount: 95 },
          { description: 'Extra Yard Item', amount: 45 },
        ],
        serviceKey: 'pest_control_quarterly',
        serviceType: 'Pest Control',
      });
      expect(ambiguous).toBeNull();

      const mismatchedFamily = integrityPhase3.extractProvenBasePrice({
        invoiceLineItems: [{ description: 'Lawn Care Program', amount: 140 }],
        serviceKey: 'pest_control_quarterly',
        serviceType: 'Pest Control',
      });
      expect(mismatchedFamily).toBeNull();

      const multiUnit = integrityPhase3.extractProvenBasePrice({
        invoiceLineItems: [{ description: 'Quarterly Pest Control', quantity: 2, unitPrice: 95, amount: 190 }],
        serviceKey: 'pest_control_quarterly',
        serviceType: 'Pest Control',
        recurringPattern: 'quarterly',
      });
      expect(multiUnit).toBeNull();

      const wrongCadence = integrityPhase3.extractProvenBasePrice({
        invoiceLineItems: [{ description: 'Monthly Pest Control', amount: 49 }],
        serviceKey: 'pest_control_quarterly',
        serviceType: 'Pest Control',
        recurringPattern: 'quarterly',
      });
      expect(wrongCadence).toBeNull();

      const biMonthlyVsMonthly = integrityPhase3.extractProvenBasePrice({
        invoiceLineItems: [{ description: 'Pest Control', amount: 49 }],
        serviceKey: 'pest_control_bimonthly',
        serviceType: 'Bi-Monthly Pest Control Service',
        recurringPattern: 'bimonthly',
        invoiceSourceContext: { serviceType: 'Pest Control', recurringPattern: 'monthly' },
      });
      expect(biMonthlyVsMonthly).toBeNull();

      const biMonthlyDirect = integrityPhase3.extractProvenBasePrice({
        invoiceLineItems: [{ description: 'Bi-Monthly Pest Control Service', amount: 65 }],
        serviceKey: 'pest_control_monthly',
        serviceType: 'Pest Control',
        recurringPattern: 'monthly',
      });
      expect(biMonthlyDirect).toBeNull();

      const discountedInvoice = integrityPhase3.extractProvenBasePrice({
        invoiceLineItems: [
          { description: 'Quarterly Pest Control', amount: 100 },
          { type: 'discount', description: 'Loyalty discount', amount: -15 },
        ],
        serviceKey: 'pest_control_quarterly',
        serviceType: 'Pest Control',
        recurringPattern: 'quarterly',
      });
      expect(discountedInvoice).toBeNull();

      const invoiceHeaderDiscount = integrityPhase3.extractProvenBasePrice({
        invoiceLineItems: [{ description: 'Quarterly Pest Control', amount: 100 }],
        serviceKey: 'pest_control_quarterly',
        serviceType: 'Pest Control',
        recurringPattern: 'quarterly',
        invoiceMeta: { discountAmount: 15, subtotal: 100, total: 85 },
      });
      expect(invoiceHeaderDiscount).toBeNull();

      const monthlyVsSemiannual = integrityPhase3.extractProvenBasePrice({
        invoiceLineItems: [{ description: 'Pest Control 12x', amount: 49 }],
        serviceKey: 'pest_control_semiannual',
        serviceType: 'Pest Control',
        recurringPattern: 'semiannual',
      });
      expect(monthlyVsSemiannual).toBeNull();

      const semiannualVsMonthly = integrityPhase3.extractProvenBasePrice({
        invoiceLineItems: [{ description: 'Pest Control 2x', amount: 145 }],
        serviceKey: 'pest_control_monthly',
        serviceType: 'Pest Control',
        recurringPattern: 'monthly',
      });
      expect(semiannualVsMonthly).toBeNull();

      const monthlyExact = integrityPhase3.extractProvenBasePrice({
        invoiceLineItems: [{ description: 'Pest Control 12x', amount: 49 }],
        serviceKey: 'pest_control_monthly',
        serviceType: 'Pest Control',
        recurringPattern: 'monthly',
      });
      expect(monthlyExact).toEqual({
        amount: 49,
        proof_source: 'prior_paid_invoice',
        stripped_setup_fee: false,
        stripped_card_fee: false,
      });

      const conflictingSourceKey = integrityPhase3.extractProvenBasePrice({
        invoiceLineItems: [{ description: 'Monthly Rodent Service', amount: 120 }],
        serviceKey: 'rodent_bait_monthly',
        serviceType: 'Rodent Service',
        recurringPattern: 'monthly',
        invoiceSourceContext: {
          serviceKey: 'rodent_trapping_monthly',
          serviceType: 'Rodent Service',
          recurringPattern: 'monthly',
        },
      });
      expect(conflictingSourceKey).toBeNull();

      const partialPlusMultiUnit = integrityPhase3.extractProvenBasePrice({
        invoiceLineItems: [
          { description: 'Quarterly Pest Control', quantity: 2, unitPrice: 95, amount: 190 },
          { description: 'Quarterly Pest Control', amount: 45 },
        ],
        serviceKey: 'pest_control_quarterly',
        serviceType: 'Pest Control',
        recurringPattern: 'quarterly',
      });
      expect(partialPlusMultiUnit).toBeNull();

      const zeroAmountMismatch = integrityPhase3.extractProvenBasePrice({
        invoiceLineItems: [
          { description: 'Quarterly Pest Control', quantity: 1, unitPrice: 95, amount: 0 },
        ],
        serviceKey: 'pest_control_quarterly',
        serviceType: 'Pest Control',
        recurringPattern: 'quarterly',
      });
      expect(zeroAmountMismatch).toBeNull();

      const rodentDescriptionOnly = integrityPhase3.extractProvenBasePrice({
        invoiceLineItems: [{ description: 'Monthly Rodent Service', amount: 120 }],
        serviceKey: 'rodent_bait_monthly',
        serviceType: 'Rodent Bait',
        recurringPattern: 'monthly',
      });
      expect(rodentDescriptionOnly).toBeNull();

      const rodentWithSourceKey = integrityPhase3.extractProvenBasePrice({
        invoiceLineItems: [{ description: 'Monthly Rodent Service', amount: 120 }],
        serviceKey: 'rodent_bait_monthly',
        serviceType: 'Rodent Bait',
        recurringPattern: 'monthly',
        invoiceSourceContext: {
          serviceKey: 'rodent_bait_monthly',
          serviceType: 'Rodent Bait',
          recurringPattern: 'monthly',
        },
      });
      expect(rodentWithSourceKey).toEqual({
        amount: 120,
        proof_source: 'prior_paid_invoice',
        stripped_setup_fee: false,
        stripped_card_fee: false,
      });

      const bundledAddonMosquito = integrityPhase3.extractProvenBasePrice({
        invoiceLineItems: [
          { description: 'Quarterly Pest Control', amount: 95 },
          { type: 'addon', description: 'Seasonal Mosquito Control', amount: 75 },
        ],
        serviceKey: 'mosquito_seasonal',
        serviceType: 'Mosquito Control',
        recurringPattern: 'seasonal_feb_oct',
      });
      expect(bundledAddonMosquito).toBeNull();

      const bundledAddonPest = integrityPhase3.extractProvenBasePrice({
        invoiceLineItems: [
          { description: 'Quarterly Pest Control', amount: 95 },
          { type: 'addon', description: 'Seasonal Mosquito Control', amount: 75 },
        ],
        serviceKey: 'pest_control_quarterly',
        serviceType: 'Pest Control',
        recurringPattern: 'quarterly',
      });
      expect(bundledAddonPest).toBeNull();

      const standaloneAddonInvoice = integrityPhase3.extractProvenBasePrice({
        invoiceLineItems: [
          { type: 'addon', is_addon: true, description: 'Seasonal Mosquito Control', amount: 75 },
        ],
        serviceKey: 'mosquito_seasonal',
        serviceType: 'Mosquito Control',
        recurringPattern: 'seasonal_feb_oct',
      });
      expect(standaloneAddonInvoice).toBeNull();

      const mismatchedSourceVisitFamily = integrityPhase3.extractProvenBasePrice({
        invoiceLineItems: [{ description: 'Seasonal Mosquito Control', amount: 75 }],
        serviceKey: 'mosquito_seasonal',
        serviceType: 'Mosquito Control',
        recurringPattern: 'seasonal_feb_oct',
        invoiceSourceContext: {
          serviceKey: 'pest_control_quarterly',
          serviceType: 'Pest Control',
          recurringPattern: 'quarterly',
        },
      });
      expect(mismatchedSourceVisitFamily).toBeNull();

      const { buildIdempotencyKey: realBuildKey } = jest.requireActual('../services/data-hygiene/proposal-store');
      const keyNullBefore = realBuildKey({
        rule_id: integrityPhase3.RULE_PRICE_FIX,
        rule_version: 'v1',
        resource_type: 'scheduled_service',
        resource_id: 'v1',
        scope_type: 'customer',
        scope_id: 'c1',
        field: 'estimated_price',
        current_value: null,
        proposed_value: 95,
        source: 'cross-record-backfill',
        evidence: { evidence_source_type: 'accepted_estimate', evidence_source_id: 'est-1' },
      });
      const keyChangedBefore = realBuildKey({
        rule_id: integrityPhase3.RULE_PRICE_FIX,
        rule_version: 'v1',
        resource_type: 'scheduled_service',
        resource_id: 'v1',
        scope_type: 'customer',
        scope_id: 'c1',
        field: 'estimated_price',
        current_value: 50,
        proposed_value: 95,
        source: 'cross-record-backfill',
        evidence: { evidence_source_type: 'accepted_estimate', evidence_source_id: 'est-1' },
      });
      expect(keyNullBefore).not.toBe(keyChangedBefore);
    });

    it('uses canonical accepted net pricing from estimates, rejects invoice-level discounts on scan/apply, and previews dryRun without writes', async () => {
      process.env.GATE_INTEGRITY_PROPOSAL_BUTTONS = 'true';
      const catalog = [
        {
          id: 'svc-1',
          service_key: 'pest_control_quarterly',
          name: 'Quarterly Pest Control',
          short_name: 'Quarterly Pest',
          category: 'pest_control',
          billing_type: 'recurring',
          frequency: 'quarterly',
          visits_per_year: 4,
          default_duration_minutes: 45,
        },
      ];
      const discountedEstimate = {
        id: 'est-disc-1',
        customer_id: 'c1',
        property_id: 'prop-1',
        status: 'accepted',
        waveguard_tier: 'Silver',
        annual_total: 323,
        monthly_total: 0,
        onetime_total: 0,
        estimate_data: {
          result: {
            recurring: {
              services: [
                {
                  service: 'pest_control_quarterly',
                  name: 'Quarterly Pest Control',
                  visitsPerYear: 4,
                  perApp: 95,
                  annualBeforeDiscount: 380,
                  annualAfterDiscount: 323,
                  frequency: 'quarterly',
                },
              ],
            },
          },
        },
      };
      const ambiguousEstimate = {
        id: 'est-ambig-1',
        customer_id: 'c2',
        property_id: 'prop-2',
        waveguard_tier: 'Silver',
        estimate_data: {
          result: {
            recurring: {
              discount: 57,
              services: [
                {
                  service: 'pest_control_quarterly',
                  name: 'Quarterly Pest Control',
                  visitsPerYear: 4,
                  perTreatment: 95,
                  frequency: 'quarterly',
                },
              ],
            },
          },
        },
      };
      const discountedPaidInv = {
        id: 'inv-disc-1',
        customer_id: 'c2',
        property_id: 'prop-2',
        discount_amount: 15,
        subtotal: 100,
        total: 85,
        line_items: [{ description: 'Quarterly Pest Control', amount: 100 }],
      };
      const visit1 = {
        id: 'v1',
        customer_id: 'c1',
        property_id: 'prop-1',
        service_id: 'svc-1',
        service_key: 'pest_control_quarterly',
        service_key_snapshot: 'pest_control_quarterly',
        service_type: 'Pest Control',
        source_estimate_id: 'est-disc-1',
        is_recurring: true,
        recurring_pattern: 'quarterly',
        scheduled_date: '2099-12-15',
        status: 'pending',
        estimated_price: null,
        billing_mode: 'per_visit',
      };
      const visit2 = {
        ...visit1,
        id: 'v2',
        customer_id: 'c2',
        property_id: 'prop-2',
        source_estimate_id: 'est-ambig-1',
      };

      const cTierVisit = {
        customer_id: 'c-tier',
        scheduled_date: '2099-12-15',
        status: 'pending',
        is_recurring: true,
        service_key: 'pest_control_quarterly',
        estimated_price: 95,
      };
      const buildScanDb = () => jest.fn((table) => {
        if (table === 'scheduled_services as s') return makeChain([visit1, visit2, cTierVisit]);
        if (table === 'estimates') return makeChain([discountedEstimate, ambiguousEstimate]);
        if (table === 'invoices as pi') return makeChain([discountedPaidInv]);
        if (table === 'customer_properties') return makeChain([{ id: 'prop-1', customer_id: 'c1' }, { id: 'prop-2', customer_id: 'c2' }]);
        if (table === 'services') return makeChain(catalog);
        if (table === 'customers') {
          return makeChain([{ id: 'c-tier', first_name: 'Bell', last_name: 'One', active: true, waveguard_tier: null, billing_mode: 'per_visit', property_type: 'residential' }]);
        }
        if (table.startsWith('scheduled_services')) return makeChain([cTierVisit]);
        if (table === 'pricing_config') return makeChain([{ config_value: { Bronze: 0, Silver: 10, Gold: 15, Platinum: 20 } }]);
        if (table === 'notifications') {
          const chain = makeChain([]);
          chain.first = jest.fn(async () => ({ count: 0 }));
          return chain;
        }
        return makeChain([]);
      });

      const dryRes = await integrityPhase3.runIntegrityPhase3Scan({
        dryRun: true,
        database: buildScanDb(),
        now: new Date('2026-12-02T14:00:00Z'),
      });
      expect(dryRes).toMatchObject({
        dry_run: true,
        scanned: 3,
        would_create: 1,
        tier_bells: expect.objectContaining({ raised: 0, wouldRaise: 1, dryRun: true }),
      });
      expect(mockUpsertProposal).not.toHaveBeenCalled();
      expect(mockNotifyAdmin).not.toHaveBeenCalled();

      const liveScan = await integrityPhase3.scanBasePriceFixProposals({
        runId: 'run-live',
        database: buildScanDb(),
        now: new Date('2026-12-02T14:00:00Z'),
      });
      expect(liveScan.created).toBe(1);
      expect(mockUpsertProposal).toHaveBeenCalledTimes(1);
      expect(mockUpsertProposal).toHaveBeenCalledWith(
        expect.objectContaining({
          resource_id: 'v1',
          proposed_value: 80.75,
          evidence: expect.objectContaining({ proof_source: 'accepted_estimate', proof_id: 'est-disc-1' }),
        }),
        expect.any(Object),
      );

      const discInvTrx = Object.assign(
        jest.fn((table) => {
          if (table === 'scheduled_services') {
            return {
              where: jest.fn(() => ({
                forUpdate: jest.fn(() => ({
                  noWait: jest.fn(() => ({ first: jest.fn(async () => ({ ...visit2, source_estimate_id: null })) })),
                })),
              })),
            };
          }
          if (table === 'customers') return makeChain([], { id: 'c2', active: true, deleted_at: null, churned_at: null, billing_mode: 'per_visit' });
          if (table === 'invoices as inv') return makeChain([], null);
          if (table === 'scheduled_service_addons') return makeChain([], null);
          if (table === 'invoices as pi') return makeChain([discountedPaidInv]);
          if (table === 'estimates') return makeChain([]);
          if (table === 'customer_properties') return makeChain([{ id: 'prop-2', customer_id: 'c2' }]);
          if (table === 'services') return makeChain(catalog);
          if (table === 'data_hygiene_proposals') return makeChain([{ id: 'p-disc-inv', status: 'stale' }]);
          return makeChain([]);
        }),
        { fn: { now: jest.fn(() => 'NOW()') }, transaction: async (cb) => cb(discInvTrx) },
      );

      const discInvApply = await integrityPhase3.applyIntegrityPriceFixProposal({
        trx: discInvTrx,
        proposal: {
          id: 'p-disc-inv',
          rule_id: integrityPhase3.RULE_PRICE_FIX,
          resource_id: 'v2',
          scope_id: 'c2',
          current_value: null,
          proposed_value: 100,
          evidence: { proof_source: 'prior_paid_invoice', proof_id: 'inv-disc-1', property_id: 'prop-2' },
        },
        reviewerId: 'admin-1',
        now: new Date('2026-12-02T14:00:00Z'),
      });
      expect(discInvApply.outcome).toBe('stale');

      const buildEstApplyTrx = ({ visit, estimates }) => {
        const trx = Object.assign(
          jest.fn((table) => {
            if (table === 'scheduled_services') {
              return {
                where: jest.fn(() => ({
                  forUpdate: jest.fn(() => ({
                    noWait: jest.fn(() => ({ first: jest.fn(async () => visit) })),
                  })),
                  update: jest.fn(async () => 1),
                })),
              };
            }
            if (table === 'customers') return makeChain([], { id: visit.customer_id, active: true, deleted_at: null, churned_at: null, billing_mode: 'per_visit' });
            if (table === 'invoices as inv' || table === 'scheduled_service_addons') return makeChain([], null);
            if (table === 'invoices as pi') return makeChain([]);
            if (table === 'estimates') return makeChain(estimates);
            if (table === 'customer_properties') return makeChain([{ id: visit.property_id, customer_id: visit.customer_id }]);
            if (table === 'services') return makeChain(catalog);
            if (table === 'data_hygiene_proposals') return makeChain([{ id: 'p-est', status: 'done' }]);
            return makeChain([]);
          }),
          { fn: { now: jest.fn(() => 'NOW()') }, transaction: async (cb) => cb(trx) },
        );
        return trx;
      };

      const estListRejected = await integrityPhase3.applyIntegrityPriceFixProposal({
        trx: buildEstApplyTrx({ visit: visit1, estimates: [discountedEstimate] }),
        proposal: {
          id: 'p-est-list',
          rule_id: integrityPhase3.RULE_PRICE_FIX,
          resource_id: 'v1',
          scope_id: 'c1',
          current_value: null,
          proposed_value: 95,
          evidence: { proof_source: 'accepted_estimate', proof_id: 'est-disc-1', property_id: 'prop-1' },
        },
        reviewerId: 'admin-1',
        now: new Date('2026-12-02T14:00:00Z'),
      });
      expect(estListRejected.outcome).toBe('stale');

      const estNetAccepted = await integrityPhase3.applyIntegrityPriceFixProposal({
        trx: buildEstApplyTrx({ visit: visit1, estimates: [discountedEstimate] }),
        proposal: {
          id: 'p-est-net',
          rule_id: integrityPhase3.RULE_PRICE_FIX,
          resource_id: 'v1',
          scope_id: 'c1',
          current_value: null,
          proposed_value: 80.75,
          evidence: { proof_source: 'accepted_estimate', proof_id: 'est-disc-1', property_id: 'prop-1' },
        },
        reviewerId: 'admin-1',
        now: new Date('2026-12-02T14:00:00Z'),
      });
      expect(estNetAccepted.outcome).toBe('applied');

      const zeroLinkedEstimate = {
        id: 'est-zero-1',
        customer_id: 'c3',
        property_id: 'prop-3',
        waveguard_tier: 'Bronze',
        estimate_data: {
          result: {
            recurring: {
              services: [
                {
                  service: 'pest_control_quarterly',
                  name: 'Quarterly Pest Control',
                  visitsPerYear: 4,
                  perApp: 95,
                  manualFinalAnnual: 0,
                  priceAfterDiscount: 0,
                  frequency: 'quarterly',
                },
              ],
            },
          },
        },
      };
      const olderPositiveInv = {
        id: 'inv-old-95',
        customer_id: 'c3',
        property_id: 'prop-3',
        discount_amount: 0,
        subtotal: 95,
        total: 95,
        line_items: [{ description: 'Quarterly Pest Control', amount: 95 }],
      };
      const zeroVisit = {
        ...visit1,
        id: 'v-zero-linked',
        customer_id: 'c3',
        property_id: 'prop-3',
        source_estimate_id: 'est-zero-1',
      };
      const zeroScanDb = jest.fn((table) => {
        if (table === 'scheduled_services as s') return makeChain([zeroVisit]);
        if (table === 'estimates') return makeChain([zeroLinkedEstimate]);
        if (table === 'invoices as pi') return makeChain([olderPositiveInv]);
        if (table === 'customer_properties') return makeChain([{ id: 'prop-3', customer_id: 'c3' }]);
        if (table === 'services') return makeChain(catalog);
        return makeChain([]);
      });
      const zeroScanRes = await integrityPhase3.scanBasePriceFixProposals({
        runId: 'run-zero',
        database: zeroScanDb,
        now: new Date('2026-12-02T14:00:00Z'),
      });
      expect(zeroScanRes.created).toBe(0);

      const zeroApplyTrx = Object.assign(
        jest.fn((table) => {
          if (table === 'scheduled_services') {
            return {
              where: jest.fn(() => ({
                forUpdate: jest.fn(() => ({
                  noWait: jest.fn(() => ({ first: jest.fn(async () => zeroVisit) })),
                })),
              })),
            };
          }
          if (table === 'customers') return makeChain([], { id: 'c3', active: true, deleted_at: null, churned_at: null, billing_mode: 'per_visit' });
          if (table === 'invoices as inv' || table === 'scheduled_service_addons') return makeChain([], null);
          if (table === 'invoices as pi') return makeChain([olderPositiveInv]);
          if (table === 'estimates') return makeChain([zeroLinkedEstimate]);
          if (table === 'customer_properties') return makeChain([{ id: 'prop-3', customer_id: 'c3' }]);
          if (table === 'services') return makeChain(catalog);
          if (table === 'data_hygiene_proposals') return makeChain([{ id: 'p-zero-stale', status: 'stale' }]);
          return makeChain([]);
        }),
        { fn: { now: jest.fn(() => 'NOW()') }, transaction: async (cb) => cb(zeroApplyTrx) },
      );
      const zeroApplyRes = await integrityPhase3.applyIntegrityPriceFixProposal({
        trx: zeroApplyTrx,
        proposal: {
          id: 'p-zero-stale',
          rule_id: integrityPhase3.RULE_PRICE_FIX,
          resource_id: 'v-zero-linked',
          scope_id: 'c3',
          current_value: null,
          proposed_value: 95,
          evidence: { proof_source: 'prior_paid_invoice', proof_id: 'inv-old-95', property_id: 'prop-3' },
        },
        reviewerId: 'admin-1',
        now: new Date('2026-12-02T14:00:00Z'),
      });
      expect(zeroApplyRes.outcome).toBe('stale');

      const parentRow = {
        id: 'parent-1',
        customer_id: 'c4',
        property_id: 'prop-4',
        service_id: 'svc-1',
        service_key_snapshot: 'pest_control_quarterly',
        source_estimate_id: 'est-old',
      };
      const childVisit = {
        ...visit1,
        id: 'v-child',
        customer_id: 'c4',
        property_id: 'prop-4',
        recurring_parent_id: 'parent-1',
        source_estimate_id: null,
      };
      const estNew = {
        id: 'est-new',
        customer_id: 'c4',
        property_id: 'prop-4',
        status: 'accepted',
        estimate_data: {
          result: {
            recurring: {
              services: [{
                service: 'pest_control_quarterly',
                name: 'Quarterly Pest Control',
                visitsPerYear: 4,
                perApp: 120,
                annualBeforeDiscount: 480,
                annualAfterDiscount: 480,
                frequency: 'quarterly',
              }],
            },
          },
        },
      };
      const estOld = {
        id: 'est-old',
        customer_id: 'c4',
        property_id: 'prop-4',
        status: 'accepted',
        estimate_data: {
          result: {
            recurring: {
              services: [{
                service: 'pest_control_quarterly',
                name: 'Quarterly Pest Control',
                visitsPerYear: 4,
                perApp: 85,
                annualBeforeDiscount: 340,
                annualAfterDiscount: 340,
                frequency: 'quarterly',
              }],
            },
          },
        },
      };
      mockUpsertProposal.mockClear();
      const parentScanDb = jest.fn((table) => {
        if (table === 'scheduled_services as s') return makeChain([childVisit]);
        if (table === 'scheduled_services' || table === 'scheduled_services as sp') return makeChain([parentRow]);
        if (table === 'estimates') return makeChain([estNew, estOld]);
        if (table === 'customer_properties') return makeChain([{ id: 'prop-4', customer_id: 'c4' }]);
        if (table === 'services') return makeChain(catalog);
        return makeChain([]);
      });
      const parentScan = await integrityPhase3.scanBasePriceFixProposals({
        runId: 'run-parent',
        database: parentScanDb,
        now: new Date('2026-12-02T14:00:00Z'),
      });
      expect(parentScan.created).toBe(1);
      expect(mockUpsertProposal).toHaveBeenCalledWith(
        expect.objectContaining({ resource_id: 'v-child', proposed_value: 85 }),
        expect.any(Object),
      );

      const buildChildApplyTrx = () => {
        const trx = Object.assign(
          jest.fn((table) => {
            if (table === 'scheduled_services') {
              return {
                where: jest.fn((cond) => {
                  const matchedRow = cond?.id === 'parent-1' ? parentRow : childVisit;
                  return {
                    forUpdate: jest.fn(() => ({
                      noWait: jest.fn(() => ({ first: jest.fn(async () => matchedRow) })),
                    })),
                    forShare: jest.fn(() => ({
                      noWait: jest.fn(() => ({ first: jest.fn(async () => matchedRow) })),
                    })),
                    first: jest.fn(async () => matchedRow),
                    update: jest.fn(async () => 1),
                  };
                }),
              };
            }
            if (table === 'customers') return makeChain([], { id: 'c4', active: true, deleted_at: null, churned_at: null, billing_mode: 'per_visit' });
            if (table === 'invoices as inv' || table === 'scheduled_service_addons' || table === 'invoices as pi') return makeChain([], null);
            if (table === 'estimates') return makeChain([estNew, estOld]);
            if (table === 'customer_properties') return makeChain([{ id: 'prop-4', customer_id: 'c4' }]);
            if (table === 'services') return makeChain(catalog);
            if (table === 'data_hygiene_proposals') return makeChain([{ id: 'p-child', status: 'done' }]);
            return makeChain([]);
          }),
          { fn: { now: jest.fn(() => 'NOW()') }, transaction: async (cb) => cb(trx) },
        );
        return trx;
      };
      const childNewerRejected = await integrityPhase3.applyIntegrityPriceFixProposal({
        trx: buildChildApplyTrx(),
        proposal: {
          id: 'p-child-new',
          rule_id: integrityPhase3.RULE_PRICE_FIX,
          resource_id: 'v-child',
          scope_id: 'c4',
          current_value: null,
          proposed_value: 120,
          evidence: { proof_source: 'accepted_estimate', proof_id: 'est-new', property_id: 'prop-4' },
        },
        reviewerId: 'admin-1',
        now: new Date('2026-12-02T14:00:00Z'),
      });
      expect(childNewerRejected.outcome).toBe('stale');

      const childOldAccepted = await integrityPhase3.applyIntegrityPriceFixProposal({
        trx: buildChildApplyTrx(),
        proposal: {
          id: 'p-child-old',
          rule_id: integrityPhase3.RULE_PRICE_FIX,
          resource_id: 'v-child',
          scope_id: 'c4',
          current_value: null,
          proposed_value: 85,
          evidence: { proof_source: 'accepted_estimate', proof_id: 'est-old', property_id: 'prop-4' },
        },
        reviewerId: 'admin-1',
        now: new Date('2026-12-02T14:00:00Z'),
      });
      expect(childOldAccepted.outcome).toBe('applied');

      const addrMismatchVisit = {
        ...visit1,
        id: 'v-addr',
        customer_id: 'c5',
        property_id: 'prop-5',
        source_estimate_id: 'est-other-addr',
        service_address_line1: '100 Main St',
        service_address_city: 'Sarasota',
        service_address_zip: '34236',
      };
      const estOtherAddr = {
        id: 'est-other-addr',
        customer_id: 'c5',
        property_id: null,
        address: '999 Other Rd, Bradenton, FL 34205',
        estimate_data: {
          result: {
            recurring: {
              services: [{
                service: 'pest_control_quarterly',
                name: 'Quarterly Pest Control',
                visitsPerYear: 4,
                perApp: 95,
                annualBeforeDiscount: 380,
                annualAfterDiscount: 380,
                frequency: 'quarterly',
              }],
            },
          },
        },
      };
      const addrScanDb = jest.fn((table) => {
        if (table === 'scheduled_services as s') return makeChain([addrMismatchVisit]);
        if (table === 'estimates') return makeChain([estOtherAddr]);
        if (table === 'customer_properties') return makeChain([{ id: 'prop-5', customer_id: 'c5' }]);
        if (table === 'services') return makeChain(catalog);
        return makeChain([]);
      });
      const addrScan = await integrityPhase3.scanBasePriceFixProposals({
        runId: 'run-addr',
        database: addrScanDb,
        now: new Date('2026-12-02T14:00:00Z'),
      });
      expect(addrScan.created).toBe(0);

      const addrApplyTrx = Object.assign(
        jest.fn((table) => {
          if (table === 'scheduled_services') {
            return {
              where: jest.fn(() => ({
                forUpdate: jest.fn(() => ({
                  noWait: jest.fn(() => ({ first: jest.fn(async () => addrMismatchVisit) })),
                })),
              })),
            };
          }
          if (table === 'customers') return makeChain([], { id: 'c5', active: true, deleted_at: null, churned_at: null, billing_mode: 'per_visit' });
          if (table === 'invoices as inv' || table === 'scheduled_service_addons' || table === 'invoices as pi') return makeChain([], null);
          if (table === 'estimates') return makeChain([estOtherAddr]);
          if (table === 'customer_properties') return makeChain([{ id: 'prop-5', customer_id: 'c5' }]);
          if (table === 'services') return makeChain(catalog);
          if (table === 'data_hygiene_proposals') return makeChain([{ id: 'p-addr', status: 'stale' }]);
          return makeChain([]);
        }),
        { fn: { now: jest.fn(() => 'NOW()') }, transaction: async (cb) => cb(addrApplyTrx) },
      );
      const addrApplyRes = await integrityPhase3.applyIntegrityPriceFixProposal({
        trx: addrApplyTrx,
        proposal: {
          id: 'p-addr',
          rule_id: integrityPhase3.RULE_PRICE_FIX,
          resource_id: 'v-addr',
          scope_id: 'c5',
          current_value: null,
          proposed_value: 95,
          evidence: { proof_source: 'accepted_estimate', proof_id: 'est-other-addr', property_id: 'prop-5' },
        },
        reviewerId: 'admin-1',
        now: new Date('2026-12-02T14:00:00Z'),
      });
      expect(addrApplyRes.outcome).toBe('stale');

      mockFindBillingCoveredVisits.mockResolvedValueOnce(new Map([['v1', 'covered by first-application invoice']]));
      const coveredScanRes = await integrityPhase3.scanBasePriceFixProposals({
        runId: 'run-covered',
        database: buildScanDb(),
        now: new Date('2026-12-02T14:00:00Z'),
      });
      expect(coveredScanRes.created).toBe(0);

      mockFindBillingCoveredVisits.mockResolvedValueOnce(new Map([['v1', 'covered by first-application invoice']]));
      const coveredApplyRes = await integrityPhase3.applyIntegrityPriceFixProposal({
        trx: buildEstApplyTrx({ visit: visit1, estimates: [discountedEstimate] }),
        proposal: {
          id: 'p-covered',
          rule_id: integrityPhase3.RULE_PRICE_FIX,
          resource_id: 'v1',
          scope_id: 'c1',
          current_value: null,
          proposed_value: 80.75,
          evidence: { proof_source: 'accepted_estimate', proof_id: 'est-disc-1', property_id: 'prop-1' },
        },
        reviewerId: 'admin-1',
        now: new Date('2026-12-02T14:00:00Z'),
      });
      expect(coveredApplyRes.outcome).toBe('stale');

      mockFindBillingCoveredVisits.mockResolvedValueOnce(new Map([['v1', 'covered by first-application invoice']]));
      const revertTrx = jest.fn((table) => {
        if (table === 'scheduled_services') {
          return {
            where: jest.fn(() => ({
              forUpdate: jest.fn(() => ({
                noWait: jest.fn(() => ({
                  first: jest.fn(async () => ({ id: 'v1', customer_id: 'c1', status: 'pending' })),
                })),
              })),
            })),
          };
        }
        return makeChain([]);
      });
      await expect(adminDataHygiene._test.revertScheduledServiceTarget({
        trx: revertTrx,
        proposal: {
          resource_id: 'v1',
          scope_id: 'c1',
          field: 'estimated_price',
          current_value: null,
          proposed_value: 80.75,
        },
      })).rejects.toMatchObject({ status: 409 });

      const unlinkedMultiPropVisit = {
        ...visit1,
        id: 'v-multiprop',
        customer_id: 'c6',
        property_id: 'prop-6a',
        source_estimate_id: null,
        service_address_line1: '100 Main St',
        service_address_city: 'Sarasota',
        service_address_zip: '34236',
        address_line1: '100 Main St',
        city: 'Sarasota',
        zip: '34236',
      };
      const unlinkedInv = {
        id: 'inv-unlinked-multi',
        customer_id: 'c6',
        property_id: null,
        discount_amount: 0,
        subtotal: 95,
        total: 95,
        line_items: [{ description: 'Quarterly Pest Control', amount: 95 }],
      };
      const multiPropScanDb = jest.fn((table) => {
        if (table === 'scheduled_services as s') return makeChain([unlinkedMultiPropVisit]);
        if (table === 'invoices as pi') return makeChain([unlinkedInv]);
        if (table === 'customer_properties') return makeChain([{ id: 'prop-6a', customer_id: 'c6' }, { id: 'prop-6b', customer_id: 'c6' }]);
        if (table === 'services') return makeChain(catalog);
        return makeChain([]);
      });
      const multiPropScan = await integrityPhase3.scanBasePriceFixProposals({
        runId: 'run-multi',
        database: multiPropScanDb,
        now: new Date('2026-12-02T14:00:00Z'),
      });
      expect(multiPropScan.created).toBe(0);

      const multiPropTrx = Object.assign(
        jest.fn((table) => {
          if (table === 'scheduled_services') {
            return {
              where: jest.fn(() => ({
                forUpdate: jest.fn(() => ({
                  noWait: jest.fn(() => ({ first: jest.fn(async () => unlinkedMultiPropVisit) })),
                })),
              })),
            };
          }
          if (table === 'customers') {
            return makeChain([], {
              id: 'c6', active: true, deleted_at: null, churned_at: null, billing_mode: 'per_visit',
              address_line1: '100 Main St', city: 'Sarasota', zip: '34236',
            });
          }
          if (table === 'invoices as inv' || table === 'scheduled_service_addons' || table === 'estimates') return makeChain([], null);
          if (table === 'invoices as pi') return makeChain([unlinkedInv]);
          if (table === 'customer_properties') return makeChain([{ id: 'prop-6a', customer_id: 'c6' }, { id: 'prop-6b', customer_id: 'c6' }]);
          if (table === 'services') return makeChain(catalog);
          if (table === 'data_hygiene_proposals') return makeChain([{ id: 'p-multi', status: 'stale' }]);
          return makeChain([]);
        }),
        { fn: { now: jest.fn(() => 'NOW()') }, transaction: async (cb) => cb(multiPropTrx) },
      );
      const multiPropApply = await integrityPhase3.applyIntegrityPriceFixProposal({
        trx: multiPropTrx,
        proposal: {
          id: 'p-multi',
          rule_id: integrityPhase3.RULE_PRICE_FIX,
          resource_id: 'v-multiprop',
          scope_id: 'c6',
          current_value: null,
          proposed_value: 95,
          evidence: { proof_source: 'prior_paid_invoice', proof_id: 'inv-unlinked-multi', property_id: 'prop-6a' },
        },
        reviewerId: 'admin-1',
        now: new Date('2026-12-02T14:00:00Z'),
      });
      expect(multiPropApply.outcome).toBe('stale');

      mockUpsertProposal.mockClear();
      const pennyDiffVisit = {
        ...visit1,
        id: 'v-penny',
        customer_id: 'c7',
        property_id: 'prop-7',
        source_estimate_id: null,
        estimated_price: 95.99,
      };
      const pennyScanDb = jest.fn((table) => {
        if (table === 'scheduled_services as s') return makeChain([pennyDiffVisit]);
        if (table === 'invoices as pi') {
          return makeChain([{
            id: 'inv-96', customer_id: 'c7', property_id: 'prop-7', discount_amount: 0, subtotal: 96, total: 96,
            line_items: [{ description: 'Quarterly Pest Control', amount: 96 }],
          }]);
        }
        if (table === 'customer_properties') return makeChain([{ id: 'prop-7', customer_id: 'c7' }]);
        if (table === 'services') return makeChain(catalog);
        return makeChain([]);
      });
      const pennyScan = await integrityPhase3.scanBasePriceFixProposals({
        runId: 'run-penny',
        database: pennyScanDb,
        now: new Date('2026-12-02T14:00:00Z'),
      });
      // Owner 2026-12-04: <= $0.05 penny-rounding diffs are suppressed as noise.
      expect(pennyScan.created).toBe(0);
      expect(mockUpsertProposal).not.toHaveBeenCalled();

      mockUpsertProposal.mockClear();
      const linkedAmbigVisit = {
        ...visit1,
        id: 'v-ambig-linked',
        customer_id: 'c8',
        property_id: 'prop-8',
        source_estimate_id: 'est-ambig-linked',
      };
      const linkedAmbigEst = {
        ...ambiguousEstimate,
        id: 'est-ambig-linked',
        customer_id: 'c8',
        property_id: 'prop-8',
      };
      const cleanOldInv = {
        id: 'inv-clean-old',
        customer_id: 'c8',
        property_id: 'prop-8',
        discount_amount: 0,
        subtotal: 95,
        total: 95,
        line_items: [{ description: 'Quarterly Pest Control', amount: 95 }],
      };
      const linkedAmbigScanDb = jest.fn((table) => {
        if (table === 'scheduled_services as s') return makeChain([linkedAmbigVisit]);
        if (table === 'estimates') return makeChain([linkedAmbigEst]);
        if (table === 'invoices as pi') return makeChain([cleanOldInv]);
        if (table === 'customer_properties') return makeChain([{ id: 'prop-8', customer_id: 'c8' }]);
        if (table === 'services') return makeChain(catalog);
        return makeChain([]);
      });
      const linkedAmbigScan = await integrityPhase3.scanBasePriceFixProposals({
        runId: 'run-ambig-linked',
        database: linkedAmbigScanDb,
        now: new Date('2026-12-02T14:00:00Z'),
      });
      expect(linkedAmbigScan.created).toBe(0);

      const linkedAmbigTrx = Object.assign(
        jest.fn((table) => {
          if (table === 'scheduled_services') {
            return {
              where: jest.fn(() => ({
                forUpdate: jest.fn(() => ({
                  noWait: jest.fn(() => ({ first: jest.fn(async () => linkedAmbigVisit) })),
                })),
              })),
            };
          }
          if (table === 'customers') return makeChain([], { id: 'c8', active: true, deleted_at: null, churned_at: null, billing_mode: 'per_visit' });
          if (table === 'invoices as inv' || table === 'scheduled_service_addons') return makeChain([], null);
          if (table === 'invoices as pi') return makeChain([cleanOldInv]);
          if (table === 'estimates') return makeChain([linkedAmbigEst]);
          if (table === 'customer_properties') return makeChain([{ id: 'prop-8', customer_id: 'c8' }]);
          if (table === 'services') return makeChain(catalog);
          if (table === 'data_hygiene_proposals') return makeChain([{ id: 'p-ambig-linked', status: 'stale' }]);
          return makeChain([]);
        }),
        { fn: { now: jest.fn(() => 'NOW()') }, transaction: async (cb) => cb(linkedAmbigTrx) },
      );
      const linkedAmbigApply = await integrityPhase3.applyIntegrityPriceFixProposal({
        trx: linkedAmbigTrx,
        proposal: {
          id: 'p-ambig-linked',
          rule_id: integrityPhase3.RULE_PRICE_FIX,
          resource_id: 'v-ambig-linked',
          scope_id: 'c8',
          current_value: null,
          proposed_value: 95,
          evidence: { proof_source: 'prior_paid_invoice', proof_id: 'inv-clean-old', property_id: 'prop-8' },
        },
        reviewerId: 'admin-1',
        now: new Date('2026-12-02T14:00:00Z'),
      });
      expect(linkedAmbigApply.outcome).toBe('stale');

      const mismatchedProofVisit = {
        ...visit1,
        id: 'v-proof-bind',
        customer_id: 'c9',
        property_id: 'prop-9',
        source_estimate_id: null,
      };
      const origNowDiscountedInv = {
        id: 'inv-orig',
        customer_id: 'c9',
        property_id: 'prop-9',
        discount_amount: 15,
        subtotal: 110,
        total: 95,
        line_items: [{ description: 'Quarterly Pest Control', amount: 110 }],
      };
      const otherReplacementInv = {
        id: 'inv-other',
        customer_id: 'c9',
        property_id: 'prop-9',
        discount_amount: 0,
        subtotal: 95,
        total: 95,
        line_items: [{ description: 'Quarterly Pest Control', amount: 95 }],
      };
      const proofBindTrx = Object.assign(
        jest.fn((table) => {
          if (table === 'scheduled_services') {
            return {
              where: jest.fn(() => ({
                forUpdate: jest.fn(() => ({
                  noWait: jest.fn(() => ({ first: jest.fn(async () => mismatchedProofVisit) })),
                })),
              })),
            };
          }
          if (table === 'customers') return makeChain([], { id: 'c9', active: true, deleted_at: null, churned_at: null, billing_mode: 'per_visit' });
          if (table === 'invoices as inv' || table === 'scheduled_service_addons' || table === 'estimates') return makeChain([], null);
          if (table === 'invoices as pi') return makeChain([origNowDiscountedInv, otherReplacementInv]);
          if (table === 'customer_properties') return makeChain([{ id: 'prop-9', customer_id: 'c9' }]);
          if (table === 'services') return makeChain(catalog);
          if (table === 'data_hygiene_proposals') return makeChain([{ id: 'p-proof-bind', status: 'stale' }]);
          return makeChain([]);
        }),
        { fn: { now: jest.fn(() => 'NOW()') }, transaction: async (cb) => cb(proofBindTrx) },
      );
      const proofBindRes = await integrityPhase3.applyIntegrityPriceFixProposal({
        trx: proofBindTrx,
        proposal: {
          id: 'p-proof-bind',
          rule_id: integrityPhase3.RULE_PRICE_FIX,
          resource_id: 'v-proof-bind',
          scope_id: 'c9',
          current_value: null,
          proposed_value: 95,
          evidence: { proof_source: 'prior_paid_invoice', proof_id: 'inv-orig', property_id: 'prop-9' },
        },
        reviewerId: 'admin-1',
        now: new Date('2026-12-02T14:00:00Z'),
      });
      expect(proofBindRes.outcome).toBe('stale');

      mockUpsertProposal.mockClear();
      const unlinkedNewerAmbigVisit = {
        ...visit1,
        id: 'v-unlinked-ambig',
        customer_id: 'c10',
        property_id: 'prop-10',
        source_estimate_id: null,
      };
      const newerAmbigUnlinkedEst = {
        ...ambiguousEstimate,
        id: 'est-unlinked-new-ambig',
        customer_id: 'c10',
        property_id: 'prop-10',
        status: 'accepted',
      };
      const olderCleanUnlinkedEst = {
        id: 'est-unlinked-old-clean',
        customer_id: 'c10',
        property_id: 'prop-10',
        status: 'accepted',
        estimate_data: {
          result: {
            recurring: {
              services: [{
                service: 'pest_control_quarterly',
                name: 'Quarterly Pest Control',
                visitsPerYear: 4,
                perApp: 95,
                annualBeforeDiscount: 380,
                annualAfterDiscount: 380,
                frequency: 'quarterly',
              }],
            },
          },
        },
      };
      const olderCleanUnlinkedInv = {
        id: 'inv-unlinked-old-clean',
        customer_id: 'c10',
        property_id: 'prop-10',
        status: 'paid',
        discount_amount: 0,
        subtotal: 95,
        total: 95,
        line_items: [{ description: 'Quarterly Pest Control', amount: 95 }],
      };
      const unlinkedAmbigScanDb = jest.fn((table) => {
        if (table === 'scheduled_services as s') return makeChain([unlinkedNewerAmbigVisit]);
        if (table === 'estimates') return makeChain([newerAmbigUnlinkedEst, olderCleanUnlinkedEst]);
        if (table === 'invoices as pi') return makeChain([olderCleanUnlinkedInv]);
        if (table === 'customer_properties') return makeChain([{ id: 'prop-10', customer_id: 'c10' }]);
        if (table === 'services') return makeChain(catalog);
        return makeChain([]);
      });
      const unlinkedAmbigScan = await integrityPhase3.scanBasePriceFixProposals({
        runId: 'run-unlinked-ambig',
        database: unlinkedAmbigScanDb,
        now: new Date('2026-12-02T14:00:00Z'),
      });
      expect(unlinkedAmbigScan.created).toBe(0);
      expect(mockUpsertProposal).not.toHaveBeenCalled();

      const unlinkedAmbigTrx = Object.assign(
        jest.fn((table) => {
          if (table === 'scheduled_services') {
            return {
              where: jest.fn(() => ({
                forUpdate: jest.fn(() => ({
                  noWait: jest.fn(() => ({ first: jest.fn(async () => unlinkedNewerAmbigVisit) })),
                })),
              })),
            };
          }
          if (table === 'customers') return makeChain([], { id: 'c10', active: true, deleted_at: null, churned_at: null, billing_mode: 'per_visit' });
          if (table === 'invoices as inv' || table === 'scheduled_service_addons') return makeChain([], null);
          if (table === 'invoices as pi' || table === 'invoices') return makeChain([olderCleanUnlinkedInv]);
          if (table === 'estimates') return makeChain([newerAmbigUnlinkedEst, olderCleanUnlinkedEst]);
          if (table === 'customer_properties') return makeChain([{ id: 'prop-10', customer_id: 'c10' }]);
          if (table === 'services') return makeChain(catalog);
          if (table === 'data_hygiene_proposals') return makeChain([{ id: 'p-unlinked-ambig', status: 'stale' }]);
          return makeChain([]);
        }),
        { fn: { now: jest.fn(() => 'NOW()') }, transaction: async (cb) => cb(unlinkedAmbigTrx) },
      );
      const unlinkedAmbigApply = await integrityPhase3.applyIntegrityPriceFixProposal({
        trx: unlinkedAmbigTrx,
        proposal: {
          id: 'p-unlinked-ambig',
          rule_id: integrityPhase3.RULE_PRICE_FIX,
          resource_id: 'v-unlinked-ambig',
          scope_id: 'c10',
          current_value: null,
          proposed_value: 95,
          evidence: { proof_source: 'prior_paid_invoice', proof_id: 'inv-unlinked-old-clean', property_id: 'prop-10' },
        },
        reviewerId: 'admin-1',
        now: new Date('2026-12-02T14:00:00Z'),
      });
      expect(unlinkedAmbigApply.outcome).toBe('stale');
    });

    it('refuses price-fix apply when gate is off and applies cleanly when gate is on and unbilled', async () => {
      await expect(integrityPhase3.applyIntegrityPriceFixProposal({
        trx: jest.fn(),
        proposal: { id: 'p1', rule_id: integrityPhase3.RULE_PRICE_FIX, proposed_value: 95, resource_id: 'v1', scope_id: 'c1' },
        reviewerId: 'admin-1',
      })).rejects.toMatchObject({ status: 409 });

      process.env.GATE_INTEGRITY_PROPOSAL_BUTTONS = 'true';
      const visitUpdate = jest.fn(async () => 1);
      const propRows = [{ id: 'p1', status: 'approved' }];
      const buildTrx = ({
        visitRow = {
          id: 'v1', customer_id: 'c1', property_id: 'prop-1', service_type: 'Pest Control', service_key_snapshot: 'pest_control_quarterly',
          recurring_pattern: 'quarterly', is_recurring: true,
          scheduled_date: '2099-12-15', status: 'pending', estimated_price: null,
          is_callback: false, followup_included: false,
          prepaid_at: null, prepaid_amount: 0, annual_prepay_term_id: null,
        },
        customerRow = { id: 'c1', active: true, deleted_at: null, churned_at: null, billing_mode: 'per_visit' },
        invoiceExists = null,
        addonExists = null,
        paidInvoices = [{
          id: 'inv-proof-1', customer_id: 'c1', property_id: 'prop-1', scheduled_service_id: 'v-src-1',
          status: 'paid', line_items: [{ description: 'Quarterly Pest Control', amount: 95 }],
        }],
        sourceVisitRow = {
          id: 'v-src-1', customer_id: 'c1', property_id: 'prop-1', service_id: null,
          service_key_snapshot: 'pest_control_quarterly', service_type: 'Pest Control',
          recurring_pattern: 'quarterly', is_recurring: true,
          service_address_line1: null, service_address_line2: null, service_address_city: null, service_address_zip: null,
        },
        estimates = [],
        activeProps = [{ id: 'prop-1', customer_id: 'c1' }],
      } = {}) => {
        const trx = Object.assign(
          jest.fn((table) => {
            if (table === 'scheduled_services') {
              return {
                where: jest.fn((cond) => ({
                  forUpdate: jest.fn(() => ({
                    noWait: jest.fn(() => ({
                      first: jest.fn(async () => visitRow),
                    })),
                  })),
                  forShare: jest.fn(() => ({
                    noWait: jest.fn(() => ({
                      first: jest.fn(async () => (cond?.id === 'v-src-1' ? sourceVisitRow : null)),
                    })),
                  })),
                  update: visitUpdate,
                })),
              };
            }
            if (table === 'customers') return makeChain([], customerRow);
            if (table === 'invoices as inv') return makeChain(invoiceExists ? [invoiceExists] : [], invoiceExists);
            if (table === 'scheduled_service_addons') return makeChain(addonExists ? [addonExists] : [], addonExists);
            if (table === 'invoices as pi' || table === 'invoices') return makeChain(paidInvoices);
            if (table === 'estimates') return makeChain(estimates);
            if (table === 'customer_properties') return makeChain(activeProps);
            if (table === 'services') return makeChain([], null);
            if (table === 'data_hygiene_proposals') return makeChain(propRows);
            return makeChain([]);
          }),
          {
            fn: { now: jest.fn(() => 'NOW()') },
            raw: jest.fn((sql, bindings) => ({ sql, bindings })),
            transaction: async (cb) => cb(trx),
          },
        );
        return trx;
      };

      const baseProposal = {
        id: 'p1',
        rule_id: integrityPhase3.RULE_PRICE_FIX,
        rule_version: 'v1',
        source: 'cross-record-backfill',
        field: 'estimated_price',
        resource_type: 'scheduled_service',
        resource_id: 'v1',
        scope_type: 'customer',
        scope_id: 'c1',
        current_value: null,
        proposed_value: 95,
        evidence: { proof_source: 'prior_paid_invoice', proof_id: 'inv-proof-1', property_id: 'prop-1' },
      };

      const res = await integrityPhase3.applyIntegrityPriceFixProposal({
        trx: buildTrx(),
        proposal: baseProposal,
        reviewerId: 'admin-1',
        now: new Date('2026-12-02T14:00:00Z'),
      });

      expect(res.outcome).toBe('applied');
      expect(visitUpdate).toHaveBeenCalledWith(expect.objectContaining({ estimated_price: 95 }));
      expect(mockAuditHygieneProposalApply).toHaveBeenCalledTimes(1);

      const monthlyStale = await integrityPhase3.applyIntegrityPriceFixProposal({
        trx: buildTrx({ customerRow: { id: 'c1', active: true, deleted_at: null, churned_at: null, billing_mode: 'monthly' } }),
        proposal: baseProposal,
        reviewerId: 'admin-1',
        now: new Date('2026-12-02T14:00:00Z'),
      });
      expect(monthlyStale.outcome).toBe('stale');

      const followupStale = await integrityPhase3.applyIntegrityPriceFixProposal({
        trx: buildTrx({
          visitRow: {
            id: 'v1', customer_id: 'c1', property_id: 'prop-1', service_type: 'Pest Control', service_key_snapshot: 'pest_control_quarterly',
            scheduled_date: '2099-12-15', status: 'pending', estimated_price: null,
            is_callback: false, followup_included: true,
            prepaid_at: null, prepaid_amount: 0, annual_prepay_term_id: null,
          },
        }),
        proposal: baseProposal,
        reviewerId: 'admin-1',
        now: new Date('2026-12-02T14:00:00Z'),
      });
      expect(followupStale.outcome).toBe('stale');

      const addonStale = await integrityPhase3.applyIntegrityPriceFixProposal({
        trx: buildTrx({ addonExists: { id: 'addon-1' } }),
        proposal: baseProposal,
        reviewerId: 'admin-1',
        now: new Date('2026-12-02T14:00:00Z'),
      });
      expect(addonStale.outcome).toBe('stale');

      const otherPropStale = await integrityPhase3.applyIntegrityPriceFixProposal({
        trx: buildTrx({
          paidInvoices: [{ id: 'inv-proof-1', customer_id: 'c1', property_id: 'prop-2', line_items: [{ description: 'Quarterly Pest Control', amount: 95 }] }],
          activeProps: [{ id: 'prop-1', customer_id: 'c1' }, { id: 'prop-2', customer_id: 'c1' }],
        }),
        proposal: baseProposal,
        reviewerId: 'admin-1',
        now: new Date('2026-12-02T14:00:00Z'),
      });
      expect(otherPropStale.outcome).toBe('stale');

      const voidedProofStale = await integrityPhase3.applyIntegrityPriceFixProposal({
        trx: buildTrx({ paidInvoices: [] }),
        proposal: baseProposal,
        reviewerId: 'admin-1',
        now: new Date('2026-12-02T14:00:00Z'),
      });
      expect(voidedProofStale.outcome).toBe('stale');

      const freeZeroStale = await integrityPhase3.applyIntegrityPriceFixProposal({
        trx: buildTrx({
          visitRow: {
            id: 'v1', customer_id: 'c1', property_id: 'prop-1', service_type: 'Pest Control', service_key_snapshot: 'pest_control_quarterly',
            scheduled_date: '2099-12-15', status: 'pending', estimated_price: 0, primary_line_price: 95,
            is_callback: false, followup_included: false,
            prepaid_at: null, prepaid_amount: 0, annual_prepay_term_id: null,
          },
        }),
        proposal: { ...baseProposal, current_value: 0 },
        reviewerId: 'admin-1',
        now: new Date('2026-12-02T14:00:00Z'),
      });
      expect(freeZeroStale.outcome).toBe('stale');

      const inferredMonthlyStale = await integrityPhase3.applyIntegrityPriceFixProposal({
        trx: buildTrx({
          customerRow: { id: 'c1', active: true, deleted_at: null, churned_at: null, billing_mode: null, waveguard_tier: 'Silver', monthly_rate: 95 },
        }),
        proposal: baseProposal,
        reviewerId: 'admin-1',
        now: new Date('2026-12-02T14:00:00Z'),
      });
      expect(inferredMonthlyStale.outcome).toBe('stale');

      const recordedDiscountStale = await integrityPhase3.applyIntegrityPriceFixProposal({
        trx: buildTrx({
          visitRow: {
            id: 'v1', customer_id: 'c1', property_id: 'prop-1', service_type: 'Pest Control', service_key_snapshot: 'pest_control_quarterly',
            recurring_pattern: 'quarterly', is_recurring: true,
            scheduled_date: '2099-12-15', status: 'pending', estimated_price: 80,
            primary_line_price: 100, line_discount_dollars: 20,
            is_callback: false, followup_included: false,
            prepaid_at: null, prepaid_amount: 0, annual_prepay_term_id: null,
          },
        }),
        proposal: { ...baseProposal, current_value: 80 },
        reviewerId: 'admin-1',
        now: new Date('2026-12-02T14:00:00Z'),
      });
      expect(recordedDiscountStale.outcome).toBe('stale');
    });

    it('marks price-fix proposal stale if an invoice exists at approve time', async () => {
      process.env.GATE_INTEGRITY_PROPOSAL_BUTTONS = 'true';
      const staleProp = [{ id: 'p1', status: 'stale' }];
      const trx = Object.assign(
        jest.fn((table) => {
          if (table === 'scheduled_services') {
            return {
              where: jest.fn(() => ({
                forUpdate: jest.fn(() => ({
                  noWait: jest.fn(() => ({
                    first: jest.fn(async () => ({
                      id: 'v1', customer_id: 'c1', status: 'pending', scheduled_date: '2099-12-15',
                      estimated_price: 50, prepaid_at: null, prepaid_amount: 0, annual_prepay_term_id: null,
                    })),
                  })),
                })),
              })),
            };
          }
          if (table === 'customers') return makeChain([], { id: 'c1', active: true, deleted_at: null, churned_at: null, billing_mode: 'per_visit' });
          if (table === 'invoices as inv') return makeChain([{ id: 'inv-1' }], { id: 'inv-1' });
          if (table === 'data_hygiene_proposals') return makeChain(staleProp);
          return makeChain([]);
        }),
        { fn: { now: jest.fn(() => 'NOW()') }, transaction: async (cb) => cb(trx) },
      );

      const res = await integrityPhase3.applyIntegrityPriceFixProposal({
        trx,
        proposal: {
          id: 'p1', rule_id: integrityPhase3.RULE_PRICE_FIX, resource_id: 'v1', scope_id: 'c1', current_value: 50, proposed_value: 95,
        },
        reviewerId: 'admin-1',
        now: new Date('2026-12-02T14:00:00Z'),
      });

      expect(res.outcome).toBe('stale');
      expect(mockAuditHygieneProposalApply).not.toHaveBeenCalled();
    });

    it('acquires FOR SHARE NOWAIT on selected evidence rows and handles concurrent refund or lock contention', async () => {
      process.env.GATE_INTEGRITY_PROPOSAL_BUTTONS = 'true';
      const visitRow = {
        id: 'v-lock',
        customer_id: 'c1',
        property_id: 'prop-1',
        service_type: 'Pest Control',
        service_key_snapshot: 'pest_control_quarterly',
        recurring_pattern: 'quarterly',
        is_recurring: true,
        scheduled_date: '2099-12-15',
        status: 'pending',
        estimated_price: null,
        is_callback: false,
        followup_included: false,
        prepaid_at: null,
        prepaid_amount: 0,
        annual_prepay_term_id: null,
      };
      const paidInvRow = {
        id: 'inv-lock-1',
        customer_id: 'c1',
        property_id: 'prop-1',
        scheduled_service_id: 'v-src-1',
        status: 'paid',
        archived_at: null,
        discount_amount: 0,
        subtotal: 95,
        total: 95,
        line_items: [{ description: 'Quarterly Pest Control', amount: 95 }],
      };
      const sourceVisitRow = {
        id: 'v-src-1',
        customer_id: 'c1',
        property_id: 'prop-1',
        service_id: null,
        service_key_snapshot: 'pest_control_quarterly',
        service_type: 'Pest Control',
        recurring_pattern: 'quarterly',
        is_recurring: true,
        service_address_line1: null,
        service_address_line2: null,
        service_address_city: null,
        service_address_zip: null,
      };
      const estRow = {
        id: 'est-lock-1',
        customer_id: 'c1',
        property_id: 'prop-1',
        status: 'accepted',
        waveguard_tier: 'Silver',
        estimate_data: {
          result: {
            recurring: {
              services: [{
                service: 'pest_control_quarterly',
                name: 'Quarterly Pest Control',
                visitsPerYear: 4,
                perApp: 95,
                annualBeforeDiscount: 380,
                annualAfterDiscount: 380,
                frequency: 'quarterly',
              }],
            },
          },
        },
      };

      const buildEvidenceLockTrx = ({ mode = 'valid-invoice', evidenceTable = 'invoices' }) => {
        const visitUpdate = jest.fn(async () => 1);
        const proposalUpdate = jest.fn(() => ({
          returning: jest.fn(async () => [{ id: 'p-lock', status: mode === 'refunded' ? 'stale' : 'approved' }]),
        }));
        const forShareSpy = jest.fn();
        const noWaitSpy = jest.fn();
        const buildLockChain = (resultOrErr) => ({
          where: jest.fn(() => ({
            forShare: jest.fn(() => {
              forShareSpy();
              return {
                noWait: jest.fn(() => {
                  noWaitSpy();
                  return {
                    first: jest.fn(async () => {
                      if (resultOrErr instanceof Error) throw resultOrErr;
                      return resultOrErr;
                    }),
                  };
                }),
              };
            }),
          })),
        });
        const trx = Object.assign(
          jest.fn((table) => {
            if (table === 'scheduled_services') {
              return {
                where: jest.fn((cond) => ({
                  forUpdate: jest.fn(() => ({
                    noWait: jest.fn(() => ({
                      first: jest.fn(async () => ({
                        ...visitRow,
                        source_estimate_id: evidenceTable === 'estimates' ? 'est-lock-1' : null,
                      })),
                    })),
                  })),
                  forShare: jest.fn(() => ({
                    noWait: jest.fn(() => ({
                      first: jest.fn(async () => (cond?.id === 'v-src-1' ? sourceVisitRow : null)),
                    })),
                  })),
                  update: visitUpdate,
                })),
              };
            }
            if (table === 'customers') return makeChain([], { id: 'c1', active: true, deleted_at: null, churned_at: null, billing_mode: 'per_visit' });
            if (table === 'invoices as inv' || table === 'scheduled_service_addons') return makeChain([], null);
            if (table === 'invoices as pi') return makeChain(evidenceTable === 'invoices' ? [paidInvRow] : []);
            if (table === 'invoices') {
              if (mode === 'locked') return buildLockChain(Object.assign(new Error('could not obtain lock on row'), { code: '55P03' }));
              if (mode === 'refunded') return buildLockChain({ ...paidInvRow, status: 'refunded' });
              return buildLockChain(paidInvRow);
            }
            if (table === 'estimates') {
              if (evidenceTable === 'estimates') {
                return {
                  where: jest.fn((cond) => {
                    if (cond && cond.id === 'est-lock-1') {
                      return buildLockChain(
                        mode === 'locked'
                          ? Object.assign(new Error('could not obtain lock on row'), { code: '55P03' })
                          : estRow,
                      ).where(cond);
                    }
                    return makeChain([estRow]).where(cond);
                  }),
                };
              }
              return makeChain([]);
            }
            if (table === 'customer_properties') return makeChain([{ id: 'prop-1', customer_id: 'c1' }]);
            if (table === 'services') return makeChain([]);
            if (table === 'data_hygiene_proposals') {
              const chain = makeChain([{ id: 'p-lock', status: mode === 'refunded' ? 'stale' : 'approved' }]);
              chain.update = proposalUpdate;
              return chain;
            }
            return makeChain([]);
          }),
          { fn: { now: jest.fn(() => 'NOW()') }, transaction: async (cb) => cb(trx) },
        );
        return { trx, visitUpdate, proposalUpdate, forShareSpy, noWaitSpy };
      };

      const validInv = buildEvidenceLockTrx({ mode: 'valid-invoice', evidenceTable: 'invoices' });
      const validInvRes = await integrityPhase3.applyIntegrityPriceFixProposal({
        trx: validInv.trx,
        proposal: {
          id: 'p-lock',
          rule_id: integrityPhase3.RULE_PRICE_FIX,
          resource_id: 'v-lock',
          scope_id: 'c1',
          current_value: null,
          proposed_value: 95,
          evidence: { proof_source: 'prior_paid_invoice', proof_id: 'inv-lock-1', property_id: 'prop-1' },
        },
        reviewerId: 'admin-1',
        now: new Date('2026-12-02T14:00:00Z'),
      });
      expect(validInvRes.outcome).toBe('applied');
      expect(validInv.forShareSpy).toHaveBeenCalledTimes(1);
      expect(validInv.noWaitSpy).toHaveBeenCalledTimes(1);

      const validEst = buildEvidenceLockTrx({ mode: 'valid-estimate', evidenceTable: 'estimates' });
      const validEstRes = await integrityPhase3.applyIntegrityPriceFixProposal({
        trx: validEst.trx,
        proposal: {
          id: 'p-lock',
          rule_id: integrityPhase3.RULE_PRICE_FIX,
          resource_id: 'v-lock',
          scope_id: 'c1',
          current_value: null,
          proposed_value: 95,
          evidence: { proof_source: 'accepted_estimate', proof_id: 'est-lock-1', property_id: 'prop-1' },
        },
        reviewerId: 'admin-1',
        now: new Date('2026-12-02T14:00:00Z'),
      });
      expect(validEstRes.outcome).toBe('applied');
      expect(validEst.forShareSpy).toHaveBeenCalledTimes(1);
      expect(validEst.noWaitSpy).toHaveBeenCalledTimes(1);

      const refundedInv = buildEvidenceLockTrx({ mode: 'refunded', evidenceTable: 'invoices' });
      const refundedInvRes = await integrityPhase3.applyIntegrityPriceFixProposal({
        trx: refundedInv.trx,
        proposal: {
          id: 'p-lock',
          rule_id: integrityPhase3.RULE_PRICE_FIX,
          resource_id: 'v-lock',
          scope_id: 'c1',
          current_value: null,
          proposed_value: 95,
          evidence: { proof_source: 'prior_paid_invoice', proof_id: 'inv-lock-1', property_id: 'prop-1' },
        },
        reviewerId: 'admin-1',
        now: new Date('2026-12-02T14:00:00Z'),
      });
      expect(refundedInvRes.outcome).toBe('stale');
      expect(refundedInv.visitUpdate).not.toHaveBeenCalled();
      expect(refundedInv.proposalUpdate).toHaveBeenCalledWith(expect.objectContaining({ status: 'stale' }));

      const lockedInv = buildEvidenceLockTrx({ mode: 'locked', evidenceTable: 'invoices' });
      const lockedInvRes = await integrityPhase3.applyIntegrityPriceFixProposal({
        trx: lockedInv.trx,
        proposal: {
          id: 'p-lock',
          rule_id: integrityPhase3.RULE_PRICE_FIX,
          resource_id: 'v-lock',
          scope_id: 'c1',
          current_value: null,
          proposed_value: 95,
          evidence: { proof_source: 'prior_paid_invoice', proof_id: 'inv-lock-1', property_id: 'prop-1' },
        },
        reviewerId: 'admin-1',
        now: new Date('2026-12-02T14:00:00Z'),
      });
      expect(lockedInvRes.outcome).toBe('skipped');
      expect(lockedInv.visitUpdate).not.toHaveBeenCalled();
      expect(lockedInv.proposalUpdate).not.toHaveBeenCalled();
    });

    it('serializes price-fix apply and revert with scheduled invoice mint lock and completing card requests', async () => {
      process.env.GATE_INTEGRITY_PROPOSAL_BUTTONS = 'true';
      const visitRow = {
        id: 'v-lock',
        customer_id: 'c1',
        property_id: 'prop-1',
        service_type: 'Pest Control',
        service_key_snapshot: 'pest_control_quarterly',
        recurring_pattern: 'quarterly',
        is_recurring: true,
        scheduled_date: '2099-12-15',
        status: 'pending',
        estimated_price: null,
        is_callback: false,
        followup_included: false,
        prepaid_at: null,
        prepaid_amount: 0,
        annual_prepay_term_id: null,
      };
      const busyPaidInvRow = {
        id: 'inv-lock-1',
        customer_id: 'c1',
        property_id: 'prop-1',
        scheduled_service_id: 'v-src-1',
        status: 'paid',
        archived_at: null,
        discount_amount: 0,
        subtotal: 95,
        total: 95,
        line_items: [{ description: 'Quarterly Pest Control', amount: 95 }],
      };
      const busySourceVisitRow = {
        id: 'v-src-1',
        customer_id: 'c1',
        property_id: 'prop-1',
        service_id: null,
        service_key_snapshot: 'pest_control_quarterly',
        service_type: 'Pest Control',
        recurring_pattern: 'quarterly',
        is_recurring: true,
        service_address_line1: null,
        service_address_line2: null,
        service_address_city: null,
        service_address_zip: null,
      };
      const buildBusyTrx = () => {
        const visitUpdate = jest.fn(async () => 1);
        const proposalUpdate = jest.fn(() => ({
          returning: jest.fn(async () => [{ id: 'p-busy', status: 'approved' }]),
        }));
        const trx = Object.assign(
          jest.fn((table) => {
            if (table === 'scheduled_services') {
              return {
                where: jest.fn((cond) => ({
                  forUpdate: jest.fn(() => ({
                    noWait: jest.fn(() => ({ first: jest.fn(async () => visitRow) })),
                  })),
                  forShare: jest.fn(() => ({
                    noWait: jest.fn(() => ({
                      first: jest.fn(async () => (cond?.id === 'v-src-1' ? busySourceVisitRow : null)),
                    })),
                  })),
                  update: visitUpdate,
                })),
              };
            }
            if (table === 'customers') return makeChain([], { id: 'c1', active: true, deleted_at: null, churned_at: null, billing_mode: 'per_visit' });
            if (table === 'invoices as inv' || table === 'scheduled_service_addons') return makeChain([], null);
            if (table === 'invoices as pi' || table === 'invoices') return makeChain([busyPaidInvRow]);
            if (table === 'services') return makeChain([]);
            if (table === 'data_hygiene_proposals') {
              const chain = makeChain([{ id: 'p-busy', status: 'approved' }]);
              chain.update = proposalUpdate;
              return chain;
            }
            return makeChain([]);
          }),
          { fn: { now: jest.fn(() => 'NOW()') }, transaction: async (cb) => cb(trx) },
        );
        return { trx, visitUpdate, proposalUpdate };
      };
      const busyProposal = {
        id: 'p-busy',
        rule_id: integrityPhase3.RULE_PRICE_FIX,
        resource_id: 'v-lock',
        scope_id: 'c1',
        current_value: null,
        proposed_value: 95,
        evidence: { proof_source: 'prior_paid_invoice', proof_id: 'inv-lock-1', property_id: 'prop-1' },
      };

      const happy = buildBusyTrx();
      const happyRes = await integrityPhase3.applyIntegrityPriceFixProposal({
        trx: happy.trx,
        proposal: busyProposal,
        reviewerId: 'admin-1',
        now: new Date('2026-12-02T14:00:00Z'),
      });
      expect(happyRes.outcome).toBe('applied');
      expect(mockTryAcquireScheduledInvoiceMintLock).toHaveBeenCalledWith(happy.trx, 'v-lock');
      expect(mockFindCompletingCardRequestVisitId).toHaveBeenCalledWith(happy.trx, ['v-lock']);

      mockTryAcquireScheduledInvoiceMintLock.mockResolvedValueOnce(false);
      const mintBusy = buildBusyTrx();
      const mintBusyRes = await integrityPhase3.applyIntegrityPriceFixProposal({
        trx: mintBusy.trx,
        proposal: busyProposal,
        reviewerId: 'admin-1',
        now: new Date('2026-12-02T14:00:00Z'),
      });
      expect(mintBusyRes.outcome).toBe('skipped');
      expect(mintBusy.visitUpdate).not.toHaveBeenCalled();
      expect(mintBusy.proposalUpdate).not.toHaveBeenCalled();

      mockFindCompletingCardRequestVisitId.mockResolvedValueOnce('v-lock');
      const cardBusy = buildBusyTrx();
      const cardBusyRes = await integrityPhase3.applyIntegrityPriceFixProposal({
        trx: cardBusy.trx,
        proposal: busyProposal,
        reviewerId: 'admin-1',
        now: new Date('2026-12-02T14:00:00Z'),
      });
      expect(cardBusyRes.outcome).toBe('skipped');
      expect(cardBusy.visitUpdate).not.toHaveBeenCalled();
      expect(cardBusy.proposalUpdate).not.toHaveBeenCalled();

      const buildRevertTrx = () => jest.fn((table) => {
        if (table === 'scheduled_services') {
          return {
            where: jest.fn(() => ({
              forUpdate: jest.fn(() => ({
                noWait: jest.fn(() => ({ first: jest.fn(async () => ({ id: 'v1', customer_id: 'c1', status: 'pending' })) })),
              })),
            })),
          };
        }
        return makeChain([]);
      });
      const revertProposal = {
        resource_id: 'v1',
        scope_id: 'c1',
        field: 'estimated_price',
        current_value: null,
        proposed_value: 95,
      };

      mockTryAcquireScheduledInvoiceMintLock.mockResolvedValueOnce(false);
      await expect(adminDataHygiene._test.revertScheduledServiceTarget({
        trx: buildRevertTrx(),
        proposal: revertProposal,
      })).rejects.toMatchObject({ status: 409, code: 'VISIT_BUSY_RETRY' });

      mockFindCompletingCardRequestVisitId.mockResolvedValueOnce('v1');
      await expect(adminDataHygiene._test.revertScheduledServiceTarget({
        trx: buildRevertTrx(),
        proposal: revertProposal,
      })).rejects.toMatchObject({ status: 409, code: 'VISIT_BUSY_RETRY' });
    });

    it('requires property_id or stamped address evidence on historical paid invoices even for single-property customers', async () => {
      process.env.GATE_INTEGRITY_PROPOSAL_BUTTONS = 'true';
      const unlinkedVisit = {
        id: 'v-noprop',
        customer_id: 'c11',
        property_id: null,
        service_id: 'svc-1',
        service_key: 'pest_control_quarterly',
        service_key_snapshot: 'pest_control_quarterly',
        service_type: 'Pest Control',
        source_estimate_id: null,
        is_recurring: true,
        recurring_pattern: 'quarterly',
        scheduled_date: '2099-12-15',
        status: 'pending',
        estimated_price: null,
        billing_mode: 'per_visit',
        service_address_line1: '200 New St',
        service_address_city: 'Sarasota',
        service_address_zip: '34236',
      };
      const noEvidenceInv = {
        id: 'inv-noprop',
        customer_id: 'c11',
        property_id: null,
        status: 'paid',
        archived_at: null,
        discount_amount: 0,
        subtotal: 95,
        total: 95,
        line_items: [{ description: 'Quarterly Pest Control', amount: 95 }],
      };
      const stampedMatchInv = {
        ...noEvidenceInv,
        id: 'inv-stamped-addr',
        src_address_line1: '200 New St',
        src_address_city: 'Sarasota',
        src_address_zip: '34236',
      };
      const singlePropRows = [{ id: 'prop-only', customer_id: 'c11' }];
      const catalog = [{
        id: 'svc-1',
        service_key: 'pest_control_quarterly',
        name: 'Quarterly Pest Control',
        short_name: 'Quarterly Pest',
        category: 'pest_control',
        billing_type: 'recurring',
        frequency: 'quarterly',
        visits_per_year: 4,
      }];

      mockUpsertProposal.mockClear();
      const missingEvidenceDb = jest.fn((table) => {
        if (table === 'scheduled_services as s') return makeChain([unlinkedVisit]);
        if (table === 'invoices as pi') return makeChain([noEvidenceInv]);
        if (table === 'customer_properties') return makeChain(singlePropRows);
        if (table === 'services') return makeChain(catalog);
        return makeChain([]);
      });
      const blockedScan = await integrityPhase3.scanBasePriceFixProposals({
        runId: 'run-noprop-block',
        database: missingEvidenceDb,
        now: new Date('2026-12-02T14:00:00Z'),
      });
      expect(blockedScan.created).toBe(0);
      expect(mockUpsertProposal).not.toHaveBeenCalled();

      const missingEvidenceTrx = Object.assign(
        jest.fn((table) => {
          if (table === 'scheduled_services') {
            return {
              where: jest.fn(() => ({
                forUpdate: jest.fn(() => ({
                  noWait: jest.fn(() => ({ first: jest.fn(async () => unlinkedVisit) })),
                })),
              })),
            };
          }
          if (table === 'customers') return makeChain([], { id: 'c11', active: true, deleted_at: null, churned_at: null, billing_mode: 'per_visit' });
          if (table === 'invoices as inv' || table === 'scheduled_service_addons' || table === 'estimates') return makeChain([], null);
          if (table === 'invoices as pi' || table === 'invoices') return makeChain([noEvidenceInv]);
          if (table === 'customer_properties') return makeChain(singlePropRows);
          if (table === 'services') return makeChain(catalog);
          if (table === 'data_hygiene_proposals') return makeChain([{ id: 'p-noprop', status: 'stale' }]);
          return makeChain([]);
        }),
        { fn: { now: jest.fn(() => 'NOW()') }, transaction: async (cb) => cb(missingEvidenceTrx) },
      );
      const blockedApply = await integrityPhase3.applyIntegrityPriceFixProposal({
        trx: missingEvidenceTrx,
        proposal: {
          id: 'p-noprop',
          rule_id: integrityPhase3.RULE_PRICE_FIX,
          resource_id: 'v-noprop',
          scope_id: 'c11',
          current_value: null,
          proposed_value: 95,
          evidence: { proof_source: 'prior_paid_invoice', proof_id: 'inv-noprop', property_id: null },
        },
        reviewerId: 'admin-1',
        now: new Date('2026-12-02T14:00:00Z'),
      });
      expect(blockedApply.outcome).toBe('stale');

      mockUpsertProposal.mockClear();
      const stampedDb = jest.fn((table) => {
        if (table === 'scheduled_services as s') return makeChain([unlinkedVisit]);
        if (table === 'invoices as pi') return makeChain([stampedMatchInv]);
        if (table === 'customer_properties') return makeChain(singlePropRows);
        if (table === 'services') return makeChain(catalog);
        return makeChain([]);
      });
      const allowedScan = await integrityPhase3.scanBasePriceFixProposals({
        runId: 'run-stamped-addr',
        database: stampedDb,
        now: new Date('2026-12-02T14:00:00Z'),
      });
      expect(allowedScan.created).toBe(1);
    });

    it('reports Phase 3 scanned visits in runIntegrityPhase3Scan and data-hygiene runScan', async () => {
      const gateOffRes = await integrityPhase3.runIntegrityPhase3Scan({
        dryRun: true,
        database: jest.fn(),
      });
      expect(gateOffRes).toMatchObject({ skipped: 'gate_off', scanned: 0 });

      process.env.GATE_INTEGRITY_PROPOSAL_BUTTONS = 'true';
      const scanVisits = [
        {
          id: 'v-scan-1',
          customer_id: 'c12',
          property_id: 'prop-12',
          service_id: 'svc-1',
          service_key: 'pest_control_quarterly',
          service_key_snapshot: 'pest_control_quarterly',
          service_type: 'Pest Control',
          is_recurring: true,
          recurring_pattern: 'quarterly',
          scheduled_date: '2099-12-15',
          status: 'pending',
          estimated_price: null,
          billing_mode: 'per_visit',
        },
        {
          id: 'v-scan-2',
          customer_id: 'c12',
          property_id: 'prop-12',
          service_id: 'svc-1',
          service_key: 'pest_control_quarterly',
          service_key_snapshot: 'pest_control_quarterly',
          service_type: 'Pest Control',
          is_recurring: true,
          recurring_pattern: 'quarterly',
          scheduled_date: '2099-12-22',
          status: 'pending',
          estimated_price: null,
          billing_mode: 'per_visit',
        },
      ];
      const updates = [];
      db.mockImplementation((table) => {
        if (table === 'data_hygiene_runs') {
          return {
            where: jest.fn(() => ({
              where: jest.fn(() => ({
                update: jest.fn(() => ({ returning: jest.fn(async () => []) })),
              })),
              update: jest.fn(async (payload) => {
                updates.push(payload);
                return 1;
              }),
            })),
            insert: jest.fn(() => ({ returning: jest.fn(async () => [{ id: 'run-p3' }]) })),
          };
        }
        if (table === 'scheduled_services as s') return makeChain(scanVisits);
        if (table === 'notifications') {
          const chain = makeChain([]);
          chain.first = jest.fn(async () => ({ count: 0 }));
          return chain;
        }
        return makeChain([]);
      });
      try {
        await dataHygiene.runScan({ mode: 'dry_run', phases: ['integrity_phase3'] });
        await dataHygiene.runScan({ mode: 'manual', phases: ['integrity_phase3'] });
      } finally {
        db.mockReset();
      }

      expect(updates).toHaveLength(2);
      expect(JSON.parse(updates[0].counts).scanned.scheduled_services).toBe(2);
      expect(JSON.parse(updates[1].counts).scanned.scheduled_services).toBe(2);
    });

    it('does not fall back to customer primary address when visit already has property_id', async () => {
      process.env.GATE_INTEGRITY_PROPOSAL_BUTTONS = 'true';
      const propBVisit = {
        id: 'v-prop-b',
        customer_id: 'c13',
        property_id: 'prop-B',
        service_id: 'svc-1',
        service_key: 'pest_control_quarterly',
        service_key_snapshot: 'pest_control_quarterly',
        service_type: 'Pest Control',
        source_estimate_id: null,
        is_recurring: true,
        recurring_pattern: 'quarterly',
        scheduled_date: '2099-12-15',
        status: 'pending',
        estimated_price: null,
        billing_mode: 'per_visit',
        service_address_line1: null,
        service_address_city: null,
        service_address_zip: null,
        address_line1: '100 Addr A',
        city: 'Sarasota',
        zip: '34236',
      };
      const addrAInv = {
        id: 'inv-addr-a',
        customer_id: 'c13',
        property_id: null,
        status: 'paid',
        archived_at: null,
        discount_amount: 0,
        subtotal: 95,
        total: 95,
        src_address_line1: '100 Addr A',
        src_address_city: 'Sarasota',
        src_address_zip: '34236',
        line_items: [{ description: 'Quarterly Pest Control', amount: 95 }],
      };
      const catalog = [{
        id: 'svc-1', service_key: 'pest_control_quarterly', name: 'Quarterly Pest Control',
        short_name: 'Quarterly Pest', category: 'pest_control', billing_type: 'recurring', frequency: 'quarterly', visits_per_year: 4,
      }];

      mockUpsertProposal.mockClear();
      const scanDb = jest.fn((table) => {
        if (table === 'scheduled_services as s') return makeChain([propBVisit]);
        if (table === 'invoices as pi') return makeChain([addrAInv]);
        if (table === 'services') return makeChain(catalog);
        return makeChain([]);
      });
      const scanRes = await integrityPhase3.scanBasePriceFixProposals({
        runId: 'run-prop-b',
        database: scanDb,
        now: new Date('2026-12-02T14:00:00Z'),
      });
      expect(scanRes.created).toBe(0);
      expect(mockUpsertProposal).not.toHaveBeenCalled();

      const applyTrx = Object.assign(
        jest.fn((table) => {
          if (table === 'scheduled_services') {
            return {
              where: jest.fn(() => ({
                forUpdate: jest.fn(() => ({ noWait: jest.fn(() => ({ first: jest.fn(async () => propBVisit) })) })),
              })),
            };
          }
          if (table === 'customers') {
            return makeChain([], {
              id: 'c13', active: true, deleted_at: null, churned_at: null, billing_mode: 'per_visit',
              address_line1: '100 Addr A', city: 'Sarasota', zip: '34236',
            });
          }
          if (table === 'invoices as inv' || table === 'scheduled_service_addons' || table === 'estimates') return makeChain([], null);
          if (table === 'invoices as pi' || table === 'invoices') return makeChain([addrAInv]);
          if (table === 'services') return makeChain(catalog);
          if (table === 'data_hygiene_proposals') return makeChain([{ id: 'p-prop-b', status: 'stale' }]);
          return makeChain([]);
        }),
        { fn: { now: jest.fn(() => 'NOW()') }, transaction: async (cb) => cb(applyTrx) },
      );
      const applyRes = await integrityPhase3.applyIntegrityPriceFixProposal({
        trx: applyTrx,
        proposal: {
          id: 'p-prop-b',
          rule_id: integrityPhase3.RULE_PRICE_FIX,
          resource_id: 'v-prop-b',
          scope_id: 'c13',
          current_value: null,
          proposed_value: 95,
          evidence: { proof_source: 'prior_paid_invoice', proof_id: 'inv-addr-a', property_id: 'prop-B' },
        },
        reviewerId: 'admin-1',
        now: new Date('2026-12-02T14:00:00Z'),
      });
      expect(applyRes.outcome).toBe('stale');
    });

    it('excludes custom recurrence cadences from automatic price-fix scanning and apply', async () => {
      process.env.GATE_INTEGRITY_PROPOSAL_BUTTONS = 'true';
      expect(integrityPhase3.extractProvenBasePrice({
        invoiceLineItems: [{ description: 'Custom Pest Control', amount: 95 }],
        serviceKey: 'pest_control_quarterly',
        serviceType: 'Pest Control',
        recurringPattern: 'custom',
      })).toBeNull();

      const customVisit = {
        id: 'v-custom',
        customer_id: 'c14',
        property_id: 'prop-14',
        service_id: 'svc-1',
        service_key: 'pest_control_quarterly',
        service_key_snapshot: 'pest_control_quarterly',
        service_type: 'Pest Control',
        source_estimate_id: 'est-custom',
        is_recurring: true,
        recurring_pattern: 'custom',
        recurring_interval_days: 21,
        scheduled_date: '2099-12-15',
        status: 'pending',
        estimated_price: null,
        billing_mode: 'per_visit',
      };
      const estCustom = {
        id: 'est-custom',
        customer_id: 'c14',
        property_id: 'prop-14',
        status: 'accepted',
        estimate_data: {
          result: {
            recurring: {
              services: [{
                service: 'pest_control_quarterly', name: 'Quarterly Pest Control', visitsPerYear: 4,
                perApp: 95, annualBeforeDiscount: 380, annualAfterDiscount: 380, frequency: 'quarterly',
              }],
            },
          },
        },
      };
      const catalog = [{
        id: 'svc-1', service_key: 'pest_control_quarterly', name: 'Quarterly Pest Control',
        short_name: 'Quarterly Pest', category: 'pest_control', billing_type: 'recurring', frequency: 'quarterly', visits_per_year: 4,
      }];

      mockUpsertProposal.mockClear();
      const customDb = jest.fn((table) => {
        if (table === 'scheduled_services as s') return makeChain([customVisit]);
        if (table === 'estimates') return makeChain([estCustom]);
        if (table === 'services') return makeChain(catalog);
        return makeChain([]);
      });
      const customScan = await integrityPhase3.scanBasePriceFixProposals({
        runId: 'run-custom',
        database: customDb,
        now: new Date('2026-12-02T14:00:00Z'),
      });
      expect(customScan.created).toBe(0);
      expect(mockUpsertProposal).not.toHaveBeenCalled();

      const customApplyTrx = Object.assign(
        jest.fn((table) => {
          if (table === 'scheduled_services') {
            return {
              where: jest.fn(() => ({
                forUpdate: jest.fn(() => ({ noWait: jest.fn(() => ({ first: jest.fn(async () => customVisit) })) })),
              })),
            };
          }
          if (table === 'customers') return makeChain([], { id: 'c14', active: true, deleted_at: null, churned_at: null, billing_mode: 'per_visit' });
          if (table === 'invoices as inv' || table === 'scheduled_service_addons' || table === 'invoices as pi') return makeChain([], null);
          if (table === 'estimates') return makeChain([estCustom]);
          if (table === 'services') return makeChain(catalog);
          if (table === 'data_hygiene_proposals') return makeChain([{ id: 'p-custom', status: 'stale' }]);
          return makeChain([]);
        }),
        { fn: { now: jest.fn(() => 'NOW()') }, transaction: async (cb) => cb(customApplyTrx) },
      );
      const customApply = await integrityPhase3.applyIntegrityPriceFixProposal({
        trx: customApplyTrx,
        proposal: {
          id: 'p-custom',
          rule_id: integrityPhase3.RULE_PRICE_FIX,
          resource_id: 'v-custom',
          scope_id: 'c14',
          current_value: null,
          proposed_value: 95,
          evidence: { proof_source: 'accepted_estimate', proof_id: 'est-custom', property_id: 'prop-14' },
        },
        reviewerId: 'admin-1',
        now: new Date('2026-12-02T14:00:00Z'),
      });
      expect(customApply.outcome).toBe('stale');
    });

    it('locks and revalidates invoice source visit and service_records link under FOR SHARE NOWAIT', async () => {
      process.env.GATE_INTEGRITY_PROPOSAL_BUTTONS = 'true';
      const targetVisit = {
        id: 'v-src-check',
        customer_id: 'c15',
        property_id: 'prop-15',
        service_id: null,
        service_key_snapshot: 'pest_control_quarterly',
        service_type: 'Pest Control',
        recurring_pattern: 'quarterly',
        is_recurring: true,
        scheduled_date: '2099-12-15',
        status: 'pending',
        estimated_price: null,
        is_callback: false,
        followup_included: false,
        prepaid_at: null,
        prepaid_amount: 0,
        annual_prepay_term_id: null,
      };
      const initialPaidInv = {
        id: 'inv-src-check',
        customer_id: 'c15',
        property_id: 'prop-15',
        scheduled_service_id: 'v-src-1',
        service_record_id: null,
        status: 'paid',
        archived_at: null,
        discount_amount: 0,
        subtotal: 95,
        total: 95,
        line_items: [{ description: 'Quarterly Pest Control', amount: 95 }],
      };
      const proposal = {
        id: 'p-src-check',
        rule_id: integrityPhase3.RULE_PRICE_FIX,
        resource_id: 'v-src-check',
        scope_id: 'c15',
        current_value: null,
        proposed_value: 95,
        evidence: { proof_source: 'prior_paid_invoice', proof_id: 'inv-src-check', property_id: 'prop-15' },
      };

      const buildSourceRaceTrx = ({ lockedInvRow, lockedServiceRecord = null, lockedSourceVisitOrErr }) => {
        const visitUpdate = jest.fn(async () => 1);
        const proposalUpdate = jest.fn(() => ({
          returning: jest.fn(async () => [{ id: 'p-src-check', status: 'stale' }]),
        }));
        const trx = Object.assign(
          jest.fn((table) => {
            if (table === 'scheduled_services') {
              return {
                where: jest.fn((cond) => ({
                  forUpdate: jest.fn(() => ({
                    noWait: jest.fn(() => ({ first: jest.fn(async () => targetVisit) })),
                  })),
                  forShare: jest.fn(() => ({
                    noWait: jest.fn(() => ({
                      first: jest.fn(async () => {
                        if (lockedSourceVisitOrErr instanceof Error) throw lockedSourceVisitOrErr;
                        return cond?.id === lockedSourceVisitOrErr?.id ? lockedSourceVisitOrErr : null;
                      }),
                    })),
                  })),
                  update: visitUpdate,
                })),
              };
            }
            if (table === 'service_records') {
              return {
                where: jest.fn(() => ({
                  forShare: jest.fn(() => ({
                    noWait: jest.fn(() => ({ first: jest.fn(async () => lockedServiceRecord) })),
                  })),
                })),
              };
            }
            if (table === 'customers') return makeChain([], { id: 'c15', active: true, deleted_at: null, churned_at: null, billing_mode: 'per_visit' });
            if (table === 'invoices as inv' || table === 'scheduled_service_addons' || table === 'estimates') return makeChain([], null);
            if (table === 'invoices as pi') return makeChain([initialPaidInv]);
            if (table === 'invoices') {
              return {
                where: jest.fn(() => ({
                  forShare: jest.fn(() => ({ noWait: jest.fn(() => ({ first: jest.fn(async () => lockedInvRow) })) })),
                })),
              };
            }
            if (table === 'services') return makeChain([]);
            if (table === 'data_hygiene_proposals') {
              const chain = makeChain([{ id: 'p-src-check', status: 'stale' }]);
              chain.update = proposalUpdate;
              return chain;
            }
            return makeChain([]);
          }),
          { fn: { now: jest.fn(() => 'NOW()') }, transaction: async (cb) => cb(trx) },
        );
        return { trx, visitUpdate, proposalUpdate };
      };

      const mutatedProp = buildSourceRaceTrx({
        lockedInvRow: initialPaidInv,
        lockedSourceVisitOrErr: {
          id: 'v-src-1', customer_id: 'c15', property_id: 'prop-other', service_id: null,
          service_key_snapshot: 'pest_control_quarterly', service_type: 'Pest Control',
          recurring_pattern: 'quarterly', is_recurring: true,
        },
      });
      const mutatedPropRes = await integrityPhase3.applyIntegrityPriceFixProposal({
        trx: mutatedProp.trx,
        proposal,
        reviewerId: 'admin-1',
        now: new Date('2026-12-02T14:00:00Z'),
      });
      expect(mutatedPropRes.outcome).toBe('stale');
      expect(mutatedProp.visitUpdate).not.toHaveBeenCalled();

      const relinkedSr = buildSourceRaceTrx({
        lockedInvRow: { ...initialPaidInv, scheduled_service_id: null, service_record_id: 'sr-relinked' },
        lockedServiceRecord: { id: 'sr-relinked', scheduled_service_id: 'v-src-other' },
        lockedSourceVisitOrErr: {
          id: 'v-src-other', customer_id: 'c15', property_id: 'prop-other', service_id: null,
          service_key_snapshot: 'pest_control_quarterly', service_type: 'Pest Control',
          recurring_pattern: 'quarterly', is_recurring: true,
        },
      });
      const relinkedSrRes = await integrityPhase3.applyIntegrityPriceFixProposal({
        trx: relinkedSr.trx,
        proposal,
        reviewerId: 'admin-1',
        now: new Date('2026-12-02T14:00:00Z'),
      });
      expect(relinkedSrRes.outcome).toBe('stale');
      expect(relinkedSr.visitUpdate).not.toHaveBeenCalled();

      const srcLocked = buildSourceRaceTrx({
        lockedInvRow: initialPaidInv,
        lockedSourceVisitOrErr: Object.assign(new Error('could not obtain lock on row'), { code: '55P03' }),
      });
      const srcLockedRes = await integrityPhase3.applyIntegrityPriceFixProposal({
        trx: srcLocked.trx,
        proposal,
        reviewerId: 'admin-1',
        now: new Date('2026-12-02T14:00:00Z'),
      });
      expect(srcLockedRes.outcome).toBe('skipped');
      expect(srcLocked.visitUpdate).not.toHaveBeenCalled();
      expect(srcLocked.proposalUpdate).not.toHaveBeenCalled();
    });

    it('stops at a newer matching paid invoice with inconclusive pricing and allows fallback past unrelated invoices', async () => {
      process.env.GATE_INTEGRITY_PROPOSAL_BUTTONS = 'true';
      const targetVisit = {
        id: 'v-inv-stop',
        customer_id: 'c16',
        property_id: 'prop-16',
        service_id: 'svc-1',
        service_key: 'pest_control_quarterly',
        service_key_snapshot: 'pest_control_quarterly',
        service_type: 'Pest Control',
        source_estimate_id: null,
        is_recurring: true,
        recurring_pattern: 'quarterly',
        scheduled_date: '2099-12-15',
        status: 'pending',
        estimated_price: 85,
        billing_mode: 'per_visit',
      };
      const newerDiscountedMatchingInv = {
        id: 'inv-new-disc',
        customer_id: 'c16',
        property_id: 'prop-16',
        scheduled_service_id: 'v-inv-new-src',
        status: 'paid',
        archived_at: null,
        discount_amount: 15,
        subtotal: 100,
        total: 85,
        src_service_key: 'pest_control_quarterly',
        src_service_type: 'Pest Control',
        src_recurring_pattern: 'quarterly',
        src_is_recurring: true,
        line_items: [{ description: 'Quarterly Pest Control', amount: 100 }],
      };
      const olderCleanInv = {
        id: 'inv-old-clean',
        customer_id: 'c16',
        property_id: 'prop-16',
        scheduled_service_id: 'v-inv-old-src',
        status: 'paid',
        archived_at: null,
        discount_amount: 0,
        subtotal: 100,
        total: 100,
        src_service_key: 'pest_control_quarterly',
        src_service_type: 'Pest Control',
        src_recurring_pattern: 'quarterly',
        src_is_recurring: true,
        line_items: [{ description: 'Quarterly Pest Control', amount: 100 }],
      };
      const newerUnrelatedDiscountedInv = {
        id: 'inv-new-lawn-disc',
        customer_id: 'c16',
        property_id: 'prop-16',
        scheduled_service_id: 'v-inv-lawn-src',
        status: 'paid',
        archived_at: null,
        discount_amount: 20,
        subtotal: 140,
        total: 120,
        src_service_key: 'lawn_care_6w',
        src_service_type: 'Lawn Care',
        src_recurring_pattern: 'every_6_weeks',
        src_is_recurring: true,
        line_items: [{ description: 'Lawn Care Program', amount: 140 }],
      };
      const catalog = [{
        id: 'svc-1', service_key: 'pest_control_quarterly', name: 'Quarterly Pest Control',
        short_name: 'Quarterly Pest', category: 'pest_control', billing_type: 'recurring', frequency: 'quarterly', visits_per_year: 4,
      }];

      mockUpsertProposal.mockClear();
      const blockedScanDb = jest.fn((table) => {
        if (table === 'scheduled_services as s') return makeChain([targetVisit]);
        if (table === 'invoices as pi') return makeChain([newerDiscountedMatchingInv, olderCleanInv]);
        if (table === 'services') return makeChain(catalog);
        return makeChain([]);
      });
      const blockedScan = await integrityPhase3.scanBasePriceFixProposals({
        runId: 'run-inv-stop',
        database: blockedScanDb,
        now: new Date('2026-12-02T14:00:00Z'),
      });
      expect(blockedScan.created).toBe(0);
      expect(mockUpsertProposal).not.toHaveBeenCalled();

      const visitUpdate = jest.fn(async () => 1);
      const blockedApplyTrx = Object.assign(
        jest.fn((table) => {
          if (table === 'scheduled_services') {
            return {
              where: jest.fn(() => ({
                forUpdate: jest.fn(() => ({ noWait: jest.fn(() => ({ first: jest.fn(async () => targetVisit) })) })),
                update: visitUpdate,
              })),
            };
          }
          if (table === 'customers') return makeChain([], { id: 'c16', active: true, deleted_at: null, churned_at: null, billing_mode: 'per_visit' });
          if (table === 'invoices as inv' || table === 'scheduled_service_addons' || table === 'estimates') return makeChain([], null);
          if (table === 'invoices as pi') return makeChain([newerDiscountedMatchingInv, olderCleanInv]);
          if (table === 'services') return makeChain(catalog);
          if (table === 'data_hygiene_proposals') return makeChain([{ id: 'p-inv-stop', status: 'stale' }]);
          return makeChain([]);
        }),
        { fn: { now: jest.fn(() => 'NOW()') }, transaction: async (cb) => cb(blockedApplyTrx) },
      );
      const blockedApply = await integrityPhase3.applyIntegrityPriceFixProposal({
        trx: blockedApplyTrx,
        proposal: {
          id: 'p-inv-stop',
          rule_id: integrityPhase3.RULE_PRICE_FIX,
          resource_id: 'v-inv-stop',
          scope_id: 'c16',
          current_value: 85,
          proposed_value: 100,
          evidence: { proof_source: 'prior_paid_invoice', proof_id: 'inv-old-clean', property_id: 'prop-16' },
        },
        reviewerId: 'admin-1',
        now: new Date('2026-12-02T14:00:00Z'),
      });
      expect(blockedApply.outcome).toBe('stale');
      expect(visitUpdate).not.toHaveBeenCalled();

      mockUpsertProposal.mockClear();
      const unrelatedFirstDb = jest.fn((table) => {
        if (table === 'scheduled_services as s') return makeChain([targetVisit]);
        if (table === 'invoices as pi') return makeChain([newerUnrelatedDiscountedInv, olderCleanInv]);
        if (table === 'services') return makeChain(catalog);
        return makeChain([]);
      });
      const unrelatedFirstScan = await integrityPhase3.scanBasePriceFixProposals({
        runId: 'run-inv-unrelated',
        database: unrelatedFirstDb,
        now: new Date('2026-12-02T14:00:00Z'),
      });
      expect(unrelatedFirstScan.created).toBe(1);
    });

    it('excludes existing proposals from dryRun would_create counts in scanner and runScan', async () => {
      process.env.GATE_INTEGRITY_PROPOSAL_BUTTONS = 'true';
      const visit = {
        id: 'v-dry-dup',
        customer_id: 'c17',
        property_id: 'prop-17',
        service_id: 'svc-1',
        service_key: 'pest_control_quarterly',
        service_key_snapshot: 'pest_control_quarterly',
        service_type: 'Pest Control',
        source_estimate_id: null,
        is_recurring: true,
        recurring_pattern: 'quarterly',
        scheduled_date: '2099-12-15',
        status: 'pending',
        estimated_price: null,
        billing_mode: 'per_visit',
      };
      const cleanInv = {
        id: 'inv-dry-dup',
        customer_id: 'c17',
        property_id: 'prop-17',
        status: 'paid',
        discount_amount: 0,
        subtotal: 95,
        total: 95,
        line_items: [{ description: 'Quarterly Pest Control', amount: 95 }],
      };
      const catalog = [{
        id: 'svc-1', service_key: 'pest_control_quarterly', name: 'Quarterly Pest Control',
        short_name: 'Quarterly Pest', category: 'pest_control', billing_type: 'recurring', frequency: 'quarterly', visits_per_year: 4,
      }];

      const seenIdempotencyKeys = [];
      const dryDupDb = jest.fn((table) => {
        if (table === 'scheduled_services as s') return makeChain([visit]);
        if (table === 'invoices as pi') return makeChain([cleanInv]);
        if (table === 'services') return makeChain(catalog);
        if (table === 'data_hygiene_proposals') {
          return {
            where: jest.fn((cond) => {
              if (cond?.idempotency_key) seenIdempotencyKeys.push(cond.idempotency_key);
              return { first: jest.fn(async () => ({ id: 'existing-prop-1' })) };
            }),
          };
        }
        return makeChain([]);
      });
      const dryDupRes = await integrityPhase3.scanBasePriceFixProposals({
        dryRun: true,
        database: dryDupDb,
        now: new Date('2026-12-02T14:00:00Z'),
      });
      expect(seenIdempotencyKeys).toHaveLength(1);
      expect(dryDupRes).toMatchObject({ created: 0, would_create: 0, duplicates: 1, scanned: 1 });

      const updates = [];
      db.mockImplementation((table) => {
        if (table === 'data_hygiene_runs') {
          return {
            where: jest.fn(() => ({
              where: jest.fn(() => ({
                update: jest.fn(() => ({ returning: jest.fn(async () => []) })),
              })),
              update: jest.fn(async (payload) => {
                updates.push(payload);
                return 1;
              }),
            })),
            insert: jest.fn(() => ({ returning: jest.fn(async () => [{ id: 'run-dry-dup' }]) })),
          };
        }
        if (table === 'scheduled_services as s') return makeChain([visit]);
        if (table === 'invoices as pi') return makeChain([cleanInv]);
        if (table === 'services') return makeChain(catalog);
        if (table === 'data_hygiene_proposals') {
          return {
            where: jest.fn(() => ({ first: jest.fn(async () => ({ id: 'existing-prop-1' })) })),
          };
        }
        if (table === 'notifications') {
          const chain = makeChain([]);
          chain.first = jest.fn(async () => ({ count: 0 }));
          return chain;
        }
        return makeChain([]);
      });
      try {
        await dataHygiene.runScan({ mode: 'dry_run', phases: ['integrity_phase3'] });
      } finally {
        db.mockReset();
      }
      expect(updates).toHaveLength(1);
      const savedCounts = JSON.parse(updates[0].counts);
      expect(savedCounts.would_create).toBe(0);
      expect(savedCounts.duplicates).toBe(1);
    });

    it('invokes data-hygiene runScan in cron mode for daily 3:28 AM Phase 3 schedule', () => {
      const fs = require('fs');
      const path = require('path');
      const schedulerSrc = fs.readFileSync(path.join(__dirname, '../services/scheduler.js'), 'utf8');
      const match = schedulerSrc.match(/cron\.schedule\('28 3 \* \* \*'[\s\S]*?\}, \{ timezone: 'America\/New_York' \}\);/);
      expect(match).not.toBeNull();
      expect(match[0]).toContain("runExclusive('integrity-phase3-scan'");
      expect(match[0]).toContain("mode: 'cron'");
      expect(match[0]).toContain("phases: ['integrity_phase3']");
    });

    it('enforces full card-hold rails and estimate-scoped commitments across scan, apply, and revert', async () => {
      process.env.GATE_INTEGRITY_PROPOSAL_BUTTONS = 'true';
      const visitWithEst = {
        id: 'v-est-commit',
        customer_id: 'c18',
        property_id: 'prop-18',
        service_id: 'svc-1',
        service_key: 'pest_control_quarterly',
        service_key_snapshot: 'pest_control_quarterly',
        service_type: 'Pest Control',
        source_estimate_id: 'est-commit-1',
        is_recurring: true,
        recurring_pattern: 'quarterly',
        scheduled_date: '2099-12-15',
        status: 'pending',
        estimated_price: null,
        is_callback: false,
        followup_included: false,
        prepaid_at: null,
        prepaid_amount: 0,
        annual_prepay_term_id: null,
        billing_mode: 'per_visit',
      };
      const cleanEst = {
        id: 'est-commit-1',
        customer_id: 'c18',
        property_id: 'prop-18',
        status: 'accepted',
        estimate_data: {
          result: {
            recurring: {
              services: [{
                service: 'pest_control_quarterly', name: 'Quarterly Pest Control', visitsPerYear: 4,
                perApp: 95, annualBeforeDiscount: 380, annualAfterDiscount: 380, frequency: 'quarterly',
              }],
            },
          },
        },
      };
      const catalog = [{
        id: 'svc-1', service_key: 'pest_control_quarterly', name: 'Quarterly Pest Control',
        short_name: 'Quarterly Pest', category: 'pest_control', billing_type: 'recurring', frequency: 'quarterly', visits_per_year: 4,
      }];

      mockUpsertProposal.mockClear();
      mockFindBillingCoveredVisits.mockClear();
      const scanDb = jest.fn((table) => {
        if (table === 'scheduled_services as s') return makeChain([visitWithEst]);
        if (table === 'estimates') return makeChain([cleanEst]);
        if (table === 'services') return makeChain(catalog);
        return makeChain([]);
      });
      await integrityPhase3.scanBasePriceFixProposals({
        runId: 'run-feerails-scan',
        database: scanDb,
        now: new Date('2026-12-02T14:00:00Z'),
      });
      expect(mockFindBillingCoveredVisits).toHaveBeenCalledWith(scanDb, [visitWithEst], { liveInvoice: true });

      mockUpsertProposal.mockClear();
      mockFindEstimateScopedCommitment.mockResolvedValueOnce('carrying an estimate deposit that has not been applied yet');
      const estCommitScan = await integrityPhase3.scanBasePriceFixProposals({
        runId: 'run-est-commit-scan',
        database: scanDb,
        now: new Date('2026-12-02T14:00:00Z'),
      });
      expect(estCommitScan.created).toBe(0);
      expect(mockUpsertProposal).not.toHaveBeenCalled();

      const buildCommitTrx = () => {
        const visitUpdate = jest.fn(async () => 1);
        const proposalUpdate = jest.fn(() => ({
          returning: jest.fn(async () => [{ id: 'p-commit', status: 'stale' }]),
        }));
        const trx = Object.assign(
          jest.fn((table) => {
            if (table === 'scheduled_services') {
              return {
                where: jest.fn(() => ({
                  forUpdate: jest.fn(() => ({ noWait: jest.fn(() => ({ first: jest.fn(async () => visitWithEst) })) })),
                  update: visitUpdate,
                })),
              };
            }
            if (table === 'customers') return makeChain([], { id: 'c18', active: true, deleted_at: null, churned_at: null, billing_mode: 'per_visit' });
            if (table === 'invoices as inv' || table === 'scheduled_service_addons' || table === 'invoices as pi') return makeChain([], null);
            if (table === 'estimates') return makeChain([cleanEst]);
            if (table === 'services') return makeChain(catalog);
            if (table === 'data_hygiene_proposals') {
              const chain = makeChain([{ id: 'p-commit', status: 'stale' }]);
              chain.update = proposalUpdate;
              return chain;
            }
            return makeChain([]);
          }),
          { fn: { now: jest.fn(() => 'NOW()') }, transaction: async (cb) => cb(trx) },
        );
        return { trx, visitUpdate, proposalUpdate };
      };
      const commitProposal = {
        id: 'p-commit',
        rule_id: integrityPhase3.RULE_PRICE_FIX,
        resource_id: 'v-est-commit',
        scope_id: 'c18',
        current_value: null,
        proposed_value: 95,
        evidence: { proof_source: 'accepted_estimate', proof_id: 'est-commit-1', property_id: 'prop-18' },
      };

      mockFindBillingCoveredVisits.mockClear();
      const applyFullRails = buildCommitTrx();
      const applyFullRailsRes = await integrityPhase3.applyIntegrityPriceFixProposal({
        trx: applyFullRails.trx,
        proposal: commitProposal,
        reviewerId: 'admin-1',
        now: new Date('2026-12-02T14:00:00Z'),
      });
      expect(applyFullRailsRes.outcome).toBe('applied');
      expect(mockFindBillingCoveredVisits).toHaveBeenCalledWith(applyFullRails.trx, [visitWithEst], { liveInvoice: true });

      mockFindEstimateScopedCommitment.mockResolvedValueOnce('carrying an estimate deposit that has not been applied yet');
      const applyCommitted = buildCommitTrx();
      const applyCommittedRes = await integrityPhase3.applyIntegrityPriceFixProposal({
        trx: applyCommitted.trx,
        proposal: commitProposal,
        reviewerId: 'admin-1',
        now: new Date('2026-12-02T14:00:00Z'),
      });
      expect(applyCommittedRes.outcome).toBe('stale');
      expect(applyCommitted.visitUpdate).not.toHaveBeenCalled();

      mockFindBillingCoveredVisits.mockRejectedValueOnce(Object.assign(new Error('Visit busy'), {
        statusCode: 409, code: 'VISIT_BUSY_RETRY',
      }));
      const applyBusy = buildCommitTrx();
      const applyBusyRes = await integrityPhase3.applyIntegrityPriceFixProposal({
        trx: applyBusy.trx,
        proposal: commitProposal,
        reviewerId: 'admin-1',
        now: new Date('2026-12-02T14:00:00Z'),
      });
      expect(applyBusyRes.outcome).toBe('skipped');
      expect(applyBusy.visitUpdate).not.toHaveBeenCalled();
      expect(applyBusy.proposalUpdate).not.toHaveBeenCalled();

      const buildRevertTrx = () => jest.fn((table) => {
        if (table === 'scheduled_services') {
          return {
            where: jest.fn(() => ({
              forUpdate: jest.fn(() => ({
                noWait: jest.fn(() => ({ first: jest.fn(async () => visitWithEst) })),
              })),
            })),
          };
        }
        return makeChain([]);
      });
      const revertProposal = {
        resource_id: 'v-est-commit',
        scope_id: 'c18',
        field: 'estimated_price',
        current_value: null,
        proposed_value: 95,
      };

      mockFindBillingCoveredVisits.mockClear();
      mockFindEstimateScopedCommitment.mockResolvedValueOnce('on an annual prepay invoice that is still open at the old price');
      const revTrx1 = buildRevertTrx();
      await expect(adminDataHygiene._test.revertScheduledServiceTarget({
        trx: revTrx1,
        proposal: revertProposal,
      })).rejects.toMatchObject({ status: 409 });
      expect(mockFindBillingCoveredVisits).toHaveBeenCalledWith(revTrx1, [visitWithEst], { liveInvoice: true });
      expect(mockFindEstimateScopedCommitment).toHaveBeenCalledWith(revTrx1, 'est-commit-1');

      mockFindBillingCoveredVisits.mockRejectedValueOnce(Object.assign(new Error('Busy'), {
        statusCode: 409, code: 'VISIT_BUSY_RETRY',
      }));
      await expect(adminDataHygiene._test.revertScheduledServiceTarget({
        trx: buildRevertTrx(),
        proposal: revertProposal,
      })).rejects.toMatchObject({ status: 409, code: 'VISIT_BUSY_RETRY' });
    });

    it('locks the customer FOR SHARE NOWAIT during price-fix apply and skips on 55P03 contention', async () => {
      process.env.GATE_INTEGRITY_PROPOSAL_BUTTONS = 'true';
      const visitRow = {
        id: 'v-cust-lock',
        customer_id: 'c19',
        property_id: 'prop-19',
        service_type: 'Pest Control',
        service_key_snapshot: 'pest_control_quarterly',
        recurring_pattern: 'quarterly',
        is_recurring: true,
        scheduled_date: '2099-12-15',
        status: 'pending',
        estimated_price: null,
        source_estimate_id: 'est-c19',
        is_callback: false,
        followup_included: false,
        prepaid_at: null,
        prepaid_amount: 0,
        annual_prepay_term_id: null,
      };
      const estC19 = {
        id: 'est-c19',
        customer_id: 'c19',
        property_id: 'prop-19',
        status: 'accepted',
        estimate_data: {
          result: {
            recurring: {
              services: [{
                service: 'pest_control_quarterly', name: 'Quarterly Pest Control', visitsPerYear: 4,
                perApp: 95, annualBeforeDiscount: 380, annualAfterDiscount: 380, frequency: 'quarterly',
              }],
            },
          },
        },
      };
      const buildCustLockTrx = (custErr = null) => {
        const custForShareSpy = jest.fn();
        const custNoWaitSpy = jest.fn();
        const visitUpdate = jest.fn(async () => 1);
        const proposalUpdate = jest.fn(() => ({
          returning: jest.fn(async () => [{ id: 'p-c19', status: 'approved' }]),
        }));
        const trx = Object.assign(
          jest.fn((table) => {
            if (table === 'customers') {
              return {
                where: jest.fn(() => ({
                  forShare: jest.fn(() => {
                    custForShareSpy();
                    return {
                      noWait: jest.fn(() => {
                        custNoWaitSpy();
                        return {
                          first: jest.fn(async () => {
                            if (custErr) throw custErr;
                            return { id: 'c19', active: true, deleted_at: null, churned_at: null, billing_mode: 'per_visit' };
                          }),
                        };
                      }),
                    };
                  }),
                })),
              };
            }
            if (table === 'scheduled_services') {
              return {
                where: jest.fn(() => ({
                  forUpdate: jest.fn(() => ({ noWait: jest.fn(() => ({ first: jest.fn(async () => visitRow) })) })),
                  update: visitUpdate,
                })),
              };
            }
            if (table === 'invoices as inv' || table === 'scheduled_service_addons' || table === 'invoices as pi') return makeChain([], null);
            if (table === 'estimates') return makeChain([estC19]);
            if (table === 'services') return makeChain([]);
            if (table === 'data_hygiene_proposals') {
              const chain = makeChain([{ id: 'p-c19', status: 'approved' }]);
              chain.update = proposalUpdate;
              return chain;
            }
            return makeChain([]);
          }),
          { fn: { now: jest.fn(() => 'NOW()') }, transaction: async (cb) => cb(trx) },
        );
        return { trx, custForShareSpy, custNoWaitSpy, visitUpdate, proposalUpdate };
      };
      const proposal = {
        id: 'p-c19',
        rule_id: integrityPhase3.RULE_PRICE_FIX,
        resource_id: 'v-cust-lock',
        scope_id: 'c19',
        current_value: null,
        proposed_value: 95,
        evidence: { proof_source: 'accepted_estimate', proof_id: 'est-c19', property_id: 'prop-19' },
      };

      const validCust = buildCustLockTrx(null);
      const validCustRes = await integrityPhase3.applyIntegrityPriceFixProposal({
        trx: validCust.trx,
        proposal,
        reviewerId: 'admin-1',
        now: new Date('2026-12-02T14:00:00Z'),
      });
      expect(validCustRes.outcome).toBe('applied');
      expect(validCust.custForShareSpy).toHaveBeenCalledTimes(1);
      expect(validCust.custNoWaitSpy).toHaveBeenCalledTimes(1);

      const busyCust = buildCustLockTrx(Object.assign(new Error('could not obtain lock on row'), { code: '55P03' }));
      const busyCustRes = await integrityPhase3.applyIntegrityPriceFixProposal({
        trx: busyCust.trx,
        proposal,
        reviewerId: 'admin-1',
        now: new Date('2026-12-02T14:00:00Z'),
      });
      expect(busyCustRes.outcome).toBe('skipped');
      expect(busyCust.visitUpdate).not.toHaveBeenCalled();
      expect(busyCust.proposalUpdate).not.toHaveBeenCalled();
    });

    it('resolves inherited series parent estimate under FOR SHARE NOWAIT on undo and checks estimate commitments', async () => {
      const childRow = {
        id: 'v-child-undo',
        customer_id: 'c20',
        property_id: 'prop-20',
        service_id: 'svc-1',
        service_key_snapshot: 'pest_control_quarterly',
        source_estimate_id: null,
        recurring_parent_id: 'parent-20',
        status: 'pending',
        estimated_price: 95,
      };
      const parentRow = {
        id: 'parent-20',
        customer_id: 'c20',
        property_id: 'prop-20',
        service_id: 'svc-1',
        service_key_snapshot: 'pest_control_quarterly',
        source_estimate_id: 'est-parent-20',
      };
      const buildUndoParentTrx = (parentErr = null) => {
        const parentForShareSpy = jest.fn();
        const parentNoWaitSpy = jest.fn();
        const trx = Object.assign(
          jest.fn((table) => {
            if (table === 'scheduled_services') {
              return {
                where: jest.fn((cond) => ({
                  forUpdate: jest.fn(() => ({
                    noWait: jest.fn(() => ({ first: jest.fn(async () => childRow) })),
                  })),
                  forShare: jest.fn(() => {
                    parentForShareSpy();
                    return {
                      noWait: jest.fn(() => {
                        parentNoWaitSpy();
                        return {
                          first: jest.fn(async () => {
                            if (parentErr) throw parentErr;
                            return cond?.id === 'parent-20' ? parentRow : null;
                          }),
                        };
                      }),
                    };
                  }),
                })),
              };
            }
            return makeChain([]);
          }),
          { fn: { now: jest.fn(() => 'NOW()') }, transaction: async (cb) => cb(trx) },
        );
        return { trx, parentForShareSpy, parentNoWaitSpy };
      };
      const undoProposal = {
        resource_id: 'v-child-undo',
        scope_id: 'c20',
        field: 'estimated_price',
        current_value: null,
        proposed_value: 95,
      };

      mockFindEstimateScopedCommitment.mockImplementation(async (_conn, estId) => (
        estId === 'est-parent-20' ? 'carrying an estimate deposit that has not been applied yet' : null
      ));
      const committedParent = buildUndoParentTrx(null);
      await expect(adminDataHygiene._test.revertScheduledServiceTarget({
        trx: committedParent.trx,
        proposal: undoProposal,
      })).rejects.toMatchObject({ status: 409 });
      expect(mockFindEstimateScopedCommitment).toHaveBeenCalledWith(committedParent.trx, 'est-parent-20');
      expect(committedParent.parentForShareSpy).toHaveBeenCalledTimes(1);
      expect(committedParent.parentNoWaitSpy).toHaveBeenCalledTimes(1);

      const busyParent = buildUndoParentTrx(Object.assign(new Error('could not obtain lock on row'), { code: '55P03' }));
      await expect(adminDataHygiene._test.revertScheduledServiceTarget({
        trx: busyParent.trx,
        proposal: undoProposal,
      })).rejects.toMatchObject({ status: 409, code: 'VISIT_BUSY_RETRY' });
    });

    it('locks the series parent FOR SHARE NOWAIT during price-fix apply and skips on 55P03 contention', async () => {
      process.env.GATE_INTEGRITY_PROPOSAL_BUTTONS = 'true';
      const childVisit = {
        id: 'v-child-lock',
        customer_id: 'c21',
        property_id: 'prop-21',
        service_id: 'svc-1',
        service_key_snapshot: 'pest_control_quarterly',
        service_type: 'Pest Control',
        source_estimate_id: null,
        recurring_parent_id: 'parent-21',
        is_recurring: true,
        recurring_pattern: 'quarterly',
        scheduled_date: '2099-12-15',
        status: 'pending',
        estimated_price: null,
        is_callback: false,
        followup_included: false,
        prepaid_at: null,
        prepaid_amount: 0,
        annual_prepay_term_id: null,
      };
      const parentRow = {
        id: 'parent-21',
        customer_id: 'c21',
        property_id: 'prop-21',
        service_id: 'svc-1',
        service_key_snapshot: 'pest_control_quarterly',
        source_estimate_id: 'est-parent-21',
      };
      const estParent = {
        id: 'est-parent-21',
        customer_id: 'c21',
        property_id: 'prop-21',
        status: 'accepted',
        estimate_data: {
          result: {
            recurring: {
              services: [{
                service: 'pest_control_quarterly', name: 'Quarterly Pest Control', visitsPerYear: 4,
                perApp: 95, annualBeforeDiscount: 380, annualAfterDiscount: 380, frequency: 'quarterly',
              }],
            },
          },
        },
      };
      const catalog = [{
        id: 'svc-1', service_key: 'pest_control_quarterly', name: 'Quarterly Pest Control',
        short_name: 'Quarterly Pest', category: 'pest_control', billing_type: 'recurring', frequency: 'quarterly', visits_per_year: 4,
      }];
      const buildParentLockTrx = (parentErr = null) => {
        const parentForShareSpy = jest.fn();
        const parentNoWaitSpy = jest.fn();
        const visitUpdate = jest.fn(async () => 1);
        const proposalUpdate = jest.fn(() => ({
          returning: jest.fn(async () => [{ id: 'p-parent-21', status: 'approved' }]),
        }));
        const trx = Object.assign(
          jest.fn((table) => {
            if (table === 'scheduled_services') {
              return {
                where: jest.fn((cond) => ({
                  forUpdate: jest.fn(() => ({ noWait: jest.fn(() => ({ first: jest.fn(async () => childVisit) })) })),
                  forShare: jest.fn(() => {
                    parentForShareSpy();
                    return {
                      noWait: jest.fn(() => {
                        parentNoWaitSpy();
                        return {
                          first: jest.fn(async () => {
                            if (parentErr) throw parentErr;
                            return cond?.id === 'parent-21' ? parentRow : null;
                          }),
                        };
                      }),
                    };
                  }),
                  update: visitUpdate,
                })),
              };
            }
            if (table === 'customers') return makeChain([], { id: 'c21', active: true, deleted_at: null, churned_at: null, billing_mode: 'per_visit' });
            if (table === 'invoices as inv' || table === 'scheduled_service_addons' || table === 'invoices as pi') return makeChain([], null);
            if (table === 'estimates') return makeChain([estParent]);
            if (table === 'services') return makeChain(catalog);
            if (table === 'data_hygiene_proposals') {
              const chain = makeChain([{ id: 'p-parent-21', status: 'approved' }]);
              chain.update = proposalUpdate;
              return chain;
            }
            return makeChain([]);
          }),
          { fn: { now: jest.fn(() => 'NOW()') }, transaction: async (cb) => cb(trx) },
        );
        return { trx, parentForShareSpy, parentNoWaitSpy, visitUpdate, proposalUpdate };
      };
      const proposal = {
        id: 'p-parent-21',
        rule_id: integrityPhase3.RULE_PRICE_FIX,
        resource_id: 'v-child-lock',
        scope_id: 'c21',
        current_value: null,
        proposed_value: 95,
        evidence: { proof_source: 'accepted_estimate', proof_id: 'est-parent-21', property_id: 'prop-21' },
      };

      const validParent = buildParentLockTrx(null);
      const validRes = await integrityPhase3.applyIntegrityPriceFixProposal({
        trx: validParent.trx,
        proposal,
        reviewerId: 'admin-1',
        now: new Date('2026-12-02T14:00:00Z'),
      });
      expect(validRes.outcome).toBe('applied');
      expect(validParent.parentForShareSpy).toHaveBeenCalledTimes(1);
      expect(validParent.parentNoWaitSpy).toHaveBeenCalledTimes(1);

      const busyParent = buildParentLockTrx(Object.assign(new Error('could not obtain lock on row'), { code: '55P03' }));
      const busyRes = await integrityPhase3.applyIntegrityPriceFixProposal({
        trx: busyParent.trx,
        proposal,
        reviewerId: 'admin-1',
        now: new Date('2026-12-02T14:00:00Z'),
      });
      expect(busyRes.outcome).toBe('skipped');
      expect(busyParent.visitUpdate).not.toHaveBeenCalled();
      expect(busyParent.proposalUpdate).not.toHaveBeenCalled();
    });

    it('rejects persisted add-on lines identified by client_id on extract and apply', async () => {
      process.env.GATE_INTEGRITY_PROPOSAL_BUTTONS = 'true';
      expect(integrityPhase3.extractProvenBasePrice({
        invoiceLineItems: [
          { client_id: 'scheduled_v-prev_addon_a1', description: 'Quarterly Pest Control', amount: 75 },
        ],
        serviceKey: 'pest_control_quarterly',
        serviceType: 'Pest Control',
        recurringPattern: 'quarterly',
      })).toBeNull();

      const visit = {
        id: 'v-client-addon',
        customer_id: 'c22',
        property_id: 'prop-22',
        service_id: 'svc-1',
        service_key_snapshot: 'pest_control_quarterly',
        service_type: 'Pest Control',
        recurring_pattern: 'quarterly',
        is_recurring: true,
        scheduled_date: '2099-12-15',
        status: 'pending',
        estimated_price: null,
        is_callback: false,
        followup_included: false,
        prepaid_at: null,
        prepaid_amount: 0,
        annual_prepay_term_id: null,
      };
      const addonInv = {
        id: 'inv-client-addon',
        customer_id: 'c22',
        property_id: 'prop-22',
        scheduled_service_id: 'v-prev-22',
        status: 'paid',
        archived_at: null,
        discount_amount: 0,
        subtotal: 75,
        total: 75,
        line_items: [{ client_id: 'scheduled_v-prev-22_addon_9', description: 'Quarterly Pest Control', amount: 75 }],
      };
      const visitUpdate = jest.fn(async () => 1);
      const applyTrx = Object.assign(
        jest.fn((table) => {
          if (table === 'scheduled_services') {
            return {
              where: jest.fn(() => ({
                forUpdate: jest.fn(() => ({ noWait: jest.fn(() => ({ first: jest.fn(async () => visit) })) })),
                update: visitUpdate,
              })),
            };
          }
          if (table === 'customers') return makeChain([], { id: 'c22', active: true, deleted_at: null, churned_at: null, billing_mode: 'per_visit' });
          if (table === 'invoices as inv' || table === 'scheduled_service_addons' || table === 'estimates') return makeChain([], null);
          if (table === 'invoices as pi' || table === 'invoices') return makeChain([addonInv]);
          if (table === 'services') return makeChain([]);
          if (table === 'data_hygiene_proposals') return makeChain([{ id: 'p-client-addon', status: 'stale' }]);
          return makeChain([]);
        }),
        { fn: { now: jest.fn(() => 'NOW()') }, transaction: async (cb) => cb(applyTrx) },
      );

      const res = await integrityPhase3.applyIntegrityPriceFixProposal({
        trx: applyTrx,
        proposal: {
          id: 'p-client-addon',
          rule_id: integrityPhase3.RULE_PRICE_FIX,
          resource_id: 'v-client-addon',
          scope_id: 'c22',
          current_value: null,
          proposed_value: 75,
          evidence: { proof_source: 'prior_paid_invoice', proof_id: 'inv-client-addon', property_id: 'prop-22' },
        },
        reviewerId: 'admin-1',
        now: new Date('2026-12-02T14:00:00Z'),
      });
      expect(res.outcome).toBe('stale');
      expect(visitUpdate).not.toHaveBeenCalled();
    });

    it('requires invoice lines and stripped fees to reconcile with recorded subtotal and total in cents', async () => {
      process.env.GATE_INTEGRITY_PROPOSAL_BUTTONS = 'true';
      expect(integrityPhase3.extractProvenBasePrice({
        invoiceLineItems: [{ description: 'Quarterly Pest Control', amount: 100 }],
        serviceKey: 'pest_control_quarterly',
        serviceType: 'Pest Control',
        recurringPattern: 'quarterly',
        invoiceMeta: { discountAmount: 0, subtotal: 85, total: 85 },
      })).toBeNull();

      expect(integrityPhase3.extractProvenBasePrice({
        invoiceLineItems: [{ description: 'Quarterly Pest Control', amount: 100 }],
        serviceKey: 'pest_control_quarterly',
        serviceType: 'Pest Control',
        recurringPattern: 'quarterly',
        invoiceMeta: { discountAmount: 0, subtotal: null, total: 85 },
      })).toBeNull();

      expect(integrityPhase3.extractProvenBasePrice({
        invoiceLineItems: [
          { description: 'Quarterly Pest Control', amount: 95 },
          { description: 'WaveGuard Setup Fee', amount: 99 },
          { description: 'Credit card processing fee (2.9%)', amount: 5.63 },
        ],
        serviceKey: 'pest_control_quarterly',
        serviceType: 'Pest Control',
        recurringPattern: 'quarterly',
        invoiceMeta: { discountAmount: 0, subtotal: 194, total: 199.63 },
      })).toEqual({
        amount: 95,
        proof_source: 'prior_paid_invoice',
        stripped_setup_fee: true,
        stripped_card_fee: true,
      });

      const visit = {
        id: 'v-reconcile',
        customer_id: 'c23',
        property_id: 'prop-23',
        service_id: 'svc-1',
        service_key_snapshot: 'pest_control_quarterly',
        service_type: 'Pest Control',
        recurring_pattern: 'quarterly',
        is_recurring: true,
        scheduled_date: '2099-12-15',
        status: 'pending',
        estimated_price: null,
        is_callback: false,
        followup_included: false,
        prepaid_at: null,
        prepaid_amount: 0,
        annual_prepay_term_id: null,
      };
      const mismatchedInv = {
        id: 'inv-mismatch-sub',
        customer_id: 'c23',
        property_id: 'prop-23',
        scheduled_service_id: 'v-prev-23',
        status: 'paid',
        archived_at: null,
        discount_amount: 0,
        subtotal: 85,
        total: 85,
        line_items: [{ description: 'Quarterly Pest Control', amount: 100 }],
      };
      const visitUpdate = jest.fn(async () => 1);
      const applyTrx = Object.assign(
        jest.fn((table) => {
          if (table === 'scheduled_services') {
            return {
              where: jest.fn(() => ({
                forUpdate: jest.fn(() => ({ noWait: jest.fn(() => ({ first: jest.fn(async () => visit) })) })),
                update: visitUpdate,
              })),
            };
          }
          if (table === 'customers') return makeChain([], { id: 'c23', active: true, deleted_at: null, churned_at: null, billing_mode: 'per_visit' });
          if (table === 'invoices as inv' || table === 'scheduled_service_addons' || table === 'estimates') return makeChain([], null);
          if (table === 'invoices as pi' || table === 'invoices') return makeChain([mismatchedInv]);
          if (table === 'services') return makeChain([]);
          if (table === 'data_hygiene_proposals') return makeChain([{ id: 'p-reconcile', status: 'stale' }]);
          return makeChain([]);
        }),
        { fn: { now: jest.fn(() => 'NOW()') }, transaction: async (cb) => cb(applyTrx) },
      );

      const res = await integrityPhase3.applyIntegrityPriceFixProposal({
        trx: applyTrx,
        proposal: {
          id: 'p-reconcile',
          rule_id: integrityPhase3.RULE_PRICE_FIX,
          resource_id: 'v-reconcile',
          scope_id: 'c23',
          current_value: null,
          proposed_value: 100,
          evidence: { proof_source: 'prior_paid_invoice', proof_id: 'inv-mismatch-sub', property_id: 'prop-23' },
        },
        reviewerId: 'admin-1',
        now: new Date('2026-12-02T14:00:00Z'),
      });
      expect(res.outcome).toBe('stale');
      expect(visitUpdate).not.toHaveBeenCalled();
    });

    it('orders accepted estimates and paid invoices NULLS LAST via COALESCE in scan and apply, and isolates busy customers during scan', async () => {
      process.env.GATE_INTEGRITY_PROPOSAL_BUTTONS = 'true';
      const vBusy = {
        id: 'v-busy-scan',
        customer_id: 'c-busy',
        property_id: 'prop-busy',
        service_id: 'svc-1',
        service_key: 'pest_control_quarterly',
        service_key_snapshot: 'pest_control_quarterly',
        service_type: 'Pest Control',
        source_estimate_id: null,
        is_recurring: true,
        recurring_pattern: 'quarterly',
        scheduled_date: '2099-12-15',
        status: 'pending',
        estimated_price: null,
        billing_mode: 'per_visit',
      };
      const vOk = {
        ...vBusy,
        id: 'v-ok-scan',
        customer_id: 'c-ok',
        property_id: 'prop-ok',
      };
      const okEst = {
        id: 'est-ok-1',
        customer_id: 'c-ok',
        property_id: 'prop-ok',
        status: 'accepted',
        estimate_data: {
          result: {
            recurring: {
              services: [{
                service: 'pest_control_quarterly', name: 'Quarterly Pest Control', visitsPerYear: 4,
                perApp: 95, annualBeforeDiscount: 380, annualAfterDiscount: 380, frequency: 'quarterly',
              }],
            },
          },
        },
      };
      const catalog = [{
        id: 'svc-1', service_key: 'pest_control_quarterly', name: 'Quarterly Pest Control',
        short_name: 'Quarterly Pest', category: 'pest_control', billing_type: 'recurring', frequency: 'quarterly', visits_per_year: 4,
      }];

      const scanEstChain = makeChain([okEst]);
      const scanInvChain = makeChain([]);
      const scanDb = jest.fn((table) => {
        if (table === 'scheduled_services as s') return makeChain([vBusy, vOk]);
        if (table === 'estimates') return scanEstChain;
        if (table === 'invoices as pi') return scanInvChain;
        if (table === 'services') return makeChain(catalog);
        return makeChain([]);
      });
      mockUpsertProposal.mockClear();
      mockFindBillingCoveredVisits.mockImplementation(async (_conn, rows) => {
        if (rows.some((r) => r.customer_id === 'c-busy')) {
          throw Object.assign(new Error('Annual prepay busy'), { statusCode: 409, code: 'VISIT_BUSY_RETRY' });
        }
        return new Map();
      });

      const scanRes = await integrityPhase3.scanBasePriceFixProposals({
        runId: 'run-chron-busy',
        database: scanDb,
        now: new Date('2026-12-02T14:00:00Z'),
      });
      expect(scanRes).toMatchObject({ created: 1, errors: 0, scanned: 2 });
      expect(mockUpsertProposal).toHaveBeenCalledTimes(1);
      expect(mockUpsertProposal).toHaveBeenCalledWith(
        expect.objectContaining({ resource_id: 'v-ok-scan' }),
        expect.any(Object),
      );
      expect(scanEstChain.orderByRaw).toHaveBeenCalledWith('COALESCE(accepted_at, created_at) DESC NULLS LAST');
      expect(scanInvChain.orderByRaw).toHaveBeenCalledWith(
        "COALESCE((pi.service_date::timestamp AT TIME ZONE 'America/New_York'), (pss.scheduled_date::timestamp AT TIME ZONE 'America/New_York'), pi.created_at) DESC NULLS LAST",
      );

      const applyEstChain = makeChain([okEst]);
      const applyInvChain = makeChain([]);
      const applyTrx = Object.assign(
        jest.fn((table) => {
          if (table === 'scheduled_services') {
            return {
              where: jest.fn(() => ({
                forUpdate: jest.fn(() => ({ noWait: jest.fn(() => ({ first: jest.fn(async () => vOk) })) })),
                update: jest.fn(async () => 1),
              })),
            };
          }
          if (table === 'customers') return makeChain([], { id: 'c-ok', active: true, deleted_at: null, churned_at: null, billing_mode: 'per_visit' });
          if (table === 'invoices as inv' || table === 'scheduled_service_addons') return makeChain([], null);
          if (table === 'invoices as pi') return applyInvChain;
          if (table === 'estimates') return applyEstChain;
          if (table === 'services') return makeChain(catalog);
          if (table === 'data_hygiene_proposals') return makeChain([{ id: 'p-chron', status: 'approved' }]);
          return makeChain([]);
        }),
        { fn: { now: jest.fn(() => 'NOW()') }, transaction: async (cb) => cb(applyTrx) },
      );

      const applyRes = await integrityPhase3.applyIntegrityPriceFixProposal({
        trx: applyTrx,
        proposal: {
          id: 'p-chron',
          rule_id: integrityPhase3.RULE_PRICE_FIX,
          resource_id: 'v-ok-scan',
          scope_id: 'c-ok',
          current_value: null,
          proposed_value: 95,
          evidence: { proof_source: 'accepted_estimate', proof_id: 'est-ok-1', property_id: 'prop-ok' },
        },
        reviewerId: 'admin-1',
        now: new Date('2026-12-02T14:00:00Z'),
      });
      expect(applyRes.outcome).toBe('applied');
      expect(applyEstChain.orderByRaw).toHaveBeenCalledWith('COALESCE(accepted_at, created_at) DESC NULLS LAST');
      expect(applyInvChain.orderByRaw).toHaveBeenCalledWith(
        "COALESCE((pi.service_date::timestamp AT TIME ZONE 'America/New_York'), (pss.scheduled_date::timestamp AT TIME ZONE 'America/New_York'), pi.created_at) DESC NULLS LAST",
      );
    });

    it('lets newer unlinked paid invoice or newer inconclusive invoice override older unlinked estimate in scan and apply', async () => {
      process.env.GATE_INTEGRITY_PROPOSAL_BUTTONS = 'true';
      mockFindBillingCoveredVisits.mockResolvedValue(new Map());
      mockFindCompletingCardRequestVisitId.mockResolvedValue(null);
      mockFindEstimateScopedCommitment.mockResolvedValue(null);
      mockUpsertProposal.mockClear();

      const unlinkedVisit = {
        id: 'v-unlinked-newer-inv',
        customer_id: 'c-unlinked-inv',
        property_id: 'prop-unlinked',
        service_id: 'svc-1',
        service_key: 'pest_control_quarterly',
        service_key_snapshot: 'pest_control_quarterly',
        service_type: 'Pest Control',
        source_estimate_id: null,
        is_recurring: true,
        recurring_pattern: 'quarterly',
        scheduled_date: '2099-12-15',
        status: 'pending',
        estimated_price: 85,
        is_callback: false,
        followup_included: false,
        prepaid_at: null,
        prepaid_amount: 0,
        annual_prepay_term_id: null,
        billing_mode: 'per_visit',
      };
      const olderEst = {
        id: 'est-unlinked-old',
        customer_id: 'c-unlinked-inv',
        property_id: 'prop-unlinked',
        status: 'accepted',
        accepted_at: '2026-06-01T12:00:00Z',
        created_at: '2026-05-30T12:00:00Z',
        estimate_data: {
          result: {
            recurring: {
              services: [{
                service: 'pest_control_quarterly', name: 'Quarterly Pest Control', visitsPerYear: 4,
                perApp: 100, annualBeforeDiscount: 400, annualAfterDiscount: 400, frequency: 'quarterly',
              }],
            },
          },
        },
      };
      const newerCleanPaidInv = {
        id: 'inv-newer-clean',
        customer_id: 'c-unlinked-inv',
        property_id: 'prop-unlinked',
        scheduled_service_id: 'v-prev-unlinked',
        status: 'paid',
        archived_at: null,
        service_date: '2026-09-30',
        paid_at: '2026-10-01T12:00:00Z',
        created_at: '2026-09-30T12:00:00Z',
        discount_amount: 0,
        subtotal: 85,
        total: 85,
        src_service_key: 'pest_control_quarterly',
        src_service_type: 'Pest Control',
        src_recurring_pattern: 'quarterly',
        src_is_recurring: true,
        line_items: [{ description: 'Quarterly Pest Control', amount: 85 }],
      };
      const newerInconclusiveInv = {
        ...newerCleanPaidInv,
        id: 'inv-newer-disc',
        discount_amount: 15,
        subtotal: 100,
        total: 85,
        line_items: [{ description: 'Quarterly Pest Control', amount: 100 }],
      };
      const catalog = [{
        id: 'svc-1', service_key: 'pest_control_quarterly', name: 'Quarterly Pest Control',
        short_name: 'Quarterly Pest', category: 'pest_control', billing_type: 'recurring', frequency: 'quarterly', visits_per_year: 4,
      }];

      for (const paidInv of [newerCleanPaidInv, newerInconclusiveInv]) {
        mockUpsertProposal.mockClear();
        const scanDb = jest.fn((table) => {
          if (table === 'scheduled_services as s') return makeChain([unlinkedVisit]);
          if (table === 'estimates') return makeChain([olderEst]);
          if (table === 'invoices as pi') return makeChain([paidInv]);
          if (table === 'services') return makeChain(catalog);
          return makeChain([]);
        });
        const scanRes = await integrityPhase3.scanBasePriceFixProposals({
          runId: `run-${paidInv.id}`,
          database: scanDb,
          now: new Date('2026-12-02T14:00:00Z'),
        });
        expect(scanRes).toMatchObject({ created: 0, errors: 0, scanned: 1 });
        expect(mockUpsertProposal).not.toHaveBeenCalled();

        const visitUpdate = jest.fn(async () => 1);
        const applyTrx = Object.assign(
          jest.fn((table) => {
            if (table === 'scheduled_services') {
              return {
                where: jest.fn(() => ({
                  forUpdate: jest.fn(() => ({ noWait: jest.fn(() => ({ first: jest.fn(async () => unlinkedVisit) })) })),
                  update: visitUpdate,
                })),
              };
            }
            if (table === 'customers') return makeChain([], { id: 'c-unlinked-inv', active: true, deleted_at: null, churned_at: null, billing_mode: 'per_visit' });
            if (table === 'invoices as inv' || table === 'scheduled_service_addons') return makeChain([], null);
            if (table === 'estimates') return makeChain([olderEst]);
            if (table === 'invoices as pi' || table === 'invoices') return makeChain([paidInv]);
            if (table === 'services') return makeChain(catalog);
            if (table === 'data_hygiene_proposals') return makeChain([{ id: `p-${paidInv.id}`, status: 'stale' }]);
            return makeChain([]);
          }),
          { fn: { now: jest.fn(() => 'NOW()') }, transaction: async (cb) => cb(applyTrx) },
        );

        const applyRes = await integrityPhase3.applyIntegrityPriceFixProposal({
          trx: applyTrx,
          proposal: {
            id: `p-${paidInv.id}`,
            rule_id: integrityPhase3.RULE_PRICE_FIX,
            resource_id: 'v-unlinked-newer-inv',
            scope_id: 'c-unlinked-inv',
            current_value: 85,
            proposed_value: 100,
            evidence: { proof_source: 'accepted_estimate', proof_id: 'est-unlinked-old', property_id: 'prop-unlinked' },
          },
          reviewerId: 'admin-1',
          now: new Date('2026-12-02T14:00:00Z'),
        });
        expect(applyRes.outcome).toBe('stale');
        expect(visitUpdate).not.toHaveBeenCalled();
      }
    });

    it('blocks price-fix undo when a completion pricing decision or priced add-on exists', async () => {
      mockFindBillingCoveredVisits.mockResolvedValue(new Map());
      mockFindCompletingCardRequestVisitId.mockResolvedValue(null);
      mockFindEstimateScopedCommitment.mockResolvedValue(null);

      const proposal = {
        resource_id: 'v-revert-guard',
        scope_id: 'c-revert-guard',
        field: 'estimated_price',
        current_value: 85,
        proposed_value: 95,
      };
      const baseVisit = {
        id: 'v-revert-guard',
        customer_id: 'c-revert-guard',
        status: 'pending',
        estimated_price: 95,
      };

      const discountVisitUpdate = jest.fn(async () => 1);
      const discountTrx = jest.fn((table) => {
        if (table === 'scheduled_services') {
          const chain = makeChain([], { ...baseVisit, primary_line_price: 100, line_discount_dollars: 5 });
          chain.update = discountVisitUpdate;
          return chain;
        }
        return makeChain([], null);
      });
      await expect(adminDataHygiene._test.revertScheduledServiceTarget({
        trx: discountTrx,
        proposal,
      })).rejects.toMatchObject({ status: 409 });
      expect(discountVisitUpdate).not.toHaveBeenCalled();

      const addonVisitUpdate = jest.fn(async () => 1);
      const addonTrx = jest.fn((table) => {
        if (table === 'scheduled_services') {
          const chain = makeChain([], baseVisit);
          chain.update = addonVisitUpdate;
          return chain;
        }
        if (table === 'scheduled_service_addons') return makeChain([], { id: 'addon-1' });
        return makeChain([], null);
      });
      await expect(adminDataHygiene._test.revertScheduledServiceTarget({
        trx: addonTrx,
        proposal,
      })).rejects.toMatchObject({ status: 409 });
      expect(addonVisitUpdate).not.toHaveBeenCalled();
    });

    it('enforces tierSyncPreservesPricing inside tier-badge visibleItems', async () => {
      const cust = {
        id: 'c-vis-tier',
        active: true,
        deleted_at: null,
        churned_at: null,
        pipeline_stage: 'active_customer',
        waveguard_tier: 'Bronze',
        billing_mode: 'per_visit',
        property_type: 'residential',
      };
      const svcs = [
        { customer_id: 'c-vis-tier', scheduled_date: '2099-12-10', status: 'pending', is_recurring: true, service_key: 'pest_control_quarterly' },
        { customer_id: 'c-vis-tier', scheduled_date: '2099-12-11', status: 'pending', is_recurring: true, service_key: 'lawn_care_6week' },
      ];
      const buildVisDb = (discounts) => jest.fn((table) => {
        if (table === 'customers') return makeChain([cust]);
        if (table.startsWith('scheduled_services')) return makeChain(svcs);
        if (table === 'pricing_config') return makeChain([], { data: discounts });
        return makeChain([]);
      });

      const matchingVis = await tierButton.buttonHandler.visibleItems(
        [{ id: 'notif-vis-same', metadata: { customerId: 'c-vis-tier', expectedFromTier: 'Bronze', targetTier: 'Silver' } }],
        { database: buildVisDb({ bronze: { discount: 0 }, silver: { discount: 0 } }) },
      );
      expect(matchingVis.get('notif-vis-same')).toEqual(['sync_tier_badge', 'skip_tier_badge']);

      const divergedVis = await tierButton.buttonHandler.visibleItems(
        [{ id: 'notif-vis-diff', metadata: { customerId: 'c-vis-tier', expectedFromTier: 'Bronze', targetTier: 'Silver' } }],
        { database: buildVisDb({ bronze: { discount: 0 }, silver: { discount: 0.05 } }) },
      );
      expect(divergedVis.get('notif-vis-diff')).toEqual(['skip_tier_badge']);

      const enrollCust = { ...cust, id: 'c-vis-enroll', waveguard_tier: null };
      const enrollVisDb = jest.fn((table) => {
        if (table === 'customers') return makeChain([enrollCust]);
        if (table.startsWith('scheduled_services')) return makeChain([{ ...svcs[0], customer_id: 'c-vis-enroll' }]);
        if (table === 'pricing_config') return makeChain([], { data: { bronze: { discount: 0 }, silver: { discount: 0 } } });
        return makeChain([]);
      });
      const enrollVis = await tierButton.buttonHandler.visibleItems(
        [{ id: 'notif-vis-enroll', metadata: { customerId: 'c-vis-enroll', expectedFromTier: null, targetTier: 'Bronze' } }],
        { database: enrollVisDb },
      );
      expect(enrollVis.get('notif-vis-enroll')).toEqual(['skip_tier_badge']);
    });

    it('uses invoice service/issue date rather than late paid_at when comparing against accepted estimates', async () => {
      process.env.GATE_INTEGRITY_PROPOSAL_BUTTONS = 'true';
      mockFindBillingCoveredVisits.mockResolvedValue(new Map());
      mockFindCompletingCardRequestVisitId.mockResolvedValue(null);
      mockFindEstimateScopedCommitment.mockResolvedValue(null);

      const visit = {
        id: 'v-late-pay',
        customer_id: 'c-late-pay',
        property_id: 'prop-late-pay',
        service_id: 'svc-1',
        service_key: 'pest_control_quarterly',
        service_key_snapshot: 'pest_control_quarterly',
        service_type: 'Pest Control',
        source_estimate_id: null,
        is_recurring: true,
        recurring_pattern: 'quarterly',
        scheduled_date: '2099-12-15',
        status: 'pending',
        estimated_price: null,
        is_callback: false,
        followup_included: false,
        prepaid_at: null,
        prepaid_amount: 0,
        annual_prepay_term_id: null,
        billing_mode: 'per_visit',
      };
      const septEst = {
        id: 'est-sept-85',
        customer_id: 'c-late-pay',
        property_id: 'prop-late-pay',
        status: 'accepted',
        accepted_at: '2026-09-10T14:00:00Z',
        created_at: '2026-09-10T14:00:00Z',
        estimate_data: {
          result: {
            recurring: {
              services: [{
                service: 'pest_control_quarterly', name: 'Quarterly Pest Control', visitsPerYear: 4,
                perApp: 85, annualBeforeDiscount: 340, annualAfterDiscount: 340, frequency: 'quarterly',
              }],
            },
          },
        },
      };
      const augLatePaidInv = {
        id: 'inv-aug-late-paid',
        customer_id: 'c-late-pay',
        property_id: 'prop-late-pay',
        scheduled_service_id: 'v-aug-1',
        status: 'paid',
        archived_at: null,
        service_date: '2026-08-15',
        created_at: '2026-08-15T18:00:00Z',
        paid_at: '2026-10-15T12:00:00Z',
        discount_amount: 0,
        subtotal: 100,
        total: 100,
        src_service_key: 'pest_control_quarterly',
        src_service_type: 'Pest Control',
        src_recurring_pattern: 'quarterly',
        src_is_recurring: true,
        line_items: [{ description: 'Quarterly Pest Control', amount: 100 }],
      };
      const backBilledInv = {
        ...augLatePaidInv,
        id: 'inv-aug-backbilled',
        created_at: '2026-10-15T12:00:00Z',
        paid_at: '2026-10-15T12:05:00Z',
      };
      const catalog = [{
        id: 'svc-1', service_key: 'pest_control_quarterly', name: 'Quarterly Pest Control',
        short_name: 'Quarterly Pest', category: 'pest_control', billing_type: 'recurring', frequency: 'quarterly', visits_per_year: 4,
      }];

      for (const invRow of [augLatePaidInv, backBilledInv]) {
        mockUpsertProposal.mockClear();
        const scanDb = jest.fn((table) => {
          if (table === 'scheduled_services as s') return makeChain([visit]);
          if (table === 'estimates') return makeChain([septEst]);
          if (table === 'invoices as pi') return makeChain([invRow]);
          if (table === 'services') return makeChain(catalog);
          return makeChain([]);
        });
        const scanRes = await integrityPhase3.scanBasePriceFixProposals({
          runId: `run-${invRow.id}`,
          database: scanDb,
          now: new Date('2026-12-02T14:00:00Z'),
        });
        expect(scanRes).toMatchObject({ created: 1, errors: 0, scanned: 1 });
        expect(mockUpsertProposal).toHaveBeenCalledWith(
          expect.objectContaining({
            resource_id: 'v-late-pay',
            proposed_value: 85,
            evidence: expect.objectContaining({ proof_source: 'accepted_estimate', proof_id: 'est-sept-85' }),
          }),
          expect.any(Object),
        );

        const visitUpdate = jest.fn(async () => 1);
        const applyTrx = Object.assign(
          jest.fn((table) => {
            if (table === 'scheduled_services') {
              return {
                where: jest.fn(() => ({
                  forUpdate: jest.fn(() => ({ noWait: jest.fn(() => ({ first: jest.fn(async () => visit) })) })),
                  update: visitUpdate,
                })),
              };
            }
            if (table === 'customers') return makeChain([], { id: 'c-late-pay', active: true, deleted_at: null, churned_at: null, billing_mode: 'per_visit' });
            if (table === 'invoices as inv' || table === 'scheduled_service_addons') return makeChain([], null);
            if (table === 'estimates') return makeChain([septEst]);
            if (table === 'invoices as pi' || table === 'invoices') return makeChain([invRow]);
            if (table === 'services') return makeChain(catalog);
            if (table === 'data_hygiene_proposals') return makeChain([{ id: `p-${invRow.id}`, status: 'stale' }]);
            return makeChain([]);
          }),
          { fn: { now: jest.fn(() => 'NOW()') }, transaction: async (cb) => cb(applyTrx) },
        );

        const applyRes = await integrityPhase3.applyIntegrityPriceFixProposal({
          trx: applyTrx,
          proposal: {
            id: `p-${invRow.id}`,
            rule_id: integrityPhase3.RULE_PRICE_FIX,
            resource_id: 'v-late-pay',
            scope_id: 'c-late-pay',
            current_value: null,
            proposed_value: 100,
            evidence: { proof_source: 'prior_paid_invoice', proof_id: invRow.id, property_id: 'prop-late-pay' },
          },
          reviewerId: 'admin-1',
          now: new Date('2026-12-02T14:00:00Z'),
        });
        expect(applyRes.outcome).toBe('stale');
        expect(visitUpdate).not.toHaveBeenCalled();
      }
    });

    it('rejects recurring invoice prices for explicitly one-time visits across extract, scan, and approval', async () => {
      process.env.GATE_INTEGRITY_PROPOSAL_BUTTONS = 'true';
      mockFindBillingCoveredVisits.mockResolvedValue(new Map());
      mockFindCompletingCardRequestVisitId.mockResolvedValue(null);
      mockFindEstimateScopedCommitment.mockResolvedValue(null);
      mockUpsertProposal.mockClear();

      expect(integrityPhase3.extractProvenBasePrice({
        invoiceLineItems: [{ description: 'Quarterly Pest Control', amount: 95 }],
        serviceKey: 'pest_control_quarterly',
        serviceType: 'Pest Control',
        isRecurring: false,
      })).toBeNull();

      const oneTimeVisit = {
        id: 'v-onetime-conflict',
        customer_id: 'c-onetime-conflict',
        property_id: 'prop-ot-1',
        service_id: 'svc-1',
        service_key: 'pest_control_quarterly',
        service_key_snapshot: 'pest_control_quarterly',
        service_type: 'Pest Control',
        source_estimate_id: null,
        is_recurring: false,
        recurring_pattern: null,
        scheduled_date: '2099-12-15',
        status: 'pending',
        estimated_price: null,
        is_callback: false,
        followup_included: false,
        prepaid_at: null,
        prepaid_amount: 0,
        annual_prepay_term_id: null,
        billing_mode: 'per_visit',
      };
      const recurringInv = {
        id: 'inv-rec-95',
        customer_id: 'c-onetime-conflict',
        property_id: 'prop-ot-1',
        scheduled_service_id: 'v-prev-rec-1',
        status: 'paid',
        archived_at: null,
        service_date: '2026-10-01',
        created_at: '2026-10-01T14:00:00Z',
        discount_amount: 0,
        subtotal: 95,
        total: 95,
        src_service_key: 'pest_control_quarterly',
        src_service_type: 'Pest Control',
        src_recurring_pattern: 'quarterly',
        src_is_recurring: true,
        line_items: [{ description: 'Quarterly Pest Control', amount: 95 }],
      };
      const catalog = [{
        id: 'svc-1', service_key: 'pest_control_quarterly', name: 'Quarterly Pest Control',
        short_name: 'Quarterly Pest', category: 'pest_control', billing_type: 'recurring', frequency: 'quarterly', visits_per_year: 4,
      }];

      const scanDb = jest.fn((table) => {
        if (table === 'scheduled_services as s') return makeChain([oneTimeVisit]);
        if (table === 'estimates') return makeChain([]);
        if (table === 'invoices as pi') return makeChain([recurringInv]);
        if (table === 'services') return makeChain(catalog);
        return makeChain([]);
      });
      const scanRes = await integrityPhase3.scanBasePriceFixProposals({
        runId: 'run-ot-conflict',
        database: scanDb,
        now: new Date('2026-12-02T14:00:00Z'),
      });
      expect(scanRes).toMatchObject({ created: 0, errors: 0, scanned: 1 });
      expect(mockUpsertProposal).not.toHaveBeenCalled();

      const visitUpdate = jest.fn(async () => 1);
      const applyTrx = Object.assign(
        jest.fn((table) => {
          if (table === 'scheduled_services') {
            return {
              where: jest.fn(() => ({
                forUpdate: jest.fn(() => ({ noWait: jest.fn(() => ({ first: jest.fn(async () => oneTimeVisit) })) })),
                update: visitUpdate,
              })),
            };
          }
          if (table === 'customers') return makeChain([], { id: 'c-onetime-conflict', active: true, deleted_at: null, churned_at: null, billing_mode: 'per_visit' });
          if (table === 'invoices as inv' || table === 'scheduled_service_addons' || table === 'estimates') return makeChain([], null);
          if (table === 'invoices as pi' || table === 'invoices') return makeChain([recurringInv]);
          if (table === 'services') return makeChain(catalog);
          if (table === 'data_hygiene_proposals') return makeChain([{ id: 'p-ot-conflict', status: 'stale' }]);
          return makeChain([]);
        }),
        { fn: { now: jest.fn(() => 'NOW()') }, transaction: async (cb) => cb(applyTrx) },
      );

      const applyRes = await integrityPhase3.applyIntegrityPriceFixProposal({
        trx: applyTrx,
        proposal: {
          id: 'p-ot-conflict',
          rule_id: integrityPhase3.RULE_PRICE_FIX,
          resource_id: 'v-onetime-conflict',
          scope_id: 'c-onetime-conflict',
          current_value: null,
          proposed_value: 95,
          evidence: { proof_source: 'prior_paid_invoice', proof_id: 'inv-rec-95', property_id: 'prop-ot-1' },
        },
        reviewerId: 'admin-1',
        now: new Date('2026-12-02T14:00:00Z'),
      });
      expect(applyRes.outcome).toBe('stale');
      expect(visitUpdate).not.toHaveBeenCalled();
    });

    it('treats same-day date-only back-billed invoice and morning accepted estimate as ambiguous during scan and approval', async () => {
      process.env.GATE_INTEGRITY_PROPOSAL_BUTTONS = 'true';
      mockFindBillingCoveredVisits.mockResolvedValue(new Map());
      mockFindCompletingCardRequestVisitId.mockResolvedValue(null);
      mockFindEstimateScopedCommitment.mockResolvedValue(null);
      mockUpsertProposal.mockClear();

      const visit = {
        id: 'v-same-day-ambig',
        customer_id: 'c-same-day-ambig',
        property_id: 'prop-sda-1',
        service_id: 'svc-1',
        service_key: 'pest_control_quarterly',
        service_key_snapshot: 'pest_control_quarterly',
        service_type: 'Pest Control',
        source_estimate_id: null,
        is_recurring: true,
        recurring_pattern: 'quarterly',
        scheduled_date: '2099-12-15',
        status: 'pending',
        estimated_price: null,
        is_callback: false,
        followup_included: false,
        prepaid_at: null,
        prepaid_amount: 0,
        annual_prepay_term_id: null,
        billing_mode: 'per_visit',
      };
      const morningEst = {
        id: 'est-morning-85',
        customer_id: 'c-same-day-ambig',
        property_id: 'prop-sda-1',
        status: 'accepted',
        accepted_at: '2026-08-15T13:00:00Z',
        created_at: '2026-08-15T13:00:00Z',
        estimate_data: {
          result: {
            recurring: {
              services: [{
                service: 'pest_control_quarterly', name: 'Quarterly Pest Control', visitsPerYear: 4,
                perApp: 85, annualBeforeDiscount: 340, annualAfterDiscount: 340, frequency: 'quarterly',
              }],
            },
          },
        },
      };
      const backBilledSameDayInv = {
        id: 'inv-backbilled-same-day',
        customer_id: 'c-same-day-ambig',
        property_id: 'prop-sda-1',
        scheduled_service_id: 'v-prev-sda',
        status: 'paid',
        archived_at: null,
        service_date: '2026-08-15',
        created_at: '2026-10-15T12:00:00Z',
        paid_at: '2026-10-15T12:05:00Z',
        discount_amount: 0,
        subtotal: 100,
        total: 100,
        src_service_key: 'pest_control_quarterly',
        src_service_type: 'Pest Control',
        src_recurring_pattern: 'quarterly',
        src_is_recurring: true,
        line_items: [{ description: 'Quarterly Pest Control', amount: 100 }],
      };
      const catalog = [{
        id: 'svc-1', service_key: 'pest_control_quarterly', name: 'Quarterly Pest Control',
        short_name: 'Quarterly Pest', category: 'pest_control', billing_type: 'recurring', frequency: 'quarterly', visits_per_year: 4,
      }];

      const scanDb = jest.fn((table) => {
        if (table === 'scheduled_services as s') return makeChain([visit]);
        if (table === 'estimates') return makeChain([morningEst]);
        if (table === 'invoices as pi') return makeChain([backBilledSameDayInv]);
        if (table === 'services') return makeChain(catalog);
        return makeChain([]);
      });
      const scanRes = await integrityPhase3.scanBasePriceFixProposals({
        runId: 'run-same-day-ambig',
        database: scanDb,
        now: new Date('2026-12-02T14:00:00Z'),
      });
      expect(scanRes).toMatchObject({ created: 0, errors: 0, scanned: 1 });
      expect(mockUpsertProposal).not.toHaveBeenCalled();

      for (const candidate of [
        { proposedValue: 100, proofSource: 'prior_paid_invoice', proofId: 'inv-backbilled-same-day' },
        { proposedValue: 85, proofSource: 'accepted_estimate', proofId: 'est-morning-85' },
      ]) {
        const visitUpdate = jest.fn(async () => 1);
        const applyTrx = Object.assign(
          jest.fn((table) => {
            if (table === 'scheduled_services') {
              return {
                where: jest.fn(() => ({
                  forUpdate: jest.fn(() => ({ noWait: jest.fn(() => ({ first: jest.fn(async () => visit) })) })),
                  update: visitUpdate,
                })),
              };
            }
            if (table === 'customers') return makeChain([], { id: 'c-same-day-ambig', active: true, deleted_at: null, churned_at: null, billing_mode: 'per_visit' });
            if (table === 'invoices as inv' || table === 'scheduled_service_addons') return makeChain([], null);
            if (table === 'estimates') return makeChain([morningEst]);
            if (table === 'invoices as pi' || table === 'invoices') return makeChain([backBilledSameDayInv]);
            if (table === 'services') return makeChain(catalog);
            if (table === 'data_hygiene_proposals') return makeChain([{ id: `p-${candidate.proofId}`, status: 'stale' }]);
            return makeChain([]);
          }),
          { fn: { now: jest.fn(() => 'NOW()') }, transaction: async (cb) => cb(applyTrx) },
        );

        const applyRes = await integrityPhase3.applyIntegrityPriceFixProposal({
          trx: applyTrx,
          proposal: {
            id: `p-${candidate.proofId}`,
            rule_id: integrityPhase3.RULE_PRICE_FIX,
            resource_id: 'v-same-day-ambig',
            scope_id: 'c-same-day-ambig',
            current_value: null,
            proposed_value: candidate.proposedValue,
            evidence: { proof_source: candidate.proofSource, proof_id: candidate.proofId, property_id: 'prop-sda-1' },
          },
          reviewerId: 'admin-1',
          now: new Date('2026-12-02T14:00:00Z'),
        });
        expect(applyRes.outcome).toBe('stale');
        expect(visitUpdate).not.toHaveBeenCalled();
      }
    });

    it('rejects conflicting invoice line cadence (without is_recurring) and conflicting source visit cadence across extract, scan, and approval', async () => {
      process.env.GATE_INTEGRITY_PROPOSAL_BUTTONS = 'true';
      mockFindBillingCoveredVisits.mockResolvedValue(new Map());
      mockFindCompletingCardRequestVisitId.mockResolvedValue(null);
      mockFindEstimateScopedCommitment.mockResolvedValue(null);
      mockUpsertProposal.mockClear();

      expect(integrityPhase3.extractProvenBasePrice({
        invoiceLineItems: [{ description: 'Monthly Pest Control', frequency: 'quarterly', amount: 100 }],
        serviceKey: 'pest_control_quarterly',
        serviceType: 'Pest Control',
        recurringPattern: 'quarterly',
        isRecurring: true,
        invoiceSourceContext: {
          serviceKey: 'pest_control_quarterly',
          serviceType: 'Pest Control',
          recurringPattern: 'quarterly',
          isRecurring: true,
        },
      })).toBeNull();

      const quarterlyVisit = {
        id: 'v-conflict-cadence',
        customer_id: 'c-conflict-cadence',
        property_id: 'prop-cc-1',
        service_id: 'svc-1',
        service_key: 'pest_control_quarterly',
        service_key_snapshot: 'pest_control_quarterly',
        service_type: 'Pest Control',
        source_estimate_id: null,
        is_recurring: true,
        recurring_pattern: 'quarterly',
        scheduled_date: '2099-12-15',
        status: 'pending',
        estimated_price: null,
        is_callback: false,
        followup_included: false,
        prepaid_at: null,
        prepaid_amount: 0,
        annual_prepay_term_id: null,
        billing_mode: 'per_visit',
      };
      const lineConflictInv = {
        id: 'inv-line-conflict',
        customer_id: 'c-conflict-cadence',
        property_id: 'prop-cc-1',
        scheduled_service_id: 'v-prev-cc-1',
        status: 'paid',
        archived_at: null,
        service_date: '2026-10-01',
        created_at: '2026-10-01T14:00:00Z',
        discount_amount: 0,
        subtotal: 100,
        total: 100,
        src_service_key: 'pest_control_quarterly',
        src_service_type: 'Pest Control',
        src_recurring_pattern: 'quarterly',
        src_is_recurring: true,
        line_items: [{ description: 'Monthly Pest Control', frequency: 'quarterly', amount: 100 }],
      };
      const srcConflictInv = {
        id: 'inv-src-conflict',
        customer_id: 'c-conflict-cadence',
        property_id: 'prop-cc-1',
        scheduled_service_id: 'v-prev-cc-2',
        status: 'paid',
        archived_at: null,
        service_date: '2026-10-02',
        created_at: '2026-10-02T14:00:00Z',
        discount_amount: 0,
        subtotal: 95,
        total: 95,
        src_service_key: 'pest_control_quarterly',
        src_service_type: 'Pest Control',
        src_recurring_pattern: null,
        src_is_recurring: false,
        line_items: [{ description: 'Quarterly Pest Control', amount: 95 }],
      };
      const catalog = [{
        id: 'svc-1', service_key: 'pest_control_quarterly', name: 'Quarterly Pest Control',
        short_name: 'Quarterly Pest', category: 'pest_control', billing_type: 'recurring', frequency: 'quarterly', visits_per_year: 4,
      }];

      for (const [invRow, proposedAmount] of [[lineConflictInv, 100], [srcConflictInv, 95]]) {
        mockUpsertProposal.mockClear();
        const scanDb = jest.fn((table) => {
          if (table === 'scheduled_services as s') return makeChain([quarterlyVisit]);
          if (table === 'estimates') return makeChain([]);
          if (table === 'invoices as pi') return makeChain([invRow]);
          if (table === 'services') return makeChain(catalog);
          return makeChain([]);
        });
        const scanRes = await integrityPhase3.scanBasePriceFixProposals({
          runId: `run-${invRow.id}`,
          database: scanDb,
          now: new Date('2026-12-02T14:00:00Z'),
        });
        expect(scanRes).toMatchObject({ created: 0, errors: 0, scanned: 1 });
        expect(mockUpsertProposal).not.toHaveBeenCalled();

        const visitUpdate = jest.fn(async () => 1);
        const applyTrx = Object.assign(
          jest.fn((table) => {
            if (table === 'scheduled_services') {
              return {
                where: jest.fn(() => ({
                  forUpdate: jest.fn(() => ({ noWait: jest.fn(() => ({ first: jest.fn(async () => quarterlyVisit) })) })),
                  update: visitUpdate,
                })),
              };
            }
            if (table === 'customers') return makeChain([], { id: 'c-conflict-cadence', active: true, deleted_at: null, churned_at: null, billing_mode: 'per_visit' });
            if (table === 'invoices as inv' || table === 'scheduled_service_addons' || table === 'estimates') return makeChain([], null);
            if (table === 'invoices as pi' || table === 'invoices') return makeChain([invRow]);
            if (table === 'services') return makeChain(catalog);
            if (table === 'data_hygiene_proposals') return makeChain([{ id: `p-${invRow.id}`, status: 'stale' }]);
            return makeChain([]);
          }),
          { fn: { now: jest.fn(() => 'NOW()') }, transaction: async (cb) => cb(applyTrx) },
        );

        const applyRes = await integrityPhase3.applyIntegrityPriceFixProposal({
          trx: applyTrx,
          proposal: {
            id: `p-${invRow.id}`,
            rule_id: integrityPhase3.RULE_PRICE_FIX,
            resource_id: 'v-conflict-cadence',
            scope_id: 'c-conflict-cadence',
            current_value: null,
            proposed_value: proposedAmount,
            evidence: { proof_source: 'prior_paid_invoice', proof_id: invRow.id, property_id: 'prop-cc-1' },
          },
          reviewerId: 'admin-1',
          now: new Date('2026-12-02T14:00:00Z'),
        });
        expect(applyRes.outcome).toBe('stale');
        expect(visitUpdate).not.toHaveBeenCalled();
      }
    });

    it('blocks proposal when equally-recent matching invoices disagree on price', async () => {
      process.env.GATE_INTEGRITY_PROPOSAL_BUTTONS = 'true';
      mockFindBillingCoveredVisits.mockResolvedValue(new Map());
      mockFindCompletingCardRequestVisitId.mockResolvedValue(null);
      mockFindEstimateScopedCommitment.mockResolvedValue(null);
      mockUpsertProposal.mockClear();

      const visit = {
        id: 'v-tied-invs',
        customer_id: 'c-tied-invs',
        property_id: 'prop-ti-1',
        service_id: 'svc-1',
        service_key: 'pest_control_quarterly',
        service_key_snapshot: 'pest_control_quarterly',
        service_type: 'Pest Control',
        source_estimate_id: null,
        is_recurring: true,
        recurring_pattern: 'quarterly',
        scheduled_date: '2099-12-15',
        status: 'pending',
        estimated_price: null,
        is_callback: false,
        followup_included: false,
        prepaid_at: null,
        prepaid_amount: 0,
        annual_prepay_term_id: null,
        billing_mode: 'per_visit',
      };
      const inv95 = {
        id: 'inv-tied-95',
        customer_id: 'c-tied-invs',
        property_id: 'prop-ti-1',
        scheduled_service_id: 'v-prev-ti-1',
        status: 'paid',
        archived_at: null,
        service_date: '2026-08-15',
        created_at: '2026-10-15T12:00:00Z',
        discount_amount: 0,
        subtotal: 95,
        total: 95,
        src_service_key: 'pest_control_quarterly',
        src_service_type: 'Pest Control',
        src_recurring_pattern: 'quarterly',
        src_is_recurring: true,
        line_items: [{ description: 'Quarterly Pest Control', amount: 95 }],
      };
      const inv110 = {
        ...inv95,
        id: 'inv-tied-110',
        scheduled_service_id: 'v-prev-ti-2',
        created_at: '2026-10-14T12:00:00Z',
        subtotal: 110,
        total: 110,
        line_items: [{ description: 'Quarterly Pest Control', amount: 110 }],
      };
      const catalog = [{
        id: 'svc-1', service_key: 'pest_control_quarterly', name: 'Quarterly Pest Control',
        short_name: 'Quarterly Pest', category: 'pest_control', billing_type: 'recurring', frequency: 'quarterly', visits_per_year: 4,
      }];

      const scanDb = jest.fn((table) => {
        if (table === 'scheduled_services as s') return makeChain([visit]);
        if (table === 'estimates') return makeChain([]);
        if (table === 'invoices as pi') return makeChain([inv95, inv110]);
        if (table === 'services') return makeChain(catalog);
        return makeChain([]);
      });
      const scanRes = await integrityPhase3.scanBasePriceFixProposals({
        runId: 'run-tied-invs',
        database: scanDb,
        now: new Date('2026-12-02T14:00:00Z'),
      });
      expect(scanRes).toMatchObject({ created: 0, errors: 0, scanned: 1 });
      expect(mockUpsertProposal).not.toHaveBeenCalled();

      const visitUpdate = jest.fn(async () => 1);
      const applyTrx = Object.assign(
        jest.fn((table) => {
          if (table === 'scheduled_services') {
            return {
              where: jest.fn(() => ({
                forUpdate: jest.fn(() => ({ noWait: jest.fn(() => ({ first: jest.fn(async () => visit) })) })),
                update: visitUpdate,
              })),
            };
          }
          if (table === 'customers') return makeChain([], { id: 'c-tied-invs', active: true, deleted_at: null, churned_at: null, billing_mode: 'per_visit' });
          if (table === 'invoices as inv' || table === 'scheduled_service_addons' || table === 'estimates') return makeChain([], null);
          if (table === 'invoices as pi' || table === 'invoices') return makeChain([inv95, inv110]);
          if (table === 'services') return makeChain(catalog);
          if (table === 'data_hygiene_proposals') return makeChain([{ id: 'p-tied-95', status: 'stale' }]);
          return makeChain([]);
        }),
        { fn: { now: jest.fn(() => 'NOW()') }, transaction: async (cb) => cb(applyTrx) },
      );

      const applyRes = await integrityPhase3.applyIntegrityPriceFixProposal({
        trx: applyTrx,
        proposal: {
          id: 'p-tied-95',
          rule_id: integrityPhase3.RULE_PRICE_FIX,
          resource_id: 'v-tied-invs',
          scope_id: 'c-tied-invs',
          current_value: null,
          proposed_value: 95,
          evidence: { proof_source: 'prior_paid_invoice', proof_id: 'inv-tied-95', property_id: 'prop-ti-1' },
        },
        reviewerId: 'admin-1',
        now: new Date('2026-12-02T14:00:00Z'),
      });
      expect(applyRes.outcome).toBe('stale');
      expect(visitUpdate).not.toHaveBeenCalled();
    });
  });
});
