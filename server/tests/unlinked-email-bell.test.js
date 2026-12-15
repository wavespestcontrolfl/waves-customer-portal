/**
 * PR 2: Unified claim-once bell guards for the 4 missed customer email-alert bugs
 * (alerts-only, $0/mo, zero new auto-drafts, strict #9422 isolation):
 *   1. Spam-rescued customer email atomic claim + 48h window + "(was in Spam)" label
 *   2. Saved household/service-contact email (never writes emails.customer_id; ambiguous PM rings safely)
 *   3. Unlinked customer complaint (rings once, capped at 3/sender and 5 total per 24h)
 *   4. Open-lead reply (lead.created_at < email.received_at; lead_created never double-rings)
 *      & in-thread reply to Waves SENT (excludes 'other', OOO/bounces, List-Unsubscribe)
 *   5. Auto-close parity in admin-alert-contact-witnesses when customerId is null
 */
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/notification-triggers', () => ({ triggerNotification: jest.fn() }));

const db = require('../models/db');
const { triggerNotification } = require('../services/notification-triggers');
const unlinkedBell = require('../services/email/unlinked-email-bell');
const { loadContactBundles } = require('../services/admin-alert-contact-witnesses');

const HOUR_MS = 60 * 60 * 1000;
const NOW = new Date('2026-12-15T15:00:00Z');
const ALIGNED = 'mx.google.com; dkim=pass header.d=example.invalid; spf=pass smtp.mailfrom=sender@example.invalid';

let tables;
function installDb(overrides = {}) {
  tables = {
    emails: [],
    customers: [],
    leads: [],
    notifications: [],
    sms_log: [],
    call_log: [],
    ...overrides,
  };
  db.mockReset();
  db.raw = jest.fn((sql) => ({ __raw: sql }));
  db.mockImplementation((rawTable) => {
    const table = String(rawTable).split(/\s+as\s+/i)[0].trim();
    if (!(table in tables)) throw new Error(`Unexpected table ${table}`);
    const predicates = [];
    let operation = 'select';
    let value;
    let first = false;
    let limitCount = null;
    const execute = () => {
      let matched = tables[table].filter((row) => predicates.every((fn) => fn(row)));
      if (operation === 'update') {
        matched.forEach((row) => Object.assign(row, value));
        return returnMode ? matched.map((r) => ({ ...r })) : matched.length;
      }
      if (limitCount != null) matched = matched.slice(0, limitCount);
      return first ? (matched[0] ? { ...matched[0] } : undefined) : matched.map((r) => ({ ...r }));
    };
    let returnMode = false;
    const normCol = (c) => String(c || '').replace(/^[a-z0-9_]+\./i, '');
    const compare = (lhs, op, rhs) => {
      const l = lhs instanceof Date ? lhs.getTime() : (rhs instanceof Date && lhs ? new Date(lhs).getTime() : lhs);
      const r = rhs instanceof Date ? rhs.getTime() : rhs;
      if (op === '<') return l < r;
      if (op === '<=') return l <= r;
      if (op === '>') return l > r;
      if (op === '>=') return l >= r;
      return l === r;
    };
    const makeGroup = () => {
      const branches = [];
      const g = {
        where(a, b, c) {
          if (typeof a === 'function') { const sub = makeGroup(); a(sub); branches.push(['and', sub.evalRow]); }
          else if (typeof a === 'object') branches.push(['and', (r) => Object.entries(a).every(([k, v]) => r[normCol(k)] === v)]);
          else if (c !== undefined) branches.push(['and', (r) => compare(r[normCol(a)], b, c)]);
          else branches.push(['and', (r) => r[normCol(a)] === b]);
          return g;
        },
        orWhere(a, b, c) {
          if (typeof a === 'function') { const sub = makeGroup(); a(sub); branches.push(['or', sub.evalRow]); }
          else if (c !== undefined) branches.push(['or', (r) => compare(r[normCol(a)], b, c)]);
          else branches.push(['or', (r) => r[normCol(a)] === b]);
          return g;
        },
        whereRaw(sql, bindings = []) { branches.push(['and', rawPred(sql, bindings)]); return g; },
        orWhereRaw(sql, bindings = []) { branches.push(['or', rawPred(sql, bindings)]); return g; },
        evalRow(row) {
          let acc = true;
          for (let i = 0; i < branches.length; i += 1) {
            const val = branches[i][1](row);
            acc = i === 0 ? val : (branches[i][0] === 'or' ? (acc || val) : (acc && val));
          }
          return acc;
        },
      };
      return g;
    };
    const rawPred = (sql, bindings = []) => (row) => {
      const s = String(sql || '');
      const colMatch = s.match(/LOWER\(([a-z0-9_]+)\)\s*=\s*\?/i);
      if (colMatch) return String(row[colMatch[1]] || '').trim().toLowerCase() === String(bindings[0] || '').toLowerCase();
      if (s.includes("jsonb_exists") && s.includes("'SENT'")) {
        const labels = Array.isArray(row.label_ids) ? row.label_ids : [];
        return labels.includes('SENT') && !labels.includes('INBOX');
      }
      if (s.includes("bellReason' = 'unlinked_complaint'")) {
        const meta = typeof row.metadata === 'string' ? JSON.parse(row.metadata) : (row.metadata || {});
        return meta?.payload?.bellReason === 'unlinked_complaint';
      }
      if (s.includes("payload'->>'emailId' = ?")) {
        const meta = typeof row.metadata === 'string' ? JSON.parse(row.metadata) : (row.metadata || {});
        return String(meta?.payload?.emailId || '') === String(bindings[0]);
      }
      if (s.includes("metadata->>'emailId' = ?")) {
        const meta = typeof row.metadata === 'string' ? JSON.parse(row.metadata) : (row.metadata || {});
        return String(meta?.emailId || '') === String(bindings[0]);
      }
      if (s.includes("payload'->>'gmailId' = ?")) {
        const meta = typeof row.metadata === 'string' ? JSON.parse(row.metadata) : (row.metadata || {});
        return String(meta?.payload?.gmailId || '') === String(bindings[0]);
      }
      return true;
    };
    const chain = {
      where(a, b, c) {
        if (typeof a === 'function') { const g = makeGroup(); a(g); predicates.push(g.evalRow); }
        else if (typeof a === 'object' && a !== null) predicates.push((r) => Object.entries(a).every(([k, v]) => r[normCol(k)] === v));
        else if (c !== undefined) predicates.push((r) => compare(r[normCol(a)], b, c));
        else predicates.push((r) => r[normCol(a)] === b);
        return chain;
      },
      whereNull(col) { predicates.push((r) => r[normCol(col)] == null); return chain; },
      whereNotNull(col) { predicates.push((r) => r[normCol(col)] != null); return chain; },
      whereIn(col, list) { predicates.push((r) => list.includes(r[normCol(col)])); return chain; },
      whereRaw(sql, bindings) { predicates.push(rawPred(sql, bindings)); return chain; },
      select() { return chain; },
      orderBy() { return chain; },
      first() { first = true; return chain; },
      limit(n) { limitCount = n; return chain; },
      update(data) { operation = 'update'; value = data; return chain; },
      returning() { returnMode = true; return chain; },
      then(resolve, reject) { return Promise.resolve().then(execute).then(resolve, reject); },
    };
    return chain;
  });
}

const baseEmail = (overrides = {}) => ({
  id: '11111111-1111-4111-8111-111111111111',
  gmail_id: 'g-1',
  gmail_thread_id: 'thread-1',
  from_address: 'sender@example.invalid',
  from_name: 'Jane Example',
  subject: 'Re: Estimate EST-2026-9999',
  snippet: 'Can we book Tuesday morning?',
  label_ids: ['INBOX'],
  received_at: new Date(NOW.getTime() - 2 * HOUR_MS),
  is_archived: false,
  customer_id: null,
  lead_id: null,
  classification: 'scheduling',
  auto_action: null,
  list_unsubscribe: null,
  authentication_results: ALIGNED,
  customer_bell_claimed_at: null,
  customer_bell_settled_at: null,
  ...overrides,
});

beforeEach(() => {
  jest.clearAllMocks();
  installDb();
  triggerNotification.mockResolvedValue({ bellWritten: true, push: { sent: 1 } });
});

describe('Bug 2: saved household/service-contact email rings without mutating emails.customer_id (#9422 isolation)', () => {
  test('unambiguous service_contact_email rings with customer display label, keeps customer_id null, and works even if classifier fails', async () => {
    installDb({
      emails: [baseEmail({ from_address: 'spouse@example.invalid', from_name: 'Spouse Example', classification: null })],
      customers: [{ id: 'c-1', first_name: 'Primary', last_name: 'Holder', service_contact_email: 'Spouse@Example.Invalid', deleted_at: null }],
    });
    const out = await unlinkedBell.maybeRingUnlinkedCustomerBell(tables.emails[0], null, { now: NOW });
    expect(out.rang).toBe(true);
    expect(tables.emails[0].customer_id).toBeNull();
    expect(tables.emails[0].customer_bell_claimed_at).toBeInstanceOf(Date);
    expect(tables.emails[0].customer_bell_settled_at).toBeInstanceOf(Date);
    expect(triggerNotification).toHaveBeenCalledWith('customer_email_received', expect.objectContaining({
      fromName: 'Spouse Example (Primary Holder)',
      customerId: null,
      emailId: tables.emails[0].id,
      bellReason: 'service_contact',
    }));
  });

  test('ambiguous property-manager service_contact2_email still rings without guessing a customer name', async () => {
    installDb({
      emails: [baseEmail({ from_address: 'pm@example.invalid', from_name: 'PM Office' })],
      customers: [
        { id: 'c-1', first_name: 'Owner', last_name: 'One', service_contact2_email: 'pm@example.invalid', deleted_at: null },
        { id: 'c-2', first_name: 'Owner', last_name: 'Two', service_contact3_email: 'pm@example.invalid', deleted_at: null },
      ],
    });
    const out = await unlinkedBell.maybeRingUnlinkedCustomerBell(tables.emails[0], { category: 'scheduling' }, { now: NOW });
    expect(out.rang).toBe(true);
    expect(triggerNotification).toHaveBeenCalledWith('customer_email_received', expect.objectContaining({
      fromName: 'PM Office',
      customerId: null,
      bellReason: 'service_contact',
    }));
  });
});

describe('Bug 4: open-lead & in-thread customer/scheduling replies + anti-double-ring + noise filters', () => {
  test('open-lead reply rings when lead existed before email, while lead_created and same-time leads never double-ring', async () => {
    installDb({
      emails: [
        baseEmail({ id: 'e-open', lead_id: 'lead-1', auto_action: 'linked_to_existing_lead', classification: 'lead_inquiry' }),
        baseEmail({ id: 'e-new', lead_id: 'lead-2', auto_action: 'lead_created', classification: 'lead_inquiry' }),
        baseEmail({ id: 'e-race', lead_id: 'lead-3', auto_action: 'linked_to_existing_lead', classification: 'lead_inquiry' }),
      ],
      leads: [
        { id: 'lead-1', created_at: new Date(NOW.getTime() - 24 * HOUR_MS), deleted_at: null },
        { id: 'lead-2', created_at: new Date(NOW.getTime() - 2 * HOUR_MS), deleted_at: null },
        { id: 'lead-3', created_at: new Date(NOW.getTime() - 1 * HOUR_MS), deleted_at: null }, // created AFTER email received
      ],
    });
    expect((await unlinkedBell.maybeRingUnlinkedCustomerBell(tables.emails[0], { category: 'lead_inquiry' }, { now: NOW })).rang).toBe(true);
    expect((await unlinkedBell.maybeRingUnlinkedCustomerBell(tables.emails[1], { category: 'lead_inquiry' }, { now: NOW })).rang).toBe(false);
    expect((await unlinkedBell.maybeRingUnlinkedCustomerBell(tables.emails[2], { category: 'lead_inquiry' }, { now: NOW })).rang).toBe(false);
    expect(triggerNotification).toHaveBeenCalledTimes(1);
    expect(triggerNotification.mock.calls[0][1].bellReason).toBe('open_lead_reply');
  });

  test('in-thread customer reply rings, while directory "other" outreach and OOO/bounces stay silent', async () => {
    installDb({
      emails: [
        baseEmail({ id: 'e-sent', gmail_id: 'g-s1', label_ids: ['SENT'], received_at: new Date(NOW.getTime() - 6 * HOUR_MS), from_address: 'contact@wavespestcontrol.com' }),
        baseEmail({ id: 'e-cust', gmail_id: 'g-c1', classification: 'customer_request' }),
        baseEmail({ id: 'e-dir', gmail_id: 'g-d1', classification: 'other' }),
        baseEmail({ id: 'e-ooo', gmail_id: 'g-o1', classification: 'customer_request', subject: 'Automatic reply: Out of Office' }),
      ],
    });
    expect((await unlinkedBell.maybeRingUnlinkedCustomerBell(tables.emails[1], { category: 'customer_request' }, { now: NOW })).rang).toBe(true);
    expect((await unlinkedBell.maybeRingUnlinkedCustomerBell(tables.emails[2], { category: 'other' }, { now: NOW })).rang).toBe(false);
    expect((await unlinkedBell.maybeRingUnlinkedCustomerBell(tables.emails[3], { category: 'customer_request' }, { now: NOW })).rang).toBe(false);
    expect(triggerNotification).toHaveBeenCalledTimes(1);
    expect(triggerNotification.mock.calls[0][1].bellReason).toBe('in_thread_reply');
  });

  test('two concurrent helper calls on the same email ring exactly once', async () => {
    installDb({
      emails: [
        baseEmail({ id: 'e-sent', gmail_id: 'g-s1', label_ids: ['SENT'], received_at: new Date(NOW.getTime() - 6 * HOUR_MS), from_address: 'contact@wavespestcontrol.com' }),
        baseEmail({ id: 'e-race', gmail_id: 'g-r1', classification: 'scheduling' }),
      ],
    });
    const [a, b] = await Promise.all([
      unlinkedBell.maybeRingUnlinkedCustomerBell(tables.emails[1], { category: 'scheduling' }, { now: NOW }),
      unlinkedBell.maybeRingUnlinkedCustomerBell(tables.emails[1], { category: 'scheduling' }, { now: NOW }),
    ]);
    expect([a.rang, b.rang].filter(Boolean)).toHaveLength(1);
    expect(triggerNotification).toHaveBeenCalledTimes(1);
  });
});

describe('Bug 3: unlinked complaints ring once and enforce 3/sender and 5/total 24h cap', () => {
  test('caps stranger complaints at 3 per sender and 5 total in 24h', async () => {
    const repeatHash = unlinkedBell.hashSenderAddress('repeat@example.invalid');
    const existing = [1, 2, 3].map((i) => ({
      id: `n-${i}`,
      recipient_type: 'admin',
      category: 'inbound_email',
      created_at: new Date(NOW.getTime() - HOUR_MS),
      metadata: { payload: { bellReason: 'unlinked_complaint', senderHashId: repeatHash } },
    }));
    installDb({
      emails: [
        baseEmail({ id: 'e-repeat', from_address: 'repeat@example.invalid', classification: 'complaint' }),
        baseEmail({ id: 'e-fresh', from_address: 'fresh@example.invalid', classification: 'complaint' }),
      ],
      notifications: existing,
    });
    expect((await unlinkedBell.maybeRingUnlinkedCustomerBell(tables.emails[0], { category: 'complaint' }, { now: NOW })).rang).toBe(false);
    expect((await unlinkedBell.maybeRingUnlinkedCustomerBell(tables.emails[1], { category: 'complaint' }, { now: NOW })).rang).toBe(true);
    expect(triggerNotification).toHaveBeenCalledWith('customer_email_received', expect.objectContaining({
      fromName: 'Complaint — Jane Example',
      bellReason: 'unlinked_complaint',
      senderHashId: unlinkedBell.hashSenderAddress('fresh@example.invalid'),
    }));

    // 5 total from distinct senders blocks a 6th distinct sender
    const fiveDistinct = [1, 2, 3, 4, 5].map((i) => ({
      id: `t-${i}`,
      recipient_type: 'admin',
      category: 'inbound_email',
      created_at: new Date(NOW.getTime() - HOUR_MS),
      metadata: { payload: { bellReason: 'unlinked_complaint', senderHashId: unlinkedBell.hashSenderAddress(`u${i}@example.invalid`) } },
    }));
    installDb({
      emails: [baseEmail({ id: 'e-sixth', from_address: 'sixth@example.invalid', classification: 'complaint' })],
      notifications: fiveDistinct,
    });
    expect((await unlinkedBell.maybeRingUnlinkedCustomerBell(tables.emails[0], { category: 'complaint' }, { now: NOW })).rang).toBe(false);
  });
});

describe('Bug 1: spam-rescued customer email claims atomically even if sweep previously settled it', () => {
  test('rescued customer email within 48h claims on customer_bell_claimed_at IS NULL and rings once with (was in Spam)', async () => {
    const row = baseEmail({
      id: 'e-spam',
      gmail_id: 'g-spam-1',
      customer_id: 'cust-1',
      label_ids: ['SPAM'],
      received_at: new Date(NOW.getTime() - 30 * HOUR_MS),
      customer_bell_claimed_at: null,
      customer_bell_settled_at: new Date(NOW.getTime() - 29 * HOUR_MS), // previously settled while in SPAM
    });
    installDb({ emails: [row] });
    const out = await unlinkedBell.ringSpamRescuedCustomerEmail(row, { kind: 'customer', customer: { id: 'cust-1' } }, { now: NOW });
    expect(out.rang).toBe(true);
    expect(tables.emails[0].is_archived).toBe(false);
    expect(JSON.parse(tables.emails[0].label_ids)).toEqual(expect.arrayContaining(['INBOX', 'IMPORTANT']));
    expect(JSON.parse(tables.emails[0].label_ids)).not.toContain('SPAM');
    expect(triggerNotification).toHaveBeenCalledWith('customer_email_received', expect.objectContaining({
      fromName: 'Jane Example (was in Spam)',
      customerId: 'cust-1',
      emailId: 'e-spam',
      bellReason: 'spam_rescued',
    }));

    // Second rescue call never rings twice
    const second = await unlinkedBell.ringSpamRescuedCustomerEmail(row, { kind: 'customer', customer: { id: 'cust-1' } }, { now: NOW });
    expect(second.rang).toBe(false);
    expect(triggerNotification).toHaveBeenCalledTimes(1);
  });
});

describe('Auto-close parity: unlinked inbound_email bells close when a person replies in the Gmail thread', () => {
  test('loadContactBundles attaches replyAt for an unlinked email bell once a person SENT reply lands in the thread', async () => {
    const receivedAt = new Date(NOW.getTime() - 3 * HOUR_MS);
    const repliedAt = new Date(NOW.getTime() - 1 * HOUR_MS);
    installDb({
      emails: [
        baseEmail({ id: 'e-unlinked', gmail_thread_id: 't-unlinked', customer_id: null, received_at: receivedAt }),
        baseEmail({ id: 'e-reply', gmail_thread_id: 't-unlinked', label_ids: ['SENT'], received_at: repliedAt, from_address: 'contact@wavespestcontrol.com' }),
      ],
    });
    const bundles = await loadContactBundles(
      [{ id: 'notif-1', kind: 'email', bellAt: receivedAt, refs: { emailId: 'e-unlinked', customerId: null } }],
      { conn: db, bookedVisits: async () => new Map() },
    );
    expect(bundles.get('notif-1')).toBeTruthy();
    expect(bundles.get('notif-1').replyAt).toEqual(repliedAt);
  });
});
