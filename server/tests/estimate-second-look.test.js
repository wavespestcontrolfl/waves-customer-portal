'use strict';

jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));
jest.mock('../services/estimate-conversion-guard', () => ({
  customerConvertedSince: jest.fn(async () => ({ converted: false })),
}));
jest.mock('../services/estimate-conversion-since', () => ({
  leadConvertedSince: jest.fn(async () => ({ converted: false })),
  phoneConvertedSince: jest.fn(async () => ({ converted: false })),
}));
jest.mock('../services/estimate-extension', () => {
  const actual = jest.requireActual('../services/estimate-extension');
  return {
    ...actual,
    extendEstimate: jest.fn(async () => ({
      newExpiry: new Date('2026-12-13T12:00:00Z'),
      status: 'viewed',
      smsResult: { sent: false, reason: 'silent' },
      emailResult: { sent: false, reason: 'silent' },
    })),
    fixedBidBlocksExtension: jest.fn(async () => false),
    extensionDeliverableUnderGate: jest.fn(async () => true),
  };
});
jest.mock('../services/email-template-library', () => ({
  activeSuppressionFor: jest.fn(async () => null),
  sendTemplate: jest.fn(async () => ({
    sent: true,
    providerAttempted: true,
    providerAccepted: true,
    message: { id: 'email-msg-1' },
  })),
  redactEmailAddresses: jest.fn((msg) => String(msg || '').replace(/[^\s@]+@[^\s@]+\.[^\s@]+/g, '[redacted-email]')),
  thrownSendDeliveryOutcome: jest.fn((err) => (err?.providerHandoffStarted ? 'uncertain' : 'not_sent')),
  validationFor: jest.requireActual('../services/email-template-library').validationFor,
}));
jest.mock('../services/short-url', () => ({
  shortenOrPassthrough: jest.fn(async (url) => url),
}));
jest.mock('../services/estimate-lead-linkage', () => ({
  leadIdForEstimate: jest.fn(async () => null),
}));
jest.mock('../services/partner-referral-comms-hold', () => ({
  hasHeldPartnerReferralLead: jest.fn(async () => false),
  hasHeldPartnerReferralForEstimate: jest.fn(async () => false),
}));

const express = require('express');
const db = require('../models/db');
const { customerConvertedSince } = require('../services/estimate-conversion-guard');
const { leadConvertedSince, phoneConvertedSince } = require('../services/estimate-conversion-since');
const { leadIdForEstimate } = require('../services/estimate-lead-linkage');
const {
  extendEstimate,
  fixedBidBlocksExtension,
  extensionDeliverableUnderGate,
  didExtensionIncreasePrice,
} = require('../services/estimate-extension');
const EmailTemplateLibrary = require('../services/email-template-library');
const {
  listSecondLookCandidates,
  approveAndSendSecondLook,
  _private,
} = require('../services/estimate-second-look');
const migration = require('../models/migrations/20261129030000_estimate_second_look');

const NOW = new Date('2026-11-29T12:00:00Z');
const UUID_1 = '11111111-1111-4111-8111-111111111111';
const UUID_2 = '22222222-2222-4222-8222-222222222222';
const UUID_3 = '33333333-3333-4333-8333-333333333333';
const UUID_4 = '44444444-4444-4444-8444-444444444444';
const UUID_5 = '55555555-5555-4555-8555-555555555555';

function makeChain({
  rows = [],
  firstRow = null,
  returningRows = [],
  insertError = null,
  updateError = null,
  selectError = null,
  onUpdate = null,
} = {}) {
  const q = {};
  const chainMethods = [
    'where', 'whereNull', 'whereNotNull', 'whereIn', 'whereNotIn',
    'whereRaw', 'andWhere', 'orWhere', 'orWhereRaw', 'leftJoin',
    'orderBy', 'limit', 'forUpdate',
  ];
  for (const method of chainMethods) {
    q[method] = jest.fn(() => q);
  }
  q.select = jest.fn(() => (selectError ? Promise.reject(selectError) : Promise.resolve(rows)));
  q.first = jest.fn(() => (selectError ? Promise.reject(selectError) : Promise.resolve(firstRow)));
  q.insert = jest.fn(() => ({
    returning: jest.fn(() => (insertError ? Promise.reject(insertError) : Promise.resolve(returningRows))),
  }));
  q.update = jest.fn((patch) => {
    if (onUpdate) onUpdate(patch);
    return updateError ? Promise.reject(updateError) : Promise.resolve(1);
  });
  q.then = (resolve, reject) => (selectError ? Promise.reject(selectError) : Promise.resolve(rows)).then(resolve, reject);
  return q;
}

function makeEstimate(overrides = {}) {
  return {
    id: UUID_1,
    customer_id: null,
    status: 'expired',
    category: 'RESIDENTIAL',
    estimate_data: {
      result: {
        recurring: {
          services: [{ service: 'pest', mo: 55 }],
          grandTotal: 55,
        },
        oneTime: { membershipFee: 0, total: 0 },
        totals: { year1: 660 },
      },
    },
    address: '100 Palm Ave, Sarasota, FL 34236',
    customer_name: 'Jordan Sampleton',
    customer_email: 'jordan.home@example.invalid',
    customer_phone: '+19415550101',
    service_interest: 'Pest Control',
    monthly_total: 55,
    annual_total: 660,
    onetime_total: 0,
    token: 'tok-valid-1',
    sent_at: new Date('2026-10-20T15:00:00Z').toISOString(),
    viewed_at: new Date('2026-10-21T15:00:00Z').toISOString(),
    view_count: 2,
    expires_at: new Date('2026-11-05T15:00:00Z').toISOString(),
    created_at: new Date('2026-10-20T14:00:00Z').toISOString(),
    archived_at: null,
    disposition: 'expired_viewed',
    disposition_source: 'system',
    followup_expiring_sent: true,
    pricing_drift: { hasDrift: false, annualDelta: 0, monthlyDelta: 0, onetimeDelta: 0 },
    pricing_version: 'v4.2',
    pricing_authority: 'SERVER',
    estimate_group_id: null,
    ...overrides,
  };
}

describe('estimate-second-look service', () => {
  const savedGate = process.env.GATE_ESTIMATE_SECOND_LOOK;

  beforeEach(() => {
    jest.clearAllMocks();
    delete process.env.GATE_ESTIMATE_SECOND_LOOK;
    db.transaction = jest.fn(async (cb) => cb(db));
    db.raw = jest.fn(async () => ({ rows: [] }));
    customerConvertedSince.mockResolvedValue({ converted: false });
    leadConvertedSince.mockResolvedValue({ converted: false });
    phoneConvertedSince.mockResolvedValue({ converted: false });
    leadIdForEstimate.mockResolvedValue(null);
    fixedBidBlocksExtension.mockResolvedValue(false);
    extensionDeliverableUnderGate.mockResolvedValue(true);
    EmailTemplateLibrary.activeSuppressionFor.mockResolvedValue(null);
    EmailTemplateLibrary.sendTemplate.mockResolvedValue({
      sent: true,
      providerAttempted: true,
      providerAccepted: true,
      message: { id: 'email-msg-1' },
    });
    extendEstimate.mockResolvedValue({
      newExpiry: new Date('2026-12-13T12:00:00Z'),
      status: 'viewed',
      smsResult: { sent: false, reason: 'silent' },
      emailResult: { sent: false, reason: 'silent' },
    });
  });

  afterAll(() => {
    if (savedGate === undefined) delete process.env.GATE_ESTIMATE_SECOND_LOOK;
    else process.env.GATE_ESTIMATE_SECOND_LOOK = savedGate;
  });

  describe('listSecondLookCandidates filtering & fail-closed guards', () => {
    test('excludes commercial, termite, grouped, staff-loss, recipient-mismatch, unknown, manual-review, opted-out, internal, archived, converted, and dual-group suppressed quotes', async () => {
      const candidatesPool = [
        makeEstimate({ id: UUID_1, customer_id: 'cust-ok', customer_email: 'eligible@example.invalid' }),
        makeEstimate({ id: 'a0000000-0000-4000-8000-000000000001', category: 'COMMERCIAL', customer_email: 'comm@example.invalid' }),
        makeEstimate({
          id: 'a0000000-0000-4000-8000-000000000002',
          customer_email: 'comm-line@example.invalid',
          estimate_data: { result: { recurring: { services: [{ service: 'commercial_pest', mo: 180 }] } } },
        }),
        makeEstimate({
          id: 'a0000000-0000-4000-8000-000000000003',
          customer_email: 'termite@example.invalid',
          estimate_data: { result: { recurring: { services: [{ service: 'termite', mo: 90 }] } } },
        }),
        makeEstimate({
          id: 'a0000000-0000-4000-8000-000000000004',
          customer_email: 'unknown@example.invalid',
          service_interest: null,
          estimate_data: {},
        }),
        makeEstimate({
          id: 'a0000000-0000-4000-8000-000000000005',
          customer_email: 'manual@example.invalid',
          estimate_data: { result: { recurring: { services: [{ service: 'pest', mo: 60, requiresManualReview: true }] } } },
        }),
        makeEstimate({
          id: 'a0000000-0000-4000-8000-000000000006',
          customer_email: 'optout@example.invalid',
          estimate_data: {
            noEngagementAutomation: true,
            result: { recurring: { services: [{ service: 'pest', mo: 60 }] } },
          },
        }),
        makeEstimate({ id: 'a0000000-0000-4000-8000-000000000007', customer_email: 'staff@wavespestcontrol.com' }),
        makeEstimate({ id: 'a0000000-0000-4000-8000-000000000008', archived_at: '2026-11-01T00:00:00Z', customer_email: 'arch@example.invalid' }),
        makeEstimate({ id: 'a0000000-0000-4000-8000-000000000009', disposition: 'converted_other_path', customer_email: 'won@example.invalid' }),
        makeEstimate({ id: 'a0000000-0000-4000-8000-000000000010', customer_email: 'suppressed-mkt@example.invalid' }),
        makeEstimate({ id: 'a0000000-0000-4000-8000-000000000011', customer_email: 'converted@example.invalid', customer_id: 'cust-conv' }),
        makeEstimate({ id: 'a0000000-0000-4000-8000-000000000012', customer_email: 'emailoff@example.invalid', customer_id: 'cust-off' }),
        makeEstimate({ id: 'a0000000-0000-4000-8000-000000000013', customer_email: 'cooldown@example.invalid' }),
        // Fix 5: grouped estimate
        makeEstimate({ id: 'a0000000-0000-4000-8000-000000000014', estimate_group_id: 'grp-1', customer_email: 'grouped@example.invalid' }),
        // Fix 9: staff-classified losses
        makeEstimate({ id: 'a0000000-0000-4000-8000-000000000015', disposition: 'declined_competitor', disposition_source: 'staff', customer_email: 'comp@example.invalid' }),
        makeEstimate({ id: 'a0000000-0000-4000-8000-000000000016', disposition: 'invalid_lead', disposition_source: 'staff', customer_email: 'badlead@example.invalid' }),
        // Fix 1: customer email mismatch & soft-deleted customer
        makeEstimate({ id: 'a0000000-0000-4000-8000-000000000017', customer_id: 'cust-mismatch', customer_email: 'old-addr@example.invalid' }),
        makeEstimate({ id: 'a0000000-0000-4000-8000-000000000018', customer_id: 'cust-deleted', customer_email: 'deleted@example.invalid' }),
      ];

      EmailTemplateLibrary.activeSuppressionFor.mockImplementation(async (_tmpl, email, groupKey) => (
        email === 'suppressed-mkt@example.invalid' && groupKey === 'marketing_nurture'
          ? { suppression_type: 'unsubscribe', group_key: 'marketing_nurture' }
          : null
      ));
      customerConvertedSince.mockImplementation(async (est) => (
        est.customer_id === 'cust-conv' ? { converted: true, reason: 'paid-invoice' } : { converted: false }
      ));

      const customersById = {
        'cust-ok': { id: 'cust-ok', email: 'ELIGIBLE@example.invalid', phone: '941-555-0190', deleted_at: null },
        'cust-conv': { id: 'cust-conv', email: 'converted@example.invalid', phone: '941-555-0191', deleted_at: null },
        'cust-off': { id: 'cust-off', email: 'emailoff@example.invalid', phone: '941-555-0192', deleted_at: null },
        'cust-mismatch': { id: 'cust-mismatch', email: 'new-addr@example.invalid', phone: '941-555-0193', deleted_at: null },
        'cust-deleted': { id: 'cust-deleted', email: 'deleted@example.invalid', phone: '941-555-0194', deleted_at: '2026-11-10T00:00:00Z' },
        'cust-dnc': { id: 'cust-dnc', email: 'dnc-home@example.invalid', phone: '(941) 555-0199', deleted_at: null },
      };

      candidatesPool.push(
        makeEstimate({
          id: 'a0000000-0000-4000-8000-000000000019',
          customer_id: 'cust-dnc',
          customer_email: 'dnc-home@example.invalid',
          customer_phone: null,
        }),
      );

      db.mockImplementation((table) => {
        if (table === 'estimates') return makeChain({ rows: candidatesPool });
        if (table === 'estimate_second_look_sends') {
          return makeChain({
            rows: [{ estimate_id: 'other-est', customer_email: 'COOLDOWN@example.invalid', status: 'sent' }],
          });
        }
        if (table === 'customers') {
          let lookupId = null;
          const q = makeChain({ rows: [] });
          q.where = jest.fn((cond) => {
            if (cond && cond.id) lookupId = cond.id;
            return q;
          });
          q.first = jest.fn(async () => customersById[lookupId] || null);
          return q;
        }
        if (table === 'messaging_suppression') {
          let matchedPhone = null;
          const q = makeChain({ firstRow: null });
          q.where = jest.fn((cond) => {
            if (cond?.phone === '+19415550199' && cond?.reason === 'manual_dnc' && cond?.active === true) {
              matchedPhone = cond.phone;
            }
            return q;
          });
          q.first = jest.fn(async () => (matchedPhone ? { phone: matchedPhone } : null));
          return q;
        }
        if (table === 'notification_prefs as np') {
          let sawCustOff = false;
          const q = makeChain();
          q.where = jest.fn((arg) => {
            if (typeof arg === 'function') {
              const sub = {
                where: jest.fn((col, val) => { if (col === 'np.customer_id' && val === 'cust-off') sawCustOff = true; return sub; }),
                orWhere: jest.fn(() => sub),
                orWhereRaw: jest.fn(() => sub),
              };
              arg(sub);
            }
            return q;
          });
          q.first = jest.fn(async () => (sawCustOff ? { customer_id: 'cust-off' } : null));
          return q;
        }
        throw new Error(`Unexpected table ${table}`);
      });

      const res = await listSecondLookCandidates({ now: NOW });
      expect(res.gateLive).toBe(false);
      expect(res.totalEligiblePool).toBe(1);
      expect(res.returnedCount).toBe(1);
      expect(res.candidates.map((c) => c.estimateId)).toEqual([UUID_1]);
      expect(res.candidates[0].city).toBe('Sarasota');
      expect(res.candidates[0].isTech2Pest).toBe(true);
      expect(res.candidates[0].priceStatus).toBe('current');
      expect(res.candidates[0].retryDelivery).toBe(false);
    });

    test('admits recent failed_retryable live quotes with retryDelivery: true (Fix 8)', async () => {
      const retryEst = makeEstimate({
        id: UUID_2,
        status: 'viewed',
        expires_at: new Date('2026-12-10T12:00:00Z').toISOString(),
        customer_email: 'retry-home@example.invalid',
      });
      let estQueryCount = 0;

      db.mockImplementation((table) => {
        if (table === 'estimate_second_look_sends') {
          return makeChain({
            rows: [{
              estimate_id: UUID_2,
              customer_email: 'retry-home@example.invalid',
              status: 'failed_retryable',
              extended_at: '2026-11-28T12:00:00Z',
              created_at: '2026-11-28T12:00:00Z',
            }],
          });
        }
        if (table === 'estimates') {
          estQueryCount += 1;
          return makeChain({ rows: estQueryCount === 1 ? [] : [retryEst] });
        }
        if (table === 'customers') return makeChain({ rows: [] });
        if (table === 'messaging_suppression') return makeChain({ firstRow: null });
        if (table === 'notification_prefs as np') return makeChain({ firstRow: null });
        throw new Error(`Unexpected ${table}`);
      });

      const res = await listSecondLookCandidates({ now: NOW });
      expect(res.returnedCount).toBe(1);
      expect(res.candidates[0]).toMatchObject({
        estimateId: UUID_2,
        retryDelivery: true,
      });
    });

    test('excludes mixed recurring pest quotes carrying one-time termite or commercial lines/flags (Codex R1 Finding 5)', async () => {
      const cleanPestWithFootprintFlag = makeEstimate({
        id: UUID_1,
        customer_email: 'pure-pest@example.invalid',
        estimate_data: {
          inputs: { svcPest: true, svcTrenching: false, trenchingEstimateFromFootprint: true },
          result: { recurring: { services: [{ service: 'pest', mo: 55 }], grandTotal: 55 } },
        },
      });
      const mixedInputsTrenching = makeEstimate({
        id: 'b0000000-0000-4000-8000-000000000001',
        customer_email: 'mix-input@example.invalid',
        estimate_data: {
          inputs: { svcPest: true, svcTrenching: true },
          result: { recurring: { services: [{ service: 'pest', mo: 55 }], grandTotal: 55 } },
        },
      });
      const mixedSpecItems = makeEstimate({
        id: 'b0000000-0000-4000-8000-000000000002',
        customer_email: 'mix-spec@example.invalid',
        estimate_data: {
          result: {
            recurring: { services: [{ service: 'pest', mo: 55 }], grandTotal: 55 },
            oneTime: { specItems: [{ name: 'Liquid Termite Trenching', price: 1400 }] },
          },
        },
      });
      const mixedResultsOneTime = makeEstimate({
        id: 'b0000000-0000-4000-8000-000000000003',
        customer_email: 'mix-results-ot@example.invalid',
        estimate_data: {
          result: {
            recurring: { services: [{ service: 'pest', mo: 55 }], grandTotal: 55 },
            results: { oneTime: { items: [{ label: 'BoraCare Wood Treatment', price: 950 }] } },
          },
        },
      });
      const mixedEngineLineItems = makeEstimate({
        id: 'b0000000-0000-4000-8000-000000000004',
        customer_email: 'mix-engine@example.invalid',
        estimate_data: {
          result: { recurring: { services: [{ service: 'pest', mo: 55 }], grandTotal: 55 } },
          engineResult: { lineItems: [{ serviceKey: 'termite_bait', amount: 1100 }] },
        },
      });
      const mixedSelectedServices = makeEstimate({
        id: 'b0000000-0000-4000-8000-000000000005',
        customer_email: 'mix-selected@example.invalid',
        estimate_data: {
          selectedServices: ['PEST', 'WDO_INSPECTION'],
          result: { recurring: { services: [{ service: 'pest', mo: 55 }], grandTotal: 55 } },
        },
      });
      const mixedQuoteRequired = makeEstimate({
        id: 'b0000000-0000-4000-8000-000000000006',
        customer_email: 'mix-qreq@example.invalid',
        estimate_data: {
          quote_required_services: ['termite_trenching'],
          result: { recurring: { services: [{ service: 'pest', mo: 55 }], grandTotal: 55 } },
        },
      });
      const mixedCommercialEngineLine = makeEstimate({
        id: 'b0000000-0000-4000-8000-000000000007',
        customer_email: 'mix-comm@example.invalid',
        estimate_data: {
          result: { recurring: { services: [{ service: 'pest', mo: 55 }], grandTotal: 55 } },
          engineResult: { lineItems: [{ service: 'pest_commercial_addon', isCommercial: true, amount: 250 }] },
        },
      });
      const mixedTitleTermite = makeEstimate({
        id: 'b0000000-0000-4000-8000-000000000008',
        customer_email: 'mix-title@example.invalid',
        estimate_data: {
          title: 'Pest + Termite Protection Package',
          result: { recurring: { services: [{ service: 'pest', mo: 55 }], grandTotal: 55 } },
        },
      });

      const pool = [
        cleanPestWithFootprintFlag,
        mixedInputsTrenching,
        mixedSpecItems,
        mixedResultsOneTime,
        mixedEngineLineItems,
        mixedSelectedServices,
        mixedQuoteRequired,
        mixedCommercialEngineLine,
        mixedTitleTermite,
      ];

      db.mockImplementation((table) => {
        if (table === 'estimates') return makeChain({ rows: pool });
        if (table === 'estimate_second_look_sends') return makeChain({ rows: [] });
        if (table === 'customers') return makeChain({ rows: [] });
        if (table === 'messaging_suppression') return makeChain({ firstRow: null });
        if (table === 'notification_prefs as np') return makeChain({ firstRow: null });
        throw new Error(`Unexpected ${table}`);
      });

      const res = await listSecondLookCandidates({ now: NOW });
      expect(res.candidates.map((c) => c.estimateId)).toEqual([UUID_1]);

      const cutoff = new Date(NOW.getTime() - 180 * 86400000);
      expect(_private.checkSyncEligibility(mixedInputsTrenching, cutoff)).toEqual({ ok: false, reason: 'termite_held' });
      expect(_private.checkSyncEligibility(mixedSpecItems, cutoff)).toEqual({ ok: false, reason: 'termite_held' });
      expect(_private.checkSyncEligibility(mixedResultsOneTime, cutoff)).toEqual({ ok: false, reason: 'termite_held' });
      expect(_private.checkSyncEligibility(mixedEngineLineItems, cutoff)).toEqual({ ok: false, reason: 'termite_held' });
      expect(_private.checkSyncEligibility(mixedSelectedServices, cutoff)).toEqual({ ok: false, reason: 'termite_held' });
      expect(_private.checkSyncEligibility(mixedQuoteRequired, cutoff)).toEqual({ ok: false, reason: 'termite_held' });
      expect(_private.checkSyncEligibility(mixedCommercialEngineLine, cutoff)).toEqual({ ok: false, reason: 'commercial_excluded' });
      expect(_private.checkSyncEligibility(mixedTitleTermite, cutoff)).toEqual({ ok: false, reason: 'termite_held' });
    });

    test('fails closed when suppression, staff DNC, mailbox prefs, customer verify, conversion guard, or history query errors', async () => {
      const est = makeEstimate({ id: UUID_1, customer_id: 'cust-1' });

      const setupBase = ({ custErr = null, dncErr = null, prefErr = null } = {}) => {
        db.mockImplementation((table) => {
          if (table === 'estimates') return makeChain({ rows: [est] });
          if (table === 'estimate_second_look_sends') return makeChain({ rows: [] });
          if (table === 'customers') {
            return makeChain({
              firstRow: { id: 'cust-1', email: est.customer_email, phone: est.customer_phone, deleted_at: null },
              rows: [],
              selectError: custErr,
            });
          }
          if (table === 'messaging_suppression') return makeChain({ firstRow: null, selectError: dncErr });
          if (table === 'notification_prefs as np') return makeChain({ firstRow: null, selectError: prefErr });
          throw new Error(`Unexpected ${table}`);
        });
      };

      // 1. Customer verify fails -> excluded
      setupBase({ custErr: new Error('cust table down') });
      expect((await listSecondLookCandidates({ now: NOW })).candidates).toEqual([]);

      // 2. Staff DNC lookup fails -> excluded fail-closed
      setupBase({ dncErr: new Error('dnc table down') });
      expect((await listSecondLookCandidates({ now: NOW })).candidates).toEqual([]);

      // 3. Suppression error -> excluded
      setupBase();
      EmailTemplateLibrary.activeSuppressionFor.mockRejectedValueOnce(new Error('db down'));
      expect((await listSecondLookCandidates({ now: NOW })).candidates).toEqual([]);

      // 4. Mailbox notification_prefs error -> excluded
      EmailTemplateLibrary.activeSuppressionFor.mockResolvedValue(null);
      setupBase({ prefErr: new Error('prefs down') });
      expect((await listSecondLookCandidates({ now: NOW })).candidates).toEqual([]);

      // 5. Conversion guard throws -> excluded
      setupBase();
      customerConvertedSince.mockRejectedValueOnce(new Error('pg timeout'));
      expect((await listSecondLookCandidates({ now: NOW })).candidates).toEqual([]);

      // 6. History table read fails -> returns empty fail-closed
      customerConvertedSince.mockResolvedValue({ converted: false });
    leadConvertedSince.mockResolvedValue({ converted: false });
    phoneConvertedSince.mockResolvedValue({ converted: false });
    leadIdForEstimate.mockResolvedValue(null);
      db.mockImplementation((table) => {
        if (table === 'estimates') return makeChain({ rows: [est] });
        if (table === 'estimate_second_look_sends') return makeChain({ selectError: new Error('table unavailable') });
        throw new Error(`Unexpected ${table}`);
      });
      const failedHistory = await listSecondLookCandidates({ now: NOW });
      expect(failedHistory.candidates).toEqual([]);
      expect(failedHistory.totalEligiblePool).toBe(0);
    });
  });

  describe('ranking, Tech #2 priority, email dedupe, and price-review flags', () => {
    test('ranks Tech #2 pest/mosquito/rodent first, then viewed, view_count, value, recency, and dedupes per email', async () => {
      const lawnHighValue = makeEstimate({
        id: UUID_1,
        customer_email: 'lawn@example.invalid',
        estimate_data: { result: { recurring: { services: [{ service: 'lawn', mo: 200 }] } } },
        annual_total: 2400,
        viewed_at: '2026-10-25T12:00:00Z',
        view_count: 10,
        pricing_version: 'LAWN_PRICING_V2_EDGE_PARITY',
      });
      const pestViewedLow = makeEstimate({
        id: UUID_2,
        customer_email: 'same@example.invalid',
        estimate_data: { result: { recurring: { services: [{ service: 'pest', mo: 50 }] } } },
        annual_total: 600,
        viewed_at: '2026-10-22T12:00:00Z',
        view_count: 1,
      });
      const pestViewedHigh = makeEstimate({
        id: UUID_3,
        customer_email: 'SAME@example.invalid',
        estimate_data: { result: { recurring: { services: [{ service: 'mosquito', mo: 70 }] } } },
        annual_total: 840,
        viewed_at: '2026-10-22T12:00:00Z',
        view_count: 4,
      });
      const rodentUnviewed = makeEstimate({
        id: UUID_4,
        customer_email: 'rodent@example.invalid',
        estimate_data: { result: { oneTime: { items: [{ service: 'rodent', price: 950 }] } } },
        monthly_total: 0,
        annual_total: 0,
        onetime_total: 950,
        viewed_at: null,
        view_count: 0,
      });

      db.mockImplementation((table) => {
        if (table === 'estimates') return makeChain({ rows: [lawnHighValue, pestViewedLow, pestViewedHigh, rodentUnviewed] });
        if (table === 'estimate_second_look_sends') return makeChain({ rows: [] });
        if (table === 'customers') return makeChain({ rows: [] });
        if (table === 'messaging_suppression') return makeChain({ firstRow: null });
        if (table === 'notification_prefs as np') return makeChain({ firstRow: null });
        throw new Error(`Unexpected ${table}`);
      });

      const res = await listSecondLookCandidates({ now: NOW, limit: 99, lookbackDays: 999 });
      expect(res.limit).toBe(25);
      expect(res.lookbackDays).toBe(365);
      expect(res.totalEligiblePool).toBe(3);
      expect(res.candidates.map((c) => c.estimateId)).toEqual([UUID_3, UUID_4, UUID_1]);
    });

    test('flags review_price for >60d age, non-zero pricing_drift, or older pricing_version without modifying totals', async () => {
      const oldQuote = makeEstimate({
        id: UUID_1,
        customer_email: 'old@example.invalid',
        sent_at: new Date('2026-09-15T12:00:00Z').toISOString(),
      });
      const driftQuote = makeEstimate({
        id: UUID_2,
        customer_email: 'drift@example.invalid',
        pricing_drift: { hasDrift: true, annualDelta: 45 },
      });
      const oldVersionQuote = makeEstimate({
        id: UUID_3,
        customer_email: 'ver@example.invalid',
        pricing_version: 'v4.1',
      });
      const oldLawnVersion = makeEstimate({
        id: UUID_4,
        customer_email: 'oldlawn@example.invalid',
        estimate_data: { result: { recurring: { services: [{ service: 'lawn', mo: 100 }] } } },
        pricing_version: 'LAWN_PRICING_V2_DENSE_35_FLOOR',
      });
      const freshClean = makeEstimate({
        id: UUID_5,
        customer_email: 'clean@example.invalid',
      });

      db.mockImplementation((table) => {
        if (table === 'estimates') return makeChain({ rows: [oldQuote, driftQuote, oldVersionQuote, oldLawnVersion, freshClean] });
        if (table === 'estimate_second_look_sends') return makeChain({ rows: [] });
        if (table === 'customers') return makeChain({ rows: [] });
        if (table === 'messaging_suppression') return makeChain({ firstRow: null });
        if (table === 'notification_prefs as np') return makeChain({ firstRow: null });
        throw new Error(`Unexpected ${table}`);
      });

      const res = await listSecondLookCandidates({ now: NOW });
      const byId = Object.fromEntries(res.candidates.map((c) => [c.estimateId, c]));

      expect(byId[UUID_1].priceStatus).toBe('review_price');
      expect(byId[UUID_1].quotedValue).toBe(660);
      expect(byId[UUID_2].priceStatus).toBe('review_price');
      expect(byId[UUID_3].priceStatus).toBe('review_price');
      expect(byId[UUID_4].priceStatus).toBe('review_price');
      expect(byId[UUID_5].priceStatus).toBe('current');
      expect(byId[UUID_5].priceNote).toBeNull();
    });
  });

  describe('approveAndSendSecondLook', () => {
    function setupApproveDb({
      est,
      customerRow = null,
      emailCustomerPhones = [],
      dncPhones = [],
      dncError = null,
      cooldownHit = null,
      retryRow = null,
      claimInsertErr = null,
      claimUpdateErr = null,
      updates = [],
      estimateUpdates = [],
    }) {
      const dncSet = new Set(dncPhones);
      let sendsOps = 0;
      db.mockImplementation((table) => {
        if (table === 'estimates') {
          return makeChain({
            firstRow: est,
            onUpdate: (patch) => estimateUpdates.push(patch),
          });
        }
        if (table === 'customers') {
          return makeChain({
            firstRow: customerRow,
            rows: emailCustomerPhones.map((phone) => ({ phone })),
          });
        }
        if (table === 'messaging_suppression') {
          let hitPhone = null;
          const q = makeChain({ firstRow: null, selectError: dncError });
          q.where = jest.fn((cond) => {
            if (cond?.reason === 'manual_dnc' && cond?.active === true && dncSet.has(cond?.phone)) {
              hitPhone = cond.phone;
            }
            return q;
          });
          q.first = jest.fn(() => (
            dncError ? Promise.reject(dncError) : Promise.resolve(hitPhone ? { phone: hitPhone } : null)
          ));
          return q;
        }
        if (table === 'notification_prefs as np') return makeChain({ firstRow: null });
        if (table === 'estimate_second_look_sends') {
          sendsOps += 1;
          // For live retry rows, latestRetryableRowInTx runs first before cooldown check
          const isLiveRetry = ['sent', 'viewed'].includes(est?.status);
          if (isLiveRetry && sendsOps === 1) return makeChain({ firstRow: retryRow });
          const cooldownStep = isLiveRetry ? 2 : 1;
          const insertStep = isLiveRetry ? 3 : 2;
          if (sendsOps === cooldownStep) return makeChain({ firstRow: cooldownHit });
          if (sendsOps === insertStep) {
            return makeChain({
              returningRows: [{ id: 'claim-1', estimate_id: est?.id, status: 'claimed' }],
              insertError: claimInsertErr,
            });
          }
          return makeChain({
            updateError: claimUpdateErr,
            onUpdate: (patch) => updates.push(patch),
          });
        }
        throw new Error(`Unexpected table ${table}`);
      });
    }

    test('hard-blocks with 409 when GATE_ESTIMATE_SECOND_LOOK is off (zero DB calls, zero extensions, zero emails)', async () => {
      const res = await approveAndSendSecondLook({
        estimateIds: [UUID_1],
        performedBy: 'admin@wavespestcontrol.com',
      });
      expect(res).toEqual({
        ok: false,
        gateOff: true,
        statusCode: 409,
        error: 'GATE_ESTIMATE_SECOND_LOOK is off (preview only — zero emails sent).',
      });
      expect(db).not.toHaveBeenCalled();
      expect(extendEstimate).not.toHaveBeenCalled();
      expect(EmailTemplateLibrary.sendTemplate).not.toHaveBeenCalled();
    });

    test('validates estimateIds (rejects empty, invalid UUIDs, or >25 IDs)', async () => {
      process.env.GATE_ESTIMATE_SECOND_LOOK = 'true';
      expect((await approveAndSendSecondLook({ estimateIds: [] })).statusCode).toBe(400);
      expect((await approveAndSendSecondLook({ estimateIds: ['not-a-uuid'] })).statusCode).toBe(400);
      const tooMany = Array.from({ length: 26 }, (_, i) => `11111111-1111-4111-8111-${String(i).padStart(12, '0')}`);
      expect((await approveAndSendSecondLook({ estimateIds: tooMany })).statusCode).toBe(400);
    });

    test('locks email advisory + rows, extends with preserveExpiringSent + refusePriceIncrease, sends under marketing_nurture, and stamps sent', async () => {
      process.env.GATE_ESTIMATE_SECOND_LOOK = 'true';
      const est = makeEstimate({ id: UUID_1, customer_id: 'cust-1' });
      const updates = [];
      setupApproveDb({
        est,
        customerRow: { id: 'cust-1', email: est.customer_email, deleted_at: null },
        updates,
      });

      const res = await approveAndSendSecondLook({
        estimateIds: [UUID_1],
        performedBy: 'owner@wavespestcontrol.com',
        batchKey: 'batch-2026-11-29',
        now: NOW,
      });

      expect(res.ok).toBe(true);
      expect(res.sent).toBe(1);
      expect(db.raw).toHaveBeenCalledWith(
        'SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?))',
        ['estimate-second-look-email', 'jordan.home@example.invalid'],
      );
      expect(extendEstimate).toHaveBeenCalledWith(expect.objectContaining({
        estimate: est,
        days: 14,
        silent: true,
        preserveExpiringSent: true,
        refusePriceIncrease: true,
        refuseStaffLoss: true,
        anchorFromNow: false,
        now: NOW,
        entryPoint: 'estimate_second_look',
        workflow: 'estimate_second_look',
      }));
      expect(EmailTemplateLibrary.sendTemplate).toHaveBeenCalledWith(expect.objectContaining({
        templateKey: 'estimate.second_look',
        to: 'jordan.home@example.invalid',
        suppressionGroupKey: 'marketing_nurture',
        estimateId: UUID_1,
        idempotencyKey: `estimate_second_look:batch-2026-11-29:${UUID_1}`,
        suppressProviderErrorLog: true,
        withProviderHandoff: expect.any(Function),
        categories: expect.arrayContaining(['estimate_followup', 'estimate_second_look']),
        payload: expect.objectContaining({
          first_name: 'Jordan',
          service_label: 'pest control',
          estimate_url: 'https://portal.wavespestcontrol.com/estimate/tok-valid-1',
        }),
      }));
      expect(updates[updates.length - 1]).toMatchObject({
        status: 'sent',
        email_message_id: 'email-msg-1',
        error_message: null,
      });
      expect(updates[updates.length - 1].extended_at).toBeInstanceOf(Date);
    });

    test('skips recipient_email_mismatch under lock when live customers.email changed or customer deleted (Fix 1)', async () => {
      process.env.GATE_ESTIMATE_SECOND_LOOK = 'true';
      const est = makeEstimate({ id: UUID_1, customer_id: 'cust-1', customer_email: 'old@example.invalid' });
      setupApproveDb({
        est,
        customerRow: { id: 'cust-1', email: 'new@example.invalid', deleted_at: null },
      });

      const res = await approveAndSendSecondLook({ estimateIds: [UUID_1], now: NOW });
      expect(res.sent).toBe(0);
      expect(res.skipped).toBe(1);
      expect(res.results[0]).toEqual({ estimateId: UUID_1, status: 'skipped', reason: 'recipient_email_mismatch' });
      expect(extendEstimate).not.toHaveBeenCalled();
      expect(EmailTemplateLibrary.sendTemplate).not.toHaveBeenCalled();
    });

    test('skips grouped estimates and staff-classified loss rows under lock (Fixes 5 & 9)', async () => {
      process.env.GATE_ESTIMATE_SECOND_LOOK = 'true';

      setupApproveDb({ est: makeEstimate({ id: UUID_1, estimate_group_id: 'grp-9' }) });
      const grpRes = await approveAndSendSecondLook({ estimateIds: [UUID_1], now: NOW });
      expect(grpRes.results[0]).toEqual({ estimateId: UUID_1, status: 'skipped', reason: 'grouped_estimate' });

      setupApproveDb({
        est: makeEstimate({ id: UUID_2, disposition: 'declined_competitor', disposition_source: 'staff' }),
      });
      const lossRes = await approveAndSendSecondLook({ estimateIds: [UUID_2], now: NOW });
      expect(lossRes.results[0]).toEqual({ estimateId: UUID_2, status: 'skipped', reason: 'staff_loss_disposition' });
      expect(extendEstimate).not.toHaveBeenCalled();
    });

    test('refuses and skips with price_increased_on_extend without performing any unsafe post-commit rollback write (Codex R1 Finding 1)', async () => {
      process.env.GATE_ESTIMATE_SECOND_LOOK = 'true';
      const est = makeEstimate({ id: UUID_1 });

      // Case A: extendEstimate refuses atomically inside its own FOR UPDATE tx
      const priceErr = Object.assign(new Error('price rose'), { code: 'PRICE_INCREASED_ON_EXTEND', statusCode: 409 });
      extendEstimate.mockRejectedValueOnce(priceErr);
      const updatesA = [];
      const estimateUpdatesA = [];
      setupApproveDb({ est, updates: updatesA, estimateUpdates: estimateUpdatesA });

      const resA = await approveAndSendSecondLook({ estimateIds: [UUID_1], now: NOW });
      expect(resA.skipped).toBe(1);
      expect(resA.results[0]).toEqual({ estimateId: UUID_1, status: 'skipped', reason: 'price_increased_on_extend' });
      expect(updatesA[0]).toMatchObject({ status: 'released', error_message: 'price_increased_on_extend' });
      expect(estimateUpdatesA).toHaveLength(0);
      expect(EmailTemplateLibrary.sendTemplate).not.toHaveBeenCalled();

      // Case B: after extendEstimate commits, estimate-second-look NEVER issues a post-commit UPDATE on estimates
      const updatesB = [];
      const estimateUpdatesB = [];
      setupApproveDb({ est, updates: updatesB, estimateUpdates: estimateUpdatesB });

      const resB = await approveAndSendSecondLook({ estimateIds: [UUID_1], now: NOW });
      expect(resB.sent).toBe(1);
      expect(estimateUpdatesB).toHaveLength(0);
    });

    test('handles ESTIMATE_STAFF_LOSS (409) from extendEstimate when staff recorded a loss after claim commit (Codex R1 Finding 2)', async () => {
      process.env.GATE_ESTIMATE_SECOND_LOOK = 'true';
      const est = makeEstimate({ id: UUID_1 });
      const staffLossErr = Object.assign(
        new Error('Estimate has a staff-recorded loss or terminal disposition.'),
        { code: 'ESTIMATE_STAFF_LOSS', statusCode: 409 },
      );
      extendEstimate.mockRejectedValueOnce(staffLossErr);
      const updates = [];
      setupApproveDb({ est, updates });

      const res = await approveAndSendSecondLook({ estimateIds: [UUID_1], now: NOW });
      expect(res.sent).toBe(0);
      expect(res.skipped).toBe(1);
      expect(res.results[0]).toEqual({
        estimateId: UUID_1,
        status: 'skipped',
        reason: 'staff_loss_disposition',
        statusCode: 409,
      });
      expect(updates[0]).toMatchObject({ status: 'released', error_message: 'staff_loss_disposition' });
      expect(EmailTemplateLibrary.sendTemplate).not.toHaveBeenCalled();
    });

    test('skips staff_dnc under lock when customer phone has an active manual_dnc suppression (Codex R1 Finding 3)', async () => {
      process.env.GATE_ESTIMATE_SECOND_LOOK = 'true';
      const est = makeEstimate({ id: UUID_1, customer_id: 'cust-dnc', customer_phone: null });
      setupApproveDb({
        est,
        customerRow: { id: 'cust-dnc', email: est.customer_email, phone: '(941) 555-0199', deleted_at: null },
        dncPhones: ['+19415550199'],
      });

      const res = await approveAndSendSecondLook({ estimateIds: [UUID_1], now: NOW });
      expect(res.sent).toBe(0);
      expect(res.skipped).toBe(1);
      expect(res.results[0]).toEqual({ estimateId: UUID_1, status: 'skipped', reason: 'staff_dnc' });
      expect(extendEstimate).not.toHaveBeenCalled();
      expect(EmailTemplateLibrary.sendTemplate).not.toHaveBeenCalled();
    });

    test('catches unique collision on either active estimate or active email partial index as already_claimed (Fix 6)', async () => {
      process.env.GATE_ESTIMATE_SECOND_LOOK = 'true';
      const est = makeEstimate({ id: UUID_1 });
      const emailUniqueErr = Object.assign(new Error('duplicate email claim'), {
        code: '23505',
        constraint: 'estimate_second_look_active_email_uidx',
      });
      setupApproveDb({ est, claimInsertErr: emailUniqueErr });

      const res = await approveAndSendSecondLook({ estimateIds: [UUID_1], now: NOW });
      expect(res.sent).toBe(0);
      expect(res.skipped).toBe(1);
      expect(res.results[0]).toEqual({ estimateId: UUID_1, status: 'skipped', reason: 'already_claimed' });
      expect(extendEstimate).not.toHaveBeenCalled();
      expect(EmailTemplateLibrary.sendTemplate).not.toHaveBeenCalled();
    });

    test('refreshes a failed_retryable quote back to ~14 days on a retry 6 days later, and reuses when >= 13.5d remain (Codex R1 Finding 4)', async () => {
      process.env.GATE_ESTIMATE_SECOND_LOOK = 'true';
      const est = makeEstimate({ id: UUID_1 });

      // Attempt 1: extend succeeds, email fails with definite error -> failed_retryable + extended_at
      EmailTemplateLibrary.sendTemplate.mockRejectedValueOnce(new Error('SendGrid 400 for jordan.home@example.invalid'));
      const updates1 = [];
      setupApproveDb({ est, updates: updates1 });

      const res1 = await approveAndSendSecondLook({ estimateIds: [UUID_1], now: NOW });
      expect(res1.failed).toBe(1);
      expect(res1.results[0]).toMatchObject({ estimateId: UUID_1, status: 'failed', reason: 'email_send_failed', retryable: true });
      const finalUpdate1 = updates1[updates1.length - 1];
      expect(finalUpdate1.status).toBe('failed_retryable');
      expect(finalUpdate1.extended_at).toBeInstanceOf(Date);
      expect(finalUpdate1.error_message).not.toContain('jordan.home@example.invalid');

      // Attempt 2: retried 6 days later -> only 8 days left (< 13.5d) -> refreshes expiry to full 14d from NOW
      extendEstimate.mockClear();
      const retrySixDaysLater = new Date(NOW.getTime() + 6 * 86400000);
      const partiallyElapsedEst = makeEstimate({
        id: UUID_1,
        status: 'viewed',
        expires_at: new Date(NOW.getTime() + 14 * 86400000).toISOString(), // 8 days left at retrySixDaysLater
      });
      const updates2 = [];
      setupApproveDb({
        est: partiallyElapsedEst,
        retryRow: { id: 'prior-1', extended_at: NOW.toISOString(), created_at: NOW.toISOString() },
        updates: updates2,
      });

      const res2 = await approveAndSendSecondLook({ estimateIds: [UUID_1], now: retrySixDaysLater });
      expect(res2.sent).toBe(1);
      expect(res2.results[0]).toMatchObject({ estimateId: UUID_1, status: 'sent' });
      expect(res2.results[0].reusedExtension).toBeUndefined();
      expect(extendEstimate).toHaveBeenCalledWith(expect.objectContaining({
        estimate: partiallyElapsedEst,
        days: 14,
        silent: true,
        preserveExpiringSent: true,
        refusePriceIncrease: true,
        refuseStaffLoss: true,
        anchorFromNow: true,
        now: retrySixDaysLater,
      }));
      expect(EmailTemplateLibrary.sendTemplate).toHaveBeenCalledTimes(2);

      // Attempt 3: retried 4 hours later -> 13.83 days left (>= 13.5d) -> reuses extension without calling extendEstimate
      extendEstimate.mockClear();
      const freshReopenedEst = makeEstimate({
        id: UUID_1,
        status: 'viewed',
        expires_at: new Date(NOW.getTime() + (13.8 * 86400000)).toISOString(),
      });
      const updates3 = [];
      setupApproveDb({
        est: freshReopenedEst,
        retryRow: { id: 'prior-2', extended_at: NOW.toISOString(), created_at: NOW.toISOString() },
        updates: updates3,
      });

      const res3 = await approveAndSendSecondLook({ estimateIds: [UUID_1], now: NOW });
      expect(res3.sent).toBe(1);
      expect(res3.results[0]).toMatchObject({ estimateId: UUID_1, status: 'sent', reusedExtension: true });
      expect(extendEstimate).not.toHaveBeenCalled();
    });

    async function simulateSendTemplateWithHandoff(args, onProviderDispatch) {
      let providerBlocked = false;
      let boundaryCheckFailed = false;
      await args.withProviderHandoff(async (database, providerBoundaryCheck) => {
        try {
          if (typeof providerBoundaryCheck === 'function') {
            await providerBoundaryCheck({ database });
          }
        } catch (err) {
          if (err?.providerBoundaryBlocked) {
            providerBlocked = true;
            return;
          }
          if (err?.providerBoundaryCheckFailed) {
            boundaryCheckFailed = true;
            return;
          }
          throw err;
        }
        onProviderDispatch();
      });
      if (providerBlocked) {
        return { sent: false, aborted: true, boundaryBlocked: true, reason: 'provider_boundary_blocked', providerAttempted: false };
      }
      if (boundaryCheckFailed) {
        return { sent: false, aborted: true, boundaryCheckFailed: true, reason: 'provider_boundary_check_failed', providerAttempted: false };
      }
      return { sent: true, providerAttempted: true, providerAccepted: true, message: { id: 'msg-ok' } };
    }

    test('rechecks live estimate eligibility at the email provider boundary and settles skipped (released, never sent/retryable) if accepted or declined after extend (Codex R2 P2)', async () => {
      process.env.GATE_ESTIMATE_SECOND_LOOK = 'true';

      for (const terminalStatus of ['accepted', 'declined']) {
        jest.clearAllMocks();
        const expiredEst = makeEstimate({ id: UUID_1 });
        const postExtendEst = makeEstimate({
          id: UUID_1,
          status: terminalStatus,
          expires_at: new Date(NOW.getTime() + 14 * 86400000).toISOString(),
        });
        let extended = false;
        extendEstimate.mockImplementationOnce(async () => {
          extended = true;
          return {
            newExpiry: new Date(NOW.getTime() + 14 * 86400000),
            status: 'viewed',
            smsResult: { sent: false, reason: 'silent' },
            emailResult: { sent: false, reason: 'silent' },
          };
        });

        const claimUpdates = [];
        let sendsOps = 0;
        db.mockImplementation((table) => {
          if (table === 'estimates') {
            return makeChain({ firstRow: extended ? postExtendEst : expiredEst });
          }
          if (table === 'customers') return makeChain({ rows: [] });
          if (table === 'messaging_suppression') return makeChain({ firstRow: null });
          if (table === 'notification_prefs as np') return makeChain({ firstRow: null });
          if (table === 'scheduled_services') return makeChain({ firstRow: null });
          if (table === 'estimate_checkout_events') return makeChain({ firstRow: null });
          if (table === 'estimate_second_look_sends') {
            sendsOps += 1;
            if (sendsOps === 1) return makeChain({ firstRow: null });
            if (sendsOps === 2) return makeChain({ returningRows: [{ id: `claim-${terminalStatus}`, status: 'claimed' }] });
            return makeChain({ onUpdate: (patch) => claimUpdates.push(patch) });
          }
          throw new Error(`Unexpected table ${table}`);
        });

        let providerDispatched = 0;
        EmailTemplateLibrary.sendTemplate.mockImplementationOnce((args) => (
          simulateSendTemplateWithHandoff(args, () => { providerDispatched += 1; })
        ));

        const res = await approveAndSendSecondLook({ estimateIds: [UUID_1], now: NOW });
        expect(providerDispatched).toBe(0);
        expect(res.sent).toBe(0);
        expect(res.skipped).toBe(1);
        expect(res.failed).toBe(0);
        expect(res.results[0]).toEqual({
          estimateId: UUID_1,
          status: 'skipped',
          reason: `terminal_status:${terminalStatus}`,
          statusCode: 409,
        });
        const finalClaimPatch = claimUpdates[claimUpdates.length - 1];
        expect(finalClaimPatch.status).toBe('released');
        expect(finalClaimPatch.error_message).toBe(`terminal_status:${terminalStatus}`);
      }

      // Transient DB error in provider boundary check -> fails closed without sending and settles failed_retryable
      jest.clearAllMocks();
      const expiredEst = makeEstimate({ id: UUID_1 });
      let extended = false;
      extendEstimate.mockImplementationOnce(async () => {
        extended = true;
        return {
          newExpiry: new Date(NOW.getTime() + 14 * 86400000),
          status: 'viewed',
          smsResult: { sent: false, reason: 'silent' },
          emailResult: { sent: false, reason: 'silent' },
        };
      });
      const infraUpdates = [];
      let sendsOps = 0;
      db.mockImplementation((table) => {
        if (table === 'estimates') {
          return extended
            ? makeChain({ selectError: new Error('pg connection reset') })
            : makeChain({ firstRow: expiredEst });
        }
        if (table === 'customers') return makeChain({ rows: [] });
        if (table === 'messaging_suppression') return makeChain({ firstRow: null });
        if (table === 'notification_prefs as np') return makeChain({ firstRow: null });
        if (table === 'estimate_second_look_sends') {
          sendsOps += 1;
          if (sendsOps === 1) return makeChain({ firstRow: null });
          if (sendsOps === 2) return makeChain({ returningRows: [{ id: 'claim-infra', status: 'claimed' }] });
          return makeChain({ onUpdate: (patch) => infraUpdates.push(patch) });
        }
        throw new Error(`Unexpected table ${table}`);
      });

      let providerDispatched = 0;
      EmailTemplateLibrary.sendTemplate.mockImplementationOnce((args) => (
        simulateSendTemplateWithHandoff(args, () => { providerDispatched += 1; })
      ));
      const infraRes = await approveAndSendSecondLook({ estimateIds: [UUID_1], now: NOW });
      expect(providerDispatched).toBe(0);
      expect(infraRes.failed).toBe(1);
      expect(infraRes.results[0]).toMatchObject({
        estimateId: UUID_1,
        status: 'failed',
        reason: 'provider_boundary_check_failed',
        retryable: true,
      });
      expect(infraUpdates[infraUpdates.length - 1].status).toBe('failed_retryable');
    });

    test('NEVER releases a sent claim if post-send bookkeeping fails, and keeps claim active on uncertain provider handoff', async () => {
      process.env.GATE_ESTIMATE_SECOND_LOOK = 'true';
      const est = makeEstimate({ id: UUID_1 });

      // Post-send bookkeeping failure -> claim stays sent/claimed (never released)
      const bookkeepingUpdates = [];
      let updateIdx = 0;
      let sendsOps = 0;
      db.mockImplementation((table) => {
        if (table === 'estimates') return makeChain({ firstRow: est });
        if (table === 'customers') return makeChain({ rows: [] });
        if (table === 'messaging_suppression') return makeChain({ firstRow: null });
        if (table === 'notification_prefs as np') return makeChain({ firstRow: null });
        if (table === 'estimate_second_look_sends') {
          sendsOps += 1;
          if (sendsOps === 1) return makeChain({ firstRow: null });
          if (sendsOps === 2) return makeChain({ returningRows: [{ id: 'claim-b', status: 'claimed' }] });
          updateIdx += 1;
          // First update is extended_at (succeeds), second is status='sent' (throws)
          return makeChain({
            updateError: updateIdx === 2 ? new Error('db blip') : null,
            onUpdate: (patch) => bookkeepingUpdates.push(patch),
          });
        }
        throw new Error(`Unexpected ${table}`);
      });

      const res = await approveAndSendSecondLook({ estimateIds: [UUID_1], now: NOW });
      expect(res.sent).toBe(1);
      expect(res.results[0]).toMatchObject({ estimateId: UUID_1, status: 'sent', bookkeepingFailed: true });
      expect(bookkeepingUpdates.some((p) => p.status === 'released' || p.status === 'failed')).toBe(false);

      // Uncertain handoff -> stays 'claimed' (status omitted in error patch)
      const uncertainErr = Object.assign(new Error('timeout for jordan.home@example.invalid'), { providerHandoffStarted: true });
      EmailTemplateLibrary.sendTemplate.mockRejectedValueOnce(uncertainErr);
      const uncertainUpdates = [];
      setupApproveDb({ est, updates: uncertainUpdates });
      const uRes = await approveAndSendSecondLook({ estimateIds: [UUID_1], now: NOW });
      expect(uRes.failed).toBe(1);
      expect(uRes.results[0].reason).toBe('uncertain_provider_handoff');
      expect(uncertainUpdates[uncertainUpdates.length - 1].status).toBeUndefined();
      expect(uncertainUpdates[uncertainUpdates.length - 1].error_message).not.toContain('jordan.home@example.invalid');
    });

    it('records a delivered send in the shared follow-up counters and flags a lost record (#8895 r3)', async () => {
      process.env.GATE_ESTIMATE_SECOND_LOOK = 'true';
      const est = makeEstimate({ id: UUID_1, customer_id: 'cust-1' });
      setupApproveDb({
        est,
        customerRow: { id: 'cust-1', email: est.customer_email, deleted_at: null },
        updates: [],
      });
      const res = await approveAndSendSecondLook({ estimateIds: [UUID_1], now: NOW });
      expect(res.sent).toBe(1);
      expect(res.results[0].bookkeepingFailed).toBeUndefined();
      const ledgerCalls = db.raw.mock.calls.filter(([sql]) => String(sql).includes('INSERT INTO estimate_followup_sends'));
      // one repair sweep at batch start + one atomic record after delivery
      expect(ledgerCalls.some(([sql]) => String(sql).includes('last_follow_up_at'))).toBe(true);
      const record = ledgerCalls.find(([, binds]) => Array.isArray(binds) && binds[0] === UUID_1 && String(binds[1]).startsWith('second_look:'));
      expect(record).toBeTruthy();
      expect(record[1][0]).toBe(UUID_1);
      expect(record[1][2]).toBe('estimate.second_look');

      // Both record attempts fail -> still sent, but flagged for the repair sweep.
      db.raw.mockImplementation(async (sql) => {
        if (String(sql).includes('INSERT INTO estimate_followup_sends') && String(sql).includes('VALUES')) {
          throw new Error('db blip');
        }
        return { rows: [] };
      });
      setupApproveDb({
        est,
        customerRow: { id: 'cust-1', email: est.customer_email, deleted_at: null },
        updates: [],
      });
      const failRes = await approveAndSendSecondLook({ estimateIds: [UUID_1], now: NOW });
      expect(failRes.results[0]).toMatchObject({ status: 'sent', bookkeepingFailed: true });
    });

    it('blocks unlinked quotes via leadConvertedSince/phoneConvertedSince at eligibility and provider boundary, and marks customer_mid_checkout failed_retryable (#8895)', async () => {
      process.env.GATE_ESTIMATE_SECOND_LOOK = 'true';
      const unlinked = makeEstimate({ id: UUID_1, customer_id: null, customer_phone: '9415550101' });

      // Won lead blocks claim
      leadIdForEstimate.mockResolvedValueOnce('lead-won-1');
      leadConvertedSince.mockResolvedValueOnce({ converted: true, reason: 'lead-won' });
      setupApproveDb({ est: unlinked, updates: [] });
      const wonRes = await approveAndSendSecondLook({ estimateIds: [UUID_1], now: NOW });
      expect(wonRes).toMatchObject({ sent: 0, skipped: 1, results: [{ estimateId: UUID_1, status: 'skipped', reason: 'customer_converted:lead-won' }] });

      // Phone-matched booking blocks at provider boundary even if customer_id is null
      leadIdForEstimate.mockResolvedValue(null);
      leadConvertedSince.mockResolvedValue({ converted: false });
      phoneConvertedSince.mockResolvedValueOnce({ converted: false }).mockResolvedValueOnce({ converted: true, reason: 'phone-booking' });
      const convUpdates = [];
      let extendedConv = false;
      extendEstimate.mockImplementationOnce(async () => {
        extendedConv = true;
        return {
          newExpiry: new Date(NOW.getTime() + 14 * 86400000),
          status: 'viewed',
          smsResult: { sent: false, reason: 'silent' },
          emailResult: { sent: false, reason: 'silent' },
        };
      });
      let sendsOps = 0;
      db.mockImplementation((table) => {
        if (table === 'estimates') {
          return makeChain({ firstRow: extendedConv ? { ...unlinked, status: 'viewed', expires_at: new Date(NOW.getTime() + 14 * 86400000).toISOString() } : unlinked });
        }
        if (table === 'customers') return makeChain({ rows: [] });
        if (table === 'messaging_suppression') return makeChain({ rows: [] });
        if (table === 'email_suppressions') return makeChain({ firstRow: null });
        if (table === 'notification_prefs as np') return makeChain({ firstRow: null });
        if (table === 'scheduled_services') return makeChain({ firstRow: null });
        if (table === 'estimate_checkout_events') return makeChain({ firstRow: null });
        if (table === 'estimate_second_look_sends') {
          sendsOps += 1;
          if (sendsOps === 1) return makeChain({ firstRow: null });
          if (sendsOps === 2) return makeChain({ returningRows: [{ id: 'claim-phone-conv', status: 'claimed' }] });
          return makeChain({ onUpdate: (patch) => convUpdates.push(patch) });
        }
        throw new Error(`Unexpected table ${table}`);
      });
      let sentAtBoundary = 0;
      EmailTemplateLibrary.sendTemplate.mockImplementationOnce((args) => (
        simulateSendTemplateWithHandoff(args, () => { sentAtBoundary += 1; })
      ));
      const phoneRes = await approveAndSendSecondLook({ estimateIds: [UUID_1], now: NOW });
      expect(sentAtBoundary).toBe(0);
      expect(phoneRes.results[0]).toMatchObject({ estimateId: UUID_1, status: 'skipped', reason: 'customer_converted:phone-booking', statusCode: 409 });
      expect(convUpdates[convUpdates.length - 1].status).toBe('released');

      // customer_mid_checkout veto records failed_retryable (preserving retry eligibility on reopened live estimate)
      phoneConvertedSince.mockResolvedValue({ converted: false });
      const checkoutUpdates = [];
      let extendedHold = false;
      extendEstimate.mockImplementationOnce(async () => {
        extendedHold = true;
        return {
          newExpiry: new Date(NOW.getTime() + 14 * 86400000),
          status: 'viewed',
          smsResult: { sent: false, reason: 'silent' },
          emailResult: { sent: false, reason: 'silent' },
        };
      });
      sendsOps = 0;
      db.mockImplementation((table) => {
        if (table === 'estimates') {
          return makeChain({ firstRow: extendedHold ? { ...unlinked, status: 'viewed', expires_at: new Date(NOW.getTime() + 14 * 86400000).toISOString() } : unlinked });
        }
        if (table === 'customers') return makeChain({ rows: [] });
        if (table === 'messaging_suppression') return makeChain({ rows: [] });
        if (table === 'email_suppressions') return makeChain({ firstRow: null });
        if (table === 'notification_prefs as np') return makeChain({ firstRow: null });
        if (table === 'scheduled_services') return makeChain({ firstRow: null });
        if (table === 'estimate_checkout_events') return makeChain({ firstRow: { id: 'evt-active', created_at: new Date(NOW.getTime() - 60000) } });
        if (table === 'estimate_second_look_sends') {
          sendsOps += 1;
          if (sendsOps === 1) return makeChain({ firstRow: null });
          if (sendsOps === 2) return makeChain({ returningRows: [{ id: 'claim-checkout', status: 'claimed' }] });
          return makeChain({ onUpdate: (patch) => checkoutUpdates.push(patch) });
        }
        throw new Error(`Unexpected table ${table}`);
      });
      EmailTemplateLibrary.sendTemplate.mockImplementationOnce((args) => (
        simulateSendTemplateWithHandoff(args, () => { sentAtBoundary += 1; })
      ));
      const holdRes = await approveAndSendSecondLook({ estimateIds: [UUID_1], now: NOW });
      expect(sentAtBoundary).toBe(0);
      expect(holdRes).toMatchObject({
        sent: 0,
        skipped: 0,
        failed: 1,
        results: [{ estimateId: UUID_1, status: 'failed', reason: 'customer_mid_checkout', retryable: true, statusCode: 409 }],
      });
      expect(checkoutUpdates[checkoutUpdates.length - 1]).toMatchObject({
        status: 'failed_retryable',
        error_message: 'customer_mid_checkout',
      });
    });
  });

  describe('migration template & price-increase helper verification', () => {
    test('estimate.second_look template uses marketing_nurture, honest copy without unverified route claims, and passes validation', () => {
      const t = migration._TEMPLATE;
      expect(t.key).toBe('estimate.second_look');
      expect(t.subject).toBe('Still thinking about {{service_label}} for your home, {{first_name}}?');
      expect(t.preview).toBe('Your estimate is open again for 14 days — no pressure either way.');

      const validation = EmailTemplateLibrary.validationFor(
        {
          allowed_variables: ['first_name', 'service_label', 'quoted_date', 'estimate_url', 'company_phone', 'company_email', 'customer_portal_url'],
          required_variables: t.required,
        },
        { subject: t.subject, preview_text: t.preview, blocks: t.blocks, text_body: '' },
      );
      expect(validation.ok).toBe(true);
      expect(validation.disallowed_variables).toEqual([]);
      expect(validation.missing_required_in_template).toEqual([]);

      const fullText = [t.subject, t.preview, ...t.blocks.map((b) => b.content || b.label || '')].join('\n');
      expect(fullText).not.toMatch(/working routes/i);
      expect(fullText).not.toMatch(/area_label/i);
      expect(fullText).not.toMatch(/\bsafe(ly)?\b/i);
      expect(fullText).not.toMatch(/EPA[- ]approved/i);
      expect(fullText).not.toMatch(/Waves Lawn & Pest/i);
      expect(fullText).not.toMatch(/\$\d+\s*\/\s*mo/i);
      expect(fullText).not.toMatch(/\b(15|30|60)\s*min/i);
      expect(fullText).not.toMatch(/\bAdam\b/i);
      expect(t.blocks[t.blocks.length - 1]).toEqual({ type: 'signature', content: '— The Waves Team' });
    });

    test('didExtensionIncreasePrice detects setup fee restoration, higher totals, and removed waiver', () => {
      const base = makeEstimate({
        annual_total: 660,
        monthly_total: 55,
        onetime_total: 0,
        estimate_data: {
          operatorPriceAdjustment: { waiveSetupFee: true },
          result: { oneTime: { membershipFee: 0, total: 0 }, totals: { year1: 660, firstVisitTotal: 165 } },
        },
      });
      expect(didExtensionIncreasePrice(base, base)).toBe(false);
      expect(didExtensionIncreasePrice(base, { ...base, onetime_total: 99 })).toBe(true);
      expect(didExtensionIncreasePrice(base, {
        ...base,
        estimate_data: {
          operatorPriceAdjustment: { waiveSetupFee: false },
          result: { oneTime: { membershipFee: 0, total: 0 }, totals: { year1: 660, firstVisitTotal: 165 } },
        },
      })).toBe(true);
      expect(didExtensionIncreasePrice(base, {
        ...base,
        estimate_data: {
          operatorPriceAdjustment: { waiveSetupFee: true },
          result: { oneTime: { membershipFee: 0, total: 0 }, totals: { year1: 660, firstVisitTotal: 264 } },
        },
      })).toBe(true);
    });
  });
});

describe('admin-estimates /second-look routes auth & wiring', () => {
  const savedGate = process.env.GATE_ESTIMATE_SECOND_LOOK;

  async function withApp(role, fn) {
    jest.resetModules();
    jest.doMock('../middleware/admin-auth', () => {
      const actual = jest.requireActual('../middleware/admin-auth');
      return {
        ...actual,
        adminAuthenticate: (req, res, next) => {
          if (!role) return res.status(401).json({ error: 'Authentication required' });
          req.technicianId = 'tech-1';
          req.techRole = role;
          req.technician = { id: 'tech-1', role, email: `${role}@wavespestcontrol.com`, name: role };
          return next();
        },
      };
    });
    jest.doMock('../services/estimate-second-look', () => ({
      listSecondLookCandidates: jest.fn(async () => ({
        gateLive: process.env.GATE_ESTIMATE_SECOND_LOOK === 'true',
        totalEligiblePool: 1,
        returnedCount: 1,
        limit: 20,
        lookbackDays: 180,
        candidates: [{ estimateId: UUID_1, customerName: 'Jordan Example' }],
      })),
      approveAndSendSecondLook: jest.fn(async () => (
        process.env.GATE_ESTIMATE_SECOND_LOOK === 'true'
          ? { ok: true, batchKey: 'b-1', sent: 1, skipped: 0, failed: 0, results: [{ estimateId: UUID_1, status: 'sent' }] }
          : { ok: false, gateOff: true, statusCode: 409, error: 'GATE_ESTIMATE_SECOND_LOOK is off (preview only — zero emails sent).' }
      )),
    }));
    const router = require('../routes/admin-estimates');
    const app = express();
    app.use(express.json());
    app.use('/api/admin/estimates', router);
    const server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    try {
      return await fn(baseUrl);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  }

  afterEach(() => {
    if (savedGate === undefined) delete process.env.GATE_ESTIMATE_SECOND_LOOK;
    else process.env.GATE_ESTIMATE_SECOND_LOOK = savedGate;
  });

  test('refuses unauthenticated (401) and non-admin technician (403) on GET and POST', async () => {
    await withApp(null, async (baseUrl) => {
      expect((await fetch(`${baseUrl}/api/admin/estimates/second-look`)).status).toBe(401);
      const postRes = await fetch(`${baseUrl}/api/admin/estimates/second-look/approve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ estimateIds: [UUID_1] }),
      });
      expect(postRes.status).toBe(401);
    });

    await withApp('technician', async (baseUrl) => {
      expect((await fetch(`${baseUrl}/api/admin/estimates/second-look`)).status).toBe(403);
      const postRes = await fetch(`${baseUrl}/api/admin/estimates/second-look/approve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ estimateIds: [UUID_1] }),
      });
      expect(postRes.status).toBe(403);
    });
  }, 30000);

  test('admin GET returns 200 preview, POST returns 409 when gate is off and 200 when gate is on', async () => {
    delete process.env.GATE_ESTIMATE_SECOND_LOOK;
    await withApp('admin', async (baseUrl) => {
      const previewRes = await fetch(`${baseUrl}/api/admin/estimates/second-look`);
      expect(previewRes.status).toBe(200);
      expect(await previewRes.json()).toMatchObject({ success: true, gateLive: false, returnedCount: 1 });

      const blockedRes = await fetch(`${baseUrl}/api/admin/estimates/second-look/approve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ estimateIds: [UUID_1] }),
      });
      expect(blockedRes.status).toBe(409);
      expect(await blockedRes.json()).toMatchObject({ success: false, gateOff: true });

      process.env.GATE_ESTIMATE_SECOND_LOOK = 'true';
      const liveRes = await fetch(`${baseUrl}/api/admin/estimates/second-look/approve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ estimateIds: [UUID_1] }),
      });
      expect(liveRes.status).toBe(200);
      expect(await liveRes.json()).toMatchObject({ success: true, sent: 1, skipped: 0, failed: 0 });
    });
  }, 30000);
});

describe('helper edge cases', () => {
  test('extractCityFromAddress handles normal Florida addresses and missing values', () => {
    expect(_private.extractCityFromAddress('123 Oak St, Bradenton, FL 34205')).toBe('Bradenton');
    expect(_private.extractCityFromAddress('456 Main St, Lakewood Ranch, FL')).toBe('Lakewood Ranch');
    expect(_private.extractCityFromAddress('')).toBeNull();
  });
});
