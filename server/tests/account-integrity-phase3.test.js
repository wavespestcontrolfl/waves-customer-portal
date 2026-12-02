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

const mockFindAvailableSlots = jest.fn();
jest.mock('../services/scheduling/find-time', () => ({
  findAvailableSlots: (...args) => mockFindAvailableSlots(...args),
}));

const mockProbeMoveConflicts = jest.fn();
jest.mock('../services/rebooker', () => ({
  probeMoveConflicts: (...args) => mockProbeMoveConflicts(...args),
}));

const mockAcquireOccupancyLock = jest.fn(async () => {});
jest.mock('../services/scheduling/occupancy', () => ({
  acquireOccupancyLock: (...args) => mockAcquireOccupancyLock(...args),
}));

const mockCreateScheduledService = jest.fn();
jest.mock('../services/booking/create-scheduled-service', () => ({
  createScheduledService: (...args) => mockCreateScheduledService(...args),
}));

const mockRegisterAppointment = jest.fn(async () => ({ id: 'rem-1' }));
jest.mock('../services/appointment-reminders', () => ({
  registerAppointment: (...args) => mockRegisterAppointment(...args),
}));

const mockUpsertProposal = jest.fn(async () => ({ inserted: true, id: 'prop-new' }));
jest.mock('../services/data-hygiene/proposal-store', () => ({
  upsertProposal: (...args) => mockUpsertProposal(...args),
}));

const { enrichUnbilledArrivedAlerts, buildCloseoutUrl } = require('../services/not-closed-out');
const tierButton = require('../services/account-integrity-tier-button');
const integrityPhase3 = require('../services/data-hygiene/integrity-phase3');
const { RERING } = require('../services/admin-alert-retention');
const { _private: { KINDS } } = require('../services/admin-alert-buttons');
const NotificationService = require('../services/notification-service');

function makeChain(rows = [], firstRow = undefined) {
  const chain = {
    join: jest.fn(() => chain),
    leftJoin: jest.fn(() => chain),
    where: jest.fn(() => chain),
    whereIn: jest.fn(() => chain),
    whereNot: jest.fn(() => chain),
    whereNotIn: jest.fn(() => chain),
    whereNull: jest.fn(() => chain),
    whereNotNull: jest.fn(() => chain),
    whereRaw: jest.fn(() => chain),
    modify: jest.fn((fn) => { fn(chain); return chain; }),
    orderBy: jest.fn(() => chain),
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
    select: jest.fn(async () => rows),
    count: jest.fn(() => chain),
    first: jest.fn(async () => (firstRow !== undefined ? firstRow : rows[0] || null)),
    update: jest.fn(() => ({
      returning: jest.fn(async () => (Array.isArray(rows) && rows.length ? rows : [{ id: 'updated-1' }])),
    })),
  };
  return chain;
}

describe('Account Integrity Phase 3 (Option A rescoped)', () => {
  const prevGate = process.env.GATE_INTEGRITY_PROPOSAL_BUTTONS;

  beforeEach(() => {
    jest.clearAllMocks();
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
    });
  });

  describe('Part 2: Morning Bell tier-badge sync (label-only, max 6/day)', () => {
    it('registers integrity_tier_badge handler and RERING entry', () => {
      expect(typeof KINDS.integrity_tier_badge).toBe('function');
      expect(RERING.some((entry) => entry.prefixes.includes('integrity-tier-badge:'))).toBe(true);
    });

    it('detects residential multi-family tier drift and excludes commercial or inactive accounts', () => {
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
        data: { bronze: { discount: 0 }, silver: { discount: 0.05 }, gold: { discount: 0.1 }, platinum: { discount: 0.15 } },
      };
      const mockDb = jest.fn((table) => {
        if (table === 'notifications') {
          notifCalls += 1;
          if (notifCalls === 1) return makeChain([], { count: '4' }); // 4 emitted today -> cap allows 2 more
          return makeChain([]);
        }
        if (table === 'pricing_config') return makeChain([], tierPricingConfig);
        if (table === 'customers') return makeChain(customers);
        if (table.startsWith('scheduled_services')) return makeChain(services);
        return makeChain([]);
      });
      mockNotifyAdmin.mockResolvedValue({ id: 'bell-1' });

      const result = await tierButton.raiseTierBadgeBells({ database: mockDb, now: new Date('2026-12-02T14:00:00Z') });
      expect(result).toEqual({ raised: 2, emittedToday: 6, cap: 6 });
      expect(mockNotifyAdmin).toHaveBeenCalledTimes(2);
      const firstOpts = mockNotifyAdmin.mock.calls[0][3];
      expect(firstOpts.metadata.customerId).toBe('c1');
      expect(firstOpts.metadata.targetTier).toBe('Bronze');
      expect(firstOpts.metadata.buttons.kind).toBe('integrity_tier_badge');
      const secondOpts = mockNotifyAdmin.mock.calls[1][3];
      expect(secondOpts.metadata.customerId).toBe('c2');
      expect(secondOpts.metadata.targetTier).toBe('Silver');
      expect(secondOpts.metadata.buttons).toBeUndefined();
    });

    it('updates ONLY waveguard_tier on zero-discount sync tap and blocks discount-changing tiers', async () => {
      process.env.GATE_INTEGRITY_PROPOSAL_BUTTONS = 'true';
      const tierPricingConfig = {
        data: { bronze: { discount: 0 }, silver: { discount: 0.05 }, gold: { discount: 0.1 }, platinum: { discount: 0.15 } },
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
        customerRow: { id: 'c1', active: true, waveguard_tier: null, waveguard_tier_source: null, billing_mode: 'per_visit', property_type: 'residential' },
        svcRows: [
          { customer_id: 'c1', scheduled_date: '2099-12-10', status: 'pending', is_recurring: true, service_key: 'pest_control_quarterly' },
        ],
      });

      const res = await tierButton._private.runSyncTierBadgeButton({
        row: { id: 'notif-1', metadata: { customerId: 'c1', expectedFromTier: null, targetTier: 'Bronze' } },
        technicianId: 'tech-admin',
        claimedVersion: 'v1',
        database: mockDb,
      });

      expect(res.ok).toBe(true);
      expect(custUpdate).toHaveBeenCalledTimes(1);
      const written = custUpdate.mock.calls[0][0];
      expect(written.waveguard_tier).toBe('Bronze');
      expect(written.monthly_rate).toBeUndefined();
      expect(written.estimated_price).toBeUndefined();
      expect(mockRecordAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
        action: 'integrity.tier_badge_sync',
        resource_id: 'c1',
      }));
      expect(NotificationService.markAdminDone).toHaveBeenCalledTimes(1);

      const { mockDb: discountDb, custUpdate: blockedDiscountUpdate } = buildSyncDb({
        customerRow: { id: 'c2', active: true, waveguard_tier: 'Bronze', waveguard_tier_source: 'auto', billing_mode: 'per_visit', property_type: 'residential' },
        svcRows: [
          { customer_id: 'c2', scheduled_date: '2099-12-10', status: 'pending', is_recurring: true, service_key: 'pest_control_quarterly' },
          { customer_id: 'c2', scheduled_date: '2099-12-11', status: 'pending', is_recurring: true, service_key: 'lawn_care_6week' },
        ],
      });
      const discountBlocked = await tierButton._private.runSyncTierBadgeButton({
        row: { id: 'notif-discount', metadata: { customerId: 'c2', expectedFromTier: 'Bronze', targetTier: 'Silver' } },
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
    it('strips $99 setup fee and 2.9% card surcharge without division and rejects ambiguous invoices', () => {
      const est = integrityPhase3.extractProvenBasePrice({
        estimateItems: [
          { service: 'waveguard_setup', name: 'WaveGuard Setup Fee', price: 99 },
          { service: 'pest_control_quarterly', name: 'Quarterly Pest Control', perVisit: 95 },
        ],
        serviceKey: 'pest_control_quarterly',
        serviceType: 'Pest Control',
      });
      expect(est).toEqual({
        amount: 95,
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
        paidInvoices = [{ id: 'inv-proof-1', customer_id: 'c1', property_id: 'prop-1', line_items: [{ description: 'Quarterly Pest Control', amount: 95 }] }],
        estimates = [],
        activeProps = [{ id: 'prop-1', customer_id: 'c1' }],
      } = {}) => {
        const trx = Object.assign(
          jest.fn((table) => {
            if (table === 'scheduled_services') {
              return {
                where: jest.fn(() => ({
                  forUpdate: jest.fn(() => ({
                    noWait: jest.fn(() => ({
                      first: jest.fn(async () => visitRow),
                    })),
                  })),
                  update: visitUpdate,
                })),
              };
            }
            if (table === 'customers') return makeChain([], customerRow);
            if (table === 'invoices as inv') return makeChain(invoiceExists ? [invoiceExists] : [], invoiceExists);
            if (table === 'scheduled_service_addons') return makeChain(addonExists ? [addonExists] : [], addonExists);
            if (table === 'invoices as pi') return makeChain(paidInvoices);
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
  });

  describe('Part 4: Silent recurring slot booking (sendConfirmation: false)', () => {
    it('preserves cadence rules for month-end dates and monthly_nth_weekday', () => {
      expect(integrityPhase3.nextTargetDate(
        { scheduled_date: '2025-01-31' },
        { recurring_pattern: 'monthly' },
        '2025-02-01',
      )).toBe('2025-02-28');

      expect(integrityPhase3.nextTargetDate(
        { scheduled_date: '2026-01-13' },
        { recurring_pattern: 'monthly_nth_weekday', recurring_nth: 2, recurring_weekday: 2 },
        '2026-01-15',
      )).toBe('2026-02-10');

      const seasonalFeb = integrityPhase3.nextTargetDate(
        { scheduled_date: '2026-10-15' },
        { recurring_pattern: 'seasonal_feb_oct' },
        '2026-12-02',
      );
      expect(seasonalFeb).toMatch(/^2027-02-/);

      expect(integrityPhase3.nextTargetDate(
        { scheduled_date: '2026-10-01' },
        { recurring_pattern: 'monthly', skip_weekends: true },
        '2026-12-04',
      )).toBe('2026-12-07');
    });

    it('proposes drive-checked slots with non-null resource_id and verifies ongoing series + travel under lock', async () => {
      process.env.GATE_INTEGRITY_PROPOSAL_BUTTONS = 'true';
      mockFindAvailableSlots.mockResolvedValue({
        slots: [{
          date: '2099-12-15',
          start_time: '09:00:00',
          end_time: '10:00:00',
          technician: { id: 'tech-1', name: 'Tech One' },
          detour_minutes: 8,
          total_drive_minutes: 22,
        }],
      });
      mockProbeMoveConflicts.mockResolvedValue({ rows: [] });

      const mockDb = jest.fn((table) => {
        if (table === 'customers') {
          return makeChain([{ id: 'c1', first_name: 'Sample', last_name: 'Customer', lat: 27.49, lng: -82.57, property_type: 'residential' }]);
        }
        if (table.startsWith('scheduled_services')) {
          return makeChain([
            {
              id: 'v-done', customer_id: 'c1', property_id: 'prop-1', service_id: 'svc-1', service_type: 'Pest Control',
              service_key: 'pest_control_quarterly', scheduled_date: '2026-09-01', status: 'completed',
              is_recurring: true, recurring_pattern: 'quarterly', recurring_ongoing: true,
              service_address_line1: '200 Second St', service_address_city: 'Sarasota', service_address_state: 'FL', service_address_zip: '34236',
              estimated_price: 95, estimated_duration_minutes: 45, default_duration_minutes: 45,
            },
          ]);
        }
        return makeChain([]);
      });

      const scanRes = await integrityPhase3.scanRecurringSlotProposals({
        runId: 'run-1',
        database: mockDb,
        now: new Date('2026-12-02T14:00:00Z'),
      });
      expect(scanRes.created).toBe(1);
      expect(mockUpsertProposal).toHaveBeenCalledWith(
        expect.objectContaining({
          rule_id: integrityPhase3.RULE_RECURRING_SLOT,
          resource_id: 'v-done',
          proposed_value: expect.objectContaining({
            scheduled_date: '2099-12-15',
            window_start: '09:00:00',
            window_end: '10:00:00',
            technician_id: 'tech-1',
            service_address_line1: '200 Second St',
          }),
          evidence: expect.objectContaining({ send_confirmation: false, drive_minutes: 8 }),
        }),
        expect.any(Object),
      );

      mockCreateScheduledService.mockResolvedValue({
        id: 'visit-booked-1', scheduled_date: '2099-12-15', window_start: '09:00:00', window_end: '10:00:00', technician_id: 'tech-1',
      });
      const buildSlotTrx = ({
        ongoing = true,
        propertyType = 'residential',
        waveguardTier = null,
        lat = 27.49,
        lng = -82.57,
      } = {}) => {
        const trxRaw = jest.fn(async () => ({ rows: [] }));
        const trx = Object.assign(
          jest.fn((table) => {
            if (table === 'customers') {
              return makeChain([], {
                id: 'c1', first_name: 'Sample', active: true, deleted_at: null, churned_at: null, service_paused_at: null,
                sms_enabled: true, pipeline_stage: 'active_customer', property_type: propertyType, waveguard_tier: waveguardTier, lat, lng,
              });
            }
            if (table === 'customer_properties') return makeChain([], lat == null || lng == null ? null : { lat, lng });
            if (table === 'scheduled_services') {
              return makeChain([
                {
                  id: 'v-done', status: 'completed', scheduled_date: '2026-09-01', is_recurring: true, recurring_ongoing: ongoing,
                  property_id: 'prop-1', service_address_line1: '200 Second St', service_address_city: 'Sarasota',
                  service_address_state: 'FL', service_address_zip: '34236',
                },
              ], null);
            }
            if (table === 'plan_holds' || table === 'recurring_plan_alerts') return makeChain([], null);
            if (table === 'data_hygiene_proposals') return makeChain([{ id: 'p2', status: 'approved', resource_id: 'visit-booked-1' }]);
            return makeChain([]);
          }),
          { fn: { now: jest.fn(() => 'NOW()') }, raw: trxRaw },
        );
        return { trx, trxRaw };
      };

      const { trx, trxRaw } = buildSlotTrx({ ongoing: true });
      const applyRes = await integrityPhase3.applyIntegrityRecurringSlotProposal({
        trx,
        proposal: {
          id: 'p2',
          rule_id: integrityPhase3.RULE_RECURRING_SLOT,
          rule_version: 'v1',
          source: 'cross-record-backfill',
          field: '_book_recurring_slot',
          resource_type: 'scheduled_service',
          resource_id: 'v-done',
          scope_type: 'customer',
          scope_id: 'c1',
          proposed_value: {
            scheduled_date: '2099-12-15',
            window_start: '09:00:00',
            window_end: '10:00:00',
            technician_id: 'tech-1',
            service_type: 'Pest Control',
            recurring_pattern: 'quarterly',
            recurring_parent_id: 'v-done',
            service_address_line1: '200 Second St',
            estimated_price: 95,
          },
        },
        reviewerId: 'admin-1',
        now: new Date('2026-12-02T14:00:00Z'),
      });

      expect(applyRes.outcome).toBe('applied');
      expect(trxRaw).toHaveBeenCalledWith(
        'SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?::text))',
        ['recurring-series-maintenance', 'v-done'],
      );
      expect(mockAcquireOccupancyLock).toHaveBeenCalledWith(trx, '2099-12-15');
      expect(mockProbeMoveConflicts).toHaveBeenCalledWith(expect.objectContaining({
        travel: { lat: 27.49, lng: -82.57, serviceType: 'Pest Control' },
      }));
      expect(mockCreateScheduledService).toHaveBeenCalledWith(expect.objectContaining({
        trx,
        insertData: expect.objectContaining({
          scheduled_date: '2099-12-15',
          customer_id: 'c1',
          status: 'pending',
          service_address_line1: '200 Second St',
        }),
        cols: expect.objectContaining({ source_action: expect.any(Object) }),
        source: { sourceAction: 'integrity_phase3' },
        idempotencyKey: 'integrity-phase3-slot:p2',
      }));

      const endedSeriesRes = await integrityPhase3.applyIntegrityRecurringSlotProposal({
        trx: buildSlotTrx({ ongoing: false }).trx,
        proposal: {
          id: 'p-ended',
          rule_id: integrityPhase3.RULE_RECURRING_SLOT,
          scope_id: 'c1',
          proposed_value: {
            scheduled_date: '2099-12-15',
            window_start: '09:00:00',
            window_end: '10:00:00',
            technician_id: 'tech-1',
            service_type: 'Pest Control',
            recurring_parent_id: 'v-done',
          },
        },
        reviewerId: 'admin-1',
        now: new Date('2026-12-02T14:00:00Z'),
      });
      expect(endedSeriesRes.outcome).toBe('stale');

      const offSeasonRes = await integrityPhase3.applyIntegrityRecurringSlotProposal({
        trx,
        proposal: {
          id: 'p-offseason',
          rule_id: integrityPhase3.RULE_RECURRING_SLOT,
          scope_id: 'c1',
          proposed_value: {
            scheduled_date: '2099-12-15',
            window_start: '09:00:00',
            window_end: '10:00:00',
            service_type: 'Mosquito Control',
            recurring_pattern: 'seasonal_feb_oct',
          },
        },
        reviewerId: 'admin-1',
        now: new Date('2026-12-02T14:00:00Z'),
      });
      expect(offSeasonRes.outcome).toBe('stale');

      const commercialRes = await integrityPhase3.applyIntegrityRecurringSlotProposal({
        trx: buildSlotTrx({ propertyType: 'commercial' }).trx,
        proposal: {
          id: 'p-comm',
          rule_id: integrityPhase3.RULE_RECURRING_SLOT,
          scope_id: 'c1',
          proposed_value: {
            scheduled_date: '2099-12-15',
            window_start: '09:00:00',
            window_end: '10:00:00',
            service_type: 'Pest Control',
            recurring_parent_id: 'v-done',
          },
        },
        reviewerId: 'admin-1',
        now: new Date('2026-12-02T14:00:00Z'),
      });
      expect(commercialRes.outcome).toBe('stale');

      const missingCoordsRes = await integrityPhase3.applyIntegrityRecurringSlotProposal({
        trx: buildSlotTrx({ lat: null, lng: null }).trx,
        proposal: {
          id: 'p-nocoord',
          rule_id: integrityPhase3.RULE_RECURRING_SLOT,
          scope_id: 'c1',
          proposed_value: {
            scheduled_date: '2099-12-15',
            window_start: '09:00:00',
            window_end: '10:00:00',
            service_type: 'Pest Control',
            recurring_parent_id: 'v-done',
          },
        },
        reviewerId: 'admin-1',
        now: new Date('2026-12-02T14:00:00Z'),
      });
      expect(missingCoordsRes.outcome).toBe('stale');

      const weekendSkipRes = await integrityPhase3.applyIntegrityRecurringSlotProposal({
        trx,
        proposal: {
          id: 'p-sat',
          rule_id: integrityPhase3.RULE_RECURRING_SLOT,
          scope_id: 'c1',
          proposed_value: {
            scheduled_date: '2026-12-05',
            window_start: '09:00:00',
            window_end: '10:00:00',
            service_type: 'Pest Control',
            skip_weekends: true,
          },
        },
        reviewerId: 'admin-1',
        now: new Date('2026-12-02T14:00:00Z'),
      });
      expect(weekendSkipRes.outcome).toBe('stale');

      mockFindAvailableSlots.mockResolvedValueOnce({ slots: [] });
      const travelInfeasibleRes = await integrityPhase3.applyIntegrityRecurringSlotProposal({
        trx,
        proposal: {
          id: 'p3',
          rule_id: integrityPhase3.RULE_RECURRING_SLOT,
          scope_id: 'c1',
          proposed_value: {
            scheduled_date: '2099-12-15',
            window_start: '09:00:00',
            window_end: '10:00:00',
            technician_id: 'tech-1',
            service_type: 'Pest Control',
          },
        },
        reviewerId: 'admin-1',
        now: new Date('2026-12-02T14:00:00Z'),
      });
      expect(travelInfeasibleRes.outcome).toBe('stale');

      const elapsedRes = await integrityPhase3.applyIntegrityRecurringSlotProposal({
        trx,
        proposal: {
          id: 'p-old',
          rule_id: integrityPhase3.RULE_RECURRING_SLOT,
          scope_id: 'c1',
          proposed_value: {
            scheduled_date: '2026-12-01',
            window_start: '09:00:00',
            window_end: '10:00:00',
            service_type: 'Pest Control',
          },
        },
        reviewerId: 'admin-1',
        now: new Date('2026-12-02T14:00:00Z'),
      });
      expect(elapsedRes.outcome).toBe('stale');

      await integrityPhase3.registerSilentAppointmentPostCommit(applyRes.postCommit);
      expect(mockRegisterAppointment).toHaveBeenCalledWith(
        'visit-booked-1',
        'c1',
        expect.any(Date),
        'Pest Control',
        'integrity_phase3',
        expect.objectContaining({ sendConfirmation: false, fromCommittedRow: true }),
      );
    });
  });
});
