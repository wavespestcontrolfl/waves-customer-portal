process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';

// The send route loads several heavy modules lazily, each on the first request
// that reaches its branch (the plain send, the suggested-reply path, the
// post-send sweep). Whichever test gets there first pays that cold load, which
// takes 4 to 8 s on a busy runner against Jest's 5 s default. #5763 gave one
// test room; a later test on another branch then failed main the same way
// (2026-10-03). The whole file gets the room, so the next new branch does too.
jest.setTimeout(20000);

jest.mock('../models/db', () => {
  const fn = jest.fn();
  fn.raw = jest.fn(async () => ({ rows: [] }));
  // The /sms route wraps suggestion parking and the post-send sweep in
  // db.transaction; pass the mock itself through as the trx handle.
  fn.transaction = jest.fn(async (cb) => cb(fn));
  return fn;
});
jest.mock('../utils/recruiting-thread-scope', () => {
  const real = jest.requireActual('../utils/recruiting-thread-scope');
  return { ...real, isRecruitingPhone: jest.fn(async () => false) };
});
jest.mock('../services/twilio', () => ({
  deriveOutboundNumber: jest.fn(async () => '+19413529161'),
}));
jest.mock('../services/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
}));
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, res, next) => {
    const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    if (token === 'tech') {
      req.technician = { id: 'tech-1', role: 'technician', name: 'Tech One' };
      req.technicianId = 'tech-1';
      req.techRole = 'technician';
      return next();
    }
    if (token !== 'admin') return res.status(401).json({ error: 'Admin authentication required' });
    req.technician = { id: 'admin-1', role: 'admin' };
    req.technicianId = 'admin-1';
    req.techRole = 'admin';
    return next();
  },
  requireTechOrAdmin: (_req, _res, next) => next(),
  requireAdmin: (req, res, next) =>
    (req.techRole !== 'admin'
      ? res.status(403).json({ error: 'Admin access required' })
      : next()),
}));
jest.mock('../services/messaging/send-customer-message', () => ({
  sendCustomerMessage: jest.fn(),
}));
jest.mock('../services/autopay-setup-link', () => ({ KIND: 'customer', setupLinkIneligibility: jest.fn() }));
// The website-only line check (website-line-contact.js) has its own suites; here it answers per test.
jest.mock('../services/website-line-contact', () => ({ websiteLineRefusal: jest.fn(async () => null) }));
// The card funnel + its marker finalizer, re-run / invoked by the composer send.
jest.mock('../services/appointment-card-request', () => ({
  LIVE_VISIT_STATUSES: ['pending', 'confirmed'],
  TEMPLATE_KEY: 'secure_appointment_card',
  PLAN_TEMPLATE_KEY: 'secure_appointment_card_plans',
  planInviteApplies: jest.fn(async () => false),
  renderTemplate: jest.fn(async () => null),
  startInvitationEmailLeg: jest.fn(),
  requestCardForAppointment: jest.fn(async () => ({ requested: false, action: 'link_created', reason: 'request_exists', secureUrl: 'https://portal.wavespestcontrol.com/secure/abcDEF123_-xyz789QWERTY' })),
  markCardLinkSendOutcome: jest.fn(async () => true),
  // The service claim, observed through the route: NULL → stamp on the db mock.
  claimCardLinkSend: jest.fn(async (visitId, stamp) => {
    const db = require('../models/db');
    const updated = await db('scheduled_services').where({ id: visitId }).whereNull('card_link_sent_at').update({ card_link_sent_at: stamp, updated_at: stamp });
    return updated === 1;
  }),
}));
jest.mock('../services/payer-statement-email', () => ({ markStatementSent: jest.fn() }));
// The share-link writer's send-time half (activate before the provider call,
// restore on a no-send exit, record after a real send) — its own suite covers
// the writes; the route tests pin WHEN the route calls each.
jest.mock('../routes/admin-contracts', () => ({
  activatePreparedShareLinks: jest.fn(async (links) => ({ ok: true, activations: links.map((l) => ({ ...l, customerId: 'cust-A', previous: { status: 'draft', shared_at: null } })) })),
  restorePreparedShareLinks: jest.fn(async () => {}),
  recordPreparedShareLinkSends: jest.fn(async () => {}),
  unsignableContractReason: jest.fn(async () => null),
  shareLinkWritableStatuses: (c) => (c?.contract_type === 'document_template' ? ['draft', 'sent', 'viewed', 'expired'] : ['draft', 'sent', 'viewed']),
}));
jest.mock('@aws-sdk/s3-request-presigner', () => ({ getSignedUrl: jest.fn(async (_s3, cmd) => `https://cdn/${cmd.input.Key}`) }));
jest.mock('../services/sms-media', () => ({
  ...jest.requireActual('../services/sms-media'),
  signMediaForClient: jest.fn(async (media) => media),
}));
jest.mock('../services/twilio-failure-alerts', () => ({
  // Returns a promise like the real one — the /sms catch path chains .catch on it.
  alertTwilioFailure: jest.fn(async () => {}),
}));
// Inert suggest-mode plumbing: the route fails CLOSED if pre-send parking
// throws (503), and the bare db mock above can't run the real park
// transaction. The suggest-mode lifecycle has its own suites
// (sms-suggest-mode.test.js, agent-decisions-suggest-guard.test.js) —
// these route tests only need the hooks to succeed quietly.
jest.mock('../services/sms-suggest-mode', () => ({
  SUGGEST_WORKFLOW: 'sms_house_voice_suggest',
  // bodyNeedsPaymentRecheck (the send seam's gate) asks this; an absent export reads as "unknowable => recheck" (fail closed)
  hasPriceQuote: jest.fn(() => false),
  // GATE_SMS_SCHEDULING_SUGGEST rollback filter: a pass-through here; its SQL
  // is covered in sms-scheduling-suggest.test.js.
  excludeGatedSchedulingSuggestions: jest.fn((query) => query),
  HUMAN_REPLY_TYPES: ['manual', 'ai_approved', 'ai_revised'],
  revertDraftsToShadow: jest.fn(async () => 0),
  markSuggestionScheduled: jest.fn(async () => 1),
  parkThreadSuggestions: jest.fn(async () => []),
  createReplyHoldingReservation: jest.fn(async () => '44444444-4444-4444-8444-444444444444'),
  settleReplyHoldingReservation: jest.fn(async () => true),
  reopenScheduledSuggestions: jest.fn(async () => 0),
  ignoreParkedSuggestions: jest.fn(async () => 0),
  sweepStaleSuggestionsAfterReply: jest.fn(async () => undefined),
  threadHasLiveAnswer: jest.fn(async () => null),
  lockSuggestThread: jest.fn(async () => {}),
  suggestionAnchorIsStale: jest.fn(async () => false),
  supersedeStaleDecision: jest.fn(async () => true),
}));
// Real-answers OPEN TIMES send-time recheck (Codex P2): verifyAgentDecisionForSend
// re-fetches availability through sms-shadow-drafter's openTimesStillOffered,
// which itself calls the real AvailabilityEngine — stub the engine here so
// each recheck test controls what is "currently offered" without a DB.
jest.mock('../services/availability', () => ({ getAvailableSlots: jest.fn() }));
const mockTranslationClaim = jest.fn(async () => 'ok');
const mockTranslationFacts = jest.fn(async () => ({ reason: null }));
jest.mock('../services/sms-translation', () => ({ inboxAssistFor: jest.fn(async () => null), claimTranslationReplyForSend: (...a) => mockTranslationClaim(...a), translationReplySendChecks: (...a) => mockTranslationFacts(...a) }));
// Inert auto-send executor: the /sms route checks for an in-flight autonomous
// reply under the park lock. Default to "none in flight" so the send tests
// proceed; the executor's own behavior is covered by sms-auto-send.test.js.
jest.mock('../services/sms-auto-send', () => ({
  hasActiveAutoSendClaim: jest.fn(async () => false),
  isRealProviderSend: jest.fn((r) => r?.sent === true
    && (!r.deliveryOutcome || r.deliveryOutcome === 'accepted')
    && !!r.providerMessageId
    && !['gate-blocked', 'template-disabled', 'owner-silence', 'owner-sms-disabled'].includes(r.providerMessageId)),
  isAmbiguousProviderOutcome: jest.fn((r) => {
    if (!r) return false;
    if (r.deliveryOutcome === 'uncertain') return true;
    if (['accepted', 'not_sent'].includes(r.deliveryOutcome)) return false;
    if (r.deliveryOutcome != null) return true;
    return r.sent !== true && !r.blocked && Boolean(r.retryable || r.deferred);
  }),
}));
// The inline review claim boundary: the route must verify + claim BEFORE the
// provider call and abort on any validation miss (fail closed — the tokenized
// review page carries customer data).
jest.mock('../services/review-click-guard', () => ({
  askSuppressedByClick: jest.fn(async () => false),
  REVIEW_LINK_CLICKED_REASON: 'This customer already tapped their Google review link, so no further review request is sent.',
}));
jest.mock('../services/review-request', () => ({
  claimInlineForSend: jest.fn(async () => new Date('2026-08-31T03:00:00.000Z')),
  inlineClaimStillHeld: jest.fn(async () => true),
  releaseInlineClaim: jest.fn(async () => {}),
  markInlineDelivered: jest.fn(async () => {}),
  sendInlineEmailCopy: jest.fn(async () => ({ sent: true })),
  reviewSmsAllowedNow: jest.fn(async () => ({ allowed: true })),
  checkUnscheduledAskGates: jest.fn(async () => ({ allowed: true })),
}));
// The send seam re-validates consent + gates + claim under the per-customer
// review lock; with the bare db mock the real lock would fail closed
// (skipped: no_connection), so run the body inline here.
jest.mock('../services/review-ask-history', () => ({
  ...jest.requireActual('../services/review-ask-history'),
  lastDeliveredAskAt: jest.fn(async () => null),
  lastManualAskAt: jest.fn(async () => null),
  lastUnresolvedAskAt: jest.fn(async () => null),
}));
jest.mock('../utils/cron-lock', () => ({
  runExclusive: jest.fn(async (_key, fn) => fn()),
  wasLockSkipped: (r) => !!(r && r.skipped === true),
}));
jest.mock('../services/short-url', () => ({
  shortenOrPassthrough: jest.fn(async (url) => url),
  existingShortUrlFor: jest.fn(async () => null),
  allShortUrlsFor: jest.fn(async () => []),
  createTrackedShortLink: jest.fn(async (url) => ({ code: null, shortUrl: url })),
  invoiceShortCodePrefix: jest.fn(() => 'wpc'),
  shortLinkBaseUrl: () => 'https://wavespest.co',
}));
// Controllable gates: either autonomous reply lane arms the shared claim
// interlock and reservation row. Both stay OFF by default for existing tests.
const mockGates = { smsAutoSend: false, smsGratitudeReplies: false };
jest.mock('../config/feature-gates', () => ({
  isEnabled: (gate) => (Object.hasOwn(mockGates, gate) ? mockGates[gate] : true),
  gateEnvTimestamp: () => mockGates.gratitudeActivatedAt || null,
  homeLineLive: () => mockGates.homeLine === true,
  gates: {},
  logGateStatus: jest.fn(),
}));
// The like route's database steps are stubbed (their SQL has
// its own Postgres suite, sms-office-like-postgres.test.js); its rules
// (likeRefusal, the client fields) stay real.
jest.mock('../services/sms-office-like', () => {
  const real = jest.requireActual('../services/sms-office-like');
  return {
    ...real,
    loadLikeTarget: jest.fn(async () => null),
    newerThreadMessageExists: jest.fn(async () => false),
    claimOfficeLike: jest.fn(async () => null),
    finishOfficeLike: jest.fn(async () => {}),
  };
});
const mockAnthropicCreate = jest.fn();
jest.mock('@anthropic-ai/sdk', () => (
  jest.fn().mockImplementation(() => ({
    messages: { create: mockAnthropicCreate },
  }))
));

const express = require('express');
const db = require('../models/db');
const communicationsRouter = require('../routes/admin-communications');
const { sendCustomerMessage } = require('../services/messaging/send-customer-message');
const { hasActiveAutoSendClaim } = require('../services/sms-auto-send');
const suggestMode = require('../services/sms-suggest-mode');
const config = require('../config');
config.jwt = { ...config.jwt, secret: 'test-jwt-secret' };
config.s3 = { ...config.s3, bucket: 'test-bucket' };
const { createAttachmentToken } = require('../services/sms-media');
const photo = (name, size) => {
  const file = { key: `sms-attachments/${name}`, size, mimeType: 'image/jpeg' };
  return { ...file, attachmentToken: createAttachmentToken(file) };
};

function makeQueryBuilder(rows = []) {
  const calls = { limit: [], offset: [] };
  const builder = {
    calls,
    clone: jest.fn(() => makeQueryBuilder(rows)),
    clearSelect: jest.fn(() => builder),
    clearOrder: jest.fn(() => builder),
    whereIn: jest.fn(() => builder),
    leftJoin: jest.fn(() => builder),
    joinRaw: jest.fn(() => builder),
    whereNull: jest.fn(() => builder),
    whereRaw: jest.fn(() => builder),
    where: jest.fn((arg) => {
      if (typeof arg === 'function') arg.call(builder, builder);
      return builder;
    }),
    select: jest.fn(() => builder),
    orderBy: jest.fn(() => builder),
    whereNot: jest.fn(() => builder),
    orWhereNull: jest.fn(() => builder),
    orWhere: jest.fn(() => builder),
    orWhereRaw: jest.fn(() => builder),
    orderByRaw: jest.fn(() => builder),
    limit: jest.fn((value) => {
      calls.limit.push(value);
      return builder;
    }),
    offset: jest.fn((value) => {
      calls.offset.push(value);
      return builder;
    }),
    then: (resolve, reject) => Promise.resolve(rows).then(resolve, reject),
  };
  return builder;
}

function makeFirstQueryBuilder(row = null) {
  const builder = {
    where: jest.fn(() => builder),
    whereNull: jest.fn(() => builder),
    first: jest.fn(() => Promise.resolve(row)),
  };
  return builder;
}

// Permissive chainable builder for paths that issue arbitrary queries (e.g. the
// gate-on reservation insert + delete and the post-send sweep). insert→returning
// yields a row id; everything else resolves empty/null.
function makeUniversalBuilder() {
  const b = {};
  const chain = () => b;
  for (const m of ['where', 'andWhere', 'whereNull', 'whereNotNull', 'whereNot', 'whereIn', 'whereRaw', 'leftJoin', 'join', 'joinRaw', 'select', 'orderBy', 'groupBy', 'distinct', 'limit', 'offset', 'insert', 'update', 'onConflict', 'ignore', 'merge', 'count']) {
    b[m] = jest.fn(chain);
  }
  b.returning = jest.fn(() => Promise.resolve([{ id: '44444444-4444-4444-8444-444444444444' }]));
  b.first = jest.fn(() => Promise.resolve(null));
  b.del = jest.fn(() => Promise.resolve(1));
  b.pluck = jest.fn(() => Promise.resolve([]));
  b.then = (resolve, reject) => Promise.resolve([]).then(resolve, reject);
  return b;
}

function smsMessageRow(overrides = {}) {
  return {
    id: 'message-1',
    conversation_id: 'conversation-1',
    direction: 'inbound',
    body: 'Hello',
    status: 'received',
    message_type: 'manual',
    created_at: new Date('2026-05-20T12:00:00Z'),
    media: null,
    is_read: false,
    read_at: null,
    customer_id: 'customer-1',
    our_endpoint_id: '+19413187612',
    contact_phone: '+15551234567',
    first_name: 'Ada',
    last_name: 'Lovelace',
    customer_phone: '+15551234567',
    ...overrides,
  };
}

async function appServer() {
  const app = express();
  app.use(express.json());
  app.use('/admin/communications', communicationsRouter);
  app.use((err, _req, res, _next) => {
    res.status(err.status || 500).json({ error: err.message });
  });
  const server = app.listen(0, '127.0.0.1');
  await require('node:events').once(server, 'listening');
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  return { server, baseUrl };
}

async function withServer(fn) {
  const { server, baseUrl } = await appServer();
  try {
    return await fn(baseUrl);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

describe('admin communications SMS route', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    db.mockReset();
    mockGates.smsAutoSend = false;
    mockGates.smsGratitudeReplies = false;
    mockGates.gratitudeActivatedAt = null;
  });

  test('cleans rewrite model labels and quotes before returning SMS copy', () => {
    expect(
      communicationsRouter._internals.cleanSmsRewriteOutput('SMS: "Hello Taylor, we can help with that."'),
    ).toBe('Hello Taylor, we can help with that.');
    expect(
      communicationsRouter._internals.cleanSmsRewriteOutput('Waves Pest Control: Hello Taylor, we can help.'),
    ).toBe('Hello Taylor, we can help.');
  });

  test('builds SMS rewrite prompt with Waves tone and fact-preservation guardrails', () => {
    const prompt = communicationsRouter._internals.buildSmsRewritePrompt({
      body: 'we will b their at 8 and it is $250',
      customer: {
        first_name: 'Taylor',
        last_name: 'Reed',
        city: 'Sarasota',
        waveguard_tier: 'Green',
      },
      lastInboundMessage: 'Can you confirm price?',
      recentMessages: [
        { direction: 'inbound', body: 'Can you confirm price?' },
        { direction: 'outbound', body: 'It is $250.' },
      ],
    });

    expect(prompt).toContain('Keep the Waves style');
    expect(prompt).toContain('Preserve the operator\'s exact meaning');
    expect(prompt).toContain('Do not invent details');
    expect(prompt).toContain('Remove filler words');
    expect(prompt).toContain('Apply spoken self-corrections');
    expect(prompt).toContain('Keep every number, clock time, gate code, and negation');
    expect(prompt).toContain('Keep an amount spelled out in words exactly as written');
    expect(prompt).toContain('Customer context: name: Taylor Reed, city: Sarasota, tier: Green');
    expect(prompt).toContain('Customer: Can you confirm price?');
    expect(prompt).toContain('Draft:\nwe will b their at 8 and it is $250');
  });

  test('requires a full phone before SMS rewrite customer context lookup', () => {
    const { fullPhoneLast10 } = communicationsRouter._internals;
    expect(fullPhoneLast10('555-123-4567')).toBe('5551234567');
    expect(fullPhoneLast10('+1 (555) 123-4567')).toBe('5551234567');
    expect(fullPhoneLast10('4567')).toBe('');
    expect(fullPhoneLast10('')).toBe('');
  });

  test('rejects selected SMS rewrite customer context when phone mismatches recipient', async () => {
    const customerBuilder = makeFirstQueryBuilder({
      id: 'customer-1',
      phone: '+15551234567',
      first_name: 'Ada',
      last_name: 'Lovelace',
      city: 'Sarasota',
      waveguard_tier: 'Green',
    });
    db.mockReturnValueOnce(customerBuilder);

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/communications/rewrite-sms`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer admin',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          body: 'can be there tomorow',
          customerId: 'customer-1',
          customerPhone: '+15557654321',
        }),
      });
      const body = await res.json();

      expect(res.status).toBe(400);
      expect(body.error).toBe('customerPhone must match the selected customer phone');
      expect(customerBuilder.where).toHaveBeenCalledWith({ id: 'customer-1' });
      expect(customerBuilder.whereNull).toHaveBeenCalledWith('deleted_at');
      expect(mockAnthropicCreate).not.toHaveBeenCalled();
    });
  });

  // Dispatching the generic customer-copy policy (MODEL_VOICE) here would
  // silently run rewrites on the wrong model. Identity pins (toBe)
  // so an equal-but-different route object still fails.
  test('rewrite-sms dispatches the dedicated smsToneRewrite registry route with the Terra backup', async () => {
    const MODELS = require('../config/models');
    const llmCall = require('../services/llm/call');
    const dispatchSpy = jest.spyOn(llmCall, 'dispatchWithFallback')
      .mockResolvedValue({ ok: true, text: 'Hi Ada — we can be there tomorrow at 8am.' });

    try {
      await withServer(async (baseUrl) => {
        const res = await fetch(`${baseUrl}/admin/communications/rewrite-sms`, {
          method: 'POST',
          headers: {
            Authorization: 'Bearer admin',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ body: 'can be there tomorow at 8' }),
        });
        const resBody = await res.json();
        expect(res.status).toBe(200);
        expect(resBody.body).toBe('Hi Ada — we can be there tomorrow at 8am.');
      });

      expect(dispatchSpy).toHaveBeenCalledTimes(1);
      const [policy, payload] = dispatchSpy.mock.calls[0];
      expect(policy.primary).toBe(MODELS.ROUTES.smsToneRewrite);
      expect(policy.fallback).toBe(MODELS.TEXT_POLICIES.customerCopy.fallback);
      expect(payload).toMatchObject({ jsonMode: false, maxTokens: 500 });
    } finally {
      dispatchSpy.mockRestore();
    }
  });

  // Owner 2026-12-23: the on-site contact's text box has Rewrite for a technician too.
  test.each([
    ['of a visit in their scope', { target: 'onsite', to: '+15551234567' }, 200],
    ['of a visit that is not theirs', { status: 403, error: 'Not assigned to this visit' }, 404],
  ])('a technician rewrites a text to the on-site contact %s', async (_label, target, status) => {
    const visitTarget = jest.spyOn(require('../services/tech-line-texts'), 'visitTarget').mockResolvedValue(target);
    const dispatchSpy = jest.spyOn(require('../services/llm/call'), 'dispatchWithFallback').mockResolvedValue({ ok: true, text: 'We are on our way.' });
    try {
      await withServer(async (baseUrl) => {
        const res = await fetch(`${baseUrl}/admin/communications/rewrite-sms`, {
          method: 'POST',
          headers: { Authorization: 'Bearer tech', 'Content-Type': 'application/json' },
          body: JSON.stringify({ body: 'omw', onSiteVisitId: 'visit-1' }),
        });
        expect(res.status).toBe(status);
      });
      expect(visitTarget).toHaveBeenCalledWith(expect.objectContaining({ techRole: 'technician' }), 'visit-1', 'onsite');
      expect(dispatchSpy).toHaveBeenCalledTimes(status === 200 ? 1 : 0);
    } finally {
      visitTarget.mockRestore();
      dispatchSpy.mockRestore();
    }
  });

  // Use Reply on the translation card (GATE_SMS_ANY_LANGUAGE_INBOX): the reply is re-checked and claimed
  // under the thread lock, and refused rather than sent stale or twice.
  test.each([
    ['stale', /out of date/],
    ['claimed', /already sent or is being sent/],
  ])('a suggested reply whose claim reads %s is refused with 409 and nothing is sent', async (claim, words) => {
    mockTranslationClaim.mockResolvedValueOnce(claim);
    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/communications/sms`, {
        method: 'POST', headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
        body: JSON.stringify({ to: '+15551234567', body: 'Su visita es el martes.', messageType: 'manual', translationTrialId: 7 }),
      });
      expect(res.status).toBe(409);
      expect((await res.json()).error).toMatch(words);
      expect(suggestMode.lockSuggestThread).toHaveBeenCalled();
      // on the thread-lock transaction's own connection (a second pooled connection could deadlock a pool of 2)
      expect(mockTranslationClaim).toHaveBeenCalledWith(expect.objectContaining({ trialId: 7, to: '+15551234567', dbi: expect.anything() }));
      expect(sendCustomerMessage).not.toHaveBeenCalled();
    });
  });

  test('a website-only line the recipient never called or texted is refused with its code, and nothing is sent', async () => {
    const { websiteLineRefusal } = require('../services/website-line-contact');
    websiteLineRefusal.mockResolvedValueOnce('WEBSITE_LINE_REFUSAL');
    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/communications/sms`, {
        method: 'POST', headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
        body: JSON.stringify({ to: '+15551234567', body: 'A plain synthetic text.', messageType: 'manual', fromNumber: '+19412542617' }),
      });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'WEBSITE_LINE_REFUSAL', code: 'WEBSITE_LINE_FIRST_CONTACT' });
    });
    expect(websiteLineRefusal).toHaveBeenCalledWith('+19412542617', '+15551234567');
    expect(sendCustomerMessage).not.toHaveBeenCalled();
  });

  test('a suggested reply whose facts changed is refused with 409 before the thread lock, and nothing is sent', async () => {
    mockTranslationFacts.mockResolvedValueOnce({ reason: 'open-times stale (slot_taken)' });
    mockTranslationClaim.mockClear();
    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/communications/sms`, {
        method: 'POST', headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
        body: JSON.stringify({ to: '+15551234567', body: 'Su visita es el martes.', messageType: 'manual', translationTrialId: 7 }),
      });
      expect(res.status).toBe(409);
      expect((await res.json()).error).toMatch(/facts in this suggested reply have changed/);
      expect(mockTranslationClaim).not.toHaveBeenCalled();
      expect(sendCustomerMessage).not.toHaveBeenCalled();
    });
  });

  test('an edited suggested reply is refused with its own words', async () => {
    mockTranslationFacts.mockResolvedValueOnce({ reason: 'body_edited' });
    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/communications/sms`, {
        method: 'POST', headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
        body: JSON.stringify({ to: '+15551234567', body: 'Su visita es el miércoles.', messageType: 'manual', translationTrialId: 7 }),
      });
      expect(res.status).toBe(409);
      expect((await res.json()).error).toMatch(/was edited/);
      expect(mockTranslationFacts).toHaveBeenLastCalledWith(expect.objectContaining({ trialId: 7, outgoingBody: 'Su visita es el miércoles.' }));
      expect(sendCustomerMessage).not.toHaveBeenCalled();
    });
  });

  test('a suggested reply that passes carries the trial\'s fact checks to the provider boundary', async () => {
    const providerPreSendCheck = jest.fn(async () => ({ ok: true }));
    mockTranslationFacts.mockResolvedValueOnce({ reason: null, providerPreSendCheck });
    sendCustomerMessage.mockResolvedValue({ sent: true, providerMessageId: 'SM1', deliveryOutcome: 'accepted' });
    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/communications/sms`, {
        method: 'POST', headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
        body: JSON.stringify({ to: '+15551234567', body: 'Su visita es el martes.', messageType: 'manual', translationTrialId: 7 }),
      });
      expect(res.status).toBe(200);
      expect(sendCustomerMessage).toHaveBeenCalledWith(expect.objectContaining({ body: 'Su visita es el martes.', providerPreSendCheck }));
    });
  // a whole accepted send through the route: the first one in a cold worker loads every lazy module
  }, 20000);

  test('a suggested reply never goes out on the applicant rail (which runs none of its checks)', async () => {
    const { isRecruitingPhone } = require('../utils/recruiting-thread-scope');
    isRecruitingPhone.mockResolvedValue(true);
    mockTranslationFacts.mockClear(); mockTranslationClaim.mockClear();
    try {
      await withServer(async (baseUrl) => {
        const res = await fetch(`${baseUrl}/admin/communications/sms`, {
          method: 'POST', headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
          body: JSON.stringify({ to: '+15551234567', body: 'Su visita es el martes.', messageType: 'manual', translationTrialId: 7 }),
        });
        expect(res.status).toBe(409);
        expect((await res.json()).error).toMatch(/job applicant thread/);
        expect(mockTranslationFacts).not.toHaveBeenCalled();
        expect(mockTranslationClaim).not.toHaveBeenCalled();
        expect(sendCustomerMessage).not.toHaveBeenCalled();
      });
    } finally {
      isRecruitingPhone.mockResolvedValue(false);
    }
  });

  test('a suggested reply is never also an Agent Review draft, and is never scheduled', async () => {
    await withServer(async (baseUrl) => {
      const post = (path, body) => fetch(`${baseUrl}/admin/communications/${path}`, {
        method: 'POST', headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      });
      const both = await post('sms', { to: '+15551234567', body: 'x', messageType: 'manual', translationTrialId: 7, agentDecisionId: 'd1', agentDraft: 'x' });
      expect(both.status).toBe(400);
      const later = await post('schedule-sms', { to: '+15551234567', body: 'x', scheduledFor: new Date(Date.now() + 3600e3).toISOString(), translationTrialId: 7 });
      expect(later.status).toBe(409);
      expect((await later.json()).error).toMatch(/can only be sent now/);
      expect(sendCustomerMessage).not.toHaveBeenCalled();
    });
  });

  test('returns a readable error when policy blocks a send', async () => {
    sendCustomerMessage.mockResolvedValue({
      sent: false,
      blocked: true,
      // An SMS send can no longer be blocked for emoji (the voice validator
      // passes every SMS), so the fixture uses a block an SMS can still get.
      code: 'SMS_OPTED_OUT',
      reason: 'Recipient has opted out of SMS (sms_enabled=false on notification_prefs)',
      segmentCount: 1,
      encoding: 'GSM_7',
    });

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/communications/sms`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer admin',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          to: '+15551234567',
          body: 'Sounds good',
          messageType: 'manual',
        }),
      });
      const body = await res.json();

      expect(res.status).toBe(422);
      expect(body.error).toBe('Recipient has opted out of SMS (sms_enabled=false on notification_prefs)');
      expect(body.code).toBe('SMS_OPTED_OUT');
    });
  // The first test here to reach the send route: it pays the handler's cold
  // module load (4 to 5 s on a CI runner), which the 5 s default does not cover.
  }, 20000);

  test('a VALIDATED customerId is explicit customer context: an active applicant phone attached to that customer takes the ordinary path, not the recruiting rail (Codex r16 P1)', async () => {
    const { isRecruitingPhone } = require('../utils/recruiting-thread-scope');
    isRecruitingPhone.mockResolvedValue(true);
    db.mockImplementation((table) => {
      const first = jest.fn(async () => (table === 'customers' ? { id: 'cust-A', phone: '+15551234567' } : null));
      return { where: jest.fn(function () { return this; }), whereNull: jest.fn(function () { return this; }), whereIn: jest.fn(function () { return this; }), whereRaw: jest.fn(function () { return this; }), orderBy: jest.fn(function () { return this; }), first, select: jest.fn(async () => []), update: jest.fn(async () => 1) };
    });
    sendCustomerMessage.mockResolvedValue({ sent: true, blocked: false, providerMessageId: 'SM-cust' });
    try {
      await withServer(async (baseUrl) => {
        const res = await fetch(`${baseUrl}/admin/communications/sms`, {
          method: 'POST',
          headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
          body: JSON.stringify({ to: '+15551234567', body: 'Your tech is on the way.', messageType: 'manual', customerId: 'cust-A' }),
        });
        const body = await res.json();
        expect(res.status).toBe(200);
        expect(body.recruiting).toBeUndefined();
        expect(sendCustomerMessage).toHaveBeenCalledTimes(1);
        expect(sendCustomerMessage.mock.calls[0][0]).toMatchObject({ to: '+15551234567', audience: expect.any(String) });
      });
    } finally {
      isRecruitingPhone.mockResolvedValue(false);
    }
  });

  test('schedule-sms: a retained recruiting reply context (replyToMessageId on a job_* row) is refused with 409 even with a validated customerId (Codex r30 P1)', async () => {
    const { isRecruitingPhone } = require('../utils/recruiting-thread-scope');
    isRecruitingPhone.mockResolvedValue(false);
    db.mockImplementation((table) => {
      const first = jest.fn(async () => {
        if (table === 'customers') return { id: 'cust-A', phone: '+15551234567' };
        if (table === 'messages') return { message_type: 'job_applicant_reply', metadata: { job_application_id: 'app-1' }, contact_phone: '+15551234567', our_endpoint_id: null };
        return null;
      });
      const q = { first, select: jest.fn(async () => []), update: jest.fn(async () => 1), insert: jest.fn(() => ({ returning: jest.fn(async () => [{ id: 'sched-1' }]) })) };
      ['where', 'whereNull', 'whereIn', 'whereRaw', 'orderBy', 'leftJoin', 'andWhere'].forEach((m) => { q[m] = jest.fn(function () { return this; }); });
      return q;
    });
    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/communications/schedule-sms`, {
        method: 'POST',
        headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
        body: JSON.stringify({ to: '+15551234567', body: 'Are you free Tuesday at 4?', messageType: 'manual', scheduledFor: '2099-01-01T10:00', customerId: 'cust-A', replyToMessageId: 'msg-recruiting-1' }),
      });
      expect(res.status).toBe(409);
      expect((await res.json()).error).toMatch(/Applicant texts are not scheduled here/);
    });
  });

  test('schedule-sms: a VALIDATED customerId is explicit customer context and is not refused as an applicant text; without it the open application still refuses (Codex r28 P2)', async () => {
    const { isRecruitingPhone } = require('../utils/recruiting-thread-scope');
    isRecruitingPhone.mockResolvedValue(true);
    db.mockImplementation((table) => {
      const first = jest.fn(async () => (table === 'customers' ? { id: 'cust-A', phone: '+15551234567' } : null));
      return { where: jest.fn(function () { return this; }), whereNull: jest.fn(function () { return this; }), whereIn: jest.fn(function () { return this; }), whereRaw: jest.fn(function () { return this; }), orderBy: jest.fn(function () { return this; }), first, select: jest.fn(async () => []), update: jest.fn(async () => 1), insert: jest.fn(() => ({ returning: jest.fn(async () => [{ id: 'sched-1' }]) })) };
    });
    try {
      await withServer(async (baseUrl) => {
        const post = (payload) => fetch(`${baseUrl}/admin/communications/schedule-sms`, {
          method: 'POST',
          headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
          body: JSON.stringify({ to: '+15551234567', body: 'Your tech is on the way.', messageType: 'manual', scheduledFor: '2099-01-01T10:00', ...payload }),
        });
        const explicit = await post({ customerId: 'cust-A' });
        expect(explicit.status).not.toBe(409);
        expect(isRecruitingPhone).not.toHaveBeenCalled();
        const implicit = await post({});
        expect(implicit.status).toBe(409);
        expect((await implicit.json()).error).toMatch(/Applicant texts are not scheduled here/);
        expect(isRecruitingPhone).toHaveBeenCalledWith('+15551234567', undefined, { activeOnly: true });
      });
    } finally {
      isRecruitingPhone.mockResolvedValue(false);
    }
  });

  test('allows desktop manual sends with exact quote prices', async () => {
    sendCustomerMessage.mockResolvedValue({
      sent: true,
      blocked: false,
      providerMessageId: 'SM123',
    });

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/communications/sms`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer admin',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          to: '+15551234567',
          body: 'A one-time treatment is $250.',
          messageType: 'manual',
        }),
      });

      expect(res.status).toBe(200);
      expect(sendCustomerMessage).toHaveBeenCalledWith(expect.objectContaining({
        entryPoint: 'admin_communications_manual_sms',
        metadata: expect.objectContaining({
          original_message_type: 'manual',
          adminUserId: 'admin-1',
        }),
      }));
    });
  });

  // Street-level address hold: the composer's reschedule / appointment link inserts carry their visit's
  // id so the shared send step can hold the text when that visit is (or became) a live hold.
  describe('linkedVisitIds — the visits the draft links point at', () => {
    const VISIT_A = '3f1c2a9e-5b7d-4e21-9c0a-1d2e3f4a5b6c';
    const VISIT_B = '8a7b6c5d-4e3f-4a2b-8c1d-0e9f8a7b6c5d';
    const postSms = (baseUrl, payload) => fetch(`${baseUrl}/admin/communications/sms`, {
      method: 'POST',
      headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
      body: JSON.stringify({ to: '+15551234567', body: 'Your reschedule link: https://example.test/r/abc', messageType: 'manual', ...payload }),
    });

    test('well-formed ids ride the send as metadata.linked_scheduled_service_ids; junk and duplicates are dropped; absent stays absent', async () => {
      sendCustomerMessage.mockResolvedValue({ sent: true, blocked: false, providerMessageId: 'SM-linked' });
      await withServer(async (baseUrl) => {
        const res = await postSms(baseUrl, { linkedVisitIds: [VISIT_A, 'not-a-uuid', VISIT_A.toUpperCase(), VISIT_B, 42] });
        expect(res.status).toBe(200);
        expect(sendCustomerMessage.mock.calls[0][0].metadata.linked_scheduled_service_ids).toEqual([VISIT_A, VISIT_B]);
        // No customerId was posted (the phone-only flow): the send is classified a LEAD and still carries the ids,
        // which the shared send step checks whatever the audience (street-level-hold-comms.test.js).
        expect(sendCustomerMessage.mock.calls[0][0].audience).toBe('lead');
        sendCustomerMessage.mockClear();
        expect((await postSms(baseUrl, {})).status).toBe(200);
        expect(sendCustomerMessage.mock.calls[0][0].metadata).not.toHaveProperty('linked_scheduled_service_ids');
      });
    });

    test('a send the shared step holds (a live street-level hold) is not reported as sent', async () => {
      sendCustomerMessage.mockResolvedValue({
        sent: false, blocked: true, deliveryOutcome: 'not_sent', code: 'STREET_LEVEL_HOLD', reason: 'Visit is an address hold awaiting the office confirm', retryable: true,
      });
      await withServer(async (baseUrl) => {
        const res = await postSms(baseUrl, { linkedVisitIds: [VISIT_A] });
        expect(res.status).not.toBe(200);
        expect(sendCustomerMessage.mock.calls[0][0].metadata.linked_scheduled_service_ids).toEqual([VISIT_A]);
      });
    });

    test('schedule-sms refuses a draft whose link points at a live street-level hold (409, nothing queued); a clear visit queues', async () => {
      const hold = require('../services/street-level-hold');
      const spy = jest.spyOn(hold, 'isStreetLevelHoldVisit').mockImplementation(async (id) => id === VISIT_A);
      const inserts = [];
      db.mockImplementation((table) => {
        const first = jest.fn(async () => (table === 'customers' ? { id: 'cust-A', phone: '+15551234567' } : null));
        return { where: jest.fn(function () { return this; }), whereNull: jest.fn(function () { return this; }), whereIn: jest.fn(function () { return this; }), whereRaw: jest.fn(function () { return this; }), orderBy: jest.fn(function () { return this; }), first, select: jest.fn(async () => []), update: jest.fn(async () => 1), insert: jest.fn((row) => { inserts.push({ table, row }); return { returning: jest.fn(async () => [{ id: 'sched-1' }]) }; }) };
      });
      try {
        await withServer(async (baseUrl) => {
          const post = (payload) => fetch(`${baseUrl}/admin/communications/schedule-sms`, {
            method: 'POST',
            headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
            body: JSON.stringify({ to: '+15551234567', body: 'Your tech is on the way.', messageType: 'manual', customerId: 'cust-A', scheduledFor: '2099-01-01T10:00', ...payload }),
          });
          const held = await post({ linkedVisitIds: [VISIT_B, VISIT_A] });
          expect(held.status).toBe(409);
          expect((await held.json()).code).toBe('street_level_hold');
          expect(inserts.filter((i) => i.table === 'sms_log')).toHaveLength(0);   // nothing queued for the held draft
          expect((await post({ linkedVisitIds: [VISIT_B] })).status).not.toBe(409);
          // A queued draft keeps its linked visits so the cron replay re-checks the hold at DELIVERY.
          const queued = inserts.find((i) => i.table === 'sms_log');
          expect(JSON.parse(queued.row.metadata).linked_scheduled_service_ids).toEqual([VISIT_B]);
        });
      } finally {
        spy.mockRestore();
      }
    });
  });

  describe('Auto Pay setup link in the body (delivery seam)', () => {
    const SECURE_BODY = 'Set it up here: https://portal.wavespestcontrol.com/secure/abcDEF123_-xyz789QWERTY';
    function wireAutopayDb({ row, owner = { id: 'cust-A', phone: '+15551234567' } }) {
      require('../services/autopay-setup-link').setupLinkIneligibility.mockResolvedValue({ reason: null, customer: owner });
      db.mockImplementation((table) => {
        const first = jest.fn();
        if (table === 'sms_templates') first.mockResolvedValue({ is_active: true });
        else if (table === 'customers') first.mockResolvedValue(owner);
        const select = jest.fn(async () => (table === 'appointment_card_requests' && row ? [{ token: 'abcDEF123_-xyz789QWERTY', ...row }] : []));
        const update = jest.fn(async (payload) => { stamps.push({ table, payload }); return 1; });
        return { where: jest.fn(function () { return this; }), whereNull: jest.fn(function () { return this; }), whereIn: jest.fn(function () { return this; }), first, select, update };
      });
    }
    const stamps = [];
    beforeEach(() => { stamps.length = 0; });
    const send = (baseUrl, extra = { customerId: 'cust-A' }, login = 'admin') => fetch(`${baseUrl}/admin/communications/sms`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${login}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ to: '+15551234567', body: SECURE_BODY, messageType: 'manual', ...extra }),
    });

    test('a live link reclassifies the send as an Auto Pay customer SMS', async () => {
      sendCustomerMessage.mockResolvedValue({ sent: true, blocked: false, providerMessageId: 'SM1' });
      wireAutopayDb({ row: { id: 'r1', kind: 'customer', status: 'pending', expires_at: new Date(Date.now() + 86400e3), customer_id: 'cust-A' } });
      await withServer(async (baseUrl) => {
        const res = await send(baseUrl);
        expect(res.status).toBe(200);
        expect(sendCustomerMessage).toHaveBeenCalledWith(expect.objectContaining({
          metadata: expect.objectContaining({
            original_message_type: 'autopay_setup_link',
            autopay_setup_tokens: ['abcDEF123_-xyz789QWERTY'],
          }),
        }));
        // The durable request records the send — sent_at only, never
        // updated_at (the completion lease token).
        const stamp = stamps.find((s) => s.table === 'appointment_card_requests');
        expect(stamp).toBeTruthy();
        expect(Object.keys(stamp.payload)).toEqual(['sent_at']);
      });
    });

    // Visit-lane card request in the body: the composer send runs the
    // service's own one-text mechanics — claim the visit BEFORE the
    // provider call, mark the request after a real send, release otherwise.
    const CARD = { id: 'r9', kind: 'visit', status: 'pending', customer_id: 'cust-A', scheduled_service_id: 'v-77', sent_at: null, token: 'abcDEF123_-xyz789QWERTY' };
    function wireCardDb({ claimResult = 1 } = {}) {
      db.mockImplementation((table) => {
        const first = jest.fn();
        if (table === 'customers') first.mockResolvedValue({ id: 'cust-A', phone: '+15551234567' });
        else if (table === 'appointment_card_requests') first.mockResolvedValue(CARD);
        else if (table === 'scheduled_services') first.mockResolvedValue({ id: 'v-77', customer_id: 'cust-A', service_type: 'Flea Treatment', scheduled_date: '2026-09-08' });
        // The Auto Pay seam's token lookup sees the same visit-lane row and leaves it alone.
        const select = jest.fn(async () => (table === 'appointment_card_requests' ? [{ token: 'abcDEF123_-xyz789QWERTY', ...CARD }] : []));
        const update = jest.fn(async (payload) => {
          stamps.push({ table, payload, sent: sendCustomerMessage.mock.calls.length });
          return table === 'scheduled_services' && payload.card_link_sent_at instanceof Date ? claimResult : 1;
        });
        return { where: jest.fn(function () { return this; }), whereNull: jest.fn(function () { return this; }), whereIn: jest.fn(function () { return this; }), first, select, update };
      });
    }

    test('a live visit-lane card request link: the visit is claimed BEFORE the provider call, the send is the card request itself (purpose, template key, operator-initiated — GH Codex #3844 r5 P1), the request marked and the email twin started after a real send', async () => {
      sendCustomerMessage.mockResolvedValue({ sent: true, blocked: false, providerMessageId: 'SM2' });
      const { startInvitationEmailLeg } = require('../services/appointment-card-request');
      startInvitationEmailLeg.mockClear();
      wireCardDb();
      await withServer(async (baseUrl) => {
        const res = await send(baseUrl);
        expect(res.status).toBe(200);
        expect(sendCustomerMessage).toHaveBeenCalledWith(expect.objectContaining({
          purpose: 'card_request',
          customerId: 'cust-A',
          identityTrustLevel: 'phone_matches_customer',
          operatorInitiated: true,
          metadata: expect.objectContaining({ original_message_type: 'secure_appointment_card', scheduled_service_id: 'v-77', trigger: 'admin' }),
        }));
        expect(startInvitationEmailLeg).toHaveBeenCalledWith({
          visit: expect.objectContaining({ id: 'v-77', customer_id: 'cust-A' }),
          secureUrl: expect.stringMatching(/\/secure\/abcDEF123_-xyz789QWERTY$/),
          planChoice: false,
        });
        const claim = stamps.find((s) => s.table === 'scheduled_services');
        expect(Object.keys(claim.payload).sort()).toEqual(['card_link_sent_at', 'updated_at']);
        expect(claim.sent).toBe(0); // claimed before dispatch
        // The canonical funnel was re-run at the send, then the service's own finalizer marked the request.
        const { requestCardForAppointment, markCardLinkSendOutcome } = require('../services/appointment-card-request');
        expect(requestCardForAppointment).toHaveBeenCalledWith({ scheduledServiceId: 'v-77', trigger: 'admin', delivery: 'inline', skipAutoSecure: false });
        expect(markCardLinkSendOutcome).toHaveBeenCalledWith('v-77', claim.payload.card_link_sent_at);
        expect(stamps.filter((s) => s.table === 'scheduled_services')).toHaveLength(1); // never released
      });
    });

    test('a technician sending a card request never uses a card saved since they inserted it', async () => {
      const gates = require('../config/feature-gates');
      gates.techQuickLinkTextsLive = () => true;
      const { requestCardForAppointment } = require('../services/appointment-card-request');
      requestCardForAppointment.mockClear();
      requestCardForAppointment.mockResolvedValueOnce({ requested: false, action: 'skipped', reason: 'saved_card_on_file' });
      wireCardDb();
      // The technician's own-route check chains more builder methods than the card reads do.
      const wired = db.getMockImplementation();
      db.mockImplementation((table) => {
        const chain = new Proxy(wired(table), { get: (target, key) => (key in target || key === 'then' ? target[key] : () => chain) });
        return chain;
      });
      try {
        await withServer(async (baseUrl) => {
          const res = await send(baseUrl, { customerId: 'cust-A' }, 'tech');
          expect((await res.json()).error).toMatch(/already has a saved card.*remove the card request link/);
          expect(res.status).toBe(409);
        });
      } finally {
        delete gates.techQuickLinkTextsLive;
      }
      expect(requestCardForAppointment).toHaveBeenCalledTimes(1);
      expect(requestCardForAppointment).toHaveBeenCalledWith(expect.objectContaining({ skipAutoSecure: true }));
      expect(sendCustomerMessage).not.toHaveBeenCalled();
    });

    test('the funnel refusing at the send (visit repriced to $0 meanwhile) refuses BEFORE any claim or provider call', async () => {
      const { requestCardForAppointment } = require('../services/appointment-card-request');
      requestCardForAppointment.mockResolvedValueOnce({ requested: false, action: 'skipped', reason: 'zero_price_visit' });
      wireCardDb();
      await withServer(async (baseUrl) => {
        const res = await send(baseUrl);
        expect(res.status).toBe(409);
        expect((await res.json()).error).toMatch(/nothing to secure/);
        expect(sendCustomerMessage).not.toHaveBeenCalled();
        expect(stamps.find((s) => s.table === 'scheduled_services')).toBeUndefined();
      });
    });

    test('a verified statement link: a real send stamps finalized → sent through the email delivery\'s writer; a suppressed send does not', async () => {
      const STMT_BODY = `Pay here: portal.wavespestcontrol.com/pay/statement/${'f'.repeat(64)}`;
      const { markStatementSent } = require('../services/payer-statement-email');
      db.mockImplementation((table) => {
        const first = jest.fn();
        if (table === 'payer_statements') first.mockResolvedValue({ id: 31, payer_id: 7, status: 'finalized' });
        else if (table === 'payers') first.mockResolvedValue({ id: 7, ap_phone: '+15551234567' });
        return { where: jest.fn(function () { return this; }), whereNull: jest.fn(function () { return this; }), whereIn: jest.fn(function () { return this; }), whereNot: jest.fn(function () { return this; }), whereRaw: jest.fn(function () { return this; }), first, select: jest.fn(async () => []), update: jest.fn(async () => 1) };
      });
      sendCustomerMessage.mockResolvedValue({ sent: true, blocked: false, providerMessageId: 'SM3' });
      await withServer(async (baseUrl) => {
        const res = await send(baseUrl, { body: STMT_BODY });
        expect(res.status).toBe(200);
        // The operator behind the composer send is the child closeouts' actor (GitHub r10 P2 #4127).
        expect(markStatementSent).toHaveBeenCalledWith(31, expect.anything(), { actorTechnicianId: 'admin-1', actorRole: 'admin' });
      });
      markStatementSent.mockClear();
      sendCustomerMessage.mockResolvedValue({ sent: true, blocked: false, suppressed: true });
      await withServer(async (baseUrl) => {
        const res = await send(baseUrl, { body: STMT_BODY });
        expect(res.status).toBe(200);
        expect(markStatementSent).not.toHaveBeenCalled();
      });
    });

    test('a lost claim (another send owns the visit, or a text already went) refuses BEFORE any provider call', async () => {
      wireCardDb({ claimResult: 0 });
      await withServer(async (baseUrl) => {
        const res = await send(baseUrl);
        expect(res.status).toBe(409);
        expect((await res.json()).error).toMatch(/already being sent, or was already texted/);
        expect(sendCustomerMessage).not.toHaveBeenCalled();
      });
    });

    test('a suppressed (non-provider) send releases the claim, never marks the request and starts no email twin', async () => {
      sendCustomerMessage.mockResolvedValue({ sent: true, blocked: false, suppressed: true });
      const { startInvitationEmailLeg } = require('../services/appointment-card-request');
      startInvitationEmailLeg.mockClear();
      wireCardDb();
      await withServer(async (baseUrl) => {
        const res = await send(baseUrl);
        expect(res.status).toBe(200);
        expect(startInvitationEmailLeg).not.toHaveBeenCalled();
        const visitWrites = stamps.filter((s) => s.table === 'scheduled_services');
        expect(visitWrites).toHaveLength(2);
        expect(visitWrites[1].payload.card_link_sent_at).toBeNull();
        expect(stamps.find((s) => s.table === 'appointment_card_requests')).toBeUndefined();
      });
    });

    test('a RETRYABLE provider outcome (timeout / 5xx / 429 — the provider may hold the text) keeps the claim: the maybe-sent marker lands, no release, no email twin (GH Codex #3851 r4 P1)', async () => {
      sendCustomerMessage.mockResolvedValue({ sent: false, blocked: false, code: 'PROVIDER_FAILURE', retryable: true, deferred: true });
      const { startInvitationEmailLeg, markCardLinkSendOutcome } = require('../services/appointment-card-request');
      startInvitationEmailLeg.mockClear();
      markCardLinkSendOutcome.mockClear();
      wireCardDb();
      await withServer(async (baseUrl) => {
        const res = await send(baseUrl);
        expect(res.status).toBe(422);
        const visitWrites = stamps.filter((s) => s.table === 'scheduled_services');
        expect(visitWrites).toHaveLength(1); // the claim — never released
        expect(markCardLinkSendOutcome).toHaveBeenCalledWith('v-77', visitWrites[0].payload.card_link_sent_at);
        expect(startInvitationEmailLeg).not.toHaveBeenCalled();
      });
    });

    test('a THROW carrying a retryable provider outcome (audit write failed after a Twilio timeout) holds the claim the same way — marker stamped, never released (GH Codex #3851 r5 P1)', async () => {
      const ambiguous = new Error('audit row failed');
      ambiguous.providerOutcome = { sent: false, retryable: true, providerErrorCode: 'ETIMEDOUT' };
      sendCustomerMessage.mockRejectedValueOnce(ambiguous);
      const { startInvitationEmailLeg, markCardLinkSendOutcome } = require('../services/appointment-card-request');
      startInvitationEmailLeg.mockClear();
      markCardLinkSendOutcome.mockClear();
      wireCardDb();
      await withServer(async (baseUrl) => {
        const res = await send(baseUrl);
        expect(res.status).toBe(500);
        const visitWrites = stamps.filter((s) => s.table === 'scheduled_services');
        expect(visitWrites).toHaveLength(1);
        expect(markCardLinkSendOutcome).toHaveBeenCalledWith('v-77', visitWrites[0].payload.card_link_sent_at);
        expect(startInvitationEmailLeg).not.toHaveBeenCalled();
      });
    });

    test('a blocked send releases the claim', async () => {
      sendCustomerMessage.mockResolvedValue({ sent: false, blocked: true, reason: 'quiet hours' });
      wireCardDb();
      await withServer(async (baseUrl) => {
        const res = await send(baseUrl);
        expect(res.status).toBe(422);
        const visitWrites = stamps.filter((s) => s.table === 'scheduled_services');
        expect(visitWrites).toHaveLength(2);
        expect(visitWrites[1].payload.card_link_sent_at).toBeNull();
        expect(stamps.find((s) => s.table === 'appointment_card_requests')).toBeUndefined();
      });
    });

    test('schedule-sms refuses a body carrying a live visit-lane card request link — only /sms consumes the claim', async () => {
      const card = { id: 'r9', kind: 'visit', status: 'pending', customer_id: 'cust-A', scheduled_service_id: 'v-77' };
      db.mockImplementation((table) => {
        const first = jest.fn();
        if (table === 'appointment_card_requests') first.mockResolvedValue(card);
        const select = jest.fn(async () => (table === 'appointment_card_requests' ? [{ token: 'abcDEF123_-xyz789QWERTY', ...card }] : []));
        return { where: jest.fn(function () { return this; }), whereNull: jest.fn(function () { return this; }), whereIn: jest.fn(function () { return this; }), first, select, update: jest.fn(async () => 1) };
      });
      await withServer(async (baseUrl) => {
        const res = await fetch(`${baseUrl}/admin/communications/schedule-sms`, {
          method: 'POST',
          headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
          body: JSON.stringify({ to: '+15551234567', body: SECURE_BODY, messageType: 'manual', scheduledFor: '2099-01-01T10:00' }),
        });
        expect(res.status).toBe(400);
        expect((await res.json()).error).toMatch(/Card request links are re-checked at delivery/);
      });
    });

    test('schedule-sms refuses a body carrying a live Auto Pay link — immediate sends only', async () => {
      wireAutopayDb({ row: { id: 'r1', kind: 'customer', status: 'pending', expires_at: new Date(Date.now() + 86400e3), customer_id: 'cust-A' } });
      await withServer(async (baseUrl) => {
        const res = await fetch(`${baseUrl}/admin/communications/schedule-sms`, {
          method: 'POST',
          headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
          body: JSON.stringify({ to: '+15551234567', body: SECURE_BODY, messageType: 'manual', scheduledFor: '2099-01-01T10:00' }),
        });
        expect(res.status).toBe(400);
        expect((await res.json()).error).toMatch(/send them now/);
      });
    });

    test('schedule-sms refuses a body carrying a review link — the ask rides the immediate send only', async () => {
      await withServer(async (baseUrl) => {
        for (const body of ['Review us: portal.wavespestcontrol.com/rate/tok-abc123', 'https://portal.wavespestcontrol.com/api/rate/tok-abc123/go']) {
          const res = await fetch(`${baseUrl}/admin/communications/schedule-sms`, {
            method: 'POST',
            headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
            body: JSON.stringify({ to: '+15551234567', body, messageType: 'manual', scheduledFor: '2099-01-01T10:00' }),
          });
          expect(res.status).toBe(400);
          expect((await res.json()).error).toMatch(/immediate send/);
        }
      });
    });

    test('schedule-sms resolves a branded /l/:code short link through short_codes.kind', async () => {
      const shortCodes = {
        whereIn: jest.fn(function () { return this; }),
        where: jest.fn(function () { return this; }),
        select: jest.fn(async () => [{ code: 'abcde' }]),
      };
      db.mockImplementation((table) => {
        if (table === 'short_codes') return shortCodes;
        throw new Error(`unexpected table ${table}`);
      });
      await withServer(async (baseUrl) => {
        const res = await fetch(`${baseUrl}/admin/communications/schedule-sms`, {
          method: 'POST',
          headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
          // A legacy five-character code and a current ten-character one.
          // A legacy five-character code (pasted with capitals — the public
          // resolver lowercases, so must the fence) and a current ten-character one.
          body: JSON.stringify({ to: '+15551234567', body: 'Review us: wavespestcontrol.com/L/AbCdE or wavespestcontrol.com/l/abc123xyz9', messageType: 'manual', scheduledFor: '2099-01-01T10:00' }),
        });
        expect(res.status).toBe(400);
        expect((await res.json()).error).toMatch(/immediate send/);
        expect(shortCodes.whereIn).toHaveBeenCalledWith('code', ['abcde', 'abc123xyz9']);
        expect(shortCodes.where).toHaveBeenCalledWith({ kind: 'review' });
      });
    });

    test('/sms refuses a contract signing link whose token matches no live contract (rotated or expired) — fail closed before sending', async () => {
      wireAutopayDb({ row: null });
      await withServer(async (baseUrl) => {
        const res = await send(baseUrl, { customerId: 'cust-A', body: 'Please sign: portal.wavespestcontrol.com/contract/abcDEF123_-xyz789QWERTY' });
        expect(res.status).toBe(409);
        expect((await res.json()).error).toMatch(/contract signing link is expired or no longer live/);
        expect(sendCustomerMessage).not.toHaveBeenCalled();
      });
    });

    // A composer-carried project report link: the project send flow's own
    // delivery claim is taken before the provider call and handed back once
    // the provider has answered, so a resend that starts meanwhile 409s on
    // its claim instead of texting the same report twice (GH Codex #3893
    // r11 P1).
    describe('project report link in the body', () => {
      const REPORT_BODY = `Your report: portal.wavespestcontrol.com/report/project/${'f'.repeat(32)}`;
      const REPORTS = [{ id: 'p1', deliveryStatus: 'sent' }];
      const CLAIM = { projects: [{ id: 'p1', token: 't1', previousStatus: 'sent' }] };
      const ccl = () => require('../services/composer-customer-links');
      let bearerSpy;
      let claimSpy;
      let releaseSpy;
      beforeEach(() => {
        bearerSpy = jest.spyOn(ccl(), 'bearerLinkSendCheck').mockResolvedValue({ ok: true, projectReports: REPORTS });
        claimSpy = jest.spyOn(ccl(), 'claimProjectReportSends').mockResolvedValue({ ok: true, claim: CLAIM });
        releaseSpy = jest.spyOn(ccl(), 'releaseProjectReportSends').mockResolvedValue(undefined);
        db.mockImplementation((table) => {
          const first = jest.fn();
          if (table === 'customers') first.mockResolvedValue({ id: 'cust-A', phone: '+15551234567' });
          return { where: jest.fn(function () { return this; }), whereNull: jest.fn(function () { return this; }), whereIn: jest.fn(function () { return this; }), first, select: jest.fn(async () => []), update: jest.fn(async () => 1), del: jest.fn(async () => 1) };
        });
      });
      afterEach(() => {
        bearerSpy.mockRestore();
        claimSpy.mockRestore();
        releaseSpy.mockRestore();
      });

      test('a real send: the claim is taken BEFORE the provider call and handed back AFTER it', async () => {
        sendCustomerMessage.mockResolvedValue({ sent: true, blocked: false, providerMessageId: 'SM9', provider: 'twilio' });
        await withServer(async (baseUrl) => {
          const res = await send(baseUrl, { customerId: 'cust-A', body: REPORT_BODY });
          expect(res.status).toBe(200);
          expect(claimSpy).toHaveBeenCalledWith(REPORTS);
          expect(claimSpy.mock.invocationCallOrder[0]).toBeLessThan(sendCustomerMessage.mock.invocationCallOrder[0]);
          expect(releaseSpy).toHaveBeenCalledWith(CLAIM);
          expect(releaseSpy.mock.invocationCallOrder[0]).toBeGreaterThan(sendCustomerMessage.mock.invocationCallOrder[0]);
        });
      });

      test('an AMBIGUOUS provider outcome (retryable / deferred) keeps the claim — the provider may still hold the text (GH Codex #3893 r12 P1)', async () => {
        sendCustomerMessage.mockResolvedValue({ sent: false, blocked: false, retryable: true, code: 'PROVIDER_TIMEOUT', reason: 'timed out' });
        await withServer(async (baseUrl) => {
          const res = await send(baseUrl, { customerId: 'cust-A', body: REPORT_BODY });
          expect(res.status).toBe(422);
          expect(claimSpy).toHaveBeenCalledWith(REPORTS);
          expect(releaseSpy).not.toHaveBeenCalled();
        });
      });

      test('a blocked send hands the claim back; a lost claim (the flow is sending) refuses before the provider', async () => {
        sendCustomerMessage.mockResolvedValue({ sent: false, blocked: true, code: 'SMS_OPTED_OUT', reason: 'opted out' });
        await withServer(async (baseUrl) => {
          const res = await send(baseUrl, { customerId: 'cust-A', body: REPORT_BODY });
          expect(res.status).toBe(422);
          expect(releaseSpy).toHaveBeenCalledWith(CLAIM);
        });
        sendCustomerMessage.mockClear();
        releaseSpy.mockClear();
        claimSpy.mockResolvedValue({ ok: false, error: 'This project report is being re-sent right now — give it a moment, then send again.' });
        await withServer(async (baseUrl) => {
          const res = await send(baseUrl, { customerId: 'cust-A', body: REPORT_BODY });
          expect(res.status).toBe(409);
          expect((await res.json()).error).toMatch(/being re-sent right now/);
          expect(sendCustomerMessage).not.toHaveBeenCalled();
          expect(releaseSpy).not.toHaveBeenCalled();
        });
      });
    });

    // A composer-carried prep guide link: the provider call and the tagger's
    // replay marker run under the manual prep sender's per-customer lock, so
    // a manual send of another guide cannot re-key the page's token while
    // this text is in flight (GH Codex #3856 r22 P0).
    describe('prep guide link in the body', () => {
      const PREP_BODY = `Your prep guide: portal.wavespestcontrol.com/prep/${'a'.repeat(32)}`;
      const PREPS = [{ customerId: 'cust-A', pestType: 'flea', templateKey: 'prep.flea' }];
      // What the same page renders once the lock is ours (a released
      // provisional page re-claimed for another guide keeps its token).
      const FRESH_PREPS = [{ customerId: 'cust-A', pestType: 'bed_bug', templateKey: 'prep.bed_bug' }];
      const ccl = () => require('../services/composer-customer-links');
      const { runExclusive } = require('../utils/cron-lock');
      let bearerSpy;
      let markSpy;
      let recheckSpy;
      beforeEach(() => {
        bearerSpy = jest.spyOn(ccl(), 'bearerLinkSendCheck').mockResolvedValue({ ok: true, preps: PREPS });
        markSpy = jest.spyOn(ccl(), 'markPrepGuidesSent').mockResolvedValue(undefined);
        recheckSpy = jest.spyOn(ccl(), 'recheckPrepLinks').mockResolvedValue({ ok: true, preps: FRESH_PREPS });
        db.mockImplementation((table) => {
          const first = jest.fn();
          if (table === 'customers') first.mockResolvedValue({ id: 'cust-A', phone: '+15551234567' });
          return { where: jest.fn(function () { return this; }), whereNull: jest.fn(function () { return this; }), whereIn: jest.fn(function () { return this; }), first, select: jest.fn(async () => []), update: jest.fn(async () => 1) };
        });
      });
      afterEach(() => {
        bearerSpy.mockRestore();
        markSpy.mockRestore();
        recheckSpy.mockRestore();
        runExclusive.mockImplementation(async (_key, fn) => fn());
      });

      test('a real send: the provider call AND the replay marker run inside the prep-send lock', async () => {
        sendCustomerMessage.mockResolvedValue({ sent: true, blocked: false, providerMessageId: 'SM9', provider: 'twilio' });
        const lockReleased = jest.fn();
        runExclusive.mockImplementation(async (key, fn) => {
          const out = await fn();
          if (key.startsWith('prep-send:')) lockReleased(key);
          return out;
        });
        await withServer(async (baseUrl) => {
          const res = await send(baseUrl, { customerId: 'cust-A', body: PREP_BODY });
          expect(res.status).toBe(200);
          expect(runExclusive).toHaveBeenCalledWith('prep-send:cust-A', expect.any(Function), { recordHealth: false, waitForSlot: false });
          const lockTaken = runExclusive.mock.invocationCallOrder[runExclusive.mock.calls.findIndex(([key]) => key === 'prep-send:cust-A')];
          expect(lockTaken).toBeLessThan(sendCustomerMessage.mock.invocationCallOrder[0]);
          // …and the marker uses the entries the in-lock recheck resolved,
          // not the pre-lock ones (pre-push Codex P1 on e8b68e9cc).
          expect(markSpy).toHaveBeenCalledWith(FRESH_PREPS, expect.anything());
          expect(markSpy).not.toHaveBeenCalledWith(PREPS, expect.anything());
          expect(markSpy.mock.invocationCallOrder[0]).toBeLessThan(lockReleased.mock.invocationCallOrder[0]);
          // The prep links are re-validated INSIDE the lock, before the provider.
          expect(recheckSpy).toHaveBeenCalledWith(PREP_BODY, '5551234567', { trustedCustomerId: 'cust-A', usDestination: true });
          expect(recheckSpy.mock.invocationCallOrder[0]).toBeGreaterThan(lockTaken);
          expect(recheckSpy.mock.invocationCallOrder[0]).toBeLessThan(sendCustomerMessage.mock.invocationCallOrder[0]);
        });
      });

      test('a prep link that stopped resolving between the pre-lock check and the lock (a released provisional page) refuses as not-sent — nothing dispatched, no marker (pre-push Codex P1 on 7f82e7564)', async () => {
        recheckSpy.mockResolvedValue({ ok: false, error: 'This prep guide link has expired — remove it and insert a fresh one.' });
        await withServer(async (baseUrl) => {
          const res = await send(baseUrl, { customerId: 'cust-A', body: PREP_BODY });
          expect(res.status).toBe(422);
          expect((await res.json()).error).toMatch(/prep guide link has expired/);
          expect(sendCustomerMessage).not.toHaveBeenCalled();
          expect(markSpy).not.toHaveBeenCalled();
        });
      });

      test('a held lease (a manual prep send mid-flight) refuses as not-sent — nothing dispatched, no marker', async () => {
        runExclusive.mockImplementation(async (key, fn) => (key.startsWith('prep-send:') ? { skipped: true, reason: 'locked' } : fn()));
        await withServer(async (baseUrl) => {
          const res = await send(baseUrl, { customerId: 'cust-A', body: PREP_BODY });
          expect(res.status).toBe(422);
          expect((await res.json()).error).toMatch(/prep guide is being sent to this customer right now/);
          expect(sendCustomerMessage).not.toHaveBeenCalled();
          expect(markSpy).not.toHaveBeenCalled();
        });
      });

      test('a throw the provider ACCEPTED still writes the marker; one it did not accept writes nothing', async () => {
        sendCustomerMessage.mockRejectedValueOnce(Object.assign(new Error('audit write failed'), { providerOutcome: { sent: true, deliveryOutcome: 'accepted', providerMessageId: 'SM-card' } }));
        await withServer(async (baseUrl) => {
          const res = await send(baseUrl, { customerId: 'cust-A', body: PREP_BODY });
          expect(res.status).toBe(500);
          expect(markSpy).toHaveBeenCalledWith(FRESH_PREPS, expect.anything());
        });
        markSpy.mockClear();
        sendCustomerMessage.mockRejectedValueOnce(new Error('provider down'));
        await withServer(async (baseUrl) => {
          const res = await send(baseUrl, { customerId: 'cust-A', body: PREP_BODY });
          expect(res.status).toBe(500);
          expect(markSpy).not.toHaveBeenCalled();
        });
      });
    });

    // A prepared (composer-inserted) contract link in the body: activated
    // BEFORE the provider call, restored on every no-send exit, recorded
    // after a real send (GH Codex #3844 r3 P1).
    // A composer-carried moving link: a REAL provider send
    // is its delivery, stamped for the Customer 360 Moving card; a blocked
    // send stamps nothing; an accepted-then-thrown send still stamps.
    describe('moving link in the body', () => {
      const MOVING_BODY = `Moving? Tell us here: portal.wavespestcontrol.com/moving/${'ab'.repeat(24)}`;
      const moves = () => require('../services/customer-moves');
      let bearerSpy;
      let stampSpy;
      beforeEach(() => {
        bearerSpy = jest.spyOn(require('../services/composer-customer-links'), 'bearerLinkSendCheck').mockResolvedValue({ ok: true, moves: ['move-1'] });
        stampSpy = jest.spyOn(moves(), 'markLinkSent').mockResolvedValue(1);
        db.mockImplementation((table) => {
          const first = jest.fn();
          if (table === 'customers') first.mockResolvedValue({ id: 'cust-A', phone: '+15551234567' });
          return { where: jest.fn(function () { return this; }), whereNull: jest.fn(function () { return this; }), whereIn: jest.fn(function () { return this; }), first, select: jest.fn(async () => []), update: jest.fn(async () => 1) };
        });
      });
      afterEach(() => {
        bearerSpy.mockRestore();
        stampSpy.mockRestore();
      });

      test('a real send stamps the move as sent by text', async () => {
        sendCustomerMessage.mockResolvedValue({ sent: true, blocked: false, providerMessageId: 'SM-move', provider: 'twilio' });
        await withServer(async (baseUrl) => {
          const res = await send(baseUrl, { customerId: 'cust-A', body: MOVING_BODY });
          expect(res.status).toBe(200);
          expect(stampSpy).toHaveBeenCalledWith(['move-1'], expect.objectContaining({ channel: 'sms' }));
        });
      });

      test('a send the provider never took stamps nothing; an accepted-then-thrown send still stamps', async () => {
        sendCustomerMessage.mockResolvedValueOnce({ sent: false, blocked: true, reason: 'opted_out' });
        await withServer(async (baseUrl) => {
          await send(baseUrl, { customerId: 'cust-A', body: MOVING_BODY });
          expect(stampSpy).not.toHaveBeenCalled();
        });
        sendCustomerMessage.mockRejectedValueOnce(Object.assign(new Error('audit write failed'), { providerOutcome: { sent: true, deliveryOutcome: 'accepted', providerMessageId: 'SM-move2' } }));
        await withServer(async (baseUrl) => {
          const res = await send(baseUrl, { customerId: 'cust-A', body: MOVING_BODY });
          expect(res.status).toBe(500);
          expect(stampSpy).toHaveBeenCalledWith(['move-1'], expect.objectContaining({ channel: 'sms' }));
        });
      });
    });

    describe('prepared contract signing link in the body', () => {
      const CONTRACT_BODY = 'Please sign: portal.wavespestcontrol.com/contract/abcDEF123_-xyz789QWERTY';
      const { hashContractToken } = jest.requireActual('../services/contracts');
      const TOKEN_HASH = hashContractToken('abcDEF123_-xyz789QWERTY');
      const contracts = () => require('../routes/admin-contracts');
      function wireContractDb() {
        db.mockImplementation((table) => {
          const first = jest.fn();
          if (table === 'customer_contracts') first.mockResolvedValue({ id: 'k1', customer_id: 'cust-A', status: 'draft', share_token_expires_at: null });
          else if (table === 'customers') first.mockResolvedValue({ id: 'cust-A', phone: '+15551234567' });
          return { where: jest.fn(function () { return this; }), whereNull: jest.fn(function () { return this; }), whereIn: jest.fn(function () { return this; }), first, select: jest.fn(async () => []), update: jest.fn(async () => 1) };
        });
      }
      beforeEach(() => {
        contracts().activatePreparedShareLinks.mockClear();
        contracts().restorePreparedShareLinks.mockClear();
        contracts().recordPreparedShareLinkSends.mockClear();
      });

      test('a real send: activated BEFORE the provider call, recorded after it, never restored', async () => {
        sendCustomerMessage.mockResolvedValue({ sent: true, blocked: false, providerMessageId: 'SM7', provider: 'twilio' });
        wireContractDb();
        await withServer(async (baseUrl) => {
          const res = await send(baseUrl, { customerId: 'cust-A', body: CONTRACT_BODY });
          expect(res.status).toBe(200);
          const { activatePreparedShareLinks, recordPreparedShareLinkSends, restorePreparedShareLinks } = contracts();
          expect(activatePreparedShareLinks).toHaveBeenCalledWith([{ id: 'k1', tokenHash: TOKEN_HASH, delivered: true }], expect.anything());
          expect(activatePreparedShareLinks.mock.invocationCallOrder[0]).toBeLessThan(sendCustomerMessage.mock.invocationCallOrder[0]);
          expect(recordPreparedShareLinkSends).toHaveBeenCalledWith(
            [expect.objectContaining({ id: 'k1', tokenHash: TOKEN_HASH })], expect.anything(), expect.objectContaining({ providerMessageId: 'SM7' }),
          );
          expect(restorePreparedShareLinks).not.toHaveBeenCalled();
        });
      });

      test('an unwritten composer insert: the body\'s minted token + the composer\'s contractId reach activation as delivered:false', async () => {
        const CONTRACT_UUID = 'aaaa1111-0000-4000-8000-000000000001';
        const MINTED = require('../utils/composer-contract-token').mintComposerContractToken(CONTRACT_UUID);
        sendCustomerMessage.mockResolvedValue({ sent: true, blocked: false, providerMessageId: 'SM7', provider: 'twilio' });
        // Every db(table) call is a fresh builder — count contract lookups
        // across them: by hash → nothing stored; by id → the composer's contract.
        let contractLookups = 0;
        db.mockImplementation((table) => {
          const first = jest.fn();
          if (table === 'customer_contracts') first.mockImplementation(async () => (contractLookups++ === 0 ? null : { id: CONTRACT_UUID, customer_id: 'cust-A', status: 'draft' }));
          else if (table === 'customers') first.mockResolvedValue({ id: 'cust-A', phone: '+15551234567' });
          return { where: jest.fn(function () { return this; }), whereNull: jest.fn(function () { return this; }), whereIn: jest.fn(function () { return this; }), first, select: jest.fn(async () => []), update: jest.fn(async () => 1) };
        });
        await withServer(async (baseUrl) => {
          const res = await send(baseUrl, { customerId: 'cust-A', contractId: CONTRACT_UUID, body: `Please sign: portal.wavespestcontrol.com/contract/${MINTED}` });
          expect(res.status).toBe(200);
          expect(contracts().activatePreparedShareLinks).toHaveBeenCalledWith([{ id: CONTRACT_UUID, tokenHash: hashContractToken(MINTED), delivered: false }], expect.anything());
          expect(contracts().activatePreparedShareLinks.mock.invocationCallOrder[0]).toBeLessThan(sendCustomerMessage.mock.invocationCallOrder[0]);
        });
      });

      test('activation refused (rotated meanwhile) → 409 before any provider call', async () => {
        contracts().activatePreparedShareLinks.mockResolvedValueOnce({ ok: false, error: 'This contract signing link is no longer live — remove it and insert a fresh one.' });
        wireContractDb();
        await withServer(async (baseUrl) => {
          const res = await send(baseUrl, { customerId: 'cust-A', body: CONTRACT_BODY });
          expect(res.status).toBe(409);
          expect((await res.json()).error).toMatch(/no longer live/);
          expect(sendCustomerMessage).not.toHaveBeenCalled();
        });
      });

      test.each([
        ['blocked', { sent: false, blocked: true, reason: 'quiet hours' }, 422],
        ['suppressed (non-provider)', { sent: true, blocked: false, suppressed: true }, 200],
      ])('a %s send hands the prepared link back and records nothing', async (_label, outcome, status) => {
        sendCustomerMessage.mockResolvedValue(outcome);
        wireContractDb();
        await withServer(async (baseUrl) => {
          const res = await send(baseUrl, { customerId: 'cust-A', body: CONTRACT_BODY });
          expect(res.status).toBe(status);
          expect(contracts().restorePreparedShareLinks).toHaveBeenCalledWith([expect.objectContaining({ id: 'k1' })], expect.anything(), expect.objectContaining({ reason: expect.any(String) }));
          expect(contracts().recordPreparedShareLinkSends).not.toHaveBeenCalled();
        });
      });

      test('a RETRYABLE provider outcome keeps the prepared link activated — never restored, nothing recorded (GH Codex #3851 r4 P1)', async () => {
        sendCustomerMessage.mockResolvedValue({ sent: false, blocked: false, code: 'PROVIDER_FAILURE', retryable: true, deferred: true });
        wireContractDb();
        await withServer(async (baseUrl) => {
          const res = await send(baseUrl, { customerId: 'cust-A', body: CONTRACT_BODY });
          expect(res.status).toBe(422);
          expect(contracts().restorePreparedShareLinks).not.toHaveBeenCalled();
          expect(contracts().recordPreparedShareLinkSends).not.toHaveBeenCalled();
        });
      });

      test('a THROW carrying a retryable provider outcome keeps the prepared link activated too (GH Codex #3851 r5 P1)', async () => {
        const ambiguous = new Error('audit row failed');
        ambiguous.providerOutcome = { sent: false, retryable: true };
        sendCustomerMessage.mockRejectedValueOnce(ambiguous);
        wireContractDb();
        await withServer(async (baseUrl) => {
          const res = await send(baseUrl, { customerId: 'cust-A', body: CONTRACT_BODY });
          expect(res.status).toBe(500);
          expect(contracts().restorePreparedShareLinks).not.toHaveBeenCalled();
          expect(contracts().recordPreparedShareLinkSends).not.toHaveBeenCalled();
        });
      });

      test('a throw AFTER provider acceptance records the delivery; a throw before it restores', async () => {
        const accepted = new Error('audit row failed');
        accepted.providerOutcome = { sent: true, deliveryOutcome: 'accepted', providerMessageId: 'SM8', provider: 'twilio' };
        sendCustomerMessage.mockRejectedValueOnce(accepted);
        wireContractDb();
        await withServer(async (baseUrl) => {
          const res = await send(baseUrl, { customerId: 'cust-A', body: CONTRACT_BODY });
          expect(res.status).toBe(500);
          expect(contracts().recordPreparedShareLinkSends).toHaveBeenCalledWith([expect.objectContaining({ id: 'k1' })], expect.anything(), accepted.providerOutcome);
          expect(contracts().restorePreparedShareLinks).not.toHaveBeenCalled();
        });
        contracts().recordPreparedShareLinkSends.mockClear();
        sendCustomerMessage.mockRejectedValueOnce(new Error('provider down'));
        await withServer(async (baseUrl) => {
          const res = await send(baseUrl, { customerId: 'cust-A', body: CONTRACT_BODY });
          expect(res.status).toBe(500);
          expect(contracts().restorePreparedShareLinks).toHaveBeenCalledWith([expect.objectContaining({ id: 'k1' })], expect.anything(), expect.anything());
          expect(contracts().recordPreparedShareLinkSends).not.toHaveBeenCalled();
        });
      });
    });

    test('a service report link is bound to the recipient\'s account at /sms: on the account → sent; off it → 409 before any provider call (pre-push Codex P0)', async () => {
      const REPORT_BODY = `Here is your latest service report: portal.wavespestcontrol.com/report/${'b'.repeat(32)}`;
      const wireReport = ({ recipientRows }) => db.mockImplementation((table) => {
        const first = jest.fn();
        if (table === 'customers') first.mockResolvedValue({ id: 'cust-A', phone: '+15551234567', account_id: null });
        else if (table === 'service_records') first.mockResolvedValue({ id: 'r1', customer_id: 'cust-A', structured_notes: null });
        const select = jest.fn(async () => (table === 'customers' ? recipientRows : []));
        return { where: jest.fn(function () { return this; }), whereNull: jest.fn(function () { return this; }), whereNotNull: jest.fn(function () { return this; }), whereRaw: jest.fn(function () { return this; }), whereIn: jest.fn(function () { return this; }), first, select, update: jest.fn(async () => 1) };
      });
      sendCustomerMessage.mockResolvedValue({ sent: true, blocked: false, providerMessageId: 'SM5' });
      wireReport({ recipientRows: [{ id: 'cust-A', account_id: null }] });
      await withServer(async (baseUrl) => {
        expect((await send(baseUrl, { customerId: 'cust-A', body: REPORT_BODY })).status).toBe(200);
        expect(sendCustomerMessage).toHaveBeenCalledTimes(1);
      });
      sendCustomerMessage.mockClear();
      wireReport({ recipientRows: [] });
      await withServer(async (baseUrl) => {
        const res = await send(baseUrl, { customerId: 'cust-A', body: REPORT_BODY });
        expect(res.status).toBe(409);
        expect((await res.json()).error).toMatch(/different customer/);
        expect(sendCustomerMessage).not.toHaveBeenCalled();
      });
    });

    test('a bearer send with no selected customer adopts the one live owner of the number as the trusted customer — the recipient\'s own consent policy, not the lead one (GH Codex #3844 r9 P1); several owners refuse', async () => {
      const STMT_BODY = `Pay here: portal.wavespestcontrol.com/pay/statement/${'f'.repeat(64)}`;
      const wireOwners = (owners) => db.mockImplementation((table) => {
        const first = jest.fn();
        if (table === 'payer_statements') first.mockResolvedValue({ id: 31, payer_id: 7, status: 'sent' });
        else if (table === 'payers') first.mockResolvedValue({ id: 7, ap_phone: '+15551234567' });
        return { where: jest.fn(function () { return this; }), whereNull: jest.fn(function () { return this; }), whereIn: jest.fn(function () { return this; }), whereNot: jest.fn(function () { return this; }), whereRaw: jest.fn(function () { return this; }), first, select: jest.fn(async () => (table === 'customers' ? owners : [])), update: jest.fn(async () => 1) };
      });
      sendCustomerMessage.mockResolvedValue({ sent: true, blocked: false, providerMessageId: 'SM9' });
      wireOwners([{ id: 'cust-A' }]);
      await withServer(async (baseUrl) => {
        const res = await send(baseUrl, { body: STMT_BODY });
        expect(res.status).toBe(200);
        expect(sendCustomerMessage).toHaveBeenCalledWith(expect.objectContaining({
          audience: 'customer', customerId: 'cust-A', identityTrustLevel: 'phone_matches_customer',
        }));
      });
      // A +44 destination whose last ten digits are the payer's US number is a
      // different phone: the bearer never goes there (GH Codex #3844 r10 P1).
      sendCustomerMessage.mockClear();
      wireOwners([{ id: 'cust-A' }]);
      await withServer(async (baseUrl) => {
        const res = await send(baseUrl, { body: STMT_BODY, to: '+445551234567' });
        expect(res.status).toBe(409);
        expect((await res.json()).error).toMatch(/US number/);
        expect(sendCustomerMessage).not.toHaveBeenCalled();
      });
      sendCustomerMessage.mockClear();
      wireOwners([{ id: 'cust-A' }, { id: 'cust-B' }]);
      await withServer(async (baseUrl) => {
        const res = await send(baseUrl, { body: STMT_BODY });
        expect(res.status).toBe(409);
        expect((await res.json()).error).toMatch(/more than one customer/);
        expect(sendCustomerMessage).not.toHaveBeenCalled();
      });
    });

    test('a statement link on a throw AFTER provider acceptance is still stamped finalized → sent (GH Codex #3844 r3 P1); a throw before it is not', async () => {
      const STMT_BODY = `Pay here: portal.wavespestcontrol.com/pay/statement/${'f'.repeat(64)}`;
      const { markStatementSent } = require('../services/payer-statement-email');
      markStatementSent.mockClear();
      db.mockImplementation((table) => {
        const first = jest.fn();
        if (table === 'payer_statements') first.mockResolvedValue({ id: 31, payer_id: 7, status: 'finalized' });
        else if (table === 'payers') first.mockResolvedValue({ id: 7, ap_phone: '+15551234567' });
        return { where: jest.fn(function () { return this; }), whereNull: jest.fn(function () { return this; }), whereIn: jest.fn(function () { return this; }), whereNot: jest.fn(function () { return this; }), whereRaw: jest.fn(function () { return this; }), first, select: jest.fn(async () => []), update: jest.fn(async () => 1) };
      });
      const accepted = new Error('audit row failed');
      accepted.providerOutcome = { sent: true, deliveryOutcome: 'accepted', providerMessageId: 'SM9' };
      sendCustomerMessage.mockRejectedValueOnce(accepted);
      await withServer(async (baseUrl) => {
        const res = await send(baseUrl, { body: STMT_BODY });
        expect(res.status).toBe(500);
        // The operator behind the composer send is the child closeouts' actor (GitHub r10 P2 #4127).
        expect(markStatementSent).toHaveBeenCalledWith(31, expect.anything(), { actorTechnicianId: 'admin-1', actorRole: 'admin' });
      });
      markStatementSent.mockClear();
      sendCustomerMessage.mockRejectedValueOnce(new Error('provider down'));
      await withServer(async (baseUrl) => {
        const res = await send(baseUrl, { body: STMT_BODY });
        expect(res.status).toBe(500);
        expect(markStatementSent).not.toHaveBeenCalled();
      });
    });

    test('schedule-sms refuses a body carrying a contract signing link — the same immediate-only fence', async () => {
      wireAutopayDb({ row: null });
      await withServer(async (baseUrl) => {
        const res = await fetch(`${baseUrl}/admin/communications/schedule-sms`, {
          method: 'POST',
          headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
          body: JSON.stringify({ to: '+15551234567', body: 'Please sign: portal.wavespestcontrol.com/contract/abcDEF123_-xyz789QWERTY', messageType: 'manual', scheduledFor: '2099-01-01T10:00' }),
        });
        expect(res.status).toBe(400);
        expect((await res.json()).error).toMatch(/^Contract signing links are re-checked at delivery/);
      });
    });

    test('a send without the resolved owner as customerId is refused — the link must ride the owner policy', async () => {
      wireAutopayDb({ row: { id: 'r1', kind: 'customer', status: 'pending', expires_at: new Date(Date.now() + 86400e3), customer_id: 'cust-A' } });
      await withServer(async (baseUrl) => {
        const res = await send(baseUrl, {});
        expect(res.status).toBe(409);
        expect((await res.json()).error).toMatch(/search dropdown/);
        expect(sendCustomerMessage).not.toHaveBeenCalled();
      });
    });

    test('an Auto Pay refusal never claims the review row riding the same body', async () => {
      const ReviewService = require('../services/review-request');
      require('../services/autopay-setup-link').setupLinkIneligibility.mockResolvedValue({ reason: null, customer: { id: 'cust-A', phone: '+15551234567' } });
      db.mockImplementation((table) => {
        const first = jest.fn();
        if (table === 'review_requests') first.mockResolvedValue({ id: 'rr-1', customer_id: 'cust-A', status: 'pending', sms_sent_at: null, triggered_by: 'auto_inline', token: 'tok-abc123' });
        else if (table === 'customers') first.mockResolvedValue({ id: 'cust-A', phone: '+15551234567' });
        else if (table === 'sms_templates') first.mockResolvedValue({ is_active: true });
        const select = jest.fn(async () => (table === 'appointment_card_requests' ? [{ id: 'r1', kind: 'customer', token: 'abcDEF123_-xyz789QWERTY', status: 'pending', expires_at: new Date(Date.now() - 1000), customer_id: 'cust-A' }] : []));
        return { where: jest.fn(function () { return this; }), whereNull: jest.fn(function () { return this; }), whereIn: jest.fn(function () { return this; }), first, select };
      });
      await withServer(async (baseUrl) => {
        const res = await send(baseUrl, { customerId: 'cust-A', reviewRequestId: 'rr-1', body: `${SECURE_BODY} Review us: portal.wavespestcontrol.com/rate/tok-abc123` });
        expect(res.status).toBe(409);
        expect(ReviewService.claimInlineForSend).not.toHaveBeenCalled();
        expect(sendCustomerMessage).not.toHaveBeenCalled();
      });
    });

    test('an expired link aborts the send before the provider call', async () => {
      wireAutopayDb({ row: { id: 'r1', kind: 'customer', status: 'pending', expires_at: new Date(Date.now() - 1000), customer_id: 'cust-A' } });
      await withServer(async (baseUrl) => {
        const res = await send(baseUrl);
        expect(res.status).toBe(409);
        expect((await res.json()).error).toMatch(/expired or no longer live/);
        expect(sendCustomerMessage).not.toHaveBeenCalled();
      });
    });

    test('a link owned by a different customer aborts the send (fail closed)', async () => {
      wireAutopayDb({
        row: { id: 'r1', kind: 'customer', status: 'pending', expires_at: new Date(Date.now() + 86400e3), customer_id: 'cust-B' },
        owner: { id: 'cust-B', phone: '+19998887777' },
      });
      await withServer(async (baseUrl) => {
        // No customerId: the route's own phone-match 400 would fire first
        // with one — the seam's ownership refusal is what's pinned here.
        const res = await send(baseUrl, {});
        expect(res.status).toBe(409);
        expect(sendCustomerMessage).not.toHaveBeenCalled();
      });
    });
  });

  test('review link for a different customer aborts the send (fail closed)', async () => {
    const ReviewService = require('../services/review-request');
    db.mockImplementation((table) => {
      const first = jest.fn();
      if (table === 'review_requests') {
        first.mockResolvedValue({
          id: 'rr-1', customer_id: 'cust-A', status: 'pending',
          sms_sent_at: null, triggered_by: 'auto_inline', token: 'tok-abc123',
        });
      } else if (table === 'customers') {
        // Owner phone does NOT match the recipient below.
        first.mockResolvedValue({ id: 'cust-A', phone: '+19998887777' });
      }
      const builder = makeUniversalBuilder();
      builder.first = first;
      return builder;
    });

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/communications/sms`, {
        method: 'POST',
        headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          to: '+15551234567',
          body: 'Review us: portal.wavespestcontrol.com/rate/tok-abc123',
          messageType: 'manual',
          reviewRequestId: 'rr-1',
        }),
      });

      expect(res.status).toBe(422);
      expect(sendCustomerMessage).not.toHaveBeenCalled();
      expect(ReviewService.claimInlineForSend).not.toHaveBeenCalled();
    });
  });

  test('a lost review claim aborts the send before the provider call', async () => {
    const ReviewService = require('../services/review-request');
    ReviewService.claimInlineForSend.mockResolvedValueOnce(false);
    db.mockImplementation((table) => {
      const first = jest.fn();
      if (table === 'review_requests') {
        first.mockResolvedValue({
          id: 'rr-1', customer_id: 'cust-A', status: 'pending',
          sms_sent_at: null, triggered_by: 'auto_inline', token: 'tok-abc123',
        });
      } else if (table === 'customers') {
        first.mockResolvedValue({ id: 'cust-A', phone: '+15551234567' });
      }
      const builder = makeUniversalBuilder();
      builder.first = first;
      return builder;
    });

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/communications/sms`, {
        method: 'POST',
        headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          to: '+15551234567',
          body: 'Review us: portal.wavespestcontrol.com/rate/tok-abc123',
          messageType: 'manual',
          reviewRequestId: 'rr-1',
        }),
      });

      expect(res.status).toBe(409);
      expect(sendCustomerMessage).not.toHaveBeenCalled();
    });
  });

  test('a stale mint-time gate is re-run at the send seam — a cadence ask since mint blocks the send', async () => {
    const ReviewService = require('../services/review-request');
    ReviewService.checkUnscheduledAskGates.mockResolvedValueOnce({ allowed: false, outcome: 'cooldown' });
    db.mockImplementation((table) => {
      const first = jest.fn();
      if (table === 'review_requests') {
        first.mockResolvedValue({
          id: 'rr-1', customer_id: 'cust-A', status: 'pending',
          sms_sent_at: null, triggered_by: 'auto_inline', token: 'tok-abc123',
        });
      } else if (table === 'customers') {
        first.mockResolvedValue({ id: 'cust-A', phone: '+15551234567' });
      }
      const builder = makeUniversalBuilder();
      builder.first = first;
      return builder;
    });

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/communications/sms`, {
        method: 'POST',
        headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          to: '+15551234567',
          body: 'Review us: portal.wavespestcontrol.com/rate/tok-abc123',
          messageType: 'manual',
          reviewRequestId: 'rr-1',
        }),
      });

      expect(res.status).toBe(409);
      expect((await res.json()).error).toMatch(/last 30 days/);
      expect(sendCustomerMessage).not.toHaveBeenCalled();
      expect(ReviewService.claimInlineForSend).not.toHaveBeenCalled();
    });
  });

  test('a tracked review click since the draft was added does NOT block a Quick Links send (owner: send anytime)', async () => {
    const ClickGuard = require('../services/review-click-guard');
    ClickGuard.askSuppressedByClick.mockResolvedValue(true);
    db.mockImplementation((table) => {
      const first = jest.fn();
      if (table === 'review_requests') {
        first.mockResolvedValue({
          id: 'rr-1', customer_id: 'cust-A', status: 'pending', sms_sent_at: null, triggered_by: 'auto_inline',
          token: 'tok-abc123', service_record_id: null, scheduled_service_id: null, created_at: new Date('2026-09-28T12:00:00Z'),
        });
      } else if (table === 'customers') {
        first.mockResolvedValue({ id: 'cust-A', phone: '+15551234567' });
      }
      const builder = makeUniversalBuilder();
      builder.first = first;
      return builder;
    });
    try {
      await withServer(async (baseUrl) => {
        const res = await fetch(`${baseUrl}/admin/communications/sms`, {
          method: 'POST',
          headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
          body: JSON.stringify({
            to: '+15551234567',
            body: 'Review us: portal.wavespestcontrol.com/rate/tok-abc123',
            messageType: 'manual',
            reviewRequestId: 'rr-1',
          }),
        });
        expect(res.status).toBe(200);
        expect(ClickGuard.askSuppressedByClick).not.toHaveBeenCalled();
        expect(sendCustomerMessage).toHaveBeenCalledTimes(1);
      });
    } finally { ClickGuard.askSuppressedByClick.mockReset().mockResolvedValue(false); }
  });

  test('an email-only review preference set after the mint refuses the SMS send', async () => {
    const ReviewService = require('../services/review-request');
    ReviewService.reviewSmsAllowedNow.mockResolvedValueOnce({ allowed: false, reason: 'email_only' });
    db.mockImplementation((table) => {
      const first = jest.fn();
      if (table === 'review_requests') {
        first.mockResolvedValue({
          id: 'rr-1', customer_id: 'cust-A', status: 'pending',
          sms_sent_at: null, triggered_by: 'auto_inline', token: 'tok-abc123',
        });
      } else if (table === 'customers') {
        first.mockResolvedValue({ id: 'cust-A', phone: '+15551234567' });
      }
      const builder = makeUniversalBuilder();
      builder.first = first;
      return builder;
    });

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/communications/sms`, {
        method: 'POST',
        headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          to: '+15551234567',
          body: 'Review us: portal.wavespestcontrol.com/rate/tok-abc123',
          messageType: 'manual',
          reviewRequestId: 'rr-1',
        }),
      });

      expect(res.status).toBe(422);
      expect(sendCustomerMessage).not.toHaveBeenCalled();
      expect(ReviewService.checkUnscheduledAskGates).not.toHaveBeenCalled();
    });
  });

  test('the server link match is canonical — a host-case edit of the short URL still validates', async () => {
    const ReviewService = require('../services/review-request');
    const { existingShortUrlFor } = require('../services/short-url');
    existingShortUrlFor.mockResolvedValueOnce('https://portal.wavespestcontrol.com/s/AbC123');
    sendCustomerMessage.mockResolvedValue({ sent: true, blocked: false, providerMessageId: 'SM777' });
    db.mockImplementation((table) => {
      const first = jest.fn();
      if (table === 'review_requests') {
        first.mockResolvedValue({
          id: 'rr-1', customer_id: 'cust-A', status: 'pending',
          sms_sent_at: null, triggered_by: 'auto_inline', token: 'tok-not-in-body',
        });
      } else if (table === 'customers') {
        first.mockResolvedValue({ id: 'cust-A', phone: '+15551234567' });
      }
      const builder = makeUniversalBuilder();
      builder.first = first;
      return builder;
    });

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/communications/sms`, {
        method: 'POST',
        headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          to: '+15551234567',
          // Operator capitalized the host; the short code is the same link.
          body: 'Review us: Portal.WavesPestControl.com/s/AbC123',
          messageType: 'manual',
          reviewRequestId: 'rr-1',
        }),
      });

      expect(res.status).toBe(200);
      expect(ReviewService.claimInlineForSend).toHaveBeenCalledWith('rr-1', { emailRequested: false });
    });
  });

  test('a case-mangled token PATH does not verify — that is a dead link, not the ask', async () => {
    const ReviewService = require('../services/review-request');
    db.mockImplementation((table) => {
      const first = jest.fn();
      if (table === 'review_requests') {
        first.mockResolvedValue({
          id: 'rr-1', customer_id: 'cust-A', status: 'pending',
          sms_sent_at: null, triggered_by: 'auto_inline', token: 'tokAbC123',
        });
      } else if (table === 'customers') {
        first.mockResolvedValue({ id: 'cust-A', phone: '+15551234567' });
      }
      const builder = makeUniversalBuilder();
      builder.first = first;
      return builder;
    });

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/communications/sms`, {
        method: 'POST',
        headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          to: '+15551234567',
          // Host case is fine; the TOKEN was lowercased — the link is dead.
          body: 'Review us: Portal.wavespestcontrol.com/rate/tokabc123',
          messageType: 'manual',
          reviewRequestId: 'rr-1',
        }),
      });

      expect(res.status).toBe(409);
      expect(sendCustomerMessage).not.toHaveBeenCalled();
      expect(ReviewService.claimInlineForSend).not.toHaveBeenCalled();
    });
  });

  test('a verification error after the claim won hands the fenced claim back (503, not a stranded row)', async () => {
    const ReviewService = require('../services/review-request');
    ReviewService.inlineClaimStillHeld.mockRejectedValueOnce(new Error('db blip'));
    db.mockImplementation((table) => {
      const first = jest.fn();
      if (table === 'review_requests') {
        first.mockResolvedValue({
          id: 'rr-1', customer_id: 'cust-A', status: 'pending',
          sms_sent_at: null, triggered_by: 'auto_inline', token: 'tok-abc123',
        });
      } else if (table === 'customers') {
        first.mockResolvedValue({ id: 'cust-A', phone: '+15551234567' });
      }
      const builder = makeUniversalBuilder();
      builder.first = first;
      return builder;
    });

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/communications/sms`, {
        method: 'POST',
        headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          to: '+15551234567',
          body: 'Review us: portal.wavespestcontrol.com/rate/tok-abc123',
          messageType: 'manual',
          reviewRequestId: 'rr-1',
        }),
      });

      expect(res.status).toBe(503);
      expect(sendCustomerMessage).not.toHaveBeenCalled();
      expect(ReviewService.releaseInlineClaim).toHaveBeenCalledWith('rr-1', expect.any(Date));
    });
  });

  test('a fully validated review claim sends and marks the row delivered', async () => {
    const ReviewService = require('../services/review-request');
    sendCustomerMessage.mockResolvedValue({ sent: true, blocked: false, providerMessageId: 'SM999' });
    db.mockImplementation((table) => {
      const first = jest.fn();
      if (table === 'review_requests') {
        first.mockResolvedValue({
          id: 'rr-1', customer_id: 'cust-A', status: 'pending',
          sms_sent_at: null, triggered_by: 'auto_inline', token: 'tok-abc123',
        });
      } else if (table === 'customers') {
        first.mockResolvedValue({ id: 'cust-A', phone: '+15551234567' });
      }
      const builder = makeUniversalBuilder();
      builder.first = first;
      return builder;
    });

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/communications/sms`, {
        method: 'POST',
        headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          to: '+15551234567',
          body: 'Review us: portal.wavespestcontrol.com/rate/tok-abc123',
          messageType: 'manual',
          reviewRequestId: 'rr-1',
        }),
      });

      expect(res.status).toBe(200);
      expect(ReviewService.claimInlineForSend).toHaveBeenCalledWith('rr-1', { emailRequested: false });
      expect(ReviewService.markInlineDelivered).toHaveBeenCalledWith('rr-1', expect.any(Date));
    });
  });

  // Quick Links "Both" (owner ruling 2026-09-03): the same ask is emailed
  // only after the text REALLY sent — never on a released claim.
  describe('reviewRequestEmail (Both channel)', () => {
    const wireInlineRow = () => {
      db.mockImplementation((table) => {
        const first = jest.fn();
        if (table === 'review_requests') {
          first.mockResolvedValue({
            id: 'rr-1', customer_id: 'cust-A', status: 'pending',
            sms_sent_at: null, triggered_by: 'auto_inline', token: 'tok-abc123',
          });
        } else if (table === 'customers') {
          first.mockResolvedValue({ id: 'cust-A', phone: '+15551234567' });
        }
        const builder = makeUniversalBuilder();
      builder.first = first;
      return builder;
      });
    };
    const send = (baseUrl, extra) => fetch(`${baseUrl}/admin/communications/sms`, {
      method: 'POST',
      headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        to: '+15551234567',
        body: 'Review us: portal.wavespestcontrol.com/rate/tok-abc123',
        messageType: 'manual',
        reviewRequestId: 'rr-1',
        ...extra,
      }),
    });

    test('ignores stale reviewRequestEmail=true so the text sends once cleanly with zero email copy (owner 2026-12-21)', async () => {
      const ReviewService = require('../services/review-request');
      sendCustomerMessage.mockResolvedValue({ sent: true, blocked: false, providerMessageId: 'SM999' });
      wireInlineRow();
      await withServer(async (baseUrl) => {
        const res = await send(baseUrl, { reviewRequestEmail: true });
        expect(res.status).toBe(200);
        expect((await res.json()).reviewEmail).toBeUndefined();
        expect(ReviewService.markInlineDelivered).toHaveBeenCalledWith('rr-1', expect.any(Date));
        expect(ReviewService.sendInlineEmailCopy).not.toHaveBeenCalled();
        expect(ReviewService.claimInlineForSend).toHaveBeenCalledWith('rr-1', { emailRequested: false });
      });
    });

    test('a throw after provider acceptance stamps delivery without emailing even when stale reviewRequestEmail=true is sent', async () => {
      const ReviewService = require('../services/review-request');
      const accepted = new Error('audit write failed');
      accepted.providerOutcome = { sent: true, deliveryOutcome: 'accepted', providerMessageId: 'SM-review' };
      sendCustomerMessage.mockRejectedValue(accepted);
      // The error path fires the async Twilio failure alert (a promise).
      require('../services/twilio-failure-alerts').alertTwilioFailure.mockResolvedValue(undefined);
      ReviewService.sendInlineEmailCopy.mockResolvedValue({ sent: true });
      wireInlineRow();
      await withServer(async (baseUrl) => {
        const res = await send(baseUrl, { reviewRequestEmail: true });
        expect(res.status).toBe(500);
        expect((await res.json()).error).not.toMatch(/review email was sent/);
        expect(ReviewService.markInlineDelivered).toHaveBeenCalledWith('rr-1', expect.any(Date));
        expect(ReviewService.sendInlineEmailCopy).not.toHaveBeenCalled();
        expect(ReviewService.releaseInlineClaim).not.toHaveBeenCalled();
      });
    });

    test('canonical uncertainty retains the inline claim without sending the email copy', async () => {
      const ReviewService = require('../services/review-request');
      const uncertain = new Error('audit write failed');
      uncertain.providerOutcome = { sent: false, deliveryOutcome: 'uncertain' };
      sendCustomerMessage.mockRejectedValueOnce(uncertain);
      wireInlineRow();
      await withServer(async (baseUrl) => {
        const res = await send(baseUrl, { reviewRequestEmail: true });
        expect(res.status).toBe(500);
        expect(ReviewService.releaseInlineClaim).not.toHaveBeenCalled();
        expect(ReviewService.markInlineDelivered).not.toHaveBeenCalled();
        expect(ReviewService.sendInlineEmailCopy).not.toHaveBeenCalled();
      });
    });

    test('proven retryable non-delivery releases the inline claim', async () => {
      const ReviewService = require('../services/review-request');
      sendCustomerMessage.mockResolvedValueOnce({
        sent: false,
        blocked: false,
        deliveryOutcome: 'not_sent',
        retryable: true,
        code: 'PROVIDER_FAILURE',
      });
      wireInlineRow();
      await withServer(async (baseUrl) => {
        const res = await send(baseUrl, { reviewRequestEmail: true });
        expect(res.status).toBe(422);
        expect(ReviewService.releaseInlineClaim).toHaveBeenCalledWith('rr-1', expect.any(Date));
        expect(ReviewService.markInlineDelivered).not.toHaveBeenCalled();
      });
    });

    test('a real send whose delivery stamp throws twice retries delivery stamp and never emails', async () => {
      const ReviewService = require('../services/review-request');
      sendCustomerMessage.mockResolvedValue({ sent: true, blocked: false, providerMessageId: 'SM999' });
      ReviewService.markInlineDelivered.mockRejectedValue(new Error('db down'));
      wireInlineRow();
      await withServer(async (baseUrl) => {
        const res = await send(baseUrl, { reviewRequestEmail: true });
        expect(res.status).toBe(200);
        expect((await res.json()).reviewEmail).toBeUndefined();
        expect(ReviewService.markInlineDelivered).toHaveBeenCalledTimes(2);
        expect(ReviewService.sendInlineEmailCopy).not.toHaveBeenCalled();
      });
    });

    test('never emails when the text did not really send (claim released)', async () => {
      const ReviewService = require('../services/review-request');
      // A suppression sentinel is definitive non-delivery.
      sendCustomerMessage.mockResolvedValue({ sent: true, blocked: false, deliveryOutcome: 'not_sent', providerMessageId: 'owner-silence' });
      wireInlineRow();
      await withServer(async (baseUrl) => {
        const res = await send(baseUrl, { reviewRequestEmail: true });
        expect(res.status).toBe(200);
        expect((await res.json()).reviewEmail).toBeUndefined();
        expect(ReviewService.releaseInlineClaim).toHaveBeenCalledWith('rr-1', expect.any(Date));
        expect(ReviewService.sendInlineEmailCopy).not.toHaveBeenCalled();
      });
    });

    test('a Text-only send never emails', async () => {
      const ReviewService = require('../services/review-request');
      sendCustomerMessage.mockResolvedValue({ sent: true, blocked: false, providerMessageId: 'SM999' });
      wireInlineRow();
      await withServer(async (baseUrl) => {
        const res = await send(baseUrl, {});
        expect(res.status).toBe(200);
        expect((await res.json()).reviewEmail).toBeUndefined();
        expect(ReviewService.sendInlineEmailCopy).not.toHaveBeenCalled();
      });
    });
  });

  test.each([
    ['general auto-send', 'smsAutoSend'],
    ['gratitude-only', 'smsGratitudeReplies'],
  ])('the %s gate refuses a manual send while an autonomous reply is mid-send', async (_label, gate) => {
    mockGates[gate] = true;
    // An auto-send claim is in flight for this thread (it reserved under the
    // shared lock). The manual send must back off, not race its provider
    // window — both would reach the customer.
    hasActiveAutoSendClaim.mockResolvedValueOnce(true);

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/communications/sms`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer admin',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          to: '+15551234567',
          body: 'Replying by hand',
          messageType: 'manual',
        }),
      });

      expect(res.status).toBe(409);
      expect(sendCustomerMessage).not.toHaveBeenCalled();
    });
  });

  test.each([
    ['immediate', '/admin/communications/sms', {}],
    ['scheduled', '/admin/communications/schedule-sms', { scheduledFor: '2099-01-01T10:00', customerId: 'cust-A' }],
  ])('an outstanding gratitude claim still refuses a %s manual send after both gates are disabled', async (_label, path, extra) => {
    // Activated earlier, then the kill switch was flipped off while an
    // attempt was provider-uncertain: its retained claim must still fence.
    mockGates.gratitudeActivatedAt = new Date('2026-09-24T12:00:00Z');
    hasActiveAutoSendClaim.mockResolvedValueOnce(true);
    db.mockImplementation((table) => {
      const builder = makeUniversalBuilder();
      if (table === 'customers') builder.first.mockResolvedValue({ id: 'cust-A', phone: '+15551234567' });
      return builder;
    });

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}${path}`, {
        method: 'POST',
        headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
        body: JSON.stringify({ to: '+15551234567', body: 'Replying by hand', messageType: 'manual', ...extra }),
      });
      expect(res.status).toBe(409);
    });
    expect(hasActiveAutoSendClaim).toHaveBeenCalledTimes(1);
    expect(sendCustomerMessage).not.toHaveBeenCalled();
  });

  test('after activation, a gate-off immediate send publishes its reservation for a racing claim', async () => {
    mockGates.gratitudeActivatedAt = new Date('2026-09-24T12:00:00Z');
    db.mockImplementation(() => makeUniversalBuilder());
    sendCustomerMessage.mockResolvedValue({ sent: true, blocked: false, deliveryOutcome: 'accepted', providerMessageId: 'SM-after' });

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/communications/sms`, {
        method: 'POST',
        headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
        body: JSON.stringify({ to: '+15551234567', body: 'Replying by hand', messageType: 'manual' }),
      });
      expect(res.status).toBe(200);
    });
    expect(hasActiveAutoSendClaim).toHaveBeenCalledTimes(1);
    expect(suggestMode.createReplyHoldingReservation).toHaveBeenCalledTimes(1);
    expect(sendCustomerMessage).toHaveBeenCalledWith(expect.objectContaining({
      providerHandoffReservation: expect.anything(),
    }));
  });

  test('a never-activated dark lane does not consult autonomous claims', async () => {
    db.mockImplementation(() => makeUniversalBuilder());
    sendCustomerMessage.mockResolvedValue({ sent: true, blocked: false, providerMessageId: 'SM-dark' });

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/communications/sms`, {
        method: 'POST',
        headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
        body: JSON.stringify({ to: '+15551234567', body: 'Replying by hand', messageType: 'manual' }),
      });
      expect(res.status).toBe(200);
    });
    expect(hasActiveAutoSendClaim).not.toHaveBeenCalled();
  });

  test.each([
    ['refuses an active autonomous claim', true, 409],
    ['writes the scheduled reservation when no claim is active', false, 200],
  ])('the gratitude-only gate %s', async (_label, activeClaim, expectedStatus) => {
    mockGates.smsAutoSend = false;
    mockGates.smsGratitudeReplies = true;
    hasActiveAutoSendClaim.mockResolvedValueOnce(activeClaim);
    const scheduledRows = [];
    db.mockImplementation((table) => {
      const builder = makeUniversalBuilder();
      if (table === 'customers') {
        builder.first.mockResolvedValue({ id: 'cust-A', phone: '+15551234567' });
      }
      if (table === 'sms_log') {
        builder.insert.mockImplementation((row) => {
          scheduledRows.push(row);
          return builder;
        });
      }
      return builder;
    });

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/communications/schedule-sms`, {
        method: 'POST',
        headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          to: '+15551234567',
          body: 'Replying later by hand',
          messageType: 'manual',
          scheduledFor: '2099-01-01T10:00',
          customerId: 'cust-A',
        }),
      });

      expect(res.status).toBe(expectedStatus);
    });
    expect(hasActiveAutoSendClaim).toHaveBeenCalledWith(db, {
      threadLast10: '5551234567',
      customerId: 'cust-A',
    });
    expect(scheduledRows).toHaveLength(activeClaim ? 0 : 1);
    if (!activeClaim) expect(scheduledRows[0]).toMatchObject({ status: 'scheduled', customer_id: 'cust-A' });
  });

  test.each([
    ['returned', async () => sendCustomerMessage.mockResolvedValueOnce({ sent: false, deliveryOutcome: 'uncertain', code: 'PROVIDER_UNKNOWN' })],
    ['thrown', async () => sendCustomerMessage.mockRejectedValueOnce(Object.assign(new Error('provider unknown'), { providerOutcome: { sent: false, deliveryOutcome: 'uncertain' } }))],
  ])('a %s uncertain outcome keeps gate-off claimed suggestions linked for recovery', async (_kind, arrange) => {
    db.mockImplementation(() => makeUniversalBuilder());
    suggestMode.parkThreadSuggestions.mockResolvedValueOnce(['parked-1']);
    await arrange();

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/communications/sms`, {
        method: 'POST',
        headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
        body: JSON.stringify({ to: '+15551234567', body: 'Replying by hand' }),
      });

      expect(res.status).toBeGreaterThanOrEqual(400);
      expect(suggestMode.createReplyHoldingReservation).toHaveBeenCalledWith(db, expect.objectContaining({
        parkedDecisionIds: ['parked-1'],
      }));
      expect(suggestMode.settleReplyHoldingReservation).toHaveBeenCalledWith({ reservationId: '44444444-4444-4444-8444-444444444444', uncertain: true });
      expect(suggestMode.reopenScheduledSuggestions).not.toHaveBeenCalled();
    });
  });

  test('does not enter the provider when the durable uncertainty boundary cannot be armed', async () => {
    mockGates.smsAutoSend = true;
    db.mockImplementation(() => makeUniversalBuilder());
    suggestMode.settleReplyHoldingReservation.mockResolvedValueOnce(false);

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/communications/sms`, {
        method: 'POST',
        headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
        body: JSON.stringify({ to: '+15551234567', body: 'Replying by hand' }),
      });

      expect(res.status).toBe(503);
      expect(sendCustomerMessage).not.toHaveBeenCalled();
    });
  });

  test('a failed manual-reservation arm also releases a concurrently-held inline review claim and reservation (codex #4331/#4333 P1)', async () => {
    // An inline review link rides this send alongside OTHER pending
    // suggestions on the thread — parkedThreadIds.length > 0 means the
    // review seam reserves its OWN sms_log row rather than repurposing
    // manualReservationId, so manualReservationId is still armed and live
    // when the durable-uncertainty boundary below fails to record it.
    const ReviewService = require('../services/review-request');
    mockGates.smsAutoSend = true;
    suggestMode.parkThreadSuggestions.mockResolvedValueOnce(['parked-1']);
    suggestMode.settleReplyHoldingReservation.mockResolvedValueOnce(false);

    const smsLogDeletes = [];
    db.mockImplementation((table) => {
      const first = jest.fn();
      if (table === 'review_requests') {
        first.mockResolvedValue({
          id: 'rr-1', customer_id: 'cust-A', status: 'pending',
          sms_sent_at: null, triggered_by: 'auto_inline', token: 'tok-abc123',
        });
      } else if (table === 'customers') {
        first.mockResolvedValue({ id: 'cust-A', phone: '+15551234567' });
      }
      const builder = makeUniversalBuilder();
      builder.first = first;
      if (table === 'sms_log') {
        const realDel = builder.del;
        builder.del = jest.fn((...args) => { smsLogDeletes.push(true); return realDel(...args); });
      }
      return builder;
    });

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/communications/sms`, {
        method: 'POST',
        headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          to: '+15551234567',
          body: 'Review us: portal.wavespestcontrol.com/rate/tok-abc123',
          messageType: 'manual',
          reviewRequestId: 'rr-1',
        }),
      });

      expect(res.status).toBe(503);
      expect(sendCustomerMessage).not.toHaveBeenCalled();
      // The inline claim taken before this abort must be handed back — left
      // standing, it blocks a retry for the whole stale-claim window with no
      // provider call ever made.
      expect(ReviewService.releaseInlineClaim).toHaveBeenCalledWith('rr-1', expect.any(Date));
      // And the sms_log reservation armed alongside it must be deleted, not
      // left 'sending' to read as a recent ask for the next 72h.
      expect(smsLogDeletes.length).toBeGreaterThan(0);
    });
  });

  test('sender lookup failure stays retryable before reservation or provider entry', async () => {
    mockGates.smsGratitudeReplies = true;
    db.mockImplementation(() => makeUniversalBuilder());
    require('../services/twilio').deriveOutboundNumber.mockRejectedValueOnce(new Error('db down'));
    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/communications/sms`, {
        method: 'POST',
        headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
        body: JSON.stringify({ to: '+15551234567', body: 'Hi there' }),
      });
      expect(res.status).toBe(503);
      expect(await res.json()).toMatchObject({ retryable: true, code: 'PROVIDER_HANDOFF_PREPARATION_FAILED' });
      expect(sendCustomerMessage).not.toHaveBeenCalled();
      expect(db.transaction).not.toHaveBeenCalled();
    });
  });

  test.each([
    ['general auto-send', 'smsAutoSend'],
    ['gratitude-only', 'smsGratitudeReplies'],
  ])('a %s gate manual send without fromNumber reserves and still sends', async (_label, gate) => {
    // Regression: the reservation insert must resolve a non-null from_phone
    // without referencing an out-of-scope customer. With the gate on and no
    // fromNumber, it must NOT throw → 503; it should reserve and send.
    mockGates[gate] = true; // hasActiveAutoSendClaim default mock → false
    db.mockImplementation(() => makeUniversalBuilder());
    sendCustomerMessage.mockResolvedValue({ sent: true, blocked: false, providerMessageId: 'SM777' });

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/communications/sms`, {
        method: 'POST',
        headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
        body: JSON.stringify({ to: '+15551234567', body: 'Hi there' }), // no fromNumber
      });

      expect(res.status).toBe(200);
      expect(suggestMode.createReplyHoldingReservation).toHaveBeenCalledWith(db, expect.objectContaining({
        to: '+15551234567',
        body: 'Hi there',
      }));
      expect(sendCustomerMessage).toHaveBeenCalled();
      const sentInput = sendCustomerMessage.mock.calls[0][0];
      expect(require('../services/messaging/provider-handoff-reservation')
        .isProviderHandoffHandle(sentInput.providerHandoffReservation)).toBe(true);
      const expectedFromNumber = gate === 'smsGratitudeReplies'
        ? '+19413529161'
        : require('../config/twilio-numbers').getOutboundNumber();
      expect(sentInput.providerHandoffReservation.context).toMatchObject({
        fromNumber: expectedFromNumber, to: '+15551234567', body: 'Hi there', messageType: 'manual',
      });
      if (gate === 'smsGratitudeReplies') {
        expect(sentInput.metadata.fromNumber).toBe(expectedFromNumber);
      }
    });
  });

  test('bearer customer adoption re-derives and corrects the reserved and canonical sender', async () => {
    mockGates.smsAutoSend = true;
    mockGates.smsGratitudeReplies = true;
    const reservationUpdates = [];
    db.mockImplementation((table) => {
      const builder = makeUniversalBuilder();
      builder.update.mockImplementation((values) => {
        if (table === 'sms_log') reservationUpdates.push(values);
        return builder;
      });
      return builder;
    });
    const bearer = jest.spyOn(require('../services/composer-customer-links'), 'bearerLinkSendCheck')
      .mockResolvedValue({ ok: true, customerId: 'cust-A' });
    const derive = require('../services/twilio').deriveOutboundNumber;
    derive.mockResolvedValueOnce('+19413529161').mockResolvedValueOnce('+19413529999');
    sendCustomerMessage.mockResolvedValue({
      sent: true, blocked: false, deliveryOutcome: 'accepted', providerMessageId: `SM${'9'.repeat(32)}`,
    });
    try {
      await withServer(async (baseUrl) => {
        const response = await fetch(`${baseUrl}/admin/communications/sms`, {
          method: 'POST',
          headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
          body: JSON.stringify({ to: '+15551234567', body: 'Validated bearer send', messageType: 'manual' }),
        });
        expect(response.status).toBe(200);
      });
    } finally {
      bearer.mockRestore();
    }

    expect(derive).toHaveBeenNthCalledWith(1, { customerId: null });
    expect(derive).toHaveBeenNthCalledWith(2, { customerId: 'cust-A' });
    expect(reservationUpdates).toEqual(expect.arrayContaining([
      expect.objectContaining({ from_phone: '+19413529999', customer_id: 'cust-A' }),
    ]));
    const sentInput = sendCustomerMessage.mock.calls[0][0];
    expect(sentInput).toMatchObject({
      customerId: 'cust-A',
      metadata: expect.objectContaining({ fromNumber: '+19413529999' }),
      providerHandoffReservation: expect.objectContaining({
        context: expect.objectContaining({ fromNumber: '+19413529999' }),
      }),
    });
  });

  test('review-request customer adoption re-derives before its reservation and canonical handoff', async () => {
    mockGates.smsAutoSend = true;
    mockGates.smsGratitudeReplies = true;
    const reservationUpdates = [];
    db.mockImplementation((table) => {
      const builder = makeUniversalBuilder();
      if (table === 'review_requests') builder.first.mockResolvedValue({
        id: 'rr-1', customer_id: 'cust-A', status: 'pending', sms_sent_at: null,
        triggered_by: 'auto_inline', token: 'tok-abc123',
      });
      if (table === 'customers') builder.first.mockResolvedValue({ id: 'cust-A', phone: '+15551234567' });
      builder.update.mockImplementation((values) => {
        if (table === 'sms_log') reservationUpdates.push(values);
        return builder;
      });
      return builder;
    });
    const derive = require('../services/twilio').deriveOutboundNumber;
    derive.mockResolvedValueOnce('+19413529161').mockResolvedValueOnce('+19413529998');
    sendCustomerMessage.mockResolvedValue({
      sent: true, blocked: false, deliveryOutcome: 'accepted', providerMessageId: `SM${'8'.repeat(32)}`,
    });

    await withServer(async (baseUrl) => {
      const response = await fetch(`${baseUrl}/admin/communications/sms`, {
        method: 'POST',
        headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          to: '+15551234567', body: 'Review us: portal.wavespestcontrol.com/rate/tok-abc123',
          messageType: 'manual', reviewRequestId: 'rr-1',
        }),
      });
      expect(response.status).toBe(200);
    });

    expect(derive).toHaveBeenNthCalledWith(1, { customerId: null });
    expect(derive).toHaveBeenNthCalledWith(2, { customerId: 'cust-A' });
    expect(reservationUpdates).toEqual(expect.arrayContaining([
      expect.objectContaining({ from_phone: '+19413529998', customer_id: 'cust-A' }),
    ]));
    const sentInput = sendCustomerMessage.mock.calls[0][0];
    expect(sentInput).toMatchObject({
      customerId: 'cust-A',
      metadata: expect.objectContaining({ fromNumber: '+19413529998' }),
      providerHandoffReservation: expect.objectContaining({
        context: expect.objectContaining({ fromNumber: '+19413529998' }),
      }),
    });
  });

  test('gate-off bearer adoption preserves the legacy sender path', async () => {
    mockGates.smsGratitudeReplies = false;
    db.mockImplementation(() => makeUniversalBuilder());
    const bearer = jest.spyOn(require('../services/composer-customer-links'), 'bearerLinkSendCheck')
      .mockResolvedValue({ ok: true, customerId: 'cust-A' });
    sendCustomerMessage.mockResolvedValue({ sent: true, blocked: false, providerMessageId: 'SM-legacy' });
    try {
      await withServer(async (baseUrl) => {
        const response = await fetch(`${baseUrl}/admin/communications/sms`, {
          method: 'POST',
          headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
          body: JSON.stringify({ to: '+15551234567', body: 'Legacy bearer send', messageType: 'manual' }),
        });
        expect(response.status).toBe(200);
      });
    } finally {
      bearer.mockRestore();
    }
    expect(require('../services/twilio').deriveOutboundNumber).not.toHaveBeenCalled();
    expect(sendCustomerMessage).toHaveBeenCalledWith(expect.objectContaining({
      customerId: 'cust-A', providerHandoffReservation: null,
      metadata: expect.objectContaining({ fromNumber: undefined }),
    }));
  });

  test('GATE_HOME_LINE: a send with no picked line leaves on the staff sender (conversation > home line > main)', async () => {
    mockGates.smsGratitudeReplies = false;
    mockGates.homeLine = true;
    db.mockImplementation(() => makeUniversalBuilder());
    const bearer = jest.spyOn(require('../services/composer-customer-links'), 'bearerLinkSendCheck')
      .mockResolvedValue({ ok: true, customerId: 'cust-A' });
    const sender = jest.spyOn(require('../services/home-line'), 'staffTextSender')
      .mockResolvedValue({ fromNumber: '+19412972817', reason: 'home_line' });
    sendCustomerMessage.mockResolvedValue({ sent: true, blocked: false, providerMessageId: 'SM-home-line' });
    try {
      await withServer(async (baseUrl) => {
        const response = await fetch(`${baseUrl}/admin/communications/sms`, {
          method: 'POST',
          headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
          body: JSON.stringify({ to: '+15551234567', body: 'Home line send', messageType: 'manual' }),
        });
        expect(response.status).toBe(200);
      });
      expect(sender).toHaveBeenCalledWith({ phone: '+15551234567', customerId: 'cust-A' });
      expect(sendCustomerMessage).toHaveBeenCalledWith(expect.objectContaining({
        customerId: 'cust-A',
        metadata: expect.objectContaining({ fromNumber: '+19412972817' }),
      }));
    } finally {
      bearer.mockRestore();
      sender.mockRestore();
      delete mockGates.homeLine;
    }
  });

  test('GATE_HOME_LINE: a line the composer picked is never overridden', async () => {
    mockGates.smsGratitudeReplies = false;
    mockGates.homeLine = true;
    db.mockImplementation(() => makeUniversalBuilder());
    const sender = jest.spyOn(require('../services/home-line'), 'staffTextSender');
    sendCustomerMessage.mockResolvedValue({ sent: true, blocked: false, providerMessageId: 'SM-picked' });
    try {
      await withServer(async (baseUrl) => {
        const response = await fetch(`${baseUrl}/admin/communications/sms`, {
          method: 'POST',
          headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
          body: JSON.stringify({ to: '+15551234567', body: 'Picked line', messageType: 'manual', fromNumber: '+19412972606' }),
        });
        expect(response.status).toBe(200);
      });
      expect(sender).not.toHaveBeenCalled();
      expect(sendCustomerMessage).toHaveBeenCalledWith(expect.objectContaining({
        metadata: expect.objectContaining({ fromNumber: '+19412972606' }),
      }));
    } finally {
      sender.mockRestore();
      delete mockGates.homeLine;
    }
  });

  test('rejects an MMS whose media exceeds Twilio\'s 5MB total per-message cap', async () => {
    // Six sub-5MB images individually pass the per-file cap but blow the 5MB
    // aggregate Twilio enforces — guard before the send instead of bouncing.
    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/communications/sms`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer admin',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          to: '+15551234567',
          body: 'See attached',
          mediaAttachments: Array.from({ length: 6 }, (_, i) => photo(`${i}.jpg`, 1024 * 1024)),
          messageType: 'manual',
        }),
      });
      const body = await res.json();

      expect(res.status).toBe(413);
      expect(body.error).toMatch(/5MB per-message limit/);
      expect(sendCustomerMessage).not.toHaveBeenCalled();
    });
  });

  test('rejects raw mediaUrls without verified mediaAttachments (C2-02)', async () => {
    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/communications/sms`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer admin',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          to: '+15551234567',
          body: 'See attached',
          mediaUrls: ['https://attacker.example/payload.png'],
          messageType: 'manual',
        }),
      });
      expect(res.status).toBe(400);
      expect(sendCustomerMessage).not.toHaveBeenCalled();
    });
  });

  test('rejects mediaAttachments when HMAC verification fails (C2-02)', async () => {
    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/communications/sms`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer admin',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          to: '+15551234567',
          body: 'See attached',
          mediaAttachments: [{ key: 'sms-attachments/x.jpg', url: 'javascript:alert(1)', attachmentToken: 'bad' }],
          messageType: 'manual',
        }),
      });
      expect(res.status).toBe(400);
      expect(sendCustomerMessage).not.toHaveBeenCalled();
    });
  });

  test('allows an MMS whose media stays within the 5MB total cap', async () => {
    sendCustomerMessage.mockResolvedValue({ sent: true, blocked: false, providerMessageId: 'SM999' });

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/communications/sms`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer admin',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          to: '+15551234567',
          body: 'See attached',
          mediaAttachments: [
            photo('a.jpg', 2 * 1024 * 1024),
            photo('b.jpg', 2 * 1024 * 1024),
          ],
          messageType: 'manual',
        }),
      });

      expect(res.status).toBe(200);
      expect(sendCustomerMessage).toHaveBeenCalledWith(expect.objectContaining({
        metadata: expect.objectContaining({ allowMediaUrls: true, mediaUrls: ['https://cdn/sms-attachments/a.jpg', 'https://cdn/sms-attachments/b.jpg'] }),
      }));
    });
  });

  test('bounds the SMS log by default and returns pagination metadata', async () => {
    const builder = makeQueryBuilder([smsMessageRow({
      body: 'Thanks!',
      metadata: { courtesyOnly: true, privateClassifierDetail: 'not-for-client' },
      response_metadata: { spam_verdict: { enforced: true, privateScore: 0.99 } },
      response_message_type: 'opt_out',
      response_status: 'received',
    })]);
    db.mockReturnValue(builder);

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/communications/log`, {
        headers: { Authorization: 'Bearer admin' },
      });
      const body = await res.json();

      expect(res.status).toBe(200);
      expect(body.messages).toHaveLength(1);
      expect(body.messages[0]).toMatchObject({
        courtesyOnly: true, spamEnforced: true,
        responseMessageType: 'opt_out', responseStatus: 'received',
        responseIsAnswer: false,
      });
      expect(body.messages[0]).not.toHaveProperty('metadata');
      expect(body.messages[0]).not.toHaveProperty('responseNeedsResponse');
      // An inbound text carries the like fields, empty here.
      expect(body.messages[0]).toMatchObject({ officeLike: null, customerReaction: null });
      expect(body).toMatchObject({
        page: 1,
        limit: 500,
        hasMore: false,
        nextPage: null,
      });
      expect(builder.calls.limit).toEqual([501]);
      expect(builder.calls.offset).toEqual([0]);
    });
  });

  test('a historical linked row with a changed customer phone produces a send-safe phone-only payload', async () => {
    const originalPhone = '+15551234567';
    const builder = makeQueryBuilder([smsMessageRow({
      customer_id: 'customer-1',
      customer_phone: '+15557654321',
      contact_phone: '+15557654321',
      effective_contact_phone: originalPhone,
      effective_our_endpoint_id: '+19413187612',
    })]);
    db.mockReturnValue(builder);
    sendCustomerMessage.mockResolvedValue({
      sent: true, blocked: false, providerMessageId: 'SM1234567890abcdef1234567890abcdef',
    });

    await withServer(async (baseUrl) => {
      const logRes = await fetch(`${baseUrl}/admin/communications/log`, {
        headers: { Authorization: 'Bearer admin' },
      });
      const recipient = (await logRes.json()).messages[0];
      expect(recipient).toMatchObject({
        customerId: null,
        customerName: 'Ada Lovelace',
        from: originalPhone,
      });

      // Reuse the exact recipient fields a Text back action receives. With no
      // stale customer id, the send stays on the phone-only validation path.
      db.mockReset();
      const sendRes = await fetch(`${baseUrl}/admin/communications/sms`, {
        method: 'POST',
        headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          to: recipient.from,
          customerId: recipient.customerId,
          body: 'We can help with the original address.',
          messageType: 'manual',
        }),
      });
      expect(sendRes.status).toBe(200);
      expect(sendCustomerMessage).toHaveBeenCalledWith(expect.objectContaining({
        to: originalPhone,
        customerId: undefined,
        audience: 'lead',
        identityTrustLevel: 'phone_provided_unverified',
      }));
    });
  });

  test('keeps an acknowledgment actionable when it answers the prior outbound question', async () => {
    const builder = makeQueryBuilder([smsMessageRow({
      body: 'Okay',
      metadata: {},
      response_prior_outbound_body: 'Does 9am work?',
    })]);
    db.mockReturnValue(builder);

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/communications/log`, {
        headers: { Authorization: 'Bearer admin' },
      });
      const body = await res.json();
      expect(res.status).toBe(200);
      expect(body.messages[0].courtesyOnly).toBe(false);
    });
  });

  test('serializes exact audit-linked proactive sends as non-answers', async () => {
    const builder = makeQueryBuilder([smsMessageRow({
      direction: 'outbound',
      message_type: 'ai_approved',
      status: 'sent',
      response_message_type: 'ai_approved',
      response_status: 'sent',
      response_is_click_followup: true,
      response_audit_metadata: { draft_id: 'private-draft-id' },
    })]);
    db.mockReturnValue(builder);
    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/communications/log`, { headers: { Authorization: 'Bearer admin' } });
      const body = await res.json();
      expect(body.messages[0]).toMatchObject({
        responseMessageType: 'ai_approved', responseStatus: 'sent', responseIsAnswer: false,
      });
      expect(body.messages[0]).not.toHaveProperty('metadata');
      expect(body.messages[0]).not.toHaveProperty('responseAuditMetadata');
    });
  });

  test.each([
    ['+449415550103', ['449415550103']],
    ['+19415550103', ['19415550103', '9415550103']],
    ['(941) 555-0103', ['19415550103', '9415550103']],
  ])('matches the full contact identity for %s', async (phone, expectedDigits) => {
    const builder = makeQueryBuilder([]);
    db.mockReturnValue(builder);
    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/communications/log?phone=${encodeURIComponent(phone)}`, { headers: { Authorization: 'Bearer admin' } });
      expect(res.status).toBe(200);
      expect(builder.whereRaw).toHaveBeenCalledWith(expect.not.stringContaining('RIGHT('), [expectedDigits]);
    });
  });

  test('bounds searched SMS log results when no limit is supplied', async () => {
    const builder = makeQueryBuilder([smsMessageRow()]);
    db.mockReturnValue(builder);

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/communications/log?search=Ada`, {
        headers: { Authorization: 'Bearer admin' },
      });
      const body = await res.json();

      expect(res.status).toBe(200);
      expect(body.messages).toHaveLength(1);
      expect(body.limit).toBe(500);
      expect(builder.calls.limit).toEqual([501]);
      expect(builder.calls.offset).toEqual([0]);
    });
  });

  test('filters the SMS log to exact pending candidate ids', async () => {
    const builder = makeQueryBuilder([smsMessageRow({
      id: 'pending-message',
      created_at: new Date('2026-05-20T12:03:00Z'),
      response_created_at: new Date('2026-05-20T12:01:00Z'),
    })]);
    db.mockReturnValue(builder);
    db.raw.mockImplementation(async (sql) => (
      typeof sql === 'string' && sql.includes('WITH canonical_inbound_raw AS MATERIALIZED')
        ? { rows: [{
          id: 'pending-message', source: 'canonical',
          peer: '9415550100', endpoint: '9415550190',
          message_body: 'Can you confirm the visit?', metadata: {}, media: [],
        }] }
        : { rows: [] }
    ));

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/communications/log?needsResponse=true`, {
        headers: { Authorization: 'Bearer admin' },
      });
      expect(res.status).toBe(200);
      expect(builder.whereRaw).toHaveBeenCalledWith(expect.stringContaining('= ANY (?::text[])'), [['9415550100']]);
      expect(builder.orderByRaw).toHaveBeenCalledWith(expect.stringContaining('messages.id = ANY'), [['pending-message']]);
      const body = await res.json();
      expect(body.messages.map((message) => message.id)).toEqual(['pending-message']);
      expect(body.messages[0]).toMatchObject({
        responseNeedsResponse: true,
        createdAt: '2026-05-20T12:03:00.000Z',
        responseCreatedAt: '2026-05-20T12:01:00.000Z',
      });
    });
  });

  test.each([['', ['9415550100', '9415550101']], ['&excludeHandled=true', ['9415550101']]])(
    'only the office phone filter drops Done before paging (%s)', async (flag, peers) => {
      const builder = makeQueryBuilder([smsMessageRow({ id: 'b' }), smsMessageRow({ id: 'older' })]);
      db.mockReturnValue(builder);
      const question = { source: 'canonical', message_body: 'Please call me?', created_at: new Date('2026-12-17T15:00:00Z') };
      db.raw.mockImplementation(async (sql) => (
        typeof sql === 'string' && sql.includes('WITH canonical_inbound_raw AS MATERIALIZED')
          ? { rows: [
            { ...question, id: 'a', peer: '9415550100', inbox_handled_at: question.created_at },
            { ...question, id: 'b', peer: '9415550101' },
          ] } : { rows: [] }
      ));
      await withServer(async (baseUrl) => {
        const res = await fetch(`${baseUrl}/admin/communications/log?needsResponse=true&limit=1${flag}`, {
          headers: { Authorization: 'Bearer admin' },
        });
        expect(res.status).toBe(200);
        const body = await res.json();
        if (flag) expect(body).toMatchObject({ replyVersion: expect.any(String), replyNextId: 'older' });
        else {
          expect(body).not.toHaveProperty('replyVersion');
          expect(body).not.toHaveProperty('replyNextId');
        }
        expect(builder.whereRaw).toHaveBeenCalledWith(expect.stringContaining('= ANY (?::text[])'), [peers]);
      });
    },
  );

  test('searches pending conversations while retaining the pending row and scoped history', async () => {
    const builder = makeQueryBuilder([
      smsMessageRow({ id: 'pending-message', body: 'Can you confirm the visit?' }),
      smsMessageRow({ id: 'older-match', direction: 'outbound', body: 'Earlier estimate details' }),
    ]);
    db.mockReturnValue(builder);
    db.raw.mockImplementation(async (sql) => (
      typeof sql === 'string' && sql.includes('WITH canonical_inbound_raw AS MATERIALIZED')
        ? { rows: [{
          id: 'pending-message', source: 'canonical',
          peer: '9415550100', endpoint: '9415550190',
          message_body: 'Can you confirm the visit?', metadata: {}, media: [],
        }] }
        : { rows: [] }
    ));

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/communications/log?needsResponse=true&search=estimate`, {
        headers: { Authorization: 'Bearer admin' },
      });
      const body = await res.json();
      const conversationSearch = builder.clone.mock.results[0].value;

      expect(res.status).toBe(200);
      expect(conversationSearch.orWhereRaw).toHaveBeenCalledWith(
        expect.stringContaining('messages.body'),
        ['%estimate%'],
      );
      expect(builder.whereIn).toHaveBeenCalledWith(expect.anything(), conversationSearch);
      expect(body.messages.map((message) => message.id)).toEqual(['pending-message', 'older-match']);
      expect(body.messages.map((message) => message.responseNeedsResponse)).toEqual([true, false]);
    });
  });

  test('rejects an invalid needs-response filter', async () => {
    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/communications/log?needsResponse=yes`, {
        headers: { Authorization: 'Bearer admin' },
      });
      expect(res.status).toBe(400);
    });
  });

  test('keeps explicit SMS log pagination available for callers that request it', async () => {
    const builder = makeQueryBuilder([
      smsMessageRow({ id: 'message-1' }),
      smsMessageRow({ id: 'message-2' }),
      smsMessageRow({ id: 'message-3' }),
    ]);
    db.mockReturnValue(builder);

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/communications/log?limit=2&page=3`, {
        headers: { Authorization: 'Bearer admin' },
      });
      const body = await res.json();

      expect(res.status).toBe(200);
      expect(body.messages.map((m) => m.id)).toEqual(['message-1', 'message-2']);
      expect(body).toMatchObject({
        page: 3,
        limit: 2,
        hasMore: true,
        nextPage: 4,
      });
      expect(builder.calls.limit).toEqual([3]);
      expect(builder.calls.offset).toEqual([4]);
    });
  });

  test('resolves unknown SMS log rows from a unique matching customer phone', async () => {
    const messagesBuilder = makeQueryBuilder([
      smsMessageRow({
        customer_id: null,
        first_name: null,
        last_name: null,
        customer_phone: null,
        contact_phone: '+15551234567',
      }),
    ]);
    const customersBuilder = makeQueryBuilder([
      {
        id: 'customer-1',
        first_name: 'Ada',
        last_name: 'Lovelace',
        phone: '(555) 123-4567',
      },
    ]);

    db.mockImplementation((table) => {
      if (table === 'messages') return messagesBuilder;
      if (table === 'customers') return customersBuilder;
      return makeQueryBuilder([]);
    });

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/communications/log`, {
        headers: { Authorization: 'Bearer admin' },
      });
      const body = await res.json();

      expect(res.status).toBe(200);
      expect(body.messages[0]).toMatchObject({
        customerId: 'customer-1',
        customerName: 'Ada Lovelace',
        from: '+15551234567',
      });
    });
  });

  test('CSV export escaping neutralizes spreadsheet formulas', () => {
    const { csvEscape } = communicationsRouter._internals;

    expect(csvEscape('=IMPORTXML("https://example.com")')).toBe('"\'=IMPORTXML(""https://example.com"")"');
    expect(csvEscape('+SUM(1,1)')).toBe("\"'+SUM(1,1)\"");
    expect(csvEscape('-10')).toBe("'-10");
    expect(csvEscape('@cmd')).toBe("'@cmd");
    expect(csvEscape('\t=HYPERLINK("https://example.com")')).toBe('"\'\t=HYPERLINK(""https://example.com"")"');
    expect(csvEscape('\r=cmd')).toBe('"\'\r=cmd"');
    expect(csvEscape('   @cmd')).toBe("'   @cmd");
    expect(csvEscape('plain')).toBe('plain');
  });
});

describe('Communications review ask serialization', () => {
  const history = require('../services/review-ask-history');
  const locks = require('../utils/cron-lock');
  const reviews = require('../services/review-request');
  const held = new Set();
  let bearerSpy;
  beforeEach(() => {
    jest.clearAllMocks();
    held.clear();
    require('../services/short-url').existingShortUrlFor.mockReset().mockResolvedValue(null);
    mockGates.smsAutoSend = false;
    mockGates.smsGratitudeReplies = false;
    history.lastDeliveredAskAt.mockReset().mockResolvedValue(null);
    history.lastManualAskAt.mockReset().mockResolvedValue(null);
    history.lastUnresolvedAskAt.mockReset().mockResolvedValue(null);
    locks.runExclusive.mockReset().mockImplementation(async (key, callback) => {
      if (held.has(key)) return { skipped: true, reason: 'lease_held' };
      held.add(key);
      try { return await callback(); } finally { held.delete(key); }
    });
    for (const method of ['inlineClaimStillHeld', 'claimInlineForSend']) reviews[method].mockReset().mockResolvedValue(true);
    reviews.reviewSmsAllowedNow.mockReset().mockResolvedValue({ allowed: true });
    reviews.checkUnscheduledAskGates.mockReset().mockResolvedValue({ allowed: true });
    reviews.markInlineDelivered.mockReset().mockResolvedValue(undefined);
    reviews.sendInlineEmailCopy.mockReset().mockResolvedValue({ sent: true });
    reviews.releaseInlineClaim.mockReset().mockResolvedValue(undefined);
    sendCustomerMessage.mockReset().mockResolvedValue({ sent: true, providerMessageId: 'SM-test' });
    suggestMode.parkThreadSuggestions.mockReset().mockResolvedValue([]);
    suggestMode.createReplyHoldingReservation.mockReset().mockResolvedValue('44444444-4444-4444-8444-444444444444');
    suggestMode.settleReplyHoldingReservation.mockReset().mockResolvedValue(true);
    suggestMode.reopenScheduledSuggestions.mockReset().mockResolvedValue(0);
    suggestMode.ignoreParkedSuggestions.mockReset().mockResolvedValue(0);
    bearerSpy = jest.spyOn(require('../services/composer-customer-links'), 'bearerLinkSendCheck').mockResolvedValue({ ok: true });
    db.mockImplementation(table => {
      const builder = makeUniversalBuilder();
      if (table === 'customers') builder.first.mockResolvedValue({ id: 'cust-A', phone: '+15551234567' });
      if (table === 'review_requests') builder.first.mockResolvedValue({ id: 'rr-1', customer_id: 'cust-A', status: 'pending', sms_sent_at: null, triggered_by: 'auto_inline', token: 'tok-abc123' });
      return builder;
    });
  });
  afterEach(() => { bearerSpy?.mockRestore(); locks.runExclusive.mockImplementation(async (_key, callback) => callback()); });
  const send = (baseUrl, overrides = {}) => fetch(`${baseUrl}/admin/communications/sms`, {
    method: 'POST', headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
    body: JSON.stringify({ to: '+15551234567', customerId: 'cust-A', messageType: 'manual', body: 'Please review us: https://g.page/r/example/review', ...overrides }),
  });
  const inline = { reviewRequestId: 'rr-1', body: 'Review us: portal.wavespestcontrol.com/rate/tok-abc123' };

  const wireReservationLedger = () => {
    let reservations = [];
    db.mockImplementation(table => {
      const b = makeUniversalBuilder();
      if (table === 'customers') b.first.mockResolvedValue({ id: 'cust-A', phone: '+15551234567' });
      if (table === 'review_requests') b.first.mockResolvedValue({ id: 'rr-1', customer_id: 'cust-A', status: 'pending', sms_sent_at: null, triggered_by: 'auto_inline', token: 'tok-abc123' });
      if (table === 'sms_log') {
        let selected;
        b.where.mockImplementation(predicate => {
          selected = reservations.find(row => Object.entries(predicate).every(([key, value]) => row[key] === value));
          return b;
        });
        b.insert.mockImplementation(values => {
          selected = {
            ...values,
            metadata: typeof values.metadata === 'string' ? JSON.parse(values.metadata) : values.metadata,
            id: `00000000-0000-4000-8000-${String(reservations.length + 1).padStart(12, '0')}`,
          };
          reservations.push(selected);
          b.returning.mockResolvedValue([{ id: selected.id }]);
          return b;
        });
        b.update.mockImplementation(values => {
          if (selected) {
            Object.assign(selected, values, {
              metadata: typeof values.metadata === 'string' ? JSON.parse(values.metadata) : (values.metadata || selected.metadata),
            });
            b.returning.mockResolvedValue([{ id: selected.id }]);
          } else {
            b.returning.mockResolvedValue([]);
          }
          return b;
        });
        b.del.mockImplementation(async () => {
          reservations = reservations.filter(row => row !== selected);
          return selected ? 1 : 0;
        });
      }
      return b;
    });
    suggestMode.createReplyHoldingReservation.mockImplementation(async (dbh, {
      to, customerId, fromNumber, body, adminUserId, agentDecisionId, parkedDecisionIds = [],
    }) => {
      const [row] = await dbh('sms_log').insert({
        customer_id: customerId,
        direction: 'outbound',
        from_phone: fromNumber,
        to_phone: to,
        message_body: body,
        status: 'sending',
        message_type: 'manual',
        admin_user_id: adminUserId,
        metadata: JSON.stringify({
          manual_send_reservation: true,
          ...(agentDecisionId ? { agent_decision_id: agentDecisionId } : {}),
          ...(parkedDecisionIds.length ? { parked_decision_ids: parkedDecisionIds } : {}),
        }),
      }).returning('id');
      return row?.id || null;
    });
    suggestMode.settleReplyHoldingReservation.mockImplementation(async ({ reservationId, uncertain, acceptedResult } = {}) => {
      const row = reservations.find(reservation => reservation.id === reservationId);
      if (!row) return false;
      if (acceptedResult) {
        row.status = 'sent';
        row.twilio_sid = acceptedResult.providerMessageId || null;
        row.metadata.provider_outcome = 'accepted';
      } else if (uncertain) {
        row.metadata.provider_outcome_uncertain = true;
      } else {
        reservations = reservations.filter(reservation => reservation !== row);
      }
      return true;
    });
    return () => reservations;
  };

  test('a claimed-link ask reserves sms_log evidence before the review-send lock ever releases — no gap where a racer sees nothing (Codex #4331 P2)', async () => {
    // admin-communications.js claims the inline link and reserves sms_log
    // evidence under ONE lock hold, then dispatchReviewAsk re-acquires the
    // SAME per-customer lock for its own spacing check + the actual send —
    // two separate acquisitions of 'review-send:cust-A'. Before the fix, the
    // reservation was created only inside the SECOND hold, leaving a real
    // unlocked gap between the two where a concurrent scheduled/shared send
    // for this customer would see neither a stamped delivery nor a
    // reservation. Assert the reservation already exists the moment the
    // SECOND acquisition begins.
    const reservations = wireReservationLedger();
    let acquisitions = 0;
    let reservationVisibleBeforeSecondAcquire = null;
    locks.runExclusive.mockReset().mockImplementation(async (key, callback) => {
      if (key === 'review-send:cust-A') {
        acquisitions += 1;
        if (acquisitions === 2) {
          reservationVisibleBeforeSecondAcquire = reservations().some(row => row.customer_id === 'cust-A'
            && row.status === 'sending' && row.metadata?.review_ask_reservation === true);
        }
      }
      if (held.has(key)) return { skipped: true, reason: 'lease_held' };
      held.add(key);
      try { return await callback(); } finally { held.delete(key); }
    });

    await withServer(async baseUrl => {
      const response = await send(baseUrl, inline);
      expect(response.status).toBe(200);
    });
    expect(acquisitions).toBe(2);
    expect(reservationVisibleBeforeSecondAcquire).toBe(true);
  });

  test('the lock-held reservation is correlated by review_request_id, so a crash before sendAndSettle leaves no unfindable orphan (codex #4333 P1)', async () => {
    const reservations = wireReservationLedger();
    await withServer(async baseUrl => {
      const response = await send(baseUrl, inline);
      expect(response.status).toBe(200);
    });
    const reservation = reservations().find(row => row.customer_id === 'cust-A' && row.metadata?.review_ask_reservation === true);
    expect(reservation).toBeTruthy();
    expect(reservation.metadata.review_request_id).toBe('rr-1');
    expect(reservation.metadata.manual_send_reservation).toBe(true);
  });

  test('a claimed-link ask inside the 72-hour window is not refused: staff composer sends skip spacing and keep their reservation', async () => {
    const reservations = wireReservationLedger();
    history.lastManualAskAt.mockResolvedValue(new Date());
    history.lastDeliveredAskAt.mockResolvedValue(new Date());
    await withServer(async baseUrl => {
      expect((await send(baseUrl, inline)).status).toBe(200);
    });
    expect(sendCustomerMessage).toHaveBeenCalledTimes(1);
    expect(history.lastManualAskAt).not.toHaveBeenCalled();
    expect(reservations().some(row => row.metadata?.review_ask_reservation === true)).toBe(true);
  });

  test('bare staff ask holds the lock through delivery; overlapping cadence and staff asks cannot dispatch', async () => {
    let entered, release;
    const providerEntered = new Promise(resolve => { entered = resolve; });
    const providerRelease = new Promise(resolve => { release = resolve; });
    sendCustomerMessage.mockImplementationOnce(async () => {
      expect(held.has('review-send:cust-A')).toBe(true);
      entered();
      await providerRelease;
      history.lastManualAskAt.mockResolvedValue(new Date());
      return { sent: true, providerMessageId: 'SM-test' };
    });
    await withServer(async baseUrl => {
      const first = send(baseUrl);
      try {
        await providerEntered;
        const cadenceProvider = jest.fn();
        expect(await locks.runExclusive('review-send:cust-A', cadenceProvider)).toMatchObject({ skipped: true });
        expect(cadenceProvider).not.toHaveBeenCalled();
        const second = await send(baseUrl);
        expect(second.status).toBe(409);
        expect((await second.json()).code).toBe('REVIEW_SEND_BUSY');
      } finally { release(); }
      expect((await first).status).toBe(200);
      const afterDelivery = await send(baseUrl);
      expect(afterDelivery.status).toBe(409);
      expect((await afterDelivery.json()).code).toBe('REVIEW_ASK_SPACING');
      expect(sendCustomerMessage).toHaveBeenCalledTimes(1);
    });
  });
  test.each(['accepted', 'accepted throw', 'stamp failure', 'tracked stamp failure', 'tracked accepted throw'])('ask retains durable spacing when accepted evidence cannot settle: %s', async mode => {
    const tracked = mode.startsWith('tracked');
    if (tracked) {
      require('../services/short-url').existingShortUrlFor.mockResolvedValue('https://wavespest.co/l/abc123');
      reviews.markInlineDelivered.mockRejectedValue(new Error('delivery stamp unavailable'));
      expect(jest.requireActual('../services/review-ask-history').looksLikeReviewAsk('wavespest.co/l/abc123')).toBe(false);
    }
    let reserved = false;
    const deleted = jest.fn();
    db.mockImplementation(table => {
      const b = makeUniversalBuilder();
      if (table === 'customers') b.first.mockResolvedValue({ id: 'cust-A', phone: '+15551234567' });
      if (table === 'review_requests') b.first.mockResolvedValue({ id: 'rr-1', customer_id: 'cust-A', status: 'pending', sms_sent_at: null, triggered_by: 'auto_inline', token: 'tok-abc123' });
      if (table === 'sms_log') {
        // The FIRST first() call is reserveForRequest's own idempotent lookup
        // (codex #4333 P1) — nothing exists yet, so it inserts. Every SUBSEQUENT
        // call is the post-send twilio_sid correlation this test models.
        if (tracked) b.first.mockResolvedValueOnce(null).mockResolvedValue({ id: 'provider-log' });
        b.insert.mockImplementation(values => {
          expect(held.has('review-send:cust-A')).toBe(true);
          expect(JSON.parse(values.metadata).review_ask_reservation).toBe(true);
          reserved = true;
          return b;
        });
        b.update.mockImplementation(() => {
          expect(held.has('review-send:cust-A')).toBe(true);
          if (mode === 'stamp failure') throw new Error('stamp unavailable');
          return b;
        });
        b.del.mockImplementation(async () => { deleted(); reserved = false; return 1; });
      }
      return b;
    });
    // The claimed-link seam now reserves BEFORE dispatchReviewAsk's own
    // spacing check runs, and passes excludeReservationId so this same
    // attempt's own row (the default builder always returns id '44444444-4444-4444-8444-444444444444')
    // doesn't self-block it — a later request (no exclude, or a different
    // id) still sees it as durable spacing evidence.
    history.lastManualAskAt.mockImplementation(async (_customerId, opts = {}) =>
      (reserved && opts.excludeReservationId !== '44444444-4444-4444-8444-444444444444') ? new Date() : null);
    sendCustomerMessage.mockImplementation(async () => {
      expect(reserved).toBe(true);
      if (mode.includes('throw')) throw Object.assign(new Error('audit unavailable'), { providerOutcome: { sent: true, providerMessageId: 'SM-accepted' } });
      return { sent: true, providerMessageId: 'SM-accepted' };
    });
    await withServer(async baseUrl => {
      expect((await send(baseUrl, tracked ? { reviewRequestId: 'rr-1', body: 'wavespest.co/l/abc123' } : {})).status).toBe(mode.includes('throw') ? 500 : 200);
      expect(reserved).toBe(true);
      expect(deleted).not.toHaveBeenCalled();
      const retry = await send(baseUrl);
      expect(retry.status).toBe(409);
      expect((await retry.json()).code).toBe('REVIEW_ASK_SPACING');
      expect(sendCustomerMessage).toHaveBeenCalledTimes(1);
    });
  });

  test.each(['gate-blocked', 'template-disabled', 'owner-silence'])('suppressed staff asks release their reservation: %s', async providerMessageId => {
    const deleted = jest.fn(async () => 1);
    const stamped = jest.fn();
    db.mockImplementation(table => {
      const b = makeUniversalBuilder();
      if (table === 'customers') b.first.mockResolvedValue({ id: 'cust-A', phone: '+15551234567' });
      if (table === 'sms_log') { b.del = deleted; b.update = stamped; }
      return b;
    });
    sendCustomerMessage.mockResolvedValue({ sent: true, providerMessageId, deliveryOutcome: 'not_sent' });
    await withServer(async baseUrl => {
      await send(baseUrl);
      expect(deleted).toHaveBeenCalledTimes(1);
      expect(stamped).not.toHaveBeenCalled();
    });
  });

  test.each(['bare', 'tracked', 'tracked inferred'].flatMap(kind => [false, true].flatMap(auditThrows => [
    ['timeout', new Error('socket timeout'), true],
    ['reset', Object.assign(new Error('connection reset'), { code: 'ECONNRESET' }), true],
    ['server error', Object.assign(new Error('server failed'), { status: 503 }), true],
    ['refusal', { success: false, preSendBlocked: true, code: 'QUIET_HOURS_HOLD' }, false],
    ['suppression', { success: true, suppressed: true, sid: 'owner-sms-disabled' }, false],
  ].map(([label, providerResult, retained]) => ({ kind, auditThrows, label, providerResult, retained })))))
  ('$kind $label retains only uncertain delivery (audit throw: $auditThrows)', async ({ kind, auditThrows, providerResult, retained }) => {
    mockGates.smsAutoSend = kind === 'tracked inferred';
    const reservations = wireReservationLedger();
    // excludeReservationId: the claimed-link seam reserves before
    // dispatchReviewAsk's own spacing check now, so this attempt's own row
    // must not self-block it (kind !== 'bare' routes through that seam).
    history.lastManualAskAt.mockImplementation(async (customerId, opts = {}) => reservations().some(row =>
      row.customer_id === customerId && row.metadata.review_ask_reservation
      && row.id !== opts.excludeReservationId) ? new Date() : null);
    // Exercise the actual adapter's classification, including its thrown-error
    // path. The wrapper's post-provider audit failure preserves this outcome.
    require('../services/twilio').sendSMS = jest.fn(async () => {
      if (providerResult instanceof Error) throw providerResult;
      return providerResult;
    });
    sendCustomerMessage.mockImplementationOnce(async input => {
      const outcome = await jest.requireActual('../services/messaging/providers/twilio-sms').sendViaTwilio(input);
      if (auditThrows) throw Object.assign(new Error('audit failed'), { providerOutcome: outcome });
      return outcome;
    });
    await withServer(async baseUrl => {
      await send(baseUrl, kind !== 'bare' ? { ...inline, reviewRequestEmail: true,
        ...(kind === 'tracked inferred' ? { customerId: null } : {}) } : {});
      expect(reservations().some(row => row.metadata.review_ask_reservation)).toBe(retained);
      expect(reviews.markInlineDelivered).not.toHaveBeenCalled();
      expect(reviews.sendInlineEmailCopy).not.toHaveBeenCalled();
      if (kind !== 'bare') {
        if (retained) expect(reviews.releaseInlineClaim).not.toHaveBeenCalled();
        else expect(reviews.releaseInlineClaim).toHaveBeenCalled();
      }
      const retry = await send(baseUrl);
      expect(retry.status).toBe(retained ? 409 : 200);
      expect(sendCustomerMessage).toHaveBeenCalledTimes(retained ? 1 : 2);
    });
  });

  test.each([
    ['uncertain', { sent: false, deliveryOutcome: 'uncertain', code: 'PROVIDER_UNKNOWN' }, true],
    ['known not_sent', { sent: false, deliveryOutcome: 'not_sent', code: 'PROVIDER_FAILURE' }, false],
    ['accepted with review-stamp failure', { sent: true, deliveryOutcome: 'accepted', providerMessageId: 'SM-accepted' }, true],
  ])('a review ask with a parked suggestion keeps independent reservation lifecycles: %s', async (mode, providerResult, reviewRetained) => {
    const reservations = wireReservationLedger();
    suggestMode.parkThreadSuggestions.mockResolvedValueOnce(['parked-1']);
    suggestMode.ignoreParkedSuggestions.mockResolvedValueOnce(1);
    sendCustomerMessage.mockImplementationOnce(async () => {
      const reviewRow = reservations().find(row => row.metadata.review_ask_reservation);
      const replyRow = reservations().find(row => row.metadata.parked_decision_ids?.includes('parked-1'));
      expect(reviewRow).toBeDefined();
      expect(replyRow).toBeDefined();
      expect(reviewRow.id).not.toBe(replyRow.id);
      return providerResult;
    });
    if (mode === 'accepted with review-stamp failure') {
      reviews.markInlineDelivered.mockRejectedValue(new Error('review stamp unavailable'));
    }

    await withServer(async baseUrl => {
      const response = await send(baseUrl, inline);
      expect(response.status).toBe(mode === 'accepted with review-stamp failure' ? 200 : 422);

      const reviewRows = reservations().filter(row => row.metadata.review_ask_reservation);
      const replyRows = reservations().filter(row => row.metadata.parked_decision_ids?.includes('parked-1'));
      expect(reviewRows).toHaveLength(reviewRetained ? 1 : 0);
      expect(replyRows).toHaveLength(mode === 'uncertain' ? 1 : 0);
      if (reviewRetained) expect(reviewRows[0].metadata.parked_decision_ids).toBeUndefined();
      if (mode === 'uncertain') {
        expect(replyRows[0].metadata).toMatchObject({
          manual_send_reservation: true,
          provider_outcome_uncertain: true,
          parked_decision_ids: ['parked-1'],
        });
        expect(suggestMode.reopenScheduledSuggestions).not.toHaveBeenCalled();
      } else if (mode === 'known not_sent') {
        expect(suggestMode.reopenScheduledSuggestions).toHaveBeenCalledWith(expect.objectContaining({
          decisionIds: [null, 'parked-1'],
        }));
      } else {
        expect(reviewRows[0]).toMatchObject({ status: 'sending', metadata: { review_ask_reservation: true } });
        expect(reviews.markInlineDelivered).toHaveBeenCalledTimes(2);
        expect(suggestMode.ignoreParkedSuggestions).toHaveBeenCalledWith(expect.objectContaining({
          decisionIds: ['parked-1'],
        }));
        expect(suggestMode.settleReplyHoldingReservation).toHaveBeenCalledWith(expect.objectContaining({
          acceptedResult: providerResult,
        }));
      }
    });
  });

  test('a failed pre-send reservation prevents the provider call', async () => {
    db.mockImplementation(table => {
      const b = makeUniversalBuilder();
      if (table === 'customers') b.first.mockResolvedValue({ id: 'cust-A', phone: '+15551234567' });
      if (table === 'sms_log') b.insert.mockImplementation(() => { throw new Error('reservation unavailable'); });
      return b;
    });
    await withServer(async baseUrl => {
      expect((await send(baseUrl)).status).toBe(500);
      expect(sendCustomerMessage).not.toHaveBeenCalled();
    });
  });

  // Pasted/typed review links (no reviewRequestId) keep main's behavior.
  test('a preceding cadence delivery blocks the bare staff ask', async () => {
    history.lastDeliveredAskAt.mockResolvedValue(new Date());
    await withServer(async baseUrl => {
      const response = await send(baseUrl);
      expect(response.status).toBe(409);
      expect((await response.json()).code).toBe('REVIEW_ASK_SPACING');
      expect(sendCustomerMessage).not.toHaveBeenCalled();
    });
  });
  test('a pasted link inside 72h is refused for a recent manual ask too, and never consults the unscheduled gate or unresolved lookup', async () => {
    history.lastManualAskAt.mockResolvedValue(new Date());
    await withServer(async baseUrl => {
      const response = await send(baseUrl);
      expect(response.status).toBe(409);
      expect((await response.json()).code).toBe('REVIEW_ASK_SPACING');
    });
    expect(reviews.checkUnscheduledAskGates).not.toHaveBeenCalled();
    expect(history.lastUnresolvedAskAt).not.toHaveBeenCalled();
  });
  test('history failure on a pasted link holds the send with a 503', async () => {
    history.lastManualAskAt.mockRejectedValue(new Error('history unavailable'));
    await withServer(async baseUrl => {
      const response = await send(baseUrl);
      expect(response.status).toBe(503);
      expect((await response.json()).code).toBe('REVIEW_HISTORY_UNAVAILABLE');
      expect(sendCustomerMessage).not.toHaveBeenCalled();
    });
  });
  test('skipSpacing is passed to dispatchReviewAsk only for a claimed Quick Links link', async () => {
    const dispatchModule = require('../services/review-ask-dispatch');
    const spy = jest.spyOn(dispatchModule, 'dispatchReviewAsk');
    try {
      await withServer(async baseUrl => {
        expect((await send(baseUrl)).status).toBe(200);
        expect((await send(baseUrl, inline)).status).toBe(200);
      });
      expect(spy.mock.calls[0][2]).toMatchObject({ skipSpacing: false, excludeRequestId: null });
      expect(spy.mock.calls[1][2]).toMatchObject({ skipSpacing: true, excludeRequestId: 'rr-1' });
    } finally { spy.mockRestore(); }
  });

  // Quick Links (claimed reviewRequestId) links skip spacing.
  test('a Quick Links link is never held by the 72-hour spacing, and reads no spacing history', async () => {
    history.lastDeliveredAskAt.mockResolvedValue(new Date());
    history.lastManualAskAt.mockResolvedValue(new Date());
    await withServer(async baseUrl => {
      const response = await send(baseUrl, inline);
      expect(response.status).toBe(200);
      expect(sendCustomerMessage).toHaveBeenCalledTimes(1);
    });
    expect(history.lastDeliveredAskAt).not.toHaveBeenCalled();
    expect(history.lastManualAskAt).not.toHaveBeenCalled();
  });
  test('a Quick Links link is held while an earlier send to the customer is unresolved, and its claim is released', async () => {
    history.lastUnresolvedAskAt.mockResolvedValue(new Date());
    const reservations = wireReservationLedger();
    await withServer(async baseUrl => {
      const response = await send(baseUrl, inline);
      expect(response.status).toBe(409);
      const body = await response.json();
      expect(body.code).toBe('REVIEW_SEND_UNRESOLVED');
      expect(body.error).toMatch(/still being confirmed/);
      expect(sendCustomerMessage).not.toHaveBeenCalled();
      expect(reviews.releaseInlineClaim).toHaveBeenCalledWith('rr-1', true);
    });
    expect(reservations().some(row => row.metadata?.review_ask_reservation === true)).toBe(false);
  });
  test('the unresolved lookup failing holds a Quick Links send with a 503', async () => {
    history.lastUnresolvedAskAt.mockRejectedValue(new Error('history unavailable'));
    await withServer(async baseUrl => {
      const response = await send(baseUrl, inline);
      expect(response.status).toBe(503);
      expect((await response.json()).code).toBe('REVIEW_HISTORY_UNAVAILABLE');
      expect(sendCustomerMessage).not.toHaveBeenCalled();
    });
  });
  test('the Quick Links send seam runs the unscheduled-ask gate as the staff composer (cadence and cooldown skipped), once', async () => {
    await withServer(async baseUrl => {
      expect((await send(baseUrl, inline)).status).toBe(200);
    });
    expect(reviews.checkUnscheduledAskGates).toHaveBeenCalledTimes(1);
    expect(reviews.checkUnscheduledAskGates).toHaveBeenCalledWith('cust-A', { staffComposer: true });
  });
  test.each([
    ['already_queued', /already queued/],
    ['in_flight', /being sent right now/],
  ])('a Quick Links link is still refused by the duplicate-send gate (%s)', async (outcome, message) => {
    reviews.checkUnscheduledAskGates.mockResolvedValue({ allowed: false, outcome });
    await withServer(async baseUrl => {
      const response = await send(baseUrl, inline);
      expect(response.status).toBe(409);
      expect((await response.json()).error).toMatch(message);
      expect(sendCustomerMessage).not.toHaveBeenCalled();
    });
  });
  test('a Quick Links link sends for a customer who already tapped a tracked link, without consulting the click guard', async () => {
    const ClickGuard = require('../services/review-click-guard');
    ClickGuard.askSuppressedByClick.mockResolvedValue(true);
    try {
      await withServer(async baseUrl => {
        expect((await send(baseUrl, inline)).status).toBe(200);
      });
      expect(ClickGuard.askSuppressedByClick).not.toHaveBeenCalled();
    } finally { ClickGuard.askSuppressedByClick.mockReset().mockResolvedValue(false); }
  });
  test.each([
    ['review_off'], ['sms_off'], ['email_only'], ['already_reviewed'],
  ])('a Quick Links link is still refused when the customer cannot receive review texts (%s)', async reason => {
    reviews.reviewSmsAllowedNow.mockResolvedValue({ allowed: false, reason });
    await withServer(async baseUrl => {
      const response = await send(baseUrl, inline);
      expect(response.status).toBe(422);
      expect(sendCustomerMessage).not.toHaveBeenCalled();
    });
  });
  test('a pasted link keeps the 72-hour spacing even for a tapped customer and is never staff-composer gated', async () => {
    history.lastDeliveredAskAt.mockResolvedValue(new Date());
    await withServer(async baseUrl => {
      const response = await send(baseUrl);
      expect(response.status).toBe(409);
      expect((await response.json()).code).toBe('REVIEW_ASK_SPACING');
    });
    expect(reviews.checkUnscheduledAskGates).not.toHaveBeenCalled();
  });
  test('a non-review message never consults the unscheduled-ask gate', async () => {
    await withServer(async baseUrl => {
      expect((await send(baseUrl, { body: 'Your technician is on the way.' })).status).toBe(200);
    });
    expect(reviews.checkUnscheduledAskGates).not.toHaveBeenCalled();
  });
  test('a Quick Links send still refuses when another review send holds the customer lock', async () => {
    held.add('review-send:cust-A');
    await withServer(async baseUrl => {
      const response = await send(baseUrl, inline);
      expect(response.status).toBe(409);
      expect((await response.json()).error).toMatch(/already being sent/);
      expect(sendCustomerMessage).not.toHaveBeenCalled();
    });
  });
  test('inline stamping stays inside the lock and ignores stale reviewRequestEmail=true', async () => {
    reviews.markInlineDelivered.mockImplementation(async () => { expect(held.has('review-send:cust-A')).toBe(true); });
    await withServer(async baseUrl => {
      const response = await send(baseUrl, { ...inline, reviewRequestEmail: true });
      expect(response.status).toBe(200);
      expect((await response.json()).reviewEmail).toBeUndefined();
      expect(reviews.markInlineDelivered).toHaveBeenCalledTimes(1);
      expect(reviews.sendInlineEmailCopy).not.toHaveBeenCalled();
    });
  });
  test('an accepted provider throw stamps delivery before unlocking', async () => {
    sendCustomerMessage.mockRejectedValue(Object.assign(new Error('audit failed'), { providerOutcome: { sent: true, deliveryOutcome: 'accepted', providerMessageId: 'SM-accepted' } }));
    reviews.markInlineDelivered.mockImplementation(async () => { expect(held.has('review-send:cust-A')).toBe(true); });
    await withServer(async baseUrl => {
      expect((await send(baseUrl, inline)).status).toBe(500);
      expect(reviews.markInlineDelivered).toHaveBeenCalledTimes(1);
      expect(reviews.releaseInlineClaim).not.toHaveBeenCalled();
    });
  });
  test('an UNCLASSIFIED throw after provider entry retains the inline claim — it is not proof the ask never left', async () => {
    // Deliberate, and the one case the pre-provider normalization above does
    // not cover: every throw raised before `reviewProviderStarted` is stamped
    // { sent: false, deliveryOutcome: 'not_sent' } by the route and releases
    // the claim immediately. A throw with NO providerOutcome can therefore
    // only come from inside sendCustomerMessage — at or past the provider
    // handoff — where the text may already have gone out. Releasing there
    // would let a second operator re-send the same ask; the claim instead
    // ages out through the normal 10-minute stale-claim reconciliation.
    sendCustomerMessage.mockRejectedValue(new Error('provider adapter blew up with no outcome'));
    await withServer(async baseUrl => {
      expect((await send(baseUrl, inline)).status).toBe(500);
      expect(reviews.releaseInlineClaim).not.toHaveBeenCalled();
      expect(reviews.markInlineDelivered).not.toHaveBeenCalled();
    });
  });
  test('a throw raised BEFORE provider entry still releases the inline claim at once', async () => {
    // The counterpart: the route stamps a definitive not_sent on a throw that
    // never reached the provider, so an operator can re-insert the link
    // straight away rather than waiting out the stale window.
    // The claim recheck sits inside sendAndSettle's try, one line before
    // reviewProviderStarted flips — a throw here is definitively a non-send.
    reviews.inlineClaimStillHeld.mockRejectedValueOnce(new Error('claim recheck unavailable'));
    await withServer(async baseUrl => {
      expect((await send(baseUrl, inline)).status).toBe(503);
      expect(sendCustomerMessage).not.toHaveBeenCalled();
      expect(reviews.releaseInlineClaim).toHaveBeenCalledWith('rr-1', expect.anything());
    });
  });
  test.each([
    'Please review your invoice when you have time.',
    'Office directions: https://maps.app.goo.gl/abc123',
    'Meet here: https://goo.gl/maps/abc123',
    'https://maps.google.com/?q=office',
  ])('ordinary message retains its send behavior: %s', async body => {
    history.lastManualAskAt.mockRejectedValue(new Error('must not read history'));
    await withServer(async baseUrl => {
      expect((await send(baseUrl, { body })).status).toBe(200);
      expect(history.lastManualAskAt).not.toHaveBeenCalled();
      expect(locks.runExclusive).not.toHaveBeenCalled();
    });
  });
});

// Pre-push Codex P1: an earlier round rerouted a lead-only consultation
// send to POST /admin/leads/:id/send-sms, bypassing THIS route's own
// interlocks (the Agent Review draft's atomic claim, pending-suggestion
// thread parking, the active auto-send check). The send stays on THIS
// route; leadId rides in the body and the SAME audit trail
// /admin/leads/:id/send-sms records (lead_activities row, first-response
// stamp, new→contacted transition) is recorded here too, via the shared
// server/services/lead-outreach.js.
describe('leadId in the body (consultation lead-only fallback): the send stays on /sms, records the lead audit trail, interlocks still run', () => {
  const send = (baseUrl, overrides = {}) => fetch(`${baseUrl}/admin/communications/sms`, {
    method: 'POST',
    headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
    body: JSON.stringify({ to: '+15551234567', body: "Pick a time for us to stop by.", leadId: 'aaaaaaaa-1111-4111-8111-111111111111', ...overrides }),
  });

  // Codex #4709 r17 P2: outreach is recorded only for a lead the send check
  // actually validated a consultation link for — stubbed here as validated.
  let consultationSpy;
  beforeEach(() => {
    sendCustomerMessage.mockResolvedValue({ sent: true, providerMessageId: 'SM-lead-outreach' });
    consultationSpy = jest.spyOn(require('../services/composer-customer-links'), 'bearerLinkSendCheck')
      .mockResolvedValue({ ok: true, consultationLeadId: 'aaaaaaaa-1111-4111-8111-111111111111' });
  });
  afterEach(() => { consultationSpy.mockRestore(); });

  test('a leadId on a text with NO validated consultation link records nothing', async () => {
    consultationSpy.mockResolvedValue({ ok: true });
    const leadActivities = [];
    let leadUpdated = null;
    db.mockImplementation((table) => {
      if (table === 'leads') {
        const b = makeUniversalBuilder();
        b.first = jest.fn(async () => ({ id: 'aaaaaaaa-1111-4111-8111-111111111111', phone: '+15551234567', status: 'new' }));
        b.update = jest.fn(async (patch) => { leadUpdated = patch; return 1; });
        return b;
      }
      if (table === 'lead_activities') {
        const b = makeUniversalBuilder();
        b.insert = jest.fn(async (row) => { leadActivities.push(row); return [1]; });
        return b;
      }
      return makeUniversalBuilder();
    });
    await withServer(async (baseUrl) => {
      const res = await send(baseUrl, { body: 'Running a bit late today.' });
      expect(res.status).toBe(200);
    });
    expect(leadActivities.some((r) => r.activity_type === 'sms_sent')).toBe(false);
    expect(leadUpdated?.status).not.toBe('contacted');
  });

  test('records the lead_activities row, first-response stamp, and new→contacted transition — same as POST /admin/leads/:id/send-sms', async () => {
    const leadActivities = [];
    let leadUpdated = null;
    const lead = { id: 'aaaaaaaa-1111-4111-8111-111111111111', phone: '+15551234567', status: 'new', response_time_minutes: null, first_contact_at: new Date(Date.now() - 60000).toISOString() };
    db.mockImplementation((table) => {
      if (table === 'leads') {
        const b = makeUniversalBuilder();
        b.first = jest.fn(async () => ({ ...lead }));
        b.update = jest.fn(async (patch) => { leadUpdated = patch; Object.assign(lead, patch); return 1; });
        return b;
      }
      if (table === 'lead_activities') {
        const b = makeUniversalBuilder();
        b.insert = jest.fn(async (row) => { leadActivities.push(row); return [1]; });
        return b;
      }
      return makeUniversalBuilder();
    });
    await withServer(async (baseUrl) => {
      const res = await send(baseUrl);
      expect(res.status).toBe(200);
    });
    // logFirstResponse also writes its own lead_activities row (first_response)
    // since response_time_minutes started null — both are expected.
    expect(leadActivities).toContainEqual(expect.objectContaining({ lead_id: lead.id, activity_type: 'sms_sent' }));
    expect(leadActivities).toContainEqual(expect.objectContaining({ lead_id: lead.id, activity_type: 'first_response' }));
    expect(leadUpdated).toEqual(expect.objectContaining({ status: 'contacted' }));
  });

  // Pre-push Codex P1: trustedLeadId only passed a UUID-format check —
  // nothing bound it to the actual destination. A changed recipient or a
  // crafted request must not mark an unrelated lead contacted with a false
  // audit row. Re-bound with the same rule resolveConsultationLeadOnly
  // (the /customer-link lead-only path) applies: the lead's own phone must
  // match the destination's last ten digits.
  test('a leadId whose own phone does NOT match the destination records nothing — the send still goes through', async () => {
    const leadActivities = [];
    let leadUpdateCalled = false;
    const lead = { id: 'aaaaaaaa-1111-4111-8111-111111111111', phone: '+19995550000', status: 'new', response_time_minutes: null };
    db.mockImplementation((table) => {
      if (table === 'leads') {
        const b = makeUniversalBuilder();
        b.first = jest.fn(async () => ({ ...lead }));
        b.update = jest.fn(async () => { leadUpdateCalled = true; return 1; });
        return b;
      }
      if (table === 'lead_activities') {
        const b = makeUniversalBuilder();
        b.insert = jest.fn(async (row) => { leadActivities.push(row); return [1]; });
        return b;
      }
      return makeUniversalBuilder();
    });
    await withServer(async (baseUrl) => {
      const res = await send(baseUrl); // to: '+15551234567' — different last 10 than the lead's own phone
      expect(res.status).toBe(200);
    });
    expect(leadActivities).toEqual([]);
    expect(leadUpdateCalled).toBe(false);
  });

  // Same binding rule, the other guarded predicate: a converted/closed lead
  // (isOpenLeadRow false) records nothing even with a matching phone.
  test('a leadId that matches the phone but has already converted records nothing', async () => {
    const leadActivities = [];
    const lead = { id: 'aaaaaaaa-1111-4111-8111-111111111111', phone: '+15551234567', status: 'won', converted_at: new Date('2026-01-01').toISOString() };
    db.mockImplementation((table) => {
      if (table === 'leads') {
        const b = makeUniversalBuilder();
        b.first = jest.fn(async () => ({ ...lead }));
        return b;
      }
      if (table === 'lead_activities') {
        const b = makeUniversalBuilder();
        b.insert = jest.fn(async (row) => { leadActivities.push(row); return [1]; });
        return b;
      }
      return makeUniversalBuilder();
    });
    await withServer(async (baseUrl) => {
      const res = await send(baseUrl);
      expect(res.status).toBe(200);
    });
    expect(leadActivities).toEqual([]);
  });

  test('a resolved customerId takes priority — no lead outreach recorded even with leadId also present', async () => {
    const leadActivities = [];
    db.mockImplementation((table) => {
      if (table === 'customers') {
        const b = makeUniversalBuilder();
        b.first = jest.fn(async () => ({ id: 'cust-A', phone: '+15551234567' }));
        return b;
      }
      if (table === 'lead_activities') {
        const b = makeUniversalBuilder();
        b.insert = jest.fn(async (row) => { leadActivities.push(row); return [1]; });
        return b;
      }
      return makeUniversalBuilder();
    });
    await withServer(async (baseUrl) => {
      const res = await send(baseUrl, { customerId: 'cust-A' });
      expect(res.status).toBe(200);
    });
    expect(leadActivities).toEqual([]);
  });

  test('the Agent Review draft claim interlock still runs for a leadId send — not bypassed by rerouting', async () => {
    const claimUpdates = [];
    const lead = { id: 'aaaaaaaa-1111-4111-8111-111111111111', phone: '+15551234567', status: 'contacted', response_time_minutes: 5 };
    db.mockImplementation((table) => {
      if (table === 'leads') {
        const b = makeUniversalBuilder();
        b.first = jest.fn(async () => ({ ...lead }));
        return b;
      }
      if (table === 'lead_activities') {
        const b = makeUniversalBuilder();
        b.insert = jest.fn(async () => [1]);
        return b;
      }
      // The verify query joins agent_decisions AS ad — a distinct table
      // string from the plain 'agent_decisions' the claim/settle updates use.
      if (table === 'agent_decisions as ad') {
        const b = makeUniversalBuilder();
        b.first = jest.fn(async () => ({
          id: 'dec-1', customer_id: null, sms_log_id: null,
          suggested_message: "Pick a time for us to stop by.",
          inbound_created_at: null, sms_from_phone: '+15551234567', sms_to_phone: null, customer_phone: null,
        }));
        return b;
      }
      if (table === 'agent_decisions') {
        const b = makeUniversalBuilder();
        b.update = jest.fn(async (patch) => { claimUpdates.push(patch); return 1; });
        return b;
      }
      return makeUniversalBuilder();
    });
    await withServer(async (baseUrl) => {
      const res = await send(baseUrl, {
        agentDecisionId: 'dec-1',
        agentDraft: "Pick a time for us to stop by.",
      });
      expect(res.status).toBe(200);
    });
    // The atomic claim (pending_review -> scheduled) ran BEFORE the
    // provider call — proof the interlock was not skipped for this send.
    expect(claimUpdates.some((u) => u.status === 'scheduled')).toBe(true);
    // ...and settled (scheduled/pending_review -> accepted) after a real send.
    expect(claimUpdates.some((u) => u.status === 'accepted')).toBe(true);
  });
});

// Codex P2 (open-times send-time recheck): verifyAgentDecisionForSend is the
// shared choke point for BOTH /sms (immediate send — Agent Review approve AND
// the suggest-mode composer's accept/correct, which both post agentDecisionId
// here) and /schedule-sms (queue-time verification, covered in its own
// describe block below). A draft built with an OPEN TIMES section stores the
// exact quoted windows + lookup inputs on agent_decisions.input_snapshot;
// this recheck re-fetches availability right before the send and fails
// closed on a gone slot, a fetch error, or a timeout.
describe('/sms — OPEN TIMES send-time recheck on a claimed agent decision (Codex P2)', () => {
  const send = (baseUrl, extra) => fetch(`${baseUrl}/admin/communications/sms`, {
    method: 'POST',
    headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
    body: JSON.stringify({
      to: '+15551234567', agentDecisionId: 'dec-1', agentDraft: 'How about 9:00 AM - 11:00 AM?',
      body: 'How about 9:00 AM - 11:00 AM?', ...extra,
    }),
  });

  const OPEN_TIMES_SNAPSHOT = {
    lookup: { city: 'Venice', customerId: 'cust-A', estimateId: null },
    quotedWindows: [{ date: 'Tuesday, September 29', window: '9:00 AM - 11:00 AM' }],
  };
  function decisionRow(overrides = {}) {
    return {
      id: 'dec-1', customer_id: 'cust-A', sms_log_id: null,
      suggested_message: 'How about 9:00 AM - 11:00 AM?',
      input_snapshot: JSON.stringify({ open_times_snapshot: OPEN_TIMES_SNAPSHOT }),
      inbound_created_at: null, sms_from_phone: '+15551234567', sms_to_phone: null, customer_phone: null,
      ...overrides,
    };
  }
  function mockDb({ decision, claimUpdates }) {
    db.mockImplementation((table) => {
      if (table === 'agent_decisions as ad') {
        const b = makeUniversalBuilder();
        b.first = jest.fn(async () => decision);
        return b;
      }
      if (table === 'agent_decisions') {
        const b = makeUniversalBuilder();
        b.update = jest.fn(async (patch) => { claimUpdates.push(patch); return 1; });
        return b;
      }
      return makeUniversalBuilder();
    });
  }

  let getAvailableSlots;
  beforeEach(() => {
    getAvailableSlots = require('../services/availability').getAvailableSlots;
    getAvailableSlots.mockReset();
    require('../services/sms-suggest-mode').supersedeStaleDecision.mockClear();
    sendCustomerMessage.mockClear();
    sendCustomerMessage.mockResolvedValue({ sent: true, providerMessageId: 'SM-open-times' });
  });

  test('a quoted slot that is STILL open sends normally, claim settles accepted', async () => {
    getAvailableSlots.mockResolvedValue({ zone: 'Venice Zone', days: [{ fullDate: 'Tuesday, September 29', slots: [{ startTime24: '09:00' }] }] });
    const claimUpdates = [];
    mockDb({ decision: decisionRow(), claimUpdates });
    await withServer(async (baseUrl) => {
      const res = await send(baseUrl, { body: 'How about 9:00 AM - 11:00 AM?' });
      expect(res.status).toBe(200);
    });
    expect(sendCustomerMessage).toHaveBeenCalled();
    expect(claimUpdates.some((u) => u.status === 'accepted')).toBe(true);
    expect(require('../services/sms-suggest-mode').supersedeStaleDecision).not.toHaveBeenCalled();
  });

  test('a quoted slot that is GONE blocks the send and supersedes the decision', async () => {
    getAvailableSlots.mockResolvedValue({ zone: 'Venice Zone', days: [{ fullDate: 'Tuesday, September 29', slots: [{ startTime24: '14:00' }] }] }); // 9-11 no longer offered
    const claimUpdates = [];
    mockDb({ decision: decisionRow(), claimUpdates });
    await withServer(async (baseUrl) => {
      const res = await send(baseUrl, { body: 'How about 9:00 AM - 11:00 AM?' });
      expect(res.status).toBe(409);
    });
    expect(sendCustomerMessage).not.toHaveBeenCalled();
    expect(claimUpdates.some((u) => u.status === 'scheduled')).toBe(false); // never claimed — refused before the claim
    expect(require('../services/sms-suggest-mode').supersedeStaleDecision).toHaveBeenCalledWith({ decisionId: 'dec-1' });
  });

  test('an availability fetch error blocks the send (fail closed)', async () => {
    getAvailableSlots.mockRejectedValue(new Error('zone lookup failed'));
    const claimUpdates = [];
    mockDb({ decision: decisionRow(), claimUpdates });
    await withServer(async (baseUrl) => {
      const res = await send(baseUrl, { body: 'How about 9:00 AM - 11:00 AM?' });
      expect(res.status).toBe(409);
    });
    expect(sendCustomerMessage).not.toHaveBeenCalled();
    expect(require('../services/sms-suggest-mode').supersedeStaleDecision).toHaveBeenCalledWith({ decisionId: 'dec-1' });
  });

  // Real timers on purpose: this test drives the actual HTTP round trip
  // (withServer/fetch), which fake timers would deadlock alongside the
  // recheck's own real 3s internal timeout — so this one waits it out for
  // real rather than faking the clock, same as the underlying
  // openTimesStillOffered timeout test in sms-real-answers.test.js does
  // with a directly-called (non-HTTP) function.
  test('an availability timeout blocks the send (fail closed, never hangs)', async () => {
    getAvailableSlots.mockImplementation(() => new Promise(() => {})); // never resolves
    const claimUpdates = [];
    mockDb({ decision: decisionRow(), claimUpdates });
    await withServer(async (baseUrl) => {
      const res = await send(baseUrl, { body: 'How about 9:00 AM - 11:00 AM?' });
      expect(res.status).toBe(409);
    });
    expect(sendCustomerMessage).not.toHaveBeenCalled();
  }, 15000);

  test('a decision with NO open-times snapshot is completely unaffected — engine never called', async () => {
    const claimUpdates = [];
    mockDb({ decision: decisionRow({ input_snapshot: JSON.stringify({}) }), claimUpdates });
    await withServer(async (baseUrl) => {
      const res = await send(baseUrl, { body: 'How about 9:00 AM - 11:00 AM?' });
      expect(res.status).toBe(200);
    });
    expect(getAvailableSlots).not.toHaveBeenCalled();
    expect(sendCustomerMessage).toHaveBeenCalled();
  });

  // Codex r2 P2: an EDITED body must be a clean keep-or-drop of each offered
  // pair; a reformatted time or a changed day cannot be matched to the
  // snapshot and fails closed instead of skipping or rechecking the wrong day.
  test('a reviewer edit that REFORMATS an offered time ("9–11 AM") refuses the send, supersedes, and never calls the engine', async () => {
    const claimUpdates = [];
    mockDb({ decision: decisionRow({ suggested_message: 'How about Tuesday 9:00 AM - 11:00 AM?' }), claimUpdates });
    await withServer(async (baseUrl) => {
      const res = await send(baseUrl, { body: 'How about Tuesday 9–11 AM?' });
      expect(res.status).toBe(409);
    });
    expect(getAvailableSlots).not.toHaveBeenCalled();
    expect(sendCustomerMessage).not.toHaveBeenCalled();
    expect(require('../services/sms-suggest-mode').supersedeStaleDecision).toHaveBeenCalledWith({ decisionId: 'dec-1' });
  });

  test('a reviewer edit that changes the DAY but keeps the time refuses the send rather than rechecking the old day', async () => {
    getAvailableSlots.mockResolvedValue({ zone: 'Venice Zone', days: [{ fullDate: 'Tuesday, September 29', slots: [{ startTime24: '09:00' }] }] }); // Tuesday IS still open — must not matter
    const claimUpdates = [];
    mockDb({ decision: decisionRow({ suggested_message: 'How about Tuesday 9:00 AM - 11:00 AM?' }), claimUpdates });
    await withServer(async (baseUrl) => {
      const res = await send(baseUrl, { body: 'How about Thursday 9:00 AM - 11:00 AM?' });
      expect(res.status).toBe(409);
    });
    expect(getAvailableSlots).not.toHaveBeenCalled();
    expect(sendCustomerMessage).not.toHaveBeenCalled();
  });

  test('a reviewer edit elsewhere in the text keeps the offer intact → normal recheck, sends when still open', async () => {
    getAvailableSlots.mockResolvedValue({ zone: 'Venice Zone', days: [{ fullDate: 'Tuesday, September 29', slots: [{ startTime24: '09:00' }] }] });
    const claimUpdates = [];
    mockDb({ decision: decisionRow({ suggested_message: 'How about Tuesday 9:00 AM - 11:00 AM?' }), claimUpdates });
    await withServer(async (baseUrl) => {
      const res = await send(baseUrl, { body: 'How about Tuesday 9:00 AM - 11:00 AM? Thanks so much!' });
      expect(res.status).toBe(200);
    });
    expect(getAvailableSlots).toHaveBeenCalled();
    expect(sendCustomerMessage).toHaveBeenCalled();
  });

  test('a reviewer correction that drops every quoted window skips the recheck entirely', async () => {
    const claimUpdates = [];
    mockDb({ decision: decisionRow(), claimUpdates });
    await withServer(async (baseUrl) => {
      // The outgoing body no longer contains "9:00 AM - 11:00 AM" at all.
      const res = await send(baseUrl, { body: "I'll confirm a time and get right back to you." });
      expect(res.status).toBe(200);
    });
    expect(getAvailableSlots).not.toHaveBeenCalled();
    expect(sendCustomerMessage).toHaveBeenCalled();
  });

  // Codex r3 (serviceType forwarding): the OPEN TIMES recheck now passes the
  // snapshot's own serviceType through to the engine, when the draft that
  // quoted the windows knew one — the recheck must ask about the SAME
  // service the draft offered times for, not a generic slot lookup.
  test('a snapshot lookup carrying serviceType forwards it to the recheck call', async () => {
    const shadowDrafter = require('../services/sms-shadow-drafter');
    const spy = jest.spyOn(shadowDrafter, 'openTimesStillOffered').mockResolvedValue({ ok: true });
    const claimUpdates = [];
    try {
      mockDb({
        decision: decisionRow({
          input_snapshot: JSON.stringify({
            open_times_snapshot: {
              lookup: { city: 'Venice', customerId: 'cust-A', estimateId: null, serviceType: 'termite' },
              quotedWindows: OPEN_TIMES_SNAPSHOT.quotedWindows,
            },
          }),
        }),
        claimUpdates,
      });
      await withServer(async (baseUrl) => {
        const res = await send(baseUrl, { body: 'How about 9:00 AM - 11:00 AM?' });
        expect(res.status).toBe(200);
      });
      expect(spy).toHaveBeenCalledWith(expect.objectContaining({ serviceType: 'termite' }));
    } finally {
      spy.mockRestore();
    }
  });

  // A snapshot lookup with no serviceType (the common case — older drafts,
  // or a lookup that never knew one) must not invent one.
  test('a snapshot lookup with no serviceType omits it from the recheck call', async () => {
    const shadowDrafter = require('../services/sms-shadow-drafter');
    const spy = jest.spyOn(shadowDrafter, 'openTimesStillOffered').mockResolvedValue({ ok: true });
    const claimUpdates = [];
    try {
      mockDb({ decision: decisionRow(), claimUpdates });
      await withServer(async (baseUrl) => {
        const res = await send(baseUrl, { body: 'How about 9:00 AM - 11:00 AM?' });
        expect(res.status).toBe(200);
      });
      expect(spy).toHaveBeenCalledWith(expect.not.objectContaining({ serviceType: expect.anything() }));
    } finally {
      spy.mockRestore();
    }
  });
});

// Codex r3 P2: a draft's relative SLA phrase ("within the hour" / "by 9 AM
// this morning"/"tomorrow morning") is frozen when the drafter writes it,
// but an Agent Review card can sit in review up to 48h — the same
// "can't see it from an inbound-anchored check" gap the OPEN TIMES recheck
// above covers, for the SLA wording instead of the calendar. Real timers
// throughout except the faked system clock (doNotFake keeps the actual HTTP
// round trip — withServer/fetch — from deadlocking, same convention as the
// ET-boundary tests elsewhere in this file).
describe('/sms — follow-up SLA phrase send-time recheck (Codex r3 P2)', () => {
  const FAKE_TIMERS_OPTS = {
    doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'queueMicrotask', 'hrtime', 'performance'],
  };
  const send = (baseUrl, extra) => fetch(`${baseUrl}/admin/communications/sms`, {
    method: 'POST',
    headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
    body: JSON.stringify({
      to: '+15551234567', agentDecisionId: 'dec-1',
      agentDraft: 'Sorry about that — someone will follow up within the hour.',
      body: 'Sorry about that — someone will follow up within the hour.',
      ...extra,
    }),
  });
  function decisionRow(overrides = {}) {
    return {
      id: 'dec-1', customer_id: 'cust-A', sms_log_id: null,
      suggested_message: 'Sorry about that — someone will follow up within the hour.',
      // the draft recorded its promised follow-up (Codex r5: wording alone never refuses)
      input_snapshot: JSON.stringify({ intended_actions: [{ type: 'escalate', note: 'followup_promised' }] }),
      inbound_created_at: null, sms_from_phone: '+15551234567', sms_to_phone: null, customer_phone: null,
      ...overrides,
    };
  }
  function mockDb({ decision, claimUpdates }) {
    db.mockImplementation((table) => {
      if (table === 'agent_decisions as ad') {
        const b = makeUniversalBuilder();
        b.first = jest.fn(async () => decision);
        return b;
      }
      if (table === 'agent_decisions') {
        const b = makeUniversalBuilder();
        // the provider-boundary LABEL FACTS check re-reads the decision row (Codex #5416 P1)
        b.first = jest.fn(async () => decision);
        b.update = jest.fn(async (patch) => { claimUpdates.push(patch); return 1; });
        return b;
      }
      return makeUniversalBuilder();
    });
  }

  beforeEach(() => {
    sendCustomerMessage.mockClear();
    sendCustomerMessage.mockResolvedValue({ sent: true, providerMessageId: 'SM-sla' });
    require('../services/sms-suggest-mode').supersedeStaleDecision.mockClear();
    // the closed-day read is its own seam: these cases are about the ET window on an open calendar
    jest.spyOn(require('../services/sms-followup-sla'), 'loadFollowupClosedDates').mockResolvedValue(new Set());
  });
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  test('a phrase that no longer matches the current ET window refuses the send and supersedes the decision', async () => {
    jest.useFakeTimers(FAKE_TIMERS_OPTS);
    // 2026-09-28T01:30:00Z = 21:30 ET the evening before — outside 8am-8pm,
    // so the CURRENT phrase is "by 9 AM tomorrow morning", not "within the
    // hour" (frozen on this draft from when it was drafted inside the window).
    jest.setSystemTime(new Date('2026-09-28T01:30:00.000Z'));
    const claimUpdates = [];
    mockDb({ decision: decisionRow(), claimUpdates });
    await withServer(async (baseUrl) => {
      const res = await send(baseUrl, {});
      expect(res.status).toBe(409);
    });
    expect(sendCustomerMessage).not.toHaveBeenCalled();
    expect(claimUpdates.some((u) => u.status === 'scheduled')).toBe(false); // refused before the claim
    expect(require('../services/sms-suggest-mode').supersedeStaleDecision).toHaveBeenCalledWith({ decisionId: 'dec-1' });
  });

  test('the same phrase sent while still inside its window sends normally', async () => {
    jest.useFakeTimers(FAKE_TIMERS_OPTS);
    // 2026-09-28T14:00:00Z = 10:00 ET — inside 8am-8pm, current phrase is
    // still "within the hour", matching the draft's frozen wording.
    jest.setSystemTime(new Date('2026-09-28T14:00:00.000Z'));
    const claimUpdates = [];
    mockDb({ decision: decisionRow(), claimUpdates });
    await withServer(async (baseUrl) => {
      const res = await send(baseUrl, {});
      expect(res.status).toBe(200);
    });
    expect(sendCustomerMessage).toHaveBeenCalled();
    expect(claimUpdates.some((u) => u.status === 'accepted')).toBe(true);
    expect(require('../services/sms-suggest-mode').supersedeStaleDecision).not.toHaveBeenCalled();
  });

  test('unreadable closed days at send time refuse the send but keep the card: a retryable read failure, not a stale phrase', async () => {
    jest.useFakeTimers(FAKE_TIMERS_OPTS);
    jest.setSystemTime(new Date('2026-09-28T14:00:00.000Z')); // 10:00 ET, the phrase itself is current
    require('../services/sms-followup-sla').loadFollowupClosedDates.mockResolvedValue(require('../services/sms-followup-sla').CLOSED_DAYS_UNREADABLE);
    const claimUpdates = [];
    mockDb({ decision: decisionRow(), claimUpdates });
    await withServer(async (baseUrl) => {
      const res = await send(baseUrl, {});
      expect(res.status).toBe(409);
    });
    expect(sendCustomerMessage).not.toHaveBeenCalled();
    expect(require('../services/sms-suggest-mode').supersedeStaleDecision).not.toHaveBeenCalled();
  });

  test('follow-up #1: the promised timing edited into "within 60 minutes" refuses the send and supersedes, even inside the window', async () => {
    jest.useFakeTimers(FAKE_TIMERS_OPTS);
    jest.setSystemTime(new Date('2026-09-28T14:00:00.000Z')); // 10:00 ET — inside the window
    const claimUpdates = [];
    mockDb({ decision: decisionRow(), claimUpdates });
    await withServer(async (baseUrl) => {
      const res = await send(baseUrl, {
        agentDraft: 'Sorry about that — someone will follow up within 60 minutes.',
        body: 'Sorry about that — someone will follow up within 60 minutes.',
      });
      expect(res.status).toBe(409);
    });
    expect(sendCustomerMessage).not.toHaveBeenCalled();
    expect(require('../services/sms-suggest-mode').supersedeStaleDecision).toHaveBeenCalledWith({ decisionId: 'dec-1' });
  });

  test('the SAME stale wording on a draft that recorded NO escalation sends normally — "within the hour" is ordinary English (Codex r5)', async () => {
    jest.useFakeTimers(FAKE_TIMERS_OPTS);
    jest.setSystemTime(new Date('2026-09-28T01:30:00.000Z')); // 21:30 ET, outside the window
    const claimUpdates = [];
    const body = 'Your technician is nearby and should arrive within the hour.';
    mockDb({ decision: decisionRow({ suggested_message: body, input_snapshot: JSON.stringify({ intended_actions: [] }) }), claimUpdates });
    await withServer(async (baseUrl) => {
      const res = await send(baseUrl, { agentDraft: body, body });
      expect(res.status).toBe(200);
    });
    expect(sendCustomerMessage).toHaveBeenCalled();
    expect(require('../services/sms-suggest-mode').supersedeStaleDecision).not.toHaveBeenCalled();
  });

  // Codex round-41 P2 (PR #5334): the decision's live-ETA check also runs at the TRUE provider
  // boundary for an Agent Review send — decision-linked sends only.
  test('a decision-linked send carries the live-ETA + LABEL FACTS providerPreSendCheck; a hand-typed one does not', async () => {
    const claimUpdates = [];
    mockDb({ decision: decisionRow({ suggested_message: 'Thanks for reaching out! We appreciate you.', input_snapshot: JSON.stringify({}) }), claimUpdates });
    await withServer(async (baseUrl) => {
      const res = await send(baseUrl, { agentDraft: 'Thanks for reaching out! We appreciate you.', body: 'Thanks for reaching out! We appreciate you.' });
      expect(res.status).toBe(200);
    });
    const linked = sendCustomerMessage.mock.calls.at(-1)[0];
    expect(typeof linked.providerPreSendCheck).toBe('function');
    await expect(linked.providerPreSendCheck({ channel: 'sms' })).resolves.toEqual({ ok: true });

    sendCustomerMessage.mockClear();
    mockDb({ decision: null, claimUpdates: [] });
    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/communications/sms`, {
        method: 'POST',
        headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
        body: JSON.stringify({ to: '+15551234567', body: 'Hand typed.' }),
      });
      expect(res.status).toBe(200);
    });
    expect(sendCustomerMessage.mock.calls.at(-1)[0].providerPreSendCheck).toBeUndefined();
  });

  test('a body with no SLA phrase is unaffected regardless of the time', async () => {
    jest.useFakeTimers(FAKE_TIMERS_OPTS);
    jest.setSystemTime(new Date('2026-09-28T01:30:00.000Z')); // same stale hour as above
    const claimUpdates = [];
    mockDb({ decision: decisionRow({ suggested_message: 'Thanks for reaching out! We appreciate you.' }), claimUpdates });
    await withServer(async (baseUrl) => {
      const res = await send(baseUrl, {
        agentDraft: 'Thanks for reaching out! We appreciate you.',
        body: 'Thanks for reaching out! We appreciate you.',
      });
      expect(res.status).toBe(200);
    });
    expect(sendCustomerMessage).toHaveBeenCalled();
  });
});

// Codex r3 P1: an action-bearing draft that cannot auto-send (payment link,
// booking, escalation…) reaches publishSuggestion, which persists the
// validated actions on agent_decisions.input_snapshot. The composer's
// /agent-draft read must surface them — otherwise a reviewer can send copy
// promising an action they never saw or executed.
describe('GET /agent-draft — surfaces intended_actions from the published snapshot (Codex r3 P1)', () => {
  function agentDraftRow(overrides = {}) {
    return {
      id: 'dec-1',
      workflow: 'sms_house_voice_suggest',
      detected_intent: 'BILLING',
      confidence: 0.9,
      confidence_label: 'high',
      suggested_message: 'We can text you a payment link — want me to send it?',
      reasoning_summary: null,
      input_snapshot: JSON.stringify({
        sms: { body: 'Can I pay my balance now?' },
        intended_actions: [{ type: 'send_payment_link', note: 'customer asked to pay now' }],
      }),
      created_at: new Date('2026-09-27T12:00:00Z'),
      ...overrides,
    };
  }
  function mockAgentDraft(row) {
    db.mockImplementation((table) => {
      if (table === 'agent_decisions as ad') {
        const b = makeUniversalBuilder();
        b.first = jest.fn(async () => row);
        return b;
      }
      return makeUniversalBuilder();
    });
  }
  const get = (baseUrl) => fetch(`${baseUrl}/admin/communications/agent-draft?customerId=cust-A`, {
    headers: { Authorization: 'Bearer admin' },
  });

  test('a card whose snapshot carries intended_actions returns them, sanitized shape intact', async () => {
    mockAgentDraft(agentDraftRow());
    await withServer(async (baseUrl) => {
      const res = await get(baseUrl);
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.draft.intendedActions).toEqual([{ type: 'send_payment_link', note: 'customer asked to pay now' }]);
    });
  });

  test.each(['human_answered', 'reply_in_flight', 'newer_inbound'])('a card whose thread moved on (%s) is not offered', async (reason) => {
    const suggest = require('../services/sms-suggest-mode');
    suggest.threadHasLiveAnswer.mockResolvedValueOnce(reason);
    mockAgentDraft(agentDraftRow({ workflow: 'customer_sms_triage', customer_id: 'cust-A', sms_log_id: 'in-1', inbound_from_phone: '+19415550123' }));
    await withServer(async (baseUrl) => {
      const res = await get(baseUrl);
      expect(res.status).toBe(200);
      expect((await res.json()).draft).toBeNull();
    });
    expect(suggest.threadHasLiveAnswer).toHaveBeenLastCalledWith(expect.anything(), {
      threadLast10: '9415550123', customerId: 'cust-A', inboundSmsLogId: 'in-1',
    });
  });

  test('a card with no intended_actions on its snapshot returns an empty array — never undefined or omitted', async () => {
    mockAgentDraft(agentDraftRow({ input_snapshot: JSON.stringify({ sms: { body: 'Thanks so much!' } }) }));
    await withServer(async (baseUrl) => {
      const res = await get(baseUrl);
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.draft.intendedActions).toEqual([]);
    });
  });
});

// Codex #4709 r3 P1: a lead-only consultation text to a number that is also
// an active job applicant must not divert onto the recruiting rail, where
// the consultation gate/expiry/lead checks and the lead audit never run.
test('a consultation link to an active applicant phone is refused before the recruiting diversion', async () => {
  const { isRecruitingPhone } = require('../utils/recruiting-thread-scope');
  isRecruitingPhone.mockResolvedValue(true);
  sendCustomerMessage.mockClear();
  db.mockImplementation((table) => {
    const b = makeUniversalBuilder();
    if (table === 'short_codes') {
      b.select = jest.fn(async () => [{ code: 'cons1', expires_at: new Date(Date.now() + 86400e3), lead_id: 'aaaaaaaa-1111-4111-8111-111111111111', target_url: `https://portal.wavespestcontrol.com/inspection/${require('../utils/lead-consultation-token').mintLeadConsultationToken('aaaaaaaa-1111-4111-8111-111111111111')}` }]);
    }
    return b;
  });
  try {
    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/communications/sms`, {
        method: 'POST',
        headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
        body: JSON.stringify({ to: '+15551234567', body: 'Pick a time: wavespest.co/l/cons1', leadId: 'aaaaaaaa-1111-4111-8111-111111111111' }),
      });
      expect(res.status).toBe(409);
      expect((await res.json()).error).toMatch(/active job applicant/);
      expect(sendCustomerMessage).not.toHaveBeenCalled();
    });
  } finally {
    isRecruitingPhone.mockResolvedValue(false);
  }
});

// Follow-up to codex #5018 r15 P2: the phone lock above only serialized
// ORDERING against call-booking-link-text.js's own worker — it never
// actually stopped a same-moment duplicate. Now that the lock is held, this
// composer route re-runs that lane's own linkSentRecently read on the SAME
// held connection — but only when this send itself carries a validated
// consultation link (outreachLeadId) — scoped to a short race window, never
// the lane's own 14-day dedupe window.
describe('the manual-send race guard (codex #5018 r15 P2 follow-up)', () => {
  const LEAD_ID = 'aaaaaaaa-1111-4111-8111-111111111111';
  let bearerSpy;
  let linkSentRecentlySpy;

  beforeEach(() => {
    jest.clearAllMocks();
    db.mockReset();
    db.mockImplementation(() => makeUniversalBuilder());
    sendCustomerMessage.mockResolvedValue({ sent: true, providerMessageId: 'SM-race-guard' });
    bearerSpy = jest.spyOn(require('../services/composer-customer-links'), 'bearerLinkSendCheck')
      .mockResolvedValue({ ok: true, consultationLeadId: LEAD_ID });
    linkSentRecentlySpy = jest.spyOn(require('../services/call-booking-link-text'), 'linkSentRecently').mockResolvedValue(false);
  });
  afterEach(() => {
    bearerSpy.mockRestore();
    linkSentRecentlySpy.mockRestore();
  });

  const send = (baseUrl, overrides = {}) => fetch(`${baseUrl}/admin/communications/sms`, {
    method: 'POST',
    headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
    body: JSON.stringify({ to: '+15551234567', body: 'Pick a time: portal.wavespestcontrol.com/l/cons1', leadId: LEAD_ID, ...overrides }),
  });

  test('a consultation-link send re-checks linkSentRecently on the held connection and dispatches when the window is clear (resend of an old link allowed)', async () => {
    await withServer(async (baseUrl) => {
      const res = await send(baseUrl);
      expect(res.status).toBe(200);
    });
    expect(sendCustomerMessage).toHaveBeenCalledWith(expect.objectContaining({ withSmsHandoff: expect.any(Function) }));
    const { withSmsHandoff } = sendCustomerMessage.mock.calls[0][0];
    const trx = { raw: jest.fn(async () => {}) };
    db.transaction = jest.fn(async (fn) => fn(trx));
    const dispatch = jest.fn(async (t) => ({ sent: true, sawTrx: t === trx }));
    const result = await withSmsHandoff(dispatch);
    // codex #5196 P2: matchPhone scopes the manual-window check to this
    // send's own destination (`to`), not just the lead.
    expect(linkSentRecentlySpy).toHaveBeenCalledWith(trx, LEAD_ID, expect.any(Date), { windowMs: 10 * 60 * 1000, matchPhone: '+15551234567' });
    expect(dispatch).toHaveBeenCalledWith(trx);
    expect(result).toEqual({ sent: true, sawTrx: true });
  });

  test('an automated send landing just before this one refuses with 409, never dispatching', async () => {
    linkSentRecentlySpy.mockResolvedValue(true);
    await withServer(async (baseUrl) => {
      await send(baseUrl);
    });
    const { withSmsHandoff } = sendCustomerMessage.mock.calls[0][0];
    const trx = { raw: jest.fn(async () => {}) };
    db.transaction = jest.fn(async (fn) => fn(trx));
    const dispatch = jest.fn(async () => ({ sent: true }));
    const result = await withSmsHandoff(dispatch);
    expect(dispatch).not.toHaveBeenCalled();
    expect(result).toEqual({
      ok: false,
      code: 'LINK_SENT_RECENTLY_RACE',
      reason: expect.stringMatching(/just texted/i),
      retryable: false,
    });
  });

  test('the route maps LINK_SENT_RECENTLY_RACE to a 409 with a clear message', async () => {
    sendCustomerMessage.mockResolvedValue({
      sent: false, blocked: true, code: 'LINK_SENT_RECENTLY_RACE',
      reason: 'A booking link was just texted to this number a moment ago',
    });
    await withServer(async (baseUrl) => {
      const res = await send(baseUrl);
      expect(res.status).toBe(409);
      const body = await res.json();
      expect(body.error).toMatch(/just texted/i);
    });
  });

  test('no consultation link in the body: linkSentRecently is never consulted', async () => {
    bearerSpy.mockResolvedValue({ ok: true }); // no consultationLeadId
    await withServer(async (baseUrl) => {
      const res = await send(baseUrl, { body: 'Running a bit late today.' });
      expect(res.status).toBe(200);
    });
    const { withSmsHandoff } = sendCustomerMessage.mock.calls[0][0];
    const trx = { raw: jest.fn(async () => {}) };
    db.transaction = jest.fn(async (fn) => fn(trx));
    const dispatch = jest.fn(async (t) => ({ sent: true, sawTrx: t === trx }));
    const result = await withSmsHandoff(dispatch);
    expect(linkSentRecentlySpy).not.toHaveBeenCalled();
    expect(dispatch).toHaveBeenCalledWith(trx);
    expect(result).toEqual({ sent: true, sawTrx: true });
  });
});

// codex #5196 P1: the durable consultation_link_send_attempts marker —
// written at twilio.js's REAL attempt boundary (onDispatchStart) and
// cleared on an abort or a definite post-send failure — only for a send
// that carries a validated consultation link (outreachLeadId, the SAME
// condition that runs the manual-race guard above).
describe('the consultation-link attempt marker (codex #5196 P1)', () => {
  const LEAD_ID = 'aaaaaaaa-1111-4111-8111-111111111111';
  let bearerSpy;
  let insertAttemptSpy;
  let deleteAttemptSpy;

  beforeEach(() => {
    jest.clearAllMocks();
    db.mockReset();
    db.mockImplementation(() => makeUniversalBuilder());
    bearerSpy = jest.spyOn(require('../services/composer-customer-links'), 'bearerLinkSendCheck')
      .mockResolvedValue({ ok: true, consultationLeadId: LEAD_ID });
    insertAttemptSpy = jest.spyOn(require('../services/call-booking-link-text'), 'insertConsultationLinkAttempt').mockResolvedValue('attempt-99');
    deleteAttemptSpy = jest.spyOn(require('../services/call-booking-link-text'), 'deleteConsultationLinkAttempt').mockResolvedValue();
  });
  afterEach(() => {
    bearerSpy.mockRestore();
    insertAttemptSpy.mockRestore();
    deleteAttemptSpy.mockRestore();
  });

  const send = (baseUrl, overrides = {}) => fetch(`${baseUrl}/admin/communications/sms`, {
    method: 'POST',
    headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
    body: JSON.stringify({ to: '+15551234567', body: 'Pick a time: portal.wavespestcontrol.com/l/cons1', leadId: LEAD_ID, ...overrides }),
  });

  test('a consultation send passes onDispatchStart/onDispatchAbort/onDispatchRejected that write and clear the shared attempt row', async () => {
    sendCustomerMessage.mockResolvedValue({ sent: true, providerMessageId: 'SM-attempt' });
    await withServer(async (baseUrl) => {
      const res = await send(baseUrl);
      expect(res.status).toBe(200);
    });
    const { onDispatchStart, onDispatchAbort, onDispatchRejected } = sendCustomerMessage.mock.calls[0][0];
    expect(typeof onDispatchStart).toBe('function');
    expect(typeof onDispatchAbort).toBe('function');
    expect(typeof onDispatchRejected).toBe('function');
    await onDispatchStart();
    expect(insertAttemptSpy).toHaveBeenCalledWith({ leadId: LEAD_ID, toPhone: '+15551234567', source: 'admin_communications_manual_sms' });
    await onDispatchAbort();
    expect(deleteAttemptSpy).toHaveBeenCalledWith('attempt-99');
  });

  // codex #5196 r4 P2: onDispatchRejected deletes the SAME id — it fires
  // from inside twilio.js's own dispatch() instead of onDispatchAbort when
  // messages.create() itself throws a definitive rejection.
  test('onDispatchRejected deletes the attempt row twilio.js\'s own dispatch() wrote', async () => {
    sendCustomerMessage.mockResolvedValue({ sent: true, providerMessageId: 'SM-attempt' });
    await withServer(async (baseUrl) => { await send(baseUrl); });
    const { onDispatchStart, onDispatchRejected } = sendCustomerMessage.mock.calls[0][0];
    await onDispatchStart();
    expect(deleteAttemptSpy).not.toHaveBeenCalled();
    await onDispatchRejected();
    expect(deleteAttemptSpy).toHaveBeenCalledWith('attempt-99');
  });

  // Mirrors production ordering: twilio.js invokes onDispatchStart BEFORE
  // sendCustomerMessage resolves, so the mock does the same here — proving
  // the ROUTE's own post-send cleanup (not just the hook's own definition)
  // fires for a definite failure.
  test('a definite send failure (never real, never ambiguous) deletes the attempt row', async () => {
    sendCustomerMessage.mockImplementation(async (opts) => {
      if (opts.onDispatchStart) await opts.onDispatchStart();
      return { sent: false, blocked: true, code: 'SOME_DEFINITE_FAILURE' };
    });
    await withServer(async (baseUrl) => { await send(baseUrl); });
    expect(insertAttemptSpy).toHaveBeenCalled();
    expect(deleteAttemptSpy).toHaveBeenCalledWith('attempt-99');
  });

  test('a real provider send keeps the attempt row (no cleanup call)', async () => {
    sendCustomerMessage.mockImplementation(async (opts) => {
      if (opts.onDispatchStart) await opts.onDispatchStart();
      return { sent: true, deliveryOutcome: 'accepted', providerMessageId: 'SM-real' };
    });
    await withServer(async (baseUrl) => { await send(baseUrl); });
    expect(insertAttemptSpy).toHaveBeenCalled();
    expect(deleteAttemptSpy).not.toHaveBeenCalled();
  });

  test('an ambiguous provider outcome keeps the attempt row (no cleanup call)', async () => {
    sendCustomerMessage.mockImplementation(async (opts) => {
      if (opts.onDispatchStart) await opts.onDispatchStart();
      return { sent: false, retryable: true, deliveryOutcome: 'uncertain' };
    });
    await withServer(async (baseUrl) => { await send(baseUrl); });
    expect(insertAttemptSpy).toHaveBeenCalled();
    expect(deleteAttemptSpy).not.toHaveBeenCalled();
  });

  test('a plain reply with no consultation link never touches the attempt marker', async () => {
    bearerSpy.mockResolvedValue({ ok: true }); // no consultationLeadId
    sendCustomerMessage.mockResolvedValue({ sent: true, providerMessageId: 'SM-plain' });
    await withServer(async (baseUrl) => {
      await send(baseUrl, { body: 'Running a bit late today.' });
    });
    const { onDispatchStart, onDispatchAbort, onDispatchRejected } = sendCustomerMessage.mock.calls[0][0];
    expect(onDispatchStart).toBeUndefined();
    expect(onDispatchAbort).toBeUndefined();
    expect(onDispatchRejected).toBeUndefined();
    expect(insertAttemptSpy).not.toHaveBeenCalled();
  });
});

// Owner 2026-11-02, "SMS Like Button" option B: the office's
// like texts a thumbs-up back through the composer's own send handler.
describe('POST /messages/:id/like', () => {
  const officeLike = require('../services/sms-office-like');
  const MESSAGE_ID = 'bbbbbbbb-2222-4222-8222-222222222222';
  const target = (overrides = {}) => ({
    id: MESSAGE_ID,
    direction: 'inbound',
    body: 'Thanks, see you Tuesday!',
    createdAt: new Date('2026-11-02T16:15:00Z'),
    twilioSid: 'SM-in',
    metadata: {},
    contactPhone: '+15551234567',
    ourEndpoint: '+19413187612',
    peer: '5551234567',
    recipientCustomerId: null,
    ...overrides,
  });
  const claim = { status: 'sending', token: 'tok-1', by_id: 'admin-1', by_name: 'Adam', at: '2026-11-02T16:16:00.000Z' };
  const like = (baseUrl, token = 'admin') => fetch(`${baseUrl}/admin/communications/messages/${MESSAGE_ID}/like`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: '{}',
  });

  beforeEach(() => {
    jest.clearAllMocks();
    db.mockReset();
    db.mockImplementation(() => makeUniversalBuilder());
    officeLike.loadLikeTarget.mockResolvedValue(target());
    officeLike.newerThreadMessageExists.mockResolvedValue(false);
    officeLike.claimOfficeLike.mockResolvedValue(claim);
  });
  test('a like sends one thumbs-up through the composer send, then marks the text sent', async () => {
    sendCustomerMessage.mockResolvedValue({ sent: true, deliveryOutcome: 'accepted', providerMessageId: 'SM-like' });
    await withServer(async (baseUrl) => {
      const res = await like(baseUrl);
      const body = await res.json();
      expect(res.status).toBe(200);
      expect(body).toEqual({ success: true, officeLike: { status: 'sent', by: 'Adam', at: claim.at } });
    });
    expect(sendCustomerMessage).toHaveBeenCalledTimes(1);
    const sent = sendCustomerMessage.mock.calls[0][0];
    expect(sent).toMatchObject({ to: '+15551234567', body: '\u{1F44D}', channel: 'sms', entryPoint: 'admin_communications_manual_sms' });
    expect(officeLike.claimOfficeLike).toHaveBeenCalledWith(db, MESSAGE_ID, { technicianId: 'admin-1', name: undefined });
    expect(officeLike.finishOfficeLike).toHaveBeenCalledWith(db, MESSAGE_ID, 'tok-1', 'sent');

    // The provider-boundary check: any newer text since the click stops the send
    // (no reservation row here: the reply lanes are dark in this suite).
    expect(typeof sent.providerPreSendCheck).toBe('function');
    officeLike.newerThreadMessageExists.mockResolvedValueOnce(true);
    await expect(sent.providerPreSendCheck({ dbi: 'held-trx' })).resolves.toMatchObject({ ok: false, code: 'like_target_changed' });
    expect(officeLike.newerThreadMessageExists).toHaveBeenLastCalledWith('held-trx', expect.objectContaining({ id: MESSAGE_ID }), { excludeLogIds: [] });
    await expect(sent.providerPreSendCheck({ dbi: 'held-trx' })).resolves.toEqual({ ok: true });
  });

  test('with a reply lane armed, the boundary check leaves out exactly this send\'s reservation row', async () => {
    mockGates.gratitudeActivatedAt = new Date('2026-09-24T12:00:00Z');
    try {
      sendCustomerMessage.mockImplementation(async (opts) => {
        await opts.providerPreSendCheck({ dbi: 'held-trx' });
        return { sent: true, deliveryOutcome: 'accepted', providerMessageId: 'SM-like' };
      });
      await withServer(async (baseUrl) => {
        expect((await like(baseUrl)).status).toBe(200);
      });
      expect(suggestMode.createReplyHoldingReservation).toHaveBeenCalledTimes(1);
      expect(officeLike.newerThreadMessageExists).toHaveBeenLastCalledWith(
        'held-trx', expect.objectContaining({ id: MESSAGE_ID }), { excludeLogIds: ['44444444-4444-4444-8444-444444444444'] },
      );
    } finally {
      mockGates.gratitudeActivatedAt = null;
    }
  });

  test('a newer text in the thread refuses the like before any claim or send', async () => {
    officeLike.newerThreadMessageExists.mockResolvedValue(true);
    await withServer(async (baseUrl) => {
      const res = await like(baseUrl);
      expect(res.status).toBe(409);
      expect((await res.json()).error).toBe(officeLike.NEWER_MESSAGE_REFUSAL);
    });
    expect(officeLike.claimOfficeLike).not.toHaveBeenCalled();
    expect(sendCustomerMessage).not.toHaveBeenCalled();
  });

  test.each([
    ['our own text', { direction: 'outbound' }, 'Only a customer text can get a like.'],
    ['a customer reaction', { body: 'Liked \u201cSee you Tuesday\u201d' }, 'This text is a reaction. It cannot get a like.'],
    ['a text liked already', { metadata: { office_like: { status: 'sent' } } }, 'This text already has a like.'],
  ])('%s is refused with 409 and nothing is sent', async (_label, overrides, error) => {
    officeLike.loadLikeTarget.mockResolvedValue(target(overrides));
    await withServer(async (baseUrl) => {
      const res = await like(baseUrl);
      expect(res.status).toBe(409);
      expect((await res.json()).error).toBe(error);
    });
    expect(officeLike.claimOfficeLike).not.toHaveBeenCalled();
    expect(sendCustomerMessage).not.toHaveBeenCalled();
  });

  test('a second click loses the claim and sends nothing', async () => {
    officeLike.claimOfficeLike.mockResolvedValue(null);
    await withServer(async (baseUrl) => {
      const res = await like(baseUrl);
      expect(res.status).toBe(409);
      expect((await res.json()).error).toBe('This text already has a like.');
    });
    expect(sendCustomerMessage).not.toHaveBeenCalled();
  });

  test('a blocked send hands the like back and returns the send error', async () => {
    sendCustomerMessage.mockResolvedValue({ sent: false, blocked: true, code: 'SMS_OPTED_OUT', reason: 'Recipient has opted out of SMS' });
    await withServer(async (baseUrl) => {
      const res = await like(baseUrl);
      expect(res.status).toBe(422);
      expect((await res.json())).toMatchObject({ error: 'Recipient has opted out of SMS', code: 'SMS_OPTED_OUT' });
    });
    expect(officeLike.finishOfficeLike).toHaveBeenCalledWith(db, MESSAGE_ID, 'tok-1', 'not_sent');
  });

  test('an uncertain provider outcome keeps the like, so a second click cannot send a second thumbs-up', async () => {
    sendCustomerMessage.mockResolvedValue({ sent: false, retryable: true, deliveryOutcome: 'uncertain' });
    await withServer(async (baseUrl) => {
      const res = await like(baseUrl);
      expect(res.status).toBe(422);
    });
    expect(officeLike.finishOfficeLike).toHaveBeenCalledWith(db, MESSAGE_ID, 'tok-1', 'uncertain');
  });

  test('a send that throws with no provider outcome keeps the like as uncertain', async () => {
    sendCustomerMessage.mockRejectedValue(new Error('socket hang up'));
    await withServer(async (baseUrl) => {
      const res = await like(baseUrl);
      expect(res.status).toBe(500);
    });
    expect(officeLike.finishOfficeLike).toHaveBeenCalledWith(db, MESSAGE_ID, 'tok-1', 'uncertain');
  });

  test('a suppressed send answers 200 with nothing delivered: the like is handed back and the click hears why', async () => {
    sendCustomerMessage.mockResolvedValue({ sent: true, providerMessageId: 'gate-blocked' });
    await withServer(async (baseUrl) => {
      const res = await like(baseUrl);
      expect(res.status).toBe(422);
      expect((await res.json()).error).toBe('The thumbs-up was not sent, so the text has no like.');
    });
    expect(officeLike.finishOfficeLike).toHaveBeenCalledWith(db, MESSAGE_ID, 'tok-1', 'not_sent');
  });

  test.each([
    ['a real provider send', { status: 200, json: { sent: true, deliveryOutcome: 'accepted', providerMessageId: 'SM-1' } }, null, 'sent'],
    ['a suppressed send', { status: 200, json: { sent: true, providerMessageId: 'owner-silence' } }, null, 'not_sent'],
    ['a blocked send', { status: 422, json: { sent: false, blocked: true, code: 'SMS_OPTED_OUT' } }, null, 'not_sent'],
    ['an uncertain outcome', { status: 422, json: { sent: false, retryable: true, deliveryOutcome: 'uncertain' } }, null, 'uncertain'],
    ['a refusal before any send', { status: 409, json: { error: 'refused', code: 'like_applicant_thread' } }, null, 'not_sent'],
    ['an error with no provider outcome', null, new Error('socket hang up'), 'uncertain'],
    ['an error after a definite non-send', null, Object.assign(new Error('rejected'), { providerOutcome: { sent: false, deliveryOutcome: 'not_sent' } }), 'not_sent'],
    ['an error after the provider took it', null, Object.assign(new Error('late'), { providerOutcome: { sent: true, deliveryOutcome: 'accepted', providerMessageId: 'SM-2' } }), 'sent'],
  ])('the send verdict for %s', (_label, reply, err, verdict) => {
    expect(communicationsRouter._officeLikeSendVerdict(reply, err)).toBe(verdict);
  });

  test('a job applicant thread refuses the like before any send, and hands the like back', async () => {
    const { isRecruitingPhone } = require('../utils/recruiting-thread-scope');
    isRecruitingPhone.mockResolvedValueOnce(true);
    await withServer(async (baseUrl) => {
      const res = await like(baseUrl);
      expect(res.status).toBe(409);
      expect((await res.json()).code).toBe('like_applicant_thread');
    });
    expect(sendCustomerMessage).not.toHaveBeenCalled();
    expect(officeLike.finishOfficeLike).toHaveBeenCalledWith(db, MESSAGE_ID, 'tok-1', 'not_sent');
  });

  test('a technician gets the composer\'s own scope answer before any write', async () => {
    // A text with no customer behind it: 403, as the composer answers.
    await withServer(async (baseUrl) => {
      const res = await like(baseUrl, 'tech');
      expect(res.status).toBe(403);
    });
    // A customer who is not on the technician's route: 404, existence does not leak.
    officeLike.loadLikeTarget.mockResolvedValue(target({ recipientCustomerId: 'customer-elsewhere' }));
    db.mockImplementation(() => {
      const builder = makeUniversalBuilder();
      builder.whereNotIn = jest.fn(() => builder);
      return builder;
    });
    await withServer(async (baseUrl) => {
      const res = await like(baseUrl, 'tech');
      expect(res.status).toBe(404);
    });
    expect(officeLike.claimOfficeLike).not.toHaveBeenCalled();
    expect(sendCustomerMessage).not.toHaveBeenCalled();
  });

  test('the log carries the office like and customer likes, without the claim token', async () => {
    db.mockReturnValue(makeQueryBuilder([
      smsMessageRow({ id: 'in-1', body: 'Thanks!', metadata: { office_like: { ...claim, status: 'sent' } } }),
      smsMessageRow({ id: 'in-2', body: 'Liked \u201cSee you Tuesday\u201d', message_type: 'sms_reaction' }),
      smsMessageRow({ id: 'in-3', body: 'Liked \u201cDo you want the Tuesday slot?\u201d' }),
    ]));
    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/communications/log`, { headers: { Authorization: 'Bearer admin' } });
      const body = await res.json();
      expect(res.status).toBe(200);
      expect(body.messages[0].officeLike).toEqual({ status: 'sent', by: 'Adam', at: claim.at });
      expect(JSON.stringify(body)).not.toContain('tok-1');
      expect(body.messages[1].customerReaction).toEqual({ emoji: '\u{1F44D}', removed: false, target: 'See you Tuesday' });
      // A like that raised an alert (stored as an ordinary inbound text) is not folded away.
      expect(body.messages[2].customerReaction).toBeNull();
    });
  });


});
