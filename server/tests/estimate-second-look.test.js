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
jest.mock('../services/estimate-extension', () => ({
  extendEstimate: jest.fn(async () => ({
    newExpiry: new Date('2026-12-13T12:00:00Z'),
    status: 'viewed',
    smsResult: { sent: false, reason: 'silent' },
    emailResult: { sent: false, reason: 'silent' },
  })),
  fixedBidBlocksExtension: jest.fn(async () => false),
  extensionDeliverableUnderGate: jest.fn(async () => true),
}));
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

const express = require('express');
const db = require('../models/db');
const { customerConvertedSince } = require('../services/estimate-conversion-guard');
const {
  extendEstimate,
  fixedBidBlocksExtension,
  extensionDeliverableUnderGate,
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

function makeChain({ rows = [], firstRow = null, returningRows = [], insertError = null, updateError = null, selectError = null } = {}) {
  const q = {};
  const chainMethods = [
    'where', 'whereNull', 'whereNotNull', 'whereIn', 'whereNotIn',
    'whereRaw', 'andWhere', 'orWhere', 'orWhereRaw', 'orderBy', 'limit',
  ];
  for (const method of chainMethods) {
    q[method] = jest.fn(() => q);
  }
  q.select = jest.fn(() => (selectError ? Promise.reject(selectError) : Promise.resolve(rows)));
  q.first = jest.fn(() => (selectError ? Promise.reject(selectError) : Promise.resolve(firstRow)));
  q.insert = jest.fn(() => ({
    returning: jest.fn(() => (insertError ? Promise.reject(insertError) : Promise.resolve(returningRows))),
  }));
  q.update = jest.fn(() => (updateError ? Promise.reject(updateError) : Promise.resolve(1)));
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
    customerConvertedSince.mockResolvedValue({ converted: false });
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
    test('excludes commercial, termite, unknown, manual-review, opted-out, internal, archived, converted, and suppressed quotes', async () => {
      const candidatesPool = [
        makeEstimate({ id: UUID_1, customer_email: 'eligible@example.invalid' }),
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
        makeEstimate({ id: 'a0000000-0000-4000-8000-000000000010', customer_email: 'suppressed@example.invalid' }),
        makeEstimate({ id: 'a0000000-0000-4000-8000-000000000011', customer_email: 'converted@example.invalid', customer_id: 'cust-conv' }),
        makeEstimate({ id: 'a0000000-0000-4000-8000-000000000012', customer_email: 'emailoff@example.invalid', customer_id: 'cust-off' }),
        makeEstimate({ id: 'a0000000-0000-4000-8000-000000000013', customer_email: 'cooldown@example.invalid' }),
      ];

      EmailTemplateLibrary.activeSuppressionFor.mockImplementation(async (_tmpl, email) => (
        email === 'suppressed@example.invalid' ? { suppression_type: 'unsubscribe' } : null
      ));
      customerConvertedSince.mockImplementation(async (est) => (
        est.customer_id === 'cust-conv' ? { converted: true, reason: 'paid-invoice' } : { converted: false }
      ));

      db.mockImplementation((table) => {
        if (table === 'estimates') return makeChain({ rows: candidatesPool });
        if (table === 'estimate_second_look_sends') {
          return makeChain({
            rows: [{ estimate_id: 'other-est', customer_email: 'COOLDOWN@example.invalid' }],
          });
        }
        if (table === 'notification_prefs') {
          return {
            where: jest.fn((cond) => ({
              first: jest.fn(async () => (
                cond.customer_id === 'cust-off' ? { email_enabled: false } : { email_enabled: true }
              )),
            })),
          };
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
    });

    test('fails closed when suppression, notification_prefs, conversion guard, or cooldown query errors', async () => {
      const est = makeEstimate({ id: UUID_1, customer_id: 'cust-1' });

      // 1. Suppression error -> excluded
      EmailTemplateLibrary.activeSuppressionFor.mockRejectedValueOnce(new Error('db down'));
      db.mockImplementation((table) => {
        if (table === 'estimates') return makeChain({ rows: [est] });
        if (table === 'estimate_second_look_sends') return makeChain({ rows: [] });
        if (table === 'notification_prefs') return makeChain({ firstRow: { email_enabled: true } });
        throw new Error(`Unexpected ${table}`);
      });
      expect((await listSecondLookCandidates({ now: NOW })).candidates).toEqual([]);

      // 2. Conversion guard throws -> excluded
      EmailTemplateLibrary.activeSuppressionFor.mockResolvedValue(null);
      customerConvertedSince.mockRejectedValueOnce(new Error('pg timeout'));
      expect((await listSecondLookCandidates({ now: NOW })).candidates).toEqual([]);

      // 3. Cooldown table read fails -> returns empty fail-closed
      customerConvertedSince.mockResolvedValue({ converted: false });
      db.mockImplementation((table) => {
        if (table === 'estimates') return makeChain({ rows: [est] });
        if (table === 'estimate_second_look_sends') return makeChain({ selectError: new Error('table unavailable') });
        throw new Error(`Unexpected ${table}`);
      });
      const failedCooldown = await listSecondLookCandidates({ now: NOW });
      expect(failedCooldown.candidates).toEqual([]);
      expect(failedCooldown.totalEligiblePool).toBe(0);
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
        throw new Error(`Unexpected ${table}`);
      });

      const res = await listSecondLookCandidates({ now: NOW, limit: 99, lookbackDays: 999 });
      expect(res.limit).toBe(25);
      expect(res.lookbackDays).toBe(365);
      expect(res.totalEligiblePool).toBe(3); // deduped SAME@example.invalid
      expect(res.candidates.map((c) => c.estimateId)).toEqual([
        UUID_3, // Tech #2 mosquito, viewed, 4 views (beats UUID_2 for same email)
        UUID_4, // Tech #2 rodent, unviewed (beats Lawn even though Lawn was viewed)
        UUID_1, // Lawn
      ]);
      expect(res.candidates[0].isTech2Pest).toBe(true);
      expect(res.candidates[1].isTech2Pest).toBe(true);
      expect(res.candidates[2].isTech2Pest).toBe(false);
    });

    test('flags review_price for >60d age, non-zero pricing_drift, or older pricing_version without modifying totals', async () => {
      const oldQuote = makeEstimate({
        id: UUID_1,
        customer_email: 'old@example.invalid',
        sent_at: new Date('2026-09-15T12:00:00Z').toISOString(), // 75d old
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
        if (table === 'estimates') {
          return makeChain({ rows: [oldQuote, driftQuote, oldVersionQuote, oldLawnVersion, freshClean] });
        }
        if (table === 'estimate_second_look_sends') return makeChain({ rows: [] });
        throw new Error(`Unexpected ${table}`);
      });

      const res = await listSecondLookCandidates({ now: NOW });
      const byId = Object.fromEntries(res.candidates.map((c) => [c.estimateId, c]));

      expect(byId[UUID_1].priceStatus).toBe('review_price');
      expect(byId[UUID_1].priceNote).toMatch(/over 60 days/i);
      expect(byId[UUID_1].quotedValue).toBe(660); // never auto-hiked

      expect(byId[UUID_2].priceStatus).toBe('review_price');
      expect(byId[UUID_2].priceNote).toMatch(/Price drift/i);

      expect(byId[UUID_3].priceStatus).toBe('review_price');
      expect(byId[UUID_3].priceNote).toMatch(/Older pricing version \(v4\.1\)/);

      expect(byId[UUID_4].priceStatus).toBe('review_price');
      expect(byId[UUID_4].priceNote).toMatch(/Older pricing version/);

      expect(byId[UUID_5].priceStatus).toBe('current');
      expect(byId[UUID_5].priceNote).toBeNull();
    });
  });

  describe('approveAndSendSecondLook', () => {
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

    test('claims atomically, silently extends 14d (zero SMS), sends estimate.second_look email, and stamps sent', async () => {
      process.env.GATE_ESTIMATE_SECOND_LOOK = 'true';
      const est = makeEstimate({ id: UUID_1 });
      const updates = [];
      let sendsCall = 0;

      db.mockImplementation((table) => {
        if (table === 'estimates') return makeChain({ firstRow: est });
        if (table === 'estimate_second_look_sends') {
          sendsCall += 1;
          if (sendsCall === 1) return makeChain({ firstRow: null }); // cooldown lookup
          if (sendsCall === 2) {
            return makeChain({
              returningRows: [{ id: 'claim-1', estimate_id: UUID_1, status: 'claimed' }],
            });
          }
          const chain = makeChain();
          chain.update = jest.fn(async (patch) => {
            updates.push(patch);
            return 1;
          });
          return chain;
        }
        throw new Error(`Unexpected table ${table}`);
      });

      const res = await approveAndSendSecondLook({
        estimateIds: [UUID_1],
        performedBy: 'owner@wavespestcontrol.com',
        batchKey: 'batch-2026-11-29',
        now: NOW,
      });

      expect(res.ok).toBe(true);
      expect(res.sent).toBe(1);
      expect(res.skipped).toBe(0);
      expect(res.failed).toBe(0);
      expect(extendEstimate).toHaveBeenCalledWith(expect.objectContaining({
        estimate: est,
        days: 14,
        silent: true,
        entryPoint: 'estimate_second_look',
        workflow: 'estimate_second_look',
      }));
      expect(EmailTemplateLibrary.sendTemplate).toHaveBeenCalledWith(expect.objectContaining({
        templateKey: 'estimate.second_look',
        to: 'jordan.home@example.invalid',
        estimateId: UUID_1,
        idempotencyKey: `estimate_second_look:batch-2026-11-29:${UUID_1}`,
        suppressProviderErrorLog: true,
        categories: expect.arrayContaining(['estimate_followup', 'estimate_second_look']),
        payload: expect.objectContaining({
          first_name: 'Jordan',
          service_label: 'pest control',
          area_label: 'Sarasota',
          estimate_url: 'https://portal.wavespestcontrol.com/estimate/tok-valid-1',
        }),
      }));
      expect(updates).toHaveLength(1);
      expect(updates[0]).toMatchObject({
        status: 'sent',
        email_message_id: 'email-msg-1',
        error_message: null,
      });
    });

    test('catches unique claim collision (23505) as skipped already_claimed without extending or emailing', async () => {
      process.env.GATE_ESTIMATE_SECOND_LOOK = 'true';
      const est = makeEstimate({ id: UUID_1 });
      const uniqueErr = Object.assign(new Error('duplicate key'), {
        code: '23505',
        constraint: 'estimate_second_look_active_claim_uidx',
      });
      let sendsCall = 0;

      db.mockImplementation((table) => {
        if (table === 'estimates') return makeChain({ firstRow: est });
        if (table === 'estimate_second_look_sends') {
          sendsCall += 1;
          if (sendsCall === 1) return makeChain({ firstRow: null });
          return makeChain({ insertError: uniqueErr });
        }
        throw new Error(`Unexpected ${table}`);
      });

      const res = await approveAndSendSecondLook({ estimateIds: [UUID_1], now: NOW });
      expect(res.sent).toBe(0);
      expect(res.skipped).toBe(1);
      expect(res.results[0]).toEqual({ estimateId: UUID_1, status: 'skipped', reason: 'already_claimed' });
      expect(extendEstimate).not.toHaveBeenCalled();
      expect(EmailTemplateLibrary.sendTemplate).not.toHaveBeenCalled();
    });

    test('releases claim cleanly if extendEstimate fails before email handoff', async () => {
      process.env.GATE_ESTIMATE_SECOND_LOOK = 'true';
      const est = makeEstimate({ id: UUID_1 });
      extendEstimate.mockRejectedValueOnce(new Error('Estimate changed while extending'));
      const updates = [];
      let sendsCall = 0;

      db.mockImplementation((table) => {
        if (table === 'estimates') return makeChain({ firstRow: est });
        if (table === 'estimate_second_look_sends') {
          sendsCall += 1;
          if (sendsCall === 1) return makeChain({ firstRow: null });
          if (sendsCall === 2) return makeChain({ returningRows: [{ id: 'claim-2', status: 'claimed' }] });
          const chain = makeChain();
          chain.update = jest.fn(async (patch) => { updates.push(patch); return 1; });
          return chain;
        }
        throw new Error(`Unexpected ${table}`);
      });

      const res = await approveAndSendSecondLook({ estimateIds: [UUID_1], now: NOW });
      expect(res.failed).toBe(1);
      expect(res.results[0].reason).toBe('extend_failed');
      expect(EmailTemplateLibrary.sendTemplate).not.toHaveBeenCalled();
      expect(updates[0]).toMatchObject({ status: 'released' });
    });

    test('NEVER releases a sent claim if post-send bookkeeping fails', async () => {
      process.env.GATE_ESTIMATE_SECOND_LOOK = 'true';
      const est = makeEstimate({ id: UUID_1 });
      let sendsCall = 0;
      const updateCalls = [];

      db.mockImplementation((table) => {
        if (table === 'estimates') return makeChain({ firstRow: est });
        if (table === 'estimate_second_look_sends') {
          sendsCall += 1;
          if (sendsCall === 1) return makeChain({ firstRow: null });
          if (sendsCall === 2) return makeChain({ returningRows: [{ id: 'claim-3', status: 'claimed' }] });
          const chain = makeChain();
          chain.update = jest.fn(async (patch) => {
            updateCalls.push(patch);
            throw new Error('post-send db blip');
          });
          return chain;
        }
        throw new Error(`Unexpected ${table}`);
      });

      const res = await approveAndSendSecondLook({ estimateIds: [UUID_1], now: NOW });
      expect(res.sent).toBe(1);
      expect(res.failed).toBe(0);
      expect(res.results[0]).toMatchObject({ estimateId: UUID_1, status: 'sent', bookkeepingFailed: true });
      // Only attempted to stamp 'sent' — NEVER tried to set 'released' or 'failed'
      expect(updateCalls).toHaveLength(1);
      expect(updateCalls[0].status).toBe('sent');
    });

    test('keeps claim active on uncertain provider handoff and marks failed with redacted error on definite pre-handoff failure', async () => {
      process.env.GATE_ESTIMATE_SECOND_LOOK = 'true';
      const est = makeEstimate({ id: UUID_1 });

      // Uncertain handoff
      const uncertainErr = Object.assign(new Error('timeout for jordan.home@example.invalid'), { providerHandoffStarted: true });
      EmailTemplateLibrary.sendTemplate.mockRejectedValueOnce(uncertainErr);
      const uncertainUpdates = [];
      let sendsCall = 0;

      db.mockImplementation((table) => {
        if (table === 'estimates') return makeChain({ firstRow: est });
        if (table === 'estimate_second_look_sends') {
          sendsCall += 1;
          if (sendsCall === 1) return makeChain({ firstRow: null });
          if (sendsCall === 2) return makeChain({ returningRows: [{ id: 'claim-u', status: 'claimed' }] });
          const chain = makeChain();
          chain.update = jest.fn(async (patch) => { uncertainUpdates.push(patch); return 1; });
          return chain;
        }
        throw new Error(`Unexpected ${table}`);
      });

      const uRes = await approveAndSendSecondLook({ estimateIds: [UUID_1], now: NOW });
      expect(uRes.failed).toBe(1);
      expect(uRes.results[0].reason).toBe('uncertain_provider_handoff');
      expect(uncertainUpdates[0].status).toBeUndefined(); // stays 'claimed'
      expect(uncertainUpdates[0].error_message).not.toContain('jordan.home@example.invalid');

      // Definite pre-handoff failure
      const preErr = new Error('SendGrid 400 for jordan.home@example.invalid');
      EmailTemplateLibrary.sendTemplate.mockRejectedValueOnce(preErr);
      const defUpdates = [];
      sendsCall = 0;
      db.mockImplementation((table) => {
        if (table === 'estimates') return makeChain({ firstRow: est });
        if (table === 'estimate_second_look_sends') {
          sendsCall += 1;
          if (sendsCall === 1) return makeChain({ firstRow: null });
          if (sendsCall === 2) return makeChain({ returningRows: [{ id: 'claim-f', status: 'claimed' }] });
          const chain = makeChain();
          chain.update = jest.fn(async (patch) => { defUpdates.push(patch); return 1; });
          return chain;
        }
        throw new Error(`Unexpected ${table}`);
      });

      const fRes = await approveAndSendSecondLook({ estimateIds: [UUID_1], now: NOW });
      expect(fRes.failed).toBe(1);
      expect(fRes.results[0].reason).toBe('email_send_failed');
      expect(defUpdates[0].status).toBe('failed');
      expect(defUpdates[0].error_message).not.toContain('jordan.home@example.invalid');
    });

    test('dedupes two estimates with the same email in a single approve batch', async () => {
      process.env.GATE_ESTIMATE_SECOND_LOOK = 'true';
      const est1 = makeEstimate({ id: UUID_1, customer_email: 'dup@example.invalid' });
      const est2 = makeEstimate({ id: UUID_2, customer_email: 'DUP@example.invalid' });
      let estFetch = 0;
      let sendsCall = 0;

      db.mockImplementation((table) => {
        if (table === 'estimates') {
          estFetch += 1;
          return makeChain({ firstRow: estFetch === 1 ? est1 : est2 });
        }
        if (table === 'estimate_second_look_sends') {
          sendsCall += 1;
          if (sendsCall === 1) return makeChain({ firstRow: null });
          if (sendsCall === 2) return makeChain({ returningRows: [{ id: 'claim-dup', status: 'claimed' }] });
          return makeChain();
        }
        throw new Error(`Unexpected ${table}`);
      });

      const res = await approveAndSendSecondLook({ estimateIds: [UUID_1, UUID_2], now: NOW });
      expect(res.sent).toBe(1);
      expect(res.skipped).toBe(1);
      expect(res.results[1]).toEqual({
        estimateId: UUID_2,
        status: 'skipped',
        reason: 'duplicate_email_in_batch',
      });
      expect(EmailTemplateLibrary.sendTemplate).toHaveBeenCalledTimes(1);
    });
  });

  describe('migration email template compliance', () => {
    test('estimate.second_look template passes variable validation and copy compliance rules', () => {
      const t = migration._TEMPLATE;
      expect(t.key).toBe('estimate.second_look');
      expect(t.subject).toBe('Still thinking about {{service_label}} for your home, {{first_name}}?');
      expect(t.preview).toBe('We are in your area this week — no pressure either way.');

      const validation = EmailTemplateLibrary.validationFor(
        {
          allowed_variables: ['first_name', 'service_label', 'area_label', 'quoted_date', 'estimate_url', 'company_phone', 'company_email', 'customer_portal_url'],
          required_variables: t.required,
        },
        { subject: t.subject, preview_text: t.preview, blocks: t.blocks, text_body: '' },
      );
      expect(validation.ok).toBe(true);
      expect(validation.disallowed_variables).toEqual([]);
      expect(validation.missing_required_in_template).toEqual([]);

      const fullText = [t.subject, t.preview, ...t.blocks.map((b) => b.content || b.label || '')].join('\n');
      expect(fullText).not.toMatch(/\bsafe(ly)?\b/i);
      expect(fullText).not.toMatch(/EPA[- ]approved/i);
      expect(fullText).not.toMatch(/Waves Lawn & Pest/i);
      expect(fullText).not.toMatch(/\$\d+\s*\/\s*mo/i);
      expect(fullText).not.toMatch(/\b(15|30|60)\s*min/i);
      expect(fullText).not.toMatch(/\bAdam\b/i);
      expect(t.blocks[t.blocks.length - 1]).toEqual({ type: 'signature', content: '— The Waves Team' });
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
  });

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
  });
});

describe('helper edge cases', () => {
  test('extractCityFromAddress handles normal Florida addresses and missing values', () => {
    expect(_private.extractCityFromAddress('123 Oak St, Bradenton, FL 34205')).toBe('Bradenton');
    expect(_private.extractCityFromAddress('456 Main St, Lakewood Ranch, FL')).toBe('Lakewood Ranch');
    expect(_private.extractCityFromAddress('')).toBeNull();
    expect(_private.extractAreaLabel({ address: '' })).toBe('your area');
  });
});
