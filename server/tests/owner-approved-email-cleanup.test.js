'use strict';

/**
 * Owner-approved exact-sender cleanup (owner ruling 2026-12-15):
 * - ONLY exact senders in blocked_email_senders with reason='owner_approved_unsub'
 *   and domain IS NULL, with strict Gmail authentication and explicit INBOX or SPAM
 *   delivery label (never TRASH/SENT/DRAFT/archived), are claimed atomically,
 *   unsubscribed (best-effort), and moved to Gmail Trash (30-day undo, never
 *   permanent delete).
 * - Refuses backfill/archived/empty-label mail, unauthenticated spoofs, .gov and
 *   protected regulatory domains, operational senders, vendors, customers, open
 *   leads, and Waves outbound threads.
 * - Never overwrites active claims, completed trashes, or retryable Trash failures
 *   with newsletter_kept; preserves DB classification and counts 24h cleanup rows
 *   separately from preview using validated approved_cleanup_at.
 */

jest.mock('googleapis', () => ({ google: {} }));
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/email/gmail-client', () => ({
  trashMessage: jest.fn(async () => {}),
  archiveMessage: jest.fn(async () => {}),
  modifyLabels: jest.fn(async () => {}),
  ensureLabel: jest.fn(async () => 'Label_Quarantine'),
  getThread: jest.fn(async () => ({ messages: [] })),
  getAuthClient: jest.fn(async () => null),
  getMessageLabels: jest.fn(async () => ['INBOX']),
  listAllMessages: jest.fn(async () => ({ messages: [], truncated: false })),
}));
jest.mock('../services/email/auto-unsubscribe', () => ({
  autoUnsubscribe: jest.fn(async () => ({ method: 'list_header_one_click', confirmed: true })),
}));

const db = require('../models/db');
const gmailClient = require('../services/email/gmail-client');
const { autoUnsubscribe } = require('../services/email/auto-unsubscribe');
const {
  maybeHandleOwnerApprovedCleanup,
  executeAutoAction,
  OWNER_APPROVED_UNSUB_PROCESSING,
  OWNER_APPROVED_UNSUB_TRASHED,
  OWNER_APPROVED_UNSUB_CONFIRMED_TRASHED,
  OWNER_APPROVED_UNSUB_TRASH_FAILED,
} = require('../services/email/email-actions');
const {
  isBlocked,
  manualBlockSender,
  OWNER_APPROVED_UNSUB_REASON,
} = require('../services/email/spam-blocker');
const {
  shouldRestoreInboxAfterCancel,
  collectApprovedCleanupSummary,
  collectMorningDigestActionSections,
} = require('../services/email/inbox-hygiene');

const CHAIN_METHODS = [
  'where', 'orWhere', 'whereRaw', 'orWhereRaw', 'whereNot', 'whereNotIn',
  'whereIn', 'whereNull', 'whereNotNull', 'orWhereNotIn', 'orWhereNull',
  'orderBy', 'limit', 'select', 'count',
];

function setupDb({ first = {}, select = {}, raw = [], updateResults = [] } = {}) {
  const state = { updates: [], increments: [], rawWheres: [] };
  const firstQ = Object.fromEntries(Object.entries(first).map(([k, v]) => [k, [...v]]));
  const selectQ = Object.fromEntries(Object.entries(select).map(([k, v]) => [k, [...v]]));
  const rawQ = [...raw];
  const updQ = [...updateResults];
  db.raw = jest.fn((sql, bindings) => Object.assign(
    Promise.resolve({ rows: rawQ.length ? rawQ.shift() : [] }),
    { __rawSql: sql, __bindings: bindings },
  ));

  db.mockImplementation((table) => {
    const b = {};
    for (const m of CHAIN_METHODS) {
      b[m] = jest.fn((...args) => {
        if (m === 'whereRaw') state.rawWheres.push({ table, sql: args[0], bindings: args[1] });
        if (typeof args[0] === 'function') args[0].call(b, b);
        return b;
      });
    }
    b.first = jest.fn(async () => {
      const q = firstQ[table];
      return q && q.length ? q.shift() : null;
    });
    b.update = jest.fn((patch) => {
      state.updates.push({ table, patch });
      const res = updQ.length ? updQ.shift() : 1;
      const promise = res instanceof Error ? Promise.reject(res) : Promise.resolve(res);
      promise.returning = jest.fn(async () => (Array.isArray(res) ? res : [{ id: 'blk-converted', ...patch }]));
      return promise;
    });
    b.increment = jest.fn(async (col, amt) => {
      state.increments.push({ table, col, amt });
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

const AUTH_FOR = (domain) => `mx.google.com; dkim=pass header.d=${domain}; spf=pass smtp.mailfrom=news@${domain}`;
const NOW = new Date('2026-12-15T05:40:00Z');

afterEach(() => {
  jest.clearAllMocks();
});

describe('Owner-approved exact-sender cleanup', () => {
  test('isBlocked defers exact and domain owner_approved_unsub rows, and manualBlockSender refuses that reason', async () => {
    setupDb({
      first: {
        blocked_email_senders: [
          { id: 'blk-approved-1', email_address: 'digest@example-news.com', domain: null, reason: OWNER_APPROVED_UNSUB_REASON },
        ],
      },
    });
    expect(await isBlocked('digest@example-news.com')).toBe(false);

    // Domain row with owner_approved_unsub never triggers ordinary domain auto-trash
    setupDb({
      first: {
        blocked_email_senders: [
          null,
          { id: 'blk-dom-cleanup', email_address: null, domain: 'example-news.com', reason: OWNER_APPROVED_UNSUB_REASON },
        ],
      },
    });
    expect(await isBlocked('other@example-news.com')).toBe(false);

    const refusal = await manualBlockSender({
      email_address: 'digest@example-news.com',
      reason: OWNER_APPROVED_UNSUB_REASON,
    });
    expect(refusal.error).toMatch(/do not create Gmail auto-trash filters/i);
  });

  test('claims atomically, verifies strict auth, preserves DB classification, distinguishes confirmed vs unconfirmed, and moves to Trash', async () => {
    const state = setupDb({
      first: {
        blocked_email_senders: [
          { id: 'blk-approved-1', email_address: 'digest@example-news.com', domain: null, reason: OWNER_APPROVED_UNSUB_REASON },
        ],
      },
    });
    const email = {
      id: 'em-approved-1',
      gmail_id: 'g-approved-1',
      from_address: 'Example News <digest@example-news.com>',
      subject: 'Daily market roundup',
      list_unsubscribe: '<https://example-news.com/unsub>',
      list_unsubscribe_post: 'List-Unsubscribe=One-Click',
      authentication_results: AUTH_FOR('example-news.com'),
      is_archived: false,
      label_ids: ['INBOX'],
    };

    const outcome = await maybeHandleOwnerApprovedCleanup(email, { now: NOW });
    expect(outcome).toEqual({ matched: true, settled: true });
    expect(state.updates[0].patch.auto_action).toBe(OWNER_APPROVED_UNSUB_PROCESSING);
    expect(autoUnsubscribe).toHaveBeenCalledWith(email);
    expect(gmailClient.trashMessage).toHaveBeenCalledWith('g-approved-1');
    expect(state.updates[1].patch).toMatchObject({
      is_archived: true,
      auto_action: OWNER_APPROVED_UNSUB_CONFIRMED_TRASHED,
    });
    expect(state.updates[1].patch.classification.__rawSql).toContain("COALESCE(NULLIF(classification, '')");
    expect(state.updates[1].patch.extracted_data.__rawSql).toContain('approved_cleanup_at');
    expect(state.updates[1].patch.extracted_data.__bindings[0]).toBe(NOW.toISOString());
    expect(state.increments).toContainEqual({ table: 'blocked_email_senders', col: 'blocked_count', amt: 1 });

    // Unconfirmed unsubscribe records owner_approved_unsub_trashed (also covers
    // Gmail SPAM-labeled arrivals that sync into the portal with is_archived=false)
    jest.clearAllMocks();
    autoUnsubscribe.mockResolvedValueOnce({ method: 'none', confirmed: false });
    const state2 = setupDb({
      first: {
        blocked_email_senders: [
          { id: 'blk-approved-1', email_address: 'digest@example-news.com', domain: null, reason: OWNER_APPROVED_UNSUB_REASON },
        ],
      },
    });
    const spamOutcome = await maybeHandleOwnerApprovedCleanup({
      ...email,
      id: 'em-approved-2',
      gmail_id: 'g-approved-2',
      label_ids: ['UNREAD', 'CATEGORY_UPDATES', 'SPAM'],
    }, { now: NOW });
    expect(spamOutcome).toEqual({ matched: true, settled: true });
    expect(gmailClient.trashMessage).toHaveBeenCalledWith('g-approved-2');
    expect(state2.updates[1].patch.auto_action).toBe(OWNER_APPROVED_UNSUB_TRASHED);
  });

  test('refuses unauthenticated/spoofed mail, empty label_ids, backfill/archived mail, protected domains, and domain-wide rows', async () => {
    const baseApproved = {
      blocked_email_senders: [
        { id: 'blk-1', email_address: 'digest@example-news.com', domain: null, reason: OWNER_APPROVED_UNSUB_REASON },
      ],
    };

    // 1. Spoofed auth inside quoted MAIL FROM refused under strict auth
    setupDb({ first: baseApproved });
    const spoofed = await maybeHandleOwnerApprovedCleanup({
      id: 'em-spoof-1',
      gmail_id: 'g-spoof-1',
      from_address: 'digest@example-news.com',
      authentication_results: 'mx.google.com; spf=fail smtp.mailfrom="x dkim=pass header.d=example-news.com y"@evil.example',
      is_archived: false,
      label_ids: ['INBOX'],
    });
    expect(spoofed).toEqual({ matched: false, settled: false });
    expect(autoUnsubscribe).not.toHaveBeenCalled();
    expect(gmailClient.trashMessage).not.toHaveBeenCalled();

    // 2. Empty label_ids, manually archived (no INBOX/SPAM), TRASH, SENT, and DRAFT refused
    for (const badLabels of [[], ['CATEGORY_UPDATES'], ['INBOX', 'TRASH'], ['SPAM', 'SENT'], ['INBOX', 'DRAFT']]) {
      jest.clearAllMocks();
      setupDb({ first: baseApproved });
      const refused = await maybeHandleOwnerApprovedCleanup({
        id: `em-bad-labels-${badLabels.join('-') || 'empty'}`,
        gmail_id: `g-bad-labels-${badLabels.join('-') || 'empty'}`,
        from_address: 'digest@example-news.com',
        authentication_results: AUTH_FOR('example-news.com'),
        is_archived: false,
        label_ids: badLabels,
      });
      expect(refused).toEqual({ matched: false, settled: false });
      expect(gmailClient.trashMessage).not.toHaveBeenCalled();
    }

    // 3. Backfill exclusion propagates through executeAutoAction -> handleNewsletter
    const stateBackfill = setupDb({ first: baseApproved });
    await executeAutoAction({
      id: 'em-bf-1',
      gmail_id: 'g-bf-1',
      from_address: 'digest@example-news.com',
      authentication_results: AUTH_FOR('example-news.com'),
      skip_approved_cleanup: true,
      is_archived: false,
      label_ids: ['INBOX'],
    }, { category: 'marketing_newsletter', confidence: 0.95 });
    expect(autoUnsubscribe).not.toHaveBeenCalled();
    expect(gmailClient.trashMessage).not.toHaveBeenCalled();
    expect(stateBackfill.updates[0].patch.auto_action).toBe('newsletter_kept');

    // 4. Protected government/regulatory domains refused
    for (const protectedAddr of ['alerts@fdacs.gov', 'notices@myfloridacfo.com', 'updates@public.govdelivery.com']) {
      jest.clearAllMocks();
      const dom = protectedAddr.split('@')[1];
      setupDb({
        first: {
          blocked_email_senders: [
            { id: 'blk-gov', email_address: protectedAddr, domain: null, reason: OWNER_APPROVED_UNSUB_REASON },
          ],
        },
      });
      const res = await maybeHandleOwnerApprovedCleanup({
        id: `em-${protectedAddr}`,
        gmail_id: `g-${protectedAddr}`,
        from_address: protectedAddr,
        authentication_results: AUTH_FOR(dom),
        is_archived: false,
        label_ids: ['INBOX'],
      });
      expect(res).toEqual({ matched: false, settled: false });
      expect(autoUnsubscribe).not.toHaveBeenCalled();
      expect(gmailClient.trashMessage).not.toHaveBeenCalled();
    }

    // 5. Domain-wide row refused (exact sender only)
    setupDb({
      first: {
        blocked_email_senders: [
          { id: 'blk-dom', email_address: 'digest@example-news.com', domain: 'example-news.com', reason: OWNER_APPROVED_UNSUB_REASON },
        ],
      },
    });
    const domRes = await maybeHandleOwnerApprovedCleanup({
      id: 'em-dom-1',
      gmail_id: 'g-dom-1',
      from_address: 'digest@example-news.com',
      authentication_results: AUTH_FOR('example-news.com'),
      is_archived: false,
      label_ids: ['INBOX'],
    });
    expect(domRes).toEqual({ matched: false, settled: false });
    expect(gmailClient.trashMessage).not.toHaveBeenCalled();
  });

  test('lost atomic claim and Gmail trash failure do NOT get overwritten by newsletter_kept in executeAutoAction', async () => {
    const baseEmail = {
      id: 'em-race-1',
      gmail_id: 'g-race-1',
      from_address: 'digest@example-news.com',
      authentication_results: AUTH_FOR('example-news.com'),
      is_archived: false,
      label_ids: ['INBOX'],
    };

    // 1. Lost CAS claim -> matched:true, handleNewsletter does not overwrite with newsletter_kept
    const stateRace = setupDb({
      first: {
        blocked_email_senders: [
          { id: 'blk-1', email_address: 'digest@example-news.com', domain: null, reason: OWNER_APPROVED_UNSUB_REASON },
        ],
      },
      updateResults: [0],
    });
    await executeAutoAction(baseEmail, { category: 'marketing_newsletter', confidence: 0.95 });
    expect(autoUnsubscribe).not.toHaveBeenCalled();
    expect(gmailClient.trashMessage).not.toHaveBeenCalled();
    expect(stateRace.updates.some((u) => u.patch.auto_action === 'newsletter_kept')).toBe(false);

    // 2. Gmail trash failure -> settles to owner_approved_unsub_trash_failed, NOT overwritten by newsletter_kept
    jest.clearAllMocks();
    const stateFail = setupDb({
      first: {
        blocked_email_senders: [
          { id: 'blk-1', email_address: 'digest@example-news.com', domain: null, reason: OWNER_APPROVED_UNSUB_REASON },
        ],
      },
    });
    gmailClient.trashMessage.mockRejectedValueOnce(new Error('Gmail API 503'));
    await executeAutoAction(baseEmail, { category: 'marketing_newsletter', confidence: 0.95 });
    expect(stateFail.updates.map((u) => u.patch.auto_action)).toEqual([
      OWNER_APPROVED_UNSUB_PROCESSING,
      OWNER_APPROVED_UNSUB_TRASH_FAILED,
    ]);
  });

  test('shouldRestoreInboxAfterCancel never restores messages trashed by approved cleanup', () => {
    expect(shouldRestoreInboxAfterCancel('marketing_newsletter', OWNER_APPROVED_UNSUB_TRASHED)).toBe(false);
    expect(shouldRestoreInboxAfterCancel('marketing_newsletter', OWNER_APPROVED_UNSUB_CONFIRMED_TRASHED)).toBe(false);
    expect(shouldRestoreInboxAfterCancel('marketing_newsletter', OWNER_APPROVED_UNSUB_PROCESSING)).toBe(false);
    expect(shouldRestoreInboxAfterCancel('marketing_newsletter', 'newsletter_kept')).toBe(true);
  });

  test('collectApprovedCleanupSummary counts all matching rows separately from preview using validated approved_cleanup_at', async () => {
    const tuesdayMorning = new Date('2026-12-15T12:00:00Z');
    const state = setupDb({
      raw: [[]],
      select: {
        emails: [
          [], // urgentOps
          [{ c: '0' }], // quarantine count
          [{ c: '37' }], // approvedCleanup exact total
          [{ id: 'c1', from_address: 'digest@example-news.com', from_name: 'Example News', subject: 'Daily note', gmail_id: 'g1' }], // preview
        ],
      },
    });

    const out = await collectMorningDigestActionSections(tuesdayMorning);
    expect(out.hasActionItems).toBe(false);
    expect(out.approvedCleanup.total).toBe(37);
    expect(out.text).toContain('Approved cleanup (Trash, 30d undo): 37 trashed (Example News).');
    expect(state.rawWheres.some((w) => w.sql.includes('approved_cleanup_at'))).toBe(true);

    setupDb({ select: { emails: [[{ c: '0' }]] } });
    expect(await collectApprovedCleanupSummary(tuesdayMorning)).toEqual({ total: 0, items: [] });
  });

  test('hardening: retry checks live Gmail labels, claim allowlists prior states, settlement failure stays matched, outbound error fails closed, manual domain block still applies, and manual block converts approved row offline', async () => {
    const approvedRow = { id: 'blk-1', email_address: 'digest@example-news.com', domain: null, reason: OWNER_APPROVED_UNSUB_REASON };
    const baseEmail = {
      id: 'em-hard-1',
      gmail_id: 'g-hard-1',
      gmail_thread_id: 'th-hard-1',
      from_address: 'digest@example-news.com',
      authentication_results: AUTH_FOR('example-news.com'),
      is_archived: false,
      label_ids: ['INBOX'],
    };

    // 1. Retry checks live Gmail labels, refuses to trash if operator archived it, and preserves is_archived=true without resurrecting via handleNewsletter
    const stateArchivedRetry = setupDb({ first: { blocked_email_senders: [approvedRow] } });
    gmailClient.getMessageLabels.mockResolvedValueOnce(['CATEGORY_UPDATES']);
    await executeAutoAction({
      ...baseEmail,
      is_archived: true,
      auto_action: OWNER_APPROVED_UNSUB_TRASH_FAILED,
    }, { category: 'marketing_newsletter', confidence: 0.95 });
    expect(gmailClient.getMessageLabels).toHaveBeenCalledWith('g-hard-1');
    expect(autoUnsubscribe).not.toHaveBeenCalled();
    expect(gmailClient.trashMessage).not.toHaveBeenCalled();
    expect(stateArchivedRetry.updates).toEqual([
      expect.objectContaining({
        table: 'emails',
        patch: expect.objectContaining({ auto_action: 'newsletter_kept', is_archived: true }),
      }),
    ]);
    expect(stateArchivedRetry.updates.some((u) => u.patch.is_archived === false)).toBe(false);

    // 2. Claim SQL uses explicit allowlist (never overwrites regulatory/quarantined) and post-trash settlement DB error still returns matched:true without throwing
    jest.clearAllMocks();
    const stateSettleErr = setupDb({
      first: { blocked_email_senders: [approvedRow] },
      updateResults: [1, new Error('db timeout')],
    });
    const postTrashFail = await maybeHandleOwnerApprovedCleanup({ ...baseEmail, gmail_thread_id: null }, { now: NOW });
    expect(postTrashFail).toEqual({ matched: true, settled: false });
    expect(stateSettleErr.rawWheres.some(
      (w) => w.table === 'emails' && w.sql.includes("COALESCE(auto_action, '') IN (?, ?, ?, ?)"),
    )).toBe(true);

    // 3. Outbound-thread DB lookup error fails closed during approved cleanup
    jest.clearAllMocks();
    const origImpl = db.getMockImplementation();
    setupDb({ first: { blocked_email_senders: [approvedRow] } });
    const baseImpl = db.getMockImplementation();
    db.mockImplementation((table) => {
      const builder = baseImpl(table);
      if (table === 'emails') {
        builder.then = (_resolve, reject) => Promise.reject(new Error('pg read error')).then(_resolve, reject);
      }
      return builder;
    });
    const failClosedRes = await maybeHandleOwnerApprovedCleanup(baseEmail, { now: NOW });
    expect(failClosedRes).toEqual({ matched: false, settled: false });
    expect(gmailClient.trashMessage).not.toHaveBeenCalled();
    if (origImpl) db.mockImplementation(origImpl);

    // 4. Independent manual domain block still applies even when exact row is owner_approved_unsub
    jest.clearAllMocks();
    setupDb({
      first: {
        blocked_email_senders: [
          approvedRow,
          { id: 'blk-dom-manual', email_address: null, domain: 'example-news.com', reason: 'Manual block' },
        ],
      },
    });
    expect(await isBlocked('digest@example-news.com')).toBe(true);

    // 5. Manual block converts existing owner_approved_unsub row to Manual block even when Gmail auth is unavailable
    jest.clearAllMocks();
    const stateManualOffline = setupDb({
      first: { blocked_email_senders: [approvedRow] },
    });
    const manualRes = await manualBlockSender({ email_address: 'digest@example-news.com', reason: 'Manual block' });
    expect(manualRes.success).toBe(true);
    expect(stateManualOffline.updates).toContainEqual({
      table: 'blocked_email_senders',
      patch: { reason: 'Manual block' },
    });

    // 6. Already-trashed retry settles to terminal state from email_unsubscribe_log without repeating external calls
    jest.clearAllMocks();
    const stateAlreadyTrashed = setupDb({
      first: {
        blocked_email_senders: [approvedRow],
        email_unsubscribe_log: [{ unsubscribe_method: 'list_header_one_click', status: 'confirmed' }],
      },
    });
    gmailClient.getMessageLabels.mockResolvedValueOnce(['TRASH']);
    const reconciled = await maybeHandleOwnerApprovedCleanup({
      ...baseEmail,
      gmail_thread_id: null,
      is_archived: true,
      label_ids: ['TRASH'],
      auto_action: OWNER_APPROVED_UNSUB_PROCESSING,
    }, { now: NOW });
    expect(reconciled).toEqual({ matched: true, settled: true });
    expect(autoUnsubscribe).not.toHaveBeenCalled();
    expect(gmailClient.trashMessage).not.toHaveBeenCalled();
    expect(stateAlreadyTrashed.updates[1].patch.auto_action).toBe(OWNER_APPROVED_UNSUB_CONFIRMED_TRASHED);

    // 7. Transient Gmail label-read error on retry defers without overwriting retry marker with newsletter_kept
    jest.clearAllMocks();
    const stateLabelErr = setupDb({ first: { blocked_email_senders: [approvedRow] } });
    gmailClient.getMessageLabels.mockRejectedValueOnce(new Error('Gmail API 503'));
    await executeAutoAction({
      ...baseEmail,
      auto_action: OWNER_APPROVED_UNSUB_TRASH_FAILED,
    }, { category: 'marketing_newsletter', confidence: 0.95 });
    expect(stateLabelErr.updates.some((u) => u.patch.auto_action === 'newsletter_kept')).toBe(false);
  });
});
