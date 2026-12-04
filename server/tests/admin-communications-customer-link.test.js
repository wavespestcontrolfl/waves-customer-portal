/**
 * POST /admin/communications/customer-link — the Insert Link sheet's other
 * per-customer links (review_request | pay_balance | estimate | referral |
 * autopay_setup).
 * Pins the same fail-closed recipient contract as /reschedule-link
 * (admin-only, full 10-digit phone, kind allowlist), which builder each kind
 * dispatches to (account ids vs the phone-owning primary id), the response
 * shape. Builder internals
 * are covered by their own services — mocked here.
 */

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';

jest.mock('../models/db', () => {
  const fn = jest.fn();
  fn.transaction = jest.fn(async (cb) => cb(fn));
  return fn;
});
jest.mock('../services/twilio', () => ({}));
jest.mock('../services/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, res, next) => {
    const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    const role = token === 'admin' ? 'admin' : token === 'tech' ? 'technician' : null;
    if (!role) return res.status(401).json({ error: 'Admin authentication required' });
    req.technician = { id: `${role}-1`, role };
    req.technicianId = `${role}-1`;
    req.techRole = role;
    return next();
  },
  requireTechOrAdmin: (_req, _res, next) => next(),
  // Mirrors the real middleware: 403 for any non-admin staff role.
  requireAdmin: (req, res, next) => (
    req.techRole !== 'admin'
      ? res.status(403).json({ error: 'Admin access required' })
      : next()
  ),
}));
jest.mock('../services/messaging/send-customer-message', () => ({
  sendCustomerMessage: jest.fn(),
}));
jest.mock('../services/sms-media', () => ({
  mediaFromOutboundAttachments: jest.fn(() => []),
  signMediaForClient: jest.fn(async (media) => media),
}));
jest.mock('../services/twilio-failure-alerts', () => ({
  alertTwilioFailure: jest.fn(),
}));
jest.mock('../services/sms-suggest-mode', () => ({
  SUGGEST_WORKFLOW: 'sms_house_voice_suggest',
  HUMAN_REPLY_TYPES: ['manual', 'ai_approved', 'ai_revised'],
  revertDraftsToShadow: jest.fn(async () => 0),
  markSuggestionScheduled: jest.fn(async () => 1),
  parkThreadSuggestions: jest.fn(async () => []),
  reopenScheduledSuggestions: jest.fn(async () => 0),
  ignoreParkedSuggestions: jest.fn(async () => 0),
  lockSuggestThread: jest.fn(async () => {}),
}));
jest.mock('../services/sms-auto-send', () => ({
  hasActiveAutoSendClaim: jest.fn(async () => false),
}));
jest.mock('../config/feature-gates', () => ({ reviewAskAfterReportLive: () => false,
  isEnabled: () => true,
  gateEnvTimestamp: () => null,
  gates: {},
  logGateStatus: jest.fn(),
}));
jest.mock('@anthropic-ai/sdk', () => (
  jest.fn().mockImplementation(() => ({
    messages: { create: jest.fn() },
  }))
));
jest.mock('../services/composer-customer-links', () => ({
  REVIEW_GATE_REASONS: jest.requireActual('../services/composer-customer-links').REVIEW_GATE_REASONS,
  buildReviewRequestLink: jest.fn(),
  buildPayBalanceLink: jest.fn(),
  buildLatestEstimateLink: jest.fn(),
  buildReferralLink: jest.fn(),
  buildConsultationLink: jest.fn(),
  buildAutopaySetupLink: jest.fn(),
  buildAppointmentPageLink: jest.fn(),
  buildCardRequestLink: jest.fn(),
  buildPrepGuideLink: jest.fn(),
  buildServiceReportLink: jest.fn(),
  buildContractSigningLink: jest.fn(),
  buildStatementLink: jest.fn(),
  buildReceiptLink: jest.fn(),
  buildProjectReportLink: jest.fn(),
}));
// Consultation's lead-only fallback (an unconverted lead with no customers
// row) calls this directly, bypassing composer-customer-links entirely.
jest.mock('../services/lead-consultation-link', () => ({
  buildLeadConsultationSmsLine: jest.fn(),
}));
jest.mock('../services/invoice-receipt-resend', () => ({ sendInvoiceReceipt: jest.fn() }));
jest.mock('../services/prep-guide-sender', () => ({
  isSupportedPestType: () => true,
  isSupportedChannel: () => true,
  sendPrepToCustomer: jest.fn(),
}));
// The card funnel's own live-status set — the route narrows its visit pick to it.
jest.mock('../services/appointment-card-request', () => ({ LIVE_VISIT_STATUSES: ['pending', 'confirmed'] }));
// The owed review-email retry runs under the review-send lock; `held` lets a
// test see the lock around the send.
jest.mock('../utils/cron-lock', () => {
  const lock = { held: false };
  lock.runExclusive = jest.fn(async (_key, fn) => {
    lock.held = true;
    try { return await fn(); } finally { lock.held = false; }
  });
  lock.wasLockSkipped = (r) => r?.skipped === true;
  return lock;
});
jest.mock('../services/review-request', () => ({
  sendGatedAsk: jest.fn(),
  findInlineAwaitingEmail: jest.fn(async () => null),
  sendInlineEmailCopy: jest.fn(),
}));

const express = require('express');
const db = require('../models/db');
const communicationsRouter = require('../routes/admin-communications');
const builders = require('../services/composer-customer-links');
const { buildLeadConsultationSmsLine } = require('../services/lead-consultation-link');
const ReviewService = require('../services/review-request');

const CUSTOMER_UUID = '3f2b8c4e-9d1a-4f6b-8e2c-5a7d9b1c3e5f';
// leadId is UUID-format-gated (pre-push Codex P2) — the consultation
// lead-only fallback tests below use real UUID shapes, not bare strings.
const LEAD_UUID_2 = 'b2b2b2b2-2222-4222-8222-222222222222';
const LEAD_UUID_3 = 'c3c3c3c3-3333-4333-8333-333333333333';
const LEAD_UUID_4 = 'd4d4d4d4-4444-4444-8444-444444444444';

function makeCustomersBuilder({ firstRow = null, selectResults = [] } = {}) {
  const queue = [...selectResults];
  const inner = {
    where: jest.fn(() => inner),
    orWhere: jest.fn(() => inner),
  };
  const b = { inner };
  b.where = jest.fn((...a) => {
    if (typeof a[0] === 'function') a[0](inner);
    return b;
  });
  b.whereNull = jest.fn(() => b);
  b.whereIn = jest.fn(() => b);
  b.whereRaw = jest.fn(() => b);
  b.first = jest.fn(() => Promise.resolve(firstRow));
  b.select = jest.fn(() => Promise.resolve(queue.length ? queue.shift() : []));
  return b;
}

function makeReviewRequestsBuilder(firstRow = null) {
  const b = {};
  b.where = jest.fn(() => b);
  b.first = jest.fn(() => Promise.resolve(firstRow));
  return b;
}

function appServer() {
  const app = express();
  app.use(express.json());
  app.use('/admin/communications', communicationsRouter);
  app.use((err, _req, res, _next) => {
    res.status(err.status || 500).json({ error: err.message });
  });
  const server = app.listen(0);
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  return { server, baseUrl };
}

async function withServer(fn) {
  const { server, baseUrl } = appServer();
  try {
    return await fn(baseUrl);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

function post(baseUrl, path, body, token = 'admin') {
  return fetch(`${baseUrl}/admin/communications/${path}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
}

// Phone-only resolution issues four customers selects in order: exact-match
// rows, account expansion, firstNameForPhone, the primary-id phone rows.
function soloCustomer(id = CUSTOMER_UUID, firstName = 'PersonA') {
  return makeCustomersBuilder({
    selectResults: [
      [{ id, account_id: id }],
      [{ id }],
      [{ first_name: firstName }],
      [{ id }],
    ],
  });
}

// scheduled_services: the shared soonestUpcomingVisit pick (whereIn/where/
// orderBy/limit/offset chain ending in select).
function makeVisitsBuilder(rows = []) {
  const b = {};
  for (const m of ['whereIn', 'where', 'orderBy', 'limit', 'offset']) b[m] = jest.fn(() => b);
  b.select = jest.fn(() => Promise.resolve(rows));
  return b;
}

// leads: consultation's lead-only fallback (resolveConsultationLeadOnly).
// `rows` is consumed in call order across the two possible db('leads')
// queries: the explicit leadId lookup (terminal .first(), one row or
// null) and the open-lead-by-phone fallback (terminal .select() after
// .whereIn/.limit(2), an ARRAY — up to two rows, so ambiguity can be
// judged without a third query). Each call takes the next queued value;
// .first() returns it as-is, .select() wraps a truthy value as a
// one-element array (or [] for null/undefined) — a test that wants the
// ambiguous-match case queues an array of 2+ rows directly. The last
// value repeats once exhausted, so a single-row array covers a test that
// only ever makes one call.
function makeLeadsBuilder(rows = [null]) {
  const queue = [...rows];
  const next = () => (queue.length > 1 ? queue.shift() : queue[0]);
  const b = {};
  b.where = jest.fn(() => b);
  b.whereNull = jest.fn(() => b);
  b.whereRaw = jest.fn(() => b);
  b.whereIn = jest.fn(() => b);
  b.orderBy = jest.fn(() => b);
  b.limit = jest.fn(() => b);
  b.first = jest.fn(async () => next());
  b.select = jest.fn(async () => {
    const value = next();
    if (value == null) return [];
    return Array.isArray(value) ? value : [value];
  });
  return b;
}

function wireDb({ customers, reviewRequests = makeReviewRequestsBuilder(), visits = makeVisitsBuilder(), leads = makeLeadsBuilder() }) {
  db.mockImplementation((table) => {
    if (table === 'customers') return customers;
    if (table === 'scheduled_services') return visits;
    if (table === 'leads') return leads;
    return reviewRequests;
  });
}

describe('POST /admin/communications/customer-link', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    db.mockReset();
  });

  test('403 for technicians — minting customer links is admin-only', async () => {
    await withServer(async (baseUrl) => {
      const res = await post(baseUrl, 'customer-link', { phone: '+15551234567', kind: 'referral' }, 'tech');
      expect(res.status).toBe(403);
      expect(db).not.toHaveBeenCalled();
    });
  });

  test('400 on an unknown kind and on a missing/partial phone', async () => {
    await withServer(async (baseUrl) => {
      const badKind = await post(baseUrl, 'customer-link', { phone: '+15551234567', kind: 'password_reset' });
      expect(badKind.status).toBe(400);
      expect((await badKind.json()).error).toMatch(/kind must be one of/);

      const noPhone = await post(baseUrl, 'customer-link', { kind: 'referral' });
      expect(noPhone.status).toBe(400);
      expect((await noPhone.json()).error).toMatch(/full 10-digit/);
      expect(db).not.toHaveBeenCalled();
    });
  });

  test('referral: dispatches the phone-owning customer id and returns url/line/firstName', async () => {
    wireDb({ customers: soloCustomer() });
    builders.buildReferralLink.mockResolvedValue({
      url: 'https://portal.wavespestcontrol.com/r/WAVES-ABC12345',
      line: 'Know someone who needs pest control? Share Waves here: https://portal.wavespestcontrol.com/r/WAVES-ABC12345\n\n',
    });
    await withServer(async (baseUrl) => {
      const res = await post(baseUrl, 'customer-link', { phone: '+15551234567', kind: 'referral' });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(builders.buildReferralLink).toHaveBeenCalledWith(CUSTOMER_UUID);
      expect(body.kind).toBe('referral');
      expect(body.firstName).toBe('PersonA');
      expect(body.url).toContain('/r/WAVES-ABC12345');
      expect(body.line).toContain('Share Waves here');
    });
  });

  // lead-inspection-link-scope.md §4 — dark behind GATE_LEAD_INSPECTION_LINK.
  describe('consultation', () => {
    test('dispatches the phone-owning customer id (no leadId override) and returns url/line/firstName', async () => {
      wireDb({ customers: soloCustomer() });
      builders.buildConsultationLink.mockResolvedValue({
        url: 'https://waves.link/l/abc123',
        line: "Hi PersonA, it's Waves. Pick a time for us to stop by for a free consultation: https://waves.link/l/abc123\n\nOr reply here and we'll set it up.\n\nReply STOP to opt out.\n\n",
        standalone: true,
      });
      await withServer(async (baseUrl) => {
        const res = await post(baseUrl, 'customer-link', { phone: '+15551234567', kind: 'consultation' });
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(builders.buildConsultationLink).toHaveBeenCalledWith(CUSTOMER_UUID);
        expect(body.kind).toBe('consultation');
        expect(body.firstName).toBe('PersonA');
        expect(body.url).toContain('waves.link/l/abc123');
        expect(body.standalone).toBe(true);
        // Pre-push Codex P1: consultation is in OWNER_RIDES_BACK_KINDS — an
        // operator who typed the phone without picking the search result
        // still gets the resolved customerId back, so the eventual /sms
        // send carries it and applies that customer's own consent policy
        // instead of going out as an unverified conversational lead.
        expect(body.customerId).toBe(CUSTOMER_UUID);
      });
    });

    // Codex #4709 r15 P2: the customer path takes no lead override.
    test('a leadId on the customer path is ignored — the builder gets only the customer', async () => {
      wireDb({ customers: soloCustomer() });
      builders.buildConsultationLink.mockResolvedValue({
        url: 'https://waves.link/l/abc123',
        line: 'line\n\n',
      });
      await withServer(async (baseUrl) => {
        const res = await post(baseUrl, 'customer-link', {
          phone: '+15551234567',
          kind: 'consultation',
          leadId: 'lead-uuid-1',
        });
        expect(res.status).toBe(200);
        expect(builders.buildConsultationLink).toHaveBeenCalledWith(CUSTOMER_UUID);
      });
    });

    test('gate off (or no lead on file): 404 with the builder\'s reason, same shape as every other kind', async () => {
      wireDb({ customers: soloCustomer() });
      builders.buildConsultationLink.mockResolvedValue({
        url: null,
        line: '',
        reason: 'Consultation links are switched off (GATE_LEAD_INSPECTION_LINK)',
      });
      await withServer(async (baseUrl) => {
        const res = await post(baseUrl, 'customer-link', { phone: '+15551234567', kind: 'consultation' });
        expect(res.status).toBe(404);
        expect((await res.json()).error).toBe('Consultation links are switched off (GATE_LEAD_INSPECTION_LINK)');
      });
    });

    // GH Codex P1: an unconverted lead has no customers row at all —
    // resolveComposerRecipient's customer-only lookup must not be the last
    // word for this kind.
    describe('lead-only fallback (no customers row for this phone)', () => {
      test('a lead with no customer_id still gets a link (no leadId override needed)', async () => {
        wireDb({
          customers: makeCustomersBuilder(), // no customer on file for this number
          leads: makeLeadsBuilder([{ id: 'lead-1', first_name: 'Jamie', phone: '+15551234567' }]),
        });
        buildLeadConsultationSmsLine.mockResolvedValue({
          url: 'https://waves.link/l/lead1',
          line: "Hi Jamie, it's Waves. Pick a time...\n\n",
          standalone: true,
        });
        await withServer(async (baseUrl) => {
          const res = await post(baseUrl, 'customer-link', { phone: '+15551234567', kind: 'consultation' });
          expect(res.status).toBe(200);
          const body = await res.json();
          expect(buildLeadConsultationSmsLine).toHaveBeenCalledWith('lead-1', 'Jamie');
          expect(builders.buildConsultationLink).not.toHaveBeenCalled();
          expect(body.kind).toBe('consultation');
          expect(body.firstName).toBe('Jamie');
          expect(body.url).toContain('waves.link/l/lead1');
          expect(body.standalone).toBe(true);
        });
      });

      test('a leadId whose phone does not match the destination is rejected — 404 with a reason, no link, and the phone-based lookup never runs', async () => {
        const leads = makeLeadsBuilder([{ id: 'lead-2', first_name: 'Robin', phone: '+19995551234', status: 'new', converted_at: null }]);
        wireDb({ customers: makeCustomersBuilder(), leads });
        await withServer(async (baseUrl) => {
          const res = await post(baseUrl, 'customer-link', {
            phone: '+15551234567',
            kind: 'consultation',
            leadId: LEAD_UUID_2,
          });
          expect(res.status).toBe(404);
          expect((await res.json()).error).toMatch(/does not match/i);
          expect(buildLeadConsultationSmsLine).not.toHaveBeenCalled();
          expect(builders.buildConsultationLink).not.toHaveBeenCalled();
          // Only the leadId lookup ran — never fell through to a phone-based
          // second query that could mint a different lead's link.
          expect(leads.first).toHaveBeenCalledTimes(1);
          expect(leads.select).not.toHaveBeenCalled();
        });
      });

      // Codex #4709 r10 P1: a stale explicit selection is refused — never
      // permission to pick some other open lead on this number.
      test('a stale/deleted leadId (resolves to no lead) is refused with 404, never swapped for another lead', async () => {
        wireDb({
          customers: makeCustomersBuilder(),
          leads: makeLeadsBuilder([null, { id: 'lead-3', first_name: 'Sam', phone: '+15551234567' }]),
        });
        await withServer(async (baseUrl) => {
          const res = await post(baseUrl, 'customer-link', {
            phone: '+15551234567',
            kind: 'consultation',
            leadId: LEAD_UUID_3,
          });
          expect(res.status).toBe(404);
          expect(buildLeadConsultationSmsLine).not.toHaveBeenCalled();
        });
      });

      // Codex #4709 r14 P1: a selected customer that went stale is reported,
      // never replaced by a lead on the same phone.
      test('a stale selected customerId is a 404, never the lead-only fallback', async () => {
        wireDb({
          customers: makeCustomersBuilder(),
          leads: makeLeadsBuilder([{ id: 'lead-1', first_name: 'Jamie', phone: '+15551234567' }]),
        });
        await withServer(async (baseUrl) => {
          const res = await post(baseUrl, 'customer-link', {
            phone: '+15551234567',
            kind: 'consultation',
            customerId: '11111111-2222-4333-8444-555555555555',
          });
          expect(res.status).toBe(404);
          expect(buildLeadConsultationSmsLine).not.toHaveBeenCalled();
        });
      });

      // Pre-push Codex P2: a malformed leadId must 400 before either leads
      // query, never fall through to the phone-only lookup as if no
      // override had been supplied.
      test('a malformed (non-UUID) leadId is rejected with 400 before any leads query', async () => {
        const leads = makeLeadsBuilder([{ id: 'lead-1', first_name: 'Jamie', phone: '+15551234567' }]);
        wireDb({ customers: makeCustomersBuilder(), leads });
        await withServer(async (baseUrl) => {
          const res = await post(baseUrl, 'customer-link', {
            phone: '+15551234567',
            kind: 'consultation',
            leadId: 'not-a-real-uuid',
          });
          expect(res.status).toBe(400);
          expect((await res.json()).error).toMatch(/leadId/i);
          expect(leads.first).not.toHaveBeenCalled();
          expect(leads.select).not.toHaveBeenCalled();
          expect(buildLeadConsultationSmsLine).not.toHaveBeenCalled();
        });
      });

      // Pre-push Codex P1: the fallback used to accept ANY non-deleted lead
      // by id — a converted/closed lead (already a real customer, or lost/
      // disqualified/etc.) must be refused, not silently minted a link for.
      test('a converted lead, named explicitly by id, is refused — no link, no fallback substitution', async () => {
        const leads = makeLeadsBuilder([{ id: 'lead-4', first_name: 'Won', phone: '+15551234567', status: 'won', converted_at: new Date('2026-01-01') }]);
        wireDb({ customers: makeCustomersBuilder(), leads });
        await withServer(async (baseUrl) => {
          const res = await post(baseUrl, 'customer-link', {
            phone: '+15551234567',
            kind: 'consultation',
            leadId: LEAD_UUID_4,
          });
          expect(res.status).toBe(404);
          expect((await res.json()).error).toMatch(/already converted or closed/i);
          expect(buildLeadConsultationSmsLine).not.toHaveBeenCalled();
          expect(leads.select).not.toHaveBeenCalled();
        });
      });

      // Pre-push Codex P1: the phone-only fallback used to .first() the
      // newest match without checking whether the phone was ambiguous.
      test('two open leads share the phone and no leadId was given: refused rather than silently picking the newest', async () => {
        wireDb({
          customers: makeCustomersBuilder(),
          leads: makeLeadsBuilder([[
            { id: 'lead-5', first_name: 'Newer', phone: '+15551234567' },
            { id: 'lead-6', first_name: 'Older', phone: '+15551234567' },
          ]]),
        });
        await withServer(async (baseUrl) => {
          const res = await post(baseUrl, 'customer-link', { phone: '+15551234567', kind: 'consultation' });
          expect(res.status).toBe(409);
          expect((await res.json()).error).toBe('multiple leads share this number; pick the lead');
          expect(buildLeadConsultationSmsLine).not.toHaveBeenCalled();
        });
      });

      test('no customer AND no lead on this number: the original customer-not-found 404', async () => {
        wireDb({ customers: makeCustomersBuilder(), leads: makeLeadsBuilder([null]) });
        await withServer(async (baseUrl) => {
          const res = await post(baseUrl, 'customer-link', { phone: '+15551234567', kind: 'consultation' });
          expect(res.status).toBe(404);
          expect((await res.json()).error).toBe('No customer found for that number');
          expect(buildLeadConsultationSmsLine).not.toHaveBeenCalled();
        });
      });
    });
  });

  test('autopay_setup: dispatches the phone-owning customer id (Auto Pay is per row)', async () => {
    wireDb({ customers: soloCustomer() });
    builders.buildAutopaySetupLink.mockResolvedValue({
      url: 'https://portal.wavespestcontrol.com/secure/tok123',
      line: 'Hi PersonA! Set up Auto Pay for your Waves service here: https://portal.wavespestcontrol.com/secure/tok123\n\n',
      standalone: true,
    });
    await withServer(async (baseUrl) => {
      const res = await post(baseUrl, 'customer-link', { phone: '+15551234567', kind: 'autopay_setup' });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(builders.buildAutopaySetupLink).toHaveBeenCalledWith(CUSTOMER_UUID);
      expect(body.kind).toBe('autopay_setup');
      expect(body.url).toContain('/secure/tok123');
      expect(body.line).toContain('Set up Auto Pay');
      // The resolved owner rides back so the composer selects it and the
      // /sms send carries customerId; the line is inserted as-is.
      expect(body.customerId).toBe(CUSTOMER_UUID);
      expect(body.standalone).toBe(true);
    });
  });

  test('autopay_setup: 409 when the phone belongs to more than one sibling — with or without a customerId', async () => {
    // Two rows on one account share the number: referral falls back to the
    // sorted first id, but Auto Pay must never guess (a consented card can
    // enroll on the spot). A body customerId is no proof of an operator
    // pick (thread open auto-fills it), so the check applies either way.
    const siblingsSharingPhone = () => makeCustomersBuilder({
      selectResults: [
        [{ id: 'aaaa1111-0000-4000-8000-000000000001', account_id: 'acct-1' }, { id: 'aaaa1111-0000-4000-8000-000000000002', account_id: 'acct-1' }],
        [{ id: 'aaaa1111-0000-4000-8000-000000000001' }, { id: 'aaaa1111-0000-4000-8000-000000000002' }],
        [{ first_name: 'PersonA' }],
        [{ id: 'aaaa1111-0000-4000-8000-000000000001' }, { id: 'aaaa1111-0000-4000-8000-000000000002' }],
      ],
    });
    wireDb({ customers: siblingsSharingPhone() });
    await withServer(async (baseUrl) => {
      const res = await post(baseUrl, 'customer-link', { phone: '+15551234567', kind: 'autopay_setup' });
      expect(res.status).toBe(409);
      expect((await res.json()).error).toMatch(/profile instead/);
      expect(builders.buildAutopaySetupLink).not.toHaveBeenCalled();
    });
    // Explicit customerId path: the selected-customer branch issues a
    // customers.first() then the account expansion select, then the
    // firstName select, then the shared-phone rows.
    const picked = makeCustomersBuilder({
      firstRow: { id: 'aaaa1111-0000-4000-8000-000000000001', phone: '+15551234567', account_id: 'acct-1' },
      selectResults: [
        [{ id: 'aaaa1111-0000-4000-8000-000000000001' }, { id: 'aaaa1111-0000-4000-8000-000000000002' }],
        [{ first_name: 'PersonA' }],
        [{ id: 'aaaa1111-0000-4000-8000-000000000001' }, { id: 'aaaa1111-0000-4000-8000-000000000002' }],
      ],
    });
    wireDb({ customers: picked });
    await withServer(async (baseUrl) => {
      const res = await post(baseUrl, 'customer-link', {
        phone: '+15551234567', customerId: 'aaaa1111-0000-4000-8000-000000000001', kind: 'autopay_setup',
      });
      expect(res.status).toBe(409);
      expect(builders.buildAutopaySetupLink).not.toHaveBeenCalled();
    });
  });

  test('autopay_setup: auto_secured answers 200 with autoSecured and no url — a success, not a 404', async () => {
    wireDb({ customers: soloCustomer() });
    builders.buildAutopaySetupLink.mockResolvedValue({ url: null, line: '', autoSecured: true });
    await withServer(async (baseUrl) => {
      const res = await post(baseUrl, 'customer-link', { phone: '+15551234567', kind: 'autopay_setup' });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body).toMatchObject({ kind: 'autopay_setup', url: null, autoSecured: true, firstName: 'PersonA' });
    });
  });

  test('receipt + project_report: dispatch the whole account id set; both ride the owner back (account-scoped customer bearers — /sms applies the recipient\'s consent policy)', async () => {
    wireDb({ customers: soloCustomer() });
    builders.buildReceiptLink.mockResolvedValue({ url: 'https://portal.wavespestcontrol.com/receipt/abc', line: 'Here is your receipt for invoice INV-1: https://portal.wavespestcontrol.com/receipt/abc\n\n', immediateOnly: true, receipt: { id: 'inv-1', invoiceNumber: 'INV-1', status: 'paid', total: 85, paidAt: '2026-08-30' } });
    builders.buildProjectReportLink.mockResolvedValue({ url: 'https://portal.wavespestcontrol.com/report/project/persona-ffffffffffff', line: 'Here is your WDO report: https://portal.wavespestcontrol.com/report/project/persona-ffffffffffff\n\n', immediateOnly: true, projectReport: { id: 'p1', title: 'WDO', projectType: 'wdo', projectDate: '2026-08-10' } });
    await withServer(async (baseUrl) => {
      const receipt = await post(baseUrl, 'customer-link', { phone: '+15551234567', kind: 'receipt' });
      expect(receipt.status).toBe(200);
      // The resolved owner rides in as the recipient whose receipt-text consent the builder checks.
      expect(builders.buildReceiptLink).toHaveBeenCalledWith([CUSTOMER_UUID], CUSTOMER_UUID);
      const receiptBody = await receipt.json();
      expect(receiptBody).toMatchObject({ kind: 'receipt', url: 'portal.wavespestcontrol.com/receipt/abc', receipt: { invoiceNumber: 'INV-1' }, customerId: CUSTOMER_UUID });
      // Immediate-only (pre-push Codex P1 on r9): the send seam re-runs the
      // recipient's receipt-text consent; scheduling / drafts never reach it.
      expect(receiptBody.immediateOnly).toBe(true);

      // The phone-only resolver's selects are queued per request.
      wireDb({ customers: soloCustomer() });
      const report = await post(baseUrl, 'customer-link', { phone: '+15551234567', kind: 'project_report' });
      expect(report.status).toBe(200);
      expect(builders.buildProjectReportLink).toHaveBeenCalledWith([CUSTOMER_UUID]);
      const reportBody = await report.json();
      expect(reportBody).toMatchObject({ kind: 'project_report', immediateOnly: true, projectReport: { title: 'WDO' }, customerId: CUSTOMER_UUID });
    });
  });

  test('estimate + pay_balance: dispatch the whole account id set', async () => {
    wireDb({ customers: soloCustomer() });
    builders.buildLatestEstimateLink.mockResolvedValue({
      url: 'https://portal.wavespestcontrol.com/l/es111',
      line: 'You can view your estimate here: https://portal.wavespestcontrol.com/l/es111\n\n',
      estimate: { id: 'est-1', serviceType: 'Quarterly Pest Control', status: 'sent' },
    });
    await withServer(async (baseUrl) => {
      const res = await post(baseUrl, 'customer-link', { phone: '+15551234567', kind: 'estimate' });
      expect(res.status).toBe(200);
      expect(builders.buildLatestEstimateLink).toHaveBeenCalledWith([CUSTOMER_UUID]);
      expect((await res.json()).estimate.serviceType).toBe('Quarterly Pest Control');
    });

    wireDb({ customers: soloCustomer() });
    builders.buildPayBalanceLink.mockResolvedValue({
      url: 'https://portal.wavespestcontrol.com/l/py222',
      line: 'You can view and pay your balance securely here: https://portal.wavespestcontrol.com/l/py222\n\n',
      balance: { total: 184, count: 2 },
    });
    await withServer(async (baseUrl) => {
      const res = await post(baseUrl, 'customer-link', { phone: '+15551234567', kind: 'pay_balance' });
      expect(res.status).toBe(200);
      expect(builders.buildPayBalanceLink).toHaveBeenCalledWith([CUSTOMER_UUID]);
      expect((await res.json()).balance).toEqual({ total: 184, count: 2 });
    });
  });

  test('review_request: returns the inline requestId the send/cancel lifecycle needs', async () => {
    wireDb({ customers: soloCustomer() });
    builders.buildReviewRequestLink.mockResolvedValue({
      url: 'https://portal.wavespestcontrol.com/l/rv333',
      line: 'Would you share how we did? It takes 30 seconds: https://portal.wavespestcontrol.com/l/rv333\n\n',
      requestId: 'rr-1',
    });
    await withServer(async (baseUrl) => {
      const res = await post(baseUrl, 'customer-link', { phone: '+15551234567', kind: 'review_request' });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(builders.buildReviewRequestLink).toHaveBeenCalledWith(CUSTOMER_UUID);
      expect(body.requestId).toBe('rr-1');
    });
  });

  // Quick Links review channel (owner ruling 2026-09-03).
  // The schedule's stop menu names the tapped visit (owner 2026-12-03).
  describe('serviceId', () => {
    const VISIT_UUID = 'e5e5e5e5-5555-4555-8555-555555555555';
    const selectedCustomer = () => makeCustomersBuilder({
      firstRow: { id: CUSTOMER_UUID, phone: '+15551234567', account_id: CUSTOMER_UUID },
      selectResults: [[{ id: CUSTOMER_UUID }], [{ first_name: 'Ann' }], [{ id: CUSTOMER_UUID }]],
    });
    const visitLookup = (row) => {
      const b = {};
      b.where = jest.fn(() => b);
      b.first = jest.fn(async () => row);
      return b;
    };

    test.each([
      ['not a visit id', { serviceId: 'svc-1', customerId: CUSTOMER_UUID }],
      ['sent without its customerId', { serviceId: VISIT_UUID }],
    ])('400 when the serviceId is %s — nothing built', async (_label, extra) => {
      wireDb({ customers: selectedCustomer(), visits: visitLookup({ id: VISIT_UUID }) });
      await withServer(async (baseUrl) => {
        const res = await post(baseUrl, 'customer-link', { phone: '+15551234567', kind: 'prep_guide', ...extra });
        expect(res.status).toBe(400);
        expect(builders.buildPrepGuideLink).not.toHaveBeenCalled();
      });
    });

    test.each([
      ['prep_guide', {}],
      ['review_request', { channel: 'email' }],
    ])('%s: 409 when the visit is not this customer\'s — nothing built or sent', async (kind, extra) => {
      const visits = visitLookup(null);
      wireDb({ customers: selectedCustomer(), visits });
      await withServer(async (baseUrl) => {
        const res = await post(baseUrl, 'customer-link', { phone: '+15551234567', customerId: CUSTOMER_UUID, serviceId: VISIT_UUID, kind, ...extra });
        expect(res.status).toBe(409);
        expect(visits.where).toHaveBeenCalledWith({ id: VISIT_UUID, customer_id: CUSTOMER_UUID });
        expect(builders.buildPrepGuideLink).not.toHaveBeenCalled();
        expect(ReviewService.sendGatedAsk).not.toHaveBeenCalled();
      });
    });

    test('prep_guide: the customer\'s own visit rides to the builder, which links that visit or none', async () => {
      wireDb({ customers: selectedCustomer(), visits: visitLookup({ id: VISIT_UUID }) });
      builders.buildPrepGuideLink.mockResolvedValue({
        url: 'https://portal.wavespestcontrol.com/prep/' + 'b'.repeat(32),
        line: 'Your prep checklist for the upcoming Flea Treatment is here: https://portal.wavespestcontrol.com/prep/' + 'b'.repeat(32) + '\n\n',
        prep: { pestType: 'flea', label: 'Flea Treatment', scheduledDate: '2026-09-20' },
      });
      await withServer(async (baseUrl) => {
        const res = await post(baseUrl, 'customer-link', { phone: '+15551234567', customerId: CUSTOMER_UUID, serviceId: VISIT_UUID, kind: 'prep_guide' });
        expect(res.status).toBe(200);
        expect(builders.buildPrepGuideLink).toHaveBeenCalledWith([CUSTOMER_UUID], VISIT_UUID);
        expect((await res.json()).customerId).toBe(CUSTOMER_UUID);
      });
    });
  });

  describe('review_request channel', () => {
    test('sms (default) and both mint the inline link; both echoes its channel', async () => {
      wireDb({ customers: soloCustomer() });
      builders.buildReviewRequestLink.mockResolvedValue({
        url: 'https://portal.wavespestcontrol.com/l/rv333', line: 'x', requestId: 'rr-1',
      });
      await withServer(async (baseUrl) => {
        const res = await post(baseUrl, 'customer-link', { phone: '+15551234567', kind: 'review_request', channel: 'both' });
        expect(res.status).toBe(200);
        expect(await res.json()).toMatchObject({ channel: 'both', requestId: 'rr-1' });
        expect(ReviewService.sendGatedAsk).not.toHaveBeenCalled();
      });
    });

    test('email sends the review email now through the gated engine path — nothing to insert', async () => {
      wireDb({ customers: soloCustomer() });
      ReviewService.sendGatedAsk.mockResolvedValue({ outcome: 'sent', requestId: 'rr-9' });
      await withServer(async (baseUrl) => {
        const res = await post(baseUrl, 'customer-link', { phone: '+15551234567', kind: 'review_request', channel: 'email' });
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body).toMatchObject({ kind: 'review_request', channel: 'email', sent: true, requestId: 'rr-9' });
        expect(body.url).toBeUndefined();
        expect(ReviewService.sendGatedAsk).toHaveBeenCalledWith(
          expect.objectContaining({ customerId: CUSTOMER_UUID, channel: 'email', triggeredBy: 'admin', strictChannel: true, staffComposer: true }),
        );
        expect(builders.buildReviewRequestLink).not.toHaveBeenCalled();
      });
    });

    test('email: an unresolved prior review send still surfaces as 409 REVIEW_SEND_UNRESOLVED', async () => {
      wireDb({ customers: soloCustomer() });
      const reason = 'A review text to this customer is still being confirmed. Check the thread before sending again.';
      ReviewService.sendGatedAsk.mockResolvedValue({ outcome: 'blocked', code: 'REVIEW_SEND_UNRESOLVED', reason, httpStatus: 409 });
      await withServer(async (baseUrl) => {
        const res = await post(baseUrl, 'customer-link', { phone: '+15551234567', kind: 'review_request', channel: 'email' });
        expect(res.status).toBe(409);
        expect(await res.json()).toMatchObject({ outcome: 'blocked', code: 'REVIEW_SEND_UNRESOLVED', error: reason });
      });
    });

    test('email after a Both whose email leg failed re-sends the SAME inline row copy (no cooldown refusal)', async () => {
      wireDb({ customers: soloCustomer() });
      ReviewService.findInlineAwaitingEmail.mockResolvedValueOnce({ id: 'rr-texted' });
      const lock = require('../utils/cron-lock');
      let heldAtSend = null;
      ReviewService.sendInlineEmailCopy.mockImplementationOnce(async () => { heldAtSend = lock.held; return { sent: true }; });
      await withServer(async (baseUrl) => {
        const res = await post(baseUrl, 'customer-link', { phone: '+15551234567', kind: 'review_request', channel: 'email' });
        expect(res.status).toBe(200);
        expect(await res.json()).toMatchObject({ channel: 'email', sent: true, requestId: 'rr-texted', retriedInline: true });
        expect(ReviewService.sendInlineEmailCopy).toHaveBeenCalledWith('rr-texted', { skipClickGuard: true });
        expect(ReviewService.sendGatedAsk).not.toHaveBeenCalled();
      });
      // Codex #5367 r8 P1: the retry sends under the review-send lock.
      expect(heldAtSend).toBe(true);
      expect(lock.runExclusive).toHaveBeenCalledWith(expect.stringMatching(/^review-send:/), expect.any(Function), { recordHealth: false, waitForSlot: false });

      // Another review send holds the lock: a 409, and no email.
      wireDb({ customers: soloCustomer() });
      ReviewService.findInlineAwaitingEmail.mockResolvedValueOnce({ id: 'rr-texted' });
      ReviewService.sendInlineEmailCopy.mockClear();
      lock.runExclusive.mockResolvedValueOnce({ skipped: true, reason: 'lease_held' });
      await withServer(async (baseUrl) => {
        const res = await post(baseUrl, 'customer-link', { phone: '+15551234567', kind: 'review_request', channel: 'email' });
        expect(res.status).toBe(409);
        expect(await res.json()).toMatchObject({ code: 'REVIEW_SEND_BUSY' });
        expect(ReviewService.sendInlineEmailCopy).not.toHaveBeenCalled();
      });

      // A failed retry keeps the leg's own reason.
      wireDb({ customers: soloCustomer() });
      ReviewService.findInlineAwaitingEmail.mockResolvedValueOnce({ id: 'rr-texted' });
      ReviewService.sendInlineEmailCopy.mockResolvedValueOnce({ sent: false, reason: 'prefs_unavailable' });
      await withServer(async (baseUrl) => {
        const res = await post(baseUrl, 'customer-link', { phone: '+15551234567', kind: 'review_request', channel: 'email' });
        expect(res.status).toBe(409);
        expect((await res.json()).error).toMatch(/could not be read — try again/);
      });

      // The owed-leg lookup fails CLOSED: never fall through to a fresh ask (r11 P2).
      wireDb({ customers: soloCustomer() });
      ReviewService.findInlineAwaitingEmail.mockRejectedValueOnce(new Error('db down'));
      await withServer(async (baseUrl) => {
        const res = await post(baseUrl, 'customer-link', { phone: '+15551234567', kind: 'review_request', channel: 'email' });
        expect(res.status).toBe(409);
        expect(await res.json()).toMatchObject({ reason: 'owed_lookup_failed' });
        expect(ReviewService.sendGatedAsk).not.toHaveBeenCalled();
      });

      // An uncertain leg (post-dispatch throw) is never "try again" — the
      // provider may hold it (GH Codex #3856 r8 P2).
      wireDb({ customers: soloCustomer() });
      ReviewService.findInlineAwaitingEmail.mockResolvedValueOnce({ id: 'rr-texted' });
      ReviewService.sendInlineEmailCopy.mockResolvedValueOnce({ sent: false, reason: 'email_uncertain' });
      await withServer(async (baseUrl) => {
        const res = await post(baseUrl, 'customer-link', { phone: '+15551234567', kind: 'review_request', channel: 'email' });
        expect(res.status).toBe(409);
        expect((await res.json()).error).toMatch(/may or may not have gone out — check the customer's email log/);
      });
    });

    test('email: the toast names the resolved email contact, not the phone owner', async () => {
      const customers = soloCustomer();
      customers.first = jest.fn(() => Promise.resolve({
        first_name: 'PersonA', email: 'a@example.com', phone: '+15551234567',
        service_contact_name: 'Jamie Onsite', service_contact_email: 'jamie@example.com',
      }));
      wireDb({ customers });
      ReviewService.sendGatedAsk.mockResolvedValue({ outcome: 'sent', requestId: 'rr-9' });
      await withServer(async (baseUrl) => {
        const res = await post(baseUrl, 'customer-link', { phone: '+15551234567', kind: 'review_request', channel: 'email' });
        expect(res.status).toBe(200);
        expect((await res.json()).firstName).toBe('Jamie');
      });
    });

    test('email: a blocked outcome keeps the touch\'s own reason (transient ≠ no email on file)', async () => {
      wireDb({ customers: soloCustomer() });
      ReviewService.sendGatedAsk.mockResolvedValue({ outcome: 'blocked', reason: 'prefs_unavailable' });
      await withServer(async (baseUrl) => {
        const res = await post(baseUrl, 'customer-link', { phone: '+15551234567', kind: 'review_request', channel: 'email' });
        expect(res.status).toBe(409);
        expect((await res.json()).error).toMatch(/could not be read — try again/);
      });
      wireDb({ customers: soloCustomer() });
      ReviewService.sendGatedAsk.mockResolvedValue({ outcome: 'blocked', reason: 'opted_out' });
      await withServer(async (baseUrl) => {
        const res = await post(baseUrl, 'customer-link', { phone: '+15551234567', kind: 'review_request', channel: 'email' });
        expect((await res.json()).error).toMatch(/turned off/);
      });
    });

    test('email: a spacing refusal exposes the retry date without claiming a queued email', async () => {
      wireDb({ customers: soloCustomer() });
      const nextAllowedAt = '2026-09-12T14:00:00.000Z';
      const reason = 'The next ask can be sent after September 12 at 10:00 AM Eastern.';
      ReviewService.sendGatedAsk.mockResolvedValue({ outcome: 'blocked', code: 'REVIEW_ASK_SPACING', reason, nextAllowedAt });
      await withServer(async (baseUrl) => {
        const res = await post(baseUrl, 'customer-link', { phone: '+15551234567', kind: 'review_request', channel: 'email' });
        expect(res.status).toBe(409);
        expect(await res.json()).toMatchObject({ outcome: 'blocked', code: 'REVIEW_ASK_SPACING', error: reason, nextAllowedAt });
      });
    });

    test('email: unavailable review history remains a retryable service failure', async () => {
      wireDb({ customers: soloCustomer() });
      ReviewService.sendGatedAsk.mockResolvedValue({ outcome: 'blocked', code: 'REVIEW_HISTORY_UNAVAILABLE', httpStatus: 503, reason: 'Could not verify review history.' });
      await withServer(async baseUrl => {
        const res = await post(baseUrl, 'customer-link', { phone: '+15551234567', kind: 'review_request', channel: 'email' });
        expect(res.status).toBe(503);
        expect(await res.json()).toMatchObject({ code: 'REVIEW_HISTORY_UNAVAILABLE' });
      });
    });

    test('email: a gate refusal is a 409 with the shared gate copy', async () => {
      wireDb({ customers: soloCustomer() });
      ReviewService.sendGatedAsk.mockResolvedValue({ outcome: 'cooldown' });
      await withServer(async (baseUrl) => {
        const res = await post(baseUrl, 'customer-link', { phone: '+15551234567', kind: 'review_request', channel: 'email' });
        expect(res.status).toBe(409);
        expect(await res.json()).toMatchObject({ outcome: 'cooldown', error: expect.stringMatching(/last 30 days/) });
      });
    });

    test('an unknown channel is a 400', async () => {
      wireDb({ customers: soloCustomer() });
      await withServer(async (baseUrl) => {
        const res = await post(baseUrl, 'customer-link', { phone: '+15551234567', kind: 'review_request', channel: 'fax' });
        expect(res.status).toBe(400);
        expect(ReviewService.sendGatedAsk).not.toHaveBeenCalled();
        expect(builders.buildReviewRequestLink).not.toHaveBeenCalled();
      });
    });
  });

  test('404 with the builder\'s plain reason when there is nothing to link', async () => {
    wireDb({ customers: soloCustomer() });
    builders.buildPayBalanceLink.mockResolvedValue({ url: null, line: '', reason: 'No open balance on this account' });
    await withServer(async (baseUrl) => {
      const res = await post(baseUrl, 'customer-link', { phone: '+15551234567', kind: 'pay_balance' });
      expect(res.status).toBe(404);
      expect((await res.json()).error).toBe('No open balance on this account');
    });
  });

  // The Intelligence Bar's create_customer_link runs the same handler without
  // an HTTP request (module.exports.customerLinkInsert): the answer it reads
  // is exactly the route's status + JSON body, for the 200 and the 404 alike.
  test("customerLinkInsert answers the route's own { status, body } without a request", async () => {
    const { customerLinkInsert } = communicationsRouter;
    wireDb({ customers: soloCustomer() });
    builders.buildPayBalanceLink.mockResolvedValue({
      url: 'https://portal.wavespestcontrol.com/l/py222',
      line: 'You can view and pay your balance securely here: https://portal.wavespestcontrol.com/l/py222\n\n',
      balance: { total: 184, count: 2 },
    });
    const ok = await customerLinkInsert({ phone: '+15551234567', kind: 'pay_balance' });
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ kind: 'pay_balance', url: 'portal.wavespestcontrol.com/l/py222', balance: { total: 184, count: 2 } });

    wireDb({ customers: soloCustomer() });
    builders.buildPayBalanceLink.mockResolvedValue({ url: null, line: '', reason: 'No open balance on this account' });
    const none = await customerLinkInsert({ phone: '+15551234567', kind: 'pay_balance' });
    expect(none).toEqual({ status: 404, body: { error: 'No open balance on this account' } });

    const badKind = await customerLinkInsert({ phone: '+15551234567', kind: 'nope' });
    expect(badKind.status).toBe(400);
  });

  // POST /send-latest-receipt — Quick Links "Latest receipt email". The route
  // picks the newest paid invoice the customer owes nothing through a payer on,
  // and hands it to the one receipt writer, email only.
  describe('POST /send-latest-receipt', () => {
    const { sendInvoiceReceipt } = require('../services/invoice-receipt-resend');
    const invoiceQuery = (row, seen = {}) => {
      const chain = {
        where: (w) => { seen.where = w; return chain; },
        whereNull: (c) => { (seen.nulls ||= []).push(c); return chain; },
        orderByRaw: (o) => { seen.order = o; return chain; },
        first: async () => row,
      };
      return chain;
    };

    test('emails the newest paid, non-payer invoice through the receipt writer', async () => {
      const seen = {};
      db.mockImplementationOnce(() => invoiceQuery({ id: 'inv-1', invoice_number: 'WPC-2026-0534' }, seen));
      sendInvoiceReceipt.mockResolvedValueOnce({ status: 200, body: { ok: true, email: { ok: true } }, delivery: { email: 'sent' } });
      await withServer(async (baseUrl) => {
        const res = await post(baseUrl, 'send-latest-receipt', { customerId: CUSTOMER_UUID });
        expect(res.status).toBe(200);
        expect((await res.json()).message).toBe('Receipt for invoice WPC-2026-0534 emailed.');
      });
      expect(seen.where).toEqual({ customer_id: CUSTOMER_UUID, status: 'paid' });
      expect(seen.nulls).toEqual(['payer_id', 'archived_at']);
      expect(sendInvoiceReceipt).toHaveBeenCalledWith('inv-1', expect.objectContaining({ via: 'email' }));
    });

    test('no paid invoice sends nothing; a refusal and an unknown outcome are told apart', async () => {
      sendInvoiceReceipt.mockClear();
      db.mockImplementationOnce(() => invoiceQuery(undefined));
      await withServer(async (baseUrl) => {
        const res = await post(baseUrl, 'send-latest-receipt', { customerId: CUSTOMER_UUID });
        expect(res.status).toBe(400);
        expect((await res.json()).error).toMatch(/no paid invoice/);
      });
      expect(sendInvoiceReceipt).not.toHaveBeenCalled();

      db.mockImplementationOnce(() => invoiceQuery({ id: 'inv-1', invoice_number: 'WPC-1' }));
      sendInvoiceReceipt.mockResolvedValueOnce({ status: 409, body: { error: 'A receipt for this invoice is being delivered right now' } });
      await withServer(async (baseUrl) => {
        const res = await post(baseUrl, 'send-latest-receipt', { customerId: CUSTOMER_UUID });
        expect(res.status).toBe(409);
        expect((await res.json()).error).toMatch(/was not sent: A receipt for this invoice is being delivered right now/);
      });

      db.mockImplementationOnce(() => invoiceQuery({ id: 'inv-1', invoice_number: 'WPC-1' }));
      sendInvoiceReceipt.mockResolvedValueOnce({ status: 200, body: { ok: false, email: { ok: false, error: 'timeout' } }, delivery: { email: 'unknown' } });
      await withServer(async (baseUrl) => {
        const res = await post(baseUrl, 'send-latest-receipt', { customerId: CUSTOMER_UUID });
        expect(res.status).toBe(400);
        expect((await res.json()).error).toMatch(/may or may not have gone out/);
      });
    });
  });

  // POST /send-prep — a zero-confirmed send whose leg the provider MAY have
  // accepted must not read as "try again" (GH Codex #3856 r8 P2).
  describe('POST /send-prep', () => {
    const { sendPrepToCustomer } = require('../services/prep-guide-sender');
    test.each(['sms', 'email'])('a partial standalone guide does not promise a blocked %s retry', async (failedChannel) => {
      sendPrepToCustomer.mockResolvedValueOnce({
        ok: true, reason: 'partial', pestType: 'sprinkler_timer', label: 'Sprinkler Timer Guide', failedChannel,
        emailSent: failedChannel === 'sms', smsSent: failedChannel === 'email',
        emailAddress: 'recipient@example.com', phone: '+19415550101',
      });
      await withServer(async (baseUrl) => {
        const res = await post(baseUrl, 'send-prep', { customerId: CUSTOMER_UUID, pestType: 'sprinkler_timer', channel: 'both' });
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.partial).toBe(true);
        expect(body.message).toContain(`${failedChannel === 'sms' ? 'Text' : 'Email'} delivery was not confirmed.`);
        expect(body.message).toContain('this one-time guide cannot be retried with Send prep guide');
        expect(body.message).not.toMatch(/send it again|try again/);
      });
    });

    test('no leg confirmed + an uncertain leg → check the log, not try again', async () => {
      sendPrepToCustomer.mockResolvedValueOnce({ ok: false, reason: 'send_failed', label: 'Flea', emailSent: false, emailUncertain: true, smsSent: false });
      await withServer(async (baseUrl) => {
        const res = await post(baseUrl, 'send-prep', { customerId: CUSTOMER_UUID, pestType: 'flea', channel: 'email' });
        expect(res.status).toBe(400);
        expect((await res.json()).error).toBe("The prep email may or may not have gone out — check the customer's email log before sending it again.");
      });
      // Both whose text could not be planned: the email went, the copy names the link reason.
      sendPrepToCustomer.mockResolvedValueOnce({ ok: true, reason: 'partial', failedChannel: 'sms', smsLinkReason: 'prep_page_taken', takenBy: 'Interior Pest Treatment', label: 'Lawn', emailSent: true, emailAddress: 'a@example.com', smsSent: false });
      await withServer(async (baseUrl) => {
        const res = await post(baseUrl, 'send-prep', { customerId: CUSTOMER_UUID, pestType: 'lawn', channel: 'both' });
        expect(res.status).toBe(200);
        expect(await res.json()).toMatchObject({ partial: true, message: "Lawn prep emailed to a@example.com. The text was not sent — the customer's next visit already carries the Interior Pest Treatment prep page." });
      });
      // An automation already sending this guide: nothing to do by hand.
      sendPrepToCustomer.mockResolvedValueOnce({ ok: false, reason: 'prep_send_pending', label: 'Flea Treatment' });
      await withServer(async (baseUrl) => {
        const res = await post(baseUrl, 'send-prep', { customerId: CUSTOMER_UUID, pestType: 'flea', channel: 'both' });
        expect(res.status).toBe(400);
        expect((await res.json()).error).toMatch(/already queued to send automatically/);
      });
      // A definite failure keeps the plain retry copy.
      sendPrepToCustomer.mockResolvedValueOnce({ ok: false, reason: 'send_failed', label: 'Flea', emailSent: false, smsSent: false });
      await withServer(async (baseUrl) => {
        const res = await post(baseUrl, 'send-prep', { customerId: CUSTOMER_UUID, pestType: 'flea', channel: 'email' });
        expect((await res.json()).error).toMatch(/try again/);
      });
    });
  });

  test('statement: resolved as a PAYER from the recipient number; a unique customer on that number rides back for consent only (GH Codex #3844 r6 P1)', async () => {
    wireDb({ customers: makeCustomersBuilder({ selectResults: [[]] }) });
    builders.buildStatementLink.mockResolvedValue({
      url: 'https://portal.wavespestcontrol.com/pay/statement/' + 'f'.repeat(64),
      line: 'You can view and pay statement S-31 securely here: https://portal.wavespestcontrol.com/pay/statement/' + 'f'.repeat(64) + '\n\n',
      immediateOnly: true,
      statement: { id: 31, number: 'S-31', total: 412.5, payerName: 'Gulf Coast PM' },
    });
    await withServer(async (baseUrl) => {
      // A customerId that does NOT own the number would 400 every other kind; a statement ignores it.
      const res = await post(baseUrl, 'customer-link', { phone: '+19415550100', kind: 'statement', customerId: CUSTOMER_UUID });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(builders.buildStatementLink).toHaveBeenCalledWith('9415550100');
      expect(body.statement).toEqual({ id: 31, number: 'S-31', total: 412.5, payerName: 'Gulf Coast PM' });
      expect(body.immediateOnly).toBe(true);
      // The AP phone is normally no customer's phone: nothing rides back.
      expect(body.customerId).toBeUndefined();
      expect(body.url).toBe('portal.wavespestcontrol.com/pay/statement/' + 'f'.repeat(64));
    });

    // One live customer row on the number → it rides back so the /sms send
    // carries customerId and the recipient's own consent policy applies; the
    // statement itself stays authorized against the payer (the builder is
    // called the same way). Two rows → the composer's selected customer when
    // it is one of them, else 409 — never a guess, never the lead policy for
    // a number one of those rows has opted out (GH Codex #3844 r7 P1).
    wireDb({ customers: makeCustomersBuilder({ selectResults: [[{ id: CUSTOMER_UUID }]] }) });
    await withServer(async (baseUrl) => {
      const res = await post(baseUrl, 'customer-link', { phone: '+19415550100', kind: 'statement' });
      expect(res.status).toBe(200);
      expect((await res.json()).customerId).toBe(CUSTOMER_UUID);
      expect(builders.buildStatementLink).toHaveBeenLastCalledWith('9415550100');
    });
    const SIBLING_UUID = 'bbbb2222-0000-4000-8000-000000000002';
    wireDb({ customers: makeCustomersBuilder({ selectResults: [[{ id: CUSTOMER_UUID }, { id: SIBLING_UUID }]] }) });
    await withServer(async (baseUrl) => {
      const res = await post(baseUrl, 'customer-link', { phone: '+19415550100', kind: 'statement' });
      expect(res.status).toBe(409);
      expect((await res.json()).error).toMatch(/more than one customer/);
    });
    wireDb({ customers: makeCustomersBuilder({ selectResults: [[{ id: CUSTOMER_UUID }, { id: SIBLING_UUID }]] }) });
    await withServer(async (baseUrl) => {
      const res = await post(baseUrl, 'customer-link', { phone: '+19415550100', kind: 'statement', customerId: SIBLING_UUID });
      expect(res.status).toBe(200);
      expect((await res.json()).customerId).toBe(SIBLING_UUID);
    });

    builders.buildStatementLink.mockResolvedValue({ url: null, line: '', reason: "This number is not a payer's AP phone on file" });
    await withServer(async (baseUrl) => {
      const res = await post(baseUrl, 'customer-link', { phone: '+15551234567', kind: 'statement' });
      expect(res.status).toBe(404);
      expect((await res.json()).error).toMatch(/not a payer's AP phone/);
    });
  });

  test('appointment: the pick skips a candidate the page would not render as upcoming — grouped state included — and takes the next one (GH Codex #3844 r14 P2)', async () => {
    const NEXT_WEEK = require('../utils/datetime-et').etDateString(new Date(Date.now() + 7 * 86_400_000));
    const appointmentPublic = require('./../routes/appointment-public');
    const spy = jest.spyOn(appointmentPublic, 'pageStateForVisit');
    try {
      const grouped = { id: 'v-grp', customer_id: CUSTOMER_UUID, scheduled_date: NEXT_WEEK, window_start: '08:00', status: 'confirmed', visit_id: 'grp-1' };
      const later = { id: 'v-later', customer_id: CUSTOMER_UUID, scheduled_date: NEXT_WEEK, window_start: '13:00', status: 'confirmed' };
      spy.mockResolvedValueOnce({ state: 'pending_rebook', phase: null }).mockResolvedValueOnce({ state: 'upcoming', phase: null });
      wireDb({ customers: soloCustomer(), visits: makeVisitsBuilder([grouped, later]) });
      builders.buildAppointmentPageLink.mockResolvedValue({ url: 'https://wavespest.co/a/abc', line: 'x', appointment: { id: 'v-later' } });
      await withServer(async (baseUrl) => {
        const res = await post(baseUrl, 'customer-link', { phone: '+15551234567', kind: 'appointment' });
        expect(res.status).toBe(200);
      });
      expect(builders.buildAppointmentPageLink).toHaveBeenCalledWith(expect.objectContaining({ id: 'v-later' }));
      expect(spy).toHaveBeenNthCalledWith(1, expect.objectContaining({ id: 'v-grp', visit_id: 'grp-1' }));
    } finally {
      spy.mockRestore();
    }
  });

  test('appointment: a moved street-level hold (voice_agent, confirmed, customer_confirmed false) is never picked; the next visit is', async () => {
    const NEXT_WEEK = require('../utils/datetime-et').etDateString(new Date(Date.now() + 7 * 86_400_000));
    const appointmentPublic = require('./../routes/appointment-public');
    const spy = jest.spyOn(appointmentPublic, 'pageStateForVisit').mockResolvedValue({ state: 'upcoming', phase: null });
    try {
      const movedHold = { id: 'v-hold', customer_id: CUSTOMER_UUID, scheduled_date: NEXT_WEEK, window_start: '08:00', status: 'confirmed', source_action: 'voice_agent', customer_confirmed: false };
      const later = { id: 'v-later', customer_id: CUSTOMER_UUID, scheduled_date: NEXT_WEEK, window_start: '13:00', status: 'confirmed', source_action: null, customer_confirmed: true };
      wireDb({ customers: soloCustomer(), visits: makeVisitsBuilder([movedHold, later]) });
      builders.buildAppointmentPageLink.mockResolvedValue({ url: 'https://wavespest.co/a/abc', line: 'x', appointment: { id: 'v-later' } });
      await withServer(async (baseUrl) => {
        expect((await post(baseUrl, 'customer-link', { phone: '+15551234567', kind: 'appointment' })).status).toBe(200);
      });
      expect(builders.buildAppointmentPageLink).toHaveBeenCalledWith(expect.objectContaining({ id: 'v-later' }));
      // The hold was dropped before the page-state read: nothing was asked about it.
      expect(spy).not.toHaveBeenCalledWith(expect.objectContaining({ id: 'v-hold' }));
    } finally {
      spy.mockRestore();
    }
  });

  test('appointment + card_request: the route picks the soonest live visit and hands the row to the builder', async () => {
    // A week out in ET — a fixed near-today date rots into pageState 'past' (pre-push Codex P1).
    const NEXT_WEEK = require('../utils/datetime-et').etDateString(new Date(Date.now() + 7 * 86_400_000));
    const visit = { id: 'v1', customer_id: CUSTOMER_UUID, scheduled_date: NEXT_WEEK, window_start: '09:00', window_end: '11:00', service_type: 'Flea Treatment', status: 'confirmed' };
    wireDb({ customers: soloCustomer(), visits: makeVisitsBuilder([visit]) });
    builders.buildAppointmentPageLink.mockResolvedValue({
      url: 'https://wavespest.co/a/abc',
      line: 'Everything about your visit: https://wavespest.co/a/abc\n\n',
      appointment: { id: 'v1', scheduledDate: NEXT_WEEK, serviceType: 'Flea Treatment' },
    });
    await withServer(async (baseUrl) => {
      const res = await post(baseUrl, 'customer-link', { phone: '+15551234567', kind: 'appointment' });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(builders.buildAppointmentPageLink).toHaveBeenCalledWith(visit);
      expect(body.appointment).toEqual({ id: 'v1', scheduledDate: NEXT_WEEK, serviceType: 'Flea Treatment' });
      // Account-scoped pick, but the text is a customer-specific bearer: the
      // phone owner rides back so the /sms send carries customerId and the
      // recipient's own consent policy applies (GH Codex #3844 r4 P1).
      expect(body.customerId).toBe(CUSTOMER_UUID);
    });

    const visits = makeVisitsBuilder([]);
    wireDb({ customers: soloCustomer(), visits });
    builders.buildCardRequestLink.mockResolvedValue({ url: null, line: '', reason: 'No upcoming appointment for this customer' });
    await withServer(async (baseUrl) => {
      const res = await post(baseUrl, 'customer-link', { phone: '+15551234567', kind: 'card_request' });
      expect(res.status).toBe(404);
      expect(builders.buildCardRequestLink).toHaveBeenCalledWith(null);
      // Card requests anchor on the phone OWNER's visits only, never a sibling's.
      expect(db.mock.calls.filter(([t]) => t === 'scheduled_services').length).toBeGreaterThan(0);
      // …and only on the funnel's own live statuses — a soonest 'rescheduled'
      // placeholder must not be picked here and rejected there (Codex r1 P1).
      expect(visits.whereIn).toHaveBeenCalledWith('status', ['pending', 'confirmed']);
      expect((await res.json()).error).toMatch(/No upcoming appointment/);
    });
  });

  test('service_report: dispatches the whole account id set, with the phone owner riding back (the text is customer-specific — GH Codex #3844 r4 P1)', async () => {
    wireDb({ customers: soloCustomer() });
    builders.buildServiceReportLink.mockResolvedValue({
      url: 'https://wavespest.co/report/abc',
      line: 'Here is your latest service report: https://wavespest.co/report/abc\n\n',
      immediateOnly: true,
      report: { id: 'r1', serviceDate: '2026-09-01', serviceType: 'Lawn Care' },
    });
    await withServer(async (baseUrl) => {
      const res = await post(baseUrl, 'customer-link', { phone: '+15551234567', kind: 'service_report' });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(builders.buildServiceReportLink).toHaveBeenCalledWith([CUSTOMER_UUID]);
      expect(body.customerId).toBe(CUSTOMER_UUID);
      expect(body.immediateOnly).toBe(true);
      expect(body.report).toEqual({ id: 'r1', serviceDate: '2026-09-01', serviceType: 'Lawn Care' });
    });
  });

  test('contract: per customer ROW — the phone owner only, with the owner id riding back', async () => {
    wireDb({ customers: soloCustomer() });
    builders.buildContractSigningLink.mockResolvedValue({
      url: 'https://portal.wavespestcontrol.com/contract/tokX',
      line: 'Please review and sign your Auto Pay Authorization here: https://portal.wavespestcontrol.com/contract/tokX\n\n',
      contract: { id: 'k1', title: 'Auto Pay Authorization', requiresSignature: true },
      expiresAt: '2026-10-03T00:00:00.000Z',
    });
    await withServer(async (baseUrl) => {
      const res = await post(baseUrl, 'customer-link', { phone: '+15551234567', kind: 'contract' });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(builders.buildContractSigningLink).toHaveBeenCalledWith([CUSTOMER_UUID]);
      expect(body.customerId).toBe(CUSTOMER_UUID);
      expect(body.expiresAt).toBe('2026-10-03T00:00:00.000Z');
      expect(body.contract).toEqual({ id: 'k1', title: 'Auto Pay Authorization', requiresSignature: true });
    });
  });

  test('prep_guide: per customer ROW too — the phone owner\'s visits only (the page shows their name + address; /sms requires them to own it)', async () => {
    wireDb({ customers: soloCustomer() });
    builders.buildPrepGuideLink.mockResolvedValue({
      url: 'https://portal.wavespestcontrol.com/prep/' + 'a'.repeat(32),
      line: 'Your prep checklist for the upcoming Flea Treatment is here: https://portal.wavespestcontrol.com/prep/' + 'a'.repeat(32) + '\n\n',
      prep: { pestType: 'flea', label: 'Flea Treatment', scheduledDate: '2026-09-20' },
    });
    await withServer(async (baseUrl) => {
      const res = await post(baseUrl, 'customer-link', { phone: '+15551234567', kind: 'prep_guide' });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(builders.buildPrepGuideLink).toHaveBeenCalledWith([CUSTOMER_UUID], undefined);
      expect(body.customerId).toBe(CUSTOMER_UUID);
    });
  });

  test('appointment: the visit pick excludes rescheduled placeholders — the page renders them as pending_rebook (pre-push Codex P1); the reschedule link keeps them', async () => {
    const visits = makeVisitsBuilder([]);
    wireDb({ customers: makeCustomersBuilder({ firstRow: { id: CUSTOMER_UUID, phone: '+15551234567', account_id: CUSTOMER_UUID }, selectResults: [[{ id: CUSTOMER_UUID }], [{ first_name: 'Ann' }], [{ id: CUSTOMER_UUID }]] }), visits });
    builders.buildAppointmentPageLink.mockResolvedValue({ url: null, line: '', reason: 'No upcoming appointment' });
    await withServer(async (baseUrl) => {
      await post(baseUrl, 'customer-link', { phone: '+15551234567', customerId: CUSTOMER_UUID, kind: 'appointment' });
      expect(visits.whereIn).toHaveBeenCalledWith('status', ['pending', 'confirmed']);
    });
  });

  test('appointment: a same-day live visit past its quoted window is skipped for the later real one — the page renders it as past (GH Codex #3844 r10 P1)', async () => {
    const elapsed = { id: 'v-past', customer_id: CUSTOMER_UUID, scheduled_date: '2020-01-01', window_start: '08:00', status: 'confirmed' };
    const later = { id: 'v-next', customer_id: CUSTOMER_UUID, scheduled_date: '2099-01-01', window_start: '08:00', status: 'pending' };
    const visits = makeVisitsBuilder([elapsed, later]);
    wireDb({ customers: makeCustomersBuilder({ firstRow: { id: CUSTOMER_UUID, phone: '+15551234567', account_id: CUSTOMER_UUID }, selectResults: [[{ id: CUSTOMER_UUID }], [{ first_name: 'Ann' }], [{ id: CUSTOMER_UUID }]] }), visits });
    builders.buildAppointmentPageLink.mockResolvedValue({ url: null, line: '', reason: 'x' });
    await withServer(async (baseUrl) => {
      await post(baseUrl, 'customer-link', { phone: '+15551234567', customerId: CUSTOMER_UUID, kind: 'appointment' });
      expect(builders.buildAppointmentPageLink).toHaveBeenCalledWith(later);
    });
  });

  test.each(['email', 'both'])('review_request by %s: 409 when two live siblings on the account share the phone — the emailed ask goes to the owner\'s own inbox, never an arbitrary row\'s (GH Codex #3856 r21 P1)', async (channel) => {
    wireDb({ customers: makeCustomersBuilder({
      selectResults: [
        [{ id: CUSTOMER_UUID, account_id: CUSTOMER_UUID }, { id: 'bbbb2222-0000-4000-8000-000000000002', account_id: CUSTOMER_UUID }], // number → one account
        [{ id: CUSTOMER_UUID }, { id: 'bbbb2222-0000-4000-8000-000000000002' }], // account expansion
        [{ first_name: 'PersonA' }, { first_name: 'PersonA' }], // greeting name
        [{ id: CUSTOMER_UUID }, { id: 'bbbb2222-0000-4000-8000-000000000002' }], // phone rows on the account
      ],
    }) });
    await withServer(async (baseUrl) => {
      const res = await post(baseUrl, 'customer-link', { phone: '+15551234567', kind: 'review_request', channel });
      expect(res.status).toBe(409);
      expect((await res.json()).error).toMatch(/more than one customer on this account/);
    });
  });

  test.each(['appointment', 'service_report', 'consultation'])('%s: 409 when two live siblings on the account share the phone and no customer was picked — the owner that rides back is never an arbitrary row (GH Codex #3844 r9 P1 / pre-push Codex P1 for consultation)', async (kind) => {
    wireDb({ customers: makeCustomersBuilder({
      selectResults: [
        [{ id: CUSTOMER_UUID, account_id: CUSTOMER_UUID }, { id: 'bbbb2222-0000-4000-8000-000000000002', account_id: CUSTOMER_UUID }], // number → one account
        [{ id: CUSTOMER_UUID }, { id: 'bbbb2222-0000-4000-8000-000000000002' }], // account expansion
        [{ first_name: 'PersonA' }, { first_name: 'PersonA' }], // greeting name
        [{ id: CUSTOMER_UUID }, { id: 'bbbb2222-0000-4000-8000-000000000002' }], // phone rows on the account
      ],
    }) });
    await withServer(async (baseUrl) => {
      const res = await post(baseUrl, 'customer-link', { phone: '+15551234567', kind });
      expect(res.status).toBe(409);
      expect((await res.json()).error).toMatch(/more than one customer on this account/);
    });
  });

  test('card_request: a same-day live visit whose arrival window has elapsed is skipped for the next eligible one — the funnel would mint for the missed visit (GH Codex #3851 r5 P2)', async () => {
    const { etDateString } = require('../utils/datetime-et');
    const TODAY = etDateString();
    const NEXT_WEEK = etDateString(new Date(Date.now() + 7 * 86_400_000));
    const elapsed = { id: 'v-missed', customer_id: CUSTOMER_UUID, scheduled_date: TODAY, window_start: null, window_end: '00:00', service_type: 'Flea Treatment', status: 'confirmed' };
    const later = { id: 'v-next', customer_id: CUSTOMER_UUID, scheduled_date: NEXT_WEEK, window_start: '09:00', window_end: '11:00', service_type: 'Flea Treatment', status: 'confirmed' };
    wireDb({ customers: soloCustomer(), visits: makeVisitsBuilder([elapsed, later]) });
    builders.buildCardRequestLink.mockResolvedValue({ url: 'https://portal.wavespestcontrol.com/secure/tok22', line: 'Secure: portal.wavespestcontrol.com/secure/tok22\n\n', standalone: true, immediateOnly: true });
    await withServer(async (baseUrl) => {
      const res = await post(baseUrl, 'customer-link', { phone: '+15551234567', kind: 'card_request' });
      expect(res.status).toBe(200);
      expect(builders.buildCardRequestLink).toHaveBeenCalledWith(later);
    });
  });

  test.each(['contract', 'card_request', 'prep_guide'])('%s: 409 when the phone belongs to more than one sibling — same rule as Auto Pay', async (kind) => {
    const other = 'bbbb2222-0000-4000-8000-000000000002';
    wireDb({
      customers: makeCustomersBuilder({
        selectResults: [
          [{ id: CUSTOMER_UUID, account_id: CUSTOMER_UUID }, { id: other, account_id: CUSTOMER_UUID }],
          [{ id: CUSTOMER_UUID }, { id: other }],
          [{ first_name: 'PersonA' }, { first_name: 'PersonA' }],
          [{ id: CUSTOMER_UUID }, { id: other }],
        ],
      }),
    });
    await withServer(async (baseUrl) => {
      const res = await post(baseUrl, 'customer-link', { phone: '+15551234567', kind });
      expect(res.status).toBe(409);
      expect((await res.json()).error).toMatch(/more than one customer on this account/);
      expect(builders.buildContractSigningLink).not.toHaveBeenCalled();
      expect(builders.buildCardRequestLink).not.toHaveBeenCalled();
      expect(builders.buildPrepGuideLink).not.toHaveBeenCalled();
    });
  });

  test('card_request: autoSecured answers 200 like Auto Pay — a success with nothing to insert', async () => {
    wireDb({ customers: soloCustomer(), visits: makeVisitsBuilder([{ id: 'v1', customer_id: CUSTOMER_UUID, scheduled_date: '2026-09-08', status: 'confirmed' }]) });
    builders.buildCardRequestLink.mockResolvedValue({ url: null, line: '', autoSecured: true });
    await withServer(async (baseUrl) => {
      const res = await post(baseUrl, 'customer-link', { phone: '+15551234567', kind: 'card_request' });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.autoSecured).toBe(true);
      expect(body.url).toBeNull();
    });
  });
});
