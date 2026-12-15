/**
 * PR 2: Unified claim-once bell guards for the 4 missed customer email-alert bugs
 * (alerts-only, $0/mo, zero new auto-drafts, strict #9422 isolation):
 *   1. Spam-rescued customer email: unique customer lookup, durable upsert/claim, 48h recovery, dedupeKey
 *   2. Saved household/service-contact email: never writes emails.customer_id, recovers unclassified failures
 *   3. Unlinked customer complaint: serialized 3/sender & 5/total 24h cap in system_settings (retained on crash recovery)
 *   4. Open-lead reply, failed new_lead recovery, in-thread reply (genuine "on vacation" rings; real OOO/bounce silent)
 *   5. Auto-close parity when customerId is null (rejects internal forwards & internal Reply-To headers)
 */
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/notification-triggers', () => ({ triggerNotification: jest.fn() }));

const db = require('../models/db');
const { triggerNotification } = require('../services/notification-triggers');
const unlinkedBell = require('../services/email/unlinked-email-bell');
const { loadContactBundles } = require('../services/admin-alert-contact-witnesses');

const HOUR_MS = 60 * 60 * 1000;
const MIN_MS = 60 * 1000;
const NOW = new Date('2026-12-15T15:00:00Z');
const ALIGNED = 'mx.google.com; dkim=pass header.d=example.invalid; spf=pass smtp.mailfrom=sender@example.invalid';

let tables;
let nextId = 1;
function installDb(overrides = {}) {
  nextId = 1;
  tables = {
    emails: [], customers: [], leads: [], notifications: [], system_settings: [], blocked_email_senders: [], vendor_email_domains: [], sms_log: [], call_log: [],
    ...overrides,
  };
  let trxLock = Promise.resolve();
  db.mockReset();
  db.raw = jest.fn((sql, bindings = []) => ({ __raw: sql, __bindings: bindings }));
  db.transaction = jest.fn((cb) => {
    const run = trxLock.then(() => {
      const trx = (t) => db(t);
      trx.raw = db.raw;
      trx.fn = { now: () => new Date(NOW.getTime()) };
      return cb(trx);
    });
    trxLock = run.catch(() => {});
    return run;
  });
  db.mockImplementation((rawTable) => {
    const table = String(rawTable).split(/\s+as\s+/i)[0].trim();
    if (!(table in tables)) throw new Error(`Unexpected table ${table}`);
    const predicates = [];
    let operation = 'select';
    let value;
    let first = false;
    let limitCount = null;
    let returnMode = false;
    let conflictCol = null;
    let conflictAction = null;
    let conflictPatch = null;
    const normCol = (c) => String(c || '').replace(/^[a-z0-9_]+\./i, '');
    const compare = (lhs, op, rhs) => {
      if (String(op).toLowerCase() === 'like') return new RegExp(`^${String(rhs).replace(/%/g, '.*')}$`).test(String(lhs || ''));
      const l = lhs instanceof Date ? lhs.getTime() : (rhs instanceof Date && lhs ? new Date(lhs).getTime() : lhs);
      const r = rhs instanceof Date ? rhs.getTime() : rhs;
      if (op === '<') return l < r;
      if (op === '<=') return l <= r;
      if (op === '>') return l > r;
      if (op === '>=') return l >= r;
      return l === r;
    };
    const parseObj = (raw) => (typeof raw === 'string' ? (() => { try { return JSON.parse(raw); } catch { return {}; } })() : (raw || {}));
    const rawPred = (sql, bindings = []) => (row) => {
      const s = String(sql || '');
      if (s.includes('service_contact_email') && s.includes('EXISTS')) {
        const from = String(row.from_address || '').trim().toLowerCase();
        return tables.customers.some((c) => !c.deleted_at && [c.service_contact_email, c.service_contact2_email, c.service_contact3_email]
          .some((e) => String(e || '').trim().toLowerCase() === from));
      }
      const colMatch = s.match(/LOWER\(([a-z0-9_]+)\)\s*=\s*\?/i);
      if (colMatch) return String(row[colMatch[1]] || '').trim().toLowerCase() === String(bindings[0] || '').toLowerCase();
      if (s.includes("extracted_data->>'spam_rescued_at' IS NOT NULL")) return Boolean(parseObj(row.extracted_data)?.spam_rescued_at);
      if (s.includes('customer_bell_claimed_at IS NULL OR customer_bell_claimed_at < ?')) {
        return row.customer_bell_claimed_at == null || new Date(row.customer_bell_claimed_at).getTime() < new Date(bindings[0]).getTime();
      }
      if (s.includes("NOT COALESCE(jsonb_exists(label_ids::jsonb, 'SPAM'), false)")) {
        const labels = Array.isArray(row.label_ids) ? row.label_ids : parseObj(row.label_ids);
        return !(Array.isArray(labels) && labels.includes('SPAM'));
      }
      if (s.includes("draft_gmail_id LIKE 'auto_sent:%'")) {
        return String(row.draft_gmail_id || '').startsWith('auto_sent:');
      }
      if (s.includes('jsonb_exists') && s.includes("'SENT'")) {
        const labels = Array.isArray(row.label_ids) ? row.label_ids : [];
        return labels.includes('SENT') && !labels.includes('INBOX') && !labels.includes('DRAFT');
      }
      if (s.includes("payload'->>'emailId' = ?")) return String(parseObj(row.metadata)?.payload?.emailId || '') === String(bindings[0]);
      if (s.includes("metadata->>'emailId' = ?")) return String(parseObj(row.metadata)?.emailId || '') === String(bindings[0]);
      if (s.includes("payload'->>'gmailId' = ?")) return String(parseObj(row.metadata)?.payload?.gmailId || '') === String(bindings[0]);
      return true;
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
        whereNull(col) { branches.push(['and', (r) => r[normCol(col)] == null]); return g; },
        whereNotNull(col) { branches.push(['and', (r) => r[normCol(col)] != null]); return g; },
        whereNotIn(col, list) { branches.push(['and', (r) => !list.includes(r[normCol(col)])]); return g; },
        orWhereNotIn(col, list) { branches.push(['or', (r) => !list.includes(r[normCol(col)])]); return g; },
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
    const applyPatch = (row, patch) => {
      const next = { ...patch };
      if (next.extracted_data && next.extracted_data.__raw) {
        next.extracted_data = JSON.stringify({ ...parseObj(row.extracted_data), ...parseObj(next.extracted_data.__bindings[0]) });
      }
      Object.assign(row, next);
    };
    const execute = () => {
      if (operation === 'insert') {
        const existing = conflictCol ? tables[table].find((r) => r[conflictCol] === value[conflictCol]) : null;
        if (existing) {
          if (conflictAction === 'ignore') return returnMode ? [] : 0;
          if (conflictAction === 'merge') { Object.assign(existing, conflictPatch); return returnMode ? [{ ...existing }] : 1; }
        }
        const created = { id: value.id || `gen-${nextId++}`, ...value };
        tables[table].push(created);
        return returnMode ? [{ ...created }] : [created];
      }
      let matched = tables[table].filter((row) => predicates.every((fn) => fn(row)));
      if (operation === 'update') {
        matched.forEach((row) => applyPatch(row, value));
        return returnMode ? matched.map((r) => ({ ...r })) : matched.length;
      }
      if (limitCount != null) matched = matched.slice(0, limitCount);
      return first ? (matched[0] ? { ...matched[0] } : undefined) : matched.map((r) => ({ ...r }));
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
      whereNot(a, b) { predicates.push((r) => r[normCol(a)] !== b); return chain; },
      whereIn(col, list) { predicates.push((r) => list.includes(r[normCol(col)])); return chain; },
      whereNotIn(col, list) { predicates.push((r) => !list.includes(r[normCol(col)])); return chain; },
      whereRaw(sql, bindings) { predicates.push(rawPred(sql, bindings)); return chain; },
      select() { return chain; },
      orderBy() { return chain; },
      first() { first = true; return chain; },
      limit(n) { limitCount = n; return chain; },
      insert(data) { operation = 'insert'; value = data; return chain; },
      onConflict(col) { conflictCol = col; return chain; },
      ignore() { conflictAction = 'ignore'; return chain; },
      merge(patch) { conflictAction = 'merge'; conflictPatch = patch; return chain; },
      update(data) { operation = 'update'; value = data; return chain; },
      increment() { return chain; },
      returning() { returnMode = true; return chain; },
      then(resolve, reject) { return Promise.resolve().then(execute).then(resolve, reject); },
      catch(reject) { return Promise.resolve().then(execute).catch(reject); },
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
  updated_at: new Date(NOW.getTime() - 5 * MIN_MS),
  is_archived: false,
  customer_id: null,
  lead_id: null,
  classification: 'scheduling',
  auto_action: null,
  list_unsubscribe: null,
  authentication_results: ALIGNED,
  extracted_data: null,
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
  test('unambiguous service_contact_email rings with customer display label, keeps customer_id null, and recovers even when unclassified + cap-deferred rows exist', async () => {
    const capRows = Array.from({ length: 26 }, (_, i) => baseEmail({
      id: `cap-${i}`, gmail_id: `g-cap-${i}`, from_address: `stranger${i}@example.invalid`,
      classification: null, auto_action: 'classify_cap_deferred',
    }));
    const svcRow = baseEmail({
      id: 'e-svc', gmail_id: 'g-svc', from_address: 'spouse@example.invalid',
      from_name: 'Spouse Example', classification: null, auto_action: null,
    });
    installDb({
      emails: [...capRows, svcRow],
      customers: [{ id: 'c-1', first_name: 'Primary', last_name: 'Holder', service_contact_email: 'Spouse@Example.Invalid', deleted_at: null }],
    });
    // Ordinary classifier failure + transient bell failure -> sweep still finds it without starvation
    triggerNotification.mockResolvedValueOnce({ bellWritten: false, push: null, error: 'transient' });
    expect((await unlinkedBell.maybeRingUnlinkedCustomerBell(svcRow, null, { now: NOW })).rang).toBe(false);
    expect(svcRow.customer_bell_claimed_at).toBeNull();

    const rung = await unlinkedBell.sweepUnclaimedUnlinkedEmailBells(NOW);
    expect(rung).toBe(1);
    expect(svcRow.customer_id).toBeNull();
    expect(svcRow.customer_bell_settled_at).toBeInstanceOf(Date);
    expect(triggerNotification).toHaveBeenLastCalledWith('customer_email_received', expect.objectContaining({
      fromName: 'Spouse Example (Primary Holder)',
      customerId: null,
      emailId: 'e-svc',
      bellReason: 'service_contact',
    }), { dedupeKey: 'customer-email-bell:g-svc' });

    // Fresh unclassified service-contact row (15s old) waits for classifyEmail; aged row recovers
    const freshSvc = baseEmail({
      id: 'e-svc-fresh', gmail_id: 'g-svcf', from_address: 'spouse@example.invalid',
      from_name: 'Spouse Example', classification: null, auto_action: null,
      updated_at: new Date(NOW.getTime() - 15 * 1000),
    });
    tables.emails.push(freshSvc);
    expect(await unlinkedBell.sweepUnclaimedUnlinkedEmailBells(NOW)).toBe(0);
    expect(freshSvc.customer_bell_claimed_at).toBeNull();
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
      fromName: 'PM Office', customerId: null, bellReason: 'service_contact',
    }), { dedupeKey: 'customer-email-bell:g-1' });
  });
});

describe('Bug 4: open-lead, lead-bell recovery, in-thread replies, and OOO/vacation precision', () => {
  test('open-lead reply rings when lead existed before email; lead_created skips if new_lead landed and recovers if new_lead failed', async () => {
    installDb({
      emails: [
        baseEmail({ id: 'e-open', gmail_id: 'g-open', lead_id: 'lead-1', auto_action: 'linked_to_existing_lead', classification: 'lead_inquiry' }),
        baseEmail({ id: 'e-new-ok', gmail_id: 'g-ok', lead_id: 'lead-2', auto_action: 'lead_created', classification: 'lead_inquiry' }),
        baseEmail({ id: 'e-new-fail', gmail_id: 'g-fail', lead_id: 'lead-3', auto_action: 'lead_created', classification: 'lead_inquiry' }),
        baseEmail({ id: 'e-race', gmail_id: 'g-race', lead_id: 'lead-4', auto_action: 'linked_to_existing_lead', classification: 'lead_inquiry' }),
      ],
      leads: [
        { id: 'lead-1', status: 'new', converted_at: null, created_at: new Date(NOW.getTime() - 24 * HOUR_MS), deleted_at: null },
        { id: 'lead-2', status: 'new', converted_at: null, created_at: new Date(NOW.getTime() - 2 * HOUR_MS), deleted_at: null },
        { id: 'lead-3', status: 'new', converted_at: null, created_at: new Date(NOW.getTime() - 2 * HOUR_MS), deleted_at: null },
        { id: 'lead-4', status: 'new', converted_at: null, created_at: new Date(NOW.getTime() - 1 * HOUR_MS), deleted_at: null },
      ],
      notifications: [{ id: 'n-lead-ok', recipient_type: 'admin', category: 'new_lead', metadata: { emailId: 'e-new-ok' } }],
    });
    expect((await unlinkedBell.maybeRingUnlinkedCustomerBell(tables.emails[0], { category: 'lead_inquiry' }, { now: NOW })).rang).toBe(true);
    expect((await unlinkedBell.maybeRingUnlinkedCustomerBell(tables.emails[1], { category: 'lead_inquiry' }, { now: NOW })).rang).toBe(false);
    expect((await unlinkedBell.maybeRingUnlinkedCustomerBell(tables.emails[2], { category: 'lead_inquiry' }, { now: NOW })).rang).toBe(true);
    expect((await unlinkedBell.maybeRingUnlinkedCustomerBell(tables.emails[3], { category: 'lead_inquiry' }, { now: NOW })).rang).toBe(false);
    expect(triggerNotification).toHaveBeenCalledTimes(2);
    expect(triggerNotification.mock.calls[0][1].bellReason).toBe('open_lead_reply');
    expect(triggerNotification.mock.calls[1][1].bellReason).toBe('lead_bell_recovery');
  });

  test('in-thread customer reply (including genuine "on vacation" reschedule) rings while "other", internal-only forwards, and real OOO/bounces stay silent', async () => {
    installDb({
      emails: [
        baseEmail({ id: 'e-sent', gmail_id: 'g-s1', label_ids: ['SENT'], received_at: new Date(NOW.getTime() - 6 * HOUR_MS), from_address: 'contact@wavespestcontrol.com', to_address: 'sender@example.invalid' }),
        baseEmail({ id: 'e-vac', gmail_id: 'g-v1', classification: 'scheduling', subject: 'Reschedule Friday visit', snippet: 'Hi, we will be on vacation until next week, can you move Friday to Tuesday?' }),
        baseEmail({ id: 'e-dir', gmail_id: 'g-d1', classification: 'other' }),
        baseEmail({ id: 'e-ooo', gmail_id: 'g-o1', classification: 'customer_request', subject: 'Automatic reply: Out of Office', snippet: 'I am currently out of the office.' }),
        baseEmail({ id: 'e-bnc', gmail_id: 'g-b1', classification: 'customer_request', subject: 'Delivery Status Notification (Failure)', snippet: 'Address not found' }),
        // Thread where Waves ONLY forwarded internally or addressed a different colleague — must NOT qualify sender
        baseEmail({ id: 'e-fwd-sent', gmail_id: 'g-fs1', gmail_thread_id: 'thread-fwd', label_ids: ['SENT'], received_at: new Date(NOW.getTime() - 6 * HOUR_MS), from_address: 'contact@wavespestcontrol.com', to_address: 'colleague@example.invalid' }),
        baseEmail({ id: 'e-fwd-in', gmail_id: 'g-fi1', gmail_thread_id: 'thread-fwd', classification: 'scheduling', from_address: 'stranger@example.invalid' }),
      ],
    });
    expect((await unlinkedBell.maybeRingUnlinkedCustomerBell(tables.emails[1], { category: 'scheduling' }, { now: NOW })).rang).toBe(true);
    expect((await unlinkedBell.maybeRingUnlinkedCustomerBell(tables.emails[2], { category: 'other' }, { now: NOW })).rang).toBe(false);
    expect((await unlinkedBell.maybeRingUnlinkedCustomerBell(tables.emails[3], { category: 'customer_request' }, { now: NOW })).rang).toBe(false);
    expect((await unlinkedBell.maybeRingUnlinkedCustomerBell(tables.emails[4], { category: 'customer_request' }, { now: NOW })).rang).toBe(false);
    expect((await unlinkedBell.maybeRingUnlinkedCustomerBell(tables.emails[6], { category: 'scheduling' }, { now: NOW })).rang).toBe(false);
    expect(triggerNotification).toHaveBeenCalledTimes(1);
    expect(triggerNotification.mock.calls[0][1].bellReason).toBe('in_thread_reply');
  });

  test('open lead emailing in a fresh thread as scheduling rings while closed/converted leads do not; sweep-settled "other" email rings on staff reclassify via executeAutoAction', async () => {
    installDb({
      emails: [
        baseEmail({ id: 'e-lead-fresh', gmail_id: 'g-lf', gmail_thread_id: 't-fresh', from_address: 'openlead@example.invalid', classification: 'scheduling', auto_action: null }),
        baseEmail({ id: 'e-closed', gmail_id: 'g-cl', gmail_thread_id: 't-cl', from_address: 'closed@example.invalid', classification: 'scheduling', auto_action: null }),
        baseEmail({ id: 'e-conv', gmail_id: 'g-cv', gmail_thread_id: 't-cv', from_address: 'converted@example.invalid', classification: 'scheduling', auto_action: null }),
        baseEmail({ id: 'e-reclass', gmail_id: 'g-rc', gmail_thread_id: 't-rc', from_address: 'openlead@example.invalid', classification: 'other', auto_action: null }),
      ],
      leads: [
        { id: 'lead-open', email: 'openlead@example.invalid', status: 'new', converted_at: null, created_at: new Date(NOW.getTime() - 24 * HOUR_MS), deleted_at: null },
        { id: 'lead-cancelled', email: 'closed@example.invalid', status: 'cancelled', converted_at: null, created_at: new Date(NOW.getTime() - 24 * HOUR_MS), deleted_at: null },
        { id: 'lead-converted', email: 'converted@example.invalid', status: 'new', converted_at: new Date(NOW.getTime() - 12 * HOUR_MS), created_at: new Date(NOW.getTime() - 24 * HOUR_MS), deleted_at: null },
      ],
    });
    expect((await unlinkedBell.maybeRingUnlinkedCustomerBell(tables.emails[0], { category: 'scheduling' }, { now: NOW })).rang).toBe(true);
    expect(triggerNotification.mock.calls[0][1].bellReason).toBe('open_lead_reply');
    expect((await unlinkedBell.maybeRingUnlinkedCustomerBell(tables.emails[1], { category: 'scheduling' }, { now: NOW })).rang).toBe(false);
    expect((await unlinkedBell.maybeRingUnlinkedCustomerBell(tables.emails[2], { category: 'scheduling' }, { now: NOW })).rang).toBe(false);

    // Sweep settles unmatched 'other' row (claimed_at stays NULL, settled_at set)
    expect(await unlinkedBell.sweepUnclaimedUnlinkedEmailBells(NOW)).toBe(0);
    expect(tables.emails[3].customer_bell_claimed_at).toBeNull();
    expect(tables.emails[3].customer_bell_settled_at).toBeInstanceOf(Date);

    // Staff reclassification runs executeAutoAction directly -> reopens skipped row and rings
    tables.emails[3].classification = 'scheduling';
    const { executeAutoAction } = require('../services/email/email-actions');
    await executeAutoAction(tables.emails[3], { category: 'scheduling', confidence: 1 }, { allowStale: true, now: NOW });
    expect(triggerNotification).toHaveBeenCalledTimes(2);
    expect(tables.emails[3].customer_bell_claimed_at).toBeInstanceOf(Date);
    expect(tables.emails[3].customer_bell_settled_at).toBeInstanceOf(Date);
  });

  test('transient thread-lookup DB error leaves email unsettled for retry', async () => {
    installDb({
      emails: [baseEmail({ id: 'e-dberr', gmail_id: 'g-de', classification: 'scheduling', auto_action: null })],
    });
    const origImpl = db.getMockImplementation();
    let seenThreadLookup = false;
    db.mockImplementation((rawTable) => {
      const chain = origImpl(rawTable);
      if (String(rawTable).startsWith('emails')) {
        const origRaw = chain.whereRaw;
        chain.whereRaw = (sql, bindings) => {
          if (String(sql).includes("'SENT'") && !seenThreadLookup) {
            seenThreadLookup = true;
            throw new Error('transient pg error');
          }
          return origRaw(sql, bindings);
        };
      }
      return chain;
    });
    expect(await unlinkedBell.sweepUnclaimedUnlinkedEmailBells(NOW)).toBe(0);
    expect(tables.emails[0].customer_bell_settled_at).toBeNull();
  });

  test('failed dispatch and crashed stale leases recover via sweepUnclaimedUnlinkedEmailBells', async () => {
    installDb({
      emails: [
        baseEmail({ id: 'e-sent', gmail_id: 'g-s1', label_ids: ['SENT'], received_at: new Date(NOW.getTime() - 6 * HOUR_MS), from_address: 'contact@wavespestcontrol.com', to_address: 'sender@example.invalid' }),
        baseEmail({ id: 'e-fail', gmail_id: 'g-f1', classification: 'scheduling' }),
        baseEmail({ id: 'e-stale', gmail_id: 'g-st1', classification: 'customer_request', customer_bell_claimed_at: new Date(NOW.getTime() - 15 * MIN_MS), customer_bell_settled_at: null }),
      ],
    });
    triggerNotification.mockResolvedValueOnce({ bellWritten: false, push: null, error: 'db blip' });
    expect((await unlinkedBell.maybeRingUnlinkedCustomerBell(tables.emails[1], { category: 'scheduling' }, { now: NOW })).rang).toBe(false);
    expect(tables.emails[1].customer_bell_claimed_at).toBeNull();
    expect(await unlinkedBell.sweepUnclaimedUnlinkedEmailBells(NOW)).toBe(2);
    expect(tables.emails[1].customer_bell_settled_at).toBeInstanceOf(Date);
    expect(tables.emails[2].customer_bell_settled_at).toBeInstanceOf(Date);
  });
});

describe('Bug 3: serialized 3/sender and 5/total 24h stranger complaint cap', () => {
  test('enforces 3/sender & 5/total under concurrent push-only bursts, releases on failure, and retains slot on crash recovery', async () => {
    triggerNotification.mockResolvedValue({ bellWritten: false, push: { sent: 1 } });
    const sameSender = [1, 2, 3, 4].map((i) => baseEmail({ id: `e-same-${i}`, gmail_id: `g-same-${i}`, from_address: 'repeat@example.invalid', classification: 'complaint' }));
    installDb({ emails: sameSender });
    const sameRes = await Promise.all(sameSender.map((e) => unlinkedBell.maybeRingUnlinkedCustomerBell(e, { category: 'complaint' }, { now: NOW })));
    expect(sameRes.filter((r) => r.rang)).toHaveLength(3);

    const distinct = [1, 2, 3, 4].map((i) => baseEmail({ id: `e-dist-${i}`, gmail_id: `g-dist-${i}`, from_address: `u${i}@example.invalid`, classification: 'complaint' }));
    tables.emails.push(...distinct);
    const distRes = await Promise.all(distinct.map((e) => unlinkedBell.maybeRingUnlinkedCustomerBell(e, { category: 'complaint' }, { now: NOW })));
    expect(distRes.filter((r) => r.rang)).toHaveLength(2);

    // Crash recovery after bell already landed MUST NOT remove the complaint from the cap
    const crashHash = unlinkedBell.hashSenderAddress('delivered@example.invalid');
    installDb({
      emails: [baseEmail({
        id: 'e-crashed', gmail_id: 'g-crashed', from_address: 'delivered@example.invalid', classification: 'complaint',
        customer_bell_claimed_at: new Date(NOW.getTime() - 15 * MIN_MS), customer_bell_settled_at: null,
      })],
      notifications: [{ id: 'n-delivered', recipient_type: 'admin', category: 'inbound_email', metadata: { payload: { emailId: 'e-crashed' } } }],
      system_settings: [{ key: unlinkedBell.COMPLAINT_CAP_SETTING_KEY, value: JSON.stringify([{ id: 'e-crashed', h: crashHash, at: NOW.getTime() - 15 * MIN_MS }]) }],
    });
    expect(await unlinkedBell.sweepUnclaimedUnlinkedEmailBells(NOW)).toBe(0);
    expect(JSON.parse(tables.system_settings[0].value)).toHaveLength(1);
    expect(tables.emails[0].customer_bell_settled_at).toBeInstanceOf(Date);

    // Durable bellWritten=true with a push error MUST settle and retain complaint capacity
    installDb({
      emails: [baseEmail({ id: 'e-pusherr', gmail_id: 'g-pe', from_address: 'pusherr@example.invalid', classification: 'complaint' })],
    });
    triggerNotification.mockResolvedValueOnce({ bellWritten: true, push: null, error: 'webpush timeout' });
    expect((await unlinkedBell.maybeRingUnlinkedCustomerBell(tables.emails[0], { category: 'complaint' }, { now: NOW })).rang).toBe(true);
    expect(tables.emails[0].customer_bell_settled_at).toBeInstanceOf(Date);
    expect(JSON.parse(tables.system_settings[0].value)).toHaveLength(1);

    // Stale worker failing after replacement worker took over lease MUST NOT erase replacement's complaint quota
    const staleLease = new Date(NOW.getTime() - 15 * MIN_MS);
    const freshLease = new Date(NOW.getTime() - 1 * MIN_MS);
    const repHash = unlinkedBell.hashSenderAddress('rep@example.invalid');
    installDb({
      emails: [baseEmail({ id: 'e-owned', gmail_id: 'g-own', from_address: 'rep@example.invalid', classification: 'complaint', customer_bell_claimed_at: freshLease })],
      system_settings: [{ key: unlinkedBell.COMPLAINT_CAP_SETTING_KEY, value: JSON.stringify([{ id: 'e-owned', h: repHash, at: freshLease.getTime() }]) }],
    });
    // Simulate stale worker trying to release its old lease — lease check fails, quota untouched
    await unlinkedBell.settleOrReleaseClaim('e-owned', staleLease, { customer_bell_claimed_at: null });
    expect(tables.emails[0].customer_bell_claimed_at).toEqual(freshLease);
    expect(JSON.parse(tables.system_settings[0].value)).toHaveLength(1);
  });

  test('failed new_lead alert recovers even for legitimate noreply@ form relay; restored complaint awaits INBOX label refresh', async () => {
    installDb({
      emails: [
        baseEmail({
          id: 'e-noreply-lead', gmail_id: 'g-nr', from_address: 'no-reply@example.invalid',
          classification: 'lead_inquiry', auto_action: 'lead_created',
        }),
        baseEmail({
          id: 'e-restored', gmail_id: 'g-rst', classification: 'complaint',
          is_archived: false, label_ids: ['Label_Quarantine'], updated_at: new Date(NOW.getTime() - 60 * 1000),
        }),
      ],
    });
    expect((await unlinkedBell.maybeRingUnlinkedCustomerBell(tables.emails[0], { category: 'lead_inquiry' }, { now: NOW })).rang).toBe(true);
    expect(triggerNotification.mock.calls[0][1].bellReason).toBe('lead_bell_recovery');

    // Recently restored complaint missing INBOX label stays unsettled until Gmail sync refreshes labels
    expect(await unlinkedBell.sweepUnclaimedUnlinkedEmailBells(NOW)).toBe(0);
    expect(tables.emails[1].customer_bell_settled_at).toBeNull();
  });

  test('sweep does not prematurely settle a fresh lead_inquiry row before handleLeadInquiry finishes', async () => {
    installDb({
      emails: [baseEmail({
        id: 'e-fresh-lead', gmail_id: 'g-fl', classification: 'lead_inquiry', auto_action: null,
        updated_at: new Date(NOW.getTime() - 15 * 1000),
      })],
    });
    expect(await unlinkedBell.sweepUnclaimedUnlinkedEmailBells(NOW)).toBe(0);
    expect(tables.emails[0].customer_bell_settled_at).toBeNull();
  });
});

describe('Bug 1: spam-rescued customer email — unique attribution, durable claim, and 48h recovery', () => {
  test('ambiguous multi-customer email stays unlinked (customer_id null) while concurrent rescues ring once with emailId', async () => {
    installDb({
      emails: [],
      customers: [
        { id: 'cust-a', email: 'shared@example.invalid', deleted_at: null },
        { id: 'cust-b', email: 'shared@example.invalid', deleted_at: null },
      ],
    });
    const full = {
      gmail_id: 'g-ambig', gmail_thread_id: 't-ambig', from_address: 'shared@example.invalid', from_name: 'Shared Sender',
      subject: 'Where is my report?', label_ids: ['SPAM'], received_at: new Date(NOW.getTime() - 30 * HOUR_MS),
      authentication_results: ALIGNED,
    };
    const [a, b] = await Promise.all([
      unlinkedBell.ringSpamRescuedCustomerEmail(full, { kind: 'customer', customer: { id: 'cust-a' } }, { now: NOW }),
      unlinkedBell.ringSpamRescuedCustomerEmail(full, { kind: 'customer', customer: { id: 'cust-a' } }, { now: NOW }),
    ]);
    expect([a.rang, b.rang].filter(Boolean)).toHaveLength(1);
    expect(tables.emails).toHaveLength(1);
    expect(tables.emails[0].customer_id).toBeNull();
    expect(triggerNotification).toHaveBeenCalledTimes(1);
    expect(triggerNotification).toHaveBeenCalledWith('customer_email_received', expect.objectContaining({
      customerId: null, emailId: tables.emails[0].id, gmailId: 'g-ambig', bellReason: 'spam_rescued',
    }), { dedupeKey: 'customer-email-bell:g-ambig' });
  });

  test('failed 30h-old spam rescue bell recovers via sweepUnclaimedUnlinkedEmailBells within the 48h window', async () => {
    installDb({
      emails: [],
      customers: [{ id: 'cust-1', email: 'jane@example.invalid', deleted_at: null }],
    });
    const full = {
      gmail_id: 'g-30h', gmail_thread_id: 't-30h', from_address: 'jane@example.invalid', from_name: 'Jane Example',
      subject: 'Need callback', label_ids: ['SPAM'], received_at: new Date(NOW.getTime() - 30 * HOUR_MS),
      authentication_results: ALIGNED,
    };
    triggerNotification.mockResolvedValueOnce({ bellWritten: false, push: null, error: 'transient' });
    expect((await unlinkedBell.ringSpamRescuedCustomerEmail(full, { kind: 'customer', customer: { id: 'cust-1' } }, { now: NOW })).rang).toBe(false);
    expect(tables.emails[0].customer_bell_claimed_at).toBeNull();
    expect(tables.emails[0].customer_bell_settled_at).toBeNull();
    expect(await unlinkedBell.isSpamRescuedGmailId('g-30h', NOW.getTime())).toBe(true);

    // Sweep retries 30h-old spam-rescued row even though it is past the 24h normal bell window
    expect(await unlinkedBell.sweepUnclaimedUnlinkedEmailBells(NOW)).toBe(1);
    expect(tables.emails[0].customer_bell_settled_at).toBeInstanceOf(Date);
    expect(triggerNotification).toHaveBeenCalledTimes(2);
  });

  test('explicitly blocked sender cannot be staged, inserted, or rung by spam rescue', async () => {
    installDb({
      emails: [],
      customers: [{ id: 'cust-1', email: 'blocked@example.invalid', deleted_at: null }],
      blocked_email_senders: [{ id: 'b-1', email_address: 'blocked@example.invalid', reason: 'manual_block' }],
    });
    const full = {
      gmail_id: 'g-blk', gmail_thread_id: 't-blk', from_address: 'blocked@example.invalid', from_name: 'Blocked Sender',
      subject: 'Hello', label_ids: ['SPAM'], received_at: new Date(NOW.getTime() - 2 * HOUR_MS),
      authentication_results: ALIGNED,
    };
    expect((await unlinkedBell.stageSpamRescuedCustomerEmail(full, { now: NOW })).staged).toBe(false);
    expect((await unlinkedBell.ringSpamRescuedCustomerEmail(full, null, { now: NOW })).rang).toBe(false);
    expect(tables.emails).toHaveLength(0);
    expect(triggerNotification).not.toHaveBeenCalled();
  });

  test('spam-rescued row with persisted bulk/spam classification settles without ringing', async () => {
    installDb({
      emails: [baseEmail({
        id: 'e-bulk-spam', gmail_id: 'g-bs', customer_id: 'cust-1', label_ids: ['SPAM'],
        classification: 'marketing_newsletter', received_at: new Date(NOW.getTime() - 4 * HOUR_MS),
      })],
    });
    const out = await unlinkedBell.ringSpamRescuedCustomerEmail(tables.emails[0], null, { now: NOW });
    expect(out.rang).toBe(false);
    expect(out.reason).toBe('excluded_class');
    expect(tables.emails[0].customer_bell_settled_at).toBeInstanceOf(Date);
    expect(triggerNotification).not.toHaveBeenCalled();
  });
});

describe('Auto-close parity: unlinked inbound_email bells close ONLY on real external replies', () => {
  test('internal forward, internal Reply-To, and auto_sent lead reply do NOT close the bell; human reply DOES', async () => {
    const receivedAt = new Date(NOW.getTime() - 3 * HOUR_MS);
    const forwardedAt = new Date(NOW.getTime() - 2 * HOUR_MS);
    const autoSentAt = new Date(NOW.getTime() - 90 * MIN_MS);
    const repliedAt = new Date(NOW.getTime() - 1 * HOUR_MS);
    installDb({
      emails: [
        baseEmail({
          id: 'e-unlinked', gmail_thread_id: 't-unlinked', from_address: 'sender@example.invalid',
          reply_to: 'contact@wavespestcontrol.com', draft_gmail_id: 'auto_sent:g-auto-reply',
          customer_id: null, received_at: receivedAt,
        }),
        baseEmail({
          id: 'e-fwd', gmail_id: 'g-fwd', gmail_thread_id: 't-unlinked', label_ids: ['SENT'], received_at: forwardedAt,
          from_address: 'contact@wavespestcontrol.com', to_address: 'contact@wavespestcontrol.com',
        }),
        baseEmail({
          id: 'e-auto', gmail_id: 'g-auto-reply', gmail_thread_id: 't-unlinked', label_ids: ['SENT'], received_at: autoSentAt,
          from_address: 'contact@wavespestcontrol.com', to_address: 'sender@example.invalid',
        }),
      ],
    });
    const beforeReply = await loadContactBundles(
      [{ id: 'notif-1', kind: 'email', bellAt: receivedAt, refs: { emailId: 'e-unlinked', customerId: null } }],
      { conn: db, bookedVisits: async () => new Map() },
    );
    expect(beforeReply.get('notif-1')).toBeTruthy();
    expect(beforeReply.get('notif-1').replyAt).toBeNull();

    tables.emails.push(baseEmail({
      id: 'e-reply', gmail_thread_id: 't-unlinked', label_ids: ['SENT'], received_at: repliedAt,
      from_address: 'contact@wavespestcontrol.com', to_address: 'Jane Example <sender@example.invalid>',
    }));
    const afterReply = await loadContactBundles(
      [{ id: 'notif-1', kind: 'email', bellAt: receivedAt, refs: { emailId: 'e-unlinked', customerId: null } }],
      { conn: db, bookedVisits: async () => new Map() },
    );
    expect(afterReply.get('notif-1').replyAt).toEqual(repliedAt);
  });
});
