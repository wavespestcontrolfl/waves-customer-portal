'use strict';

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/messaging/send-customer-message', () => ({
  sendCustomerMessage: jest.fn(async () => ({ sent: true, messageId: 'SM_TEST' })),
  normalizeRecipient: (v) => v,
  classifyDeliveryCertainty: () => 'delivered',
}));
jest.mock('../models/db', () => {
  const fn = jest.fn();
  fn.transaction = jest.fn(async (run) => run(fn));
  fn.raw = jest.fn((sql, bindings) => ({ __raw: sql, bindings }));
  fn.fn = { now: jest.fn(() => new Date('2026-12-18T12:30:00Z')) };
  return fn;
});

const db = require('../models/db');
const { sendCustomerMessage } = require('../services/messaging/send-customer-message');
const {
  sanitizePartnerReferralMeta,
  isPartnerReferralCommsHeld,
  checkPartnerReferralCommsHold,
  hasHeldPartnerReferralLead,
} = require('../services/partner-referral-comms-hold');
const { newLeadDripStop } = require('../services/new-lead-drip-stops');
const { sendLeadAutoReplyOnce, claimLeadFirstTouch } = require('../services/lead-auto-reply');
const { basicLeadWinbackBlock } = require('../services/lead-followup-queue');
const { processLeadEstimateAutoSendBatch } = require('../services/lead-estimate-auto-send');
const { verifyAndClaimCallEstimate } = require('../services/estimator-engine/call-estimate-auto-send');
const { _private: followupPrivate } = require('../services/estimate-follow-up');
const { _private: runnerPrivate } = require('../services/automation-runner');

function makeChain(firstRow = null, updateRows = [1]) {
  const q = {};
  const chain = (...args) => {
    if (typeof args[0] === 'function') args[0].call(q, q);
    return q;
  };
  ['where', 'orWhere', 'andWhere', 'whereNull', 'whereNotNull', 'orWhereNull', 'orWhereNotNull', 'whereIn', 'orWhereIn', 'whereNotIn', 'whereRaw', 'orWhereRaw', 'orderBy', 'limit', 'forUpdate', 'leftJoin', 'join', 'whereNot']
    .forEach((m) => { q[m] = jest.fn(chain); });
  q.first = jest.fn(async () => firstRow);
  q.select = jest.fn(async () => (firstRow ? (Array.isArray(firstRow) ? firstRow : [firstRow]) : []));
  q.then = (resolve, reject) => Promise.resolve(firstRow ? (Array.isArray(firstRow) ? firstRow : [firstRow]) : []).then(resolve, reject);
  q.del = jest.fn(async () => 1);
  q.update = jest.fn(() => {
    const p = Promise.resolve(updateRows);
    p.returning = jest.fn(async () => updateRows);
    return p;
  });
  q.insert = jest.fn(() => ({
    onConflict: () => ({ ignore: () => ({ returning: jest.fn(async () => []) }) }),
    returning: jest.fn(async () => [{ id: '1' }]),
  }));
  return q;
}

describe('PR 3: Partner referral hard automated-comms hold (TCPA & consent guard)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test('isPartnerReferralCommsHeld blocks partner-referred leads AND survives partner deletion (partner_comms_hold)', () => {
    expect(isPartnerReferralCommsHeld(null)).toBe(false);
    expect(isPartnerReferralCommsHeld({ id: 'l1', referral_partner_id: null, partner_comms_hold: false })).toBe(false);
    expect(isPartnerReferralCommsHeld({ id: 'l2', referral_partner_id: 7, partner_referral_meta: null })).toBe(true);
    // Partner row deleted -> referral_partner_id set NULL by FK, durable partner_comms_hold stays true!
    expect(isPartnerReferralCommsHeld({ id: 'l-del', referral_partner_id: null, partner_comms_hold: true, partner_referral_meta: null })).toBe(true);
    expect(isPartnerReferralCommsHeld({
      id: 'l3',
      referral_partner_id: 7,
      partner_referral_meta: { homeowner_permission_confirmed: true },
    })).toBe(true);
    expect(isPartnerReferralCommsHeld({
      id: 'l4',
      referral_partner_id: 7,
      partner_referral_meta: JSON.stringify({ homeowner_permission_confirmed: true, direct_homeowner_opt_in: false }),
    })).toBe(true);
    // String "true" does NOT lift hold; only boolean true lifts it
    expect(isPartnerReferralCommsHeld({
      id: 'l-str',
      referral_partner_id: 7,
      partner_referral_meta: { direct_homeowner_opt_in: 'true' },
    })).toBe(true);
    expect(isPartnerReferralCommsHeld({
      id: 'l5',
      referral_partner_id: null,
      partner_comms_hold: true,
      partner_referral_meta: { direct_homeowner_opt_in: true },
    })).toBe(false);
  });

  test('hasHeldPartnerReferralLead uses strict JSONB boolean check and checks partner_comms_hold', async () => {
    const chain = makeChain({ id: 'l-del', referral_partner_id: null, partner_comms_hold: true, partner_referral_meta: null });
    const fakeConn = jest.fn(() => chain);
    const held = await hasHeldPartnerReferralLead(fakeConn, { phone: '+19415550199' });
    expect(held).toBe(true);
    expect(chain.orWhere).toHaveBeenCalledWith('partner_comms_hold', true);
    expect(chain.whereRaw).toHaveBeenCalledWith("(partner_referral_meta->'direct_homeowner_opt_in') IS DISTINCT FROM 'true'::jsonb");
  });

  test('sanitizePartnerReferralMeta allowlists only boolean consent/boundary flags and strips unknown fields', () => {
    expect(sanitizePartnerReferralMeta({
      homeowner_permission_confirmed: true,
      turf_boundary_acknowledged: false,
      direct_homeowner_opt_in: 'yes',
      extra_pii: 'secret',
    })).toEqual({
      homeowner_permission_confirmed: true,
      turf_boundary_acknowledged: false,
    });
    expect(sanitizePartnerReferralMeta({ extra: 1 })).toBeNull();
  });

  test('hasHeldPartnerReferralLead fails CLOSED on DB lookup error and checkPartnerReferralCommsHold marks unavailable', async () => {
    const brokenConn = jest.fn(() => { throw new Error('db down'); });
    const held = await hasHeldPartnerReferralLead(brokenConn, { phone: '+19415550199' });
    expect(held).toBe(true);
    const { checkPartnerReferralCommsHold, checkPartnerReferralHoldForEstimate } = require('../services/partner-referral-comms-hold');
    const verdict = await checkPartnerReferralCommsHold(brokenConn, { phone: '+19415550199' });
    expect(verdict).toEqual({ held: true, unavailable: true });

    // Check that both extraPhone and customer_phone are queried (extraPhone never shadows customer_phone)
    const chain = makeChain(null);
    const conn = jest.fn(() => chain);
    await checkPartnerReferralHoldForEstimate(conn, {
      id: '33333333-3333-4333-8333-333333333333',
      customer_phone: '(941) 555-1111',
      customer_email: 'est@example.com',
    }, { extraPhone: '(941) 555-2222', email: 'cust@example.com' });
    const phoneBindings = chain.orWhereRaw.mock.calls.flatMap((c) => c[1] || []);
    expect(phoneBindings).toEqual(expect.arrayContaining(['9415551111', '9415552222', 'est@example.com', 'cust@example.com']));
  });

  test('newLeadDripStop cancels automated drip for partner-referred lead without direct opt-in', async () => {
    const partnerLead = {
      id: '11111111-1111-4111-8111-111111111111',
      phone: '+19415550199',
      converted_at: null,
      estimate_id: null,
      customer_id: null,
      status: 'new',
      deleted_at: null,
      is_commercial: false,
      service_interest: 'Lawn Care',
      service_key: 'lawn',
      extracted_data: null,
      lost_reason: null,
      referral_partner_id: null,
      partner_comms_hold: true,
      partner_referral_meta: { homeowner_permission_confirmed: true },
    };
    db.mockImplementation((table) => (table === 'leads' ? makeChain(partnerLead) : makeChain(null)));

    const stop = await newLeadDripStop({
      id: 'enr-1',
      enrolled_at: '2026-12-18T12:00:00Z',
      email: 'homeowner@example.com',
      metadata: { lead_id: partnerLead.id },
    }, 'homeowner@example.com');

    expect(stop).toMatchObject({ cancelReason: 'new_lead_partner_referral_hold' });
  });

  test('automationDeliveryBlock blocks new_lead Step 0 delivery even when metadata.lead_id is absent', async () => {
    db.mockImplementation((table) => {
      if (table === 'leads') {
        return makeChain({ id: 'lead-s0', referral_partner_id: 5, partner_comms_hold: true, partner_referral_meta: null });
      }
      return makeChain(null);
    });

    const blocked = await runnerPrivate.automationDeliveryBlock({
      enrollment: { id: 'enr-s0', customer_id: null, email: 'partnerlead@example.com', metadata: {} },
      template: { key: 'new_lead' },
      recipient: 'partnerlead@example.com',
      sendId: 'send-1',
      testRecipient: null,
      billingSend: false,
      step: { id: 'step-0-intro', step_order: 0 },
    });

    expect(blocked).toMatchObject({ sent: false });

    const estBlocked = await runnerPrivate.automationDeliveryBlock({
      enrollment: { id: 'enr-est', customer_id: null, email: 'partnerlead@example.com', metadata: { estimate_id: '33333333-3333-4333-8333-333333333333' } },
      template: { key: 'estimate_sent' },
      recipient: 'partnerlead@example.com',
      sendId: 'send-2',
      testRecipient: null,
      billingSend: false,
      step: { id: 'step-2h', step_order: 0 },
    });

    expect(estBlocked).toMatchObject({ sent: false });
  });

  test('sendLeadAutoReplyOnce and claimLeadFirstTouch block held partner-referred leads', async () => {
    db.mockImplementation((table) => {
      if (table === 'leads') {
        return makeChain({ id: 'lead-p1', referral_partner_id: 4, partner_comms_hold: true, partner_referral_meta: null });
      }
      return makeChain(null);
    });

    await sendLeadAutoReplyOnce({
      customer: { id: '22222222-2222-4222-8222-222222222222' },
      phoneFormatted: '+19415550199',
      firstName: 'Jordan',
      location: { id: 'loc-1' },
      leadSource: { source: 'website' },
    });
    expect(sendCustomerMessage).not.toHaveBeenCalled();

    const claim = await claimLeadFirstTouch('+19415550199', '22222222-2222-4222-8222-222222222222', db);
    expect(claim).toMatchObject({ claimed: false, reason: 'partner_referral_comms_hold' });
  });

  test('processLeadEstimateAutoSendBatch defers (skips without permanent blockedAt) for held partner-referred lead', async () => {
    const est = {
      id: '33333333-3333-4333-8333-333333333333',
      source: 'lead_webhook',
      status: 'draft',
      pricing_authority: 'SERVER',
      customer_id: '22222222-2222-4222-8222-222222222222',
      customer_phone: '+19415550199',
      customer_email: 'homeowner@example.com',
      created_at: '2026-12-18T12:00:00Z',
      estimate_data: JSON.stringify({
        lead_id: '11111111-1111-4111-8111-111111111111',
        automation: {
          draftEstimateAutomation: { status: 'generated', generated: true, quoteRequired: false, review: [] },
          autoSend: {},
        },
      }),
    };
    const sendEstimateNow = jest.fn();
    let estQueryCount = 0;
    const estUpdateSpies = [];
    const fakeDb = jest.fn((table) => {
      if (table === 'leads') {
        return makeChain({ id: '11111111-1111-4111-8111-111111111111', referral_partner_id: 9, partner_comms_hold: true, partner_referral_meta: null });
      }
      if (table === 'estimates') {
        estQueryCount += 1;
        const ch = estQueryCount === 1 ? makeChain(null) : makeChain(est);
        estUpdateSpies.push(ch.update);
        return ch;
      }
      return makeChain(null);
    });
    fakeDb.raw = jest.fn((sql, bindings) => ({ __raw: sql, bindings }));
    fakeDb.fn = { now: jest.fn(() => new Date('2026-12-18T12:30:00Z')) };

    const res = await processLeadEstimateAutoSendBatch({
      database: fakeDb,
      now: new Date('2026-12-18T12:30:00Z'),
      config: {
        delayMinutes: 5,
        staleClaimMinutes: 30,
        allowedReviewReasons: [],
        limit: 10,
        sendMethod: 'both',
        createdAfter: new Date('2026-12-01T00:00:00Z'),
      },
      sendEstimateNow,
    });

    expect(sendEstimateNow).not.toHaveBeenCalled();
    expect(res).toMatchObject({ scanned: 1, sent: 0, blocked: 0, skipped: 1 });
    expect(estUpdateSpies.every((s) => s.mock.calls.length === 0)).toBe(true);
  });

  test('verifyAndClaimCallEstimate defers without claiming for held partner-referred estimate', async () => {
    const fakeTx = jest.fn((table) => {
      if (table === 'leads') {
        return makeChain({ id: '11111111-1111-4111-8111-111111111111', referral_partner_id: 3, partner_comms_hold: true, partner_referral_meta: null });
      }
      return makeChain(null);
    });
    fakeTx.raw = jest.fn(async () => ({ rows: [] }));
    fakeTx.transaction = jest.fn(async (run) => run(fakeTx));

    const claim = await verifyAndClaimCallEstimate(fakeTx, {
      id: '44444444-4444-4444-8444-444444444444',
      customer_id: '22222222-2222-4222-8222-222222222222',
      customer_phone: '+19415550199',
      customer_email: 'homeowner@example.com',
      estimate_data: { lead_id: '11111111-1111-4111-8111-111111111111' },
    });

    expect(claim).toEqual({ claimed: null, blockReason: 'partner_referral_comms_hold' });
  });

  test('estimate-follow-up safetyGate skips held partner-referred estimate', async () => {
    db.mockImplementation((table) => {
      if (table === 'leads') {
        return makeChain({ id: '11111111-1111-4111-8111-111111111111', referral_partner_id: 6, partner_comms_hold: true, partner_referral_meta: null });
      }
      return makeChain(null);
    });

    const gate = await followupPrivate.safetyGate({
      id: '55555555-5555-4555-8555-555555555555',
      status: 'sent',
      pricing_authority: 'SERVER',
      customer_id: '22222222-2222-4222-8222-222222222222',
      customer_phone: '+19415550199',
      customer_email: 'homeowner@example.com',
      estimate_data: {},
    });

    expect(gate).toEqual({ skip: true, reason: 'partner-referral-comms-hold' });
  });

  test('winback basicLeadWinbackBlock unconditionally excludes held partner-referred leads and allows after direct opt-in', () => {
    const now = new Date('2026-12-18T12:00:00Z');
    const baseLead = {
      id: 'l-wb-1',
      status: 'unresponsive',
      lead_type: 'walk_in',
      is_commercial: false,
      service_interest: 'Lawn Care',
      created_at: '2026-11-20T12:00:00Z',
      referral_partner_id: null,
      partner_comms_hold: true,
      partner_referral_meta: { homeowner_permission_confirmed: true },
    };
    expect(basicLeadWinbackBlock(baseLead, 'test@example.com', now)).toBe('partner_referral_comms_hold');
    expect(basicLeadWinbackBlock(
      { ...baseLead, partner_referral_meta: { direct_homeowner_opt_in: true } },
      'test@example.com',
      now,
    )).toBeNull();
  });

  test('soft-deleted partner lead stays held, resolveLinked catches duplicate-lead phone/estimate links, and autoTextHoldReason blocks text-backs', async () => {
    // 1. NOT_HELD_PARTNER_LEAD_ESTIMATE_SQL does not filter out soft-deleted leads
    const { NOT_HELD_PARTNER_LEAD_ESTIMATE_SQL } = require('../services/partner-referral-comms-hold');
    expect(NOT_HELD_PARTNER_LEAD_ESTIMATE_SQL).not.toContain('deleted_at IS NULL');

    // 2. resolveLinked enriches estimate_data.lead_id + lead phone and blocks matching partner hold
    const seenTables = [];
    let leadQueryCount = 0;
    const linkedConn = jest.fn((table) => {
      seenTables.push(table);
      if (table === 'estimates') {
        return makeChain({
          customer_id: null,
          customer_phone: '(941) 555-0188',
          customer_email: 'other@example.com',
          estimate_data: { lead_id: '11111111-1111-4111-8111-111111111111' },
        });
      }
      if (table === 'leads') {
        leadQueryCount += 1;
        if (leadQueryCount === 1) {
          return makeChain({ id: '11111111-1111-4111-8111-111111111111', referral_partner_id: 7, partner_comms_hold: true, partner_referral_meta: null });
        }
      }
      return makeChain(null);
    });
    const resolved = await checkPartnerReferralCommsHold(
      linkedConn,
      { estimateId: '33333333-3333-4333-8333-333333333333' },
      { resolveLinked: true },
    );
    expect(resolved).toEqual({ held: true, unavailable: false });
    expect(seenTables).toContain('estimates');

    // 3. autoTextHoldReason blocks missed-call and voicemail text-backs for held partner leads
    const { autoTextHoldReason } = require('../services/messaging/auto-text-holds');
    let autoTextCall = 0;
    const autoTextDbi = jest.fn((table) => {
      autoTextCall += 1;
      // Calls 1-3: quoteLead (leads as l), quotedEstimate (estimates), assignedLead (leads) -> null;
      // Call 4: partner hold check (leads) -> held partner row
      if (autoTextCall === 4 && table === 'leads') {
        return makeChain({ id: 'lead-mt', referral_partner_id: 2, partner_comms_hold: true, partner_referral_meta: null });
      }
      return makeChain(null);
    });
    const holdReason = await autoTextHoldReason('(941) 555-0188', { dbi: autoTextDbi });
    expect(holdReason).toBe('partner_referral_comms_hold');
  });

  test('automation-runner SendGrid boundary check enforces partner hold for customerless new_lead enrollments', async () => {
    db.mockImplementation((table) => {
      if (table === 'leads') {
        return makeChain({ id: 'lead-boundary', referral_partner_id: 8, partner_comms_hold: true, partner_referral_meta: null });
      }
      return makeChain(null);
    });
    const res = await runnerPrivate.dispatchUnderContactBoundary({
      dispatch: async (boundaryCheck) => {
        expect(typeof boundaryCheck).toBe('function');
        await boundaryCheck();
        return { messageId: 'should-never-send' };
      },
      enrollment: { id: 'enr-b1', customer_id: null, email: 'homeowner@example.com', metadata: {} },
      templateKey: 'new_lead',
      step: { id: 'step-0', step_order: 0 },
      recipient: 'homeowner@example.com',
      testRecipient: null,
      sendId: 'send-b1',
    });
    expect(res).toMatchObject({ sent: false });
  });

  test('automated estimate emails carry NO_STORED_COPY_REPLAY category while manual sends keep replayable category', () => {
    const {
      AUTOMATED_ESTIMATE_DELIVERY_CATEGORY,
      NO_STORED_COPY_REPLAY,
      staleStoredCopyReason,
    } = require('../constants/email-replay-exclusions');
    const { estimateDeliveryCategories } = require('../services/partner-referral-comms-hold');
    expect(typeof estimateDeliveryCategories).toBe('function');
    expect(AUTOMATED_ESTIMATE_DELIVERY_CATEGORY).toBe('estimate_delivery_automated');
    expect(NO_STORED_COPY_REPLAY.has(AUTOMATED_ESTIMATE_DELIVERY_CATEGORY)).toBe(true);

    const autoCats = estimateDeliveryCategories(true);
    expect(autoCats).toEqual(['estimate_delivery', AUTOMATED_ESTIMATE_DELIVERY_CATEGORY]);
    expect(staleStoredCopyReason(autoCats)).toMatch(/automated estimate delivery/i);

    const manualCats = estimateDeliveryCategories(false);
    expect(manualCats).toEqual(['estimate_delivery']);
    expect(staleStoredCopyReason(manualCats)).toBeNull();
  });

  test('autoTextHoldReason propagates transient partner lookup errors so deferred voicemail replay stays retryable', async () => {
    const { autoTextHoldReason } = require('../services/messaging/auto-text-holds');
    let callIdx = 0;
    const failingPartnerDbi = jest.fn((table) => {
      callIdx += 1;
      if (callIdx === 4 && table === 'leads') {
        const broken = makeChain(null);
        broken.first = jest.fn(async () => { throw new Error('transient_pg_timeout'); });
        return broken;
      }
      return makeChain(null);
    });
    await expect(autoTextHoldReason('(941) 555-0188', { dbi: failingPartnerDbi }))
      .rejects.toMatchObject({ code: 'PARTNER_REFERRAL_LOOKUP_UNAVAILABLE', retryable: true });

    const { _registry: REGISTRY } = require('../services/messaging/deferred-replay-registry');
    let replayCall = 0;
    const replayConn = jest.fn((table) => {
      replayCall += 1;
      if (replayCall === 4 && table === 'leads') {
        const broken = makeChain(null);
        broken.first = jest.fn(async () => { throw new Error('transient_pg_timeout'); });
        return broken;
      }
      return makeChain(null);
    });
    const verdict = await REGISTRY.voicemail_lead_sms_deferred.recheck(
      { voicemail_phone: '(941) 555-0188', caller_only: true },
      { conn: replayConn },
    );
    expect(verdict).toMatchObject({ eligible: false, retryable: true });
  });

  test('guardPartnerOptInLeadUpdate rejects stale contact view (409) when enabling direct_homeowner_opt_in', () => {
    const { guardPartnerOptInLeadUpdate } = require('../services/partner-referral-comms-hold');
    expect(typeof guardPartnerOptInLeadUpdate).toBe('function');
    const current = {
      id: 'lead-stale',
      phone: '+19415550999',
      email: 'new-recipient@example.com',
      customer_id: null,
      referral_partner_id: 4,
      partner_comms_hold: true,
      partner_referral_meta: { homeowner_permission_confirmed: true },
      updated_at: '2026-12-18T12:00:00.000Z',
    };
    const updates = { partner_referral_meta: JSON.stringify({ homeowner_permission_confirmed: true, direct_homeowner_opt_in: true }) };
    const staleRefusal = guardPartnerOptInLeadUpdate(updates, current, {
      partner_referral_meta: { homeowner_permission_confirmed: true, direct_homeowner_opt_in: true },
      seen_contact: { phone: '+19415550111', email: 'old-recipient@example.com', customer_id: null },
    });
    expect(staleRefusal).toMatchObject({ code: 409 });

    const emptyRefusal = guardPartnerOptInLeadUpdate(
      { partner_referral_meta: JSON.stringify({ homeowner_permission_confirmed: true, direct_homeowner_opt_in: true }) },
      current,
      { partner_referral_meta: { homeowner_permission_confirmed: true, direct_homeowner_opt_in: true }, seen_contact: {} },
    );
    expect(emptyRefusal).toMatchObject({ code: 409 });

    const freshUpdates = { partner_referral_meta: JSON.stringify({ homeowner_permission_confirmed: true, direct_homeowner_opt_in: true }) };
    const freshRefusal = guardPartnerOptInLeadUpdate(freshUpdates, current, {
      partner_referral_meta: { homeowner_permission_confirmed: true, direct_homeowner_opt_in: true },
      seen_contact: { phone: '+19415550999', email: 'new-recipient@example.com', customer_id: null },
    });
    expect(freshRefusal).toBeNull();
  });

  test('sendCurrentCustomerQuoteText blocks held partner lead before claiming and at providerPreSendCheck', async () => {
    const { sendCurrentCustomerQuoteText } = require('../services/lead-auto-reply');
    db.mockImplementation((table) => {
      if (table === 'leads') {
        return makeChain({ id: 'lead-cc', referral_partner_id: 5, partner_comms_hold: true, partner_referral_meta: null });
      }
      return makeChain(null);
    });
    const blocked = await sendCurrentCustomerQuoteText({
      customer: { id: '33333333-3333-4333-8333-333333333333', first_name: 'Pat', email: 'pat@example.com' },
      phoneFormatted: '+19415550142',
      location: { id: 'loc-1' },
      leadSource: { source: 'website' },
    });
    expect(blocked).toMatchObject({ sent: false, blocked: true, code: 'PARTNER_REFERRAL_COMMS_HOLD' });
    expect(sendCustomerMessage).not.toHaveBeenCalled();
  });

  test('wrapEstimateEmailPartnerFence preserves PARTNER_REFERRAL_COMMS_HOLD code across SendGrid boundary block', async () => {
    const { wrapEstimateEmailPartnerFence, buildEstimateEmailBlockedResult } = require('../services/partner-referral-comms-hold');
    expect(typeof buildEstimateEmailBlockedResult).toBe('function');
    const partnerDb = jest.fn((table) => (table === 'leads'
      ? makeChain({ id: 'lead-em', referral_partner_id: 9, partner_comms_hold: true, partner_referral_meta: null })
      : makeChain(null)));
    const state = { partnerHeld: false };
    const wrapped = wrapEstimateEmailPartnerFence({}, {
      estimate: { id: '44444444-4444-4444-8444-444444444444', customer_email: 'owner@example.com' },
      autoSend: true,
      database: partnerDb,
      onPartnerHold: () => { state.partnerHeld = true; },
    });
    await expect(wrapped.withProviderHandoff((_conn, check) => check())).rejects.toMatchObject({
      providerBoundaryBlocked: true,
      code: 'PARTNER_REFERRAL_COMMS_HOLD',
    });
    expect(state.partnerHeld).toBe(true);
    const blockedRes = buildEstimateEmailBlockedResult({ blocked: true, reason: 'provider_boundary_blocked' }, 'estimate.delivery', state.partnerHeld);
    expect(blockedRes).toMatchObject({ ok: false, blocked: true, code: 'PARTNER_REFERRAL_COMMS_HOLD' });
  });

  test('hasHeldPartnerReferralForEnrollment throws retryable error on transient DB failure instead of silent skip', async () => {
    const { hasHeldPartnerReferralForEnrollment } = require('../services/partner-referral-comms-hold');
    const brokenConn = jest.fn(() => {
      const c = makeChain(null);
      c.first = jest.fn(async () => { throw new Error('pg_connection_reset'); });
      return c;
    });
    await expect(hasHeldPartnerReferralForEnrollment(brokenConn, {
      templateKey: 'new_lead',
      leadId: '55555555-5555-4555-8555-555555555555',
      customer: { id: null, phone: '+19415550199' },
      normalizedEmail: 'owner@example.com',
    })).rejects.toMatchObject({ code: 'PARTNER_REFERRAL_LOOKUP_UNAVAILABLE', retryable: true });
  });
});
