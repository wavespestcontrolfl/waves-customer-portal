// Admin alert relevance (owner ruling 2026-09-28: "we don't want garbage"): an
// unread admin bell clears itself when the visit / series move / lead it is
// about has moved on, and a fresh row that has ALREADY moved on is written
// activity-only through notifyAdmin's existing ringGate seam. The rule table is
// deliberately narrow (stale_visit, series_move, new_lead); alerts whose emitter
// re-raises a stable key are the emitter's to clear and must stay untouched.
//
// The fake db below is a thenable knex-chain stub over in-memory mockTables: it
// honors where({..}), whereNull, whereIn, where('id','>',x) and the notification
// writes (insert / first / update) so the real NotificationService and the real
// module run end to end, and it records every query so batching and the
// candidate filter can be asserted. SQL text itself is not executed (Postgres
// suites skip locally). All identities are synthetic.
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/internal-test-customers', () => ({ isInternalTestCustomerId: () => false }));
// The customer-contact witnesses' SQL runs in the Postgres suite; here the loader is a stub that
// hands back whatever bundles a test sets, and the shadow audit writer records what it is given.
let mockBundles;
const mockLoadContactBundles = jest.fn(async () => (typeof mockBundles === 'function' ? mockBundles() : mockBundles));
// The text-note bell's visit witness: notification id -> the earliest completed_at after the bell.
let mockNoteVisits;
const mockVisitsCompletedAfterBell = jest.fn(async (...args) => (typeof mockNoteVisits === 'function' ? mockNoteVisits(...args) : mockNoteVisits));
jest.mock('../services/admin-alert-contact-witnesses', () => ({
  loadContactBundles: (...args) => mockLoadContactBundles(...args),
  visitsCompletedAfterBell: (...args) => mockVisitsCompletedAfterBell(...args),
}));
// The quiet request & chat resolves the portal item classes run after a close (their SQL runs in the Postgres suite).
const mockResolveRequest = jest.fn(async () => 1);
const mockResolveChat = jest.fn(async () => 1);
// Our own texts that only promised something, by notification id (admin-alert-open-promises.js; its SQL is in the -db suite).
let mockOpenPromises = new Map();
jest.mock('../services/admin-alert-open-promises', () => ({
  ...jest.requireActual('../services/admin-alert-open-promises'), loadOpenTextPromises: async () => mockOpenPromises,
}));
jest.mock('../services/portal-inbox', () => ({
  resolveRequestQuietly: (...args) => mockResolveRequest(...args),
  resolveChatQuietly: (...args) => mockResolveChat(...args),
}));
// The unfinished-booking pass's SQL runs in portal-unfinished-bookings-postgres.test.js; here it is a stub.
const mockRunUnfinished = jest.fn(async () => ({ skipped: false, found: 0, raised: 0 }));
jest.mock('../services/portal-unfinished-bookings', () => ({ runPortalUnfinishedBookings: (...args) => mockRunUnfinished(...args) }));
// The lead call-back reminder pass runs in lead-call-reminder.test.js and lead-call-reminder-postgres.test.js; here it is a stub.
jest.mock('../services/lead-call-reminder', () => ({ runLeadCallReminder: jest.fn(async () => ({ skipped: false, due: 0, reminded: 0, sends: [] })) }));
let mockTables;
let mockQueries;
let mockHooks;
let mockFailTable;
let mockTrxs;
jest.mock('../models/db', () => {
  const strip = (col) => String(col).split('.').pop();
  const parse = (v) => (typeof v === 'string' ? JSON.parse(v) : v || {});
  // Key-order-free JSON, like jsonb equality.
  const canon = (v) => (v && typeof v === 'object'
    ? (Array.isArray(v) ? `[${v.map(canon).join(',')}]` : `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canon(v[k])}`).join(',')}}`)
    : JSON.stringify(v ?? null));
  const builder = (table) => {
    const conds = [];
    const q = { table, calls: [] };
    let cap = null;
    const b = {};
    for (const m of ['select', 'leftJoin', 'orderBy', 'groupBy', 'max', 'whereNotIn', 'forShare', 'forUpdate', 'whereNotExists', 'whereExists', 'orWhereExists', 'orWhere', 'orWhereRaw', 'groupByRaw']) {
      b[m] = (...args) => { q.calls.push([m, ...args]); return b; };
    }
    b.limit = (n) => { cap = n; q.calls.push(['limit', n]); return b; };
    b.modify = (fn) => { fn(b); return b; };
    // Values compare like Postgres: a Date by its instant, not its identity.
    const same = (a, b) => (a instanceof Date && b instanceof Date ? a.getTime() === b.getTime() : a === b);
    b.where = (...args) => {
      q.calls.push(['where', ...args]);
      if (args.length === 1 && args[0] && typeof args[0] === 'object') Object.entries(args[0]).forEach(([k, v]) => conds.push((r) => same(r[k], v)));
      if (args.length === 2 && typeof args[0] === 'string') conds.push((r) => same(r[strip(args[0])], args[1]));
      if (args.length === 3 && args[0] === 'id' && args[1] === '>') conds.push((r) => String(r.id) > String(args[2]));
      return b;
    };
    b.whereNull = (col) => { q.calls.push(['whereNull', col]); conds.push((r) => r[col] == null); return b; };
    b.whereNotNull = (col) => { q.calls.push(['whereNotNull', col]); conds.push((r) => r[col] != null); return b; };
    b.whereNot = (...args) => {
      q.calls.push(['whereNot', ...args]);
      if (args.length === 1 && args[0] && typeof args[0] === 'object') Object.entries(args[0]).forEach(([k, v]) => conds.push((r) => !same(r[k], v)));
      if (args.length === 2 && typeof args[0] === 'string') conds.push((r) => !same(r[strip(args[0])], args[1]));
      return b;
    };
    b.whereIn = (col, ids) => { q.calls.push(['whereIn', col, ids]); conds.push((r) => ids.includes(String(r[strip(col)]))); return b; };
    b.whereRaw = (sql, args = []) => {
      q.calls.push(['whereRaw', sql, args]);
      const text = String(sql);
      const meta = (r) => (r.metadata == null ? null : parse(r.metadata));
      if (text.startsWith("metadata->>'dedupeKey' =")) conds.push((r) => parse(r.metadata).dedupeKey === args[0]);
      // The retire's version fence and its own-stamp match.
      if (text === 'link IS NOT DISTINCT FROM ?') conds.push((r) => (r.link ?? null) === (args[0] ?? null));
      if (text === 'metadata IS NOT DISTINCT FROM ?::jsonb') conds.push((r) => canon(meta(r)) === canon(args[0] == null ? null : JSON.parse(args[0])));
      if (text === "metadata->'retired'->>'at' = ?") conds.push((r) => meta(r)?.retired?.at === args[0]);
      // The candidate query leaves a row this module already retired alone.
      if (text === "metadata->'retired' IS NULL") conds.push((r) => meta(r)?.retired == null);
      // The re-arm pass: this module's stamp, inside the window (ISO text order).
      if (text === "metadata->'retired'->>'by' = ?") conds.push((r) => meta(r)?.retired?.by === args[0]);
      if (text === "metadata->'retired'->>'at' > ?") conds.push((r) => meta(r)?.retired?.at != null && String(meta(r).retired.at) > args[0]);
      // The candidate query's bell-visible filter.
      if (text === "COALESCE(metadata->>'feed', '') <> 'activity'") conds.push((r) => meta(r)?.feed !== 'activity');
      return b;
    };
    const hit = () => (mockTables[table] || []).filter((r) => conds.every((c) => c(r)));
    b.first = async () => {
      mockQueries.push(q);
      if (mockHooks[`${table}:first`]) mockHooks[`${table}:first`]();
      return hit()[0] || null;
    };
    b.update = (patch) => {
      let applied = null;
      const apply = () => {
        if (applied) return applied;
        mockQueries.push(q);
        applied = hit();
        applied.forEach((r) => {
          const { metadata, ...rest } = patch;
          // Column raws as Postgres would evaluate them against the row's own
          // values: doneColumns' keepExisting COALESCEs and the put-back's CASE.
          const resolved = Object.fromEntries(Object.entries(rest).map(([col, v]) => {
            if (!v || typeof v !== 'object' || !v.__raw) return [col, v];
            const sql = String(v.__raw);
            if (/^COALESCE\(\w+, \?(::timestamptz)?\)$/.test(sql)) return [col, r[col] ?? v.bindings[0]];
            // The takeover's resolution: a quiet fall-off close takes the new closer's words, any other keeps its own.
            if (/^CASE WHEN done_by = 'quiet-72h' THEN \?::text ELSE COALESCE\(resolution, \?::text\) END$/.test(sql)) {
              return [col, r.done_by === 'quiet-72h' ? v.bindings[0] : (r.resolution ?? v.bindings[1])];
            }
            if (/^CASE WHEN read_at = \?::timestamptz THEN NULL ELSE read_at END$/.test(sql)) {
              return [col, r.read_at instanceof Date && r.read_at.getTime() === v.bindings[0].getTime() ? null : r.read_at];
            }
            throw new Error(`fake db cannot evaluate raw: ${sql}`);
          }));
          Object.assign(r, resolved);
          if (metadata && metadata.__raw && /- 'retired'/.test(metadata.__raw)) {
            // jsonb minus every key the expression names.
            const dropped = [...metadata.__raw.matchAll(/- '(\w+)'/g)].map((m) => m[1]);
            const kept = Object.fromEntries(Object.entries(parse(r.metadata)).filter(([k]) => !dropped.includes(k)));
            r.metadata = JSON.stringify({ ...kept, ...(metadata.bindings?.[0] ? JSON.parse(metadata.bindings[0]) : {}) });
          } else if (metadata && metadata.__raw) r.metadata = JSON.stringify({ ...parse(r.metadata), ...JSON.parse(metadata.bindings[0]) });
          else if (metadata !== undefined) r.metadata = metadata;
        });
        return applied;
      };
      const done = Promise.resolve().then(() => apply().length);
      done.returning = async () => apply().map((r) => ({ id: r.id, read_at: r.read_at }));
      return done;
    };
    b.insert = (row) => ({
      returning: async () => {
        const created = { id: `00000000-0000-4000-8000-9${String((mockTables[table] ||= []).length).padStart(11, '0')}`, ...row };
        mockTables[table].push(created);
        return [created];
      },
    });
    b.then = (res, rej) => {
      mockQueries.push(q);
      return Promise.resolve().then(() => {
        if (mockFailTable === table) throw new Error(`boom:${table}`);
        if (mockHooks[table]) mockHooks[table]();
        const rows = hit();
        return cap ? rows.sort((a, c) => String(a.id).localeCompare(String(c.id))).slice(0, cap) : rows;
      }).then(res, rej);
    };
    return b;
  };
  const fn = jest.fn((table) => builder(table));
  fn.fn = { now: () => 'NOW' };
  fn.raw = jest.fn((sql, bindings) => ({ __raw: sql, bindings }));
  const makeTrx = () => {
    const trx = jest.fn((table) => builder(table));
    trx.raw = jest.fn((sql, bindings) => ({ __raw: sql, bindings }));
    trx.fn = fn.fn;
    trx.transaction = jest.fn(async (cb) => cb(trx));
    trx.isTransaction = true;
    mockTrxs.push(trx);
    return trx;
  };
  fn.transaction = jest.fn(async (cb) => cb(makeTrx()));
  return fn;
});

const db = require('../models/db');
const {
  runAdminAlertRelevanceSweep, classify, loadSubjects, subjectFor, refsFromRow, judge,
} = require('../services/admin-alert-relevance');
const { adminAlertRelevanceLive } = require('../config/feature-gates');

const TODAY = '2026-09-28';
const NOW = new Date('2026-09-28T16:00:00Z');
const uid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const CUST = uid(1);
const VISIT = uid(2);
const PARENT = uid(3);
const INV = uid(4);
const EST = uid(6);
const LEAD = uid(7);
const OPEN_VISIT = uid(9);

let seq = 0;
const note = (over = {}) => ({
  id: uid(100 + (seq += 1)), recipient_type: 'admin', read_at: null, created_at: new Date('2026-09-27T12:00:00Z'),
  link: null, ...over, metadata: JSON.stringify(over.metadata || {}),
});
// service_date: the loader's to_char of scheduled_date — before TODAY by default.
const visit = (over = {}) => ({ id: VISIT, customer_id: CUST, status: 'pending', service_date: '2026-09-20', ...over });

beforeEach(() => {
  jest.clearAllMocks();
  delete process.env.ADMIN_ALERT_RELEVANCE;
  mockBundles = new Map();
  mockNoteVisits = new Map();
  mockTables = { notifications: [], scheduled_services: [], 'scheduled_services as ss': [], leads: [], estimates: [] };
  mockQueries = [];
  mockHooks = {};
  mockFailTable = null;
  mockTrxs = [];
});

// The reason a row's class gives against the current fake mockTables (null = still relevant).
async function reasonFor(row) {
  const cls = classify(row);
  if (!cls) return { cls: null, reason: null };
  const data = await loadSubjects([row]);
  const subject = subjectFor(row, data, TODAY);
  // The repeat-form alert closes on contact too, so it is judged as the sweep does (its contact bundle is the -db suite's).
  if (cls.key === 'lead_repeat_form') subject.contact = { anchor: new Date(row.created_at) };
  return { cls: cls.key, reason: (cls.key === 'lead_repeat_form' ? judge(cls, subject).reason : cls.rule(subject)) || null };
}

const staleNote = (id, over = {}) => note({ id, category: 'alert', metadata: { dedupeKey: `stale-visit:${id}`, scheduled_service_id: VISIT, customer_id: CUST, ...over } });
const leadNote = (extra = {}) => note({
  category: 'new_lead', link: `/admin/leads?lead=${LEAD}`, metadata: { triggerKey: 'new_lead', payload: { leadId: LEAD }, ...extra },
});
const lead = (over = {}) => ({ id: LEAD, status: 'new', converted_at: null, deleted_at: null, created_at: new Date('2026-09-27T10:00:00Z'), customer_id: CUST, estimate_id: null, ...over });
// A note() bell rings at 2026-09-27T12:00Z: evidence either side of it.
const AFTER_BELL = new Date('2026-09-27T15:00:00Z');
const BEFORE_BELL = new Date('2026-09-27T11:00:00Z');

describe('kill switch', () => {
  test.each([[undefined, true], ['', true], ['on', true], ['true', true], ['off', false], ['OFF', false], [' False ', false], ['0', false], ['false', false]])(
    'ADMIN_ALERT_RELEVANCE=%j -> live=%s', (value, live) => {
      if (value === undefined) delete process.env.ADMIN_ALERT_RELEVANCE; else process.env.ADMIN_ALERT_RELEVANCE = value;
      expect(adminAlertRelevanceLive()).toBe(live);
    });
});

describe('subject references are parsed defensively', () => {
  test('metadata keys, payload and link params all resolve; bad ids never throw', () => {
    const refs = refsFromRow(note({
      link: `/admin/dispatch?tab=schedule&appointment=${VISIT}&invoice=${INV}&estimateId=${EST}&lead=${LEAD}&customerId=${CUST}`,
      metadata: { conflicts: [{ id: PARENT, date: '2026-10-12' }, { id: 'not-a-uuid' }, null], preservedOccurrences: [{ id: 42 }, null] },
    }));
    expect(refs).toMatchObject({ visitId: VISIT, estimateId: EST, leadId: LEAD });
    expect(refs.visitIds).toEqual([VISIT, PARENT]);
    // Customers and invoices are not subjects of any class in the table.
    expect(refs).not.toHaveProperty('customerId');
    expect(refs).not.toHaveProperty('invoiceIds');
    expect(refsFromRow(note({ metadata: { payload: { leadId: LEAD, customerId: CUST } } }))).toMatchObject({ leadId: LEAD });
    const junk = refsFromRow({ link: 'http://[bad', metadata: '{not json', category: 'alert' });
    expect(junk).toMatchObject({ visitId: null, estimateId: null, leadId: null, visitIds: [] });
    expect(refsFromRow({ metadata: { scheduledServiceId: ['x'], estimateId: { $ne: 1 } } })).toMatchObject({ visitId: null, estimateId: null });
  });

  test('a batch reads each table once, and a row with only bad ids reads nothing', async () => {
    mockTables['scheduled_services as ss'] = [visit(), visit({ id: PARENT })];
    mockTables.leads = [lead({ estimate_id: EST })];
    mockTables.estimates = [{ id: EST, status: 'draft', archived_at: null, sent_at: null, customer_id: CUST }];
    await loadSubjects([
      note({ category: 'alert', metadata: { dedupeKey: 'stale-visit:a', scheduled_service_id: VISIT } }),
      note({ category: 'alert', metadata: { dedupeKey: 'stale-visit:b', scheduled_service_id: PARENT } }),
      leadNote(),
      note({ category: 'billing', metadata: { invoiceId: INV } }),
    ]);
    const counts = mockQueries.reduce((a, q) => ({ ...a, [q.table]: (a[q.table] || 0) + 1 }), {});
    // Visits, leads, the lead's estimate plus every quote sent to the lead's
    // customer, the lead customer's latest booked visit and whether they left — per batch, never per row.
    expect(counts).toEqual({ 'scheduled_services as ss': 1, leads: 1, estimates: 2, scheduled_services: 1, customers: 1 });
    mockQueries = [];
    await loadSubjects([note({ metadata: { scheduledServiceId: 'nope', customerId: 'nope' } })]);
    expect(mockQueries).toEqual([]);
  });
});

describe('class rules', () => {
  test('stale consent: settled only by a consent row at the CURRENT text version recorded after the bell (codex local review on #5434)', async () => {
    const { CONSENT_VERSION } = require('../services/payment-method-consent-text');
    const row = note({ category: 'billing', metadata: { dedupeKey: 'consent_version_stale:pi_1', customerId: CUST, intentId: 'pi_1' } });
    expect(classify(row)?.key).toBe('consent_version_stale');
    // No re-authorization at all.
    expect(await reasonFor(row)).toEqual({ cls: 'consent_version_stale', reason: null });
    // An older-version row after the bell is not a re-authorization.
    // (The fake answers the grouped max() with pre-shaped rows, like the scheduled_services cases.)
    mockTables.payment_method_consents = [{ customer_id: CUST, consent_text_version: 'v11_2026-08-25', latest_created_at: AFTER_BELL }];
    expect(await reasonFor(row)).toEqual({ cls: 'consent_version_stale', reason: null });
    // A current-version row from BEFORE the bell is what the bell already judged stale.
    mockTables.payment_method_consents.push({ customer_id: CUST, consent_text_version: CONSENT_VERSION, latest_created_at: BEFORE_BELL });
    expect(await reasonFor(row)).toEqual({ cls: 'consent_version_stale', reason: null });
    // The customer re-authorized under the current text after the bell: settled.
    mockTables.payment_method_consents = [{ customer_id: CUST, consent_text_version: CONSENT_VERSION, latest_created_at: AFTER_BELL }];
    expect(await reasonFor(row)).toEqual({ cls: 'consent_version_stale', reason: 'Authorization was re-collected' });
    // An after-visit reauthorization (its own current version label) settles
    // the bell too; a card-hold consent is not a recurring authorization.
    const { AFTER_VISIT_CONSENT_VERSION } = require('../services/payment-method-consent-text');
    mockTables.payment_method_consents = [{ customer_id: CUST, consent_text_version: AFTER_VISIT_CONSENT_VERSION, latest_created_at: AFTER_BELL }];
    expect(await reasonFor(row)).toEqual({ cls: 'consent_version_stale', reason: 'Authorization was re-collected' });
    mockTables.payment_method_consents = [{ customer_id: CUST, consent_text_version: 'hold_v1_2026-10-01', latest_created_at: AFTER_BELL }];
    expect(await reasonFor(row)).toEqual({ cls: 'consent_version_stale', reason: null });
    // A bell naming no customer is never judged.
    const anonymous = note({ category: 'billing', metadata: { dedupeKey: 'consent_version_stale:pi_2', intentId: 'pi_2' } });
    expect(await reasonFor(anonymous)).toEqual({ cls: 'consent_version_stale', reason: null });
  });

  test.each([
    ['unpriced-series:', 'alert', { series_root_id: PARENT }],
    ['unpriced-series:', 'billing', { series_root_id: PARENT }],
    ['prepay-coverage:', 'alert', {}],
    ['accepted-schedule:', 'alert', { estimate_id: EST }],
    ['first_application_sibling_divergence:', 'billing', { alertKind: 'diverged', invoiceId: INV, stampedInvoiceId: INV }],
    ['estimate_hot_view:', 'estimate_hot_view', { estimateId: EST }],
  ])('%s rows are their emitter\'s to clear: not classified, and the sweep never touches them', async (prefix, category, extra) => {
    const row = note({ category, metadata: { dedupeKey: `${prefix}${VISIT}:x`, scheduled_service_id: VISIT, customer_id: CUST, ...extra } });
    expect(classify(row)).toBeNull();
    // Even with every record it names closed or gone, nothing here retires it.
    mockTables['scheduled_services as ss'] = [visit({ status: 'completed' })];
    mockTables.estimates = [{ id: EST, status: 'accepted', archived_at: new Date(), sent_at: null, customer_id: CUST }];
    mockTables.notifications = [row];
    expect(await runAdminAlertRelevanceSweep({ now: NOW })).toMatchObject({ scanned: 1, retired: 0, byClass: {} });
    expect(row.read_at).toBeNull();
    expect(JSON.parse(row.metadata).retired).toBeUndefined();
  });

  test('stale visit: judged by the bell\'s own predicate — a visit from before today still on_site or en_route — never by the customer', async () => {
    const row = staleNote(uid(400));
    for (const status of ['on_site', 'en_route']) {
      mockTables['scheduled_services as ss'] = [visit({ status })];
      expect(await reasonFor(row)).toEqual({ cls: 'stale_visit', reason: null });
    }
    // Closed, or corrected back out of in-progress: the stale condition ended.
    for (const status of ['completed', 'cancelled', 'skipped', 'pending', 'confirmed', 'rescheduled']) {
      mockTables['scheduled_services as ss'] = [visit({ status })];
      expect((await reasonFor(row)).reason).toBe('Visit is no longer in progress');
    }
    // Moved to today or later (Eastern dates): no longer past its date.
    for (const service_date of [TODAY, '2026-10-02']) {
      mockTables['scheduled_services as ss'] = [visit({ status: 'on_site', service_date })];
      expect((await reasonFor(row)).reason).toBe('Visit is no longer past its date');
    }
    // The visit row is gone.
    mockTables['scheduled_services as ss'] = [];
    expect((await reasonFor(row)).reason).toBe('Visit is gone');
    // A bell that names no visit is never judged.
    expect((await reasonFor(note({ category: 'alert', metadata: { dedupeKey: 'stale-visit:z' } }))).reason).toBeNull();
  });

  test('promise marks: settled once every promise it names is closed, gone, or acted on by the office after the bell', async () => {
    const P1 = uid(510);
    const P2 = uid(511);
    const marks = note({ category: 'alert', link: `/admin/customers?customerId=${CUST}&tab=comms`, metadata: { dedupeKey: `visit-promise-marks:${VISIT}`, promise_ids: [P1, P2] } });
    const promises = (one, two) => { mockTables.call_commitments = [{ id: P1, status: 'open', reviewed_at: null, ...one }, { id: P2, status: 'open', reviewed_at: null, ...two }]; };
    promises({}, {});
    expect(await reasonFor(marks)).toEqual({ cls: 'promise_marks', reason: null });
    // One closed, the other still open and untouched: still relevant.
    promises({ status: 'fulfilled' }, { reviewed_at: BEFORE_BELL });
    expect((await reasonFor(marks)).reason).toBeNull();
    // The office acted on the other after the bell (a note, a confirm): settled.
    promises({ status: 'fulfilled' }, { reviewed_at: AFTER_BELL });
    expect((await reasonFor(marks)).reason).toBe('Every promise it named is settled');
    // Dismissed, or gone.
    mockTables.call_commitments = [{ id: P1, status: 'dismissed', reviewed_at: null }];
    expect((await reasonFor(marks)).reason).toBe('Every promise it named is settled');
    // A bell that names no promise is never judged.
    expect((await reasonFor(note({ category: 'alert', metadata: { dedupeKey: 'visit-promise-marks:x' } }))).reason).toBeNull();
  });

  test('self-booked re-service bell: done once its visit is completed, cancelled or gone; open stays (owner 2026-10-05)', async () => {
    const bell = (over = {}) => note({
      category: 'schedule',
      link: `/admin/dispatch?tab=schedule&date=2026-10-09&appointment=${VISIT}`,
      metadata: { triggerKey: 'reservice_self_booked', dedupeKey: `reservice-booked:${VISIT}`, payload: { customerId: CUST }, ...over },
    });
    for (const status of ['pending', 'confirmed', 'en_route', 'on_site']) {
      mockTables['scheduled_services as ss'] = [visit({ status })];
      expect(await reasonFor(bell())).toEqual({ cls: 'reservice_booked', reason: null });
    }
    for (const status of ['completed', 'cancelled', 'no_show', 'skipped']) {
      mockTables['scheduled_services as ss'] = [visit({ status })];
      expect((await reasonFor(bell())).reason).toBe('Visit is closed');
    }
    mockTables['scheduled_services as ss'] = [];
    expect((await reasonFor(bell())).reason).toBe('Visit is gone');
    // Another schedule bell (a reschedule request) is not this class.
    expect(classify(note({ category: 'schedule', metadata: { triggerKey: 'appointment_reschedule_intent', dedupeKey: `reservice-booked:${VISIT}` } }))).toBeNull();
  });

  test('station plan notice: done once its install visit is closed or gone (owner 2026-12-24)', async () => {
    const bell = note({ category: 'schedule', link: `/admin/customers?customerId=${CUST}`, metadata: { dedupeKey: `station-placement:${VISIT}:termite`, scheduledServiceId: VISIT } });
    mockTables['scheduled_services as ss'] = [visit({ status: 'confirmed' })];
    expect(await reasonFor(bell)).toEqual({ cls: 'station_placement', reason: null });
    mockTables['scheduled_services as ss'] = [visit({ status: 'completed' })];
    expect((await reasonFor(bell)).reason).toBe('Visit is closed');
  });

  test('phone-booking rain notice: done once its visit is closed, gone, moved or past its date (owner 2026-10-08)', async () => {
    const bell = (over = {}) => note({
      category: 'schedule',
      link: `/admin/dispatch?tab=schedule&date=2026-09-30&appointment=${VISIT}`,
      metadata: { dedupeKey: `call-booking-rain:${VISIT}`, scheduledServiceId: VISIT, scheduled_date: '2026-09-30', window_start: '14:00', rain_chance_pct: 88, ...over },
    });
    const booked = (over = {}) => visit({ service_date: '2026-09-30', window_start: '14:00:00', ...over });
    // Still the visit it was raised for: open.
    for (const status of ['pending', 'confirmed']) {
      mockTables['scheduled_services as ss'] = [booked({ status })];
      expect(await reasonFor(bell())).toEqual({ cls: 'call_booking_rain', reason: null });
    }
    for (const status of ['completed', 'cancelled', 'no_show', 'skipped']) {
      mockTables['scheduled_services as ss'] = [booked({ status })];
      expect((await reasonFor(bell())).reason).toBe('Visit is closed');
    }
    // Moved to another day, or to another start on the same day.
    mockTables['scheduled_services as ss'] = [booked({ service_date: '2026-10-02' })];
    expect((await reasonFor(bell())).reason).toBe('Visit was moved');
    mockTables['scheduled_services as ss'] = [booked({ window_start: '09:00:00' })];
    expect((await reasonFor(bell())).reason).toBe('Visit was moved');
    // Its day has passed (TODAY is 2026-09-28).
    mockTables['scheduled_services as ss'] = [booked({ service_date: '2026-09-27' })];
    expect((await reasonFor(bell({ scheduled_date: '2026-09-27' }))).reason).toBe('Visit date has passed');
    mockTables['scheduled_services as ss'] = [];
    expect((await reasonFor(bell())).reason).toBe('Visit is gone');
    // The self-booked re-service bell on the same category is another class.
    expect(classify(note({ category: 'schedule', metadata: { triggerKey: 'reservice_self_booked', dedupeKey: `reservice-booked:${VISIT}` } })).key).toBe('reservice_booked');
  });

  test('call last-name suggestion: done once the customer has a last name or is gone; a live customer with a blank one keeps it (owner 2026-10-08)', async () => {
    const bell = (over = {}) => note({
      category: 'customer',
      link: `/admin/customers?customerId=${CUST}`,
      metadata: { dedupeKey: `call-last-name-suggestion:${CUST}`, customerId: CUST, callLogId: uid(40), suggestions: [{ surname: 'Sample', sources: ['email'] }], ...over },
    });
    const pat = (over = {}) => ({ id: CUST, first_name: 'Pat', last_name: '', ...over });
    // Live customer, blank (or whitespace-only, or null) last name: the bell stays.
    for (const last_name of ['', '   ', null]) {
      mockTables.customers = [pat({ last_name })];
      expect(await reasonFor(bell())).toEqual({ cls: 'call_last_name_suggestion', reason: null });
    }
    mockTables.customers = [pat({ last_name: 'Sample' })];
    expect((await reasonFor(bell())).reason).toBe('Last name was saved');
    // Deleted (soft-deleted rows are not loaded) or hard-deleted: gone.
    mockTables.customers = [pat({ deleted_at: AFTER_BELL })];
    expect((await reasonFor(bell())).reason).toBe('Customer is gone');
    mockTables.customers = [];
    expect((await reasonFor(bell())).reason).toBe('Customer is gone');
    // The customer id falls back to the link when the metadata has none.
    mockTables.customers = [pat({ last_name: 'Sample' })];
    expect((await reasonFor(bell({ customerId: undefined }))).reason).toBe('Last name was saved');
    // A bell naming no usable customer is never judged and reads no customer.
    mockQueries = [];
    expect((await reasonFor(bell({ customerId: 'not-an-id' }))).reason).toBeNull();
    const nobody = note({ category: 'customer', link: '/admin/customers', metadata: { dedupeKey: 'call-last-name-suggestion:x', customerId: 42 } });
    expect(await reasonFor(nobody)).toEqual({ cls: 'call_last_name_suggestion', reason: null });
    expect(mockQueries.filter((q) => q.table === 'customers')).toEqual([]);
    // Another category with a look-alike key, or another customer-category bell, is not this class.
    expect(classify(note({ category: 'alert', metadata: { dedupeKey: `call-last-name-suggestion:${CUST}`, customerId: CUST } }))).toBeNull();
    expect(classify(note({ category: 'customer', metadata: { dedupeKey: `missing-last-name:${CUST}`, customerId: CUST } }))).toBeNull();
    // Other classes' bells that carry a customerId read no customer's name.
    mockQueries = [];
    await loadSubjects([staleNote(uid(41)), note({ category: 'alert', metadata: { dedupeKey: 'portal-chat-escalation:e', customerId: CUST, topic: 'add_service' } })]);
    expect(mockQueries.filter((q) => q.table === 'customers' && !q.calls.some(([, where]) => where?.pipeline_stage === 'churned'))).toEqual([]);
  });

  // Owner 2026-11-03: a hand-fixed email left the "bounce needs a fix" alert open with a stale guess.
  const bounceBell = (over = {}) => note({ category: 'ops_digest', link: '/admin/customers', metadata: {
    opsKey: 'email-bounce-rescue', kind: 'ACT', doneWhen: 'bounced_email_replaced', bouncedEmail: 'm.sample@example.net', customerId: CUST, ownerField: 'email', ...over,
  } });
  const bounceOwner = (over = {}) => ({ id: CUST, email: 'msample@example.net', service_contact_email: null, service_contact2_email: null, service_contact3_email: null, deleted_at: null, ...over });
  const CHANGED = { cls: 'email_bounce_fix', reason: 'Email on file was changed' };

  test('bounced-email alert: done once the field that bounced holds a different valid address and no email field is the bounced one', async () => {
    mockTables.notification_prefs = [];
    mockTables.customers = [bounceOwner()];
    expect(await reasonFor(bounceBell())).toEqual(CHANGED);
    // The bounced address still in the field (any case), or kept on another email field: stays.
    mockTables.customers = [bounceOwner({ email: 'M.Sample@example.net' })];
    expect((await reasonFor(bounceBell())).reason).toBeNull();
    mockTables.customers = [bounceOwner({ service_contact2_email: 'm.sample@example.net' })];
    expect((await reasonFor(bounceBell())).reason).toBeNull();
    mockTables.customers = [bounceOwner()];
    mockTables.notification_prefs = [{ customer_id: CUST, billing_email: 'm.sample@example.net' }];
    expect((await reasonFor(bounceBell())).reason).toBeNull();
    // The field emptied, or the owner gone (a soft-deleted row is not loaded): stays, nobody has a working address.
    mockTables.notification_prefs = [];
    mockTables.customers = [bounceOwner({ email: null })];
    expect((await reasonFor(bounceBell())).reason).toBeNull();
    mockTables.customers = [bounceOwner({ deleted_at: AFTER_BELL })];
    expect((await reasonFor(bounceBell())).reason).toBeNull();
    mockTables.customers = [];
    expect((await reasonFor(bounceBell())).reason).toBeNull();
    // The field it bounced from is the one judged: a billing bounce closes on a new billing address only.
    mockTables.customers = [bounceOwner({ email: 'other@example.net' })];
    mockTables.notification_prefs = [{ customer_id: CUST, billing_email: 'billing@example.net' }];
    expect(await reasonFor(bounceBell({ ownerField: 'billing_email' }))).toEqual(CHANGED);
    mockTables.notification_prefs = [];
    expect((await reasonFor(bounceBell({ ownerField: 'billing_email' }))).reason).toBeNull();
    // A lead owner, by its own email.
    mockTables.leads = [{ id: LEAD, email: 'msample@example.net', deleted_at: null }];
    expect(await reasonFor(bounceBell({ customerId: undefined, leadId: LEAD }))).toEqual(CHANGED);
    mockTables.leads = [{ id: LEAD, email: 'm.sample@example.net', deleted_at: null }];
    expect((await reasonFor(bounceBell({ customerId: undefined, leadId: LEAD }))).reason).toBeNull();
  });

  test('bounced-email alert: only the rescue digest that names its owner is this class, and no other bell reads an email record', async () => {
    // A legacy row with no doneWhen, another digest, or another category: not this class.
    expect(classify(note({ category: 'ops_digest', metadata: { opsKey: 'email-bounce-rescue', kind: 'ACT' } }))).toBeNull();
    expect(classify(note({ category: 'ops_digest', metadata: { opsKey: 'other-check', doneWhen: 'bounced_email_replaced' } }))).toBeNull();
    expect(classify(note({ category: 'system', metadata: { dedupeKey: 'email-rescue-suggestion:m.sample@example.net', doneWhen: 'bounced_email_replaced', opsKey: 'email-bounce-rescue' } }))).toBeNull();
    // No usable owner, address or field: judged as still relevant, and no record is read.
    mockQueries = [];
    for (const over of [{ customerId: 'not-an-id' }, { bouncedEmail: '' }, { ownerField: 'phone' }]) {
      expect(await reasonFor(bounceBell(over))).toEqual({ cls: 'email_bounce_fix', reason: null });
    }
    await loadSubjects([staleNote(uid(43))]);
    expect(mockQueries.filter((q) => ['customers', 'leads', 'notification_prefs'].includes(q.table))).toEqual([]);
  });

  test('promise chaser: settled once the promise it chases is closed; a missing promise or another missed-call bell is never judged (owner 2026-10-03)', async () => {
    const P = uid(520);
    const chaser = (over = {}) => note({
      category: 'missed_call',
      metadata: { triggerKey: 'promise_chaser', dedupeKey: `promise_chaser:${P}:0:2026-09-27`, payload: { commitmentId: P, what: 'quote', customerId: CUST }, ...over },
    });
    mockTables.call_commitments = [{ id: P, status: 'open', human_state: null }];
    expect(await reasonFor(chaser())).toEqual({ cls: 'promise_chaser', reason: null });
    // Kept, dismissed, or dismissed by staff while the status stays open.
    for (const closed of [{ status: 'fulfilled' }, { status: 'dismissed' }, { status: 'open', human_state: 'dismissed' }]) {
      mockTables.call_commitments = [{ id: P, human_state: null, ...closed }];
      expect((await reasonFor(chaser())).reason).toBe('The promise was closed');
    }
    // The promise row is gone: unknown, not closed.
    mockTables.call_commitments = [];
    expect((await reasonFor(chaser())).reason).toBeNull();
    // An ordinary missed-call bell is not this class, whatever it carries.
    expect(classify(note({ category: 'missed_call', metadata: { triggerKey: 'missed_call', payload: { commitmentId: P } } }))).toBeNull();
  });

  // The fake answers the handoff-witness query (call-commitments.js
  // handedOffWithin + the ownership fence) with whatever estimates it holds;
  // the SQL itself is proved in admin-alert-relevance-db.test.js.
  test('portal chat about adding a service: settled once the handoff witness finds an estimate for that customer after the bell; other topics are never judged (owner 2026-10-03)', async () => {
    const chat = (topic) => note({
      category: 'alert', link: `/admin/customers?customerId=${CUST}`,
      metadata: { dedupeKey: 'portal-chat-escalation:esc-1', customerId: CUST, escalationId: 'esc-1', ...(topic ? { topic } : {}) },
    });
    const row = chat('add_service');
    expect(await reasonFor(row)).toEqual({ cls: 'portal_chat_add_service', reason: null });
    // The witness is asked about this customer, from the bell's own time.
    const asked = mockQueries.filter((q) => q.table === 'estimates').pop();
    expect(JSON.stringify(asked.calls)).toContain(CUST);
    mockTables.estimates = [{ id: uid(533), customer_id: CUST }];
    expect((await reasonFor(row)).reason).toBe('Estimate was sent');
    // A bell with no usable customer id asks nothing and is never settled.
    const nobody = note({ category: 'alert', metadata: { dedupeKey: 'portal-chat-escalation:esc-2', customerId: 'not-an-id', topic: 'add_service' } });
    expect((await reasonFor(nobody)).reason).toBeNull();
    // A cancellation or a complaint is not answered by an estimate, and a bell
    // from before the topic was stored is left to a person.
    for (const other of [chat('cancellation'), chat('complaint'), chat(null)]) expect(classify(other)).toBeNull();
  });

  const move = (metadata = {}) => note({
    category: 'schedule_conflict', link: '/admin/dispatch?tab=schedule',
    metadata: { scheduledServiceId: VISIT, seriesMoveId: 'move-1', conflicts: [], overlapDates: ['2026-10-05'], preservedOccurrences: [], ...metadata },
  });

  test('series move: settled item by item — a conflict given a time, closed or gone; a preserved occurrence closed or gone; never the moved visit alone', async () => {
    const card = move({ overlapDates: [], conflicts: [{ id: PARENT, date: '2026-10-12' }], preservedOccurrences: [{ id: OPEN_VISIT, date: '2026-11-09' }] });
    const visits = (conflict, preserved, moved = {}) => {
      mockTables['scheduled_services as ss'] = [visit(moved), visit({ id: PARENT, service_date: '2026-10-12', window_start: null, ...conflict }),
        visit({ id: OPEN_VISIT, service_date: '2026-11-09', ...preserved })];
    };
    visits({ status: 'confirmed' }, { status: 'confirmed' });
    expect(await reasonFor(card)).toEqual({ cls: 'series_move', reason: null });
    // The conflict got the time the card asked for; the preserved occurrence still needs its review.
    visits({ status: 'confirmed', window_start: '09:00' }, { status: 'confirmed' });
    expect((await reasonFor(card)).reason).toBeNull();
    visits({ status: 'confirmed', window_start: '09:00' }, { status: 'cancelled' });
    expect((await reasonFor(card)).reason).toBe('Everything it flagged is settled');
    // A closed conflict settles too, and so does a visit that is gone.
    visits({ status: 'cancelled' }, { status: 'completed' });
    expect((await reasonFor(card)).reason).toBe('Everything it flagged is settled');
    mockTables['scheduled_services as ss'] = [visit()];
    expect((await reasonFor(card)).reason).toBe('Everything it flagged is settled');
    // The moved visit is the card's subject, not its work: closing only it settles nothing.
    visits({ status: 'confirmed' }, { status: 'confirmed' }, { status: 'cancelled' });
    expect((await reasonFor(card)).reason).toBeNull();
  });

  test('series move: an item\'s day passes by the visit\'s current date (Eastern), else the date the card stored; an overlap date only by its day', async () => {
    mockTables['scheduled_services as ss'] = [visit()];
    // Every stored day past, nothing loaded for them: settled.
    expect((await reasonFor(move({ overlapDates: ['2026-09-20', '2026-09-27'], conflicts: [{ id: 'not-a-uuid', date: '2026-09-01' }], preservedOccurrences: [{ date: '2026-08-01' }] }))).reason)
      .toBe('Everything it flagged is settled');
    // Today is not past; a future overlap date keeps the card.
    expect((await reasonFor(move({ overlapDates: [TODAY] }))).reason).toBeNull();
    expect((await reasonFor(move())).reason).toBeNull();
    // A windowless conflict moved to a later date is judged where it is now, not where the card left it.
    mockTables['scheduled_services as ss'] = [visit(), visit({ id: PARENT, status: 'confirmed', window_start: null, service_date: '2026-10-20' })];
    expect((await reasonFor(move({ overlapDates: [], conflicts: [{ id: PARENT, date: '2026-09-21' }] }))).reason).toBeNull();
    // A card that names no item is never judged — nor ever the customer's account.
    expect((await reasonFor(move({ overlapDates: [], conflicts: [], preservedOccurrences: [] }))).reason).toBeNull();
  });

  test('a schedule_conflict row that is not a series move is not in the table', () => {
    expect(classify(note({ category: 'schedule_conflict', metadata: { scheduledServiceId: VISIT } }))).toBeNull();
  });

  test('new lead: judged only by what happened after the bell — deleted, its estimate sent, or a live visit booked', async () => {
    mockTables.leads = [lead({ deleted_at: AFTER_BELL })];
    expect((await reasonFor(leadNote())).reason).toBe('Lead was deleted');
    mockTables.leads = [lead({ estimate_id: EST })];
    mockTables.estimates = [{ id: EST, sent_at: AFTER_BELL }];
    expect((await reasonFor(leadNote())).reason).toBe('Estimate was sent');
    mockTables.estimates = [{ id: EST, sent_at: null }];
    expect((await reasonFor(leadNote())).reason).toBeNull();
    mockTables.leads = [lead()];
    mockTables.scheduled_services = [{ customer_id: CUST, latest_created_at: AFTER_BELL }];
    expect((await reasonFor(leadNote())).reason).toBe('A visit was booked');
    // A child the system generated on its own (series top-up, seeded follow-up)
    // is not a booking anyone made for it.
    mockTables.scheduled_services = [
      { customer_id: CUST, latest_created_at: AFTER_BELL, recurring_parent_id: VISIT },
      { customer_id: CUST, latest_created_at: AFTER_BELL, parent_service_id: VISIT },
    ];
    expect((await reasonFor(leadNote())).reason).toBeNull();
    // Degraded emitter path: leadId is really a customer id, no lead row -> unknown, never "deleted".
    mockTables.leads = [];
    expect((await reasonFor(leadNote())).reason).toBeNull();
    // Lead id from the link alone.
    mockTables.leads = [lead({ deleted_at: AFTER_BELL })];
    expect((await reasonFor(note({ category: 'new_lead', link: `/admin/leads?lead=${LEAD}`, metadata: { triggerKey: 'new_lead' } }))).reason).toBe('Lead was deleted');
  });

  test('new lead: a quote sent after the bell stays evidence when a newer draft takes over the lead\'s estimate pointer', async () => {
    const DRAFT = uid(60);
    // writeGuardedLeadEstimateLink lets a newer draft replace leads.estimate_id.
    mockTables.leads = [lead({ estimate_id: DRAFT })];
    mockTables.estimates = [{ id: EST, customer_id: CUST, sent_at: AFTER_BELL }, { id: DRAFT, customer_id: CUST, sent_at: null }];
    expect((await reasonFor(leadNote())).reason).toBe('Estimate was sent');
    // A quote to the customer from before the bell is not.
    mockTables.estimates = [{ id: EST, customer_id: CUST, sent_at: BEFORE_BELL }, { id: DRAFT, customer_id: CUST, sent_at: null }];
    expect((await reasonFor(leadNote())).reason).toBeNull();
  });

  test('new lead: a conversion is never evidence on its own — booking stamps it, cancelling the visit never clears it, so only the live booking counts', async () => {
    // Converted by a booking after the bell, then the visit was cancelled: no live booking is left.
    mockTables.leads = [lead({ converted_at: AFTER_BELL })];
    mockTables.scheduled_services = [];
    expect((await reasonFor(leadNote())).reason).toBeNull();
    mockTables.scheduled_services = [{ customer_id: CUST, latest_created_at: AFTER_BELL }];
    expect((await reasonFor(leadNote())).reason).toBe('A visit was booked');
    expect(classify(note({ category: 'new_lead', link: '/admin/leads', metadata: { triggerKey: 'new_lead' } }))).toBeNull();
  });

  test('new lead (codex #5477 r2/r3 P1): a lead whose CURRENT status is handled is moved on whatever the timestamps say, even when the close landed before the bell', async () => {
    for (const updated_at of [AFTER_BELL, BEFORE_BELL, undefined]) {
      mockTables.leads = [lead({ status: 'handled', customer_id: null, updated_at })];
      expect((await reasonFor(leadNote())).reason).toBe('Request was handled');
    }
    // reopened by staff after being handled: not handled any more, so relevant again (the sweep puts the bell back)
    mockTables.leads = [lead({ status: 'new', customer_id: null, updated_at: AFTER_BELL })];
    expect((await reasonFor(leadNote())).reason).toBeNull();
  });

  test('new lead: the lead\'s state from before the bell never counts — a website submission attached to a lead already quoted, worked or booked stays relevant', async () => {
    // applyLeadAttachUpdate keeps an open lead's status, and the intake trigger rings for the new submission.
    for (const status of ['estimate_sent', 'estimate_viewed', 'contacted', 'spam', 'cancelled', 'won', 'lost', 'duplicate']) {
      mockTables.leads = [lead({ status, estimate_id: EST })];
      mockTables.estimates = [{ id: EST, customer_id: CUST, sent_at: BEFORE_BELL }];
      mockTables.scheduled_services = [{ customer_id: CUST, latest_created_at: BEFORE_BELL }];
      expect((await reasonFor(leadNote())).reason).toBeNull();
    }
    mockTables.leads = [lead({ deleted_at: BEFORE_BELL })];
    expect((await reasonFor(leadNote())).reason).toBeNull();
    // A bell with no raise time on record is never judged.
    mockTables.leads = [lead({ deleted_at: AFTER_BELL })];
    expect((await reasonFor({ ...leadNote(), created_at: null })).reason).toBeNull();
  });

  test('new lead: a repeat calculator submission stays open on bare duplicate/converted_at, and an email follow-up draft is never judged', async () => {
    mockTables.leads = [lead({ status: 'duplicate', converted_at: AFTER_BELL })];
    const repeat = note({ category: 'new_lead', link: '/admin/leads', metadata: { leadId: LEAD, duplicateOfLeadId: uid(8) } });
    const followUp = note({ category: 'new_lead', link: `/admin/leads?lead=${LEAD}`, metadata: { leadId: LEAD, estimateId: EST } });
    expect(classify(repeat)?.key).toBe('duplicate_quote_wizard_lead');
    expect(classify(followUp)).toBeNull();
    mockTables.notifications = [repeat, followUp];
    expect(await runAdminAlertRelevanceSweep({ now: NOW })).toMatchObject({ retired: 0 });
    expect([repeat.read_at, followUp.read_at]).toEqual([null, null]);
    // Once a live visit is booked after the repeat calculator bell, it closes cleanly.
    mockTables.scheduled_services = [{ customer_id: CUST, latest_created_at: AFTER_BELL }];
    expect((await reasonFor(repeat)).reason).toBe('A visit was booked');
    mockTables.scheduled_services = [];
    // The intake bell for the same lead is judged.
    expect((await reasonFor(leadNote())).cls).toBe('new_lead');
  });

  test('new lead: explicit post-bell won/lost/disqualified/spam transitions close cleanly while unrelated edits, unresponsive, and pre-bell wins stay open', async () => {
    // Won after the bell stays settled even if the visit was later cancelled.
    mockTables.leads = [lead({ status: 'won', converted_at: AFTER_BELL })];
    mockTables.scheduled_services = [];
    expect((await reasonFor(leadNote())).reason).toBe('Lead was won');
    // An older win before a repeat bell never settles the newer inquiry.
    mockTables.leads = [lead({ status: 'won', converted_at: BEFORE_BELL })];
    expect((await reasonFor(leadNote())).reason).toBeNull();
    // Explicit post-bell status_change in lead_activities closes the bell; unrelated lead edits without a matching post-bell status_change keep it open.
    for (const status of ['lost', 'disqualified', 'spam', 'cancelled']) {
      mockTables.leads = [lead({ status })];
      mockTables.lead_activities = [];
      expect((await reasonFor(leadNote())).reason).toBeNull();
      mockTables.lead_activities = [{ lead_id: LEAD, activity_type: 'status_change', description: `Status: new → ${status}`, created_at: BEFORE_BELL }];
      expect((await reasonFor(leadNote())).reason).toBeNull();
      mockTables.lead_activities = [{ lead_id: LEAD, activity_type: 'status_change', description: `Status: new → ${status}`, created_at: AFTER_BELL }];
      expect((await reasonFor(leadNote())).reason).toBe('Lead was closed');
    }
    // Intelligence Bar status transitions with parenthesized loss reason still close cleanly.
    mockTables.leads = [lead({ status: 'lost' })];
    mockTables.lead_activities = [{ lead_id: LEAD, activity_type: 'status_change', description: 'Status: new → lost (price)', created_at: AFTER_BELL }];
    expect((await reasonFor(leadNote())).reason).toBe('Lead was closed');
    // Auto-marked unresponsive from the daily staleness sweep NEVER closes a lead bell even with a status_change row.
    mockTables.leads = [lead({ status: 'unresponsive' })];
    mockTables.lead_activities = [{ lead_id: LEAD, activity_type: 'status_change', description: 'Status: new → unresponsive', created_at: AFTER_BELL }];
    expect((await reasonFor(leadNote())).reason).toBeNull();
    mockTables.lead_activities = [];
  });

  test('relay_hot_lead & estimate_clarify: close on proven inquiry outcomes, stay safe across retries/merges, and never re-arm', async () => {
    const DRAFT = uid(88);
    const OTHER_LEAD = uid(89);
    const hotRow = note({
      category: 'new_lead',
      link: `/admin/leads?leadId=${LEAD}`,
      metadata: {
        dedupeKey: 'relay-hot-lead:CA123',
        triggerKey: 'relay_hot_lead',
        doneWhen: 'urgent_caller_called_back',
        subject: { type: 'lead', id: LEAD },
      },
    });
    expect(classify(hotRow)?.key).toBe('relay_hot_lead');
    expect(classify(hotRow)?.rearm).toBe(false);
    mockTables.leads = [lead({ status: 'contacted' })];
    expect((await reasonFor(hotRow)).reason).toBeNull();
    mockTables.leads = [lead({ status: 'won', converted_at: AFTER_BELL })];
    expect((await reasonFor(hotRow)).reason).toBe('Lead was won');
    // Callback witness settles relay_hot_lead cleanly.
    mockTables.leads = [lead({ status: 'contacted' })];
    mockLoadContactBundles.mockResolvedValueOnce(new Map([[hotRow.id, { anchor: hotRow.created_at, backAt: AFTER_BELL }]]));
    const hotData = await loadSubjects([hotRow]);
    expect(judge(classify(hotRow), subjectFor(hotRow, hotData, TODAY))).toEqual({ reason: 'A person called back', undo: true });

    // Customer-only relay_hot_lead (existing customer, no leadId) also closes on post-bell booking or quote handoff.
    const hotCustRow = note({
      category: 'new_lead',
      link: `/admin/customers?customerId=${CUST}`,
      metadata: {
        dedupeKey: 'relay-hot-lead:CA999',
        triggerKey: 'relay_hot_lead',
        doneWhen: 'urgent_caller_called_back',
        subject: { type: 'customer', id: CUST },
      },
    });
    mockTables.leads = [];
    mockTables.scheduled_services = [{ customer_id: CUST, latest_created_at: AFTER_BELL }];
    expect((await reasonFor(hotCustRow)).reason).toBe('A visit was booked');
    mockTables.scheduled_services = [];
    mockTables.estimates = [{ id: EST, customer_id: CUST, status: 'sent', sent_at: AFTER_BELL, handed_off_at: AFTER_BELL }];
    expect((await reasonFor(hotCustRow)).reason).toBe('Estimate was sent');
    mockTables.estimates = [];

    const clarifyRow = note({
      category: 'lead',
      link: '/admin/communications',
      metadata: {
        dedupeKey: `estimate-clarify:${DRAFT}`,
        draftId: DRAFT,
        leadId: LEAD,
        estimate_clarify: true,
      },
    });
    expect(classify(clarifyRow)?.key).toBe('estimate_clarify');
    expect(classify(clarifyRow)?.rearm).toBe(false);
    mockTables.leads = [lead({ status: 'new' })];
    mockTables.message_drafts = [{ id: DRAFT, status: 'pending', sent_at: null, flags: { lead_id: LEAD } }];
    expect((await reasonFor(clarifyRow)).reason).toBeNull();
    // Approved/revised mid-send drafts without sent_at stay open so a failed send that reopens pending is not lost.
    for (const midSend of ['approved', 'revised']) {
      mockTables.message_drafts = [{ id: DRAFT, status: midSend, sent_at: null, flags: { lead_id: LEAD } }];
      expect((await reasonFor(clarifyRow)).reason).toBeNull();
    }
    // Merged pending draft re-pointed to a newer lead or cleared to null must NOT close on the old lead's win.
    mockTables.leads = [lead({ status: 'won', converted_at: AFTER_BELL })];
    for (const mergedLeadId of [OTHER_LEAD, null]) {
      mockTables.message_drafts = [{ id: DRAFT, status: 'pending', sent_at: null, flags: { lead_id: mergedLeadId } }];
      expect((await reasonFor(clarifyRow)).reason).toBeNull();
    }
    // Terminal sent_at, rejection, or matching lead win settles cleanly.
    mockTables.message_drafts = [{ id: DRAFT, status: 'approved', sent_at: AFTER_BELL, flags: { lead_id: LEAD } }];
    expect((await reasonFor(clarifyRow)).reason).toBe('Clarifying draft was sent');
    mockTables.message_drafts = [{ id: DRAFT, status: 'rejected', sent_at: null, flags: { lead_id: LEAD } }];
    expect((await reasonFor(clarifyRow)).reason).toBe('Clarifying draft was handled');
    mockTables.message_drafts = [{ id: DRAFT, status: 'pending', sent_at: null, flags: { lead_id: LEAD } }];
    expect((await reasonFor(clarifyRow)).reason).toBe('Lead was won');
  });

  test('tracking_text has rearm: false so later customer texts never resurrect a closed tracking-line lead bell', async () => {
    const retiredTracking = {
      ...note({
        id: uid(912),
        category: 'new_lead',
        link: '/admin/communications?message=SM000111222',
        metadata: {
          triggerKey: 'new_lead',
          dedupeKey: 'sms-tracking-thread:abc123',
          payload: { twilioSid: 'SM000111222' },
          retired: { by: 'admin-alert-relevance', reason: 'Answered by text', at: '2026-09-27T14:00:00.000Z' },
        },
      }),
      done_at: new Date('2026-09-27T14:00:00.000Z'),
      done_by: 'relevance',
      read_at: new Date('2026-09-27T14:00:00.000Z'),
    };
    expect(classify(retiredTracking)?.key).toBe('tracking_text');
    expect(classify(retiredTracking)?.rearm).toBe(false);
    mockTables.notifications = [retiredTracking];
    mockLoadContactBundles.mockResolvedValueOnce(new Map([[retiredTracking.id, { anchor: retiredTracking.created_at, pending: true }]]));
    expect(await runAdminAlertRelevanceSweep({ now: NOW })).toMatchObject({ rearmed: 0 });
    expect(retiredTracking.done_at).not.toBeNull();
  });

  // The fake answers the contact read (sms_log through deliveredTexts) with
  // whatever rows it holds; the delivered-text SQL is auto-text-holds.js's own.
  test('repeat-form alert (codex #6625 P2s): closed once a staff text reached the lead after its latest form, or by work on the lead; a call row, an automated text or another customer\'s text never counts', async () => {
    const repeat = () => note({
      category: 'lead', link: `/admin/leads?lead=${LEAD}`,
      metadata: { dedupeKey: `lead-repeat-form:${CUST}`, customerId: CUST, leadId: LEAD, source: 'lead_repeat_form' },
    });
    mockTables.leads = [lead()];
    expect(await reasonFor(repeat())).toEqual({ cls: 'lead_repeat_form', reason: null });
    // A staff text after the alert closes it; one from before its latest form
    // never does (a later form re-rings the row and moves its time).
    mockTables.sms_log = [{ customer_id: CUST, direction: 'outbound', message_type: 'manual', latest_created_at: AFTER_BELL }];
    expect((await reasonFor(repeat())).reason).toBe('Lead was contacted');
    const promised = repeat();
    const seen = subjectFor(promised, await loadSubjects([promised]), TODAY);
    const verdict = (over) => judge(classify(promised), { ...seen, contact: { anchor: new Date(promised.created_at) }, ...over }).reason;
    expect(verdict({ openPromise: { quoteAt: new Date(AFTER_BELL) } })).toBeNull(); // that text only promised a quote
    expect(verdict({ contact: null })).toBeNull(); // the contact read failed
    expect(verdict({ meta: { ...seen.meta, keptOpenAt: new Date(new Date(AFTER_BELL).getTime() + 1000).toISOString() } })).toBeNull(); // put back since
    expect((await reasonFor({ ...repeat(), created_at: new Date('2026-09-27T16:00:00Z') })).reason).toBeNull();
    // An automated text, or another customer's staff text, never counts.
    mockTables.sms_log = [
      { customer_id: CUST, direction: 'outbound', message_type: 'auto_reply', latest_created_at: AFTER_BELL },
      { customer_id: uid(99), direction: 'outbound', message_type: 'manual', latest_created_at: AFTER_BELL },
    ];
    expect((await reasonFor(repeat())).reason).toBeNull();
    // A dialer call row is not contact, even one staff bridged after the alert:
    // it is written before Twilio dials and does not prove the lead answered.
    mockTables.sms_log = [];
    mockTables.call_log = [{ customer_id: CUST, direction: 'outbound', source: 'admin-click', bridged_at: AFTER_BELL, created_at: AFTER_BELL }];
    expect((await reasonFor(repeat())).reason).toBeNull();
    mockTables.call_log = [];
    // Work on the lead after the alert closes it too. The fake answers the
    // handoff witness (handedOffWithin + the ownership fence) with whatever
    // estimates it holds; a suppressed send is proved in the Postgres suite.
    mockTables.estimates = [{ id: EST, customer_id: CUST, sent_at: AFTER_BELL }];
    expect((await reasonFor(repeat())).reason).toBe('Estimate was sent');
    mockTables.estimates = [];
    mockTables.leads = [lead()];
    mockTables.scheduled_services = [{ customer_id: CUST, latest_created_at: AFTER_BELL }];
    expect((await reasonFor(repeat())).reason).toBe('A visit was booked');
    mockTables.scheduled_services = [];
    mockTables.leads = [lead({ deleted_at: AFTER_BELL })];
    expect((await reasonFor(repeat())).reason).toBe('Lead was deleted');
    // A lead marked handled before this form is the lead coming back: still open
    // (the new-lead bell's handled shortcut does not apply).
    mockTables.leads = [lead({ status: 'handled' })];
    expect((await reasonFor(repeat())).reason).toBeNull();
    // Another Leads alert is not this class.
    expect(classify(note({ category: 'lead', metadata: { dedupeKey: `sms-lead:${LEAD}`, customerId: CUST } }))).toBeNull();
  });

  test('repeat-form alert with no lead row (it opens the customer): a quote, a booking or contact for that customer still closes it', async () => {
    const customerOnly = () => note({
      category: 'lead', link: `/admin/customers?customerId=${CUST}`,
      metadata: { dedupeKey: `lead-repeat-form:${CUST}`, customerId: CUST, leadId: null, source: 'lead_repeat_form' },
    });
    expect(await reasonFor(customerOnly())).toEqual({ cls: 'lead_repeat_form', reason: null });
    mockTables.estimates = [{ id: EST, customer_id: CUST, sent_at: AFTER_BELL }];
    expect((await reasonFor(customerOnly())).reason).toBe('Estimate was sent');
    mockTables.estimates = [];
    mockTables.scheduled_services = [{ customer_id: CUST, latest_created_at: AFTER_BELL }];
    expect((await reasonFor(customerOnly())).reason).toBe('A visit was booked');
    mockTables.scheduled_services = [];
    mockTables.sms_log = [{ customer_id: CUST, direction: 'outbound', message_type: 'manual', latest_created_at: AFTER_BELL }];
    expect((await reasonFor(customerOnly())).reason).toBe('Lead was contacted');
  });

  // Estimator call bells (owner 2026-11-09). The fake cannot run the handoff witness SQL (handedOffWithin and its
  // ownership fence), so these tests prove what the module asks and which call time it asks from; the SQL itself
  // (sent_at alone, a quote before the call, another customer's quote) is proved in admin-alert-relevance-db.test.js.
  describe('estimator call bells', () => {
    const SID = 'CA00000000000000000000000000000001';
    // note() bells ring at 2026-09-27T12:00Z. The call started 11:50Z; BETWEEN is after the call, before the bell.
    const CALL_START = new Date('2026-09-27T11:50:00Z');
    const BETWEEN = new Date('2026-09-27T11:55:00Z');
    const BEFORE_CALL = new Date('2026-09-27T11:40:00Z');
    const callBell = (over = {}) => note({
      category: 'lead', link: `/admin/estimates?estimateId=${EST}`,
      metadata: { callSid: SID, estimator_engine: true, quote_promised: true, lane: 'residential', estimateId: EST, promise: true, ...over },
    });
    const callRow = (over = {}) => ({ twilio_call_sid: SID, customer_id: CUST, started_at: CALL_START, ...over });
    const callTable = 'call_log as cl';
    const asked = (table) => mockQueries.filter((q) => q.table === table);
    // The handoff witness reads estimates through raw SQL; the batch's own estimate load by id does not.
    const witnessQueries = () => asked('estimates').filter((q) => q.calls.some(([method]) => method === 'whereRaw'));

    test('the class is a Leads bell the estimator wrote for a call: a text-origin bell, another Leads bell or a blank sid is not in it', () => {
      expect(classify(callBell())?.key).toBe('call_quote_sent');
      expect(classify(callBell({ quote_promised: false, contact: true, promise: undefined }))?.key).toBe('call_quote_sent');
      for (const other of [
        callBell({ callSid: undefined, smsThreadKey: 'sms-thread:+15555550100' }),
        callBell({ callSid: '  ' }), callBell({ callSid: 42 }), callBell({ estimator_engine: false }), callBell({ estimator_engine: 'true' }),
        { ...callBell(), category: 'alert' },
      ]) expect(classify(other)).toBeNull();
    });

    test('new lead: an unowned manual quote uses real handoff timestamps (latestHandoffAt), never bare sent_at', async () => {
      mockTables.leads = [lead({ phone: '+19415550199', estimate_id: null })];
      // Bare sent_at with no real handoff witness (suppressed resend) must not close the bell.
      mockTables.estimates = [{ id: EST, customer_id: null, customer_phone: '+19415550199', sent_at: AFTER_BELL }];
      expect((await reasonFor(leadNote())).reason).toBeNull();
      // Pre-bell delivery alone does not close it.
      mockTables.estimates = [{ id: EST, customer_id: null, customer_phone: '+19415550199', sent_at: BEFORE_BELL, handed_off_at: BEFORE_BELL }];
      expect((await reasonFor(leadNote())).reason).toBeNull();
      // Originally sent before the bell, then re-delivered or accepted after the bell -> closes.
      mockTables.estimates = [{ id: EST, customer_id: null, customer_phone: '+19415550199', sent_at: BEFORE_BELL, handed_off_at: AFTER_BELL }];
      expect((await reasonFor(leadNote())).reason).toBe('Estimate was sent');
      mockTables.estimates = [{ id: EST, customer_id: null, customer_phone: '+19415550199', sent_at: BEFORE_BELL, accept_witness_at: AFTER_BELL }];
      expect((await reasonFor(leadNote())).reason).toBe('Estimate was sent');
      // Two open leads sharing the same phone: phone-only unowned estimate must NOT close either.
      mockTables.leads = [
        lead({ id: LEAD, phone: '+19415550199', estimate_id: null, customer_id: null, status: 'new' }),
        lead({ id: uid(88), phone: '+19415550199', estimate_id: null, customer_id: null, status: 'new' }),
      ];
      mockTables.estimates = [{ id: EST, customer_id: null, customer_phone: '+19415550199', sent_at: BEFORE_BELL, handed_off_at: AFTER_BELL }];
      expect((await reasonFor(leadNote())).reason).toBeNull();
      // Inactive/closed/spam/converted leads on the same phone do NOT block a valid match for the open lead.
      mockTables.leads = [
        lead({ id: LEAD, phone: '+19415550199', estimate_id: null, customer_id: null, status: 'new' }),
        lead({ id: uid(89), phone: '+19415550199', estimate_id: null, customer_id: null, status: 'spam' }),
        lead({ id: uid(90), phone: '+19415550199', estimate_id: null, customer_id: null, status: 'cancelled' }),
        lead({ id: uid(91), phone: '+19415550199', estimate_id: null, customer_id: null, status: 'new', converted_at: BEFORE_BELL }),
      ];
      expect((await reasonFor(leadNote())).reason).toBe('Estimate was sent');
    });

    test('a quote handed off after the call started closes it, even one handed off BEFORE the bell was written; the witness is asked from the call start', async () => {
      const row = callBell();
      mockTables[callTable] = [callRow()];
      expect(await reasonFor(row)).toEqual({ cls: 'call_quote_sent', reason: null });
      mockTables.estimates = [{ id: uid(533), customer_id: CUST }];
      const witness = jest.spyOn(require('../services/call-commitments'), 'handedOffWithin');
      try {
        expect((await reasonFor(row)).reason).toBe('Estimate was sent');
        // Asked from the call's start (11:50Z), never the bell's created_at (12:00Z), for the call's customer.
        expect(witness.mock.calls.map(([, after]) => after.toISOString())).toEqual([CALL_START.toISOString()]);
        expect(JSON.stringify(witnessQueries().pop().calls)).toContain(CUST);
      } finally {
        witness.mockRestore();
      }
    });

    test('when the call customer has a phone on file, call-quote close checks unlinked phone-matched estimates only when the phone uniquely identifies that customer', async () => {
      const row = callBell();
      mockTables[callTable] = [callRow()];
      mockTables.customers = [{ id: CUST, phone: '+19415550199' }];
      mockTables.estimates = [{ id: uid(534), customer_id: null, customer_phone: '+19415550199' }];
      const traceWhere = (q) => {
        const seen = [];
        const rec = {
          where: (...a) => { seen.push(['where', ...a]); if (typeof a[0] === 'function') a[0].call(rec); return rec; },
          whereRaw: (...a) => { seen.push(['whereRaw', ...a]); return rec; },
          orWhereRaw: (...a) => { seen.push(['orWhereRaw', ...a]); return rec; },
        };
        for (const [m, ...a] of q.calls) {
          seen.push([m, ...a]);
          if (m === 'where' && typeof a[0] === 'function') a[0].call(rec);
        }
        return JSON.stringify(seen);
      };
      const lastMovedOnEstimateQuery = () => asked('estimates').filter((q) => q.calls.some(([m]) => m === 'where')).pop();
      const commitments = require('../services/call-commitments');
      const ownedSpy = jest.spyOn(commitments, 'whereEstimateCustomerOwnership');
      try {
        expect((await reasonFor(row)).reason).toBe('Estimate was sent');
        const uniqueQuerySql = traceWhere(lastMovedOnEstimateQuery());
        expect(uniqueQuerySql).toContain(CUST);
        expect(uniqueQuerySql).toContain('9415550199');
        expect(uniqueQuerySql).toContain("estimate_data ->> 'lead_id'");

        // Two customers sharing the same phone: fall back to explicit ownership only (never phone-only).
        ownedSpy.mockClear();
        mockTables.customers = [
          { id: CUST, phone: '+19415550199' },
          { id: uid(97), phone: '+19415550199' },
        ];
        await reasonFor(row);
        const sharedQuerySql = traceWhere(lastMovedOnEstimateQuery());
        expect(ownedSpy).toHaveBeenCalledWith(expect.anything(), CUST);
        expect(sharedQuerySql).not.toContain('9415550199');
      } finally {
        ownedSpy.mockRestore();
      }
    });

    test('a visit booked after the call started closes it; one booked before the call, or for another customer, does not; a closed read stays open', async () => {
      const row = callBell();
      mockTables[callTable] = [callRow()];
      mockTables.scheduled_services = [{ customer_id: CUST, latest_created_at: BEFORE_CALL }, { customer_id: uid(99), latest_created_at: BETWEEN }];
      expect((await reasonFor(row)).reason).toBeNull();
      mockTables.scheduled_services = [{ customer_id: CUST, latest_created_at: BETWEEN }];
      expect((await reasonFor(row)).reason).toBe('A visit was booked');
      // The predicate is the new-lead rule's: live and top-level.
      expect(JSON.stringify(asked('scheduled_services').pop().calls)).toContain('recurring_parent_id');
    });

    test('the subject is the call\'s customer and the lead\'s customer; a deleted lead, no call row, or nobody to judge leaves the bell open', async () => {
      const OTHER = uid(98);
      const withLead = callBell({ leadId: LEAD });
      mockTables.scheduled_services = [{ customer_id: OTHER, latest_created_at: BETWEEN }];
      // No call row: nothing to measure from, whatever else exists.
      mockTables.estimates = [{ id: uid(533), customer_id: CUST }];
      mockTables.leads = [lead({ customer_id: OTHER })];
      expect((await reasonFor(withLead)).reason).toBeNull();
      // The call has no customer, the lead does: the lead's customer is judged.
      mockTables[callTable] = [callRow({ customer_id: null })];
      expect((await reasonFor(withLead)).reason).toBe('A visit was booked');
      // A deleted lead is not a subject.
      mockTables.leads = [lead({ customer_id: OTHER, deleted_at: AFTER_BELL })];
      expect((await reasonFor(withLead)).reason).toBeNull();
      // No customer and no lead: not judged, and no estimate is asked about.
      mockQueries = [];
      expect((await reasonFor(callBell())).reason).toBeNull();
      expect(witnessQueries()).toEqual([]);
    });

    test('the lead the call is stamped with (metadata lead_id or relay_lead_id) is a subject when the call and the bell have no customer or lead; a deleted, unknown or customer-less stamped lead adds nothing; so does a lead that carries the call\'s sid only when it is live and has a customer', async () => {
      const OTHER = uid(98);
      const LINKED = uid(77);
      const linkedLead = (over = {}) => lead({ id: LINKED, customer_id: OTHER, ...over });
      mockTables.scheduled_services = [{ customer_id: OTHER, latest_created_at: BETWEEN }];
      // The bell is an estimator bell: it links to the estimate and names no lead.
      const bellOnly = callBell();
      mockTables[callTable] = [callRow({ customer_id: null, linked_lead_id: LINKED })];
      mockTables.leads = [linkedLead()];
      expect((await reasonFor(bellOnly)).reason).toBe('A visit was booked');
      // A quote handed off to the stamped lead's customer is asked about for that customer, from the call's start.
      mockTables.scheduled_services = [];
      mockTables.estimates = [{ id: uid(533), customer_id: OTHER }];
      mockQueries = [];
      const witness = jest.spyOn(require('../services/call-commitments'), 'handedOffWithin');
      try {
        expect((await reasonFor(bellOnly)).reason).toBe('Estimate was sent');
        expect(witness.mock.calls.map(([, after]) => after.toISOString())).toEqual([CALL_START.toISOString()]);
        expect(JSON.stringify(witnessQueries().pop().calls)).toContain(OTHER);
      } finally {
        witness.mockRestore();
      }
      // The relay stamp key is read the same way as lead_id: the loader selects both from the call's metadata.
      expect(JSON.stringify(asked(callTable)[0].calls)).toContain('relay_lead_id');
      // The stamped leads are read in one query for the whole batch, not one per bell.
      mockQueries = [];
      await loadSubjects([callBell(), callBell({ estimateId: null }), callBell({ estimateId: uid(5) })]);
      expect(asked('leads').filter((q) => JSON.stringify(q.calls).includes(LINKED))).toHaveLength(1);
      // A deleted stamped lead, an unknown one, and one with no customer add no subject: no verdict, bell open.
      mockTables.scheduled_services = [{ customer_id: OTHER, latest_created_at: BETWEEN }];
      mockTables.leads = [linkedLead({ deleted_at: AFTER_BELL })];
      expect((await reasonFor(bellOnly)).reason).toBeNull();
      mockTables.leads = [linkedLead({ id: uid(76) })];
      expect((await reasonFor(bellOnly)).reason).toBeNull();
      mockTables.leads = [linkedLead({ customer_id: null })];
      expect((await reasonFor(bellOnly)).reason).toBeNull();
      // A lead that carries the call's sid (no stamp on the call) is a subject too; a deleted one is not. One read per batch.
      mockTables[callTable] = [callRow({ customer_id: null })];
      mockTables.leads = [linkedLead({ twilio_call_sid: SID })];
      mockQueries = [];
      expect((await reasonFor(bellOnly)).reason).toBe('A visit was booked');
      mockQueries = [];
      await loadSubjects([callBell(), callBell({ estimateId: null }), callBell({ estimateId: uid(5) })]);
      expect(asked('leads').filter((q) => JSON.stringify(q.calls).includes('twilio_call_sid'))).toHaveLength(1);
      mockTables.leads = [linkedLead({ twilio_call_sid: SID, deleted_at: AFTER_BELL })];
      expect((await reasonFor(bellOnly)).reason).toBeNull();
      mockTables.leads = [linkedLead({ twilio_call_sid: SID, customer_id: null })];
      expect((await reasonFor(bellOnly)).reason).toBeNull();
      mockTables.leads = [linkedLead({ twilio_call_sid: 'CA-other' })];
      expect((await reasonFor(bellOnly)).reason).toBeNull();
      // Two live leads on one sid: the sid adds no customer (the shared resolver's rule), so the bell stays open.
      mockTables.leads = [linkedLead({ twilio_call_sid: SID }), linkedLead({ id: uid(78), twilio_call_sid: SID })];
      expect((await reasonFor(bellOnly)).reason).toBeNull();
      // ...but the call's own stamped lead still counts beside an ambiguous sid.
      mockTables[callTable] = [callRow({ customer_id: null, linked_lead_id: LINKED })];
      mockTables.leads = [linkedLead({ twilio_call_sid: SID }), linkedLead({ id: uid(78), customer_id: uid(97), twilio_call_sid: SID })];
      expect((await reasonFor(bellOnly)).reason).toBe('A visit was booked');
      mockTables[callTable] = [callRow({ customer_id: null })];
      // A stamp that is not a uuid is ignored, not sent to the database.
      mockTables[callTable] = [callRow({ customer_id: null, linked_lead_id: 'not-a-uuid' })];
      mockTables.leads = [linkedLead()];
      mockQueries = [];
      expect((await reasonFor(bellOnly)).reason).toBeNull();
      expect(asked('leads').filter((q) => JSON.stringify(q.calls).includes('not-a-uuid'))).toEqual([]);
    });

    test('the call row is read once for a batch, by sid, from the call start helper; a read that fails is no verdict and leaves the bell open', async () => {
      mockTables[callTable] = [callRow()];
      mockTables.estimates = [{ id: uid(533), customer_id: CUST }];
      await loadSubjects([callBell(), callBell({ estimateId: null }), leadNote()]);
      expect(asked(callTable)).toHaveLength(1);
      expect(JSON.stringify(asked(callTable)[0].calls)).toContain(SID);
      mockFailTable = callTable;
      const data = await loadSubjects([callBell()]);
      expect(subjectFor(callBell(), data, TODAY)).toMatchObject({ callQuoteReason: null, callQuoteUnknown: true });
      expect(judge(classify(callBell()), subjectFor(callBell(), data, TODAY))).toEqual({ reason: null });
    });
  });

  test('customer-contact categories and money-owed alerts with another emitter\'s metadata are never in the table, whatever their metadata says', () => {
    const lookalike = { customerId: CUST, invoiceId: INV, scheduled_service_id: VISIT, alertKind: 'diverged', seriesMoveId: 'm', estimateId: EST, payload: { leadId: LEAD } };
    for (const category of ['inbound_sms', 'inbound_email', 'missed_call', 'voicemail_callback', 'review', 'payment', 'payment_failed', 'refund', 'dispute', 'system']) {
      for (const dedupeKey of [null, 'unpriced-series:x', 'stale-visit:x', 'prepay-coverage:x', 'accepted-schedule:x', 'first_application_sibling_divergence:x']) {
        expect(classify(note({ category, metadata: { ...lookalike, ...(dedupeKey ? { dedupeKey } : {}) } }))).toBeNull();
      }
    }
    // Same categories the classes use, but another emitter's dedupe key.
    expect(classify(note({ category: 'billing', metadata: { dedupeKey: 'payment-failed:x', alertKind: 'diverged' } }))).toBeNull();
    expect(classify(note({ category: 'alert', metadata: { dedupeKey: 'sms-commitment-customer:x' } }))).toBeNull();
  });
});

describe('runAdminAlertRelevanceSweep', () => {
  // Reads of the visits table, in order: 1 = the batch, 2 = the fresh read
  // before the write, 3 = the final judgement after it. The hook runs before
  // the read it counts, so a change made on read N is seen by read N.
  const onVisitRead = (fn) => {
    let reads = 0;
    mockHooks['scheduled_services as ss'] = () => { reads += 1; fn(reads); };
  };

  test('retires every open matching row whose subject moved on (a row someone only READ is still open work); stamps the reason and touches nothing else', async () => {
    mockTables['scheduled_services as ss'] = [visit({ status: 'completed' }), visit({ id: OPEN_VISIT, status: 'on_site' })];
    mockTables.leads = [lead({ deleted_at: AFTER_BELL })];
    const staleMeta = { dedupeKey: `stale-visit:${uid(501)}`, dedupeVersion: 'fp::g2', autoCleared: false, recurrenceGeneration: 2, scheduled_service_id: VISIT, customer_id: CUST };
    const stale = note({ id: uid(501), category: 'alert', metadata: staleMeta });
    const leadRow = { ...leadNote(), id: uid(502) };
    const leadBefore = JSON.parse(leadRow.metadata);
    const alreadyRead = { ...staleNote(uid(503)), read_at: new Date('2026-09-27T13:00:00Z') };
    const stillOpen = staleNote(uid(504), { scheduled_service_id: OPEN_VISIT });
    const contact = note({ id: uid(505), category: 'inbound_sms', metadata: { customerId: CUST } });
    mockTables.notifications = [stale, leadRow, alreadyRead, stillOpen, contact];

    const result = await runAdminAlertRelevanceSweep({ now: NOW });
    expect(result).toEqual({ skipped: false, scanned: 5, retired: 3, byClass: { stale_visit: 2, new_lead: 1 }, rearmed: 0 });
    // A retire is DONE: it leaves the bell, with its reason as the resolution; an unread row is read at the done instant.
    expect(stale).toMatchObject({ read_at: NOW, done_at: NOW, done_by: 'relevance', resolution: 'Visit is no longer in progress' });
    // Pure read + retired marker: every emitter-owned key survives as it was,
    // dedupe key included.
    expect(JSON.parse(stale.metadata)).toEqual({ ...staleMeta, retired: { by: 'alert-relevance', reason: 'Visit is no longer in progress', at: NOW.toISOString() } });
    expect(leadRow).toMatchObject({ read_at: NOW, done_at: NOW, done_by: 'relevance' });
    expect(JSON.parse(leadRow.metadata)).toEqual({ ...leadBefore, retired: { by: 'alert-relevance', reason: 'Lead was deleted', at: NOW.toISOString() } });
    // Read is not done: the person's read is retired too, and their own read_at stands.
    expect(alreadyRead).toMatchObject({ read_at: new Date('2026-09-27T13:00:00Z'), done_at: NOW, done_by: 'relevance', resolution: 'Visit is no longer in progress' });
    expect(JSON.parse(alreadyRead.metadata).retired).toMatchObject({ by: 'alert-relevance', at: NOW.toISOString() });
    for (const untouched of [stillOpen, contact]) {
      expect([untouched.read_at, untouched.done_at ?? null]).toEqual([null, null]);
      expect(JSON.parse(untouched.metadata).retired).toBeUndefined();
    }
  });

  test('the candidate query is open (done_at IS NULL, never read_at), not already retired, admin and bell-visible, with no age cut-off (a refreshed bell keeps its first created_at)', async () => {
    mockTables.notifications = [];
    await runAdminAlertRelevanceSweep({ now: NOW });
    // The retire pass's query (the re-arm pass reads stamped rows first).
    const q = mockQueries.find((x) => x.table === 'notifications' && x.calls.some(([m, sql]) => m === 'whereRaw' && sql === "metadata->'retired' IS NULL"));
    expect(q.calls).toEqual(expect.arrayContaining([['where', { recipient_type: 'admin' }], ['whereRaw', "metadata->'retired' IS NULL", []]]));
    // Read is not done: a row someone opened is still open work.
    expect(q.calls).not.toContainEqual(['whereNull', 'read_at']);
    // Which classes read the Activity list is a nested condition: admin-alert-relevance-db.test.js covers it.
    // created_at is read (a new lead is judged by what came after it), never filtered on.
    expect(JSON.stringify(q.calls.filter(([m]) => m !== 'select'))).not.toContain('created_at');
  });

  test('an unread bell first raised months ago (then re-rung by a refresh) is still judged and retired', async () => {
    mockTables['scheduled_services as ss'] = [visit({ status: 'completed' })];
    const old = { ...staleNote(uid(540)), created_at: new Date('2026-06-01T12:00:00Z') };
    mockTables.notifications = [old];
    expect(await runAdminAlertRelevanceSweep({ now: NOW })).toMatchObject({ scanned: 1, retired: 1 });
    expect(old).toMatchObject({ read_at: NOW, done_at: NOW });
  });

  test('the retirement is judged on a fresh read: a visit that reopens after the batch read keeps the stale-visit alert ringing', async () => {
    mockTables['scheduled_services as ss'] = [visit({ status: 'completed' })];
    const row = staleNote(uid(550));
    mockTables.notifications = [row];
    onVisitRead((n) => { if (n === 2) mockTables['scheduled_services as ss'][0].status = 'on_site'; });
    expect(await runAdminAlertRelevanceSweep({ now: NOW })).toMatchObject({ scanned: 1, retired: 0 });
    expect([row.read_at, row.done_at ?? null]).toEqual([null, null]);
    expect(JSON.parse(row.metadata).retired).toBeUndefined();
  });

  test('a change that lands between the write and the final judgement puts the bell back exactly as it was', async () => {
    mockTables['scheduled_services as ss'] = [visit({ status: 'completed' })];
    const row = staleNote(uid(551));
    const before = JSON.parse(row.metadata);
    mockTables.notifications = [row];
    onVisitRead((n) => { if (n === 3) mockTables['scheduled_services as ss'][0].status = 'on_site'; });
    expect(await runAdminAlertRelevanceSweep({ now: NOW })).toMatchObject({ scanned: 1, retired: 0 });
    expect([row.read_at, row.done_at, row.done_by, row.resolution]).toEqual([null, null, null, null]);
    expect(JSON.parse(row.metadata)).toEqual(before);
  });

  test('a check after the write that fails is no verdict: the bell is put back exactly as it was', async () => {
    mockTables['scheduled_services as ss'] = [visit({ status: 'completed' })];
    const row = staleNote(uid(552));
    const before = JSON.parse(row.metadata);
    mockTables.notifications = [row];
    onVisitRead((n) => { if (n === 3) throw new Error('connection reset'); });
    expect(await runAdminAlertRelevanceSweep({ now: NOW })).toMatchObject({ scanned: 1, retired: 0 });
    expect([row.read_at, row.done_at, row.done_by, row.resolution]).toEqual([null, null, null, null]);
    expect(JSON.parse(row.metadata)).toEqual(before);
  });

  test('the put-back also holds for a lead restored in that window', async () => {
    mockTables.leads = [lead({ deleted_at: AFTER_BELL })];
    const row = leadNote();
    const before = JSON.parse(row.metadata);
    mockTables.notifications = [row];
    let leadReads = 0;
    // The lead is restored between the retire write and the final judgement.
    mockHooks.leads = () => { leadReads += 1; if (leadReads === 3) mockTables.leads[0].deleted_at = null; };
    expect(await runAdminAlertRelevanceSweep({ now: NOW })).toMatchObject({ scanned: 1, retired: 0 });
    expect([row.read_at, row.done_at, row.done_by, row.resolution]).toEqual([null, null, null, null]);
    expect(JSON.parse(row.metadata)).toEqual(before);
  });

  test('the retire writes an explicit millisecond done_at (never NOW(), whose microseconds a read-back would lose) and the put-back matches it exactly', async () => {
    mockTables['scheduled_services as ss'] = [visit({ status: 'completed' })];
    const row = staleNote(uid(557));
    mockTables.notifications = [row];
    const retireWrites = [];
    onVisitRead((n) => {
      if (n === 3) { retireWrites.push([row.done_at, row.read_at]); mockTables['scheduled_services as ss'][0].status = 'on_site'; }
    });
    await runAdminAlertRelevanceSweep({ now: NOW });
    expect(retireWrites[0][0]).toBeInstanceOf(Date);
    expect(retireWrites[0][0]).not.toBe('NOW');
    expect(retireWrites[0]).toEqual([NOW, NOW]);
    // Put back by an exact done_at match: open again, and unread because the read was this module's own.
    expect([row.done_at, row.done_by, row.read_at]).toEqual([null, null, null]);
  });

  test('a person who reopens the bell in that window keeps it: nothing is put back over it, and the sweep never retires it again', async () => {
    mockTables['scheduled_services as ss'] = [visit({ status: 'completed' })];
    const row = staleNote(uid(552));
    mockTables.notifications = [row];
    onVisitRead((n) => {
      if (n === 3) {
        mockTables['scheduled_services as ss'][0].status = 'on_site';
        Object.assign(row, { done_at: null, done_by: null, resolution: null }); // their reopen
      }
    });
    await runAdminAlertRelevanceSweep({ now: NOW });
    // Their reopen is theirs: the fence (done_at = our stamp) no longer matches, so the row is left exactly as they made it.
    expect([row.done_at, row.read_at]).toEqual([null, NOW]);
    expect(JSON.parse(row.metadata).retired).toMatchObject({ by: 'alert-relevance' });
    // …and the stamp survives the reopen, so a later sweep does not close it behind their back.
    mockTables['scheduled_services as ss'][0].status = 'completed';
    expect(await runAdminAlertRelevanceSweep({ now: NOW })).toMatchObject({ scanned: 0, retired: 0 });
    expect(row.done_at ?? null).toBeNull();
  });

  test('a person who reads the bell in that window keeps their read: the put-back reopens it but never un-reads it', async () => {
    mockTables['scheduled_services as ss'] = [visit({ status: 'completed' })];
    const row = staleNote(uid(558));
    mockTables.notifications = [row];
    const theirRead = new Date('2026-09-27T13:00:00Z');
    row.read_at = theirRead; // read before the sweep got to it
    onVisitRead((n) => { if (n === 3) mockTables['scheduled_services as ss'][0].status = 'on_site'; });
    await runAdminAlertRelevanceSweep({ now: NOW });
    expect([row.done_at, row.done_by]).toEqual([null, null]);
    expect(row.read_at).toBe(theirRead);
  });

  test('no row locks anywhere: the sweep never takes FOR SHARE / FOR UPDATE (invoice settlement takes the visit FOR UPDATE NOWAIT)', async () => {
    mockTables['scheduled_services as ss'] = [visit({ status: 'completed' })];
    mockTables.leads = [lead({ deleted_at: AFTER_BELL })];
    mockTables.notifications = [staleNote(uid(553)), { ...leadNote(), id: uid(554) }];
    expect(await runAdminAlertRelevanceSweep({ now: NOW })).toMatchObject({ retired: 2 });
    expect(mockQueries.some((q) => q.calls.some(([m]) => m === 'forShare' || m === 'forUpdate'))).toBe(false);
  });

  test('a row a refresh rewrote after the batch read is left for the next sweep', async () => {
    mockTables['scheduled_services as ss'] = [visit({ status: 'completed' })];
    const row = staleNote(uid(560));
    mockTables.notifications = [row];
    onVisitRead((n) => {
      if (n === 1) mockTables.notifications[0] = { ...row, metadata: JSON.stringify({ ...JSON.parse(row.metadata), dedupeVersion: 'refreshed' }) };
    });
    expect(await runAdminAlertRelevanceSweep({ now: NOW })).toMatchObject({ scanned: 1, retired: 0 });
    expect([mockTables.notifications[0].read_at, mockTables.notifications[0].done_at ?? null]).toEqual([null, null]);
  });

  test('switch off: no reads, no writes, nothing retired', async () => {
    process.env.ADMIN_ALERT_RELEVANCE = 'off';
    mockTables['scheduled_services as ss'] = [visit({ status: 'completed' })];
    mockTables.notifications = [staleNote(uid(510))];
    expect(await runAdminAlertRelevanceSweep({ now: NOW })).toEqual({ skipped: true, reason: 'switch_off' });
    expect(db).not.toHaveBeenCalled();
    expect(mockTables.notifications[0].read_at).toBeNull();
  });

  test('a row a person READS mid-sweep is still retired (read is not done) and keeps their read_at', async () => {
    mockTables['scheduled_services as ss'] = [visit({ status: 'completed' })];
    const row = staleNote(uid(520));
    mockTables.notifications = [row];
    const readAt = new Date('2026-09-28T15:59:00Z');
    onVisitRead((n) => { if (n === 1) row.read_at = readAt; });
    const result = await runAdminAlertRelevanceSweep({ now: NOW });
    expect(result).toMatchObject({ scanned: 1, retired: 1, byClass: { stale_visit: 1 } });
    expect(row).toMatchObject({ read_at: readAt, done_at: NOW, done_by: 'relevance' });
    expect(JSON.parse(row.metadata).retired).toMatchObject({ by: 'alert-relevance', at: NOW.toISOString() });
  });

  test('a row a person marks DONE whose subject moved on is taken over (done_by relevance, no Reopen), not retired: their done, resolution and read stand', async () => {
    mockTables['scheduled_services as ss'] = [visit({ status: 'completed' })];
    const row = staleNote(uid(521));
    mockTables.notifications = [row];
    const doneAt = new Date('2026-09-28T15:59:00Z');
    onVisitRead((n) => { if (n === 1) Object.assign(row, { done_at: doneAt, done_by: '7', resolution: 'Handled by phone', read_at: doneAt }); });
    const result = await runAdminAlertRelevanceSweep({ now: NOW });
    expect(result).toMatchObject({ scanned: 1, retired: 0, byClass: {} });
    expect(row).toMatchObject({ done_at: doneAt, done_by: 'relevance', resolution: 'Handled by phone', read_at: doneAt });
    expect(JSON.parse(row.metadata).retired).toBeUndefined();
  });

  test('pages through more unread rows than one page and keeps every read per-page batched', async () => {
    mockTables['scheduled_services as ss'] = [visit({ status: 'completed' })];
    mockTables.notifications = Array.from({ length: 205 }, (_v, i) => staleNote(uid(1000 + i)));
    const result = await runAdminAlertRelevanceSweep({ now: NOW });
    expect(result).toMatchObject({ scanned: 205, retired: 205 });
    expect(mockTables.notifications.every((r) => r.read_at instanceof Date && r.done_at instanceof Date)).toBe(true);
    // The batched first pass reads visits once per page; each retirement then
    // judges its row on a fresh read before the write and once after it.
    expect(mockQueries.filter((q) => q.table === 'scheduled_services as ss')).toHaveLength(2 + 205 * 2);
  });

  test('one unreadable row is skipped, not fatal', async () => {
    mockTables['scheduled_services as ss'] = [visit({ status: 'completed' })];
    const good = staleNote(uid(530));
    const odd = { ...note({ category: 'alert' }), id: uid(529), metadata: { dedupeKey: 'stale-visit:odd', scheduled_service_id: {} } };
    mockTables.notifications = [odd, good];
    const result = await runAdminAlertRelevanceSweep({ now: NOW });
    expect(result.retired).toBe(1);
    expect(good).toMatchObject({ read_at: NOW, done_at: NOW });
  });

  test('a refresh that rewrote the bell between the fresh read and the write keeps it ringing: the retire lands only on the version it judged', async () => {
    mockTables['scheduled_services as ss'] = [visit({ status: 'completed' }), visit({ id: OPEN_VISIT, status: 'on_site' })];
    const row = staleNote(uid(570));
    mockTables.notifications = [row];
    const refreshed = { ...JSON.parse(row.metadata), scheduled_service_id: OPEN_VISIT, dedupeVersion: 'refreshed' };
    // During the fresh verdict's own visit read (the 2nd), the emitter's
    // refresh rewrites the same row onto a visit that is still open.
    onVisitRead((n) => { if (n === 2) row.metadata = JSON.stringify(refreshed); });
    expect(await runAdminAlertRelevanceSweep({ now: NOW })).toMatchObject({ scanned: 1, retired: 0 });
    expect([row.read_at, row.done_at ?? null]).toEqual([null, null]);
    expect(JSON.parse(row.metadata)).toEqual(refreshed);
  });

  test('a quiet refresh after the write is judged as it stands: the final verdict reads the bell again and puts it back when the new content has not moved on', async () => {
    mockTables['scheduled_services as ss'] = [visit({ status: 'completed' })];
    const row = staleNote(uid(571));
    mockTables.notifications = [row];
    const refreshed = { ...JSON.parse(row.metadata), scheduled_service_id: OPEN_VISIT, dedupeVersion: 'refreshed' };
    let reads = 0;
    // 1st read: the fresh read before the write. 2nd: the read after it — a
    // quiet refresh (done_at untouched, the stamp merged in) lands just before,
    // onto a visit that is still open.
    mockHooks['notifications:first'] = () => {
      reads += 1;
      if (reads === 2) {
        row.metadata = JSON.stringify({ ...refreshed, retired: JSON.parse(row.metadata).retired });
        mockTables['scheduled_services as ss'].push(visit({ id: OPEN_VISIT, status: 'on_site' }));
      }
    };
    expect(await runAdminAlertRelevanceSweep({ now: NOW })).toMatchObject({ scanned: 1, retired: 0 });
    expect([row.read_at, row.done_at, row.done_by]).toEqual([null, null, null]);
    expect(JSON.parse(row.metadata)).toEqual(refreshed);
  });
});

describe('re-arm: a retirement holds only while its rule does', () => {
  const AT = '2026-09-27T16:00:00.123Z';
  const READ_AT = new Date(AT);
  const retiredStamp = (reason, at = AT) => ({ retired: { by: 'alert-relevance', reason, at } });
  // As the sweep writes it: the stamp's `at` is the done_at (and, on an unread row, the read_at) it stored.
  const swept = (row, reason, at = AT) => {
    row.read_at = new Date(at);
    row.done_at = new Date(at);
    row.done_by = 'relevance';
    row.resolution = reason;
    row.metadata = JSON.stringify({ ...JSON.parse(row.metadata), ...retiredStamp(reason, at) });
    return row;
  };

  test('a last-name suggestion is retired by the sweep once the name is saved, and put back (unread) if the name is blanked again', async () => {
    const bell = () => note({ category: 'customer', link: `/admin/customers?customerId=${CUST}`, metadata: { dedupeKey: `call-last-name-suggestion:${CUST}`, customerId: CUST } });
    const row = bell();
    mockTables.customers = [{ id: CUST, first_name: 'Pat', last_name: 'Sample' }];
    mockTables.notifications = [row];
    expect(await runAdminAlertRelevanceSweep({ now: NOW })).toMatchObject({ scanned: 1, retired: 1, byClass: { call_last_name_suggestion: 1 } });
    expect(row).toMatchObject({ done_at: NOW, done_by: 'relevance', resolution: 'Last name was saved' });
    expect(JSON.parse(row.metadata).retired).toEqual({ by: 'alert-relevance', reason: 'Last name was saved', at: NOW.toISOString() });
    // The office blanks the name again inside the window: the bell comes back.
    mockTables.customers[0].last_name = '';
    expect(await runAdminAlertRelevanceSweep({ now: NOW })).toMatchObject({ rearmed: 1, retired: 0 });
    expect([row.read_at, row.done_at, row.done_by, row.resolution]).toEqual([null, null, null, null]);
    expect(JSON.parse(row.metadata).retired).toBeUndefined();
  });

  test('a bounced-email alert is retired by the sweep once the address is replaced, and put back if the bounced address comes back', async () => {
    const row = note({ category: 'ops_digest', link: '/admin/customers', metadata: {
      opsKey: 'email-bounce-rescue', kind: 'ACT', doneWhen: 'bounced_email_replaced', bouncedEmail: 'm.sample@example.net', customerId: CUST, ownerField: 'email',
    } });
    mockTables.customers = [{ id: CUST, email: 'msample@example.net' }];
    mockTables.notification_prefs = [];
    mockTables.notifications = [row];
    expect(await runAdminAlertRelevanceSweep({ now: NOW })).toMatchObject({ scanned: 1, retired: 1, byClass: { email_bounce_fix: 1 } });
    expect(row).toMatchObject({ done_at: NOW, done_by: 'relevance', resolution: 'Email on file was changed' });
    mockTables.customers[0].email = 'm.sample@example.net';
    expect(await runAdminAlertRelevanceSweep({ now: NOW })).toMatchObject({ rearmed: 1, retired: 0 });
    expect([row.read_at, row.done_at, row.done_by, row.resolution]).toEqual([null, null, null, null]);
  });

  test('an estimator call bell is retired once the quote is handed off, and put back (unread) if the witness is gone; a failed read does not put it back', async () => {
    const SID = 'CA00000000000000000000000000000002';
    const row = note({ category: 'lead', link: `/admin/estimates?estimateId=${EST}`, metadata: { callSid: SID, estimator_engine: true, quote_promised: true, estimateId: EST, promise: true } });
    mockTables['call_log as cl'] = [{ twilio_call_sid: SID, customer_id: CUST, started_at: new Date('2026-09-27T11:50:00Z') }];
    mockTables.estimates = [{ id: uid(533), customer_id: CUST }];
    mockTables.notifications = [row];
    expect(await runAdminAlertRelevanceSweep({ now: NOW })).toMatchObject({ scanned: 1, retired: 1, byClass: { call_quote_sent: 1 } });
    expect(row).toMatchObject({ done_at: NOW, done_by: 'relevance', resolution: 'Estimate was sent' });
    // The call table cannot be read this run: no verdict, so the retirement stands.
    mockFailTable = 'call_log as cl';
    expect(await runAdminAlertRelevanceSweep({ now: NOW })).toMatchObject({ rearmed: 0, retired: 0 });
    expect(row.done_by).toBe('relevance');
    mockFailTable = null;
    // The witness is gone (the estimate no longer counts): the rule stops holding and the bell comes back.
    mockTables.estimates = [];
    expect(await runAdminAlertRelevanceSweep({ now: NOW })).toMatchObject({ rearmed: 1, retired: 0 });
    expect([row.read_at, row.done_at, row.done_by, row.resolution]).toEqual([null, null, null, null]);
    expect(JSON.parse(row.metadata).retired).toBeUndefined();
  });

  test('a promise-chaser retirement is final: the promise reopened later does not put the bell back (its emitter\'s own close is final too)', async () => {
    const P = uid(720);
    mockTables.call_commitments = [{ id: P, status: 'open', human_state: null }];
    const chaser = swept(note({ category: 'missed_call', metadata: { triggerKey: 'promise_chaser', dedupeKey: `promise_chaser:${P}:0:2026-09-27`, payload: { commitmentId: P } } }), 'The promise was closed');
    mockTables.notifications = [chaser];
    expect(await runAdminAlertRelevanceSweep({ now: NOW })).toMatchObject({ rearmed: 0, retired: 0 });
    expect([chaser.done_by, chaser.resolution]).toEqual(['relevance', 'The promise was closed']);
  });

  test('a repeat-form retirement is final: never put back beside the fresh row the lead\'s next form rings', async () => {
    mockTables.leads = [lead()];
    const bell = swept(note({ category: 'lead', link: `/admin/leads?lead=${LEAD}`, metadata: { dedupeKey: `lead-repeat-form:${CUST}`, customerId: CUST, leadId: LEAD } }), 'Lead was contacted');
    mockTables.notifications = [bell];
    expect(await runAdminAlertRelevanceSweep({ now: NOW })).toMatchObject({ rearmed: 0, retired: 0 });
    expect([bell.done_by, bell.resolution]).toEqual(['relevance', 'Lead was contacted']);
  });

  test('a retired bell whose subject is relevant again is unread again with the stamp gone; one still moved on stays retired', async () => {
    mockTables['scheduled_services as ss'] = [visit({ status: 'on_site' }), visit({ id: OPEN_VISIT, status: 'completed' })];
    mockTables.leads = [lead({ status: 'new' })];
    const reopened = swept(staleNote(uid(700)), 'Visit is no longer in progress');
    const stillClosed = swept(staleNote(uid(701), { scheduled_service_id: OPEN_VISIT }), 'Visit is no longer in progress');
    // A lead whose booking was cancelled: nothing raises a new-lead event again.
    const bookingCancelled = swept(leadNote(), 'A visit was booked');
    mockTables.notifications = [reopened, stillClosed, bookingCancelled];
    expect(await runAdminAlertRelevanceSweep({ now: NOW })).toMatchObject({ rearmed: 2, retired: 0 });
    for (const back of [reopened, bookingCancelled]) {
      expect([back.read_at, back.done_at, back.done_by, back.resolution]).toEqual([null, null, null, null]);
      expect(JSON.parse(back.metadata).retired).toBeUndefined();
    }
    expect([stillClosed.read_at, stillClosed.done_at, stillClosed.done_by]).toEqual([READ_AT, READ_AT, 'relevance']);
    expect(JSON.parse(stillClosed.metadata).retired).toMatchObject({ by: 'alert-relevance', at: AT });
  });

  test('a retirement older than the window is final; a human dismissal or another module\'s stamp is never re-armed', async () => {
    mockTables['scheduled_services as ss'] = [visit({ status: 'on_site' })];
    const final = swept(staleNote(uid(710)), 'Visit is no longer in progress', '2026-09-13T15:59:59.000Z');
    const human = { ...staleNote(uid(711)), read_at: READ_AT };
    const other = { ...staleNote(uid(712), { retired: { by: 'someone-else', at: AT } }), read_at: READ_AT };
    mockTables.notifications = [final, human, other];
    expect(await runAdminAlertRelevanceSweep({ now: NOW })).toMatchObject({ rearmed: 0 });
    expect([final.read_at, final.done_at]).toEqual([new Date('2026-09-13T15:59:59.000Z'), new Date('2026-09-13T15:59:59.000Z')]);
    for (const row of [human, other]) expect(row.read_at).toEqual(READ_AT);
  });

  test('the put-back lands only on the version read: a row rewritten or closed again by a person meanwhile is left alone', async () => {
    mockTables['scheduled_services as ss'] = [visit({ status: 'on_site' })];
    const rewritten = swept(staleNote(uid(720)), 'Visit is no longer in progress');
    const reread = swept(staleNote(uid(721)), 'Visit is no longer in progress');
    const THEIR_DONE = new Date('2026-09-28T15:00:00Z');
    mockTables.notifications = [rewritten, reread];
    // New row versions land between the page read and the write (the page
    // holds the versions it read, as Postgres would).
    mockHooks['scheduled_services as ss'] = () => {
      mockTables.notifications = mockTables.notifications.map((r) => {
        if (r.id === rewritten.id) return { ...r, metadata: JSON.stringify({ ...JSON.parse(r.metadata), note: 'refreshed' }) };
        // A person reopened it and closed it again by hand: a done of their own.
        if (r.id === reread.id) return { ...r, done_at: THEIR_DONE, done_by: '7', resolution: 'Handled', read_at: THEIR_DONE };
        return r;
      });
    };
    expect(await runAdminAlertRelevanceSweep({ now: NOW })).toMatchObject({ rearmed: 0 });
    const live = (id) => mockTables.notifications.find((r) => r.id === id);
    expect([live(rewritten.id).read_at, live(rewritten.id).done_at]).toEqual([READ_AT, READ_AT]);
    expect(live(reread.id)).toMatchObject({ read_at: THEIR_DONE, done_at: THEIR_DONE, done_by: '7', resolution: 'Handled' });
    // …and on every later run: the stamp still names this module's done, which is no longer the row's.
    mockHooks['scheduled_services as ss'] = null;
    expect(await runAdminAlertRelevanceSweep({ now: NOW })).toMatchObject({ rearmed: 1 });
    expect(live(reread.id)).toMatchObject({ read_at: THEIR_DONE, done_at: THEIR_DONE, done_by: '7' });
    expect([live(rewritten.id).read_at, live(rewritten.id).done_at]).toEqual([null, null]);
  });

  test('a person who read the retired bell keeps their read through the put-back; the row is open again', async () => {
    mockTables['scheduled_services as ss'] = [visit({ status: 'on_site' })];
    const THEIR_READ = new Date('2026-09-28T15:00:00Z');
    const row = swept(staleNote(uid(722)), 'Visit is no longer in progress');
    row.read_at = THEIR_READ; // read after the retire: the row's read is no longer the module's own
    // …and one a person had already read BEFORE the retire (the retire kept their read_at, not the stamp's).
    const earlier = swept(staleNote(uid(723)), 'Visit is no longer in progress');
    earlier.read_at = new Date('2026-09-27T13:00:00Z');
    mockTables.notifications = [row, earlier];
    expect(await runAdminAlertRelevanceSweep({ now: NOW })).toMatchObject({ rearmed: 2 });
    expect([row.done_at, row.done_by, row.resolution]).toEqual([null, null, null]);
    expect(row.read_at).toBe(THEIR_READ);
    expect([earlier.done_at, earlier.done_by]).toEqual([null, null]);
    expect(earlier.read_at).toEqual(new Date('2026-09-27T13:00:00Z'));
    expect(JSON.parse(row.metadata).retired).toBeUndefined();
  });

  test('a backlog past the page cap is walked across runs: the next run resumes where the last one stopped', async () => {
    mockTables['scheduled_services as ss'] = [visit({ status: 'completed' }), visit({ id: OPEN_VISIT, status: 'on_site' })];
    // 50 pages of 200 retired rows still moved on, then one relevant again.
    const backlog = Array.from({ length: 50 * 200 }, (_, i) => swept(staleNote(uid(10000 + i)), 'Visit is no longer in progress'));
    const last = swept(staleNote(uid(30000), { scheduled_service_id: OPEN_VISIT }), 'Visit is no longer in progress');
    mockTables.notifications = [...backlog, last];
    expect(await runAdminAlertRelevanceSweep({ now: NOW })).toMatchObject({ rearmed: 0 });
    expect([last.read_at, last.done_at]).toEqual([READ_AT, READ_AT]);
    expect(await runAdminAlertRelevanceSweep({ now: NOW })).toMatchObject({ rearmed: 1 });
    expect([last.read_at, last.done_at]).toEqual([null, null]);
  });

  test('a retire whose put-back failed is judged again by the next run: kept while still moved on, put back once relevant', async () => {
    mockTables['scheduled_services as ss'] = [visit({ status: 'completed' })];
    const row = swept(staleNote(uid(730)), 'Visit is no longer in progress');
    mockTables.notifications = [row];
    expect(await runAdminAlertRelevanceSweep({ now: NOW })).toMatchObject({ rearmed: 0 });
    expect([row.read_at, row.done_at]).toEqual([READ_AT, READ_AT]);
    mockTables['scheduled_services as ss'][0].status = 'on_site';
    expect(await runAdminAlertRelevanceSweep({ now: NOW })).toMatchObject({ rearmed: 1 });
    expect([row.read_at, row.done_at]).toEqual([null, null]);
  });
});

test('the last-name suggestion prefix here is the emitter\'s own (the two files each hold the constant)', () => {
  const emitter = jest.requireActual('../services/call-last-name-lookup').SUGGESTION_KEY_PREFIX;
  const src = require('fs').readFileSync(require.resolve('../services/admin-alert-relevance'), 'utf8');
  expect(emitter).toBe('call-last-name-suggestion:');
  expect(src).toContain(`const SUGGESTION_KEY_PREFIX = '${emitter}';`);
});

// ---- customer-contact classes -------------------------------------
describe('customer-contact classes', () => {
  const T0 = new Date('2026-09-27T12:00:00Z');
  const at = (minutes) => new Date(T0.getTime() + minutes * 60 * 1000);
  const SID = 'SM0000000000000000000000000000aa01';
  const CALL = uid(41);
  const EMAIL = uid(42);

  const smsThread = (over = {}) => note({ category: 'inbound_sms', link: `/admin/communications?thread=${CUST}&message=${SID}`,
    metadata: { triggerKey: 'sms_reply', dedupeKey: `sms-thread:${CUST}`, payload: { twilioSid: SID, threadId: CUST } }, ...over });
  const smsUnknown = () => note({ category: 'inbound_sms', link: `/admin/communications?message=${SID}`,
    metadata: { triggerKey: 'sms_reply', dedupeKey: `sms-reply:${SID}`, payload: { twilioSid: SID, threadId: null } } });
  // A number with no customer record texting a website line (new_lead, no lead record): the row names its text.
  const trackingText = (over = {}) => note({ category: 'new_lead', link: `/admin/communications?message=${SID}`,
    metadata: { triggerKey: 'new_lead', dedupeKey: 'sms-tracking-thread:0123456789abcdef0123456789abcdef', payload: { twilioSid: SID, name: 'Unknown sender', phone: '***0101' } }, ...over });
  const voicemail = () => note({ category: 'voicemail_callback', metadata: { triggerKey: 'customer_voicemail_callback', payload: { callLogId: CALL, customerId: CUST, phone: '+15555550101' } } });
  const missed = () => note({ category: 'missed_call', metadata: { triggerKey: 'customer_missed_call', payload: { callLogId: CALL, customerId: CUST, phone: '+15555550101' } } });
  const email = () => note({ category: 'inbound_email', metadata: { triggerKey: 'customer_email_received', payload: { emailId: EMAIL, customerId: CUST } } });
  // A bundle as the witnesses module hands it back; every witness absent unless a test sets it.
  const bundle = (over = {}) => ({ anchor: T0, pending: null, textAt: null, backAt: null, inAt: null, visitAt: null, quote: false, replyAt: null, ...over });
  const verdictFor = async (row, bundleOver = null) => {
    mockBundles = new Map(bundleOver ? [[String(row.id), bundle(bundleOver)]] : []);
    const cls = classify(row);
    const data = await loadSubjects([row]);
    return { cls: cls?.key ?? null, ...judge(cls, subjectFor(row, data, TODAY)) };
  };

  // Owner 2026-12-27: a text that only promises keeps the alert open until it is done.
  describe('our text only promised something', () => {
    const { waitsOnPromise } = require('../services/admin-alert-open-promises');
    afterEach(() => { mockOpenPromises = new Map(); });
    const promised = (row, promise) => { mockOpenPromises = new Map([[String(row.id), promise]]); };

    test('an answered text waits for the calendar, and closes once the promise is done', async () => {
      const row = smsThread();
      expect((await verdictFor(row, { pending: false, textAt: at(10) })).reason).toBeTruthy();
      promised(row, { calendarAt: at(10) });
      expect((await verdictFor(row, { pending: false, textAt: at(10) })).reason ?? null).toBeNull();
    });

    test('a call-back ask still clears on any contact (owner 2026-12-26)', async () => {
      const row = voicemail();
      promised(row, { calendarAt: at(10) });
      expect((await verdictFor(row, { textAt: at(10) })).reason).toBeTruthy();
    });

    test('an urgent caller reached is reached, whatever else we still owe them', () => {
      const cls = { key: 'relay_hot_lead', contactRule: () => 'Called back' };
      expect(judge(cls, { openPromise: { quoteAt: at(10) } }).reason).toBe('Called back');
      expect(judge({ ...cls, key: 'inbound_sms' }, { openPromise: { quoteAt: at(10) } }).reason).toBeNull();
    });

    test('a later promise never reopens an earlier close, and an unread text holds only an open alert', () => {
      expect(waitsOnPromise({ quoteAt: at(10) })).toBe(true);
      expect(waitsOnPromise({ calendarAt: at(10) }, at(20))).toBe(true);
      expect(waitsOnPromise({ calendarAt: at(30) }, at(20))).toBe(false);
      expect(waitsOnPromise({ unreadAt: at(10) }, at(20))).toBe(false);
      expect(waitsOnPromise({ unreadAt: at(10) })).toBe(true);
    });
  });

  test('the classes match by the emitter\'s trigger (a missed-call bell has no class here: missed-call-bell.js owns it; the promise chaser keeps its own)', () => {
    const rows = { sms: smsThread(), voicemail: voicemail(), email: email(), tracking: trackingText() };
    expect(Object.fromEntries(Object.entries(rows).map(([k, row]) => [k, classify(row)?.key])))
      .toEqual({ sms: 'inbound_sms', voicemail: 'voicemail_callback', email: 'inbound_email', tracking: 'tracking_text' });
    // A tracking-line row from before one-row-per-sender (no dedupe key) is the same class; a lead's own bell keeps
    // the new_lead class, and a new_lead row that names no text and no lead has none.
    expect(classify(trackingText({ metadata: { triggerKey: 'new_lead', payload: { twilioSid: SID } } })).key).toBe('tracking_text');
    expect(classify(leadNote()).key).toBe('new_lead');
    expect(classify(note({ category: 'new_lead', link: '/admin/leads', metadata: { triggerKey: 'new_lead', payload: { name: 'Unknown prospect' } } }))).toBeNull();
    for (const other of [
      missed(),
      note({ category: 'missed_call', metadata: { triggerKey: 'repeat_caller', payload: { callLogId: CALL } } }),
      note({ category: 'missed_call', metadata: { triggerKey: 'relay_unbooked_call', payload: { callLogId: CALL } } }),
      note({ category: 'inbound_sms', metadata: { payload: { twilioSid: SID } } }),
      note({ category: 'inbound_email', metadata: { triggerKey: 'something_else' } }),
      note({ category: 'review', metadata: { triggerKey: 'sms_reply' } }),
    ]) expect(classify(other)).toBeNull();
    // The promise chaser keeps its own class and owner.
    expect(classify(note({ category: 'missed_call', metadata: { triggerKey: 'promise_chaser', dedupeKey: 'promise_chaser:p:d' } })).key).toBe('promise_chaser');
  });

  test('the emitter\'s thread-bell key prefix is the one this module reads', () => {
    const source = require('fs').readFileSync(require.resolve('../services/sms-reply-alert-delivery'), 'utf8');
    expect(source).toContain('const threadBellKey = (customerId) => `sms-thread:${customerId}`;');
    expect(classify(smsThread()).key).toBe('inbound_sms');
  });

  test('the loader gets each row\'s own references (a known sender\'s text sid and customer, a call, an email, a lead\'s phone), never an unknown sender\'s text', async () => {
    const rows = [smsThread(), smsUnknown(), voicemail(), email(), { ...leadNote(), id: uid(77) }, trackingText()];
    mockTables.leads = [lead({ phone: '+15555550102' })];
    await loadSubjects(rows);
    const items = mockLoadContactBundles.mock.calls[0][0];
    expect(items.map((i) => [i.kind, i.refs])).toEqual([
      ['sms', { sid: SID, customerId: CUST }],
      ['voice', { callLogId: CALL, customerId: CUST, phone: '+15555550101', holdCallLogId: null }],
      ['email', { emailId: EMAIL, customerId: CUST }],
      ['lead', { customerId: CUST, phone: '+15555550102' }],
      // A tracking-line text: its text names the sender (no customer on file).
      ['sms', { sid: SID, customerId: null }],
    ]);
    // A bad id parses to null, never throws.
    mockLoadContactBundles.mockClear();
    await loadSubjects([note({ category: 'voicemail_callback', metadata: { triggerKey: 'customer_voicemail_callback', payload: { callLogId: 'nope', customerId: 'nope' } } })]);
    expect(mockLoadContactBundles.mock.calls[0][0][0].refs).toMatchObject({ callLogId: null, customerId: null });
  });

  // GATE_CALL_HOLD (call-hold.js raiseVoicemailAlert): the star-key hold sent the caller to voicemail.
  test('a hold voicemail bell (call-hold-voicemail:<CallSid>) is its own voice class, read by the caller\'s number from the bell\'s time, and closes like a voicemail callback', async () => {
    const holdVoicemail = (over = {}) => note({ category: 'voicemail_callback', link: `/admin/communications#tab=calls&call=${CALL}`,
      metadata: { dedupeKey: 'call-hold-voicemail:CA0123456789abcdef0123456789abcdef', doneWhen: 'caller_reached', callLogId: CALL, reason: 'timeout',
        payload: { customerId: CUST, phone: '+15555550101' }, ...over } });
    expect(classify(holdVoicemail()).key).toBe('hold_voicemail');
    // The emitter's voicemail bell keeps its own class, and a voicemail bell with neither marker has none.
    expect(classify(voicemail()).key).toBe('voicemail_callback');
    expect(classify(note({ category: 'voicemail_callback', metadata: { dedupeKey: 'something-else:1' } }))).toBeNull();
    mockBundles = new Map();
    await loadSubjects([holdVoicemail()]);
    // No anchor call id reaches the witnesses: the bell's own time is the anchor (the held call was answered by a
    // person). The call rides as holdCallLogId, read only for the Voicemail tab's Mark done / Reopen stamps.
    expect(mockLoadContactBundles.mock.calls.at(-1)[0].map((i) => [i.kind, i.refs]))
      .toEqual([['voice', { callLogId: null, customerId: CUST, phone: '+15555550101', holdCallLogId: CALL }]]);
    expect((await verdictFor(holdVoicemail(), { backAt: at(10) })).reason).toBe('A person called back');
    expect((await verdictFor(holdVoicemail(), { inAt: at(10) })).reason).toBe('A person answered their call');
    expect((await verdictFor(holdVoicemail(), { textAt: at(10) })).reason).toBe('Answered by text');
    // Contact from before the bell, or nothing at all, leaves it open.
    expect((await verdictFor(holdVoicemail(), { backAt: at(-10), inAt: at(-10) })).reason).toBeNull();
    expect((await verdictFor(holdVoicemail(), {})).reason).toBeNull();
  });

  test('a "called back, we still owe" bell closes on a person\'s contact or the visit moving after it, never on a booking or an estimate alone (owner 2026-12-27)', async () => {
    const chaser = (over = {}) => note({ category: 'missed_call', metadata: { triggerKey: 'promise_chaser', dedupeKey: 'promise_chaser:p:0:2026-12-27', payload: { callLogId: CALL, customerId: CUST, phone: '+15555550101' }, ...over } });
    mockBundles = new Map();
    await loadSubjects([chaser()]);
    expect(mockLoadContactBundles.mock.calls.at(-1)[0].map((i) => [i.kind, i.refs])).toEqual([['customer', { customerId: CUST, phone: '+15555550101', visitMoves: true }]]);
    expect((await verdictFor(chaser(), { backAt: at(10) })).reason).toBe('A person called back');
    expect((await verdictFor(chaser(), { inAt: at(10) })).reason).toBe('A person answered their call');
    expect((await verdictFor(chaser(), { textAt: at(10) })).reason).toBe('Answered by text');
    expect((await verdictFor(chaser(), { replyAt: at(10) })).reason).toBe('Answered by email');
    expect(await verdictFor(chaser(), { visitMovedAt: at(10) })).toMatchObject({ reason: "The customer's visit went ahead after the call", undo: true });
    expect((await verdictFor(chaser(), { textAt: at(-10), visitMovedAt: at(-10), visitAt: at(10), quote: true })).reason).toBeNull();
    // Put back by a person: only contact after that closes it again.
    expect((await verdictFor(chaser({ keptOpenAt: at(20) }), { visitMovedAt: at(10), textAt: at(10) })).reason).toBeNull();
  });

  test('a complaint-call bell (call-complaint:<call id>) is its own contact-only class, read by its customer id, and closes only on a person reaching that customer after the bell', async () => {
    const complaint = (over = {}) => note({ category: 'customer', link: `/admin/communications#tab=calls&call=${CALL}`,
      metadata: { dedupeKey: `call-complaint:${CALL}`, doneWhen: 'complaint_answered', customerId: CUST, callLogId: CALL, source: 'call_complaint', ...over } });
    expect(classify(complaint()).key).toBe('call_complaint');
    // Another bell in the same category keeps no class here.
    expect(classify(note({ category: 'customer', metadata: { dedupeKey: 'something-else:1', customerId: CUST } }))).toBeNull();
    mockBundles = new Map();
    await loadSubjects([complaint()]);
    expect(mockLoadContactBundles.mock.calls.at(-1)[0].map((i) => [i.kind, i.refs])).toEqual([['customer', { customerId: CUST }]]);
    // A bell with no customer id is not judged.
    mockLoadContactBundles.mockClear();
    await loadSubjects([complaint({ customerId: null })]);
    expect(mockLoadContactBundles).not.toHaveBeenCalled();
    expect((await verdictFor(complaint(), { backAt: at(10) })).reason).toBe('A person called back');
    expect((await verdictFor(complaint(), { inAt: at(10) })).reason).toBe('A person answered their call');
    expect((await verdictFor(complaint(), { textAt: at(10) })).reason).toBe('Answered by text');
    expect((await verdictFor(complaint(), { replyAt: at(10) })).reason).toBe('Answered by email');
    // Contact from before the bell, a booked visit and a sent quote alone, or nothing at all, leave it open.
    expect((await verdictFor(complaint(), { backAt: at(-10), textAt: at(-10) })).reason).toBeNull();
    expect((await verdictFor(complaint(), { visitAt: at(10), quote: true })).reason).toBeNull();
    expect((await verdictFor(complaint(), {})).reason).toBeNull();
  });

  describe('rules', () => {

    test('a text: closed once the Messages reader no longer counts the conversation, with the witness named; still pending, an unidentified text or a failed read stay', async () => {
      expect((await verdictFor(smsThread(), { pending: true })).reason).toBeNull();
      expect((await verdictFor(smsThread(), { pending: null })).reason).toBeNull();
      expect((await verdictFor(smsThread())).reason).toBeNull();
      expect((await verdictFor(smsThread(), { pending: false, textAt: at(10) })).reason).toBe('Answered by text');
      expect((await verdictFor(smsThread(), { pending: false, backAt: at(10) })).reason).toBe('Answered by a call');
      expect((await verdictFor(smsThread(), { pending: false, inAt: at(10) })).reason).toBe('Answered by a call');
      // A courtesy text, or one the assistant answered: the reader says nothing is waiting and no person witness is named.
      expect((await verdictFor(smsThread(), { pending: false })).reason).toBe('Answered, or no reply needed');
      // A shared phone: the reader's verdict is not used, only this customer's own evidence.
      expect((await verdictFor(smsThread(), { shared: true, pending: false })).reason).toBeNull();
      expect((await verdictFor(smsThread(), { shared: true, pending: true, textAt: at(10) })).reason).toBe('Answered by text');
      expect((await verdictFor(smsThread(), { shared: true, pending: false, backAt: at(10) })).reason).toBe('Answered by a call');
      expect((await verdictFor(smsThread(), { shared: true, pending: false, textAt: at(-10), backAt: at(-10) })).reason).toBeNull();
      // A person's text or call from BEFORE the text never names the answer.
      expect((await verdictFor(smsThread(), { pending: false, textAt: at(-30), backAt: at(-30) })).reason).toBe('Answered, or no reply needed');
      // An unknown sender's text bell is never judged (no references, so no bundle), whatever was sent to the number.
      expect((await verdictFor(smsUnknown(), { pending: false, textAt: at(5) })).reason).toBeNull();
      // A tracking-line text from a number with no customer record is judged by the same rule (owner 2026-11-04, "D").
      expect((await verdictFor(trackingText(), { pending: true })).reason).toBeNull();
      expect((await verdictFor(trackingText())).reason).toBeNull();
      expect((await verdictFor(trackingText(), { pending: false, textAt: at(10) })).reason).toBe('Answered by text');
      expect((await verdictFor(trackingText(), { pending: false, backAt: at(10) })).reason).toBe('Answered by a call');
      expect((await verdictFor(trackingText(), { pending: false })).reason).toBe('Answered, or no reply needed');
      expect((await verdictFor(trackingText(), { shared: true, pending: false })).reason).toBeNull();
      // A text to a location or Google profile line rings the same row (owner 2026-11-04): the
      // line only changes the payload's source, so it is the same class and closes by the same rule once answered.
      const officeText = () => trackingText({ metadata: { triggerKey: 'new_lead', dedupeKey: 'sms-tracking-thread:0123456789abcdef0123456789abcdef',
        payload: { twilioSid: SID, name: null, phone: '+12025550101', source: 'the Parrish (Pest) line', message: 'Do you treat for ants?' } } });
      expect(classify(officeText()).key).toBe('tracking_text');
      expect((await verdictFor(officeText(), { pending: true })).reason).toBeNull();
      expect((await verdictFor(officeText(), { pending: false, textAt: at(10) })).reason).toBe('Answered by text');
      expect((await verdictFor(officeText(), { pending: false, backAt: at(10) })).reason).toBe('Answered by a call');
    });

    test.each([['voicemail', voicemail]])('a %s: a person\'s call back, a call in a person answered, a person\'s text, a booked visit or a quote after the call closes it; nothing, or only earlier contact, keeps it', async (_name, make) => {
      expect((await verdictFor(make(), {})).reason).toBeNull();
      expect((await verdictFor(make())).reason).toBeNull();
      expect((await verdictFor(make(), { backAt: at(20) })).reason).toBe('A person called back');
      expect((await verdictFor(make(), { inAt: at(20) })).reason).toBe('A person answered their call');
      expect((await verdictFor(make(), { textAt: at(20) })).reason).toBe('Answered by text');
      expect((await verdictFor(make(), { visitAt: at(20) })).reason).toBe('A visit was booked');
      expect((await verdictFor(make(), { quote: true })).reason).toBe('Estimate was sent');
      // Every witness from before the call (or at the same instant) is ignored.
      expect((await verdictFor(make(), { backAt: at(-5), inAt: at(-5), textAt: at(-5), visitAt: at(-5), replyAt: at(-5) })).reason).toBeNull();
      expect((await verdictFor(make(), { backAt: T0, textAt: T0 })).reason).toBeNull();
      // The call back outranks the weaker witnesses.
      expect((await verdictFor(make(), { backAt: at(20), textAt: at(10), visitAt: at(5) })).reason).toBe('A person called back');
    });

    test('an email: a person\'s reply in its thread, else the same witnesses as a call; an earlier reply or none keeps it', async () => {
      expect((await verdictFor(email(), {})).reason).toBeNull();
      expect((await verdictFor(email(), { replyAt: at(30) })).reason).toBe('Answered by email');
      expect((await verdictFor(email(), { replyAt: at(-30) })).reason).toBeNull();
      expect((await verdictFor(email(), { textAt: at(30) })).reason).toBe('Answered by text');
      expect((await verdictFor(email(), { backAt: at(30), replyAt: at(40) })).reason).toBe('Answered by email');
      expect((await verdictFor(email(), { visitAt: at(30) })).reason).toBe('A visit was booked');
      expect((await verdictFor(email(), { quote: true })).reason).toBe('Estimate was sent');
    });

    test('a new lead: "Lead was contacted" by a person\'s text or call back after the bell; its own reasons stay too', async () => {
      const row = { ...leadNote(), id: uid(78) };
      mockTables.leads = [lead()];
      expect(await verdictFor(row, { anchor: T0 })).toMatchObject({ cls: 'new_lead', reason: null });
      expect((await verdictFor(row, { textAt: at(20) })).reason).toBe('Lead was contacted');
      expect((await verdictFor(row, { backAt: at(20) })).reason).toBe('Lead was contacted');
      expect((await verdictFor(row, { textAt: at(-20), backAt: at(-20) })).reason).toBeNull();
      mockTables.leads = [lead({ deleted_at: AFTER_BELL })];
      expect((await verdictFor(row)).reason).toBe('Lead was deleted');
      // A lead row that is gone is unknown, never contacted.
      mockTables.leads = [];
      expect((await verdictFor(row, { textAt: at(20) })).reason).toBeNull();
    });
  });

  describe('the sweep', () => {
    const answered = (row, over = {}) => mockBundles.set(String(row.id), bundle({ pending: false, textAt: at(10), ...over }));
    const NOW_AFTER = new Date('2026-09-28T16:00:00Z');

    test('closes the row with the reason as its resolution (done_by relevance, retired stamp), only the rows whose witnesses say so', async () => {
      const open = smsThread();
      const waiting = voicemail();
      const mail = email();
      mockTables.notifications = [open, waiting, mail];
      answered(open, { textAt: null, backAt: at(10) });
      mockBundles.set(String(waiting.id), bundle());
      mockBundles.set(String(mail.id), bundle({ visitAt: at(10) }));
      const result = await runAdminAlertRelevanceSweep({ now: NOW_AFTER });
      expect(result).toEqual({ skipped: false, scanned: 3, retired: 2, byClass: { inbound_sms: 1, inbound_email: 1 }, rearmed: 0 });
      expect(open).toMatchObject({ read_at: NOW_AFTER, done_at: NOW_AFTER, done_by: 'relevance', resolution: 'Answered by a call' });
      expect(JSON.parse(open.metadata).retired).toEqual({ by: 'alert-relevance', reason: 'Answered by a call', at: NOW_AFTER.toISOString(), undo: true });
      expect(mail).toMatchObject({ done_by: 'relevance', resolution: 'A visit was booked' });
      expect(waiting.done_at ?? null).toBeNull();
    });

    test('the retire is judged on a fresh read — a text that arrives between the batch read and the write keeps the bell', async () => {
      const row = smsThread();
      mockTables.notifications = [row];
      let reads = 0;
      mockBundles = () => {
        reads += 1;
        // Read 1 = the batch, 2 = the fresh read before the write: the sender texted again by then.
        return new Map([[String(row.id), bundle({ pending: reads >= 2, textAt: at(10) })]]);
      };
      const result = await runAdminAlertRelevanceSweep({ now: NOW_AFTER });
      expect(result).toMatchObject({ retired: 0 });
      expect(row.done_at ?? null).toBeNull();
      expect(reads).toBe(2);
    });

    test('witnesses that fail to load are no verdict — nothing is closed, and a retire already written is put back', async () => {
      const row = smsThread();
      mockTables.notifications = [row];
      mockBundles = () => { throw new Error('witness query failed'); };
      expect(await runAdminAlertRelevanceSweep({ now: NOW_AFTER })).toMatchObject({ scanned: 1, retired: 0 });
      expect(row.done_at ?? null).toBeNull();
      // Batch and fresh reads fine, the final check fails: the bell goes back exactly as it was.
      let reads = 0;
      mockBundles = () => {
        reads += 1;
        if (reads >= 3) throw new Error('witness query failed');
        return new Map([[String(row.id), bundle({ pending: false, textAt: at(10) })]]);
      };
      expect(await runAdminAlertRelevanceSweep({ now: NOW_AFTER })).toMatchObject({ retired: 0 });
      expect(row.done_at ?? null).toBeNull();
      expect(row.read_at ?? null).toBeNull();
      expect(JSON.parse(row.metadata).retired).toBeUndefined();
    });

    test('a person\'s own Done on a text that was answered is taken over (done_by relevance); the kill switch stops it all', async () => {
      const doneAt = new Date('2026-09-27T14:00:00Z');
      const row = { ...smsThread(), read_at: doneAt, done_at: doneAt, done_by: '7', resolution: 'Handled' };
      mockTables.notifications = [row];
      answered(row);
      await runAdminAlertRelevanceSweep({ now: NOW_AFTER });
      expect(row).toMatchObject({ done_by: 'relevance', resolution: 'Handled' });
      expect(row.done_at).toEqual(doneAt);
      process.env.ADMIN_ALERT_RELEVANCE = 'off';
      mockLoadContactBundles.mockClear();
      expect(await runAdminAlertRelevanceSweep({ now: NOW_AFTER })).toEqual({ skipped: true, reason: 'switch_off' });
      expect(mockLoadContactBundles).not.toHaveBeenCalled();
    });
  });

  describe('re-arm', () => {
    const AT = '2026-09-27T16:00:00.123Z';
    const closed = (row, reason) => {
      row.read_at = new Date(AT);
      row.done_at = new Date(AT);
      row.done_by = 'relevance';
      row.resolution = reason;
      row.metadata = JSON.stringify({ ...JSON.parse(row.metadata), retired: { by: 'alert-relevance', reason, at: AT } });
      return row;
    };
    const NOW_AFTER = new Date('2026-09-28T16:00:00Z');

    test('an unknown sender\'s text bell is never judged: never closed whatever the witnesses say, and a close this class once wrote on one is put back (nothing holds it)', async () => {
      const unknown = closed(smsUnknown(), 'Answered by text');
      const open = smsUnknown();
      open.id = uid(900);
      mockTables.notifications = [unknown, open];
      mockBundles = new Map([[String(unknown.id), bundle({ pending: true })], [String(open.id), bundle({ pending: false, textAt: at(10) })]]);
      const result = await runAdminAlertRelevanceSweep({ now: NOW_AFTER });
      expect(result).toMatchObject({ rearmed: 1, retired: 0 });
      expect(unknown.done_at ?? null).toBeNull();
      expect(open.done_at ?? null).toBeNull();
    });

    test('a call bell whose visit was cancelled again is put back; a failed witness load leaves every closed row as it is', async () => {
      const row = closed(voicemail(), 'A visit was booked');
      mockTables.notifications = [row];
      mockBundles = new Map([[String(row.id), bundle({ visitAt: at(20) })]]);
      expect((await runAdminAlertRelevanceSweep({ now: NOW_AFTER })).rearmed).toBe(0);
      expect(row.done_by).toBe('relevance');
      mockBundles = () => { throw new Error('witness query failed'); };
      expect((await runAdminAlertRelevanceSweep({ now: NOW_AFTER })).rearmed).toBe(0);
      expect(row.done_by).toBe('relevance');
      mockBundles = new Map([[String(row.id), bundle()]]);
      expect((await runAdminAlertRelevanceSweep({ now: NOW_AFTER })).rearmed).toBe(1);
      expect(row.done_at ?? null).toBeNull();
    });

  });

  // ---- own gates (owner 2026-10-29, "Stuck Alert Fixes" F3 and F5) ---------------------------
  describe('own gates', () => {
    const VISIT_RESOLUTION = "The customer's visit went ahead after the call";
    const NOW_AFTER = new Date('2026-09-28T16:00:00Z');
    // The Leads bell the four lead emitters raise (metadata.leadId + the link's ?lead=, doneWhen lead_contacted).
    const leadAlert = (over = {}) => note({
      category: 'lead', link: `/admin/leads?lead=${LEAD}`,
      metadata: { dedupeKey: `sms-lead:${LEAD}`, doneWhen: 'lead_contacted', leadId: LEAD, source: 'sms_lead_extraction', ...over },
    });
    const judged = async (row, bundleOver = null, opts = {}) => {
      mockBundles = new Map(bundleOver ? [[String(row.id), bundle(bundleOver)]] : []);
      const cls = classify(row, opts);
      if (!cls) return { cls: null, reason: null };
      const data = await loadSubjects([row]);
      return { cls: cls.key, ...judge(cls, subjectFor(row, data, TODAY)) };
    };
    const closedRow = (row, reason) => {
      const stampAt = '2026-09-27T16:00:00.123Z';
      row.read_at = new Date(stampAt);
      row.done_at = new Date(stampAt);
      row.done_by = 'relevance';
      row.resolution = reason;
      row.metadata = JSON.stringify({ ...JSON.parse(row.metadata), retired: { by: 'alert-relevance', reason, at: stampAt } });
      return row;
    };

    describe('voicemail: the visit went ahead', () => {
      const ran = { visitMovedAt: at(30) };

      test('it closes with the missed-call lane\'s wording', async () => {
        expect(await judged(voicemail(), ran)).toMatchObject({ cls: 'voicemail_callback', reason: VISIT_RESOLUTION });
        expect(VISIT_RESOLUTION).toBe(require('../services/missed-call-bell').VISIT_UNDERWAY_RESOLUTION);
      });

      test('it applies only when no contact witness does, and only after the call (a visit before it, or no visit, closes nothing)', async () => {
        for (const [over, reason] of [
          [{ backAt: at(20), visitMovedAt: at(30) }, 'A person called back'],
          [{ inAt: at(20), visitMovedAt: at(30) }, 'A person answered their call'],
          [{ textAt: at(20), visitMovedAt: at(30) }, 'Answered by text'],
          [{ visitAt: at(20), visitMovedAt: at(30) }, 'A visit was booked'],
          [{ quote: true, visitMovedAt: at(30) }, 'Estimate was sent'],
          [{ visitMovedAt: at(30) }, VISIT_RESOLUTION],
          [{ visitMovedAt: at(-5) }, null],
          [{ visitMovedAt: T0 }, null],
          [{ visitMovedAt: null }, null],
        ]) expect((await judged(voicemail(), over)).reason).toBe(reason);
      });

      test('an email bell never gets it', async () => {
        expect(await judged(email(), ran)).toMatchObject({ cls: 'inbound_email', reason: null });
      });

      test('the sweep closes with the wording; the re-arm pass puts the bell back when the witness stops saying the visit ran', async () => {
        const row = voicemail();
        mockTables.notifications = [row];
        mockBundles = new Map([[String(row.id), bundle(ran)]]);
        expect(await runAdminAlertRelevanceSweep({ now: NOW_AFTER })).toMatchObject({ retired: 1, byClass: { voicemail_callback: 1 } });
        expect(row).toMatchObject({ done_by: 'relevance', resolution: VISIT_RESOLUTION });
        mockBundles = new Map([[String(row.id), bundle()]]);
        expect(await runAdminAlertRelevanceSweep({ now: NOW_AFTER })).toMatchObject({ rearmed: 1 });
        expect(row.done_at ?? null).toBeNull();
        expect(JSON.parse(row.metadata).retired).toBeUndefined();
      });
    });

    describe('a text: a staff action answers it', () => {
      const booked = { staffActionAt: at(10), staffActionKind: 'visit' };
      const paid = { staffActionAt: at(10), staffActionKind: 'payment' };

      test('a visit a person booked or a payment a person recorded closes a pending text, with the action named', async () => {
        expect(await judged(smsThread(), { pending: true, ...booked })).toMatchObject({ cls: 'inbound_sms', reason: 'A visit was booked' });
        expect(await judged(smsThread(), { pending: true, ...paid })).toMatchObject({ reason: 'A payment was recorded' });
      });

      test('nothing before the text counts, and no action keeps a pending text; a text with no customer-id action stays', async () => {
        expect((await judged(smsThread(), { pending: true, staffActionAt: at(-5), staffActionKind: 'visit' })).reason).toBeNull();
        expect((await judged(smsThread(), { pending: true, staffActionAt: T0, staffActionKind: 'visit' })).reason).toBeNull();
        expect((await judged(smsThread(), { pending: true, staffActionAt: null, staffActionKind: null })).reason).toBeNull();
        expect((await judged(smsThread(), { pending: true, staffActionAt: at(10), staffActionKind: 'unknown' })).reason).toBeNull();
      });

      test('a shared phone: the customer-id action closes it; with none it stays, and a text or call still comes first', async () => {
        expect((await judged(smsThread(), { shared: true, pending: false })).reason).toBeNull();
        expect((await judged(smsThread(), { shared: true, pending: true, ...booked })).reason).toBe('A visit was booked');
        expect((await judged(smsThread(), { shared: true, pending: false, ...paid })).reason).toBe('A payment was recorded');
        expect((await judged(smsThread(), { shared: true, pending: false, textAt: at(5), ...booked })).reason).toBe('Answered by text');
        expect((await judged(smsThread(), { shared: true, pending: false, backAt: at(5), ...booked })).reason).toBe('Answered by a call');
      });

      test('the plain fallback: a text or call comes first, the action next, the plain words last', async () => {
        expect((await judged(smsThread(), { pending: false, textAt: at(5), ...booked })).reason).toBe('Answered by text');
        expect((await judged(smsThread(), { pending: false, inAt: at(5), ...booked })).reason).toBe('Answered by a call');
        expect((await judged(smsThread(), { pending: false, ...booked })).reason).toBe('A visit was booked');
        expect((await judged(smsThread(), { pending: false, ...paid })).reason).toBe('A payment was recorded');
        expect((await judged(smsThread(), { pending: false })).reason).toBe('Answered, or no reply needed');
      });

      test('the sweep closes with the wording; the re-arm pass puts the bell back when the action stops holding', async () => {
        const row = smsThread();
        mockTables.notifications = [row];
        mockBundles = new Map([[String(row.id), bundle({ pending: true, ...booked })]]);
        expect(await runAdminAlertRelevanceSweep({ now: NOW_AFTER })).toMatchObject({ retired: 1, byClass: { inbound_sms: 1 } });
        expect(row).toMatchObject({ done_by: 'relevance', resolution: 'A visit was booked' });
        mockBundles = new Map([[String(row.id), bundle({ pending: true })]]);
        expect(await runAdminAlertRelevanceSweep({ now: NOW_AFTER })).toMatchObject({ rearmed: 1 });
        expect(row.done_at ?? null).toBeNull();
      });
    });

    describe('lead_contacted Leads bells', () => {
      beforeEach(() => { mockTables.leads = [lead()]; });

      test('the class matches only doneWhen lead_contacted with a lead id', () => {
        const row = leadAlert();
        expect(classify(row).key).toBe('lead_contacted');
        // The lead id may sit in metadata.leadId or the link's ?lead=; the other four emitters differ only by key.
        expect(classify(leadAlert({ leadId: undefined })).key).toBe('lead_contacted');
        expect(classify(note({ category: 'lead', metadata: { doneWhen: 'lead_contacted', leadId: LEAD } })).key).toBe('lead_contacted');
        for (const key of ['lead-call-text-followup:r1', 'lead-call-reply-missed:c1', `lead-unverified-hold:${LEAD}`]) {
          expect(classify(leadAlert({ dedupeKey: key })).key).toBe('lead_contacted');
        }
        // A bid invite, an FYI, a repeat-form bell (its own class), a customer-only bell and other categories never match.
        expect(classify(leadAlert({ doneWhen: 'bid_decided' }))).toBeNull();
        expect(classify(leadAlert({ doneWhen: 'already_done' }))).toBeNull();
        expect(classify(note({ category: 'lead', link: '/admin/bids', metadata: { doneWhen: 'lead_contacted' } }))).toBeNull();
        expect(classify(note({ category: 'lead', link: `/admin/customers?customerId=${CUST}`, metadata: { doneWhen: 'lead_contacted', leadId: null } }))).toBeNull();
        expect(classify(note({ category: 'lead', metadata: { dedupeKey: `lead-repeat-form:${CUST}`, doneWhen: 'lead_contacted', leadId: LEAD } })).key).toBe('lead_repeat_form');
        expect(classify(note({ category: 'alert', metadata: { doneWhen: 'lead_contacted', leadId: LEAD } }))).toBeNull();
      });

      test('a person\'s text reaches the lead: the reason', async () => {
        expect(await judged(leadAlert(), { textAt: at(20) })).toMatchObject({ cls: 'lead_contacted', reason: 'Lead was contacted' });
      });

      test('the three reasons, each only from a fact after the bell; a missing lead row is unknown', async () => {
        const row = () => leadAlert();
        expect((await judged(row(), { textAt: at(20) })).reason).toBe('Lead was contacted');
        expect((await judged(row(), { backAt: at(20) })).reason).toBe('Lead was contacted');
        expect((await judged(row(), { textAt: at(-20), backAt: at(-20), inAt: at(-20), replyAt: at(-20), visitAt: at(20), quote: true })).reason).toBeNull();
        for (const answer of ['inAt', 'replyAt']) expect((await judged(row(), { [answer]: at(20) })).reason).toBe('Lead was contacted');
        mockTables.scheduled_services = [{ customer_id: CUST, latest_created_at: AFTER_BELL }];
        expect((await judged(row())).reason).toBe('A visit was booked');
        mockTables.scheduled_services = [{ customer_id: CUST, latest_created_at: BEFORE_BELL }];
        expect((await judged(row())).reason).toBeNull();
        mockTables.scheduled_services = [
          { customer_id: CUST, latest_created_at: AFTER_BELL, recurring_parent_id: VISIT },
          { customer_id: CUST, latest_created_at: AFTER_BELL, parent_service_id: VISIT },
        ];
        expect((await judged(row())).reason).toBeNull();
        mockTables.scheduled_services = [];
        // The handoff witness (the fake answers it with the estimates it holds); asked of the lead's customer.
        mockTables.estimates = [{ id: EST, customer_id: CUST, sent_at: AFTER_BELL }];
        expect((await judged(row())).reason).toBe('Estimate was sent');
        mockTables.estimates = [];
        expect((await judged(row())).reason).toBeNull();
        // A lead row that is gone is unknown: nothing closes it, whatever else is on file. (That a bare
        // estimates.sent_at is not the witness is proved in the Postgres suite.)
        mockTables.leads = [];
        mockTables.estimates = [{ id: EST, customer_id: CUST, sent_at: AFTER_BELL }];
        expect((await judged(row(), { textAt: at(20) })).reason).toBeNull();
      });

      test('a refreshed bell is judged from its LATEST event: contact, a booking or a handoff that predates the refresh (rungAt) never settles the new request; one after it does', async () => {
        // The bell rang at T0 (note's created_at) and was refreshed with new content at T0+60 (a ringing refresh stamps rungAt
        // and keeps created_at). An evidence boundary of T0 would let the earlier reply close it.
        const refreshed = () => leadAlert({ rungAt: at(60).toISOString() });
        const bundleAt = (over) => ({ anchor: at(60), ...over });
        const asked = async (row, over) => {
          mockBundles = new Map([[String(row.id), bundle(bundleAt(over))]]);
          const data = await loadSubjects([row]);
          return judge(classify(row), subjectFor(row, data, TODAY));
        };
        // The witnesses are asked from the refresh, not from the first ring.
        await asked(refreshed(), {});
        expect(mockLoadContactBundles.mock.calls.pop()[0][0].bellAt).toEqual(at(60));
        // A later created_at (bumpOnRefresh) wins over an older rungAt; a bad stamp is ignored.
        mockLoadContactBundles.mockClear();
        await loadSubjects([leadAlert({ rungAt: at(-30).toISOString() }), { ...leadAlert({ rungAt: 'not a date' }), id: uid(95) }]);
        expect(mockLoadContactBundles.mock.calls[0][0].map((i) => i.bellAt)).toEqual([T0, T0]);
        // A text or call back: the bundle's own anchor is the boundary (contactAfter), so earlier contact is not "after".
        expect((await asked(refreshed(), { textAt: at(30), backAt: at(30) })).reason).toBeNull();
        expect((await asked(refreshed(), { textAt: at(90) })).reason).toBe('Lead was contacted');
        // A visit booked before the refresh does not count; one after it does.
        mockTables.scheduled_services = [{ customer_id: CUST, latest_created_at: at(30) }];
        expect((await asked(refreshed(), {})).reason).toBeNull();
        expect((await asked(leadAlert(), {})).reason).toBe('A visit was booked');
        mockTables.scheduled_services = [{ customer_id: CUST, latest_created_at: at(90) }];
        expect((await asked(refreshed(), {})).reason).toBe('A visit was booked');
        mockTables.scheduled_services = [];
        // The estimate handoff is asked from the same boundary (SQL; proved in the Postgres suite).
      });

      test('the sweep closes the bell; the re-arm pass puts it back when the fact stops holding', async () => {
        const row = leadAlert();
        mockTables.notifications = [row];
        mockBundles = new Map([[String(row.id), bundle({ backAt: at(20) })]]);
        expect(await runAdminAlertRelevanceSweep({ now: NOW_AFTER })).toMatchObject({ scanned: 1, retired: 1, byClass: { lead_contacted: 1 } });
        expect(row).toMatchObject({ done_by: 'relevance', resolution: 'Lead was contacted' });
        mockBundles = new Map([[String(row.id), bundle()]]);
        expect(await runAdminAlertRelevanceSweep({ now: NOW_AFTER })).toMatchObject({ rearmed: 1, retired: 0 });
        expect(row.done_at ?? null).toBeNull();
      });

      test('re-arm: a close holds only while a fact after the bell does; a failed witness load leaves it', async () => {
        const row = closedRow(leadAlert(), 'Lead was contacted');
        mockTables.notifications = [row];
        mockBundles = new Map([[String(row.id), bundle({ textAt: at(20) })]]);
        expect((await runAdminAlertRelevanceSweep({ now: NOW_AFTER })).rearmed).toBe(0);
        mockBundles = () => { throw new Error('witness query failed'); };
        expect((await runAdminAlertRelevanceSweep({ now: NOW_AFTER })).rearmed).toBe(0);
        expect(row.done_by).toBe('relevance');
        mockBundles = new Map([[String(row.id), bundle()]]);
        expect((await runAdminAlertRelevanceSweep({ now: NOW_AFTER })).rearmed).toBe(1);
        expect(row.done_at ?? null).toBeNull();
      });
    });

    describe('portal chat hand-off bells answered by a person', () => {
      const CONVERSATION = uid(55);
      // The bell notifyTeamOfEscalation raises (assistant.js): dedupeKey portal-chat-escalation:<id>, doneWhen
      // customer_answered, customerId in metadata. `topic` is set only for a known topic.
      const chatBell = (over = {}) => note({
        category: 'alert', link: `/admin/customers?customerId=${CUST}`,
        metadata: { dedupeKey: 'portal-chat-escalation:esc-9', doneWhen: 'customer_answered', customerId: CUST, escalationId: 'esc-9', conversationId: CONVERSATION, ...over },
      });
      const emailChangeBell = () => note({
        category: 'alert', link: `/admin/customers?customerId=${CUST}`,
        metadata: { dedupeKey: `portal-chat-email-change:${CONVERSATION}:pat@example.invalid`, doneWhen: 'email_changed', customerId: CUST, escalationId: 'esc-9', conversationId: CONVERSATION },
      });

      test('a portal chat bell is in its own class; add_service chats stay in the first class; the email-change bell, a bell with no customer id and one that promises no answer never match', () => {
        const row = chatBell();
        expect(classify(row).key).toBe('portal_chat_answered');
        // first match wins: an add-a-service chat keeps its own class
        expect(classify(chatBell({ topic: 'add_service' })).key).toBe('portal_chat_add_service');
        expect(classify(chatBell({ topic: 'cancellation' })).key).toBe('portal_chat_answered');
        expect(classify(emailChangeBell())).toBeNull();
        expect(classify(chatBell({ customerId: undefined }))).toBeNull();
        expect(classify(chatBell({ customerId: 'not-an-id' }))).toBeNull();
        expect(classify(chatBell({ doneWhen: 'email_changed' }))).toBeNull();
        expect(classify(chatBell({ doneWhen: undefined }))).toBeNull();
      });

      test('the four reasons, in order, each only from a fact after the bell; booking a visit or an estimate is no reason here', async () => {
        const row = () => chatBell();
        expect((await judged(row(), { backAt: at(20), inAt: at(20), textAt: at(20), replyAt: at(20) })).reason).toBe('A person called back');
        expect((await judged(row(), { inAt: at(20), textAt: at(20), replyAt: at(20) })).reason).toBe('A person answered their call');
        expect((await judged(row(), { textAt: at(20), replyAt: at(20) })).reason).toBe('Answered by text');
        expect((await judged(row(), { replyAt: at(20) })).reason).toBe('Answered by email');
        // before the bell, equal to it, a visit, a quote or nothing at all: still open
        expect(await judged(row(), { backAt: at(-20), inAt: at(-20), textAt: at(-20), replyAt: at(-20) })).toMatchObject({ reason: null });
        expect(await judged(row(), { backAt: T0, textAt: T0, replyAt: T0 })).toMatchObject({ reason: null });
        expect(await judged(row(), { visitAt: at(20), quote: true })).toMatchObject({ reason: null });
        expect(await judged(row(), null)).toMatchObject({ cls: 'portal_chat_answered', reason: null });
      });

      test('a person\'s text after the bell closes it', async () => {
        expect(await judged(chatBell(), { textAt: at(20) })).toMatchObject({ reason: 'Answered by text' });
      });

      test('the witnesses are asked about the customer from the bell\'s LATEST event (created_at or the re-ring\'s rungAt); contact before the re-ring never settles it', async () => {
        const rung = () => chatBell({ rungAt: at(60).toISOString() });
        const asked = async (row, over) => {
          mockBundles = new Map([[String(row.id), bundle({ anchor: at(60), ...over })]]);
          const data = await loadSubjects([row]);
          return judge(classify(row), subjectFor(row, data, TODAY));
        };
        await asked(rung(), {});
        expect(mockLoadContactBundles.mock.calls.pop()[0].map((i) => [i.kind, i.refs, i.bellAt])).toEqual([['customer', { customerId: CUST }, at(60)]]);
        mockLoadContactBundles.mockClear();
        await loadSubjects([chatBell({ rungAt: 'not a date' }), { ...chatBell({ topic: 'add_service' }), id: uid(96) }]);
        expect(mockLoadContactBundles.mock.calls[0][0].map((i) => [i.kind, i.bellAt])).toEqual([['customer', T0], ['customer', T0]]);
        expect((await asked(rung(), { textAt: at(30), backAt: at(30), replyAt: at(30) })).reason).toBeNull();
        expect((await asked(rung(), { replyAt: at(90) })).reason).toBe('Answered by email');
        expect((await asked(chatBell(), { anchor: T0, textAt: at(30) })).reason).toBe('Answered by text');
      });

      test('the add-a-service chat keeps its estimate rule, and also closes on a person\'s contact', async () => {
        const addService = () => chatBell({ topic: 'add_service' });
        mockTables.estimates = [{ id: uid(533), customer_id: CUST }];
        expect(await judged(addService(), { backAt: at(20) })).toMatchObject({ reason: 'Estimate was sent' });
        mockTables.estimates = [];
        expect(await judged(addService(), { backAt: at(20) })).toMatchObject({ cls: 'portal_chat_add_service', reason: 'A person called back' });
        expect(await judged(addService(), { backAt: at(-20) })).toMatchObject({ reason: null });
      });

      test('the sweep closes a portal chat bell a person answered and resolves normal escalations quietly; the email-change bell is never touched', async () => {
        const ESC = uid(56);
        const row = chatBell({ escalationId: ESC });
        const other = emailChangeBell();
        mockTables.notifications = [row, other];
        mockBundles = new Map([[String(row.id), bundle({ textAt: at(20) })], [String(other.id), bundle({ textAt: at(20) })]]);
        expect(await runAdminAlertRelevanceSweep({ now: NOW_AFTER })).toMatchObject({ retired: 1, byClass: { portal_chat_answered: 1 } });
        expect(row).toMatchObject({ done_by: 'relevance', resolution: 'Answered by text' });
        expect(other.done_at ?? null).toBeNull();
        expect(mockResolveChat).toHaveBeenCalledTimes(1);
        expect(mockResolveChat).toHaveBeenCalledWith(ESC, CUST, 'Answered by text', { notAfter: row.created_at });
      });

      test('refreshed chat bells pass metadata.rungAt (bellEventAt) as the quiet resolution boundary', async () => {
        const ESC = uid(55);
        const RUNG_AT = new Date('2026-11-29T04:15:00.000Z');
        const row = chatBell({ escalationId: ESC, rungAt: RUNG_AT.toISOString(), askedAt: new Date(T0.getTime() - 60000).toISOString() });
        mockTables.notifications = [row];
        mockBundles = new Map([[String(row.id), bundle({ textAt: new Date('2026-11-29T04:20:00.000Z') })]]);
        expect(await runAdminAlertRelevanceSweep({ now: new Date('2026-11-29T04:25:00.000Z') })).toMatchObject({ retired: 1 });
        expect(mockResolveChat).toHaveBeenCalledWith(ESC, CUST, 'Answered by text', { notAfter: RUNG_AT });
      });

      test('complaint and cancellation chat bells never auto-resolve their escalation quietly; add_service chat bells do; a resolve error warns without undoing the bell close', async () => {
        const ESC_COMP = uid(57);
        const ESC_CANC = uid(58);
        const ESC_ADD = uid(59);
        const complaint = chatBell({ escalationId: ESC_COMP, topic: 'complaint', dedupeKey: `portal-chat-escalation:${ESC_COMP}` });
        const cancellation = chatBell({ escalationId: ESC_CANC, topic: 'cancellation', dedupeKey: `portal-chat-escalation:${ESC_CANC}` });
        const addService = chatBell({ escalationId: ESC_ADD, topic: 'add_service', dedupeKey: `portal-chat-escalation:${ESC_ADD}` });
        mockTables.notifications = [complaint, cancellation, addService];
        mockTables.estimates = [{ id: uid(534), customer_id: CUST }];
        mockBundles = new Map([
          [String(complaint.id), bundle({ textAt: at(20) })],
          [String(cancellation.id), bundle({ textAt: at(20) })],
          [String(addService.id), bundle()],
        ]);
        mockResolveChat.mockRejectedValueOnce(new Error('chat resolve boom'));
        expect(await runAdminAlertRelevanceSweep({ now: NOW_AFTER })).toMatchObject({
          retired: 3,
          byClass: { portal_chat_answered: 2, portal_chat_add_service: 1 },
        });
        expect(mockResolveChat).toHaveBeenCalledTimes(1);
        expect(mockResolveChat).toHaveBeenCalledWith(ESC_ADD, CUST, 'Estimate was sent', { notAfter: addService.created_at });
        expect(require('../services/logger').warn).toHaveBeenCalledWith(expect.stringContaining('the request behind it was not resolved'));
      });

      test('re-arm: a close holds only while a fact after the bell does', async () => {
        const row = closedRow(chatBell(), 'Answered by email');
        mockTables.notifications = [row];
        mockBundles = new Map([[String(row.id), bundle({ replyAt: at(20) })]]);
        expect((await runAdminAlertRelevanceSweep({ now: NOW_AFTER })).rearmed).toBe(0);
        mockBundles = new Map([[String(row.id), bundle()]]);
        expect((await runAdminAlertRelevanceSweep({ now: NOW_AFTER })).rearmed).toBe(1);
        expect(row.done_at ?? null).toBeNull();
      });
    });

    describe('portal items close like chat items', () => {
      const REQ = uid(61);
      // The bell POST /api/requests raises (requests.js): category service, doneWhen request_answered, requestId + customerId.
      const requestBell = (over = {}) => note({
        category: 'service', link: `/admin/customers?customerId=${CUST}`,
        metadata: { area: 'Customers', doneWhen: 'request_answered', requestId: REQ, customerId: CUST, category: 'general', ...over },
      });
      const cancellationBell = () => requestBell({ doneWhen: 'cancellation_reviewed' });
      // The add-service bell (notification-triggers bundle_quote_requested): trigger fields under payload; the
      // request id and customer ride at the top as well.
      const bundleBell = (over = {}) => note({
        category: 'estimate', link: `/admin/customers?customerId=${CUST}`,
        metadata: { triggerKey: 'bundle_quote_requested', priority: 'high', payload: { customerId: CUST, requestId: REQ, bundled: false }, requestId: REQ, customerId: CUST, ...over },
      });

      test('a cancellation bell, a bell with no request id or customer, and a bundle bell whose request id is still nested never match', () => {
        expect(classify(requestBell()).key).toBe('portal_request_answered');
        expect(classify(bundleBell()).key).toBe('portal_add_service_request');
        expect(classify(cancellationBell())).toBeNull();
        expect(classify(requestBell({ requestId: undefined }))).toBeNull();
        expect(classify(requestBell({ requestId: 'not-an-id' }))).toBeNull();
        expect(classify(requestBell({ customerId: undefined }))).toBeNull();
        expect(classify(requestBell({ doneWhen: undefined }))).toBeNull();
        // Raised before the request id rode on top: the request id is nested under payload only, so it is not judged.
        expect(classify(bundleBell({ requestId: undefined, customerId: undefined }))).toBeNull();
        expect(classify(bundleBell({ requestId: undefined }))).toBeNull();
        // The same trigger's self-applied bundle (no request row) carries no request id at all.
        expect(classify(note({ category: 'estimate', metadata: { triggerKey: 'bundle_quote_requested', payload: { bundled: true, customerId: CUST } } }))).toBeNull();
      });

      test('the ask is the boundary: metadata.askedAt (stamped by the late re-ring, which bumps created_at) is read before created_at, for the witnesses and the estimate check; a later emitter ring still moves it', async () => {
        const bumped = new Date(T0.getTime() + 3 * 60 * 60 * 1000);
        const asked = (over = {}) => requestBell({ askedAt: T0.toISOString(), lateReRungAt: bumped.toISOString(), ...over });
        const row = asked();
        row.created_at = bumped; // the re-ring moved the row to the top
        await judged(row, { textAt: at(20) });
        expect(mockLoadContactBundles.mock.calls.pop()[0].map((i) => i.bellAt)).toEqual([T0]);
        const { bellEventAt } = require('../services/admin-alert-relevance');
        expect(bellEventAt(row)).toEqual(T0);
        // A chat hand-off refreshed by its emitter AFTER the stamp is a new ask.
        const later = asked({ rungAt: at(120).toISOString() });
        later.created_at = bumped;
        expect(bellEventAt(later)).toEqual(at(120));
        // A bad stamp falls back to created_at.
        const bad = asked({ askedAt: 'not a date' });
        expect(bellEventAt(bad)).toEqual(bad.created_at);
        // No stamp: today's behavior.
        expect(bellEventAt(requestBell())).toEqual(T0);
      });

      test('a request bell: the four reasons in order, only from a fact after the bell; a visit or an estimate is no reason', async () => {
        expect((await judged(requestBell(), { backAt: at(20), inAt: at(20), textAt: at(20), replyAt: at(20) })).reason).toBe('A person called back');
        expect((await judged(requestBell(), { inAt: at(20), textAt: at(20) })).reason).toBe('A person answered their call');
        expect((await judged(requestBell(), { textAt: at(20), replyAt: at(20) })).reason).toBe('Answered by text');
        expect((await judged(requestBell(), { replyAt: at(20) })).reason).toBe('Answered by email');
        expect(await judged(requestBell(), { backAt: at(-20), inAt: at(-20), textAt: at(-20), replyAt: at(-20) })).toMatchObject({ reason: null });
        expect(await judged(requestBell(), { textAt: T0 })).toMatchObject({ reason: null });
        expect(await judged(requestBell(), { visitAt: at(20), quote: true })).toMatchObject({ reason: null });
        // The witnesses are read for the customer, from the bell's creation, with the chat gate off.
        expect(mockLoadContactBundles.mock.calls.pop()[0].map((i) => [i.kind, i.refs, i.bellAt])).toEqual([['customer', { customerId: CUST }, T0]]);
      });

      test('a call request on an estimate closes once a person reached the customer, never on an estimate; a change request is not judged', async () => {
        const callBell = (over = {}) => note({
          category: 'estimate_change_request', link: `/admin/customers?customerId=${CUST}`,
          metadata: { requestId: REQ, customerId: CUST, estimateId: uid(62), buttons: { kind: 'call_back', items: [] }, ...over },
        });
        expect(classify(callBell()).key).toBe('estimate_call_request');
        expect(classify(callBell({ buttons: undefined }))).toBeNull();
        expect((await judged(callBell(), { backAt: at(20) })).reason).toBe('A person called back');
        expect((await judged(callBell(), { textAt: at(20) })).reason).toBe('Answered by text');
        expect(await judged(callBell(), { backAt: at(-20), visitAt: at(20), quote: true })).toMatchObject({ reason: null });
      });

      test('an add-service request bell closes on an estimate handed to its customer, not on contact alone; the estimate lookup is made for it', async () => {
        mockTables.service_requests = [{ id: REQ, customer_id: CUST, requested_service: 'mosquito' }];
        expect(await judged(bundleBell(), { backAt: at(20), textAt: at(20) })).toMatchObject({ cls: 'portal_add_service_request', reason: null });
        mockTables.estimates = [{ id: uid(534), customer_id: CUST, estimate_data: { inputs: { svcMosquito: true } } }];
        expect(await judged(bundleBell(), null)).toMatchObject({ cls: 'portal_add_service_request', reason: 'Estimate was sent' });
        mockTables.estimates = [];
        expect(await judged(bundleBell(), null)).toMatchObject({ reason: null });
      });

      // Outside review 2026-11-02: an estimate for another service must not close the request it does not answer.
      test('an add-service request bell closes only on an estimate pricing its own service (or its own minted estimate); a request naming no service never closes on an estimate', async () => {
        mockTables.service_requests = [{ id: REQ, customer_id: CUST, requested_service: 'mosquito' }];
        mockTables.estimates = [{ id: uid(536), customer_id: CUST, estimate_data: { inputs: { svcPest: true } } }];
        expect(await judged(bundleBell(), null)).toMatchObject({ cls: 'portal_add_service_request', reason: null });
        // A variant spelling of the requested service still normalizes ('lawn' -> lawn_care) and matches its line.
        mockTables.service_requests = [{ id: REQ, customer_id: CUST, requested_service: 'lawn' }];
        mockTables.estimates = [{ id: uid(537), customer_id: CUST, estimate_data: { inputs: { svcLawn: true } } }];
        expect(await judged(bundleBell(), null)).toMatchObject({ reason: 'Estimate was sent' });
        for (const unnamed of ['not_stated', 'estimate_callback_request', null]) {
          mockTables.service_requests = [{ id: REQ, customer_id: CUST, requested_service: unnamed }];
          mockTables.estimates = [{ id: uid(538), customer_id: CUST, estimate_data: { inputs: { svcMosquito: true, svcPest: true, svcLawn: true } } }];
          expect(await judged(bundleBell(), null)).toMatchObject({ reason: null });
        }
        // The request's own minted estimate answers it although its lines name no service.
        mockTables.service_requests = [{ id: REQ, customer_id: CUST, requested_service: 'lawn_care', minted_estimate_id: uid(539) }];
        mockTables.estimates = [{ id: uid(539), customer_id: CUST, estimate_data: {} }];
        expect(await judged(bundleBell(), null)).toMatchObject({ reason: 'Estimate was sent' });
        // Termite: a bait request is answered by bait monitoring, never by trenching or other termite work.
        mockTables.service_requests = [{ id: REQ, customer_id: CUST, requested_service: 'termite_bait' }];
        mockTables.estimates = [{ id: uid(541), customer_id: CUST, estimate_data: { inputs: { svcTrenching: true } } }];
        expect(await judged(bundleBell(), null)).toMatchObject({ reason: null });
        mockTables.estimates = [{ id: uid(542), customer_id: CUST, estimate_data: { inputs: { svcTermiteBait: true } } }];
        expect(await judged(bundleBell(), null)).toMatchObject({ reason: 'Estimate was sent' });
        mockTables.estimates = [{ id: uid(543), customer_id: CUST, estimate_data: { result: { recurring: { services: [{ service: 'Termite Bait Monitoring', mo: 35 }] } } } }];
        expect(await judged(bundleBell(), null)).toMatchObject({ reason: 'Estimate was sent' });
        // The shared classifier reads a plan with one-time rows beside it as unknown (call-estimate-service-match.js):
        // unknown never answers a request (fail closed). A recurring plan for another service is a clear no.
        mockTables.service_requests = [{ id: REQ, customer_id: CUST, requested_service: 'mosquito' }];
        mockTables.estimates = [{ id: uid(544), customer_id: CUST, estimate_data: { result: { recurring: { services: [{ service: 'Lawn Care', mo: 55 }] }, oneTime: { items: [{ service: 'Mosquito', name: 'One-time mosquito treatment', price: 120 }] } } } }];
        expect(await judged(bundleBell(), null)).toMatchObject({ reason: null });
        mockTables.estimates = [{ id: uid(545), customer_id: CUST, estimate_data: { result: { recurring: { services: [{ service: 'Lawn Care', mo: 55 }] } } } }];
        expect(await judged(bundleBell(), null)).toMatchObject({ reason: null });
        mockTables.estimates = [{ id: uid(546), customer_id: CUST, estimate_data: { result: { recurring: { services: [{ service: 'Mosquito', mo: 45 }, { service: 'Lawn Care', mo: 55 }] } } } }];
        expect(await judged(bundleBell(), null)).toMatchObject({ reason: 'Estimate was sent' });
        // No request row for the bell's customer: nothing to match, no close.
        mockTables.service_requests = [];
        mockTables.estimates = [{ id: uid(540), customer_id: CUST, estimate_data: { inputs: { svcMosquito: true } } }];
        expect(await judged(bundleBell(), null)).toMatchObject({ reason: null });
      });

      test('the sweep: an answered request bell closes and its request resolves quietly with the reason; an estimate closes the add-service bell as "Estimate sent"; a cancellation bell and a nested bundle bell are untouched', async () => {
        const request = requestBell();
        const cancel = cancellationBell();
        const bundle1 = bundleBell();
        const nested = bundleBell({ requestId: undefined });
        const answeredOnly = requestBell({ requestId: uid(62) });
        mockTables.notifications = [request, cancel, bundle1, nested, answeredOnly];
        mockTables.service_requests = [{ id: REQ, customer_id: CUST, requested_service: 'mosquito' }];
        mockTables.estimates = [{ id: uid(535), customer_id: CUST, estimate_data: { inputs: { svcMosquito: true } } }];
        mockBundles = new Map([[String(request.id), bundle({ textAt: at(20) })], [String(cancel.id), bundle({ textAt: at(20) })], [String(answeredOnly.id), bundle()]]);
        expect(await runAdminAlertRelevanceSweep({ now: NOW_AFTER })).toMatchObject({ retired: 2, byClass: { portal_request_answered: 1, portal_add_service_request: 1 } });
        expect(request).toMatchObject({ done_by: 'relevance', resolution: 'Answered by text' });
        expect(bundle1).toMatchObject({ done_by: 'relevance', resolution: 'Estimate was sent' });
        for (const open of [cancel, nested, answeredOnly]) expect(open.done_at ?? null).toBeNull();
        expect(mockResolveRequest).toHaveBeenCalledTimes(2);
        // the boundary is the closing bell's ask time (askedAt, else created_at)
        expect(mockResolveRequest).toHaveBeenCalledWith(REQ, CUST, 'Answered by text', { notAfter: request.created_at });
        expect(mockResolveRequest).toHaveBeenCalledWith(REQ, CUST, 'Estimate sent', { notAfter: bundle1.created_at });
      });

      test('a failed request resolve is logged and never undoes the bell\'s close', async () => {
        const request = requestBell();
        mockTables.notifications = [request];
        mockBundles = new Map([[String(request.id), bundle({ backAt: at(20) })]]);
        mockResolveRequest.mockRejectedValueOnce(new Error('boom'));
        expect(await runAdminAlertRelevanceSweep({ now: NOW_AFTER })).toMatchObject({ retired: 1 });
        expect(request).toMatchObject({ done_by: 'relevance', resolution: 'A person called back' });
        expect(require('../services/logger').warn).toHaveBeenCalledWith(expect.stringContaining('the request behind it was not resolved'));
      });

      test('a bell a person marked Done first: once the answer is verified the takeover also resolves the request quietly; with no answer the Done and the request stand', async () => {
        const doneAt = new Date('2026-09-27T14:00:00Z');
        const answered = { ...requestBell(), read_at: doneAt, done_at: doneAt, done_by: '7', resolution: 'Handled' };
        const waiting = { ...requestBell({ requestId: uid(63) }), read_at: doneAt, done_at: doneAt, done_by: '7', resolution: 'Handled' };
        mockTables.notifications = [answered, waiting];
        mockBundles = new Map([[String(answered.id), bundle({ textAt: at(20) })], [String(waiting.id), bundle()]]);
        await runAdminAlertRelevanceSweep({ now: NOW_AFTER });
        expect(answered).toMatchObject({ done_by: 'relevance', resolution: 'Handled' });
        expect(waiting.done_by).toBe('7');
        expect(mockResolveRequest).toHaveBeenCalledTimes(1);
        expect(mockResolveRequest).toHaveBeenCalledWith(REQ, CUST, 'Answered by text', { notAfter: answered.created_at });
      });

      test('the request boundary is the ask, not a re-ring\'s bumped created_at (metadata.askedAt first)', async () => {
        const row = requestBell({ askedAt: T0.toISOString(), lateReRungAt: at(180).toISOString() });
        row.created_at = at(180);
        mockTables.notifications = [row];
        mockBundles = new Map([[String(row.id), bundle({ anchor: T0, textAt: at(20) })]]);
        await runAdminAlertRelevanceSweep({ now: NOW_AFTER });
        expect(mockResolveRequest).toHaveBeenCalledWith(REQ, CUST, 'Answered by text', { notAfter: T0 });
      });

      test('re-arm: a request bell stays closed only while a person\'s contact after the bell holds', async () => {
        const row = closedRow(requestBell(), 'Answered by text');
        mockTables.notifications = [row];
        mockBundles = new Map([[String(row.id), bundle({ textAt: at(20) })]]);
        expect((await runAdminAlertRelevanceSweep({ now: NOW_AFTER })).rearmed).toBe(0);
        mockBundles = new Map([[String(row.id), bundle()]]);
        expect((await runAdminAlertRelevanceSweep({ now: NOW_AFTER })).rearmed).toBe(1);
      });
    });

    describe('unfinished bookings reach a person', () => {
      const ESTIMATE = uid(72);
      const OTHER_ESTIMATE = uid(74);
      const REQ = uid(73);
      // The bell portal-unfinished-bookings.js raises for the card step of an estimate our office sent: category
      // alert, doneWhen customer_answered, the estimate id.
      const checkoutBell = (over = {}) => note({
        category: 'alert', link: `/admin/customers?customerId=${CUST}`,
        metadata: { area: 'Customers', doneWhen: 'customer_answered', dedupeKey: `portal-unfinished-checkout:${ESTIMATE}`, customerId: CUST, checkoutEstimateId: ESTIMATE, source: 'estimate_card', ...over },
      });
      const phoneOnlyBell = (over = {}) => checkoutBell({ customerId: undefined, contactPhone: '+19415550142', contactName: 'Sam Visitor', ...over });
      const openEstimate = (over = {}) => ({ id: ESTIMATE, accepted_at: null, status: 'viewed', archived_at: null, ...over });

      test('the prefix repeated here is the module\'s own, and the class exists; a portal chat bell keeps its own class', () => {
        const mod = jest.requireActual('../services/portal-unfinished-bookings');
        expect(mod.CHECKOUT_KEY_PREFIX.startsWith(mod.KEY_PREFIX)).toBe(true);
        expect(require('../services/portal-inbox')).toBeDefined();
        expect(classify(checkoutBell()).key).toBe('portal_unfinished_booking');
        expect(classify(phoneOnlyBell()).key).toBe('portal_unfinished_booking');
        // Another bell in the same category, another prefix, or no customer_answered promise is not this class.
        expect(classify(checkoutBell({ dedupeKey: `portal-chat-escalation:${ESTIMATE}` }))?.key).not.toBe('portal_unfinished_booking');
        expect(classify(checkoutBell({ doneWhen: 'something_else' }))).toBeNull();
        expect(classify(note({ category: 'billing', metadata: { dedupeKey: `portal-unfinished-checkout:${ESTIMATE}`, doneWhen: 'customer_answered' } }))).toBeNull();
      });

      test('it is finished by the estimate accepted, declined or archived, or a visit booked after the drop-off; nothing else', async () => {
        // Nothing to find: still relevant.
        mockTables.estimates = [openEstimate()];
        expect(await judged(checkoutBell(), null)).toMatchObject({ cls: 'portal_unfinished_booking', reason: null });
        mockTables.estimates = [openEstimate({ accepted_at: at(30), status: 'accepted' })];
        expect(await judged(checkoutBell(), null)).toMatchObject({ reason: 'Estimate was accepted' });
        // Accepted with the status alone still counts.
        mockTables.estimates = [openEstimate({ status: 'accepted' })];
        expect(await judged(phoneOnlyBell(), null)).toMatchObject({ reason: 'Estimate was accepted' });
        mockTables.estimates = [openEstimate({ status: 'declined' })];
        expect(await judged(checkoutBell(), null)).toMatchObject({ reason: 'Estimate was declined' });
        mockTables.estimates = [openEstimate({ archived_at: at(30) })];
        expect(await judged(checkoutBell(), null)).toMatchObject({ reason: 'Estimate was archived' });
        // A visit booked for the customer: only one created after the drop-off.
        mockTables.estimates = [openEstimate()];
        mockTables.scheduled_services = [{ customer_id: CUST, latest_created_at: at(-20) }];
        expect(await judged(checkoutBell(), null)).toMatchObject({ reason: null });
        mockTables.scheduled_services = [{ customer_id: CUST, latest_created_at: at(20) }];
        expect(await judged(checkoutBell(), null)).toMatchObject({ reason: 'A visit was booked' });
        // A bell with no customer has no visit to find.
        expect(await judged(phoneOnlyBell(), null)).toMatchObject({ reason: null });
      });

      test('a person\'s contact after the drop-off closes it, with the portal request class\'s reasons; before it, or an automated text, does not', async () => {
        mockTables.estimates = [openEstimate()];
        expect((await judged(checkoutBell(), { backAt: at(20), textAt: at(20) })).reason).toBe('A person called back');
        expect((await judged(checkoutBell(), { textAt: at(20) })).reason).toBe('Answered by text');
        expect((await judged(checkoutBell(), { replyAt: at(20) })).reason).toBe('Answered by email');
        expect(await judged(checkoutBell(), { textAt: at(-20), backAt: at(-20) })).toMatchObject({ reason: null });
        // The witnesses are read for the customer (the chat gate stays off).
        expect(mockLoadContactBundles.mock.calls.pop()[0].map((i) => [i.kind, i.refs, i.bellAt])).toEqual([['customer', { customerId: CUST }, T0]]);
      });

      test('an estimate with no customer on file is matched by the phone in the bell; with no phone either, only the estimate closes apply', async () => {
        mockTables.estimates = [openEstimate()];
        expect((await judged(phoneOnlyBell(), { textAt: at(20) })).reason).toBe('Answered by text');
        expect(mockLoadContactBundles.mock.calls.pop()[0].map((i) => [i.kind, i.refs, i.bellAt])).toEqual([['customer', { customerId: null, phone: '+19415550142' }, T0]]);
        mockLoadContactBundles.mockClear();
        expect(await judged(phoneOnlyBell({ contactPhone: undefined }), { textAt: at(20) })).toMatchObject({ cls: 'portal_unfinished_booking', reason: null });
        expect(mockLoadContactBundles).not.toHaveBeenCalled();
        // Only this class reads a phone from the bell: a portal request bell without a customer is still never judged.
        expect(await judged(note({ category: 'service', metadata: { doneWhen: 'request_answered', requestId: REQ, contactPhone: '+19415550142' } }), { textAt: at(20) })).toMatchObject({ cls: null });
      });

      test('the sweep closes a finished bell with the reason and leaves a waiting one open', async () => {
        const finished = checkoutBell();
        const waiting = checkoutBell({ dedupeKey: `portal-unfinished-checkout:${OTHER_ESTIMATE}`, checkoutEstimateId: OTHER_ESTIMATE });
        mockTables.notifications = [finished, waiting];
        mockTables.estimates = [openEstimate({ accepted_at: at(30), status: 'accepted' }), openEstimate({ id: OTHER_ESTIMATE })];
        expect(await runAdminAlertRelevanceSweep({ now: NOW_AFTER })).toMatchObject({ retired: 1, byClass: { portal_unfinished_booking: 1 } });
        expect(finished).toMatchObject({ done_by: 'relevance', resolution: 'Estimate was accepted' });
        expect(waiting.done_at ?? null).toBeNull();
        // Nothing to settle behind it: no request row is resolved.
        expect(mockResolveRequest).not.toHaveBeenCalled();
      });

      test('the sweep runs the unfinished-booking pass, reports what it raised, and a failure never fails the sweep', async () => {
        mockRunUnfinished.mockResolvedValueOnce({ skipped: false, found: 3, raised: 2 });
        expect(await runAdminAlertRelevanceSweep({ now: NOW_AFTER })).toMatchObject({ skipped: false, bookingsRaised: 2 });
        expect(mockRunUnfinished).toHaveBeenCalledWith({ now: NOW_AFTER });
        mockRunUnfinished.mockRejectedValueOnce(new Error('boom: customer phone +19415550142'));
        const result = await runAdminAlertRelevanceSweep({ now: NOW_AFTER });
        expect(result).toMatchObject({ skipped: false });
        expect(result.bookingsRaised).toBeUndefined();
        expect(require('../services/logger').warn).toHaveBeenCalledWith(expect.stringContaining('the unfinished-booking pass failed'));
        expect(require('../services/logger').warn.mock.calls.flat().join(' ')).not.toContain('+19415550142');
      });
    });

    describe('a technician\'s held estimate closes once the estimate leaves the office\'s check (tech-estimate-office-bell.js)', () => {
      const TECH_EST = uid(76);
      const heldBell = (over = {}) => note({
        category: 'estimate', link: `/admin/estimates?estimateId=${TECH_EST}`,
        metadata: { area: 'Estimates', doneWhen: 'estimate_sent_or_closed', dedupeKey: `tech-estimate-office-first:${TECH_EST}`, estimateId: TECH_EST, ...over },
      });
      const held = (over = {}) => ({ id: TECH_EST, status: 'draft', sent_at: null, accepted_at: null, archived_at: null, ...over });

      test('the prefix repeated here is the emitter\'s own, and only that bell is in the class', () => {
        expect(require('../services/tech-estimate-office-bell').KEY_PREFIX).toBe('tech-estimate-office-first:');
        expect(require('../services/tech-estimate-office-bell').DONE_WHEN).toBe('estimate_sent_or_closed');
        expect(classify(heldBell()).key).toBe('tech_estimate_office_first');
        expect(classify(heldBell({ dedupeKey: `manual-accept-consumer-notice:${TECH_EST}` }))).toBeNull();
        expect(classify(heldBell({ doneWhen: 'something_else' }))).toBeNull();
      });

      test.each([
        ['a draft the office has not touched', held(), null],
        ['a send that failed', held({ status: 'send_failed' }), null],
        ['a send that is only queued', held({ status: 'scheduled' }), null],
        ['a send in flight', held({ status: 'sending' }), null],
        ['sent', held({ status: 'sent', sent_at: at(30) }), 'Estimate was sent'],
        ['viewed', held({ status: 'viewed' }), 'Estimate was sent'],
        ['sent once, then a later send failed', held({ status: 'send_failed', sent_at: at(30) }), 'Estimate was sent'],
        ['accepted', held({ status: 'accepted', accepted_at: at(30) }), 'Estimate was accepted'],
        ['declined', held({ status: 'declined' }), 'Estimate was declined'],
        ['expired', held({ status: 'expired' }), 'Estimate expired'],
        ['archived', held({ archived_at: at(30) }), 'Estimate was archived'],
      ])('%s', async (_label, estimate, reason) => {
        mockTables.estimates = [estimate];
        expect(await judged(heldBell(), null)).toMatchObject({ cls: 'tech_estimate_office_first', reason });
      });

      test('an estimate that is gone closes it; a bell with no estimate id closes nothing', async () => {
        mockTables.estimates = [];
        expect(await judged(heldBell(), null)).toMatchObject({ reason: 'Estimate was removed' });
        expect(await judged({ ...heldBell({ estimateId: undefined }), link: '/admin/estimates' }, null)).toMatchObject({ reason: null });
      });

      test('the real sweep closes it with the reason and leaves a draft\'s bell open', async () => {
        const sent = heldBell();
        const draft = heldBell({ dedupeKey: 'tech-estimate-office-first:other', estimateId: uid(77) });
        mockTables.notifications = [sent, draft];
        mockTables.estimates = [held({ status: 'sent', sent_at: at(30) }), held({ id: uid(77) })];
        expect(await runAdminAlertRelevanceSweep({ now: NOW_AFTER })).toMatchObject({ retired: 1, byClass: { tech_estimate_office_first: 1 } });
        expect(sent).toMatchObject({ done_by: 'relevance', resolution: 'Estimate was sent' });
        expect(draft.done_at ?? null).toBeNull();
      });

      test('a bell to send it again stays until it is sent after the bell', async () => {
        const before = new Date('2026-09-27T11:59:00Z');
        const again = heldBell({ dedupeKey: `tech-estimate-office-first:${TECH_EST}:${before.getTime()}` });
        mockTables.notifications = [again];
        mockTables.estimates = [held({ status: 'sent', sent_at: before })];
        await runAdminAlertRelevanceSweep({ now: NOW_AFTER });
        expect(again.done_at ?? null).toBeNull();
        mockTables.estimates[0].sent_at = new Date(new Date(again.created_at).getTime() + 60000);
        await runAdminAlertRelevanceSweep({ now: NOW_AFTER });
        expect(again).toMatchObject({ done_by: 'relevance', resolution: 'Estimate was sent' });
      });
    });

    describe('text-note bells close once answered AND a visit is done (owner 2026-11-02, option B)', () => {
      // The bell sms-operational-actions.js recordMessageOperations raises: category alert, dedupeKey
      // sms-property-instructions:<sms_log id>, doneWhen text_note_checked, customerId in metadata.
      const SMS_LOG = uid(71);
      const textNote = (over = {}) => note({
        category: 'alert', link: `/admin/customers?customerId=${CUST}&tab=comms`,
        metadata: { triggerKey: 'sms_operational_exception', dedupeKey: `sms-property-instructions:${SMS_LOG}`, doneWhen: 'text_note_checked', customerId: CUST, sms_log_id: SMS_LOG, ...over },
      });
      const failureBell = () => note({
        category: 'alert', metadata: { triggerKey: 'sms_operational_failure', dedupeKey: `sms-operations-failed:${SMS_LOG}`, customerId: CUST, sms_log_id: SMS_LOG },
      });
      // Judge a text-note bell against the contact witnesses and the visit witness a test sets.
      const noted = async (row, bundleOver = null, visitAt = null, opts = {}) => {
        mockNoteVisits = new Map(visitAt ? [[String(row.id), visitAt]] : []);
        return judged(row, bundleOver, opts);
      };

      test('the class matches only the text-note bell', () => {
        const row = textNote();
        expect(classify(row).key).toBe('text_note_checked');
        // the older failure bell, an alert with no doneWhen, another doneWhen and another prefix never match
        expect(classify(failureBell())).toBeNull();
        expect(classify(textNote({ doneWhen: undefined }))).toBeNull();
        expect(classify(textNote({ doneWhen: 'customer_answered' }))).toBeNull();
        expect(classify(textNote({ dedupeKey: `sms-other:${SMS_LOG}` }))).toBeNull();
        expect(classify({ ...row, category: 'inbound_sms' })?.key).not.toBe('text_note_checked');
      });

      test('the emitter\'s dedupe prefix and doneWhen are the ones this class reads', () => {
        const source = require('fs').readFileSync(require.resolve('../services/sms-operational-actions'), 'utf8');
        expect(source).toContain("doneWhen: 'text_note_checked'");
        expect(source).toContain('dedupeKey: `sms-property-instructions:${message.id}`');
      });

      test('the loader reads the customer\'s witnesses (bell time as the boundary), and the visit witness for this class only', async () => {
        const row = textNote();
        const other = { ...failureBell(), id: uid(97) };
        await loadSubjects([row, other]);
        const items = mockLoadContactBundles.mock.calls[0][0];
        expect(items.map((i) => [i.id, i.kind, i.refs, i.bellAt])).toEqual([[row.id, 'customer', { customerId: CUST }, T0]]);
        expect(mockVisitsCompletedAfterBell.mock.calls[0][1]).toEqual([{ id: row.id, customerId: CUST, bellAt: T0 }]);
        // a bell with no customer id is not judged and asks for nothing
        mockLoadContactBundles.mockClear();
        mockVisitsCompletedAfterBell.mockClear();
        await loadSubjects([textNote({ customerId: undefined })]);
        expect(mockLoadContactBundles).not.toHaveBeenCalled();
        expect(mockVisitsCompletedAfterBell).not.toHaveBeenCalled();
      });

      test('closes only with a person\'s answer AND a visit done, both after the bell', async () => {
        const reason = 'Answered, and a visit after the text is done';
        for (const answer of [{ textAt: at(20) }, { backAt: at(20) }, { inAt: at(20) }, { replyAt: at(20) }]) {
          expect(await noted(textNote(), answer, at(30))).toMatchObject({ cls: 'text_note_checked', reason });
        }
        // the visit may come any day after the bell, not only the same Eastern day
        expect(await noted(textNote(), { textAt: at(20) }, at(60 * 24 * 9))).toMatchObject({ reason });
        // answered but no visit done; visit done but not answered
        expect(await noted(textNote(), { textAt: at(20) }, null)).toMatchObject({ reason: null });
        expect(await noted(textNote(), {}, at(30))).toMatchObject({ reason: null });
        expect(await noted(textNote(), null, at(30))).toMatchObject({ reason: null });
        // contact before the bell, or at the bell, is no answer
        expect(await noted(textNote(), { textAt: at(-20), backAt: at(-20), inAt: at(-20), replyAt: at(-20) }, at(30))).toMatchObject({ reason: null });
        expect(await noted(textNote(), { textAt: T0, replyAt: T0 }, at(30))).toMatchObject({ reason: null });
        // a visit done before the bell (or at it) is no visit
        expect(await noted(textNote(), { textAt: at(20) }, at(-30))).toMatchObject({ reason: null });
        expect(await noted(textNote(), { textAt: at(20) }, T0)).toMatchObject({ reason: null });
        // a booking, a quote and a bare call are not answers
        expect(await noted(textNote(), { visitAt: at(20), quote: true, visitMovedAt: at(20), staffActionAt: at(20) }, at(30))).toMatchObject({ reason: null });
      });

      test('a visit witness that fails to load is no verdict: the bell stays open and the re-arm pass leaves a closed one alone', async () => {
        mockVisitsCompletedAfterBell.mockRejectedValueOnce(new Error('boom'));
        const row = textNote();
        mockBundles = new Map([[String(row.id), bundle({ textAt: at(20) })]]);
        const data = await loadSubjects([row]);
        expect(data.contactFailed).toBe(true);
        expect(judge(classify(row), subjectFor(row, data, TODAY))).toMatchObject({ reason: null });
        const closed = closedRow(textNote(), 'Answered, and a visit after the text is done');
        mockTables.notifications = [closed];
        mockBundles = new Map([[String(closed.id), bundle({ textAt: at(20) })]]);
        mockVisitsCompletedAfterBell.mockRejectedValueOnce(new Error('boom'));
        expect((await runAdminAlertRelevanceSweep({ now: NOW_AFTER })).rearmed).toBe(0);
        expect(closed.done_at).toBeTruthy();
      });

      test('the sweep: closes with the reason; the failure bell is never touched; re-arm puts the bell back when a witness stops holding', async () => {
        const row = textNote();
        const failure = failureBell();
        mockTables.notifications = [row, failure];
        mockBundles = new Map([[String(row.id), bundle({ textAt: at(20) })], [String(failure.id), bundle({ textAt: at(20) })]]);
        mockNoteVisits = new Map([[String(row.id), at(30)], [String(failure.id), at(30)]]);
        expect(await runAdminAlertRelevanceSweep({ now: NOW_AFTER })).toMatchObject({ retired: 1, byClass: { text_note_checked: 1 } });
        expect(row).toMatchObject({ done_by: 'relevance', resolution: 'Answered, and a visit after the text is done' });
        expect(failure.done_at ?? null).toBeNull();
        // the visit is later found not to hold (e.g. reopened): the bell comes back
        mockNoteVisits = new Map();
        expect((await runAdminAlertRelevanceSweep({ now: NOW_AFTER })).rearmed).toBe(1);
        expect(row.done_at ?? null).toBeNull();
      });
    });

    describe('live_call_next_step, sms_quote_sent, and email_operational_exception closers (owner 2026-12-02)', () => {
      const SID = 'CA11111111111111111111111111111111';
      const CALL_START = new Date('2026-09-27T11:50:00Z');
      const AFTER_CALL = new Date('2026-09-27T11:55:00Z');

      test('live_call_next_step closes ONLY on visit booked or estimate handed off after call start, never on mere contact', async () => {
        const nextStepRow = note({
          category: 'live_call_next_step',
          metadata: { dedupeKey: `live-call-next-step:${SID}`, callSid: SID, customerId: CUST },
        });
        expect(classify(nextStepRow)?.key).toBe('live_call_next_step');

        // Mere call answered/texted without booking or estimate handoff stays open
        mockTables['call_log as cl'] = [{ twilio_call_sid: SID, customer_id: CUST, started_at: CALL_START }];
        mockTables.scheduled_services = [];
        mockTables.estimates = [];
        expect(await reasonFor(nextStepRow)).toEqual({ cls: 'live_call_next_step', reason: null });

        // Visit booked after call start -> closes!
        mockTables.scheduled_services = [{ customer_id: CUST, latest_created_at: AFTER_CALL }];
        expect(await reasonFor(nextStepRow)).toEqual({ cls: 'live_call_next_step', reason: 'A visit was booked' });

        // Estimate handed off after call start -> closes!
        mockTables.scheduled_services = [];
        mockTables.estimates = [{ id: EST, customer_id: CUST }];
        expect(await reasonFor(nextStepRow)).toEqual({ cls: 'live_call_next_step', reason: 'Estimate was sent' });
      });

      test('live_call_next_step also closes once every promise of the call is kept, never while one is open (owner 2026-12-27)', async () => {
        const row = note({ category: 'live_call_next_step', metadata: { dedupeKey: `live-call-next-step:${SID}`, callSid: SID, customerId: CUST } });
        mockTables['call_log as cl'] = [{ twilio_call_sid: SID, customer_id: CUST, started_at: CALL_START }];
        mockTables.scheduled_services = [];
        mockTables.estimates = [];
        mockTables.call_log = [{ id: CALL, twilio_call_sid: SID, status: 'completed' }];
        const promise = (status) => ({ id: uid(status.length), call_log_id: CALL, party: 'waves', status });
        mockTables.call_commitments = [promise('fulfilled'), promise('open')];
        expect((await reasonFor(row)).reason).toBeNull();
        mockTables.call_commitments = [promise('fulfilled'), promise('dismissed')];
        expect((await reasonFor(row)).reason).toBeNull();
        mockTables.call_commitments = [promise('fulfilled')];
        expect((await reasonFor(row)).reason).toBe('Everything promised on the call was done');
        mockTables.call_commitments = [];
        expect((await reasonFor(row)).reason).toBeNull();
      });

      test('sms_quote_sent closes on accepted/declined/archived estimate or booked visit and fails closed on shared phones', async () => {
        const smsQuoteRow = note({
          category: 'lead',
          link: `/admin/estimates?estimateId=${EST}`,
          metadata: { estimator_engine: true, smsThreadKey: 'sms:9415550199', estimateId: EST },
        });
        expect(classify(smsQuoteRow)?.key).toBe('sms_quote_sent');

        // Named estimate accepted -> closes!
        mockTables.estimates = [{ id: EST, status: 'accepted', archived_at: null, customer_id: CUST, created_at: CALL_START }];
        expect(await reasonFor(smsQuoteRow)).toEqual({ cls: 'sms_quote_sent', reason: 'Estimate was accepted' });

        // Shared phone (2 live customers holding 9415550199) with no customer_id on estimate -> stays open (fail-closed)
        mockTables.estimates = [{ id: EST, status: 'draft', archived_at: null, customer_id: null, created_at: CALL_START }];
        mockTables.customers = [
          { id: CUST, phone: '+19415550199', secondary_phone: null },
          { id: uid(99), phone: '+19415550199', secondary_phone: null },
        ];
        mockTables.scheduled_services = [{ customer_id: CUST, latest_created_at: AFTER_BELL }];
        expect(await reasonFor(smsQuoteRow)).toEqual({ cls: 'sms_quote_sent', reason: null });

        // Single customer holding phone who booked after bell creation -> closes!
        mockTables.customers = [{ id: CUST, phone: '+19415550199', secondary_phone: null }];
        expect(await reasonFor(smsQuoteRow)).toEqual({ cls: 'sms_quote_sent', reason: 'A visit was booked' });

        // Service-contact phone on a single customer (no primary phone match) -> closes!
        const unlinkedSmsQuoteRow = note({
          category: 'lead',
          link: '/admin/communications?message=SM00000000000000000000000000000099',
          metadata: { estimator_engine: true, smsThreadKey: 'sms:9415550199', estimateId: null },
        });
        mockTables.estimates = [];
        mockTables.customers = [{ id: CUST, phone: '+19415550111', secondary_phone: null, service_contact_phone: '+19415550199' }];
        expect(await reasonFor(unlinkedSmsQuoteRow)).toEqual({ cls: 'sms_quote_sent', reason: 'A visit was booked' });

        // Shared across primary phone on one customer and service_contact_phone on another -> stays open (fail-closed)
        mockTables.customers = [
          { id: CUST, phone: '+19415550111', secondary_phone: null, service_contact_phone: '+19415550199' },
          { id: uid(99), phone: '+19415550199', secondary_phone: null, service_contact_phone: null },
        ];
        expect(await reasonFor(unlinkedSmsQuoteRow)).toEqual({ cls: 'sms_quote_sent', reason: null });
      });

      test('email_operational_exception classifies email-operations-failed rows and closes when email is answered', async () => {
        const EMAIL_ID = uid(44);
        const emailRow = note({
          category: 'alert',
          metadata: {
            dedupeKey: `email-operations-failed:${EMAIL_ID}`,
            triggerKey: 'email_operational_exception',
            email_id: EMAIL_ID,
            customerId: CUST,
          },
        });
        expect(classify(emailRow)?.key).toBe('email_operational_exception');
        mockBundles = new Map([[String(emailRow.id), bundle({ replyAt: at(25) })]]);
        const data = await loadSubjects([emailRow]);
        expect(judge(classify(emailRow), subjectFor(emailRow, data, TODAY))).toEqual({
          reason: 'Answered by email',
          undo: true,
        });
      });

      test('auto_dispatch_needs_person classifies auto-dispatch-needs-person:* and closes mid-day when moved, cancelled, cleared, or gone', async () => {
        const conflictRow = note({
          category: 'schedule_conflict',
          metadata: {
            dedupeKey: `auto-dispatch-needs-person:${VISIT}:2026-10-05`,
            scheduledServiceId: VISIT,
            scheduledDate: '2026-10-05',
          },
        });
        const cls = classify(conflictRow);
        expect(cls?.key).toBe('auto_dispatch_needs_person');
        expect(cls?.rearm).toBe(false);
        expect(typeof cls?.onRetired).toBe('function');

        // Still confirmed on the conflict date with window -> stays open
        mockTables['scheduled_services as ss'] = [visit({ id: VISIT, status: 'confirmed', service_date: '2026-10-05', window_start: '09:00:00' })];
        expect(await reasonFor(conflictRow)).toEqual({ cls: 'auto_dispatch_needs_person', reason: null });

        // Customer moved visit to a new date -> closes immediately
        mockTables['scheduled_services as ss'] = [visit({ id: VISIT, status: 'confirmed', service_date: '2026-10-12', window_start: '09:00:00' })];
        expect(await reasonFor(conflictRow)).toEqual({ cls: 'auto_dispatch_needs_person', reason: 'Visit moved off the conflict date' });

        // Visit cancelled or completed -> closes
        mockTables['scheduled_services as ss'] = [visit({ id: VISIT, status: 'cancelled', service_date: '2026-10-05', window_start: '09:00:00' })];
        expect(await reasonFor(conflictRow)).toEqual({ cls: 'auto_dispatch_needs_person', reason: 'Visit is no longer pending or confirmed' });

        // Arrival window cleared -> closes
        mockTables['scheduled_services as ss'] = [visit({ id: VISIT, status: 'confirmed', service_date: '2026-10-05', window_start: null })];
        expect(await reasonFor(conflictRow)).toEqual({ cls: 'auto_dispatch_needs_person', reason: 'Visit no longer has an arrival window' });

        // Visit deleted -> closes
        mockTables['scheduled_services as ss'] = [];
        expect(await reasonFor(conflictRow)).toEqual({ cls: 'auto_dispatch_needs_person', reason: 'Visit is gone' });

        // onRetired marks title RESOLVED_TITLE so auto-dispatch standingNoticeKeys allows same-date re-ring
        mockTables.notifications = [{
          ...conflictRow,
          recipient_type: 'admin',
          done_by: 'relevance',
          done_at: new Date('2026-10-05T12:00:00Z'),
          title: 'Visit conflict',
          detail: 'old detail',
        }];
        await cls.onRetired(conflictRow, 'Visit is gone');
        expect(mockTables.notifications[0]).toMatchObject({
          title: 'Visit placement alert resolved',
          detail: null,
        });
      });

      test('sms_reply passes both latestInboundSid and displayed twilioSid (extraSids) to contact witnesses', async () => {
        const smsRow = note({
          category: 'inbound_sms',
          link: `/admin/communications?thread=${CUST}&message=SM-displayed`,
          metadata: {
            triggerKey: 'sms_reply',
            dedupeKey: `sms-thread:${CUST}`,
            payload: { threadId: CUST, twilioSid: 'SM-displayed', latestInboundSid: 'SM-react-latest' },
          },
        });
        mockLoadContactBundles.mockClear();
        await loadSubjects([smsRow]);
        expect(mockLoadContactBundles).toHaveBeenCalledWith(
          [expect.objectContaining({
            id: smsRow.id,
            kind: 'sms',
            refs: { sid: 'SM-react-latest', extraSids: ['SM-displayed'], customerId: CUST },
          })],
          expect.any(Object),
        );
      });

      test('held lead_webhook draft on new_lead bell is not retired by suppressed sends or other-property quotes, only by a real same-property handoff', async () => {
        const heldEstId = uid(610);
        const leadId = uid(611);
        const propA = uid(612);
        const propB = uid(613);
        const bell = note({
          id: uid(614),
          category: 'new_lead',
          created_at: T0,
          metadata: { triggerKey: 'new_lead', payload: { leadId, customerId: CUST, draftEstimateId: heldEstId } },
        });
        mockTables.leads = [{ id: leadId, deleted_at: null, customer_id: CUST, estimate_id: null, status: 'new', converted_at: null, phone: null }];
        const heldDraft = {
          id: heldEstId,
          source: 'lead_webhook',
          status: 'draft',
          sent_at: null,
          archived_at: null,
          accepted_at: null,
          declined_at: null,
          customer_id: CUST,
          property_id: propA,
          address: '100 Main St, Parrish, FL 34219',
          created_at: T0,
          estimate_data: { automation: { draftEstimateAutomation: { status: 'manual_review_required', quoteRequired: true } } },
        };

        // 1. Suppressed send (sent_at stamped, no delivery witness) -> bell stays open so draft-review-reminder can fire.
        mockTables.estimates = [
          heldDraft,
          {
            id: uid(615), customer_id: CUST, owner_customer_id: CUST, property_id: propA,
            address: '100 Main St, Parrish, FL 34219', sent_at: at(10), handed_off_at: null, archived_at: null,
          },
        ];
        expect(await reasonFor(bell)).toEqual({ cls: 'new_lead', reason: null });

        // 2. Delivered estimate for a DIFFERENT property -> bell stays open.
        mockTables.estimates = [
          heldDraft,
          {
            id: uid(616), customer_id: CUST, owner_customer_id: CUST, property_id: propB,
            address: '999 Other Rd, Sarasota, FL 34236', sent_at: at(10), handed_off_at: at(10), archived_at: null,
          },
        ];
        expect(await reasonFor(bell)).toEqual({ cls: 'new_lead', reason: null });

        // 3. Delivered estimate BEFORE the newer inquiry's bell (even after an older inherited draft's created_at) -> stays open.
        const laterBell = note({
          id: uid(618),
          category: 'new_lead',
          created_at: at(20),
          metadata: { triggerKey: 'new_lead', payload: { leadId, customerId: CUST, draftEstimateId: heldEstId } },
        });
        mockTables.estimates = [
          heldDraft,
          {
            id: uid(617), customer_id: CUST, owner_customer_id: CUST, property_id: propA,
            address: '100 Main St, Parrish, FL 34219', sent_at: at(10), handed_off_at: at(10), archived_at: null,
          },
        ];
        expect(await reasonFor(laterBell)).toEqual({ cls: 'new_lead', reason: null });

        // 4. Genuine delivered estimate for the SAME property after both draft creation and bell -> retires as Estimate was sent.
        expect(await reasonFor(bell)).toEqual({ cls: 'new_lead', reason: 'Estimate was sent' });
      });
    });
  });
});
