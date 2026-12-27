// The one reader for "what is open". Owner and Claude sessions read the same list, each
// item in the shape of docs/admin-notifications.md section 2: what it is about, what would
// clear it, and who may act. Read-only, no LLM. Two sources: open admin notification rows (the bell's and the Activity feed's)
// and the dashboard's standing conditions. A source that fails reports a warning; the
// other still answers (CLAUDE.md rule 6).
const db = require('../models/db');
const logger = require('./logger');
const NotificationService = require('./notification-service');
const { computeDashboardAlerts } = require('./dashboard-alerts');
const { refsFromRow } = require('./admin-alert-relevance');
const { customersForAlerts } = require('./admin-alert-customer');
const { decisionLines } = require('./customer-decisions');
const { AREAS, SEVERITIES, WHO, SUBJECT_TYPES, cutAtWord, firstSentence } = require('./admin-alert-compose');
const { legacyKindFromTitle } = require('./agent-activity');
const { TRIGGER_REGISTRY } = require('./notification-triggers');
const { SENT_TO_CLAUDE_CLASS } = require('./admin-alert-routing');
const { resolveStandingOwnership, resolveAlertDeadline } = require('../config/needs-me-ownership');
const { etDateString } = require('../utils/datetime-et');

const DAILY_STANDING_IDS = new Set(['payments_failed_today', 'calls_unmapped_today', 'closeout_gaps_today']);
// First-observed fallback anchor for brand-new count-only standing alerts
// before the 5-minute dashboard-alerts cron writes dashboard_alert_state (or
// daily standing alerts on a new Eastern day before the cron ticks).
const standingFirstObserved = new Map();

function resolveStandingAnchor(alert, todayET, now) {
  const id = String(alert.id || '');
  if (alert.oldestCreatedAt) {
    standingFirstObserved.set(id, { date: todayET, iso: alert.oldestCreatedAt });
    return alert.oldestCreatedAt;
  }
  const existing = standingFirstObserved.get(id);
  if (existing && (!DAILY_STANDING_IDS.has(id) || existing.date === todayET)) {
    return existing.iso;
  }
  const iso = (now instanceof Date ? now : new Date()).toISOString();
  standingFirstObserved.set(id, { date: todayET, iso });
  return iso;
}

function pruneStandingObserved(alerts, failures) {
  const keep = new Set((alerts || []).map((a) => String(a.id)));
  for (const f of failures || []) {
    if (f?.id) keep.add(String(f.id));
    for (const id of f?.alertIds || []) keep.add(String(id));
  }
  for (const id of standingFirstObserved.keys()) {
    if (!keep.has(id)) standingFirstObserved.delete(id);
  }
}

const DEFAULT_LIMIT = 200;
const ROW_CAP = 500; // most items one response returns
const PAGE_SIZE = 500;
const DETAIL_CHARS = 2000; // the full ops_digest finding, bounded
const WHY_FROM_DETAIL_CHARS = 200;
const ACTIVITY_FEED_LINK_RE = /^\/admin\/agents\?tab=activity\b/;

// Legacy rows (raw emitters that predate the rule) carry no area. First match wins;
// anything unlisted is System. Inferred, so the row is flagged `derived`.
const AREA_BY_CATEGORY = [
  [/^(inbound_sms|inbound_email|missed_call|voicemail_callback|comms|communications)$/, 'Comms'],
  [/^(new_lead|lead)/, 'Leads'],
  [/^estimate/, 'Estimates'],
  [/^(payment|billing|dispute|payout)/, 'Billing'],
  [/^(schedule|appointment|service)/, 'Schedule'],
  [/^(customer|visit_prep_photos)/, 'Customers'],
  [/^inventory/, 'Inventory'],
  [/^(content|newsletter|knowledge|review)/, 'Content'],
  [/^(system|agents|token_alert|credential|ops_digest)/, 'System'],
];
// A standing condition's area, from the admin page its link opens. Matched on
// the whole link: /admin/pipeline hosts both Leads and Estimates, told apart by
// its tab (the old /admin/leads and /admin/estimates routes redirect there).
const AREA_BY_PATH = [
  [/^\/admin\/pipeline\/?\?(.*&)?tab=leads(&|$)/, 'Leads'],
  [/^\/admin\/pipeline(\/|\?|$)/, 'Estimates'],
  [/^\/admin\/(invoices|billing)/, 'Billing'],
  [/^\/admin\/communications/, 'Comms'],
  [/^\/admin\/customers/, 'Customers'],
  [/^\/admin\/inventory/, 'Inventory'],
  [/^\/admin\/(dispatch|schedule)/, 'Schedule'],
  [/^\/admin\/leads/, 'Leads'],
  [/^\/admin\/estimates/, 'Estimates'],
  [/^\/admin\/(reviews|blog|seo|knowledge|social-media|content|newsletter)(\/|\?|$)/, 'Content'],
];
const areaFrom = (table, text) => (table.find(([re]) => re.test(String(text || ''))) || [])[1] || 'System';

const SEVERITY_RANK = { broken: 0, 'needs-you': 1 };

function parseMeta(value) {
  if (typeof value === 'string') {
    try { return JSON.parse(value) || {}; } catch { return {}; }
  }
  return value && typeof value === 'object' ? value : {};
}

const validSubject = (s) => s && typeof s.type === 'string' && s.id != null && String(s.id).trim() !== '';

// What a legacy row is about, from the ids its emitter already wrote (top level or
// payload) and its deep link. The record the fix is made on comes first.
function legacySubject(row, meta) {
  const payload = parseMeta(meta.payload);
  const refs = refsFromRow(row);
  const pick = (...keys) => keys.map((k) => meta[k] ?? payload[k]).find((v) => (typeof v === 'string' && v.trim()) || Number.isFinite(v));
  const hit = [
    ['visit', refs.visitId], ['invoice', pick('invoiceId', 'invoice_id')], ['estimate', refs.estimateId],
    ['lead', refs.leadId], ['call', pick('callLogId', 'call_log_id')], ['customer', pick('customerId', 'customer_id')],
  ].find(([, id]) => id);
  return hit ? { type: hit[0], id: String(hit[1]) } : null;
}

// An ops_digest row's action kind: the stamped metadata.kind, else the Activity feed's own
// reading of the legacy title prefix (FIX:/ACT:/[Review]; FYI:/OK:/anything else is info).
const digestKind = (row, meta) => meta.kind || legacyKindFromTitle(String(row.title || ''));

// A digest for the fyi audience (or kind) is information, never work: severity fyi, left out
// of the list.
// A registry event whose declared rule severity is fyi (a payment received, a job
// completed) is a fact, not work: fyi, left out.
function legacySeverity(row, meta) {
  if (TRIGGER_REGISTRY[meta.triggerKey]?.rule?.severity === 'fyi') return 'fyi';
  if (row.category !== 'ops_digest') return 'needs-you';
  if (meta.audience === 'fyi') return 'fyi';
  const kind = digestKind(row, meta);
  if (kind === 'FIX') return 'broken';
  return kind === 'ACT' || kind === 'REVIEW' ? 'needs-you' : 'fyi';
}

// The whole finding, bounded. Engineering digests keep the diagnosis only here (body can be null).
function boundedDetail(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text) return null;
  return text.length <= DETAIL_CHARS ? text : `${text.slice(0, DETAIL_CHARS - 1).trimEnd()}\u2026`;
}

// The first line's first sentence (the compose rule's own cut), for a row with no body.
function whyFromDetail(detail) {
  const line = String(detail || '').split('\n').map((l) => l.trim()).find(Boolean) || '';
  return line ? cutAtWord(firstSentence(line), WHY_FROM_DETAIL_CHARS) : null;
}

// An ops_digest row opens its full report in the Activity feed, focused on this row.
function digestLinks(row) {
  if (row.category !== 'ops_digest') return { link: row.link || null };
  const focused = `/admin/agents?tab=activity&focus=${encodeURIComponent(row.id)}`;
  if (!row.link) return { link: focused };
  if (ACTIVITY_FEED_LINK_RE.test(row.link)) return { link: `${row.link}${row.link.includes('?') ? '&' : '?'}focus=${encodeURIComponent(row.id)}` };
  return { link: row.link, reportLink: focused };
}

// A row's area when it carries none: its link names the work page (estimates,
// dispatch, communications, ...), so a recognized page wins over the category,
// which is often a generic 'system'. The category is the fallback.
function inferredArea(row) {
  if (row.link) {
    const fromLink = areaFrom(AREA_BY_PATH, String(row.link));
    if (fromLink !== 'System') return fromLink;
  }
  return areaFrom(AREA_BY_CATEGORY, row.category);
}

// A row the owner sent from the bell ("Send to Claude") is marked `sent`: the Mac launcher gives it its own terminal tab.
const sentMark = (meta) => (meta.claudeQueue === SENT_TO_CLAUDE_CLASS ? { sent: true } : {});

// A sent row is shown by trusted facts only (Codex security reviews on #7498): its own text can carry words a customer,
// a vendor or a model wrote, and Claude's queue never shows them. Its terminal tab reads the alert itself, as data. Only
// the fields this read carries are replaced (the first pass reads no body or detail).
function sentAlertView(row, meta) {
  if (meta.claudeQueue !== SENT_TO_CLAUDE_CLASS) return row;
  const stamped = meta.sentToClaude?.kind;
  const kind = typeof stamped === 'string' && /^[a-z0-9][a-z0-9_-]{0,63}$/.test(stamped) ? stamped : row.category;
  const shown = { ...row, title: `Sent to Claude from the bell (${kind})` };
  if ('body' in row) shown.body = null;
  if ('detail' in row) shown.detail = null;
  return shown;
}

function mapAlertRow(stored, now) {
  const meta = parseMeta(stored.metadata);
  const row = sentAlertView(stored, meta);
  // Composed only with ALL its parts, a valid allowlisted subject included:
  // raiseAdminAlert keeps the other fields when it drops an invalid subject,
  // and such a row is still partly inferred (derived).
  // Each structured part stands on its own: raiseAdminAlert keeps the valid
  // ones when it drops an invalid subject. Only a missing part is inferred,
  // and the row is `derived` when ANY part was.
  const has = {
    area: AREAS.includes(meta.area),
    severity: SEVERITIES.includes(meta.severity),
    who: WHO.includes(meta.who),
    doneWhen: typeof meta.doneWhen === 'string',
    subject: !!validSubject(meta.subject) && SUBJECT_TYPES.includes(meta.subject.type),
  };
  // A pre-brevity digest kept its whole report in body (agent-activity reads it the
  // same way): that report is the detail, and why is its first sentence.
  const legacyDigestBody = row.category === 'ops_digest' && !row.detail && row.body;
  // Unsorted: a raw notifyAdmin row with no stamped severity that is neither a
  // digest (kind / title prefix) nor a registry event (triggerKey). Nothing says
  // whether it is work or a note, so it is listed apart, after the known work,
  // with no guessed severity, and kept out of the totals (owner 2026-10-01).
  const unsorted = !has.severity && row.category !== 'ops_digest' && !TRIGGER_REGISTRY[meta.triggerKey];
  const detail = boundedDetail(legacyDigestBody ? row.body : row.detail);
  const area = has.area ? meta.area : inferredArea(row);
  const rawWho = has.who ? meta.who : (row.category === 'ops_digest' && meta.audience === 'engineering' ? 'claude' : 'person');
  const deadline = resolveAlertDeadline({ area, category: row.category, who: rawWho, createdAt: row.created_at, metadata: meta, now });
  return {
    kind: 'alert',
    id: row.id,
    category: row.category,
    area,
    headline: row.title,
    why: (!legacyDigestBody && row.body) || whyFromDetail(detail),
    detail,
    severity: has.severity ? meta.severity : unsorted ? null : legacySeverity(row, meta),
    unsorted,
    ...digestLinks(row),
    subject: has.subject ? { type: meta.subject.type, id: meta.subject.id } : legacySubject(row, meta),
    doneWhen: has.doneWhen ? meta.doneWhen : null,
    who: deadline.who,
    slaHours: deadline.slaHours,
    dueAt: deadline.dueAt,
    overdue: deadline.overdue,
    defaultAction: deadline.defaultAction,
    holdReason: deadline.holdReason,
    derived: !Object.values(has).every(Boolean),
    activityOnly: meta.feed === 'activity',
    ...sentMark(meta),
    createdAt: row.created_at,
    readAt: row.read_at || null,
    metadata: { dedupeKey: meta.dedupeKey || null, triggerKey: meta.triggerKey || null },
  };
}

// A standing condition clears itself at zero (docs/admin-notifications.md section 1).
// Ownership and SLA come from config/needs-me-ownership.js (owner 2026-11-28: AI default
// owner + deadlines, keeping only the short hold list for a person).
function mapStanding(alert, now) {
  const ownership = resolveStandingOwnership(alert.id, { oldestCreatedAt: alert.oldestCreatedAt || null, now });
  return {
    kind: 'standing',
    id: `live:${alert.id}`,
    area: areaFrom(AREA_BY_PATH, String(alert.href || '')),
    headline: alert.label,
    why: null,
    // Each person or bill in the count, with the next step.
    ...(alert.detail ? { detail: alert.detail } : {}),
    severity: 'needs-you',
    // The dashboard check this count comes from.
    subject: { type: 'check', id: String(alert.id) },
    count: alert.count,
    // Dollar exposure where the queue has one (overdue invoices, expiring estimates, MRR at risk).
    amount: Number.isFinite(alert.amount) ? alert.amount : null,
    link: alert.href || null,
    doneWhen: 'count_zero',
    who: ownership.who,
    slaHours: ownership.slaHours,
    dueAt: ownership.dueAt,
    overdue: ownership.overdue,
    defaultAction: ownership.defaultAction,
    holdReason: ownership.holdReason,
    // Standing conditions are first-class, not legacy rows with inferred parts.
    // Keep createdAt null so keyset pagination keeps standing items at STANDING_TS;
    // dueAt and overdue carry the oldest-member deadline separately.
    derived: false,
    createdAt: null,
    members: alert.members || null,
  };
}

// Every open row, walked newest first in (created_at, id) keyset pages — the
// bell's own order, served by notifications_admin_open_keyset_idx: area, severity and who are judged in JS, so
// a newest-N read would drop an older open finding from a filtered list and its totals.
// No cap: the walk selects only what classifying and ordering need (title,
// link, metadata, times), so every open row joins ONE global order; the long
// body/detail text is read afterwards for the returned page alone (withText).
const LIGHT_COLUMNS = ['id', 'category', 'title', 'link', 'metadata', 'created_at', 'read_at'];
async function openAlertRows(role, technicianId = null, fullAccess = false) {
  // Activity-only rows (feed 'activity': engineering findings, quiet standing digests) are
  // included on purpose: the bell never shows them, but they are open work, and the
  // engineering ones are the Claude work. Each carries activityOnly: true.
  // Owner-only rows (metadata.ownerOnly: cash-forecast alerts, owner Claude ideas/copies)
  // are visible only when `fullAccess` is explicitly true (fail-closed, matching the bell
  // and Activity feeds).
  const rows = [];
  let after = null;
  for (;;) {
    const query = NotificationService.scopeAdminFeedToRole(db('notifications').where({ recipient_type: 'admin' }), role, technicianId);
    if (after) query.whereRaw('(created_at, id) < (?::timestamptz, ?::uuid)', [after.at, after.id]);
    if (!fullAccess) query.whereRaw("COALESCE(metadata->>'ownerOnly', '') <> 'true'");
    // The cron's persisted dashboard_alert rows echo the standing conditions below.
    // A digest its check already resolved (metadata.resolved, stamped before done_at
    // existed) is closed even when no done_at was ever written for it.
    const page = await query.whereNull('done_at')
      .whereRaw("COALESCE(metadata->>'triggerKey', '') <> 'dashboard_alert'")
      .whereRaw("COALESCE(metadata->>'resolved', '') <> 'true'")
      .orderByRaw('created_at DESC, id DESC').limit(PAGE_SIZE)
      // created_at::text keeps the microseconds a JS Date would round away, so
      // rows sharing a millisecond are never skipped or repeated.
      .select(...LIGHT_COLUMNS, db.raw('created_at::text AS created_at_cursor'));
    rows.push(...page);
    if (page.length < PAGE_SIZE) return rows;
    const last = page[page.length - 1];
    after = { at: last.created_at_cursor, id: last.id };
  }
}

// The returned page's alert items, re-mapped with their body/detail text.
async function withText(page, rowsById, now = new Date(), role = 'admin') {
  const ids = page.filter((item) => item.kind === 'alert').map((item) => item.id);
  if (!ids.length) return page;
  const text = new Map((await db('notifications').whereIn('id', ids).select('id', 'body', 'detail', 'metadata'))
    .map((r) => [String(r.id), r]));
  const alerts = page.filter((item) => item.kind === 'alert').map((item) => {
    const t = text.get(String(item.id)) || {};
    const row = { ...rowsById.get(String(item.id)), body: t.body ?? null, detail: t.detail ?? null };
    // The metadata read with the words: a thread row can be rewritten between the two reads.
    if (t.metadata) row.metadata = t.metadata;
    return row;
  });
  // A technician reads the same copy as in the bell list: no card details, no call content.
  const shown = !role || role === 'admin' ? alerts : await require('./notification-triggers').technicianRowCopies(alerts, db);
  const byId = new Map(shown.map((row) => [String(row.id), row]));
  return page.map((item) => (item.kind === 'alert' ? mapAlertRow(byId.get(String(item.id)), now) : item));
}

// The returned page's alert items with the id of the customer each is about (`customer: { id }`), read from the record
// behind the alert (admin-alert-customer.js): a customer id the row names, else the one behind its visit, estimate,
// invoice, lead or call. Only the id (Codex security review on #7498): a customer sets their own name, so a name never
// goes into Claude's context from here. A session that reports on an alert reads the name from the record, as data (owner
// 2026-11-02: "if it's in the terminal, I still want to be able to say what customer is this").
async function withCustomers(page, rowsById) {
  const rows = page.filter((item) => item.kind === 'alert').map((item) => rowsById.get(String(item.id))).filter(Boolean);
  if (!rows.length) return page;
  const customers = await customersForAlerts(db, rows);
  return page.map((item) => {
    const id = item.kind === 'alert' ? customers.get(String(item.id))?.id : null;
    return id ? { ...item, customer: { id } } : item;
  });
}

// What the owner already decided about that customer (customer-decisions.js), so nobody is told to do the opposite. Admins only. A sent row
// keeps to trusted facts (sentAlertView), and these lines hold typed words, so it goes without them.
// The list still answers when they cannot be read, and says so.
async function withOwnerDecisions(page, warnings, role = 'admin') {
  if (role !== 'admin') return page;
  const lines = await decisionLines(db, page.map((item) => item.customer?.id)).catch((err) => {
    logger.error(`[needs-me] owner decisions for the page failed: ${err.message}`);
    warnings.push({ source: 'customer_decisions', error: 'unavailable' });
    return new Map();
  });
  return page.map((item) => (!item.sent && lines.has(String(item.customer?.id)) ? { ...item, ownerSaid: lines.get(String(item.customer.id)) } : item));
}

// Exact: `claude` is what Claude may fix alone. `either` (Claude drafts, a person approves)
// is its own filter and never rides along with `claude`.
const whoMatches = (filter, who) => !filter || filter === who;

// One total order, the same on every call: severity (broken first), then
// newest, then id. A standing condition has no time; it sorts first within its
// severity at a fixed point, so a cursor never moves under it.
const STANDING_TS = Number.MAX_SAFE_INTEGER;
// Unsorted rows rank after every known severity: the work list first, then them.
const UNSORTED_RANK = 9;
const sortKey = (item) => [item.unsorted ? UNSORTED_RANK : (SEVERITY_RANK[item.severity] ?? 1),
  item.createdAt ? new Date(item.createdAt).getTime() : STANDING_TS, String(item.id)];
function compareKeys(a, b) {
  return (a[0] - b[0]) || (b[1] - a[1]) || (a[2] < b[2] ? 1 : a[2] > b[2] ? -1 : 0);
}
const compareItems = (a, b) => compareKeys(sortKey(a), sortKey(b));
const encodeCursor = (key) => Buffer.from(JSON.stringify(key)).toString('base64url');
// A cursor from `next`; anything else is null (the route answers 400).
function decodeCursor(raw) {
  if (typeof raw !== 'string' || !raw) return null;
  try {
    const key = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
    const ok = Array.isArray(key) && key.length === 3 && Number.isFinite(key[0]) && Number.isFinite(key[1]) && typeof key[2] === 'string';
    return ok ? key : null;
  } catch { return null; }
}

async function listNeedsMe({ who, area, limit, role, technicianId = null, after = null, fullAccess = false } = {}) {
  const generatedAt = new Date();
  const rowsById = new Map();
  const warnings = [];
  let items = [];
  const attempt = async (source, load) => {
    try { items = items.concat(await load()); } catch (err) {
      logger.error(`[needs-me] ${source} failed: ${err.message}`);
      warnings.push({ source, error: 'unavailable' });
    }
  };
  await attempt('notifications', async () => {
    const rows = await openAlertRows(role, technicianId, fullAccess);
    for (const r of rows) rowsById.set(String(r.id), r);
    return rows.map((r) => mapAlertRow(r, generatedAt));
  });
  // Standing conditions carry finance totals and owner-only links: admin only, like the bell overlay.
  if (!role || role === 'admin') {
    await attempt('dashboard_alerts', async () => {
      const result = await computeDashboardAlerts();
      // computeDashboardAlerts fail-softs per generator: a queue that threw is missing from
      // `alerts`, so say which one instead of reporting a quiet dashboard.
      for (const failure of result.failures || []) {
        warnings.push({ source: 'dashboard_alerts', generator: failure.id, error: 'unavailable' });
      }
      const todayET = etDateString(generatedAt);
      const standingAlerts = result.alerts || [];
      pruneStandingObserved(standingAlerts, result.failures);
      return standingAlerts.map((a) => mapStanding(
        { ...a, oldestCreatedAt: resolveStandingAnchor(a, todayET, generatedAt) },
        generatedAt,
      ));
    });
  }

  const matching = items
    .filter((item) => item.severity !== 'fyi' && whoMatches(who, item.who) && (!area || item.area === area))
    .sort(compareItems);
  const sorted = matching.filter((item) => !item.unsorted);
  const tally = (key) => sorted.reduce((acc, item) => ({ ...acc, [item[key]]: (acc[item[key]] || 0) + 1 }), {});
  const max = Math.min(Math.max(parseInt(limit, 10) || DEFAULT_LIMIT, 1), ROW_CAP);
  // Keyset paging over the same total order: strictly after the cursor's item.
  const remaining = after ? matching.filter((item) => compareKeys(sortKey(item), after) > 0) : matching;
  let page = remaining.slice(0, max);
  try { page = await withText(page, rowsById, generatedAt, role); } catch (err) {
    // The list still answers; its alerts just lack their why/detail text.
    logger.error(`[needs-me] text for the page failed: ${err.message}`);
    warnings.push({ source: 'notifications', error: 'text_unavailable' });
  }
  try { page = await withCustomers(page, rowsById); } catch (err) {
    // The list still answers; its alerts just lack the customer id.
    logger.error(`[needs-me] customer ids for the page failed: ${err.message}`);
    warnings.push({ source: 'notifications', error: 'customers_unavailable' });
  }
  page = await withOwnerDecisions(page, warnings, role);
  return {
    generatedAt: generatedAt.toISOString(),
    // total and counts are the known work; unsorted rows are counted on their own.
    total: sorted.length,
    unsortedTotal: matching.length - sorted.length,
    counts: { byArea: tally('area'), byWho: tally('who'), bySeverity: tally('severity') },
    items: page,
    next: remaining.length > page.length ? encodeCursor(sortKey(page[page.length - 1])) : null,
    warnings,
  };
}

module.exports = {
  listNeedsMe,
  mapAlertRow,
  mapStanding,
  decodeCursor,
  openAlertRows,
  _resetStandingObserved: () => standingFirstObserved.clear(),
};
