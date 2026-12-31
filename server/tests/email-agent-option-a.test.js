/**
 * Email Agent Option A upgrades (owner 2026-12-01):
 * - 2-hour unanswered lead/customer nudge cutoff (instead of 3 days);
 * - Morning Action List collectors for urgent vendor/account/invoice items
 *   and Spam Hold preview (shown at 7 AM before the 8 PM trash sweep);
 * - GET /api/admin/email/inbox?category=quarantine and stats.quarantined;
 * - handleVendorComm normalized vendor matching + vendor-sender fallback.
 */

jest.mock('googleapis', () => ({ google: {} }));
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, res, next) => { req.technicianId = 'staff-1'; req.techRole = 'admin'; next(); },
  requireAdmin: (req, res, next) => next(),
}));
jest.mock('../services/email/gmail-client', () => ({
  getThread: jest.fn(async () => ({ messages: [] })),
  getMessageLabels: jest.fn(async () => ['INBOX']),
  modifyLabels: jest.fn(async () => {}),
  trashMessage: jest.fn(async () => {}),
  ensureLabel: jest.fn(async () => 'Label_Quarantine'),
  getAuthClient: jest.fn(async () => null),
}));
jest.mock('../services/email/vendor-sender', () => ({
  isVendorWeUse: jest.fn(async () => false),
  senderMailbox: jest.fn((raw) => String(raw || '').trim().toLowerCase()),
}));

const express = require('express');
const http = require('http');
const db = require('../models/db');
const gmailClient = require('../services/email/gmail-client');
const { isVendorWeUse } = require('../services/email/vendor-sender');
const {
  NUDGE_AFTER_HOURS,
  collectUnansweredNudges,
  collectUrgentVendorAndAccountItems,
  collectPendingQuarantinePreview,
  collectMorningDigestActionSections,
} = require('../services/email/inbox-hygiene');
const { executeAutoAction } = require('../services/email/email-actions');

const CHAIN_METHODS = [
  'where', 'orWhere', 'whereRaw', 'orWhereRaw', 'whereNot', 'whereNotIn',
  'whereIn', 'whereNull', 'whereNotNull', 'orderBy', 'orderByRaw', 'limit', 'offset',
  'select', 'count', 'whereILike', 'orWhereILike',
];

function setupDb({ select = {}, first = {}, raw = [] } = {}) {
  const state = { updates: [], wheres: [], rawWheres: [], limits: [] };
  const selectQ = Object.fromEntries(Object.entries(select).map(([k, v]) => [k, [...v]]));
  const firstQ = Object.fromEntries(Object.entries(first).map(([k, v]) => [k, [...v]]));
  const rawQ = [...raw];

  db.raw = jest.fn(async () => ({ rows: rawQ.length ? rawQ.shift() : [] }));
  db.mockImplementation((table) => {
    const b = {};
    for (const m of CHAIN_METHODS) {
      b[m] = jest.fn((...args) => {
        if (m === 'where' || m === 'whereIn') state.wheres.push({ table, args });
        if (m === 'whereRaw' || m === 'orWhereRaw') state.rawWheres.push({ table, method: m, args });
        if (m === 'limit') state.limits.push({ table, value: args[0], priorRawCount: state.rawWheres.length });
        if (typeof args[0] === 'function') args[0].call(b, b);
        return b;
      });
    }
    b.clone = jest.fn(() => b);
    b.first = jest.fn(async () => {
      const q = firstQ[table];
      return q && q.length ? q.shift() : null;
    });
    b.update = jest.fn(async (patch) => {
      state.updates.push({ table, patch });
      return 1;
    });
    b.then = (resolve, reject) => {
      const q = selectQ[table];
      return Promise.resolve(q && q.length ? q.shift() : []).then(resolve, reject);
    };
    return b;
  });
  return state;
}

afterEach(() => {
  jest.clearAllMocks();
});

describe('Option A — 7 AM Morning Action List collectors', () => {
  test('collectUnansweredNudges uses the 2-hour cutoff instead of 3 days', async () => {
    expect(NUDGE_AFTER_HOURS).toBe(2);
    const now = new Date('2026-12-01T12:00:00Z');
    setupDb({
      raw: [[{
        id: 'e-lead-1',
        gmail_thread_id: 't-lead-1',
        from_address: 'homeowner@example.com',
        from_name: 'Pat',
        subject: 'Ants in kitchen',
        received_at: '2026-12-01T09:00:00Z',
      }]],
    });
    gmailClient.getThread.mockResolvedValueOnce({
      messages: [{ labelIds: ['INBOX'], internalDate: String(new Date('2026-12-01T09:00:00Z').getTime()) }],
    });

    const nudges = await collectUnansweredNudges(now);
    expect(nudges).toHaveLength(1);
    const params = db.raw.mock.calls[0][1];
    // 4th bind param is `newest` = now - 2 hours
    expect(params[3].toISOString()).toBe('2026-12-01T10:00:00.000Z');
  });

  test('collectUrgentVendorAndAccountItems flags urgent, unlogged invoices, and ops action subjects in SQL before LIMIT', async () => {
    const state = setupDb({
      select: {
        emails: [[
          {
            id: 'e-reauth',
            from_address: 'alerts@platform.example',
            from_name: 'Profile Tool',
            subject: 'GMB reauthentication required for listing',
            classification: 'vendor_communication',
            expense_id: null,
            extracted_data: JSON.stringify({ is_urgent: false }),
          },
          {
            id: 'e-unlogged-inv',
            from_address: 'billing@supplier.example',
            from_name: 'Supplier Co',
            subject: 'Monthly statement',
            classification: 'vendor_invoice',
            expense_id: null,
            extracted_data: JSON.stringify({ is_urgent: false }),
          },
          {
            id: 'e-urgent-flag',
            from_address: 'rep@vendor.example',
            from_name: 'Rep',
            subject: 'Quick note on tomorrow order',
            classification: 'vendor_communication',
            expense_id: null,
            extracted_data: JSON.stringify({ is_urgent: true }),
          },
          {
            id: 'e-logged-inv',
            from_address: 'billing@supplier.example',
            from_name: 'Supplier Co',
            subject: 'Receipt #1234',
            classification: 'vendor_invoice',
            expense_id: 'exp-1',
            extracted_data: JSON.stringify({ is_urgent: false }),
          },
          {
            id: 'e-routine',
            from_address: 'shipping@store.example',
            from_name: 'Store',
            subject: 'Your order has shipped',
            classification: 'vendor_communication',
            expense_id: null,
            extracted_data: JSON.stringify({ is_urgent: false }),
          },
        ]],
      },
    });

    const items = await collectUrgentVendorAndAccountItems(new Date('2026-12-01T12:00:00Z'), 8);
    expect(items.map((i) => i.id)).toEqual(['e-reauth', 'e-unlogged-inv', 'e-urgent-flag']);
    expect(items.map((i) => i.reason)).toEqual(['action_subject', 'unlogged_invoice', 'urgent']);
    const rawSql = state.rawWheres.map((w) => w.args[0]).join(' | ');
    expect(rawSql).toContain("COALESCE(extracted_data->>'is_urgent', '') = 'true'");
    expect(rawSql).toContain("COALESCE(subject, '') ~* ?");
    // All urgency predicates must be applied BEFORE limit(8)
    expect(state.limits).toEqual([{ table: 'emails', value: 8, priorRawCount: state.rawWheres.length }]);
  });

  test('collectPendingQuarantinePreview returns total count and preview items', async () => {
    setupDb({
      select: {
        emails: [
          [{ c: '3' }],
          [
            { id: 'q1', from_address: 'pitch@spam1.example', from_name: 'Pitch 1', subject: 'SEO boost' },
            { id: 'q2', from_address: 'pitch@spam2.example', from_name: null, subject: 'Website redesign' },
          ],
        ],
      },
    });

    const preview = await collectPendingQuarantinePreview(2);
    expect(preview.total).toBe(3);
    expect(preview.items).toHaveLength(2);
  });

  test('collectMorningDigestActionSections formats all three action sections cleanly', async () => {
    setupDb({
      raw: [[{
        id: 'e-lead',
        gmail_thread_id: 't-lead',
        from_address: 'lead@example.com',
        from_name: 'Taylor',
        subject: 'Quote for lawn care',
        received_at: '2026-12-01T08:00:00Z',
      }]],
      select: {
        emails: [
          [{
            id: 'e-ops',
            from_address: 'rep@supply.example',
            from_name: 'Supply Rep',
            subject: 'RE: Price-match request',
            classification: 'vendor_communication',
            expense_id: null,
            extracted_data: JSON.stringify({ is_urgent: false }),
          }],
          [{ c: '2' }],
          [
            { id: 'q1', from_address: 'seo@cold.example', from_name: 'Cold SEO', subject: 'Rank #1 on Google' },
            { id: 'q2', from_address: 'loan@cold.example', from_name: null, subject: 'Fast capital offer' },
          ],
        ],
      },
    });
    gmailClient.getThread.mockResolvedValueOnce({ messages: [{ labelIds: ['INBOX'], internalDate: '0' }] });

    const out = await collectMorningDigestActionSections(new Date('2026-12-01T12:00:00Z'));
    expect(out.hasActionItems).toBe(true);
    expect(out.text).toContain('Awaiting your reply: Taylor ("Quote for lawn care").');
    expect(out.text).toContain('Vendor/account items: Supply Rep ("RE: Price-match request").');
    expect(out.text).toContain('Spam Hold (trashes 8 PM): Cold SEO ("Rank #1 on Google"); loan@cold.example ("Fast capital offer").');
  });
});

describe('Option A — Spam Hold inbox route, stats, and vendor matching', () => {
  function startRouteServer() {
    const router = require('../routes/admin-email');
    const app = express();
    app.use(express.json());
    app.use('/api/admin/email', router);
    return new Promise((resolve) => {
      const server = app.listen(0, () => resolve({ server, port: server.address().port }));
    });
  }

  function getJson(port, path) {
    return new Promise((resolve, reject) => {
      http.get({ hostname: '127.0.0.1', port, path }, (res) => {
        let body = '';
        res.on('data', (chunk) => { body += chunk; });
        res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(body) }));
      }).on('error', reject);
    });
  }

  test('GET /inbox?category=quarantine lists every mail still in the spam hold without requiring is_archived=false', async () => {
    const state = setupDb({
      select: {
        emails: [
          [{ id: 'q-1', subject: 'Cold pitch', auto_action: 'spam_quarantined', is_archived: true, total: 1 }],
        ],
      },
    });
    const { server, port } = await startRouteServer();
    try {
      const res = await getJson(port, '/api/admin/email/inbox?category=quarantine&is_archived=false');
      expect(res.status).toBe(200);
      expect(res.body.total).toBe(1);
      expect(res.body.emails).toEqual([{ id: 'q-1', subject: 'Cold pitch', auto_action: 'spam_quarantined', is_archived: true, attachment_names: [] }]);
      expect(state.wheres.find((w) => w.args[0] === 'auto_action').args[1]).toEqual(['spam_quarantined', 'spam_quarantine_ambiguous', 'spam_reclass_retry']);
      expect(state.wheres.some((w) => w.args[0] === 'is_archived')).toBe(false);
    } finally {
      server.close();
    }
  });

  test('GET /stats includes quarantined and business counts', async () => {
    setupDb({
      select: {
        emails: [
          [{ count: '4' }], // unread
          [{ count: '20' }], // total
          [{ count: '5' }], // vendor
          [{ count: '6' }], // business
          [{ count: '2' }], // starred
          [{ count: '6' }], // today
          [{ count: '3' }], // quarantined
          [{ ms: 60000 }], // next snoozed email back
        ],
      },
    });
    const { server, port } = await startRouteServer();
    try {
      const res = await getJson(port, '/api/admin/email/stats');
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ unread: 4, total: 20, vendor: 5, business: 6, starred: 2, today: 6, quarantined: 3, snooze_back_in_ms: 60000 });
    } finally {
      server.close();
    }
  });

  function postJson(port, path) {
    return new Promise((resolve, reject) => {
      const req = http.request({ hostname: '127.0.0.1', port, path, method: 'POST' }, (res) => {
        let body = '';
        res.on('data', (chunk) => { body += chunk; });
        res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(body) }));
      });
      req.on('error', reject);
      req.end();
    });
  }

  test('POST /message/:id/trash settles spam_quarantined state so trashed items leave Spam Hold', async () => {
    const state = setupDb({
      first: {
        emails: [{ id: 'q-1', gmail_id: 'g-q1', auto_action: 'spam_quarantined', quarantined_at: new Date() }],
      },
    });
    const { server, port } = await startRouteServer();
    try {
      const res = await postJson(port, '/api/admin/email/message/q-1/trash');
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ trashed: true });
      const patch = state.updates.find((u) => u.table === 'emails')?.patch;
      expect(patch).toMatchObject({
        is_archived: true,
        auto_action: 'spam_trashed_manual',
        quarantined_at: null,
      });
    } finally {
      server.close();
    }
  });

  test('handleVendorComm normalizes display-name sender and falls back to isVendorWeUse', async () => {
    const state = setupDb({ first: { vendor_email_domains: [null] } });
    isVendorWeUse.mockResolvedValueOnce(true);

    await executeAutoAction({
      id: 'e-v1',
      from_address: 'Supplier Billing <Orders@SupplyCo.example>',
      authentication_results: 'mx.google.com; dkim=pass header.d=supplyco.example',
    }, { category: 'vendor_communication', confidence: 0.9 });

    expect(state.updates.find((u) => u.table === 'emails')?.patch.auto_action).toBe('vendor_tagged:Known vendor');
  });
});
