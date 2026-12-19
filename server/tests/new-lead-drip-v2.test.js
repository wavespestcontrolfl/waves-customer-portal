'use strict';

/**
 * PR 1 — Unanswered-Lead Drip & Follow-Up Overhaul (owner 2026-11-29 /grill-me, $0/mo extra).
 * Covers:
 *   1. Close-my-file HMAC token (namespace isolation, expiry, tampering, fail-closed)
 *   2. Hot-clicks migration (idempotent up/down, unique short_code_id)
 *   3. 3-track service classifier + live quarterly pest pricing + dual CTA rendering + bearer fail-closed
 *   4. Stop & breather rules (unsent draft does NOT stop, sent/declined stops, Termite/WDO stops,
 *      answered call stops, 48h manual SMS/email breather defers next_send_at without cancelling)
 *   5. Click-driven hot-click watcher (dark gate, 2h+ claim, 72h dedupe, bell + +24h nudge shift)
 *   6. Safe GET/POST /api/public/lead-drip/close/:token (dark 404, read-only GET, atomic POST)
 *   7. Scheduler retirement of dead 0-of-93 phone-only SMS drip cron
 * Synthetic test fixtures only.
 */

jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/short-url', () => ({
  createShortCode: jest.fn(async (_url, opts) => ({
    code: `code-${opts?.purpose || 'x'}`,
    shortUrl: `https://portal.wavespestcontrol.com/l/code-${opts?.purpose || 'x'}`,
  })),
}));
jest.mock('../services/lead-consultation-link', () => ({
  leadLinkRefusal: jest.fn(async () => null),
  consultationUrlForLead: jest.fn((id) => `https://portal.wavespestcontrol.com/inspection/tok-${id}`),
}));
jest.mock('../services/estimate-follow-up', () => ({
  hasRepliedSince: jest.fn(async () => false),
}));
jest.mock('../services/admin-alert-compose', () => ({
  raiseAdminAlert: jest.fn(async () => ({ id: 'alert-1' })),
}));
jest.mock('../services/sendgrid-mail', () => ({
  isConfigured: jest.fn(() => true),
  sendOne: jest.fn(async () => ({ messageId: 'sg-msg-1' })),
}));
jest.mock('../services/collections/collection-hold', () => ({
  ...jest.requireActual('../services/collections/collection-hold'),
  messagingHeldByCollectionHold: jest.fn(async () => ({ held: false })),
}));
jest.mock('../services/partner-referral-comms-hold', () => ({
  ...jest.requireActual('../services/partner-referral-comms-hold'),
  hasHeldPartnerReferralForEnrollment: jest.fn(async () => false),
  checkPartnerReferralCommsHold: jest.fn(async () => ({ held: false, unavailable: false })),
}));
jest.mock('../services/contact-notification-prefs', () => ({
  ...jest.requireActual('../services/contact-notification-prefs'),
  rerouteForContactEmailOptOut: jest.fn(async (_cid, email) => ({ email, rerouted: false })),
}));
jest.mock('../utils/cron-lock', () => ({
  runExclusive: jest.fn(async (_name, fn) => fn()),
  wasLockSkipped: jest.requireActual('../utils/cron-lock').wasLockSkipped,
}));

const fs = require('fs');
const http = require('http');
const path = require('path');
const express = require('express');
const db = require('../models/db');
const { createShortCode } = require('../services/short-url');
const { leadLinkRefusal } = require('../services/lead-consultation-link');
const { hasRepliedSince } = require('../services/estimate-follow-up');
const { raiseAdminAlert } = require('../services/admin-alert-compose');
const sendgrid = require('../services/sendgrid-mail');
const {
  mintLeadDripCloseToken,
  verifyLeadDripCloseToken,
  TTL_SECONDS,
} = require('../utils/lead-drip-close-token');
const { mintLeadPrefillToken } = require('../utils/lead-prefill-token');
const hotClicksMigration = require('../models/migrations/20261201010000_new_lead_drip_hot_clicks');
const {
  classifyLeadDripTrack,
  getLiveQuarterlyPestRange,
  renderTrackedNewLeadStep,
} = require('../services/new-lead-drip-tracks');
const {
  newLeadDripStop,
  NEW_LEAD_DRIP_STEP_IDS,
  MANUAL_BREATHER_MS,
  _test: stopInternals,
} = require('../services/new-lead-drip-stops');
const { processNewLeadDripHotClicks } = require('../services/new-lead-drip-hot-clicks');
const { sendStep, testSequence } = require('../services/automation-runner');
const publicLeadDripRouter = require('../routes/public-lead-drip');

const LEAD_UUID = '11111111-1111-4111-8111-111111111111';
const ENROLL_UUID = '22222222-2222-4222-8222-222222222222';
const CUST_UUID = '33333333-3333-4333-8333-333333333333';
const SEND_UUID = '44444444-4444-4444-8444-444444444444';
const SHORT_UUID = '55555555-5555-4555-8555-555555555555';
const CLAIM_UUID = '66666666-6666-4666-8666-666666666666';

function chain({ result = [], first = null, returning = [], updateResult = 1, firstError = null } = {}) {
  const q = {};
  [
    'where', 'whereRaw', 'whereIn', 'whereNot', 'whereNotIn', 'whereNull', 'whereNotNull',
    'whereNotExists', 'orWhere', 'orWhereRaw', 'andWhere', 'join', 'leftJoin',
    'groupBy', 'orderBy', 'orderByRaw', 'limit', 'select', 'insert', 'onConflict', 'ignore',
  ].forEach((m) => { q[m] = jest.fn(() => q); });
  q.first = jest.fn(async () => { if (firstError) throw firstError; return first; });
  q.returning = jest.fn(async () => returning);
  q.update = jest.fn(async () => updateResult);
  q.del = jest.fn(async () => 1);
  q.then = (resolve, reject) => Promise.resolve(result).then(resolve, reject);
  q.catch = (reject) => Promise.resolve(result).catch(reject);
  return q;
}

function setDbQueues(queues) {
  const map = new Map(Object.entries(queues).map(([k, v]) => [k, [...v]]));
  db.mockImplementation((table) => {
    const base = String(table).split(/\s+/)[0];
    const q = map.get(base);
    if (!q || !q.length) throw new Error(`Unexpected db table: ${table}`);
    return q.shift();
  });
  db.raw = jest.fn((sql, bindings) => ({ sql, bindings }));
  db.fn = { now: jest.fn(() => 'NOW()') };
  db.transaction = jest.fn(async (fn) => {
    const trx = (table) => db(table);
    trx.raw = db.raw;
    return fn(trx);
  });
}

let savedEnv;
beforeEach(() => {
  savedEnv = {
    GATE_NEW_LEAD_DRIP_STEPS: process.env.GATE_NEW_LEAD_DRIP_STEPS,
    GATE_NEW_LEAD_DRIP_EXTENDED: process.env.GATE_NEW_LEAD_DRIP_EXTENDED,
    GATE_LEAD_INSPECTION_LINK: process.env.GATE_LEAD_INSPECTION_LINK,
    LEAD_PREFILL_SECRET: process.env.LEAD_PREFILL_SECRET,
  };
  process.env.GATE_NEW_LEAD_DRIP_STEPS = 'true';
  process.env.GATE_NEW_LEAD_DRIP_EXTENDED = 'true';
  process.env.GATE_LEAD_INSPECTION_LINK = 'true';
  process.env.LEAD_PREFILL_SECRET = 'synthetic-test-secret-for-unit-tests';
  jest.clearAllMocks();
  hasRepliedSince.mockResolvedValue(false);
  leadLinkRefusal.mockResolvedValue(null);
});

afterEach(() => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

describe('lead-drip-close-token', () => {
  test('mints and verifies a valid token and rejects expired, tampered, or cross-namespace tokens', () => {
    const nowSec = 1796000000;
    const token = mintLeadDripCloseToken(LEAD_UUID, ENROLL_UUID, nowSec);
    expect(token).toBeTruthy();
    expect(verifyLeadDripCloseToken(token, nowSec + 100)).toEqual({
      leadId: LEAD_UUID,
      enrollmentId: ENROLL_UUID,
      exp: nowSec + TTL_SECONDS,
    });
    // Expired
    expect(verifyLeadDripCloseToken(token, nowSec + TTL_SECONDS + 1)).toBeNull();
    // Tampered
    expect(verifyLeadDripCloseToken(`${token.slice(0, -2)}AA`, nowSec + 10)).toBeNull();
    // Prefill token from different namespace must never verify
    const prefill = mintLeadPrefillToken(LEAD_UUID, nowSec);
    expect(verifyLeadDripCloseToken(prefill, nowSec + 10)).toBeNull();
    // Non-UUID fails closed
    expect(mintLeadDripCloseToken('not-a-uuid', ENROLL_UUID, nowSec)).toBeNull();
  });

  test('fails closed when no signing secret is configured', () => {
    const origJwt = process.env.JWT_SECRET;
    delete process.env.LEAD_PREFILL_SECRET;
    delete process.env.JWT_SECRET;
    try {
      expect(mintLeadDripCloseToken(LEAD_UUID, ENROLL_UUID)).toBeNull();
      expect(verifyLeadDripCloseToken(`${LEAD_UUID}.${ENROLL_UUID}.9999999999.abc`)).toBeNull();
    } finally {
      if (origJwt !== undefined) process.env.JWT_SECRET = origJwt;
    }
  });
});

describe('hot clicks migration', () => {
  test('creates new_lead_drip_hot_clicks idempotently and drops on down', async () => {
    const columns = [];
    const indexes = [];
    const tableBuilder = {
      uuid: jest.fn((name) => {
        columns.push(name);
        const col = {
          primary: jest.fn(() => col),
          defaultTo: jest.fn(() => col),
          notNullable: jest.fn(() => col),
          nullable: jest.fn(() => col),
          unique: jest.fn(() => col),
          references: jest.fn(() => col),
          inTable: jest.fn(() => col),
          onDelete: jest.fn(() => col),
        };
        return col;
      }),
      string: jest.fn((name) => {
        columns.push(name);
        const col = { notNullable: jest.fn(() => col), nullable: jest.fn(() => col) };
        return col;
      }),
      timestamp: jest.fn((name) => {
        columns.push(name);
        const col = { notNullable: jest.fn(() => col), nullable: jest.fn(() => col), defaultTo: jest.fn(() => col) };
        return col;
      }),
      index: jest.fn((cols, name) => indexes.push({ cols, name })),
    };
    const knex = {
      raw: jest.fn((s) => s),
      fn: { now: jest.fn(() => 'NOW()') },
      schema: {
        hasTable: jest.fn(async () => false),
        createTable: jest.fn(async (_name, cb) => cb(tableBuilder)),
        dropTableIfExists: jest.fn(async () => {}),
      },
    };
    await hotClicksMigration.up(knex);
    expect(knex.schema.createTable).toHaveBeenCalledWith('new_lead_drip_hot_clicks', expect.any(Function));
    expect(columns).toEqual(expect.arrayContaining([
      'id', 'enrollment_id', 'lead_id', 'customer_id', 'step_send_id', 'short_code_id',
      'cta_kind', 'clicked_at', 'alert_raised_at', 'nudge_scheduled_for', 'nudge_sent_at',
      'resolved_at', 'resolved_reason',
    ]));
    expect(indexes.length).toBe(2);

    // Second run when table exists is a no-op
    knex.schema.hasTable.mockResolvedValueOnce(true);
    await hotClicksMigration.up(knex);
    expect(knex.schema.createTable).toHaveBeenCalledTimes(1);

    await hotClicksMigration.down(knex);
    expect(knex.schema.dropTableIfExists).toHaveBeenCalledWith('new_lead_drip_hot_clicks');
  });
});

describe('3 service tracks, live pricing, dual CTAs & fail-closed links', () => {
  test('classifies Pest, Lawn/T&S, Specialty, and Termite/WDO accurately', () => {
    expect(classifyLeadDripTrack({ service_interest: 'General pest control' })).toBe('pest');
    expect(classifyLeadDripTrack({ service_interest: '' })).toBe('pest');
    expect(classifyLeadDripTrack({ service_interest: 'Lawn fertilization and weed control' })).toBe('lawn_ts');
    expect(classifyLeadDripTrack({ service_interest: 'Tree & shrub care' })).toBe('lawn_ts');
    expect(classifyLeadDripTrack({ service_interest: 'Mosquito control' })).toBe('specialty');
    expect(classifyLeadDripTrack({ service_interest: 'Rodent trapping and exclusion' })).toBe('specialty');
    expect(classifyLeadDripTrack({ service_interest: 'German roach treatment' })).toBe('specialty');
    expect(classifyLeadDripTrack({ service_interest: 'Termite inspection / WDO' })).toBe('termite_wdo');
    expect(classifyLeadDripTrack({ service_key: 'wdo_inspection' })).toBe('termite_wdo');
    expect(classifyLeadDripTrack({ service_key: 'tree_shrub_care' })).toBe('lawn_ts');
    expect(classifyLeadDripTrack({ service_key: 'bed_bug_treatment' })).toBe('specialty');
    expect(classifyLeadDripTrack({ service_interest: 'Mosquitoes' })).toBe('specialty');
    expect(classifyLeadDripTrack({ service_interest: 'Bed bugs' })).toBe('specialty');
    expect(classifyLeadDripTrack({ service_interest: 'Rodents' })).toBe('specialty');
    expect(classifyLeadDripTrack({ service_interest: 'Roaches' })).toBe('specialty');
    expect(classifyLeadDripTrack({ service_interest: 'Stinging Insect' })).toBe('specialty');
    expect(classifyLeadDripTrack({ service_interest: 'Fire ants and hornets' })).toBe('specialty');
    expect(classifyLeadDripTrack({ service_interest: 'Weeds and shrubs' })).toBe('lawn_ts');
  });

  test('computes live quarterly pest range from pricing-engine without hardcoded numbers', () => {
    const range = getLiveQuarterlyPestRange();
    expect(range).toBeTruthy();
    expect(range.low).toBeGreaterThan(50);
    expect(range.high).toBeGreaterThanOrEqual(range.low);
  });

  test('renders Pest Day 2 with live price range, Quote primary + Assessment secondary, no close link, Waves brand rules', async () => {
    const lead = {
      id: LEAD_UUID,
      email: 'pat@example.invalid',
      phone: '+19415550100',
      customer_id: CUST_UUID,
      service_interest: 'Ants and general pest',
    };
    const rendered = await renderTrackedNewLeadStep({
      step: { step_order: 1 },
      lead,
      enrollment: { id: ENROLL_UUID, customer_id: CUST_UUID },
      sendId: SEND_UUID,
      recipientEmail: 'pat@example.invalid',
    });
    expect(rendered.track).toBe('pest');
    const range = getLiveQuarterlyPestRange();
    expect(rendered.htmlBody).toContain(`$${range.low} to $${range.high} per application`);
    expect(rendered.htmlBody).toContain('Waves Pest Control');
    expect(rendered.htmlBody).not.toMatch(/free inspection|adam/i);
    // Quote button appears before Assessment button on Pest track
    expect(rendered.htmlBody.indexOf('Get My Exact Price')).toBeLessThan(
      rendered.htmlBody.indexOf('Book Free Waves Assessment'),
    );
    // Day 2 does NOT show Close my file
    expect(rendered.links.closeUrl).toBeNull();
    expect(rendered.htmlBody).not.toContain('Close my file');
  });

  test('renders Lawn Day 2 with NO pest price, Assessment primary + Quote secondary; Day 5 includes Close my file', async () => {
    const lead = {
      id: LEAD_UUID,
      email: 'sam@example.invalid',
      phone: '+19415550101',
      customer_id: CUST_UUID,
      service_interest: 'Lawn care weeds',
    };
    const day2 = await renderTrackedNewLeadStep({
      step: { step_order: 1 },
      lead,
      enrollment: { id: ENROLL_UUID, customer_id: CUST_UUID },
      sendId: SEND_UUID,
      recipientEmail: 'sam@example.invalid',
    });
    expect(day2.track).toBe('lawn_ts');
    expect(day2.htmlBody).not.toMatch(/\$\d+/);
    expect(day2.htmlBody.indexOf('Book Free Waves Assessment')).toBeLessThan(
      day2.htmlBody.indexOf('Get My Exact Price'),
    );

    const day5 = await renderTrackedNewLeadStep({
      step: { step_order: 2 },
      lead,
      enrollment: { id: ENROLL_UUID, customer_id: CUST_UUID },
      sendId: SEND_UUID,
      recipientEmail: 'sam@example.invalid',
    });
    expect(day5.links.closeUrl).toContain('/l/code-new_lead_drip_close');
    expect(day5.htmlBody).toContain('Close my file');
  });

  test('fails closed on bearer links when recipient mismatches lead email or shortener fails', async () => {
    const lead = {
      id: LEAD_UUID,
      email: 'owner@example.invalid',
      phone: '+19415550102',
      customer_id: CUST_UUID,
      service_interest: 'General pest',
    };
    // Recipient mismatch -> no bearer tokens minted, falls back to plain /quote
    const wrongRecipient = await renderTrackedNewLeadStep({
      step: { step_order: 3 },
      lead,
      enrollment: { id: ENROLL_UUID, customer_id: CUST_UUID },
      sendId: SEND_UUID,
      recipientEmail: 'other@example.invalid',
    });
    expect(wrongRecipient.links.assessmentUrl).toBeNull();
    expect(wrongRecipient.links.closeUrl).toBeNull();
    expect(wrongRecipient.htmlBody).not.toContain('#vlead=');

    // Shortener failure -> never leaks raw prefill/consultation/close token
    createShortCode.mockRejectedValueOnce(new Error('db_down'))
      .mockRejectedValueOnce(new Error('db_down'))
      .mockRejectedValueOnce(new Error('db_down'));
    const failedShort = await renderTrackedNewLeadStep({
      step: { step_order: 3 },
      lead,
      enrollment: { id: ENROLL_UUID, customer_id: CUST_UUID },
      sendId: SEND_UUID,
      recipientEmail: 'owner@example.invalid',
    });
    expect(failedShort.links.quoteUrl).toBe('https://portal.wavespestcontrol.com/quote');
    expect(failedShort.links.assessmentUrl).toBeNull();
    expect(failedShort.links.closeUrl).toBeNull();
    expect(failedShort.htmlBody).not.toContain('#vlead=');
    expect(failedShort.htmlBody).not.toContain('lead-drip/close/');
  });
});

describe('stop rules & 48-hour manual-outreach breather', () => {
  const ENROLLED_AT = new Date('2026-11-28T14:00:00Z');
  const NOW = new Date('2026-11-30T14:00:00Z');
  const baseEnrollment = {
    id: ENROLL_UUID,
    template_key: 'new_lead',
    customer_id: CUST_UUID,
    email: 'pat@example.invalid',
    first_name: 'Pat',
    status: 'active',
    enrolled_at: ENROLLED_AT,
    metadata: { lead_id: LEAD_UUID },
  };
  const openPestLead = {
    phone: '+19415550199',
    converted_at: null,
    estimate_id: '77777777-7777-4777-8777-777777777777',
    customer_id: CUST_UUID,
    status: 'new',
    deleted_at: null,
    is_commercial: false,
    service_interest: 'General pest control',
    service_key: 'pest_control',
    extracted_data: null,
    lost_reason: null,
  };

  test('ignores unsent draft estimate under GATE_NEW_LEAD_DRIP_EXTENDED so drip keeps running', async () => {
    const estQ1 = chain({ first: null });
    const estQ2 = chain({ first: null });
    setDbQueues({
      leads: [chain({ first: openPestLead })],
      estimates: [estQ1, estQ2],
      scheduled_services: [chain({ first: null })],
      invoices: [chain({ first: null })],
      customers: [chain({ first: { pipeline_stage: 'new_lead' } }), chain({ first: { phone: '+19415550199' } })],
      newsletter_subscribers: [chain({ first: null })],
      call_log: [chain({ first: null })],
      sms_log: [chain({ first: null })],
      audit_log: [chain({ first: null })],
      lead_activities: [chain({ first: null })],
      emails: [chain({ result: [] }), chain({ result: [] })],
    });
    const verdict = await newLeadDripStop(baseEnrollment, 'pat@example.invalid', { now: NOW });
    expect(verdict).toBeNull();
    // Confirm both estimate queries applied the NON_DRAFT_ESTIMATE_SQL filter
    expect(estQ1.whereRaw).toHaveBeenCalledWith(stopInternals.NON_DRAFT_ESTIMATE_SQL);
    expect(estQ2.whereRaw).toHaveBeenCalledWith(stopInternals.NON_DRAFT_ESTIMATE_SQL);
  });

  test('stops on Termite/WDO lead after Step 0', async () => {
    setDbQueues({
      leads: [chain({ first: { ...openPestLead, estimate_id: null, service_interest: 'WDO termite inspection' } })],
      estimates: [chain({ first: null }), chain({ first: null })],
      scheduled_services: [chain({ first: null })],
      invoices: [chain({ first: null })],
      customers: [chain({ first: { pipeline_stage: 'new_lead' } })],
    });
    const verdict = await newLeadDripStop(baseEnrollment, 'pat@example.invalid', { now: NOW });
    expect(verdict?.cancelReason).toBe('new_lead_termite_wdo');
  });

  test('stops on an answered phone call since enrollment', async () => {
    setDbQueues({
      leads: [chain({ first: { ...openPestLead, estimate_id: null } })],
      estimates: [chain({ first: null }), chain({ first: null })],
      scheduled_services: [chain({ first: null })],
      invoices: [chain({ first: null })],
      customers: [chain({ first: { pipeline_stage: 'new_lead' } }), chain({ first: { phone: '+19415550199' } })],
      newsletter_subscribers: [chain({ first: null })],
      call_log: [chain({ first: { id: 'call-answered-1' } })],
    });
    const verdict = await newLeadDripStop(baseEnrollment, 'pat@example.invalid', { now: NOW });
    expect(verdict?.cancelReason).toBe('new_lead_answered_call');
  });

  test('defers next_send_at by 48h (breather) on manual outbound SMS without cancelling enrollment', async () => {
    const manualSentAt = new Date(NOW.getTime() - 10 * 3600 * 1000); // 10h ago -> resume in 38h
    setDbQueues({
      leads: [chain({ first: { ...openPestLead, estimate_id: null } })],
      estimates: [chain({ first: null }), chain({ first: null })],
      scheduled_services: [chain({ first: null })],
      invoices: [chain({ first: null })],
      customers: [chain({ first: { pipeline_stage: 'new_lead' } }), chain({ first: { phone: '+19415550199' } })],
      newsletter_subscribers: [chain({ first: null })],
      call_log: [chain({ first: null })],
      sms_log: [chain({ first: { created_at: manualSentAt } })],
      audit_log: [chain({ first: null })],
      lead_activities: [chain({ first: null })],
      emails: [chain({ result: [] }), chain({ result: [] })],
    });
    const verdict = await newLeadDripStop(baseEnrollment, 'pat@example.invalid', { now: NOW });
    expect(verdict?.defer).toBe(true);
    expect(verdict?.deferUntil).toBeInstanceOf(Date);
    expect(verdict.deferUntil.getTime()).toBe(manualSentAt.getTime() + MANUAL_BREATHER_MS);
  });

  test('automation-runner applies 48h deferUntil by deleting queued send and updating next_send_at without cancelling', async () => {
    const manualSentAt = new Date(Date.now() - 4 * 3600 * 1000);
    const sendDelChain = chain();
    const enrollUpdateChain = chain();
    const step1 = {
      id: NEW_LEAD_DRIP_STEP_IDS[0],
      step_order: 1,
      delay_hours: 48,
      subject: 'Stored subject',
      html_body: '<p>Stored</p>',
      text_body: 'Stored',
      from_email: 'automations@wavespestcontrol.com',
      enabled: false,
    };
    const liveEnrollment = {
      ...baseEnrollment,
      current_step: 1,
      next_send_at: new Date(Date.now() - 1000),
      metadata: { lead_id: LEAD_UUID, passed_step_order: 0, passed_step_id: 'step-0', passed_step_ids: ['step-0'] },
    };
    setDbQueues({
      automation_enrollments: [chain({ first: liveEnrollment }), chain({ first: liveEnrollment }), enrollUpdateChain],
      automation_templates: [chain({ first: { key: 'new_lead', name: 'New Lead', asm_group: 'newsletter' } })],
      automation_steps: [chain({ result: [{ id: 'step-0', step_order: 0, delay_hours: 0, html_body: 'x', text_body: 'x' }, step1] })],
      automation_step_sends: [chain({ returning: [{ id: SEND_UUID }] }), sendDelChain],
      email_suppressions: [chain({ result: [] })],
      leads: [chain({ first: { ...openPestLead, estimate_id: null } })],
      estimates: [chain({ first: null }), chain({ first: null })],
      scheduled_services: [chain({ first: null })],
      invoices: [chain({ first: null })],
      customers: [chain({ first: { pipeline_stage: 'new_lead' } }), chain({ first: { phone: '+19415550199' } })],
      newsletter_subscribers: [chain({ first: null })],
      call_log: [chain({ first: null })],
      sms_log: [chain({ first: { created_at: manualSentAt } })],
      audit_log: [chain({ first: null })],
      lead_activities: [chain({ first: null })],
      emails: [chain({ result: [] }), chain({ result: [] })],
    });
    const res = await sendStep(ENROLL_UUID);
    expect(res.sent).toBe(false);
    expect(res.deferred).toBe(true);
    expect(sendDelChain.del).toHaveBeenCalledTimes(1);
    expect(enrollUpdateChain.update).toHaveBeenCalledWith(expect.objectContaining({
      next_send_at: new Date(manualSentAt.getTime() + MANUAL_BREATHER_MS),
    }));
    expect(sendgrid.sendOne).not.toHaveBeenCalled();
  });
});

describe('hot-click watcher (processNewLeadDripHotClicks)', () => {
  test('returns immediately with zero queries while GATE_NEW_LEAD_DRIP_EXTENDED is off', async () => {
    delete process.env.GATE_NEW_LEAD_DRIP_EXTENDED;
    const res = await processNewLeadDripHotClicks();
    expect(res).toEqual({ skipped: 'gate_off', processed: 0, claimed: 0 });
    expect(db).not.toHaveBeenCalled();
  });

  test('claims eligible 2h+ click, raises deduped Leads bell, and pulls active enrollment next_send_at to +24h', async () => {
    const now = new Date('2026-11-30T18:00:00Z');
    const clickedAt = new Date('2026-11-30T15:00:00Z'); // 3h ago
    const activeEnroll = {
      id: ENROLL_UUID,
      template_key: 'new_lead',
      customer_id: CUST_UUID,
      email: 'pat@example.invalid',
      first_name: 'Pat',
      last_name: 'Synthetic',
      status: 'active',
      enrolled_at: new Date('2026-11-28T15:00:00Z'),
      metadata: { lead_id: LEAD_UUID },
    };
    const enrollUpdate = chain();
    const alertStampUpdate = chain();
    setDbQueues({
      short_code_clicks: [chain({
        result: [{
          short_code_id: SHORT_UUID,
          purpose: 'new_lead_drip_quote',
          lead_id: LEAD_UUID,
          customer_id: CUST_UUID,
          step_send_id: SEND_UUID,
          enrollment_id: ENROLL_UUID,
          clicked_at: clickedAt,
        }],
      })],
      automation_enrollments: [chain({ first: activeEnroll }), enrollUpdate],
      leads: [
        chain({
          first: {
            phone: '+19415550199', converted_at: null, estimate_id: null, customer_id: CUST_UUID,
            status: 'new', deleted_at: null, is_commercial: false, service_interest: 'General pest',
            service_key: 'pest', extracted_data: null, lost_reason: null,
          },
        }),
        chain({ first: { id: LEAD_UUID, first_name: 'Pat', last_name: 'Synthetic', phone: '+19415550199' } }),
      ],
      estimates: [chain({ first: null }), chain({ first: null })],
      scheduled_services: [chain({ first: null })],
      invoices: [chain({ first: null })],
      customers: [chain({ first: { pipeline_stage: 'new_lead' } }), chain({ first: { phone: '+19415550199' } })],
      newsletter_subscribers: [chain({ first: null })],
      call_log: [chain({ first: null })],
      sms_log: [chain({ first: null })],
      audit_log: [chain({ first: null })],
      lead_activities: [chain({ first: null })],
      emails: [chain({ result: [] }), chain({ result: [] })],
      new_lead_drip_hot_clicks: [
        chain({ result: [] }), // retryPendingHotClickBells -> none
        chain({ first: null }), // 72h dedupe check -> none
        chain({ returning: [{ id: CLAIM_UUID, lead_id: LEAD_UUID, enrollment_id: ENROLL_UUID }] }), // claim insert
        alertStampUpdate, // stamp alert_raised_at
      ],
    });

    const stats = await processNewLeadDripHotClicks({ now });
    expect(stats.claimed).toBe(1);
    expect(raiseAdminAlert).toHaveBeenCalledWith(
      'lead',
      expect.objectContaining({ area: 'Leads', link: `/admin/pipeline?tab=leads&leadsTab=followup&lead=${LEAD_UUID}` }),
      expect.objectContaining({ bell: true, dedupeKey: `new-lead-drip-hot-click:${CLAIM_UUID}` }),
    );
    expect(enrollUpdate.update).toHaveBeenCalledTimes(1);
    expect(alertStampUpdate.update).toHaveBeenCalledTimes(1);
  });

  test('retries pending hot-click claims whose alert_raised_at is still NULL', async () => {
    const now = new Date('2026-11-30T18:00:00Z');
    const stampUpdate = chain();
    setDbQueues({
      new_lead_drip_hot_clicks: [
        chain({ result: [{ id: CLAIM_UUID, enrollment_id: ENROLL_UUID, lead_id: LEAD_UUID, cta_kind: 'quote' }] }),
        stampUpdate,
      ],
      automation_enrollments: [chain({ first: null })],
      leads: [chain({ first: { id: LEAD_UUID, first_name: 'Pat', last_name: 'Synthetic', phone: '+19415550199' } })],
      short_code_clicks: [chain({ result: [] })],
    });

    const stats = await processNewLeadDripHotClicks({ now });
    expect(stats.retriedBells).toBe(1);
    expect(raiseAdminAlert).toHaveBeenCalledWith(
      'lead',
      expect.objectContaining({ area: 'Leads' }),
      expect.objectContaining({ dedupeKey: `new-lead-drip-hot-click:${CLAIM_UUID}` }),
    );
    expect(stampUpdate.update).toHaveBeenCalledWith(expect.objectContaining({ alert_raised_at: now }));
  });

  test('newLeadDripStop awaits extended stop lookups inside its try/catch and excludes voicemail on outbound calls', async () => {
    const { _test } = require('../services/new-lead-drip-stops');
    expect(_test.ANSWERED_CALL_PROOF_SQL).toContain("NOT LIKE 'machine%'");
    expect(_test.ANSWERED_CALL_PROOF_SQL).toContain("is_voicemail");
    expect(_test.ANSWERED_CALL_PROOF_SQL).toContain("v2_extraction_status = 'valid'");

    const failingCallLog = chain();
    failingCallLog.first = jest.fn(async () => {
      const err = new Error('db failure mentioning pat@example.invalid');
      err.code = '57P01';
      throw err;
    });
    const enrollmentFixture = {
      id: ENROLL_UUID,
      template_key: 'new_lead',
      customer_id: CUST_UUID,
      email: 'pat@example.invalid',
      enrolled_at: new Date('2026-11-20T15:00:00Z'),
      metadata: { lead_id: LEAD_UUID },
    };
    const leadFixture = {
      phone: '+19415550199',
      converted_at: null,
      estimate_id: null,
      customer_id: CUST_UUID,
      status: 'new',
      deleted_at: null,
      is_commercial: false,
      service_interest: 'General pest',
      service_key: 'pest',
      extracted_data: null,
      lost_reason: null,
    };
    setDbQueues({
      leads: [chain({ first: leadFixture })],
      estimates: [chain({ first: null }), chain({ first: null })],
      scheduled_services: [chain({ first: null })],
      invoices: [chain({ first: null })],
      customers: [chain({ first: { pipeline_stage: 'new_lead' } }), chain({ first: { phone: '+19415550199' } })],
      newsletter_subscribers: [chain({ first: null })],
      call_log: [failingCallLog],
    });
    const stop = await newLeadDripStop(enrollmentFixture, enrollmentFixture.email);
    expect(stop).toEqual(expect.objectContaining({ defer: true }));
  });

  test('newLeadDripStop parses real Gmail SENT recipient headers and returns bounded 48h deferUntil', async () => {
    const now = new Date('2026-11-30T18:00:00Z');
    const staffEmailAt = new Date('2026-11-30T10:00:00Z'); // 8h ago -> 40h left in breather
    const enrollmentFixture = {
      id: ENROLL_UUID,
      template_key: 'new_lead',
      customer_id: CUST_UUID,
      email: 'pat@example.invalid',
      enrolled_at: new Date('2026-11-20T15:00:00Z'),
      metadata: { lead_id: LEAD_UUID },
    };
    const leadFixture = {
      phone: '+19415550199',
      converted_at: null,
      estimate_id: null,
      customer_id: CUST_UUID,
      status: 'new',
      deleted_at: null,
      is_commercial: false,
      service_interest: 'General pest',
      service_key: 'pest',
      extracted_data: null,
      lost_reason: null,
    };
    setDbQueues({
      leads: [chain({ first: leadFixture })],
      estimates: [chain({ first: null }), chain({ first: null })],
      scheduled_services: [chain({ first: null })],
      invoices: [chain({ first: null })],
      customers: [chain({ first: { pipeline_stage: 'new_lead' } }), chain({ first: { phone: '+19415550199' } })],
      newsletter_subscribers: [chain({ first: null })],
      call_log: [chain({ first: null })],
      sms_log: [chain({ first: null })],
      audit_log: [chain({ first: null })],
      lead_activities: [chain({ first: null })],
      emails: [
        chain({
          result: [{
            received_at: staffEmailAt,
            to_address: 'Pat Synthetic <pat@example.invalid>',
            cc_address: '',
            bcc_address: '',
          }],
        }),
        chain({ result: [] }),
      ],
    });
    const stop = await newLeadDripStop(enrollmentFixture, enrollmentFixture.email, { now });
    expect(stop).toEqual(expect.objectContaining({
      defer: true,
      deferUntil: new Date(staffEmailAt.getTime() + MANUAL_BREATHER_MS),
    }));
  });

  test('newLeadDripStop ignores inbound emails.updated_at churn and honors immutable auto-reply send time', async () => {
    const now = new Date('2026-11-30T18:00:00Z');
    const enrollmentFixture = {
      id: ENROLL_UUID,
      template_key: 'new_lead',
      customer_id: CUST_UUID,
      email: 'pat@example.invalid',
      enrolled_at: new Date('2026-11-20T15:00:00Z'),
      metadata: { lead_id: LEAD_UUID },
    };
    const leadFixture = {
      phone: '+19415550199',
      converted_at: null,
      estimate_id: null,
      customer_id: CUST_UUID,
      status: 'new',
      deleted_at: null,
      is_commercial: false,
      service_interest: 'General pest',
      service_key: 'pest',
      extracted_data: null,
      lost_reason: null,
    };

    // Stale auto-reply (>48h ago) whose inbound row was touched 1h ago returns no breather.
    setDbQueues({
      leads: [chain({ first: leadFixture })],
      estimates: [chain({ first: null }), chain({ first: null })],
      scheduled_services: [chain({ first: null })],
      invoices: [chain({ first: null })],
      customers: [chain({ first: { pipeline_stage: 'new_lead' } }), chain({ first: { phone: '+19415550199' } })],
      newsletter_subscribers: [chain({ first: null })],
      call_log: [chain({ first: null })],
      sms_log: [chain({ first: null })],
      audit_log: [chain({ first: null })],
      lead_activities: [chain({ first: null })],
      emails: [
        chain({ result: [] }),
        chain({ result: [{ draft_gmail_id: 'auto_sent:msg-old' }] }),
        chain({ first: null }),
      ],
    });
    expect(await newLeadDripStop(enrollmentFixture, enrollmentFixture.email, { now })).toBeNull();

    // Immutable audit_log timestamp from 6h ago triggers exact 48h breather.
    const autoReplySentAt = new Date('2026-11-30T12:00:00Z');
    setDbQueues({
      leads: [chain({ first: leadFixture })],
      estimates: [chain({ first: null }), chain({ first: null })],
      scheduled_services: [chain({ first: null })],
      invoices: [chain({ first: null })],
      customers: [chain({ first: { pipeline_stage: 'new_lead' } }), chain({ first: { phone: '+19415550199' } })],
      newsletter_subscribers: [chain({ first: null })],
      call_log: [chain({ first: null })],
      sms_log: [chain({ first: null })],
      audit_log: [chain({ first: { created_at: autoReplySentAt } })],
      lead_activities: [chain({ first: null })],
      emails: [chain({ result: [] }), chain({ result: [] })],
    });
    expect(await newLeadDripStop(enrollmentFixture, enrollmentFixture.email, { now })).toEqual(expect.objectContaining({
      defer: true,
      deferUntil: new Date(autoReplySentAt.getTime() + MANUAL_BREATHER_MS),
    }));
  });

  test('testSequence routes new_lead drip steps through the tracked renderer with non-bearer test links when extended gate is on', async () => {
    setDbQueues({
      automation_templates: [chain({ first: { key: 'new_lead', name: 'New Lead', asm_group: 'newsletter' } })],
      automation_steps: [chain({
        result: [{
          id: NEW_LEAD_DRIP_STEP_IDS[0],
          step_order: 1,
          delay_hours: 48,
          subject: 'Old stored subject',
          html_body: '<p>Old stored body</p>',
          text_body: 'Old stored body',
          from_email: 'automations@wavespestcontrol.com',
          from_name: 'Waves Pest Control',
        }],
      })],
    });
    const out = await testSequence({ templateKey: 'new_lead', toEmail: 'staff@example.invalid' });
    expect(out.results[0].sent).toBe(true);
    const range = getLiveQuarterlyPestRange();
    expect(sendgrid.sendOne).toHaveBeenCalledWith(expect.objectContaining({
      to: 'staff@example.invalid',
      subject: '[TEST step 1] What pest control costs at a home like yours',
      text: expect.stringContaining(`$${range.low} to $${range.high} per application`),
    }));
    expect(createShortCode).not.toHaveBeenCalled();
  });
});

describe('public safe Close-my-file route (/api/public/lead-drip/close/:token)', () => {
  async function withServer(fn) {
    const app = express();
    app.use('/api/public/lead-drip', publicLeadDripRouter.preParserGuard);
    app.use(express.urlencoded({ extended: false }));
    app.use(express.json());
    app.use('/api/public/lead-drip', publicLeadDripRouter);
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    try {
      await fn(`http://127.0.0.1:${port}`);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  }

  test('returns uniform 404 with privacy headers while GATE_NEW_LEAD_DRIP_EXTENDED is dark', async () => {
    delete process.env.GATE_NEW_LEAD_DRIP_EXTENDED;
    const token = mintLeadDripCloseToken(LEAD_UUID, ENROLL_UUID);
    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/api/public/lead-drip/close/${token}`);
      expect(res.status).toBe(404);
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(res.headers.get('x-robots-tag')).toBe('noindex');
      expect(res.headers.get('referrer-policy')).toBe('no-referrer');
      expect(db).not.toHaveBeenCalled();
    });
  });

  test('GET renders confirm form with zero writes; POST atomically closes enrollment, lead, hot clicks, and logs activity', async () => {
    const token = mintLeadDripCloseToken(LEAD_UUID, ENROLL_UUID);
    await withServer(async (baseUrl) => {
      // GET: read-only
      setDbQueues({
        automation_enrollments: [chain({ first: { id: ENROLL_UUID, status: 'active', metadata: { lead_id: LEAD_UUID } } })],
        leads: [chain({ first: { id: LEAD_UUID, status: 'new', lost_reason: null, converted_at: null } })],
      });
      const getRes = await fetch(`${baseUrl}/api/public/lead-drip/close/${token}`);
      const getText = await getRes.text();
      expect(getRes.status).toBe(200);
      expect(getText).toContain('Yes, close my file');
      expect(getText).toContain('method="POST"');

      // POST: atomic mutation
      const enrollUpdate = chain();
      const leadUpdate = chain({ updateResult: 1 });
      const activityInsert = chain();
      const hotClickUpdate = chain();
      setDbQueues({
        automation_enrollments: [
          chain({ first: { id: ENROLL_UUID, status: 'active', metadata: { lead_id: LEAD_UUID } } }),
          enrollUpdate,
        ],
        leads: [
          chain({ first: { id: LEAD_UUID, status: 'new', lost_reason: null, converted_at: null } }),
          leadUpdate,
        ],
        lead_activities: [activityInsert],
        new_lead_drip_hot_clicks: [hotClickUpdate],
      });
      const postRes = await fetch(`${baseUrl}/api/public/lead-drip/close/${token}`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: '',
      });
      const postText = await postRes.text();
      expect(postRes.status).toBe(200);
      expect(postText).toContain('your file is closed');
      expect(enrollUpdate.update).toHaveBeenCalledWith(expect.objectContaining({ status: 'cancelled' }));
      expect(leadUpdate.update).toHaveBeenCalledWith(expect.objectContaining({ status: 'lost', lost_reason: 'already_handled' }));
      expect(activityInsert.insert).toHaveBeenCalledWith(expect.objectContaining({
        lead_id: LEAD_UUID,
        performed_by: 'lead_self_serve',
      }));
      expect(hotClickUpdate.update).toHaveBeenCalledWith(expect.objectContaining({ resolved_reason: 'lead_closed_file' }));
    });
  });

  test('Day 21 Close-my-file still allows closing an open lead after the final step completed the enrollment', async () => {
    const token = mintLeadDripCloseToken(LEAD_UUID, ENROLL_UUID);
    await withServer(async (baseUrl) => {
      setDbQueues({
        automation_enrollments: [chain({ first: { id: ENROLL_UUID, status: 'completed', metadata: { lead_id: LEAD_UUID } } })],
        leads: [chain({ first: { id: LEAD_UUID, status: 'new', lost_reason: null, converted_at: null } })],
      });
      const getRes = await fetch(`${baseUrl}/api/public/lead-drip/close/${token}`);
      const getText = await getRes.text();
      expect(getRes.status).toBe(200);
      expect(getText).toContain('Yes, close my file');
    });
  });
});

describe('scheduler retirement of dead 0-of-93 phone-only SMS drip', () => {
  test('scheduler runs new-lead-drip-hot-clicks and no longer schedules processPhoneOnlyLeadSmsDrip', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'services', 'scheduler.js'), 'utf8');
    expect(src).toContain('new-lead-drip-hot-clicks');
    expect(src).toContain('processNewLeadDripHotClicks');
    expect(src).not.toContain('processPhoneOnlyLeadSmsDrip');
  });
});
