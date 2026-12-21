/**
 * Fail-first guard tests for owner ruling 2026-12-21:
 * Email review requests are turned off everywhere (automatic Day-7/8 steps,
 * SMS->email fallback, manual Email/Both sends, template test sends), while
 * SMS review requests, check-ins, and post-review review_thank_you_* emails
 * stay live.
 */

const PREV_ENV = {
  GATE_REVIEW_SEQUENCES: process.env.GATE_REVIEW_SEQUENCES,
  GATE_CRON_JOBS: process.env.GATE_CRON_JOBS,
  GATE_VISIT_FOLLOWUP_COMPOSER: process.env.GATE_VISIT_FOLLOWUP_COMPOSER,
  GATE_VISIT_FOLLOWUP_AI_REWRITE: process.env.GATE_VISIT_FOLLOWUP_AI_REWRITE,
  GATE_SMS_SEND_WINDOW: process.env.GATE_SMS_SEND_WINDOW,
  GATE_REVIEW_DIRECT_LINK: process.env.GATE_REVIEW_DIRECT_LINK,
};
process.env.GATE_REVIEW_SEQUENCES = 'true';
process.env.GATE_CRON_JOBS = 'true';
process.env.GATE_VISIT_FOLLOWUP_COMPOSER = 'true';
process.env.GATE_VISIT_FOLLOWUP_AI_REWRITE = 'true';
process.env.GATE_SMS_SEND_WINDOW = 'false';
process.env.GATE_REVIEW_DIRECT_LINK = 'false';

const mockSendCustomerMessage = jest.fn(async () => ({
  sent: true,
  deliveryOutcome: 'accepted',
  providerMessageId: 'SM-guard-1',
  auditLogId: 'audit-guard-1',
}));
const mockSendgridSendOne = jest.fn(async () => ({ messageId: 'sg-guard-1' }));
const mockMarkerDb = jest.fn(() => {
  const q = {
    where: jest.fn(() => q),
    insert: jest.fn(() => q),
    update: jest.fn(() => q),
    returning: jest.fn(async () => []),
    first: jest.fn(async () => null),
    then: (res, rej) => Promise.resolve([]).then(res, rej),
    catch: (rej) => Promise.resolve([]).catch(rej),
  };
  return q;
});

jest.mock('../models/db', () => jest.fn());
jest.mock('../models/marker-db', () => () => mockMarkerDb);
jest.mock('../services/sendgrid-mail', () => ({
  newsletterGroupId: jest.fn(() => 101),
  serviceGroupId: jest.fn(() => 202),
  sendOne: (...args) => mockSendgridSendOne(...args),
  applyAnnualOfferGuard: jest.fn(async ({ html, text, estimateIds }) => ({
    sendHtml: html,
    sendText: text,
    sendEstimateIds: estimateIds,
  })),
  isDefiniteRejection: jest.fn((err) => [400, 401, 403, 404, 405, 413, 415, 422, 429].includes(Number(err?.status))),
}));
jest.mock('../services/notification-service', () => ({ notifyAdmin: jest.fn(async () => ({})) }));
jest.mock('../services/messaging/send-customer-message', () => ({
  sendCustomerMessage: (...args) => mockSendCustomerMessage(...args),
}));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/short-url', () => ({
  shortenOrPassthrough: jest.fn(async (url) => url),
  existingShortUrlFor: jest.fn(async () => null),
  allShortUrlsFor: jest.fn(async () => []),
}));
jest.mock('../utils/portal-url', () => ({ publicPortalUrl: () => 'https://portal.test' }));
jest.mock('../utils/cron-lock', () => ({
  runExclusive: jest.fn(async (_key, fn) => fn()),
  wasLockSkipped: jest.fn((r) => Boolean(r && r.skipped)),
}));
jest.mock('../services/visit-completion-packets', () => ({
  enrollVisitCompletionReview: jest.fn(),
  enrollVisitCompletionReviewForInvoice: jest.fn(),
}));
jest.mock('../services/review-ask-drafter', () => ({
  __private: jest.requireActual('../services/review-ask-drafter').__private,
  verifyDraftBody: jest.requireActual('../services/review-ask-drafter').verifyDraftBody,
  verifyEmailIntro: jest.requireActual('../services/review-ask-drafter').verifyEmailIntro,
  HeldTouch: jest.requireActual('../services/review-ask-drafter').HeldTouch,
  draftAskBody: jest.fn(async () => null),
  draftEmailIntro: jest.fn(async () => null),
  draftTechVoice: jest.fn(async () => null),
  holdIfRecentFriction: jest.fn(async () => false),
  recentUnpaidPaymentFailureFriction: jest.fn(async () => null),
}));
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, _res, next) => { req.technicianId = 'admin-1'; req.techRole = 'admin'; next(); },
  requireAdmin: (_req, _res, next) => next(),
  requireTechOrAdmin: (_req, _res, next) => next(),
}));
jest.mock('../services/google-business', () => ({}));
jest.mock('../services/review-incentives', () => ({}));
jest.mock('../services/review-reply/publisher', () => ({}));
jest.mock('../services/review-reply/drafter', () => ({}));
jest.mock('../services/review-reply/grounding', () => ({}));
jest.mock('../services/review-reply/runner', () => ({}));
jest.mock('../services/recipient-optin', () => ({
  optinHeldPhoneKeys: jest.fn(async () => new Map()),
  resolveServiceContactSmsRecipient: jest.fn(async (c) => ({
    phone: c?.service_contact_phone !== undefined ? c.service_contact_phone : (c?.phone || ''),
    name: c?.first_name || 'Customer',
    role: 'account_holder',
  })),
}));

const express = require('express');
const db = require('../models/db');
const EmailTemplateLibrary = require('../services/email-template-library');
const ReviewService = require('../services/review-request');
const PostVisitFollowUp = require('../services/post-visit-followup');
const adminReviewsRouter = require('../routes/admin-reviews');

const colName = (k) => String(k).split('.').pop();

function makeMemoryDb(seed = {}) {
  const tables = {};
  Object.keys(seed).forEach((k) => { tables[k] = seed[k].map((r) => ({ ...r })); });
  const getTable = (raw) => {
    const name = String(raw).split(/\s+as\s+/i)[0].trim();
    if (!tables[name]) tables[name] = [];
    return tables[name];
  };

  let idSeq = 1;
  const mock = jest.fn((rawTable) => {
    const primaryName = String(rawTable).split(/\s+as\s+/i)[0].trim();
    const primaryAlias = (String(rawTable).split(/\s+as\s+/i)[1] || primaryName).trim();
    const rows = () => getTable(rawTable);
    const filters = [];
    const belongsToPrimary = (col) => {
      const s = String(col);
      if (!s.includes('.')) return true;
      const prefix = s.split('.')[0];
      return prefix === primaryName || prefix === primaryAlias;
    };
    const apply = () => rows().filter((row) => filters.every((fn) => fn(row)));

    const q = {
      where(a, b, c) {
        if (typeof a === 'function') return q;
        if (a && typeof a === 'object') {
          Object.entries(a).forEach(([k, v]) => {
            if (!belongsToPrimary(k)) return;
            const col = colName(k);
            filters.push((r) => r[col] === v);
          });
        } else if (c !== undefined) {
          if (!belongsToPrimary(a)) return q;
          const col = colName(a);
          if (b === '=') filters.push((r) => r[col] === c);
          else if (b === '!=') filters.push((r) => r[col] !== c);
          else if (b === '>=') filters.push((r) => new Date(r[col]).getTime() >= new Date(c).getTime());
          else if (b === '<=') filters.push((r) => new Date(r[col]).getTime() <= new Date(c).getTime());
          else if (b === '<') filters.push((r) => new Date(r[col]).getTime() < new Date(c).getTime());
          else if (b === '>') filters.push((r) => new Date(r[col]).getTime() > new Date(c).getTime());
        } else if (b !== undefined) {
          if (!belongsToPrimary(a)) return q;
          const col = colName(a);
          filters.push((r) => r[col] === b);
        }
        return q;
      },
      andWhere(...args) { return q.where(...args); },
      whereNot(a, b) {
        if (a && typeof a === 'object') {
          Object.entries(a).forEach(([k, v]) => {
            if (!belongsToPrimary(k)) return;
            const col = colName(k);
            filters.push((r) => r[col] !== v);
          });
        } else if (b !== undefined && belongsToPrimary(a)) {
          const col = colName(a);
          filters.push((r) => r[col] !== b);
        }
        return q;
      },
      orWhere() { return q; },
      orWhereRaw() { return q; },
      orWhereNull() { return q; },
      orWhereNotNull() { return q; },
      whereIn(col, vals) {
        const key = colName(col);
        const set = new Set(Array.isArray(vals) ? vals : []);
        filters.push((r) => set.has(r[key]));
        return q;
      },
      whereNotIn(col, vals) {
        const key = colName(col);
        const set = new Set(Array.isArray(vals) ? vals : []);
        filters.push((r) => !set.has(r[key]));
        return q;
      },
      whereNull(col) {
        const key = colName(col);
        filters.push((r) => r[key] == null);
        return q;
      },
      whereNotNull(col) {
        const key = colName(col);
        filters.push((r) => r[key] != null);
        return q;
      },
      whereRaw() { return q; },
      whereExists() { return q; },
      whereNotExists() { return q; },
      join() { return q; },
      leftJoin() { return q; },
      joinRaw() { return q; },
      distinct() { return q; },
      select() { return q; },
      orderBy() { return q; },
      orderByRaw() { return q; },
      groupBy() { return q; },
      groupByRaw() { return q; },
      limit() { return q; },
      forUpdate() { return q; },
      skipLocked() { return q; },
      modify(fn) { if (typeof fn === 'function') fn(q); return q; },
      count() {
        const res = [{ count: String(apply().length), c: String(apply().length) }];
        return {
          first: jest.fn(async () => res[0]),
          then: (resolve, reject) => Promise.resolve(res).then(resolve, reject),
          catch: (reject) => Promise.resolve(res).catch(reject),
        };
      },
      first() {
        const hit = apply()[0];
        return Promise.resolve(hit ? { ...hit } : undefined);
      },
      insert(payload) {
        const list = Array.isArray(payload) ? payload : [payload];
        const inserted = list.map((item) => {
          const row = { id: item.id || `id-${idSeq++}`, created_at: new Date(), ...item };
          rows().push(row);
          return { ...row };
        });
        return {
          returning: jest.fn(async () => inserted),
          onConflict: jest.fn(() => ({ ignore: jest.fn(async () => inserted) })),
          then: (res, rej) => Promise.resolve(inserted).then(res, rej),
        };
      },
      update(patch) {
        if (primaryName === 'review_sequences' && typeof patch?.stop_reason === 'string' && patch.stop_reason.length > 24) {
          throw new Error(`value too long for type character varying(24): stop_reason="${patch.stop_reason}"`);
        }
        const matched = apply();
        matched.forEach((row) => {
          Object.entries(patch).forEach(([k, v]) => {
            if (v && typeof v === 'object' && v.__raw) return;
            row[k] = v;
          });
        });
        return {
          returning: jest.fn(async () => matched.map((r) => ({ ...r }))),
          then: (res, rej) => Promise.resolve(matched.length).then(res, rej),
          catch: (rej) => Promise.resolve(matched.length).catch(rej),
        };
      },
      delete() {
        const matched = new Set(apply());
        const arr = rows();
        const before = arr.length;
        for (let i = arr.length - 1; i >= 0; i -= 1) {
          if (matched.has(arr[i])) arr.splice(i, 1);
        }
        return Promise.resolve(before - arr.length);
      },
      del() { return q.delete(); },
      then(res, rej) {
        return Promise.resolve(apply().map((r) => ({ ...r }))).then(res, rej);
      },
      catch(rej) {
        return Promise.resolve(apply().map((r) => ({ ...r }))).catch(rej);
      },
    };
    return q;
  });

  mock.raw = jest.fn((sql, bindings) => ({ __raw: sql, bindings }));
  mock.fn = { now: () => new Date() };
  mock.transaction = jest.fn(async (fn) => fn(mock));
  mock.__tables = tables;
  return mock;
}

function wireDb(seed) {
  const mock = makeMemoryDb(seed);
  db.mockImplementation(mock);
  db.raw = mock.raw;
  db.fn = mock.fn;
  db.transaction = mock.transaction;
  return mock;
}

function makeTemplate(key, extra = {}) {
  return {
    id: `tpl-${key}`,
    template_key: key,
    name: key,
    status: 'active',
    mode: 'service',
    send_stream: 'service_operational',
    active_version_id: `ver-${key}`,
    allowed_variables: ['first_name', 'review_url', 'tech_name', 'intro_paragraph'],
    required_variables: ['first_name'],
    ...extra,
  };
}

function makeVersion(key, extra = {}) {
  return {
    id: `ver-${key}`,
    template_id: `tpl-${key}`,
    template: makeTemplate(key),
    subject: 'Hi {{first_name}}',
    preview_text: 'Quick note',
    text_body: '',
    blocks: [{ type: 'paragraph', content: 'Hi {{first_name}}!' }],
    ...extra,
  };
}

async function withReviewsServer(fn) {
  const app = express();
  app.use(express.json());
  app.use('/api/admin/reviews', adminReviewsRouter);
  app.use((err, _req, res, _next) => res.status(err.status || 500).json({ error: err.message }));
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}/api/admin/reviews`;
  try {
    return await fn(baseUrl);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

beforeEach(() => {
  jest.clearAllMocks();
  process.env.GATE_REVIEW_SEQUENCES = 'true';
  process.env.GATE_CRON_JOBS = 'true';
  process.env.GATE_VISIT_FOLLOWUP_COMPOSER = 'true';
  process.env.GATE_VISIT_FOLLOWUP_AI_REWRITE = 'true';
  process.env.GATE_SMS_SEND_WINDOW = 'false';
  process.env.GATE_REVIEW_DIRECT_LINK = 'false';
});

afterAll(() => {
  Object.entries(PREV_ENV).forEach(([k, v]) => {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  });
});

describe('EmailTemplateLibrary hard-stop for review_request_email', () => {
  const baseSeed = () => ({
    email_templates: [
      makeTemplate('review_request_email'),
      makeTemplate('review_thank_you_lwr', {
        allowed_variables: ['first_name'],
        required_variables: ['first_name'],
      }),
    ],
    email_template_versions: [
      makeVersion('review_request_email'),
      makeVersion('review_thank_you_lwr'),
    ],
    email_messages: [],
  });

  test('sendTemplate refuses review_request_email by templateKey (normal and test=true) with 409 EMAIL_REVIEW_REQUESTS_DISABLED', async () => {
    wireDb(baseSeed());
    await expect(EmailTemplateLibrary.sendTemplate({
      templateKey: 'review_request_email',
      to: 'pat@example.test',
      payload: { first_name: 'Pat' },
    })).rejects.toMatchObject({ status: 409, code: 'EMAIL_REVIEW_REQUESTS_DISABLED' });

    await expect(EmailTemplateLibrary.sendTemplate({
      templateKey: 'review_request_email',
      to: 'pat@example.test',
      payload: { first_name: 'Pat' },
      test: true,
    })).rejects.toMatchObject({ status: 409, code: 'EMAIL_REVIEW_REQUESTS_DISABLED' });

    expect(mockSendgridSendOne).not.toHaveBeenCalled();
  });

  test('sendTemplate refuses review_request_email by versionId (admin test-send path)', async () => {
    wireDb(baseSeed());
    await expect(EmailTemplateLibrary.sendTemplate({
      versionId: 'ver-review_request_email',
      to: 'pat@example.test',
      payload: { first_name: 'Pat' },
      test: true,
    })).rejects.toMatchObject({ status: 409, code: 'EMAIL_REVIEW_REQUESTS_DISABLED' });

    expect(mockSendgridSendOne).not.toHaveBeenCalled();
  });

  test('preflightTemplateSend refuses review_request_email but allows post-review review_thank_you_lwr', async () => {
    wireDb(baseSeed());
    await expect(EmailTemplateLibrary.preflightTemplateSend({
      templateKey: 'review_request_email',
      to: 'pat@example.test',
      payload: { first_name: 'Pat' },
    })).resolves.toMatchObject({ ok: false, code: 'EMAIL_REVIEW_REQUESTS_DISABLED' });

    const thankYou = await EmailTemplateLibrary.preflightTemplateSend({
      templateKey: 'review_thank_you_lwr',
      to: 'pat@example.test',
      payload: { first_name: 'Pat' },
    });
    expect(thankYou.ok).toBe(true);
  });

  test('NO_STORED_COPY_REPLAY blocks stored review_request emails on provider retry and bounce recovery while leaving thank-you emails unaffected', () => {
    const { staleStoredCopyReason, REVIEW_REQUEST_CATEGORY } = require('../constants/email-replay-exclusions');
    expect(staleStoredCopyReason([REVIEW_REQUEST_CATEGORY])).toMatch(/email review requests are turned off/i);
    expect(staleStoredCopyReason(['review_thank_you_lwr'])).toBeNull();
  });
});

describe('ReviewService cadence, fallback, and enrollment guards', () => {
  test('legacy 3-step sequence (Day-0 SMS, Day-4 SMS, Day-7 email): Day-4 SMS sends and completes immediately with zero Day-7 email scheduled', async () => {
    // Pin 10:30 AM EST so the daytime SMS cutoff never defers regardless of local clock.
    const daytime = new Date('2026-12-21T15:30:00Z').getTime();
    jest.useFakeTimers({
      now: daytime,
      doNotFake: ['nextTick', 'setImmediate', 'clearImmediate', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'queueMicrotask', 'performance', 'hrtime'],
    });
    try {
      const mock = wireDb({
        customers: [{ id: 'c-legacy-1', first_name: 'Alex', last_name: 'T', phone: '+19415550101', email: 'a@example.test', nearest_location_id: 'bradenton' }],
        notification_prefs: [{ customer_id: 'c-legacy-1', review_request: true, sms_enabled: true, email_enabled: true }],
        review_sequences: [{
          id: 'seq-legacy-1',
          customer_id: 'c-legacy-1',
          status: 'active',
          current_step: 1,
          touches_sent: 1,
          plan: JSON.stringify([
            { day: 0, channel: 'sms', templateKey: 'day0_ask' },
            { day: 4, channel: 'sms', templateKey: 'soft_reminder', weekdaysOnly: true },
            { day: 7, channel: 'email', templateKey: 'final_nudge' },
          ]),
          started_at: new Date(daytime - 4 * 86400000),
          next_run_at: new Date(daytime - 60000),
        }],
        review_requests: [],
        sms_log: [],
      });

      const out = await ReviewService.processReviewSequences();

      expect(out.completed).toBe(1);
      expect(mockSendCustomerMessage).toHaveBeenCalledTimes(1);
      expect(mockSendgridSendOne).not.toHaveBeenCalled();
      expect(mock.__tables.review_sequences[0]).toMatchObject({
        status: 'completed',
        stop_reason: 'completed',
        next_run_at: null,
      });
    } finally {
      jest.useRealTimers();
    }
  });

  test('legacy 3-step check-in sequence (Day-3 SMS, Day-5 SMS ask, Day-8 email): Day-5 SMS completes immediately with no Day-8 email', async () => {
    const daytime = new Date('2026-12-21T15:30:00Z').getTime();
    jest.useFakeTimers({
      now: daytime,
      doNotFake: ['nextTick', 'setImmediate', 'clearImmediate', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'queueMicrotask', 'performance', 'hrtime'],
    });
    try {
      const mock = wireDb({
        customers: [{ id: 'c-legacy-2', first_name: 'Jordan', last_name: 'R', phone: '+19415550102', email: 'm@example.test', nearest_location_id: 'sarasota' }],
        notification_prefs: [{ customer_id: 'c-legacy-2', review_request: true, sms_enabled: true, email_enabled: true }],
        review_sequences: [{
          id: 'seq-legacy-2',
          customer_id: 'c-legacy-2',
          status: 'active',
          current_step: 1,
          touches_sent: 1,
          plan: JSON.stringify([
            { day: 3, channel: 'sms', templateKey: 'checkin_pest', sendHourET: 10 },
            { day: 5, channel: 'sms', templateKey: 'day0_ask', sendHourET: 10 },
            { day: 8, channel: 'email', templateKey: 'final_nudge' },
          ]),
          started_at: new Date(daytime - 5 * 86400000),
          next_run_at: new Date(daytime - 60000),
        }],
        review_requests: [],
        sms_log: [],
      });

      const out = await ReviewService.processReviewSequences();

      expect(out.completed).toBe(1);
      expect(mockSendCustomerMessage).toHaveBeenCalledTimes(1);
      expect(mockSendgridSendOne).not.toHaveBeenCalled();
      expect(mock.__tables.review_sequences[0]).toMatchObject({
        status: 'completed',
        stop_reason: 'completed',
        next_run_at: null,
      });
    } finally {
      jest.useRealTimers();
    }
  });

  test('legacy sequence already sitting on Step 2 (email) skips and completes with zero emails and zero texts', async () => {
    const mock = wireDb({
      customers: [{ id: 'c-step2', first_name: 'Lee', last_name: 'P', phone: '+19415550103', email: 'lee@example.test', nearest_location_id: 'sarasota' }],
      notification_prefs: [{ customer_id: 'c-step2', review_request: true, sms_enabled: true, email_enabled: true }],
      review_sequences: [{
        id: 'seq-step2',
        customer_id: 'c-step2',
        status: 'active',
        current_step: 2,
        touches_sent: 2,
        plan: JSON.stringify([
          { day: 0, channel: 'sms', templateKey: 'day0_ask' },
          { day: 4, channel: 'sms', templateKey: 'soft_reminder' },
          { day: 7, channel: 'email', templateKey: 'final_nudge' },
        ]),
        started_at: new Date(Date.now() - 7 * 86400000),
        next_run_at: new Date(Date.now() - 60000),
      }],
      review_requests: [],
      sms_log: [],
    });

    const out = await ReviewService.processReviewSequences();

    expect(out.completed).toBe(1);
    expect(mockSendgridSendOne).not.toHaveBeenCalled();
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
    expect(mock.__tables.review_sequences[0]).toMatchObject({
      status: 'completed',
      stop_reason: 'completed',
    });
  });

  test('review_request_channel=email customer with sms_enabled=true receives zero texts and zero emails (enroll + touch + inline)', async () => {
    const mock = wireDb({
      customers: [{ id: 'c-pref-email', first_name: 'Casey', last_name: 'B', phone: '+19415550104', email: 'r@example.test', nearest_location_id: 'venice' }],
      notification_prefs: [{ customer_id: 'c-pref-email', review_request: true, sms_enabled: true, email_enabled: true, review_request_channel: 'email' }],
      review_sequences: [],
      review_requests: [],
      sms_log: [],
    });

    const enrolled = await ReviewService.enrollPostService({ customerId: 'c-pref-email', completedAt: new Date() });
    expect(enrolled).toMatchObject({ started: false, reason: 'no_review_channel' });
    expect(mock.__tables.review_sequences).toHaveLength(0);

    const touch = await ReviewService.sendOutreachTouch({
      customer: mock.__tables.customers[0],
      channel: 'sms',
      templateId: 'day0_ask',
      manageRetryVia: 'cron',
    });
    expect(touch).toMatchObject({ ok: false, blocked: true, terminal: true, reason: 'email_review_requests_disabled' });

    const inline = await ReviewService.createInline({ customerId: 'c-pref-email', triggeredBy: 'admin' });
    expect(inline).toBeNull();

    // Legacy gate-off enroll, sendSMS, and processFollowups must also block email-only customers from SMS.
    process.env.GATE_REVIEW_SEQUENCES = 'false';
    const legacyEnroll = await ReviewService.enrollPostService({ customerId: 'c-pref-email', completedAt: new Date() });
    expect(legacyEnroll).toMatchObject({ started: false, reason: 'no_review_channel' });

    mock.__tables.review_requests.push({
      id: 'rr-email-pref-pending',
      customer_id: 'c-pref-email',
      status: 'pending',
      channel: 'sms',
      template_key: 'day0_ask',
      token: 'tok-ep-1',
      location_id: 'venice',
      created_at: new Date(),
    });
    await ReviewService.sendSMS('rr-email-pref-pending');
    expect(mock.__tables.review_requests.find((r) => r.id === 'rr-email-pref-pending').status).toBe('suppressed');

    mock.__tables.review_requests.push({
      id: 'rr-email-pref-fu',
      customer_id: 'c-pref-email',
      status: 'sent',
      channel: 'sms',
      template_key: 'day0_ask',
      token: 'tok-ep-2',
      location_id: 'venice',
      sms_sent_at: new Date(Date.now() - 4 * 86400000),
      followup_sent: false,
      rated_at: null,
      score: null,
      created_at: new Date(Date.now() - 4 * 86400000),
    });
    await ReviewService.processFollowups();
    expect(mock.__tables.review_requests.find((r) => r.id === 'rr-email-pref-fu').followup_sent).toBe(true);

    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
    expect(mockSendgridSendOne).not.toHaveBeenCalled();
  });

  test('sms_enabled=false + email_enabled=true skips enrollment and stops active sequence as no_review_channel (not opted_out)', async () => {
    const mock = wireDb({
      customers: [{ id: 'c-sms-off', first_name: 'Eve', last_name: 'M', phone: '+19415550105', email: 'eve@example.test', nearest_location_id: 'venice' }],
      notification_prefs: [{ customer_id: 'c-sms-off', review_request: true, sms_enabled: false, email_enabled: true }],
      review_sequences: [],
      review_requests: [],
      sms_log: [],
    });

    const enrolled = await ReviewService.enrollPostService({ customerId: 'c-sms-off', completedAt: new Date() });
    expect(enrolled).toMatchObject({ started: false, reason: 'no_review_channel' });

    mock.__tables.review_sequences.push({
      id: 'seq-sms-off',
      customer_id: 'c-sms-off',
      status: 'active',
      current_step: 0,
      touches_sent: 0,
      plan: JSON.stringify([{ day: 0, channel: 'sms', templateKey: 'day0_ask' }]),
      started_at: new Date(Date.now() - 3600000),
      next_run_at: new Date(Date.now() - 60000),
    });

    const run = await ReviewService.processReviewSequences();
    expect(run.stopped).toBe(1);
    expect(mock.__tables.review_sequences[0]).toMatchObject({
      status: 'stopped',
      stop_reason: 'no_review_channel',
    });
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
    expect(mockSendgridSendOne).not.toHaveBeenCalled();
  });

  test('phone-less customer with email on file skips enrollment as no_contact (zero email fallback)', async () => {
    wireDb({
      customers: [{ id: 'c-nophone', first_name: 'Pat', last_name: 'N', phone: null, email: 'pat@example.test', nearest_location_id: 'bradenton' }],
      notification_prefs: [{ customer_id: 'c-nophone', review_request: true, sms_enabled: true, email_enabled: true }],
      review_sequences: [],
      review_requests: [],
    });

    const enrolled = await ReviewService.enrollPostService({ customerId: 'c-nophone', completedAt: new Date() });
    expect(enrolled).toMatchObject({ started: false, reason: 'no_contact' });
    expect(mockSendgridSendOne).not.toHaveBeenCalled();
  });

  test('persisted ask_context with reviewChannel=email stops the sequence cleanly without texting or emailing', async () => {
    const mock = wireDb({
      customers: [{ id: 'c-ctx-email', first_name: 'Sam', last_name: 'K', phone: '+19415550106', email: 'sam@example.test', nearest_location_id: 'bradenton' }],
      notification_prefs: [{ customer_id: 'c-ctx-email', review_request: true, sms_enabled: true, email_enabled: true }],
      review_sequences: [{
        id: 'seq-ctx-email',
        customer_id: 'c-ctx-email',
        status: 'active',
        current_step: 0,
        touches_sent: 0,
        ask_context: JSON.stringify({ reviewChannel: 'email', reviewCustomNote: 'Thanks for having us.' }),
        plan: JSON.stringify([{ day: 0, channel: 'email', strictChannel: true, templateKey: 'review_request_email' }]),
        started_at: new Date(Date.now() - 3600000),
        next_run_at: new Date(Date.now() - 60000),
      }],
      review_requests: [],
      sms_log: [],
    });

    const run = await ReviewService.processReviewSequences();
    expect(run.stopped).toBe(1);
    expect(mock.__tables.review_sequences[0]).toMatchObject({
      status: 'stopped',
      stop_reason: 'email_disabled',
    });
    expect(mock.__tables.review_sequences[0].stop_reason.length).toBeLessThanOrEqual(24);
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
    expect(mockSendgridSendOne).not.toHaveBeenCalled();
  });

  test('sendInlineEmailCopy clears legacy email_leg_owed_at and returns email_review_requests_disabled with zero sends', async () => {
    const mock = wireDb({
      review_requests: [{ id: 'rr-owed', customer_id: 'c-1', email_leg_owed_at: new Date() }],
    });

    const res = await ReviewService.sendInlineEmailCopy('rr-owed');
    expect(res).toEqual({ sent: false, reason: 'email_review_requests_disabled' });
    expect(mock.__tables.review_requests[0].email_leg_owed_at).toBeNull();
    expect(mockSendgridSendOne).not.toHaveBeenCalled();
  });

  test('evening SMS cutoff (>5 PM ET) defers a delayed sequence SMS to next morning 10 AM ET instead of falling back to email', async () => {
    // 7:30 PM EST on Mon 2026-12-21 = 2026-12-22T00:30:00Z -> next morning 10:00 AM EST = 2026-12-22T15:00:00Z
    const eveningMs = new Date('2026-12-22T00:30:00Z').getTime();
    jest.useFakeTimers({
      now: eveningMs,
      doNotFake: ['nextTick', 'setImmediate', 'clearImmediate', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'queueMicrotask', 'performance', 'hrtime'],
    });
    try {
      const mock = wireDb({
        customers: [{ id: 'c-eve', first_name: 'Jules', last_name: 'T', phone: '+19415550107', email: 'jules@example.test', nearest_location_id: 'bradenton' }],
        notification_prefs: [{ customer_id: 'c-eve', review_request: true, sms_enabled: true, email_enabled: true }],
        review_sequences: [{
          id: 'seq-eve',
          customer_id: 'c-eve',
          status: 'active',
          started_by: 'post_service',
          current_step: 1,
          touches_sent: 1,
          plan: JSON.stringify([
            { day: 0, channel: 'sms', templateKey: 'day0_ask' },
            { day: 4, channel: 'sms', templateKey: 'soft_reminder', weekdaysOnly: true },
          ]),
          started_at: new Date(eveningMs - 4 * 86400000),
          next_run_at: new Date(eveningMs - 60000),
        }],
        review_requests: [],
        sms_log: [],
      });

      const out = await ReviewService.processReviewSequences();
      expect(out.deferred).toBe(1);
      expect(out.sent).toBe(0);
      expect(mockSendCustomerMessage).not.toHaveBeenCalled();
      expect(mockSendgridSendOne).not.toHaveBeenCalled();
      const seq = mock.__tables.review_sequences[0];
      expect(seq.status).toBe('active');
      expect(new Date(seq.next_run_at).toISOString()).toBe('2026-12-22T15:00:00.000Z');
    } finally {
      jest.useRealTimers();
    }
  });

  test('promoted delayed admin step (day > 0 at index 0) still respects the 5 PM ET evening SMS cutoff', async () => {
    const eveningMs = new Date('2026-12-22T00:30:00Z').getTime();
    jest.useFakeTimers({
      now: eveningMs,
      doNotFake: ['nextTick', 'setImmediate', 'clearImmediate', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'queueMicrotask', 'performance', 'hrtime'],
    });
    try {
      const mock = wireDb({
        customers: [{ id: 'c-prom-eve', first_name: 'Jules', last_name: 'V', phone: '+19415550116', email: 'jules@example.test', nearest_location_id: 'bradenton' }],
        notification_prefs: [{ customer_id: 'c-prom-eve', review_request: true, sms_enabled: true, email_enabled: true }],
        review_sequences: [{
          id: 'seq-prom-eve',
          customer_id: 'c-prom-eve',
          status: 'active',
          started_by: 'admin-1',
          current_step: 0,
          touches_sent: 0,
          plan: JSON.stringify([{ day: 1, channel: 'sms', templateKey: 'soft_reminder' }]),
          started_at: new Date(eveningMs - 86400000),
          next_run_at: new Date(eveningMs - 60000),
        }],
        review_requests: [],
        sms_log: [],
      });

      const out = await ReviewService.processReviewSequences();
      expect(out.deferred).toBe(1);
      expect(out.sent).toBe(0);
      expect(mockSendCustomerMessage).not.toHaveBeenCalled();
      expect(mockSendgridSendOne).not.toHaveBeenCalled();
      expect(new Date(mock.__tables.review_sequences[0].next_run_at).toISOString()).toBe('2026-12-22T15:00:00.000Z');
    } finally {
      jest.useRealTimers();
    }
  });

  test('legacy sendSMS fails closed without texting when notification_prefs lookup throws', async () => {
    const base = makeMemoryDb({
      customers: [{ id: 'c-pref-err', first_name: 'Pat', last_name: 'E', phone: '+19415550117', email: 'pat@example.test' }],
      review_requests: [{ id: 'rr-pref-err', customer_id: 'c-pref-err', status: 'pending', token: 'tok-err', template_key: 'day0_ask', triggered_by: 'auto' }],
      sms_log: [],
    });
    db.mockImplementation((table) => {
      if (table === 'notification_prefs') {
        return { where: () => ({ first: () => Promise.reject(new Error('pg timeout')) }) };
      }
      return base(table);
    });
    await expect(ReviewService.sendSMS('rr-pref-err')).rejects.toThrow(/pg timeout/);
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
    expect(base.__tables.review_requests[0].status).toBe('pending');
  });

  test('_advanceStrandedSequenceStep completes a legacy sequence past a trailing Day-7 email step', async () => {
    const mock = wireDb({
      review_sequences: [{
        id: 'seq-stranded',
        customer_id: 'c-stranded',
        status: 'active',
        current_step: 1,
        touches_sent: 1,
        started_at: new Date(Date.now() - 4 * 86400000),
        next_run_at: null,
        plan: JSON.stringify([
          { day: 0, channel: 'sms', templateKey: 'day0_ask' },
          { day: 4, channel: 'sms', templateKey: 'soft_reminder', weekdaysOnly: true },
          { day: 7, channel: 'email', templateKey: 'final_nudge' },
        ]),
      }],
    });
    const moved = await ReviewService._advanceStrandedSequenceStep({ sequence_id: 'seq-stranded', sequence_step: 1 });
    expect(moved).toBe(true);
    expect(mock.__tables.review_sequences[0]).toMatchObject({
      status: 'completed',
      stop_reason: 'completed',
      next_run_at: null,
    });
  });

  test('review_request_channel=email with sms_enabled=true still allows private no-link SMS check-ins while stopping review asks', async () => {
    const mock = wireDb({
      customers: [{ id: 'c-checkin-ok', first_name: 'Pat', last_name: 'L', phone: '+19415550118', email: 'pat@example.test', nearest_location_id: 'bradenton' }],
      notification_prefs: [{ customer_id: 'c-checkin-ok', review_request: true, sms_enabled: true, email_enabled: true, review_request_channel: 'email' }],
      review_sequences: [{
        id: 'seq-checkin-ok',
        customer_id: 'c-checkin-ok',
        status: 'active',
        started_by: 'admin',
        current_step: 0,
        touches_sent: 0,
        plan: JSON.stringify([
          { day: 0, channel: 'sms', templateKey: 'resolution_check' },
          { day: 4, channel: 'sms', templateKey: 'soft_reminder' },
        ]),
        started_at: new Date(),
        next_run_at: new Date(Date.now() - 60000),
      }],
      review_requests: [],
      sms_log: [],
    });
    const out = await ReviewService.processReviewSequences();
    expect(out.sent).toBe(1);
    expect(mockSendCustomerMessage).toHaveBeenCalledTimes(1);
    expect(mockSendgridSendOne).not.toHaveBeenCalled();
    expect(mock.__tables.review_sequences[0]).toMatchObject({ status: 'active', current_step: 1 });
  });
});

describe('PostVisitFollowUp stale-client tolerance', () => {
  test('stale client sending reviewChannel=email completes visit cleanly and skips review enrollment without texting or emailing', async () => {
    wireDb({
      customers: [{ id: 'c-stale', first_name: 'Pat', last_name: 'R', phone: '+19415550108', email: 'pat@example.test' }],
      notification_prefs: [{ customer_id: 'c-stale', review_request: true, sms_enabled: true, email_enabled: true }],
      review_sequences: [],
    });

    const plan = PostVisitFollowUp.validateVisitComposerPayload({
      actor: { techRole: 'admin' },
      requestReview: true,
      serviceDate: '2026-12-21',
      firstName: 'Pat',
      techName: 'Adam',
      hasEmail: false,
      body: { reviewChannel: 'email', reviewCustomNote: 'Thanks for having us.' },
    });
    expect(plan).toMatchObject({ active: true, reviewChannel: 'email_disabled', reviewCustomNote: null });

    const enroll = await ReviewService.enrollPostService({
      customerId: 'c-stale',
      completedAt: new Date(),
      reviewChannel: plan.reviewChannel,
    });
    expect(enroll).toMatchObject({ started: false, reason: 'email_review_requests_disabled' });

    // Gate-off legacy enrollment path must also skip disabled email intent (never create a pending SMS).
    process.env.GATE_REVIEW_SEQUENCES = 'false';
    const legacyEnroll = await ReviewService.enrollPostService({
      customerId: 'c-stale',
      completedAt: new Date(),
      reviewChannel: plan.reviewChannel,
    });
    expect(legacyEnroll).toMatchObject({ started: false, reason: 'email_review_requests_disabled' });

    // Gate-off immediate completion SMS must also exclude email_disabled from bundling/enrollment.
    expect(PostVisitFollowUp.completionReviewSuppressed(null, plan)).toBe(true);
    expect(PostVisitFollowUp.completionReviewSuppressed(null, { reviewChannel: 'sms' })).toBe(false);
    expect(PostVisitFollowUp.completionReviewSuppressed('invoice_created', { reviewChannel: 'sms' })).toBe(false);
    expect(PostVisitFollowUp.completionReviewSuppressed('recent_ask', { reviewChannel: 'sms' })).toBe(true);

    // Even when AI rewrite + composer gates are OFF, stale reviewChannel='email' stays suppressed.
    process.env.GATE_VISIT_FOLLOWUP_AI_REWRITE = 'false';
    const aiOffPlan = PostVisitFollowUp.validateVisitComposerPayload({
      actor: { techRole: 'admin' },
      requestReview: true,
      serviceDate: '2026-12-21',
      firstName: 'Pat',
      techName: 'Adam',
      body: { reviewChannel: 'email' },
    });
    expect(aiOffPlan).toMatchObject({ reviewChannel: 'email_disabled' });

    process.env.GATE_VISIT_FOLLOWUP_COMPOSER = 'false';
    const gateOffPlan = await PostVisitFollowUp.prepareForCompletion({
      body: { reviewChannel: 'email' },
      actor: { techRole: 'admin' },
      requestReview: true,
    });
    expect(gateOffPlan).toMatchObject({ reviewChannel: 'email_disabled', noteReviewChannel: 'email_disabled' });
    expect(PostVisitFollowUp.completionReviewSuppressed(null, gateOffPlan)).toBe(true);

    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
    expect(mockSendgridSendOne).not.toHaveBeenCalled();
  });

  test('stale overdue legacy email step stops as stale instead of reviving a later SMS step', async () => {
    const mock = wireDb({
      customers: [{ id: 'c-stale-seq', first_name: 'Pat', last_name: 'Q', phone: '+19415550114', email: 'pat@example.test' }],
      notification_prefs: [{ customer_id: 'c-stale-seq', review_request: true, sms_enabled: true, email_enabled: true }],
      review_sequences: [{
        id: 'seq-stale-email',
        customer_id: 'c-stale-seq',
        status: 'active',
        started_by: 'admin',
        current_step: 0,
        touches_sent: 0,
        plan: JSON.stringify([
          { day: 0, channel: 'email', templateKey: 'final_nudge' },
          { day: 1, channel: 'sms', templateKey: 'soft_reminder' },
        ]),
        started_at: new Date(Date.now() - 12 * 86400000),
        next_run_at: new Date(Date.now() - 10 * 86400000),
      }],
      review_requests: [],
    });

    const out = await ReviewService.processReviewSequences();
    expect(out.sent).toBe(0);
    expect(mock.__tables.review_sequences[0]).toMatchObject({
      status: 'stopped',
      stop_reason: 'stale',
    });
    expect(mockSendCustomerMessage).not.toHaveBeenCalled();
    expect(mockSendgridSendOne).not.toHaveBeenCalled();
  });

  test('skipping a fresh Day-0 legacy email step schedules Day-1 SMS without an artificial 72h floor', async () => {
    const startedAt = new Date();
    const mock = wireDb({
      customers: [{ id: 'c-day1-seq', first_name: 'Pat', last_name: 'W', phone: '+19415550115', email: 'pat@example.test' }],
      notification_prefs: [{ customer_id: 'c-day1-seq', review_request: true, sms_enabled: true, email_enabled: true }],
      review_sequences: [{
        id: 'seq-day1-email',
        customer_id: 'c-day1-seq',
        status: 'active',
        started_by: 'admin',
        current_step: 0,
        touches_sent: 0,
        plan: JSON.stringify([
          { day: 0, channel: 'email', templateKey: 'final_nudge' },
          { day: 1, channel: 'sms', templateKey: 'soft_reminder' },
        ]),
        started_at: startedAt,
        next_run_at: new Date(startedAt.getTime() - 60000),
      }],
      review_requests: [],
    });

    const out = await ReviewService.processReviewSequences();
    expect(out.sent).toBe(0);
    const seq = mock.__tables.review_sequences[0];
    expect(seq.status).toBe('active');
    expect(seq.current_step).toBe(1);
    const deltaHours = (new Date(seq.next_run_at).getTime() - startedAt.getTime()) / 3600000;
    expect(deltaHours).toBeGreaterThan(12);
    expect(deltaHours).toBeLessThan(48);
  });

  test('previewComposerContext returns composerHasEmail=false even when the customer has an email on file', async () => {
    wireDb({
      scheduled_services: [{ id: 'svc-1', customer_id: 'c-email-ui', service_type: 'One-Time Pest Control', scheduled_date: '2026-12-21' }],
      customers: [{ id: 'c-email-ui', first_name: 'Pat', email: 'pat@example.test', phone: '+19415550109' }],
      service_records: [],
      sms_log: [],
    });

    const ctx = await PostVisitFollowUp.previewComposerContext({ serviceId: 'svc-1', isAdmin: true });
    expect(ctx.composerHasEmail).toBe(false);
    expect(ctx.aiRewriteEnabled).toBe(true);
  });
});

describe('admin-reviews outreach routes enforce SMS-only review asks', () => {
  test('GET /outreach-templates omits final_nudge and returns a 2-step SMS-only defaultPlan', async () => {
    wireDb({});
    await withReviewsServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/outreach-templates`);
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.templates.some((t) => t.id === 'final_nudge')).toBe(false);
      expect(body.defaultPlan).toHaveLength(2);
      expect(body.defaultPlan.every((s) => s.channel === 'sms')).toBe(true);
    });
  });

  test('POST /outreach/start-sequence strips email steps and refuses an all-email plan with zero SMS sent', async () => {
    wireDb({
      customers: [{ id: 'c-seq-route', first_name: 'Sam', last_name: 'B', phone: '+19415550110', email: 'sam@example.test' }],
      review_sequences: [],
      review_requests: [],
    });

    await withReviewsServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/outreach/start-sequence`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          customerIds: ['c-seq-route'],
          plan: [{ day: 0, channel: 'email', templateKey: 'final_nudge' }],
        }),
      });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body).toMatchObject({
        success: true,
        started: 0,
        total: 1,
        results: [{ customerId: 'c-seq-route', started: false, reason: 'email_review_requests_disabled' }],
      });
      expect(mockSendCustomerMessage).not.toHaveBeenCalled();
      expect(mockSendgridSendOne).not.toHaveBeenCalled();
    });
  });

  test('POST /outreach/start-sequence schedules remaining delayed SMS step at its own Day-1 offset (no artificial 72h floor) when leading email step is stripped', async () => {
    const mock = wireDb({
      customers: [{ id: 'c-seq-delay', first_name: 'Sam', last_name: 'B', phone: '+19415550113', email: 'sam@example.test', nearest_location_id: 'bradenton' }],
      notification_prefs: [{ customer_id: 'c-seq-delay', review_request: true, sms_enabled: true, email_enabled: true }],
      review_sequences: [],
      review_requests: [],
      sms_log: [],
    });

    await withReviewsServer(async (baseUrl) => {
      const before = Date.now();
      const res = await fetch(`${baseUrl}/outreach/start-sequence`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          customerIds: ['c-seq-delay'],
          plan: [
            { day: 0, channel: 'email', templateKey: 'final_nudge' },
            { day: 1, channel: 'sms', templateKey: 'soft_reminder' },
          ],
        }),
      });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body).toMatchObject({ success: true, started: 1, total: 1 });
      // Must NOT fire immediately, and must keep Day-1 (~24h) rather than pushing to Day-3 (72h).
      expect(mockSendCustomerMessage).not.toHaveBeenCalled();
      expect(mockSendgridSendOne).not.toHaveBeenCalled();
      expect(mock.__tables.review_sequences).toHaveLength(1);
      const nextRun = new Date(mock.__tables.review_sequences[0].next_run_at).getTime();
      expect(nextRun).toBeGreaterThan(before + 12 * 3600000);
      expect(nextRun).toBeLessThan(before + 48 * 3600000);
    });
  });

  test('GET /outreach-candidates marks sms-off and email-preferred customers as non-cadenceable', async () => {
    wireDb({
      customers: [
        { id: 'cand-sms-off', first_name: 'Eve', last_name: 'S', phone: '+19415550111', email: 'eve@example.test', city: 'Bradenton', nearest_location_id: 'bradenton', active: true, has_left_google_review: false },
        { id: 'cand-email-pref', first_name: 'Ric', last_name: 'P', phone: '+19415550112', email: 'ric@example.test', city: 'Venice', nearest_location_id: 'venice', active: true, has_left_google_review: false },
      ],
      scheduled_services: [
        { customer_id: 'cand-sms-off', status: 'completed', service_type: 'Pest Control', scheduled_date: '2026-12-20' },
        { customer_id: 'cand-email-pref', status: 'completed', service_type: 'Pest Control', scheduled_date: '2026-12-20' },
      ],
      notification_prefs: [
        { customer_id: 'cand-sms-off', sms_enabled: false, email_enabled: true, review_request: true, review_request_channel: 'sms' },
        { customer_id: 'cand-email-pref', sms_enabled: true, email_enabled: true, review_request: true, review_request_channel: 'email' },
      ],
      review_requests: [],
      review_sequences: [],
      messaging_suppression: [],
      satisfaction_responses: [],
    });

    await withReviewsServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/outreach-candidates`);
      expect(res.status).toBe(200);
      const body = await res.json();
      const byId = Object.fromEntries(body.customers.map((c) => [c.id, c]));
      expect(byId['cand-sms-off']).toMatchObject({ sendable: false, cadenceable: false });
      expect(byId['cand-sms-off'].eligibilityReasons).toContain('sms_opted_out');
      expect(byId['cand-email-pref']).toMatchObject({ sendable: false, cadenceable: false });
      expect(byId['cand-email-pref'].eligibilityReasons).toContain('email_preferred');
    });
  });
});
