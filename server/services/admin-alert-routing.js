// Which admin rows belong to Claude's queue instead of the owner's bell (owner ruling 2026-10-26,
// "ok go"; docs/admin-notifications.md section 5).
//
// Three kinds of row go to Claude:
//   1. A reminder bell from a Claude job on the owner's Mac (~/ops-oneshots/lib/bell.js stamps
//      metadata.opsJob). The job marks an owner ask with metadata.opsWho = 'person'; that one stays
//      in the bell (a gate flip for the owner's gates, a money ask). Every other opsJob row is Claude's.
//   2. An engineering fault of ours: a table of named classes below, matched by category plus the
//      emitter's dedupeKey prefix (or a metadata field when the emitter writes no dedupeKey).
//   3. A list Claude works through by itself, or that a job on the owner's Mac already handles, in the
//      same table with its own severity: the daily AI-test list the Claude labeler grades (owner
//      2026-11-02, "yes": not the owner's to-do), and the list of website posts that wait for a terminal
//      draft (owner 2026-11-02, "A": the 9:15 AM blog-run job on the Mac writes them).
//
// A routed row is stamped who = 'claude' and claudeQueue = <class>, so `needs-me --who claude` and
// the Mac dispatcher list it. Engineering faults, FYIs, explicit Activity-only jobs (metadata.feed = 'activity'),
// and the automated-list classes are written Activity-only (metadata.feed = 'activity', read by
// NotificationService.excludeActivityOnlyFromBell). Non-FYI ops-job asks stay visible in the main admin bell
// unless the caller explicitly passed feed = 'activity' (owner 2026-12-04, "main bell"). NotificationService.create
// and notifyAdmin call stampClaudeQueue.
//
// This module is pure except for the gate read. It never contacts a customer.
const logger = require('./logger');

// Rows a customer reached us through, or that carry a customer's own words, are never routed.
// Nor is an ops_digest row (owner 2026-09-11: ACT/FIX exceptions from the Mac ops checks stay in the bell).
const CUSTOMER_CONTACT_CATEGORIES = new Set([
  'inbound_sms', 'inbound_email', 'missed_call', 'voicemail_callback', 'new_lead',
]);

// Named classes. Small and named on purpose: the seed of a later alert catalog.
// A class matches when the row's category equals `category` and either its dedupeKey starts with
// `dedupeKeyPrefix` or every `meta` field equals the row's metadata field. An engineering fault is
// broken; a class that is not a fault names its own `severity`.
const CLAUDE_QUEUE_CLASSES = Object.freeze([
  {
    name: 'sms-draft-canary',
    // sms-draft-canary.js raiseFailing: raiseAdminAlert('system', ..., { dedupeKey: 'sms-draft-canary:<route>' })
    category: 'system',
    dedupeKeyPrefix: 'sms-draft-canary:',
  },
  {
    name: 'ops-reminder-broken',
    // ~/ops-oneshots/lib/fail-bell.js: "Reminder job failed: <job>", dedupeKey 'ops-reminder-broken:<job>:<date>'
    category: 'system',
    dedupeKeyPrefix: 'ops-reminder-broken:',
  },
  {
    name: 'siteone-programs-failed',
    // procurement/siteone-programs-check.js: "System — SiteOne programs check failed", dedupeKey 'siteone-programs-failed:<YYYY-MM>'
    category: 'system',
    dedupeKeyPrefix: 'siteone-programs-failed:',
  },
  {
    name: 'external-heartbeat',
    // external-job-heartbeat-watch.js: "System — Check why the daily plan sweep did not run",
    // dedupeKey 'external-heartbeat:<job>:<lastSuccess|never>', who 'claude'.
    category: 'system',
    dedupeKeyPrefix: 'external-heartbeat:',
  },
  {
    name: 'gbp-sync-degraded',
    // google-business.js _notifyDegradedSync: "Google review sync degraded for X", "Google review removal
    // reconcile failing for X", "Google reviews: some rows did not save at X". No dedupeKey; one metadata.reason.
    category: 'review',
    meta: { reason: 'gbp_sync_degraded' },
  },
  {
    name: 'gbp-sync-health-escalation',
    // google-business.js _maybeEscalateReviewSyncHealth: the "Review sync health escalation [...]" marker row.
    // Its ops_digest twin (category ops_digest) is NOT matched: ops_digest rows stay where they are.
    category: 'review',
    meta: { opsKey: 'gbp-sync-health' },
  },
  {
    name: 'typed-decisions-review',
    // typed-decisions/daily-review-item.js: the 8:05 AM list of AI-test cases with no grade yet,
    // dedupeKey 'typed-decisions-review:<day>'. Not a fault: an FYI the Claude labeler works through.
    category: 'typed_decisions',
    dedupeKeyPrefix: 'typed-decisions-review:',
    severity: 'fyi',
  },
  {
    name: 'content-terminal-due',
    // content/terminal-writer.js raiseTerminalDue: "Content — write N website posts in the terminal". Not a
    // fault: the 9:15 AM blog-run job on the owner's Mac writes these drafts (owner 2026-11-02, "A"), so the
    // row is fyi (no Claude tab is opened for it). The emitter stamps metadata.terminalDue only while its
    // quiet switch is on; the owner's bell gets its own row when the terminal stops handling the list.
    category: 'content',
    meta: { terminalDue: 'claude' },
    severity: 'fyi',
  },
  {
    name: 'dictation-health',
    // dictation-health.js: voice dictation keeps failing, dedupeKey 'dictation-health:<lane>:<day>' (owner 2026-12-24: Claude fixes it)
    category: 'system',
    dedupeKeyPrefix: 'dictation-health:',
  },
]);

const metaOf = (value) => {
  if (typeof value === 'string') {
    try { return JSON.parse(value) || {}; } catch { return {}; }
  }
  return value && typeof value === 'object' ? value : {};
};

// A row about a customer: the ids a customer-tied emitter writes (top level or in a trigger payload).
function carriesCustomer(meta) {
  const payload = metaOf(meta.payload);
  return [meta.customerId, meta.customer_id, meta.threadId, payload.customerId, payload.customer_id, payload.threadId]
    .some((v) => v !== undefined && v !== null && String(v).trim() !== '');
}

// The routing verdict for one row about to be written (or already open): null = stays in the bell,
// else { className, severity }. Pure: no gate read. `dedupeKey` defaults to metadata.dedupeKey.
function classifyClaudeQueue({ category, metadata, dedupeKey } = {}) {
  const meta = metaOf(metadata);
  if (CUSTOMER_CONTACT_CATEGORIES.has(category) || category === 'ops_digest') return null;
  // A registry event (triggerKey) or a customer-tied row is never Claude's, whatever stamps it carries.
  if (meta.triggerKey || carriesCustomer(meta)) return null;
  const key = String(dedupeKey ?? meta.dedupeKey ?? '');

  if (typeof meta.opsJob === 'string' && meta.opsJob.trim() && meta.opsWho !== 'person') {
    // A reminder that asks someone to act is work (needs-you); a report with nothing to do is fyi.
    return { className: 'ops-job', severity: meta.opsKind === 'fyi' ? 'fyi' : 'needs-you' };
  }
  const hit = CLAUDE_QUEUE_CLASSES.find((c) => c.category === category && (
    (c.dedupeKeyPrefix && key.startsWith(c.dedupeKeyPrefix))
    || (c.meta && Object.entries(c.meta).every(([k, v]) => meta[k] === v))
  ));
  return hit ? { className: hit.name, severity: hit.severity || 'broken' } : null;
}

// Dropped faults (owner 2026-11-02, "build all"). The bell policy writes NO row for an
// alert it silences, so a fault the code itself marks "Claude fixes this" vanished: the property-lookup canary
// failed for weeks with no row anywhere. The two drop points (NotificationService.create and
// triggerNotification) write such an alert to Claude's queue instead. Only an alert the policy would drop is
// rescued: nothing that rings today stops ringing, and nothing new rings.
//   1. A trigger-registry alert whose rule says who 'claude' (notification-triggers.js). Named here on purpose;
//      admin-alert-routing.test.js checks the two lists below against the registry, so a new who 'claude' rule
//      needs a decision here.
//   2. A category that is our own fault by nature: a platform credential that expired or fails (token-health.js).
// A customer-tied alert is never rescued, and neither is a customer-contact category.
const CLAUDE_FAULT_TRIGGERS = Object.freeze([
  'property_lookup_canary_failed',
  'seo_sync_failed',
  'event_sources_unhealthy',
]);
// Registry rules that say who 'claude' but stay out, with the reason.
const CLAUDE_FAULT_TRIGGERS_LEFT_OUT = Object.freeze({
  internal_admin_alert: 'a general alert: its text can be anything, a forwarded customer text included',
  service_report_delivery_failed: "about one customer's report: the owner decides what that customer hears",
  service_report_pdf_failed: "about one customer's report: the owner decides what that customer hears",
  service_report_token_mint_failed: "about one customer's report: the owner decides what that customer hears",
});
const CLAUDE_FAULT_CATEGORIES = Object.freeze({ token_alert: 'token-alert' });

// A rescue also refuses the technician-scope customer id (scopeCustomerId), top level or in either payload, not only
// carriesCustomer's ids.
const tiedToCustomer = (meta, payload) => carriesCustomer(meta)
  || carriesCustomer({ payload })
  || [meta.scopeCustomerId, payload.scopeCustomerId, metaOf(meta.payload).scopeCustomerId]
    .some((v) => v !== undefined && v !== null && String(v).trim() !== '');

// The verdict for an alert the bell policy is about to drop: null = dropped as today, else { className, severity }.
// `payload` is a registry event's raw payload (before sanitizing). Pure.
function classifyClaudeFault({ category, triggerKey, metadata, payload } = {}) {
  const meta = metaOf(metadata);
  if (CUSTOMER_CONTACT_CATEGORIES.has(category) || category === 'ops_digest') return null;
  if (tiedToCustomer(meta, metaOf(payload))) return null;
  const key = String(triggerKey ?? meta.triggerKey ?? '');
  if (key) return CLAUDE_FAULT_TRIGGERS.includes(key) ? { className: key, severity: 'broken' } : null;
  const className = CLAUDE_FAULT_CATEGORIES[category];
  return className ? { className, severity: 'broken' } : null;
}

// Whether a Claude-queue row stays Activity-only (off the owner's main bell).
// Owner 2026-12-04 ("main bell"): non-FYI ops-job asks stay visible in the main bell unless the emitter explicitly
// set feed: 'activity' (e.g. Dec 3 quieted daily jobs like appt-sweep-ask). Every fyi ops-job and every other
// Claude-queue class (faults, sent-to-claude, typed-decisions-review, content-terminal-due) stays Activity-only.
function isActivityOnlyClaudeQueue({ className, severity, feed } = {}) {
  if (className !== 'ops-job') return true;
  return severity === 'fyi' || feed === 'activity';
}

// The fields a routed row carries. `claudeQueue` names the class (audit, and the marker the refresh merge reads).
const claudeQueuePatch = ({ className, severity }, meta = null) => ({
  ...(isActivityOnlyClaudeQueue({ className, severity, feed: metaOf(meta).feed }) ? { feed: 'activity' } : {}),
  who: 'claude',
  severity,
  claudeQueue: className,
});

// Already stamped by an earlier step of the same write (notifyAdmin, then create).
const isStamped = (meta) => Boolean(meta && meta.claudeQueue && (
  meta.feed === 'activity'
  || (meta.who === 'claude' && meta.severity === 'needs-you'
    && !isActivityOnlyClaudeQueue({ className: meta.claudeQueue, severity: meta.severity, feed: meta.feed }))
));

// A row the owner sent to Claude with the bell's or the Ask box's "Send to Claude" carries this class, and `sentToClaude`
// says when, by whom and about whom. The buttons were removed 2026-12-24, so nothing here writes it any more; rows sent
// before then keep it until they are closed.
const SENT_TO_CLAUDE_CLASS = 'sent-to-claude';
const SENT_FIELDS = ['feed', 'who', 'severity', 'claudeQueue', 'sentToClaude'];

// A refresh of a row the owner sent to Claude keeps the fields the send set while the row is open, whatever the new
// emission carries: the emitter still updates its text, but the row never moves back to the bell by itself. A done row
// keeps nothing, so the same alert raised again after Claude closed it is news for the bell. Pure; never throws.
function keepSentToClaude(existing, existingMeta, metadata) {
  const meta = metaOf(existingMeta);
  if (meta.claudeQueue !== SENT_TO_CLAUDE_CLASS || !meta.sentToClaude || existing?.done_at != null) return metadata;
  const kept = Object.fromEntries(SENT_FIELDS.filter((k) => k in meta).map((k) => [k, meta[k]]));
  return { ...metaOf(metadata), ...kept };
}

// The metadata to write for an admin row: the same object when the row stays in the bell (no
// match, already stamped), else a copy with the Claude-queue fields. Never throws.
function stampClaudeQueue({ category, metadata, dedupeKey }) {
  try {
    if (!metadata || typeof metadata !== 'object' || isStamped(metadata)) return metadata;
    const verdict = classifyClaudeQueue({ category, metadata, dedupeKey });
    if (!verdict) return metadata;
    logger.info('[claude-queue] routed', { category, className: verdict.className });
    return { ...metadata, ...claudeQueuePatch(verdict, metadata) };
  } catch { return metadata; }
}

// At a drop point: the metadata to write instead of dropping (a copy stamped for Claude's queue, so create()
// writes it Activity-only and never asks the bell policy again), or null = drop as today. Never throws.
function rescueClaudeFault({ category, triggerKey, metadata, payload }) {
  try {
    const verdict = classifyClaudeFault({ category, triggerKey, metadata, payload });
    if (!verdict) return null;
    logger.info('[claude-queue] rescued a dropped fault', { category, className: verdict.className });
    return { ...metaOf(metadata), ...claudeQueuePatch(verdict) };
  } catch { return null; }
}

const PAGE = 500;
const SAMPLE = 5;

// The one-time mover: open (done_at empty) admin rows the routing above would send to Claude, written
// before the routing went live (2026-10-26). Visibility only: it sets the same fields a new row gets and leaves read state,
// done state, title, body and link alone, so nothing rings. A row already off the bell (feed 'activity')
// is stamped for Claude without moving. A row whose metadata changed between the read and the write is skipped
// (`changedSinceRead`). Dry run by default.
// `onlyIds` narrows the scan to the given rows (tests use it so a run never touches other rows in a shared database).
async function rerouteOpenRows(conn, { execute = false, onlyIds = null } = {}) {
  const byClass = {};
  const samples = {};
  const planned = []; // { id, patch, snapshot }: the metadata each row was classified with
  let scanned = 0;
  let after = null;
  // Cheap SQL pre-filter (an ops job stamp, or a category a fault class uses); classifyClaudeQueue decides.
  const classCategories = [...new Set(CLAUDE_QUEUE_CLASSES.map((c) => c.category))];
  for (;;) {
    const query = conn('notifications')
      .where({ recipient_type: 'admin' }).whereNull('done_at')
      .whereRaw("COALESCE(metadata->>'claudeQueue', '') = ''")
      .where((q) => q.whereRaw("COALESCE(metadata->>'opsJob', '') <> ''").orWhereIn('category', classCategories))
      .orderBy('id', 'asc').limit(PAGE)
      .select('id', 'category', 'title', 'metadata');
    if (after) query.where('id', '>', after);
    if (Array.isArray(onlyIds)) query.whereIn('id', onlyIds);
    const page = await query;
    for (const row of page) {
      scanned += 1;
      const verdict = classifyClaudeQueue({ category: row.category, metadata: row.metadata });
      if (!verdict) continue;
      byClass[verdict.className] = (byClass[verdict.className] || 0) + 1;
      (samples[verdict.className] = samples[verdict.className] || []);
      if (samples[verdict.className].length < SAMPLE) samples[verdict.className].push({ id: row.id, title: String(row.title).slice(0, 80) });
      planned.push({ id: row.id, patch: JSON.stringify(claudeQueuePatch(verdict, row.metadata)), snapshot: JSON.stringify(row.metadata ?? null) });
    }
    if (page.length < PAGE) break;
    after = page[page.length - 1].id;
  }
  const total = planned.length;
  let moved = 0;
  if (execute && total) {
    await conn.transaction(async (trx) => {
      for (const { id, patch, snapshot } of planned) {
        // Fenced on the exact metadata the row was classified with (the relevance sweep's sameVersion idea), not
        // on a row lock an emitter could wait behind. A refresh since the read (a reminder that became an owner
        // ask, a changed class) changes the metadata, so the row is skipped and counted, never patched blind.
        moved += await trx('notifications').where({ id, recipient_type: 'admin' }).whereNull('done_at')
          .whereRaw('metadata IS NOT DISTINCT FROM ?::jsonb', [snapshot])
          .update({ metadata: trx.raw("COALESCE(metadata, '{}'::jsonb) || ?::jsonb", [patch]) });
      }
    });
  }
  const changedSinceRead = execute ? total - moved : 0;
  return { execute, scanned, matched: total, moved, changedSinceRead, byClass, samples };
}

module.exports = {
  CLAUDE_QUEUE_CLASSES,
  CUSTOMER_CONTACT_CATEGORIES,
  CLAUDE_FAULT_TRIGGERS,
  CLAUDE_FAULT_TRIGGERS_LEFT_OUT,
  CLAUDE_FAULT_CATEGORIES,
  SENT_TO_CLAUDE_CLASS,
  keepSentToClaude,
  isActivityOnlyClaudeQueue,
  classifyClaudeQueue,
  classifyClaudeFault,
  stampClaudeQueue,
  rescueClaudeFault,
  rerouteOpenRows,
};
