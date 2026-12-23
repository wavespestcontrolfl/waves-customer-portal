/**
 * Guards against runaway Gmail expired-cursor backfill & historical email
 * automation (2026-12-15 incident hardening):
 *  - strict expired-cursor error matching (404 / HISTORY_BACKLOG_EXCEEDED only)
 *  - bounded expired-cursor recovery query (`after:<epoch>`, max 14d, min 2d)
 *  - backfill / >14d mail never trashed by blocklist or sent to paid LLM classifier
 *  - 14d staleness guards in classifyEmail & executeAutoAction (with manual override)
 *  - hourly email_classify spend circuit breaker + deduplicated admin alert
 *  - invoice receiptDate falls back to email.received_at ET date (not today)
 *  - handleComplaint removes duplicate Gmail STARRED call
 *  - hourly read-only email-sync-health check raises and clears alerts
 */
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/llm/call', () => ({ dispatchWithFallback: jest.fn(), anthropicText: jest.fn(() => '') }));
jest.mock('../services/email/gmail-client', () => ({
  isConnected: jest.fn(),
  getHistory: jest.fn(),
  getMessage: jest.fn(),
  getProfileHistoryId: jest.fn(),
  listMessages: jest.fn(),
  trashMessage: jest.fn(),
  modifyLabels: jest.fn(),
  createDraft: jest.fn(),
}));
jest.mock('../services/email/spam-blocker', () => ({
  isBlocked: jest.fn(async () => false),
  isOperationalDomain: jest.fn(() => false),
  isGovernmentDomain: jest.fn(() => false),
  domainFromAddress: (a) => String(a || '').split('@')[1]?.toLowerCase() || '',
  domainMatches: jest.fn(() => false),
  normalizeAddress: (a) => String(a || '').trim().toLowerCase(),
}));
jest.mock('../services/zelle-notice-reconciler', () => ({ sweepStaleClaims: jest.fn(async () => 0) }));
jest.mock('../services/content/email-approvals', () => ({ isApprovalControlMessage: jest.fn(async () => false) }));
jest.mock('../services/newsletter-proof', () => ({ maybeHandleProofApproval: jest.fn(async () => false), isProofApprovalEnabled: () => false }));
jest.mock('../services/notification-service', () => ({ notifyAdmin: jest.fn() }));
jest.mock('../services/admin-alert-episodes', () => ({
  openAdminAlertKeys: jest.fn(async () => []),
  closeAdminAlertKeys: jest.fn(async () => 1),
}));

const db = require('../models/db');
const gmail = require('../services/email/gmail-client');
const { isBlocked } = require('../services/email/spam-blocker');
const { dispatchWithFallback } = require('../services/llm/call');
const { notifyAdmin } = require('../services/notification-service');
const episodes = require('../services/admin-alert-episodes');
const emailSync = require('../services/email/email-sync');
const emailClassifier = require('../services/email/email-classifier');
const emailActions = require('../services/email/email-actions');
const { receiptDate } = require('../services/email/invoice-processor');
const emailSyncHealth = require('../services/email/email-sync-health');
const { processReceiptEmail } = require('../services/purchase-receipts/sweep');
const { STALE_EMAIL_SKIPPED } = require('../services/email/email-staleness');

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = new Date('2026-12-15T12:00:00Z');

let tables;
function installDb(overrides = {}) {
  tables = {
    email_sync_state: [{
      id: 1,
      last_history_id: '100',
      last_sync_at: new Date(NOW.getTime() - 10 * 60 * 1000),
      initial_sync_completed_at: new Date('2026-04-01T00:00:00Z'),
      initial_scan_started_at: new Date('2026-04-01T00:00:00Z'),
      refresh_token: 'tok-redacted',
      emails_synced: 0,
      errors: null,
    }],
    emails: [],
    email_attachments: [],
    customers: [],
    vendor_email_domains: [],
    system_settings: [],
    leads: [],
    ...overrides,
  };
  db.mockReset();
  db.schema = { hasColumn: jest.fn(async () => true) };
  db.raw = jest.fn(async () => ({ rows: [] }));
  db.fn = { now: () => new Date() };
  db.transaction = jest.fn(async (work) => work(db));
  db.mockImplementation((table) => {
    if (!(table in tables)) throw new Error(`Unexpected table ${table}`);
    const predicates = [];
    let operation = 'select';
    let value;
    let mergeValue = null;
    let first = false;
    let returnColumn;
    let limitCount = null;
    const execute = () => {
      let matched = tables[table].filter((row) => predicates.every((fn) => fn(row)));
      if (operation === 'insert') {
        const inserted = [];
        for (const data of Array.isArray(value) ? value : [value]) {
          if (table === 'emails' && tables.emails.some((r) => r.gmail_id === data.gmail_id)) continue;
          if (table === 'system_settings' && mergeValue) {
            const existing = tables.system_settings.find((r) => r.key === data.key);
            if (existing) { Object.assign(existing, mergeValue); inserted.push(existing); continue; }
          }
          const row = { id: `${table}-${tables[table].length + 1}`, ...(table === 'emails' ? { is_archived: false } : {}), ...data };
          tables[table].push(row);
          inserted.push(row);
        }
        return returnColumn === 'id' ? inserted.map((r) => ({ id: r.id })) : inserted.map((r) => ({ ...r }));
      }
      if (operation === 'update') {
        matched.forEach((row) => Object.assign(row, value));
        return matched.length;
      }
      if (operation === 'increment') {
        matched.forEach((row) => { row[value[0]] = (row[value[0]] || 0) + value[1]; });
        return matched.length;
      }
      if (operation === 'count') {
        return first ? { n: String(matched.length) } : [{ n: String(matched.length), count: String(matched.length) }];
      }
      if (limitCount != null) matched = matched.slice(0, limitCount);
      return first ? (matched[0] ? { ...matched[0] } : undefined) : matched.map((r) => ({ ...r }));
    };
    const chain = {
      where(a, b, c) {
        if (typeof a === 'function') {
          // Run nested predicate group with OR support
          const group = makeGroup();
          a(group);
          predicates.push(group.evalRow);
        } else if (typeof a === 'object' && a !== null) {
          predicates.push((row) => Object.entries(a).every(([k, v]) => row[k] === v));
        } else if (c !== undefined) {
          predicates.push((row) => compareOp(row[a], b, c));
        } else {
          predicates.push((row) => row[a] === b);
        }
        return chain;
      },
      whereNull(col) { predicates.push((row) => row[col] == null); return chain; },
      whereNotNull(col) { predicates.push((row) => row[col] != null); return chain; },
      whereIn(col, list) { predicates.push((row) => list.includes(row[col])); return chain; },
      whereRaw(sql) {
        if (typeof sql === 'string' && sql.includes("received_at < created_at - INTERVAL '14 days'")) {
          predicates.push((row) => (
            row.received_at != null && row.created_at != null
            && new Date(row.received_at).getTime() < new Date(row.created_at).getTime() - 14 * DAY_MS
          ));
        }
        if (typeof sql === 'string' && sql.includes("manual_reclassified")) {
          predicates.push((row) => {
            const meta = typeof row.extracted_data === 'string' ? JSON.parse(row.extracted_data) : (row.extracted_data || {});
            return String(meta?.manual_reclassified || '') !== 'true';
          });
        }
        return chain;
      },
      orderBy() { return chain; },
      first() { first = true; return chain; },
      limit(n) { limitCount = n; return chain; },
      select() { return chain; },
      count() { operation = 'count'; return chain; },
      insert(data) { operation = 'insert'; value = data; return chain; },
      update(data) { operation = 'update'; value = data; return chain; },
      increment(...args) { operation = 'increment'; value = args; return chain; },
      onConflict() { return chain; },
      merge(data) { mergeValue = data; return chain; },
      ignore() { return chain; },
      returning(col) { returnColumn = col; return chain; },
      then(resolve, reject) { return Promise.resolve().then(execute).then(resolve, reject); },
    };
    return chain;
  });
}

function compareOp(lhs, op, rhs) {
  const l = lhs instanceof Date ? lhs.getTime() : (typeof lhs === 'string' && !Number.isNaN(Date.parse(lhs)) && rhs instanceof Date ? Date.parse(lhs) : lhs);
  const r = rhs instanceof Date ? rhs.getTime() : rhs;
  if (op === '<') return l < r;
  if (op === '<=') return l <= r;
  if (op === '>') return l > r;
  if (op === '>=') return l >= r;
  if (op === 'like') {
    const prefix = String(rhs).replace(/%$/, '');
    return typeof lhs === 'string' && lhs.startsWith(prefix);
  }
  return l === r;
}

function makeGroup() {
  const branches = [];
  const addBranch = (kind, fn) => {
    branches.push({ kind, fn });
  };
  const api = {
    where(a, b, c) {
      if (typeof a === 'function') {
        const sub = makeGroup();
        a(sub);
        addBranch('and', sub.evalRow);
      } else if (typeof a === 'object' && a !== null) {
        addBranch('and', (row) => Object.entries(a).every(([k, v]) => row[k] === v));
      } else if (c !== undefined) {
        addBranch('and', (row) => compareOp(row[a], b, c));
      } else {
        addBranch('and', (row) => row[a] === b);
      }
      return api;
    },
    orWhere(a, b, c) {
      if (typeof a === 'function') {
        const sub = makeGroup();
        a(sub);
        addBranch('or', sub.evalRow);
      } else if (typeof a === 'object' && a !== null) {
        addBranch('or', (row) => Object.entries(a).every(([k, v]) => row[k] === v));
      } else if (c !== undefined) {
        addBranch('or', (row) => compareOp(row[a], b, c));
      } else {
        addBranch('or', (row) => row[a] === b);
      }
      return api;
    },
    whereNull(col) { addBranch('and', (row) => row[col] == null); return api; },
    whereRaw() { return api; },
    whereIn(col, list) { addBranch('and', (row) => list.includes(row[col])); return api; },
    evalRow(row) {
      let acc = true;
      for (let i = 0; i < branches.length; i += 1) {
        const val = branches[i].fn(row);
        acc = i === 0 ? val : (branches[i].kind === 'or' ? (acc || val) : (acc && val));
      }
      return acc;
    },
  };
  return api;
}

beforeEach(() => {
  jest.clearAllMocks();
  delete process.env.EMAIL_CLASSIFY_HOURLY_CAP;
  delete process.env.GATE_PURCHASE_RECEIPT_RESTOCK;
  delete process.env.GATE_EMAIL_AUTH_STRICT;
  delete process.env.GATE_EMAIL_AUTO_DRAFTS;
  emailClassifier._resetHourlyClassifyCapForTests();
  installDb();
  gmail.isConnected.mockResolvedValue(true);
  gmail.getProfileHistoryId.mockResolvedValue('500');
  gmail.listMessages.mockResolvedValue([]);
  notifyAdmin.mockResolvedValue({ id: 'alert-1' });
  episodes.openAdminAlertKeys.mockResolvedValue([]);
  episodes.closeAdminAlertKeys.mockResolvedValue(1);
});

describe('Gmail expired-cursor detection and bounded recovery sync', () => {
  test('isHistoryExpiredError matches 404 and HISTORY_BACKLOG_EXCEEDED only, never loose historyId text', () => {
    expect(emailSync.isHistoryExpiredError({ code: 404 })).toBe(true);
    expect(emailSync.isHistoryExpiredError({ status: 404 })).toBe(true);
    expect(emailSync.isHistoryExpiredError({ response: { status: 404 } })).toBe(true);
    expect(emailSync.isHistoryExpiredError({ code: 'HISTORY_BACKLOG_EXCEEDED' })).toBe(true);
    expect(emailSync.isHistoryExpiredError(new Error('transient 500 reading historyId stream'))).toBe(false);
    expect(emailSync.isHistoryExpiredError(Object.assign(new Error('historyId timeout'), { code: 503 }))).toBe(false);
  });

  test('incrementalSync does not null last_history_id or bump last_sync_at on a transient error mentioning historyId', async () => {
    const priorSyncAt = new Date('2026-12-15T11:50:00Z');
    installDb({
      email_sync_state: [{
        id: 1,
        last_history_id: '100',
        last_sync_at: priorSyncAt,
        initial_sync_completed_at: new Date('2026-04-01T00:00:00Z'),
        refresh_token: 'tok',
      }],
    });
    gmail.getHistory.mockRejectedValueOnce(Object.assign(new Error('503 temporary historyId lookup error'), { code: 503 }));

    await emailSync.syncEmails();
    expect(tables.email_sync_state[0].last_history_id).toBe('100');
    expect(tables.email_sync_state[0].last_sync_at).toEqual(priorSyncAt);
  });

  test('incrementalSync resets cursor on HISTORY_BACKLOG_EXCEEDED', async () => {
    const err = Object.assign(new Error('backlog exceeded'), { code: 'HISTORY_BACKLOG_EXCEEDED' });
    gmail.getHistory.mockRejectedValueOnce(err);

    await emailSync.syncEmails();
    expect(tables.email_sync_state[0].last_history_id).toBeNull();
  });

  test('buildRecoveryListQuery bounds lookback between 2 days and 14 days', () => {
    const recent = emailSync.buildRecoveryListQuery({ last_sync_at: new Date(NOW.getTime() - 10 * 60 * 1000) }, NOW);
    const expectedRecent = Math.floor((NOW.getTime() - 2 * DAY_MS - 10 * 60 * 1000) / 1000);
    expect(recent).toBe(`after:${expectedRecent}`);

    const sixDaysAgo = emailSync.buildRecoveryListQuery({ last_sync_at: new Date(NOW.getTime() - 6 * DAY_MS) }, NOW);
    expect(sixDaysAgo).toBe(`after:${Math.floor((NOW.getTime() - 8 * DAY_MS) / 1000)}`);

    const sixtyDaysAgo = emailSync.buildRecoveryListQuery({ last_sync_at: new Date(NOW.getTime() - 60 * DAY_MS) }, NOW);
    expect(sixtyDaysAgo).toBe(`after:${Math.floor((NOW.getTime() - 14 * DAY_MS) / 1000)}`);

    const futureSkew = emailSync.buildRecoveryListQuery({ last_sync_at: new Date(NOW.getTime() + 3 * DAY_MS) }, NOW);
    expect(futureSkew).toBe(`after:${Math.floor((NOW.getTime() - 2 * DAY_MS) / 1000)}`);

    const legacyError = emailSync.buildRecoveryListQuery({ last_sync_at: new Date(NOW.getTime() - 10 * 60 * 1000), errors: 'previous failure' }, NOW);
    expect(legacyError).toBe(`after:${Math.floor((NOW.getTime() - 14 * DAY_MS) / 1000)}`);
  });

  test('recovery fullSync passes bounded after: query instead of unbounded empty query and skips automation on stale mail', async () => {
    installDb({
      email_sync_state: [{
        id: 1,
        last_history_id: null,
        last_sync_at: new Date(Date.now() - 30 * 60 * 1000),
        initial_sync_completed_at: new Date('2026-04-01T00:00:00Z'),
        refresh_token: 'tok',
      }],
    });
    isBlocked.mockResolvedValue(true);
    gmail.listMessages.mockResolvedValueOnce([{ id: 'old-msg-1' }]);
    gmail.getMessage.mockResolvedValueOnce({
      gmail_id: 'old-msg-1',
      gmail_thread_id: 't-old',
      from_address: 'sender@example.invalid',
      from_name: 'Old Sender',
      to_address: 'contact@wavespestcontrol.com',
      subject: 'Historical inquiry',
      body_text: 'Looking for service',
      label_ids: ['INBOX'],
      received_at: new Date(Date.now() - 90 * DAY_MS),
      is_read: true,
      is_starred: false,
      has_attachments: false,
      attachments: [],
    });

    const result = await emailSync.syncEmails();
    expect(result).toEqual({ newEmails: 1, fullSync: true });
    expect(gmail.listMessages.mock.calls[0][0]).toMatch(/^after:\d+$/);
    expect(isBlocked).not.toHaveBeenCalled();
    expect(gmail.trashMessage).not.toHaveBeenCalled();
    expect(dispatchWithFallback).not.toHaveBeenCalled();
    expect(tables.emails[0].auto_action).toBe('backfill_skipped');
    expect(tables.emails[0].customer_bell_settled_at).toBeInstanceOf(Date);
    expect(tables.email_sync_state[0].last_history_id).toBe('500');
  });

  test('upsertEmail with backfill=true never trashes blocked senders or calls classifier', async () => {
    isBlocked.mockResolvedValue(true);
    const inserted = await emailSync.upsertEmail({
      gmail_id: 'bf-1',
      gmail_thread_id: 't-bf-1',
      from_address: 'blocked@example.invalid',
      from_name: 'Blocked Sender',
      to_address: 'contact@wavespestcontrol.com',
      subject: 'Old promo',
      body_text: 'Old promo text',
      label_ids: ['INBOX'],
      received_at: new Date(),
      is_read: true,
      is_starred: false,
      has_attachments: false,
      attachments: [],
    }, { backfill: true });

    expect(inserted).toBe(true);
    expect(isBlocked).not.toHaveBeenCalled();
    expect(gmail.trashMessage).not.toHaveBeenCalled();
    expect(dispatchWithFallback).not.toHaveBeenCalled();
    expect(tables.emails[0].auto_action).toBe('backfill_skipped');
    expect(tables.emails[0].is_archived).toBe(false);

    // Archived historical mail (no INBOX label) is stored archived, never cluttering the active inbox
    await emailSync.upsertEmail({
      gmail_id: 'bf-arch', gmail_thread_id: 't-bf-arch', from_address: 'old@example.invalid',
      from_name: 'Old', to_address: 'contact@wavespestcontrol.com', subject: 'Archived',
      body_text: 'Archived', label_ids: ['CATEGORY_UPDATES'], received_at: new Date(Date.now() - 90 * DAY_MS),
      is_read: true, is_starred: false, has_attachments: false, attachments: [],
    }, { backfill: true });
    expect(tables.emails[1].is_archived).toBe(true);
  });
  test('recovery fullSync raises a deduplicated gap alert when outage exceeded 14 days', async () => {
    installDb({
      email_sync_state: [{
        id: 1,
        last_history_id: null,
        last_sync_at: new Date(Date.now() - 45 * DAY_MS),
        initial_sync_completed_at: new Date('2026-04-01T00:00:00Z'),
        refresh_token: 'tok',
      }],
    });
    gmail.listMessages.mockResolvedValueOnce([]);
    await emailSync.syncEmails();
    expect(notifyAdmin).toHaveBeenCalledTimes(1);
    const [category, headline, , opts] = notifyAdmin.mock.calls[0];
    expect(category).toBe('system');
    expect(headline).toBe('System — review skipped Gmail archive gap');
    expect(opts.dedupeKey).toMatch(/^email-sync-gap:\d{4}-\d{2}-\d{2}$/);
  });

  test('processReceiptEmail skips backfill_skipped and stale_email_skipped emails', async () => {
    process.env.GATE_PURCHASE_RECEIPT_RESTOCK = 'true';
    process.env.PURCHASE_RECEIPT_SINCE = '2026-01-01T00:00:00Z';
    try {
      expect(await processReceiptEmail({ id: 'e-bf', auto_action: 'backfill_skipped', received_at: new Date() }))
        .toEqual({ skipped: 'backfill' });
      expect(await processReceiptEmail({ id: 'e-st', auto_action: STALE_EMAIL_SKIPPED, received_at: new Date() }))
        .toEqual({ skipped: 'backfill' });
    } finally {
      delete process.env.GATE_PURCHASE_RECEIPT_RESTOCK;
      delete process.env.PURCHASE_RECEIPT_SINCE;
    }
  });
});

describe('classifyEmail staleness guard and hourly spend circuit breaker', () => {
  test('classifyEmail skips >14d email with zero LLM calls and preserves any existing auto_action', async () => {
    installDb({
      emails: [
        { id: 'e-stale-null', from_address: 'a@example.invalid', subject: 'Old', body_text: 'Hi', received_at: new Date(NOW.getTime() - 20 * DAY_MS), auto_action: null },
        { id: 'e-stale-booked', from_address: 'b@example.invalid', subject: 'Old inv', body_text: 'Paid', received_at: new Date(NOW.getTime() - 20 * DAY_MS), auto_action: 'expense_created:exp-1' },
      ],
    });

    expect(await emailClassifier.classifyEmail(tables.emails[0], { now: NOW })).toBeNull();
    expect(await emailClassifier.classifyEmail(tables.emails[1], { now: NOW })).toBeNull();
    expect(dispatchWithFallback).not.toHaveBeenCalled();
    expect(tables.emails[0].auto_action).toBe(STALE_EMAIL_SKIPPED);
    expect(tables.emails[1].auto_action).toBe('expense_created:exp-1');
  });

  test('hourly cap uses atomic system_settings reservation, stamps classify_cap_deferred, alerts once, and retries next hour', async () => {
    process.env.EMAIL_CLASSIFY_HOURLY_CAP = '2';
    emailClassifier._resetHourlyClassifyCapForTests();
    installDb({
      emails: [
        { id: 'e-1', from_address: 'a@example.invalid', subject: 'One', body_text: 'x', received_at: NOW, auto_action: null, is_archived: false, classification: null },
        { id: 'e-2', from_address: 'b@example.invalid', subject: 'Two', body_text: 'x', received_at: NOW, auto_action: null, is_archived: false, classification: null },
        { id: 'e-3', from_address: 'c@example.invalid', subject: 'Three', body_text: 'x', received_at: NOW, auto_action: null, is_archived: false, classification: null },
      ],
      system_settings: [
        { key: emailClassifier.CLASSIFY_CAP_SETTING_KEY, value: JSON.stringify({ bucket: '2026-12-15T12', count: 1 }) },
      ],
    });
    dispatchWithFallback.mockResolvedValue({ ok: true, json: { category: 'other', confidence: 0.9, summary: 'Note' } });

    // Shared DB bucket already holds 1 -> 1st call succeeds (2/2), 2nd & 3rd defer durably.
    expect(await emailClassifier.classifyEmail(tables.emails[0], { now: NOW })).toMatchObject({ category: 'other' });
    expect(await emailClassifier.classifyEmail(tables.emails[1], { now: NOW })).toBeNull();
    expect(await emailClassifier.classifyEmail(tables.emails[2], { now: NOW })).toBeNull();

    expect(dispatchWithFallback).toHaveBeenCalledTimes(1);
    expect(tables.emails[1].auto_action).toBe(emailClassifier.CLASSIFY_CAP_DEFERRED);
    expect(tables.emails[2].auto_action).toBe(emailClassifier.CLASSIFY_CAP_DEFERRED);
    expect(notifyAdmin).toHaveBeenCalledTimes(1);
    const [category, headline, why, opts] = notifyAdmin.mock.calls[0];
    expect(category).toBe('system');
    expect(headline).toBe('System — check high email classifier volume');
    expect(why).toContain('hourly safety cap');
    expect(opts).toMatchObject({
      bell: true,
      dedupeKey: 'email-classify-cap:2026-12-15T12',
      link: '/admin/communications#tab=email',
    });

    // Same hour sweep does not burn or churn deferred rows
    expect(await emailClassifier.sweepDeferredClassifications({ now: NOW })).toBe(0);
    expect(dispatchWithFallback).toHaveBeenCalledTimes(1);

    // Next hour opens -> sweep durably classifies both deferred emails!
    const nextHour = new Date(NOW.getTime() + 60 * 60 * 1000);
    expect(await emailClassifier.sweepDeferredClassifications({ now: nextHour })).toBe(2);
    expect(dispatchWithFallback).toHaveBeenCalledTimes(3);
    expect(tables.emails[1].classification).toBe('other');
    expect(tables.emails[2].classification).toBe('other');
  });

  test('an email whose first sorting failed is tried again, up to three times, then the office is told once', async () => {
    emailClassifier._resetHourlyClassifyCapForTests();
    const alert = jest.spyOn(require('../services/admin-alert-compose'), 'raiseAdminAlert').mockResolvedValueOnce(null).mockResolvedValue({ id: 1 });
    installDb({ emails: [
      { id: 'e-new', from_address: 'c@example.invalid', subject: 'Quote', body_text: 'x', received_at: NOW, auto_action: null, is_archived: false, classification: null, updated_at: NOW },
      { id: 'e-sorted', from_address: 'd@example.invalid', subject: 'Quote', body_text: 'x', received_at: NOW, auto_action: null, is_archived: false, classification: 'other', updated_at: NOW },
    ], system_settings: [] });
    dispatchWithFallback.mockResolvedValueOnce({ ok: true, text: 'not json' }).mockRejectedValue(new Error('provider 529'));
    await emailClassifier.classifyEmail({ ...tables.emails[0] }, { now: NOW });
    await emailClassifier.classifyEmail({ ...tables.emails[1] }, { now: NOW });
    expect(tables.emails.map((row) => row.auto_action)).toEqual([`${emailClassifier.CLASSIFY_CAP_DEFERRED}:1`, null]);
    for (const minutes of [11, 22]) await emailClassifier.sweepDeferredClassifications({ now: new Date(NOW.getTime() + minutes * 60 * 1000) });
    // The alert could not be saved, so the email is not given up on: it is tried again, and then the office is told.
    expect(tables.emails[0].auto_action).not.toBe(emailClassifier.CLASSIFY_CAP_FAILED);
    await emailClassifier.sweepDeferredClassifications({ now: new Date(NOW.getTime() + 33 * 60 * 1000) });
    expect(tables.emails[0].auto_action).toBe(emailClassifier.CLASSIFY_CAP_FAILED);
    expect(alert).toHaveBeenCalledTimes(2);
    expect(require('../services/admin-alert-compose').composeAdminAlert(alert.mock.calls[0][1])).toBeTruthy();
    alert.mockRestore();
  });

  test('deferred sweep skips archived/already-classified mail, never resets a newer hour bucket, and parks after 3 failures', async () => {
    process.env.EMAIL_CLASSIFY_HOURLY_CAP = '10';
    emailClassifier._resetHourlyClassifyCapForTests();
    const newerHour = new Date(NOW.getTime() + 60 * 60 * 1000);
    installDb({
      emails: [
        { id: 'e-arch', from_address: 'a@example.invalid', subject: 'Archived', body_text: 'x', received_at: NOW, auto_action: emailClassifier.CLASSIFY_CAP_DEFERRED, is_archived: true, classification: null, updated_at: NOW },
        { id: 'e-staff', from_address: 'b@example.invalid', subject: 'Staff', body_text: 'x', received_at: NOW, auto_action: emailClassifier.CLASSIFY_CAP_DEFERRED, is_archived: false, classification: 'other', updated_at: NOW },
        { id: 'e-fail', from_address: 'c@example.invalid', subject: 'Boom', body_text: 'x', received_at: NOW, auto_action: emailClassifier.CLASSIFY_CAP_DEFERRED, is_archived: false, classification: null, updated_at: NOW },
      ],
      // Stored bucket is ALREADY ahead of NOW (2026-12-15T13 with count 4)
      system_settings: [
        { key: emailClassifier.CLASSIFY_CAP_SETTING_KEY, value: JSON.stringify({ bucket: '2026-12-15T13', count: 4 }) },
      ],
    });
    dispatchWithFallback.mockRejectedValue(new Error('provider 529'));

    // 1st attempt at NOW joins newer bucket 13 (count 4 -> 5, never resets backwards!) and moves e-fail to :1
    expect(await emailClassifier.sweepDeferredClassifications({ now: NOW })).toBe(0);
    expect(dispatchWithFallback).toHaveBeenCalledTimes(1);
    expect(JSON.parse(tables.system_settings[0].value)).toEqual({ bucket: '2026-12-15T13', count: 5 });
    expect(tables.emails[2].auto_action).toBe(`${emailClassifier.CLASSIFY_CAP_DEFERRED}:1`);

    // Immediate retry within 10m backoff is skipped
    expect(await emailClassifier.sweepDeferredClassifications({ now: new Date(NOW.getTime() + 2 * 60 * 1000) })).toBe(0);
    expect(dispatchWithFallback).toHaveBeenCalledTimes(1);

    // 2nd and 3rd failures past backoff park the row permanently as classify_cap_failed
    tables.emails[2].updated_at = new Date(newerHour.getTime() - 15 * 60 * 1000);
    await emailClassifier.sweepDeferredClassifications({ now: newerHour });
    expect(tables.emails[2].auto_action).toBe(`${emailClassifier.CLASSIFY_CAP_DEFERRED}:2`);
    tables.emails[2].updated_at = new Date(newerHour.getTime() - 15 * 60 * 1000);
    await emailClassifier.sweepDeferredClassifications({ now: newerHour });
    expect(tables.emails[2].auto_action).toBe(emailClassifier.CLASSIFY_CAP_FAILED);

    // Parked row is never retried again
    const callsAfterPark = dispatchWithFallback.mock.calls.length;
    await emailClassifier.sweepDeferredClassifications({ now: new Date(newerHour.getTime() + 60 * 60 * 1000) });
    expect(dispatchWithFallback).toHaveBeenCalledTimes(callsAfterPark);
  });
});

describe('executeAutoAction staleness guard, manual override, and complaint label dedupe', () => {
  test('executeAutoAction skips >14d non-regulatory emails unless allowStale or staff_label is set', async () => {
    const staleEmail = {
      id: 'e-old-lead',
      gmail_id: 'g-old-lead',
      from_address: 'lead@example.invalid',
      from_name: 'Jane Example',
      subject: 'Need quote',
      body_text: 'Please quote pest control',
      received_at: new Date(NOW.getTime() - 30 * DAY_MS),
      auto_action: null,
    };
    installDb({ emails: [staleEmail] });

    const res = await emailActions.executeAutoAction(staleEmail, { category: 'lead_inquiry', confidence: 0.95 }, { now: NOW });
    expect(res).toEqual({ ok: true, skipped: true, reason: 'stale_email' });
    expect(tables.emails[0].auto_action).toBe(STALE_EMAIL_SKIPPED);
    expect(tables.leads).toHaveLength(0);
    expect(gmail.createDraft).not.toHaveBeenCalled();
  });

  test('executeAutoAction runs complaint handler when allowStale=true and calls modifyLabels only once', async () => {
    const oldComplaint = {
      id: 'e-old-comp',
      gmail_id: 'g-old-comp',
      from_address: 'customer@example.invalid',
      from_name: 'Jane Example',
      subject: 'Missed stop',
      body_text: 'Nobody came',
      received_at: new Date(NOW.getTime() - 30 * DAY_MS),
      auto_action: null,
    };
    installDb({ emails: [oldComplaint] });

    const res = await emailActions.executeAutoAction(
      oldComplaint,
      { category: 'complaint', confidence: 0.95, summary: 'Missed visit' },
      { allowStale: true, now: NOW },
    );
    expect(res).toEqual({ ok: true });
    expect(tables.emails[0].auto_action).toBe('complaint_flagged');
    expect(gmail.modifyLabels).toHaveBeenCalledTimes(1);
    expect(gmail.modifyLabels).toHaveBeenCalledWith('g-old-comp', ['IMPORTANT', 'STARRED'], []);
  });
});

describe('invoice receiptDate fallback', () => {
  test('falls back to Eastern date of email.received_at instead of today across year boundary', () => {
    jest.useFakeTimers().setSystemTime(new Date('2027-01-01T06:00:00Z')); // Jan 1, 2027 ET
    try {
      const result = receiptDate(null, null, '2026-12-31T23:45:00-05:00');
      expect(result).toEqual({ invoiceDate: '2026-12-31', dateFromInvoice: false });

      const explicit = receiptDate({ invoice_date: '2026-12-28' }, null, '2026-12-31T23:45:00-05:00');
      expect(explicit).toEqual({ invoiceDate: '2026-12-28', dateFromInvoice: true });

      const noEmailDate = receiptDate(null, null, null);
      expect(noEmailDate).toEqual({ invoiceDate: '2027-01-01', dateFromInvoice: false });
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('email-sync-health hourly live check', () => {
  test('raises cursor and backfill alerts when unhealthy and auto-closes both when healthy', async () => {
    installDb({
      email_sync_state: [{
        id: 1,
        last_history_id: null,
        last_sync_at: new Date(NOW.getTime() - 25 * 60 * 1000),
        initial_sync_completed_at: new Date('2026-04-01T00:00:00Z'),
        refresh_token: 'tok',
        errors: 'History expired',
      }],
      emails: [{
        id: 'e-bad-bf',
        received_at: new Date(NOW.getTime() - 60 * DAY_MS),
        created_at: new Date(NOW.getTime() - 60 * 60 * 1000),
        auto_action: 'expense_created:exp-1',
        extracted_data: null,
      }],
    });

    const unhealthy = await emailSyncHealth.runEmailSyncHealthCheck({ now: NOW });
    expect(unhealthy).toEqual({ cursorHealthy: false, cursorReason: 'missing_cursor', historicalCount: 1 });
    expect(notifyAdmin).toHaveBeenCalledTimes(2);
    expect(notifyAdmin.mock.calls.map((c) => c[3].dedupeKey)).toEqual([
      emailSyncHealth.CURSOR_ALERT_KEY,
      emailSyncHealth.BACKFILL_ALERT_KEY,
    ]);

    // Healthy again -> closes both standing alerts without ringing new ones
    notifyAdmin.mockClear();
    installDb({
      email_sync_state: [{
        id: 1,
        last_history_id: '999',
        last_sync_at: new Date(NOW.getTime() - 2 * 60 * 1000),
        initial_sync_completed_at: new Date('2026-04-01T00:00:00Z'),
        refresh_token: 'tok',
        errors: null,
      }],
      emails: [],
    });
    episodes.openAdminAlertKeys.mockImplementation(async (_db, key) => [key]);

    const healthy = await emailSyncHealth.runEmailSyncHealthCheck({ now: NOW });
    expect(healthy).toEqual({ cursorHealthy: true, cursorReason: null, historicalCount: 0 });
    expect(notifyAdmin).not.toHaveBeenCalled();
    expect(episodes.closeAdminAlertKeys).toHaveBeenCalledWith(db, [emailSyncHealth.CURSOR_ALERT_KEY], 'email_sync_recovered', expect.any(Object));
    expect(episodes.closeAdminAlertKeys).toHaveBeenCalledWith(db, [emailSyncHealth.BACKFILL_ALERT_KEY], 'historical_actions_clear', expect.any(Object));
  });

  test('does not false-alarm on a 13d23h email audited 2h later or on manually reclassified historical mail', async () => {
    const insertedTwoHoursAgo = new Date(NOW.getTime() - 2 * 60 * 60 * 1000);
    installDb({
      email_sync_state: [{
        id: 1,
        last_history_id: '999',
        last_sync_at: new Date(NOW.getTime() - 2 * 60 * 1000),
        initial_sync_completed_at: new Date('2026-04-01T00:00:00Z'),
        refresh_token: 'tok',
        errors: null,
      }],
      emails: [
        {
          id: 'e-fresh-at-insert',
          received_at: new Date(insertedTwoHoursAgo.getTime() - (14 * DAY_MS - 60 * 60 * 1000)),
          created_at: insertedTwoHoursAgo,
          auto_action: 'expense_created:exp-ok',
          extracted_data: null,
        },
        {
          id: 'e-manual-reclass',
          received_at: new Date(NOW.getTime() - 60 * DAY_MS),
          created_at: insertedTwoHoursAgo,
          auto_action: 'spam_quarantined',
          extracted_data: JSON.stringify({ manual_reclassified: true }),
        },
      ],
    });

    const out = await emailSyncHealth.runEmailSyncHealthCheck({ now: NOW });
    expect(out).toEqual({ cursorHealthy: true, cursorReason: null, historicalCount: 0 });
    expect(notifyAdmin).not.toHaveBeenCalled();
  });
});
