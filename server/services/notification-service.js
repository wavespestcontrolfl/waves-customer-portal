const db = require('../models/db');
const logger = require('./logger');

// A failure log line for the notification writers carries only a fixed code /
// constraint — never err.message: a Knex error echoes the SQL and its bound
// values, which for a bell is the notification body (customer names and
// addresses). Behavior (return value / throw) at every call site is unchanged.
function safeErrorSummary(err) {
  const bits = [err ? (err.code || err.name || 'error') : 'error'];
  if (err && err.constraint) bits.push(`constraint=${err.constraint}`);
  return bits.filter(Boolean).join(' ');
}
const { qualifyNotificationLink } = require('./notification-links');
const { isInternalTestCustomerId } = require('./internal-test-customers');
const { stampClaudeQueue, rescueClaudeFault, keepSentToClaude, isActivityOnlyClaudeQueue, SENT_TO_CLAUDE_CLASS } = require('./admin-alert-routing');
const { alertLevel } = require('./admin-alert-levels');
const { hideTurnedDown, listedColumn, forWhoOpenedTheGroup } = require('./alert-choice-scope');

const CUSTOMER_PREFERENCE_KEYS = new Set([
  'appointment_confirmation',
  'service_reminder_72h',
  'service_reminder_24h',
  'tech_en_route',
  'tech_arrived',
  'service_completed',
  'payment_confirmation_sms',
  // Weather/property advisories (property-alerts engine). Column exists
  // since 20260401000104_notification_prefs_enhanced, default true.
  'weather_alerts',
]);

// The customer an admin row is about, whichever shape wrote it. A trigger row
// keeps it in metadata.payload: customerId, customer_id, threadId (sms_reply),
// or scopeCustomerId (the two service report alerts, which must not switch on
// the internal-test mute). A row written straight through notifyAdmin keeps it
// in metadata (customerId or customer_id). Empty text counts as no customer.
const NOTIFICATION_CUSTOMER_ID_SQL = `NULLIF(COALESCE(metadata->>'customerId', metadata->>'customer_id', metadata->'payload'->>'customerId', metadata->'payload'->>'customer_id', metadata->'payload'->>'threadId', metadata->'payload'->>'scopeCustomerId'), '')`;

// Admin-feed role scoping, FAIL CLOSED: the persisted admin bell is shared
// (one recipient-less row) and carries owner-only content — estimate and
// finance alerts with customer names and amounts, plus adminRoleOnly
// triggers linking to requireAdmin surfaces. A NON-ADMIN reader therefore
// sees ONLY rows whose triggerKey is explicitly marked techVisible in the
// registry; everything else — including legacy rows with no metadata — is
// hidden and its read state untouchable. Lazy require avoids the
// notification-triggers ↔ notification-service cycle. A caller that passes
// no role (internal jobs, tests) sees the full feed, unchanged.
function scopeAdminFeedToRole(query, role, technicianId = null) {
  if (!role || role === 'admin') return query;
  let keys = [];
  try {
    const { TRIGGER_REGISTRY } = require('./notification-triggers');
    keys = Object.entries(TRIGGER_REGISTRY)
      .filter(([, trigger]) => trigger.techVisible)
      .map(([key]) => key);
  } catch (err) {
    logger.warn(`[notifications] role-scope registry load failed: ${err.message}`);
  }
  if (!keys.length) {
    // No tech-visible triggers resolvable → non-admin sees nothing.
    return query.whereRaw('1 = 0');
  }
  const scoped = query.whereRaw(
    `COALESCE(metadata->>'triggerKey', '') IN (${keys.map(() => '?').join(', ')})`,
    keys,
  );
  // GATE_TECH_LOGIN_PRIVACY: a technician login sees an alert only for a
  // customer on its own route (owner 2026-10-25, the Communications routes'
  // rule). An alert with no customer is the office's (owner 2026-11-04): an
  // unknown caller's voicemail, a phone failure to a number no one customer
  // owns, the one-hour pager's list and the overdue watchdog's summary. That
  // holds whether or not the caller names a technician; a caller that passes
  // no technicianId keeps the key-only scope for customer rows.
  if (role === 'technician' && require('../config/feature-gates').techLoginPrivacyLive?.()) {
    const customerRows = scoped.whereRaw(`${NOTIFICATION_CUSTOMER_ID_SQL} IS NOT NULL`);
    if (!technicianId) return customerRows;
    const { technicianCustomerIdsSubquery } = require('./technician-visit-scope');
    const ownCustomers = technicianCustomerIdsSubquery({ techRole: 'technician', technicianId }, db)
      .clearSelect().select(db.raw('scheduled_services.customer_id::text'));
    return customerRows.whereIn(db.raw(NOTIFICATION_CUSTOMER_ID_SQL), ownCustomers);
  }
  return scoped;
}

// Activity-only rows (metadata.feed === 'activity' — deliverOpsDigest stamps
// this for a non-owner audience, admin-alerts-brevity scope 2026-09-28)
// never reach the admin BELL: not its list, not its unread count, not
// mark-all-read. They still show in the Agents → Activity feed, which reads
// notifications directly and does not go through these helpers. Deliberately
// NOT folded into scopeAdminFeedToRole above: that helper also scopes
// markReadAdmin (mark-one-read by id), which the Activity feed's own Review
// link relies on to clear a row the feed itself can see.
function excludeActivityOnlyFromBell(query) {
  return query.whereRaw("COALESCE(metadata->>'feed', '') <> 'activity'");
}

// Content version of an admin row: an md5 over everything the bell shows
// (title, body, link, detail, metadata). notifyAdmin's refreshOnDedupe can
// rewrite a standing row in place while keeping its id and read state, so an
// id alone cannot say WHICH text an admin saw. The bell list returns this as
// `version`; a Done click sends it back and markAdminDone only marks the row
// done while the content is still that version. The ONE definition: every
// reader and the fence must agree on it. No `updated_at` column exists.
// A JSON array, not a joined string: field boundaries and NULL-vs-empty stay
// distinct, so two different contents never share a version.
// Does this customer (bound twice: unified rows, then legacy-only rows) still
// have an unread inbound text? Same two sources the thread read looks at:
// unified messages on any of their conversations, and recent legacy sms_log rows
// that never got a unified twin (older ones were initialised unread and never
// mirrored, so they do not count).
// Hidden recruiting replies (message_type job_*, utils/recruiting-thread-scope.js)
// are not the customer's texts and never ring this bell, so they never hold it open.
const { RECRUITING_MESSAGE_TYPE_PREFIX_LIKE } = require('../utils/recruiting-thread-scope');
const NOT_RECRUITING_SQL = (col) => `(${col} IS NULL OR ${col} NOT LIKE '${RECRUITING_MESSAGE_TYPE_PREFIX_LIKE}%')`;
const CUSTOMER_UNREAD_INBOUND_SQL = `(
  EXISTS (SELECT 1 FROM messages um JOIN conversations uc ON uc.id = um.conversation_id
    WHERE uc.customer_id = ? AND um.channel = 'sms' AND um.direction = 'inbound'
      AND ${NOT_RECRUITING_SQL('um.message_type')}
      AND (um.is_read = false OR um.is_read IS NULL))
  OR EXISTS (SELECT 1 FROM sms_log ul WHERE ul.customer_id = ? AND ul.direction = 'inbound'
      AND ${NOT_RECRUITING_SQL('ul.message_type')}
      AND ul.created_at > NOW() - interval '30 days' AND (ul.is_read = false OR ul.is_read IS NULL)
      AND NOT EXISTS (SELECT 1 FROM messages tw WHERE tw.twilio_sid = ul.twilio_sid AND tw.channel = 'sms'))
)`;

// The lead reminders' once-only stamps (lead-call-reminder.js leadCallReminderAt, new-lead-reminder.js newLeadRealertAt,
// and its per-lead record newLeadRealertLeads):
// bookkeeping the bell never shows, so they are left out of the version. A stamp that lands after an admin opened the
// bell then never refuses that admin's Done (409 changed). The reminders fence their own writes on the whole metadata
// (lead-reminder-sweep.js). A row without these keys keeps the version it had. Only an object can carry them: any other
// metadata (null, an array, a scalar) is hashed as stored, because `-` on a JSON scalar is an error.
const REMINDER_STAMP_KEYS = Object.freeze(['leadCallReminderAt', 'newLeadRealertAt', 'newLeadRealertLeads', 'voicemailCallbackReminderAt', 'draftReviewReminderAt', 'draftReviewReminderDrafts']);
const VERSIONED_METADATA_SQL = `CASE WHEN jsonb_typeof(metadata) = 'object' THEN metadata${REMINDER_STAMP_KEYS.map((key) => ` - '${key}'`).join('')} ELSE metadata END`;
const NOTIFICATION_VERSION_SQL = `md5(jsonb_build_array(title, body, link, detail, ${VERSIONED_METADATA_SQL})::text)`;
// Where a row sits in the admin bell. 0 = metadata.severity is 'needs-you'; 1 = no severity label
// (an older or unconverted alert stays above known FYI rows); 2 = any other severity. Inside a rank: newest first.
const BELL_RANK_SQL = "(CASE WHEN metadata->>'severity' = 'needs-you' THEN 0 WHEN COALESCE(metadata->>'severity', '') = '' THEN 1 ELSE 2 END)";

// The done state (docs/admin-notifications.md section 4.3, owner ruling
// 2026-09-30): read is not done. A done admin row leaves the bell whether a
// person marked it or the condition it was about cleared. done_by names who
// (an admin user id, 'claude', or a system component); resolution is one
// plain line of what fixed it. markAdminDone is the one id-addressed writer;
// the emitters that close a row inside their own fenced UPDATE spread
// doneColumns into it instead. An auto-close selects rows by the condition it
// judged and `done_at IS NULL`, never by read state (a row someone opened is
// still open work), and passes keepExisting: done_at, resolution and read_at
// are then COALESCEd, so a person's own read and done time stand; done_by
// names the latest closer (see doneColumns).
const MAX_RESOLUTION_CHARS = 200;
const DONE_CLEARED = { done_at: null, done_by: null, resolution: null };

// A PERSON closed the row: done_by is a technician/admin id (a uuid; plain
// digits too, for legacy ids) or 'claude' (an agent acting for a person).
// Anything else is a system component ('episodes', 'relevance', 'ops-crons',
// 'supersede', 'dispatch', 'backfill', ...). Only a person's Done can be put
// back: a system close leaves state behind that a reopen cannot restore (an
// ops digest keeps metadata.resolved, its dedupeKey is dropped, ...).
const PERSON_DONE_BY_SQL = "(done_by ~ '^[0-9]+$' OR done_by ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' OR done_by = 'claude')";

// The quiet fall-off rule's closer (admin-alert-retention.js, owner 2026-11-04: "IF THE ALERT IS
// OVER 3 DAYS OLD,, IT SHOULD FALL OFF"). A system close, but a plain one: the row keeps its dedupeKey and
// every other state, so a person can put it back. The owner page promises Reopen for these rows.
const QUIET_FALL_OFF_DONE_BY = 'quiet-72h';
// metadata.quietHoldFrom: stamped by a Reopen. The fall-off rule counts it as activity, so a reopened
// alert gets 72 more hours before it can fall off again. A ringing refresh drops it (rungAt says it all).
const QUIET_HOLD_KEY = 'quietHoldFrom';

// Whose close a Reopen button may undo, and which done rows another SYSTEM closer may take over
// (openToCloser): a person's close, or the quiet fall-off's. PERSON_DONE_BY_SQL keeps its meaning ("a
// person closed it") for every other caller (the proofreader's personHeld, cancellation-processor, the
// relevance sweep's own reading of a hold); only these two decisions widen.
const REOPENABLE_DONE_BY_SQL = `(${PERSON_DONE_BY_SQL} OR done_by = '${QUIET_FALL_OFF_DONE_BY}')`;

// A QUIET refresh of a standing row writes its metadata from the row it read earlier. A Reopen that committed between
// that read and this write stamped quietHoldFrom (the earlier read cannot have it), so the write keeps the DATABASE
// row's hold in SQL, atomically: the merged JSON loses any hold it carries, then the row's own current hold goes back
// in. A ringing refresh (second binding true) drops the hold, as it always did. jsonb_exists is the function behind
// the `?` operator, which knex would read as a binding.
const KEEP_DB_HOLD_SQL = `(?::jsonb - '${QUIET_HOLD_KEY}') || CASE WHEN ?::boolean THEN '{}'::jsonb WHEN jsonb_exists(metadata, '${QUIET_HOLD_KEY}') THEN jsonb_build_object('${QUIET_HOLD_KEY}', metadata -> '${QUIET_HOLD_KEY}') ELSE '{}'::jsonb END`;

function cleanResolution(text) {
  const plain = String(stripEmoji(text) || '').replace(/\s+/g, ' ').trim();
  return plain ? truncateAtWord(plain, MAX_RESOLUTION_CHARS) : null;
}

function doneColumns({ by, resolution = null, at = new Date(), keepExisting = false, conn = db }) {
  const columns = { done_at: at, done_by: String(by).slice(0, 64), resolution: cleanResolution(resolution) };
  if (!keepExisting) return columns;
  return {
    done_at: conn.raw('COALESCE(done_at, ?::timestamptz)', [columns.done_at]),
    // done_by is the LATEST closer, not COALESCEd: a system close of a row a
    // person already marked done now owns it (the condition really cleared,
    // and its state — a resolved digest, a dropped dedupeKey — is not what a
    // reopen could restore), so PERSON_DONE_BY_SQL refuses its reopen. The
    // first done_at, the person's resolution and their read still stand.
    done_by: columns.done_by,
    // A quiet fall-off row taken over by a real close carries the new closer's words, not "No new activity".
    resolution: conn.raw(`CASE WHEN done_by = '${QUIET_FALL_OFF_DONE_BY}' THEN ?::text ELSE COALESCE(resolution, ?::text) END`, [columns.resolution, columns.resolution]),
    read_at: conn.raw('COALESCE(read_at, ?::timestamptz)', [columns.done_at]),
  };
}

// The JS twin of PERSON_DONE_BY_SQL, for a `by` the caller already holds.
const UUID_DONE_BY_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function isPersonDoneBy(by) {
  const text = String(by ?? '');
  return /^[0-9]+$/.test(text) || UUID_DONE_BY_RE.test(text) || text === 'claude';
}
// The JS twin of REOPENABLE_DONE_BY_SQL.
function isReopenableDoneBy(by) {
  return isPersonDoneBy(by) || String(by ?? '') === QUIET_FALL_OFF_DONE_BY;
}

// The ONE row selection every SYSTEM closer uses for its closing UPDATE (a
// closer that spreads doneColumns with keepExisting). doneColumns makes the
// latest closer the owner, so a system close of a row a PERSON already marked
// Done must be able to reach that row: otherwise the person's done_by survives
// and their stale Reopen brings an obsolete alert back. Selects rows that are
// not done, OR done by a person (the system takes ownership exactly once: a
// row any system component already closed is left alone, so a sweep never
// rewrites history on each run). done_by NULL on a done row is treated as
// not-a-person (COALESCE), so it is left alone too. A closer that is itself
// a person's action (`by` a person: markAdminDone) keeps the plain
// done_at IS NULL, so a second Done writes nothing. Not for PROBES that ask
// "is there still an open bell the office could act on": those stay
// whereNull('done_at'). Columns are unqualified, like doneColumns' own.
function openToCloser(query, by) {
  if (isPersonDoneBy(by)) return query.whereNull('done_at');
  // A quiet fall-off close is reopenable like a person's, so a real close of the subject takes it over too.
  return query.where((q) => q.whereNull('done_at').orWhereRaw(`COALESCE(${REOPENABLE_DONE_BY_SQL}, false)`));
}

// `scheduledServiceId` (app property scope, PR 3): the five appointment keys
// follow the visit's NON-primary saved property (enforced under
// GATE_APP_PROPERTY_TEXTS, shadow-logged otherwise). Unknown = not sent.
async function customerPreferenceEnabled(customerId, preferenceKey, { scheduledServiceId = null } = {}) {
  if (!preferenceKey) return true;
  if (!CUSTOMER_PREFERENCE_KEYS.has(preferenceKey)) {
    logger.error(`[notifications] Unknown customer preference key: ${preferenceKey}`);
    return false;
  }

  try {
    const PropertyTexts = require('./property-notification-prefs');
    // Only the five appointment keys are property-owned; the resolver needs
    // the whole toggle set of the customer row to compare against.
    const propertyOwned = !!scheduledServiceId && PropertyTexts.APPOINTMENT_TOGGLES.includes(preferenceKey);
    let prefs = await db('notification_prefs')
      .where({ customer_id: customerId })
      .first(...(propertyOwned ? [...new Set([...PropertyTexts.PROPERTY_PREF_COLUMNS, preferenceKey])] : [preferenceKey]));
    if (propertyOwned) {
      prefs = await PropertyTexts.prefsForVisit(prefs, customerId, scheduledServiceId, 'bell');
    }
    return !prefs || prefs[preferenceKey] !== false;
  } catch (err) {
    // Preference lookup uncertainty must not become an unwanted native push.
    logger.warn(`[notifications] Customer preference lookup failed (${preferenceKey}): ${err.message}`);
    return false;
  }
}

async function existingCustomerNotification(customerId, dedupeKey, connection = db) {
  if (!dedupeKey) return null;
  return connection('notifications')
    .where({ recipient_type: 'customer', recipient_id: customerId })
    .whereRaw("metadata->>'dedupeKey' = ?", [dedupeKey])
    .first();
}

// No emojis in admin notification text (owner ruling 2026-07-30) — enforced
// centrally here so every call site (trigger registry, direct notifyAdmin,
// legacy alert strings, quoted customer text) is covered without a per-site
// sweep. Customer-facing notifications are untouched.
const { stripEmoji } = require('../utils/strip-emoji');

// Admin brevity guard (owner rulings 2026-09-28 and 2026-09-30): an admin
// BODY over this length is cut to one sentence rather than left to run on for
// a screen-length jargon dump — MAX_ADMIN_BODY_CHARS matches the scope doc's
// "one sentence, 110 characters or less" rule — and the full original moves to
// `detail`, so no text is lost. Live for EVERY admin category unless
// ADMIN_BODY_GUARD_ALL is killed (feature-gates.js adminBodyGuardAllLive);
// killed, only `ops_digest` (DIGEST_CATEGORY below) is cut and every other
// category is stored byte-for-byte and merely LOGGED when its body runs long.
// `detail` is read back in two places: the bell's "Show full text" on any
// non-digest row (client NotificationBell.jsx; the bell list endpoint returns
// the whole row) and the Agents → Activity feed for `ops_digest` rows
// (services/agent-activity.js). The TITLE is never cut for ANY category (see
// MAX_ADMIN_TITLE_CHARS) — several senders dedupe/refresh by an exact title
// lookup against the stored row (google-business.js's "Review sync health
// escalation [...]" signature marker and its per-location review-request
// title); a title this guard silently shortened
// would never match that probe again and the alert would re-ring on every run.
// ops-digest.js composes its OWN ≤60-char headline before this guard ever
// sees it, so that path is unaffected either way.
const DIGEST_CATEGORY = 'ops_digest'; // written by services/ops-digest.js and routes/ops-digest-ingest.js
const MAX_ADMIN_TITLE_CHARS = 80; // logged when exceeded; never enforced by cutting
const MAX_ADMIN_BODY_CHARS = 110; // enforced (cut into detail) for every admin category; ops_digest only when ADMIN_BODY_GUARD_ALL is killed

// Cuts `text` to at most `max` chars, breaking on the last word boundary
// inside the budget and appending an ellipsis — never mid-word, never over
// `max`. A string with no space inside the budget just hard-cuts (still
// never exceeds `max`).
function truncateAtWord(text, max) {
  const s = String(text || '');
  if (s.length <= max) return s;
  const ellipsis = '…';
  const budget = Math.max(max - ellipsis.length, 0);
  let cut = s.slice(0, budget);
  const lastSpace = cut.lastIndexOf(' ');
  if (lastSpace > 0) cut = cut.slice(0, lastSpace);
  return `${cut.trimEnd()}${ellipsis}`;
}

// ADMIN_BODY_GUARD_ALL through its canonical reader, asked at call time. A
// reader that is missing or throws reads as LIVE: create() swallows its own
// errors and returns null, so a failed gate read here would silently drop the
// alert it was only meant to shorten.
function bodyGuardAllLive() {
  try {
    const reader = require('../config/feature-gates').adminBodyGuardAllLive;
    return typeof reader === 'function' ? reader() !== false : true;
  } catch {
    return true;
  }
}

// A multi-line list body ("Follow-ups overdue:\n• item\n• item") cuts at its
// first line break when that first line alone leaves room for the ellipsis;
// anything else (one long line) is a plain word-boundary cut.
function cutAdminBody(body) {
  const trimmed = body.trim();
  const firstLine = trimmed.split(/\r?\n/)[0].trim();
  if (firstLine.length < MAX_ADMIN_BODY_CHARS && firstLine.length < trimmed.length) {
    return `${firstLine.replace(/[\s:;,]+$/, '')}…`;
  }
  return truncateAtWord(body, MAX_ADMIN_BODY_CHARS);
}

// Admin-only: cuts an over-length BODY (see the block above for which
// categories) and moves the full original into `detail`. A caller-supplied
// detail is kept ALONGSIDE the full body (full body first), unless it already
// contains it verbatim. The TITLE is never cut for any category (see
// MAX_ADMIN_TITLE_CHARS above) — only logged, so an offender can be found
// without breaking a sender's own exact-title dedupe/refresh probe. Never logs
// title/body text — they carry customer names — only the category.
// Multi-line inbound customer texts would otherwise break at the first line
// break ("Hi Waves…") or render jagged lines in the Bell list (owner ruling 2026-12-07).
// Collapse whitespace for the preview while keeping the full multi-line text in detail.
function flattenWhitespace(text) {
  return String(text || '').replace(/[\r\n]+/g, ' ').replace(/\s{2,}/g, ' ').trim();
}

function detailIncludesBody(detail, body) {
  if (!detail) return false;
  return detail.includes(body) || flattenWhitespace(detail).includes(flattenWhitespace(body));
}

function collapseInboundSmsPreview(category, body, detail) {
  if (category !== 'inbound_sms' || typeof body !== 'string' || !/[\r\n]/.test(body)) {
    return { body, detail };
  }
  const nextDetail = detailIncludesBody(detail, body) ? detail : [body, detail].filter(Boolean).join('\n\n');
  return { body: flattenWhitespace(body), detail: nextDetail };
}

function applyAdminBrevityGuard({ category, title, body, detail }) {
  const collapsed = collapseInboundSmsPreview(category, body, detail || null);
  let nextBody = collapsed.body;
  let nextDetail = collapsed.detail;
  let trimmed = false;
  if (typeof title === 'string' && title.length > MAX_ADMIN_TITLE_CHARS) {
    logger.info(`[notifications] admin title over ${MAX_ADMIN_TITLE_CHARS} chars (${category || 'notification'})`);
  }
  if (typeof nextBody === 'string' && nextBody.length > MAX_ADMIN_BODY_CHARS) {
    const allLive = bodyGuardAllLive();
    if (category === DIGEST_CATEGORY || allLive) {
      nextBody = allLive ? cutAdminBody(nextBody) : truncateAtWord(nextBody, MAX_ADMIN_BODY_CHARS);
      nextDetail = detailIncludesBody(nextDetail, body)
        ? nextDetail
        : [body, nextDetail].filter(Boolean).join('\n\n');
      trimmed = true;
    } else {
      logger.info(`[notifications] admin body over ${MAX_ADMIN_BODY_CHARS} chars (${category || 'notification'})`);
    }
  }
  if (trimmed) logger.info(`[notifications] brevity guard trimmed admin ${category || 'notification'}`);
  return { title, body: nextBody, detail: nextDetail };
}

// Emoji-strip THEN brevity-cut, admin rows only — one function so create()
// and notifyAdmin's refresh comparison (which must judge "did the content
// change?" on the SAME normalized text) never drift apart.
function normalizeAdminNotificationText({ category, title, body, detail }) {
  const strippedTitle = stripEmoji(title) || title;
  const strippedBody = stripEmoji(body) || null;
  // `detail` is admin notification text too — the bell and the Activity feed
  // render it — so the no-emoji rule covers it like title/body (codex r2 P2
  // on #5236).
  const strippedDetail = stripEmoji(detail) || null;
  return applyAdminBrevityGuard({ category, title: strippedTitle, body: strippedBody, detail: strippedDetail });
}

// Bell-routing stamps an ops digest carries in metadata (ops-digest.js
// digestRowFields); a change to any of them is a real refresh.
const ROUTING_METADATA_KEYS = ['kind', 'audience', 'feed'];
// Ring-only-on-change stamps (admin-alerts-ring-v2 follow-up): a refresh
// confined to THESE fields — count/newCount growing, or itemKeys naming a
// different item — must still trigger the refresh and its ringOnRefresh
// evaluation, or a swapped item behind unchanged title/body/link never
// re-bells. Deliberately NOT folded into ROUTING_METADATA_KEYS: that list
// feeds the audience-flip check in mergeRefreshMetadata below, which has
// nothing to do with these.
const RING_METADATA_KEYS = ['count', 'newCount', 'itemKeys', 'itemSetHash'];

// Did this emission change anything a standing keyed row shows, routes by,
// or rings on?
// refreshQuietClosed (opt-in): the quiet policy closed the standing row, so an identical
// emission still enters the refresh branch and lets ringOnRefresh decide whether it comes back.
// A row the quiet policy or the nightly retention sweep closed, never a person's close.
// 'retention' = admin-alert-retention RETENTION_BY (the nightly age30 / fyi7 sweep); an older close of an opted-in row
// by that sweep is recovered the same way as a quiet close.
const AGED_OUT_DONE_BY = new Set([QUIET_FALL_OFF_DONE_BY, 'retention']);
const closedByQuietPolicy = (row) => Boolean(row.done_at) && AGED_OUT_DONE_BY.has(row.done_by);

function standingRowChanged(existing, { versionChanged, nextTitle, nextBody, nextLink, detailChanged, routingChanged, ringMetadataChanged, refreshQuietClosed }) {
  return (refreshQuietClosed && closedByQuietPolicy(existing)) || versionChanged || existing.title !== nextTitle || existing.body !== nextBody
    || existing.link !== nextLink || detailChanged || routingChanged || ringMetadataChanged;
}

// notifyAdmin's refreshOnDedupe branch (admin-alerts-ring scope 2026-09-28):
// omitted `ringOnRefresh` (null/undefined) defaults to true — byte-identical to the
// pre-existing "any content change re-bells" behavior — while explicit `false` stays quiet.
async function resolveRingOnRefresh(ringOnRefresh, existing, existingMeta) {
  if (typeof ringOnRefresh === 'function') return ringOnRefresh(existing, existingMeta);
  return ringOnRefresh !== false;
}

// Not ringing: keep the row's current bell visibility — `feed`/`quiet` are
// dropped from this refresh's own metadata so existingMeta's values stand,
// while every other field still merges normally. EXCEPT an audience flip
// (owner<->engineering, codex r3 follow-up): that changes which surface the
// row belongs to at all, not merely whether it rings, so its `feed` (and
// whatever `quiet` this emission carries alongside it) always applies even
// on a quiet refresh — a FIX->ACT flip must never leave the owner's action
// hidden behind a stale feed:'activity'.
//
// Ringing: this refresh clears read_at, so it must also be visible — AND
// its own last-ring stamp advances (`rungAt`, admin-alerts-ring-v2
// follow-up: findPriorRungRow's 7-day baseline is measured from the last
// ring, not this row's original created_at). Two corrections on top of the
// straight `{...existingMeta, ...metadata}` merge, chosen by the MERGED
// audience (never a cached one — an audience flip lands in `metadata` above
// this call):
//   - owner, or no audience at all (the plain refreshOnDedupe shape most
//     callers outside ops-digest.js use, which never sets `audience`), and
//     the merged object still says quiet:true: a caller that precomputed
//     quiet from a different baseline (the ingest route's 7-day lookback
//     can find this very row) would otherwise ring a row hidden behind
//     feed:'activity' — clear both to restore the owner bell feed.
//     Already-false quiet is left alone (nothing to correct).
//   - a DEFINED non-owner audience (engineering/fyi): `quiet` never applies
//     to these rows at all — drop it outright rather than carry over a
//     stale `true` this row inherited from when it was still an owner row
//     (a FIX<->ACT flip under the SAME dedupeKey, gbp-sync-health). `feed`
//     is left exactly as this emission composed it ('activity', its own
//     value) — never forced.
function mergeRefreshMetadata(existingMeta, metadata, shouldRing, opts = {}) {
  const merged = mergeRefreshMetadataByRing(existingMeta, metadata, shouldRing, opts);
  if (!metadata.claudeQueue) {
    if (!existingMeta.claudeQueue) return merged;
    // The standing row was routed to Claude's queue, and this emission is not (a reminder that became an owner
    // ask): drop the fields routing set, so the row returns to the bell.
    // Whatever this emission itself carries stands (its own feed / who / severity); a feed the emitter wrote
    // itself on a row that was never routed is not touched, because this branch needs claudeQueue.
    // A row the owner had sent to Claude drops that stamp too: it is back in the bell, and can be sent again.
    const { claudeQueue: _gone, who, severity, feed: _routedFeed, sentToClaude: _sent, ...rest } = merged;
    return {
      ...rest,
      ...('who' in metadata ? { who } : {}),
      ...('severity' in metadata ? { severity } : {}),
      ...('feed' in metadata && metadata.feed != null ? { feed: metadata.feed } : {}),
    };
  }
  // A row routed to Claude's queue (admin-alert-routing.js) keeps Activity-only when its class/kind stays
  // off the bell (never let a stale quiet flag or the owner-bell correction put it back in the bell). A
  // bell-visible ops-job ask (owner 2026-12-04 "main bell") drops stale feed:'activity' (e.g. fyi -> ask)
  // and stale quiet so it surfaces in the main bell.
  const { quiet: _routedQuiet, feed: _routedFeed, ...rest } = merged;
  return isActivityOnlyClaudeQueue({ className: metadata.claudeQueue, severity: metadata.severity, feed: metadata.feed })
    ? { ...rest, feed: 'activity' }
    : rest;
}

function mergeRefreshMetadataByRing(existingMeta, metadata, shouldRing, { forceActivityFeed = false } = {}) {
  if (shouldRing) {
    // A ringing refresh clears the done fields (below), so a relevance
    // retirement stamp on the row is stale: dropped, or the sweep would never
    // judge this row again (admin-alert-relevance.js candidateQuery).
    // The same for the quiet fall-off's Reopen hold (rungAt, stamped below, now says when the row last had news)
    // and lateReRungAt (so a customer follow-up is eligible for a fresh 1-hour re-ring).
    const { retired: _retired, [QUIET_HOLD_KEY]: _hold, lateReRungAt: _lateReRungAt, forcedActivityOnly: _forced, ...standing } = existingMeta;
    const merged = { ...standing, ...metadata, rungAt: new Date().toISOString() };
    // A DEFINED non-owner audience only — a caller outside ops-digest.js
    // (most refreshOnDedupe dedupe rows) never sets `audience` at all, and
    // that absence must keep today's plain behavior, not read as "not
    // owner" and strip a `quiet` key those rows never gave meaning to.
    if (merged.audience && merged.audience !== 'owner') {
      const { quiet: _quiet, ...rest } = merged;
      return rest;
    }
    return merged.quiet === true ? { ...merged, quiet: false, feed: null } : merged;
  }
  // rungAt is a RING stamp — a caller may carry a precomputed value (the
  // ingest route's own fresh-insert metadata also feeds this merge on a
  // refresh), but only the shouldRing branch above may ever advance it.
  const { rungAt: _incomingRungAt, ...metadataNoRungAt } = metadata;
  const audienceFlipped = Object.prototype.hasOwnProperty.call(metadataNoRungAt, 'audience')
    && (existingMeta.audience ?? null) !== (metadataNoRungAt.audience ?? null);
  if (audienceFlipped || (forceActivityFeed && metadataNoRungAt.feed === 'activity')) {
    return { ...existingMeta, ...metadataNoRungAt };
  }
  const { feed: _feed, quiet: _quiet, ...rest } = metadataNoRungAt;
  return { ...existingMeta, ...rest };
}

// A quiet-list row (admin-alert-levels.js) is written already read, so nothing counts it or shows it as new.
const listedAsRead = (metadata) => (metadata?.level === 'list' ? { read_at: new Date() } : {});

// create()'s bell-policy drop (GATE_ADMIN_BELL_POLICY): no row, one log line and the muted record. Pulled out of
// create() to keep its complexity down.
async function silenceForBellPolicy({ category, title, metadata }) {
  // Category + triggerKey only — titles/bodies carry customer
  // names and addresses, which must not leak into logs.
  logger.info('[bell-policy] silenced', {
    category,
    triggerKey: metadata?.triggerKey || null,
  });
  // GATE_ALERT_CATALOG=watch (the helper reads it): leave one audit_log row per Eastern day per distinct
  // muted alert, so a muted alert can be counted. The module's own db, never `connection` (it may roll
  // back); a failure costs the record, never the return below, and the log line carries no title text.
  try {
    await require('./audit-log').auditBellPolicyMuted({ category, triggerKey: metadata?.triggerKey || null, title, metadata });
  } catch (auditErr) {
    logger.warn(`[notifications] muted-alert audit failed: ${safeErrorSummary(auditErr)}`);
  }
  return { id: null, suppressed: true, reason: 'bell_policy' };
}

// notifyAdmin's no-dedupeKey path (admin-alerts-ring scope 2026-09-28):
// plain create(), unless the caller supplied `ringGate` — see notifyAdmin's
// own doc comment for the full contract. Pulled out of notifyAdmin to keep
// its own complexity down; `service` is `this` from the caller.
function createPlainAdmin(service, { category, title, body, createOpts, ringGate, callerTrx }) {
  if (typeof ringGate !== 'function') {
    return service.create({ recipientType: 'admin', category, title, body, ...createOpts, ...(callerTrx ? { connection: callerTrx } : {}) });
  }
  const gated = async (conn) => {
    const ring = await ringGate(conn);
    // A ring stamps its own rungAt (admin-alerts-ring-v2 follow-up):
    // findPriorRungRow's 7-day baseline reads this, not created_at, so a
    // later refresh of a DIFFERENT row can find this one as "the prior
    // ring" for its own window.
    const meta = ring
      ? { ...(createOpts.metadata || {}), rungAt: new Date().toISOString() }
      : { ...(createOpts.metadata || {}), quiet: true, feed: 'activity' };
    return service.create({ recipientType: 'admin', category, title, body, ...createOpts, metadata: meta, connection: conn });
  };
  return callerTrx ? gated(callerTrx) : db.transaction(gated);
}

// refreshOnlyOpen: the standing row as it stands now, locked, with the metadata to merge onto it. The rewrite
// replaces the metadata, so it must be built from this read, not the probe's: a "Send to Claude" stamp or note
// written after the probe survives, and an Undo of one is not reversed: keepSentToClaude runs exactly once, on the
// ORIGINAL emission metadata against this locked row. null when a person closed the row since the probe.
async function lockOpenStandingRow(trx, existing, emissionMeta) {
  const current = await trx('notifications').where({ id: existing.id }).forUpdate().first();
  if (!current || current.done_at != null) return null;
  const existingMeta = typeof current.metadata === 'string' ? JSON.parse(current.metadata) : (current.metadata || {});
  return { existing: current, existingMeta, useMeta: keepSentToClaude(current, existingMeta, emissionMeta) };
}

// An ops-job row moving from Activity-only (fyi or explicit feed:'activity') into the main bell is news to the owner.
const entersBellFromActivity = (existingMeta, useMeta) => Boolean(useMeta.claudeQueue)
  && existingMeta.feed === 'activity'
  && !isActivityOnlyClaudeQueue({ className: useMeta.claudeQueue, severity: useMeta.severity, feed: useMeta.feed });

// notifyAdmin's refresh of a standing keyed row (the refreshOnDedupe branch): decides the ring, merges the
// metadata and rewrites the row, returning the write's result. refreshOnlyOpen (opt-in, with dedupeOpenOnly): the
// rewrite lands only while the row is still open (done_at IS NULL). A person's Done between the probe and this
// write would otherwise take the new content onto a closed row and leave no open bell; with no row written it
// returns null and the caller inserts a fresh one, as it does when no standing row exists.
async function refreshStandingRow(trx, ctx) {
  const { adjusted, ringOnRefresh, bumpOnRefresh, refreshOnlyOpen, forceActivityFeed } = ctx;
  const row = refreshOnlyOpen ? await lockOpenStandingRow(trx, ctx.existing, ctx.emissionMeta) : ctx;
  if (!row) return null;
  const { existing, existingMeta, useMeta } = row;
  const { nextTitle, nextBody, nextDetail, nextLink, detailChanged, sameText } = ctx;
  // A row that newly enters the owner audience (engineering/fyi ->
  // owner) is news to the owner even at an equal count: it may
  // have been read in Activity, so it must ring into the bell.
  const enteredOwner = useMeta.audience === 'owner' && Boolean(existingMeta.audience) && existingMeta.audience !== 'owner';
  // Likewise a row that leaves Claude's queue for the bell is news to the owner: it rings back in,
  // unless the emission itself asked for a quiet refresh.
  const leftClaudeQueue = Boolean(existingMeta.claudeQueue) && !useMeta.claudeQueue;
  const shouldRing = (adjusted?.quiet || forceActivityFeed) ? false : (enteredOwner || leftClaudeQueue || entersBellFromActivity(existingMeta, useMeta) || await resolveRingOnRefresh(ringOnRefresh, existing, existingMeta));
  const mergedMetadata = mergeRefreshMetadata(existingMeta, useMeta, shouldRing, { forceActivityFeed: Boolean(forceActivityFeed) });
  const bump = shouldRing && bumpOnRefresh;
  const refreshed = {
    title: nextTitle, body: nextBody, ...(detailChanged || sameText ? { detail: nextDetail } : {}), link: nextLink,
    metadata: trx.raw(KEEP_DB_HOLD_SQL, [JSON.stringify(mergedMetadata), shouldRing]),
    ...(shouldRing ? { read_at: null, ...DONE_CLEARED } : {}),
  };
  let returnedCreatedAt = existing.created_at;
  if (bump) {
    refreshed.created_at = trx.fn.now();
    returnedCreatedAt = new Date();
  }
  const target = trx('notifications').where({ id: existing.id });
  const written = await (refreshOnlyOpen ? target.whereNull('done_at') : target).update(refreshed);
  if (refreshOnlyOpen && !written) return null;
  return { notification: { ...existing, ...refreshed, created_at: returnedCreatedAt, metadata: mergedMetadata }, deduped: true, refreshed: true, rung: shouldRing };
}

const NotificationService = {
  scopeAdminFeedToRole,
  // The admin row text exactly as create() would persist it (emoji-stripped,
  // brevity-cut) — for a caller that rewrites a standing row
  // directly instead of through notifyAdmin (google-business.js's
  // same-signature digest refresh), so its stored text can't drift.
  normalizeAdminText: normalizeAdminNotificationText,
  // The `body` + `detail` columns for a direct rewrite of a standing admin row
  // (setup-fee reconcile, manual-billing alert refresh): the one-sentence body
  // and the full text, so the row's "Show full text" never keeps an obsolete
  // instruction. `detail` is null when the body fits — the rewrite clears it.
  adminBodyColumns(category, body) {
    const { body: nextBody, detail } = normalizeAdminNotificationText({ category, title: '', body });
    return { body: nextBody, detail };
  },
  // Create a notification.
  // `bell` (admin recipients only) is an explicit site-level policy tag:
  // true always rings, false never rings — see notification-bell-policy.js.
  // It only has effect while GATE_ADMIN_BELL_POLICY is on.
  async create({ recipientType, recipientId, category, title, body, detail, icon, link, metadata, bell, bellDefault, shouldContinue, connection = db }) {
    try {
      // Demo/internal test accounts (App Store review account) must not ring
      // the admin bell — their bounce alerts and junk service requests are
      // noise. Central gate: emitters carry the customer id in metadata,
      // either top-level or nested under a trigger payload (sms_reply uses
      // threadId = customer id). Push dispatch for triggers is separately
      // gated in notification-triggers.js.
      const metaCid = metadata?.customerId || metadata?.customer_id
        || metadata?.payload?.customerId || metadata?.payload?.customer_id
        || metadata?.payload?.threadId;
      if (recipientType === 'admin' && isInternalTestCustomerId(metaCid)) {
        logger.info(`[notifications] Suppressed admin notification for internal test customer (${category})`);
        // TRUTHY sentinel, not null: callers treat null as "insert failed"
        // (requests.js logs an ops error; the estimate-extension route
        // releases its claim and 500s). Intentional suppression must read
        // as success-without-a-row.
        return { id: null, suppressed: true };
      }
      // Admin bell policy (GATE_ADMIN_BELL_POLICY, default off): when the
      // gate is on, only allowlisted lanes ring the shared admin bell —
      // everything else is silenced HERE (no row) so every path through the
      // service is covered: direct notifyAdmin sites, the trigger registry
      // (its bell write lands here with metadata.triggerKey), and the
      // converted ex-raw-insert sites. Same truthy sentinel as the internal
      // test-customer gate above: intentional suppression must read as
      // success-without-a-row, never as an insert failure.
      // Claude's queue (services/admin-alert-routing.js): a Mac reminder job's row or one of
      // our own engineering faults is written Activity-only and stamped who 'claude'. It is no longer a ring, so the
      // bell policy below (which decides whether to ring) must not silence it: the row still has to be written.
      let rowMetadata = recipientType === 'admin' ? stampClaudeQueue({ category, metadata }) : metadata;
      const routedToClaude = rowMetadata !== metadata || Boolean(rowMetadata?.claudeQueue);
      if (recipientType === 'admin' && !routedToClaude) {
        try {
          const bellPolicy = require('./notification-bell-policy');
          if (bellPolicy.isBellPolicyEnabled()) {
            const alert = {
              category,
              triggerKey: metadata?.triggerKey || null,
              options: { bell, bellDefault },
              // A composed alert's declared customer contact / promise (the bell policy reads it).
              declared: { contact: metadata?.contact === true, promise: metadata?.promise === true },
            };
            const allowed = await bellPolicy.bellAllowed(alert);
            if (!allowed) {
              // Dropped Claude faults (services/admin-alert-routing.js): a fault the code marks "Claude fixes
              // this" is written to Claude's queue (Activity-only, who 'claude') instead of the drop below.
              const rescued = rescueClaudeFault({ category, metadata });
              if (!rescued) return silenceForBellPolicy({ category, title, metadata });
              rowMetadata = rescued;
            } else rowMetadata = forWhoOpenedTheGroup(alert, rowMetadata);
          }
        } catch (err) {
          // Policy failure must never break notifications — fall through
          // and insert (fail-open matches gate-off behavior).
          logger.warn(`[notifications] bell policy check failed: ${safeErrorSummary(err)}`);
        }
      }
      // A title that was ONLY emoji falls back to the original rather than
      // inserting an empty string.
      const isAdmin = recipientType === 'admin';
      // Admin brevity guard (owner ruling 2026-09-28): word-boundary cut
      // title/body, full body (+ caller detail) preserved in `detail`.
      // Customer-facing rows are untouched — no cut, no detail column use.
      const normalized = isAdmin
        ? normalizeAdminNotificationText({ category, title, body, detail })
        : { title, body: body || null, detail: detail || null };
      // The bell exposes the same copy as native push. Recheck after any
      // preference/property lookup and dedupe lock, before persisting it.
      if (typeof shouldContinue === 'function') {
        const verdict = await shouldContinue({ database: connection });
        const allowed = verdict === true || verdict?.ok === true;
        const hasDeadline = verdict && Object.prototype.hasOwnProperty.call(verdict, 'validUntil');
        const deadlineValid = !hasDeadline || (Number.isFinite(verdict.validUntil) && Date.now() < verdict.validUntil);
        const windowValid = typeof shouldContinue.isStillValid !== 'function' || shouldContinue.isStillValid() === true;
        if (!allowed || !deadlineValid || !windowValid) {
          return { id: null, suppressed: true, reason: 'pre_send_check_blocked' };
        }
      }
      const [notif] = await connection('notifications').insert({
        recipient_type: recipientType,
        recipient_id: recipientId || null,
        category,
        title: normalized.title,
        body: normalized.body,
        // Only rows that carry a detail write the column: customer rows and
        // short admin rows insert exactly the columns they did before it.
        ...(normalized.detail ? { detail: normalized.detail } : {}),
        icon: icon || getCategoryIcon(category),
        link: link || null,
        metadata: rowMetadata ? JSON.stringify(rowMetadata) : null,
        ...listedAsRead(rowMetadata),
      }).returning('*');
      return notif;
    } catch (err) {
      logger.error(`[notifications] Create failed: ${safeErrorSummary(err)}`);
      return null;
    }
  },

  // Create admin notification (no recipient_id needed). The write itself is writeAdmin below; a write that rang a
  // bell-only reminder or a Facebook message also sends its phone banner (bell-banners.js), after
  // the row commits.
  // bannerKind (optional): the phone-banner kind (bell-banners.js) for a row whose own metadata carries no triggerKey,
  // kept on the row as `choiceKey`, so each person's setting for that alert applies to it (alert-choice-scope.js).
  async notifyAdmin(category, title, body, opts = {}) {
    const { bannerKind = null, ...writeOpts } = opts;
    if (bannerKind) writeOpts.metadata = { ...opts.metadata, choiceKey: bannerKind };
    // Off or the quiet list (admin-alert-levels.js), for every admin alert alike.
    const level = alertLevel({ dedupeKey: opts.dedupeKey, metadata: bannerKind ? { ...opts.metadata, triggerKey: bannerKind } : opts.metadata, bell: opts.bell });
    if (level === 'off') return silenceForBellPolicy({ category, title, metadata: opts.metadata });
    if (level === 'list') return this.writeAdmin(category, title, body, { ...writeOpts, bell: true, ringOnRefresh: false, metadata: { ...writeOpts.metadata, level } });
    const written = await this.writeAdmin(category, title, body, writeOpts);
    require('./bell-banners').bannerAfterWrite(written, { metadata: bannerKind ? { ...opts.metadata, triggerKey: bannerKind } : opts.metadata, trx: opts.trx });
    return written;
  },

  async writeAdmin(category, title, body, opts = {}) {
    // Opt-in dedupe, mirroring notifyCustomer's mechanism (PR #3496 review
    // P1: replayed emitters — e.g. repeated recap edits re-detecting the
    // same stranded card hold — must not crowd the billing feed with
    // identical bells). Same advisory-lock + metadata dedupeKey shape so
    // both recipient types share one mechanism; no dedupeKey = unchanged
    // behavior for every existing caller. Fail closed: an unprovably-new
    // event skips the bell rather than risking a duplicate.
    // refreshOnDedupe (opt-in): when the keyed bell already exists and this
    // emission's CONTENT differs (a retried run whose failure set changed),
    // rewrite the standing row's title/body/link/metadata and surface it unread
    // again — the office must never keep reading an obsolete error list
    // while the response says the alert has the details. Identical content
    // stays a plain dedupe (no re-bell).
    // dedupeWindowMs (optional, with dedupeKey): a ROLLING window instead of
    // forever — the key dedupes only against rows younger than the window,
    // so a recurring signal (an estimate re-opened again tomorrow) can ring
    // again once the window passes while two opens inside it contend on the
    // same stable lock. One mechanism for every admin emitter (rule 15).
    // trx (optional, with dedupeKey OR ringGate): run the lock + probe +
    // insert on the CALLER's open transaction instead of one of our own, so
    // a caller that retires earlier rows and raises the replacement commits
    // both together (termite station retrieval: staff must never see the
    // old instruction unread beside the new one). Errors then PROPAGATE —
    // swallowing one inside a caller's transaction would leave it aborted
    // and doom the commit — so the caller owns containment.
    // ringOnRefresh (optional, with refreshOnDedupe; admin-alerts-ring scope
    // 2026-09-28): `(existingRow, existingMeta) => boolean` — when the
    // standing row's content changed, this decides whether the refresh also
    // re-bells it (read_at cleared) or only updates its content quietly
    // (read_at left as-is). Omitted, it defaults to true everywhere —
    // BYTE-IDENTICAL to today's "any content change re-bells" behavior. When
    // it returns false, the metadata merge below also drops `feed`/`quiet`
    // from the caller's own metadata so an already-rung-or-quiet row keeps
    // its current bell visibility — only a ringing refresh may flip it.
    // ringGate (optional; admin-alerts-ring scope 2026-09-28):
    // `(conn) => Promise<boolean>` — for a FRESH insert (a plain row, or a
    // keyed row whose dedupeKey found no standing row), decides whether
    // THIS insert rings: false rewrites the caller's own
    // `quiet`/`feed` to `true`/`'activity'` (only those two keys — every
    // other field the caller composed stands); true leaves the caller's
    // metadata untouched (its own default already assumes it rings). Runs
    // inside the SAME transaction as the insert (the caller's own `trx`
    // when given, else one this call opens) so the lookup a gate performs
    // and the row it gates can never observe each other's in-between state.
    // dedupeOpenOnly (optional, with dedupeKey): the dedupe probe skips rows with
    // done_at set, so a closed row never hides a new ring (see the probe below).
    // refreshQuietClosed (optional, with refreshOnDedupe): an identical emission still reaches ringOnRefresh
    // when the quiet policy closed the standing row; a person's Done never does.
    // bumpOnRefresh (optional, with refreshOnDedupe): a refresh that rings also
    // moves the row's created_at to now, so a standing row that keeps getting
    // newer news (one row per customer thread: "3 texts") rises to the top of
    // the newest-first bell instead of staying where its first text put it.
    const { dedupeKey, dedupeWindowMs, dedupeOpenOnly = false, dedupeVersion, refreshOnDedupe = false, refreshQuietClosed, refreshOnlyOpen, bumpOnRefresh = false, standingRefresh = null, ringOnRefresh = null, ringGate = null, forceActivityFeed, trx: callerTrx = null, relayFailureCall = null, ...createOpts } = opts;
    if (!dedupeKey) {
      return createPlainAdmin(this, { category, title, body, createOpts, ringGate, callerTrx });
    }
    const windowMs = Number(dedupeWindowMs);
    // Stamped here too (create() would stamp a fresh insert anyway): a refresh of a standing row never reaches
    // create(), and it must carry the Claude-queue fields (see mergeRefreshMetadata).
    const metadata = stampClaudeQueue({ category, metadata: { ...createOpts.metadata, dedupeKey, ...(dedupeVersion === undefined ? {} : { dedupeVersion }) } });
    const dedupeAndInsert = async (trx) => {
        await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [`admin:${dedupeKey}`]);
        let existingQuery = trx('notifications')
          .where({ recipient_type: 'admin' })
          .whereRaw("metadata->>'dedupeKey' = ?", [dedupeKey]);
        if (Number.isFinite(windowMs) && windowMs > 0) {
          existingQuery = existingQuery.where('created_at', '>', trx.raw("NOW() - (? * interval '1 millisecond')", [Math.round(windowMs)]));
        }
        // dedupeOpenOnly (optional, with dedupeKey): only a
        // row nobody has closed (done_at IS NULL) is the standing one. A row a
        // person marked done is ignored, so the same key can ring again as a
        // fresh row; an open row is found at any age when no window is given.
        if (dedupeOpenOnly) existingQuery = existingQuery.whereNull('done_at');
        // Newest row first: a key with a rolling window (or a duplicate left by
        // an old race) can hold several rows, and the LATEST is the standing
        // one — never an arbitrary older row.
        const existing = await existingQuery.orderBy('created_at', 'desc').first();
        if (existing) {
          const existingMeta = typeof existing.metadata === 'string'
            ? (() => { try { return JSON.parse(existing.metadata); } catch { return {}; } })()
            : (existing.metadata || {});
          // standingRefresh runs HERE, inside the key's lock, against the row as it
          // stands now: a caller that must compare this emission with what the row
          // already holds (a count, which of two concurrent messages is newer) cannot
          // do it before the lock. Returns null (no change) or the content this
          // refresh should write; `quiet` writes it without ringing or bumping.
          const adjusted = refreshOnDedupe && typeof standingRefresh === 'function'
            ? await standingRefresh(existing, existingMeta) : null;
          // A row the owner sent to Claude stays in Claude's queue while it is open: this
          // emission still updates its text, never its routing (admin-alert-routing.js keepSentToClaude).
          const emissionMeta = adjusted?.metadata ? { ...metadata, ...adjusted.metadata } : metadata;
          const useMeta = keepSentToClaude(existing, existingMeta, emissionMeta);
          const useDetail = adjusted && 'detail' in adjusted ? adjusted.detail : createOpts.detail;
          // Compared and stored in create()'s admin form (emoji-stripped +
          // brevity-cut), or a difference the guard itself introduces (an
          // emoji title, an over-length body) would read as "changed" on
          // every emission and re-bell for no real reason.
          const normalized = normalizeAdminNotificationText({ category, title: adjusted?.title ?? title, body: adjusted?.body ?? body, detail: useDetail });
          const nextTitle = normalized.title;
          const nextBody = normalized.body;
          const nextDetail = normalized.detail;
          const nextLink = adjusted && 'link' in adjusted ? adjusted.link : (createOpts.link === undefined ? existing.link : createOpts.link || null);
          // A same-count backlog can contain new deadlines or reopened work.
          // Its optional version refreshes the one standing bell as well.
          const versionChanged = dedupeVersion !== undefined && existingMeta.dedupeVersion !== dedupeVersion;
          // A standing row stored BEFORE the guard cut this category holds the
          // whole text in `body` and no `detail`. The same text arriving again
          // is not news: without this, every such row would re-ring once on
          // the first emission after the guard went live.
          const storedUncut = !existing.detail && Boolean(nextDetail) && existing.body === nextDetail;
          // The mirror, after ADMIN_BODY_GUARD_ALL is killed: a row stored cut
          // (full text in `detail`) and the same whole text arriving uncut.
          // Only when the caller supplied no detail of its own, so the stored
          // detail can only be the guard's copy of that body.
          const storedCut = !useDetail && Boolean(existing.detail) && !nextDetail && existing.detail === nextBody;
          const sameText = storedUncut || storedCut;
          const detailChanged = !sameText && (existing.detail || null) !== (nextDetail || null);
          // Routing metadata is content too: a FIX -> ACT flip with identical
          // text must still merge the new feed/kind/audience, or the owner's
          // action stays hidden behind a stale feed:'activity' (codex r3 P0 on
          // #5236). Only keys this emission actually carries are compared.
          // The Claude-queue class is routing too, whether or not this emission carries it: a routed row refreshed
          // by an emission that no longer routes (a Claude-to-person transition) is a change, never an identical repeat.
          const routingChanged = ROUTING_METADATA_KEYS.some((k) => Object.prototype.hasOwnProperty.call(useMeta, k)
            && (existingMeta[k] ?? null) !== (useMeta[k] ?? null))
            // A routed emission also changes the row when the assignment, severity or bell visibility moves under
            // the same class (an opsKind fyi <-> ask reminder, or a quieted ops-job ask returning to the bell):
            // who, severity and feed are compared, only when routed.
            || (Boolean(useMeta.claudeQueue) && ['claudeQueue', 'who', 'severity', 'feed'].some((k) => (existingMeta[k] ?? null) !== (useMeta[k] ?? null)))
            || (existingMeta.claudeQueue ?? null) !== (useMeta.claudeQueue ?? null);
          // Ring-only-on-change stamps are content too (admin-alerts-ring-v2
          // follow-up): count/newCount growing, or itemKeys naming a
          // different item, must trigger the refresh (and ringOnRefresh's
          // evaluation) even when title/body/link/routing are unchanged.
          // Compared by JSON so an itemKeys array compares by value.
          const ringMetadataChanged = RING_METADATA_KEYS.some((k) => Object.prototype.hasOwnProperty.call(useMeta, k)
            && JSON.stringify(existingMeta[k] ?? null) !== JSON.stringify(useMeta[k] ?? null));
          if (refreshOnDedupe && standingRowChanged(existing, { versionChanged, nextTitle, nextBody: sameText ? existing.body : nextBody, nextLink, detailChanged, routingChanged, ringMetadataChanged, refreshQuietClosed })) {
            const refreshedStanding = await refreshStandingRow(trx, {
              existing, existingMeta, useMeta, emissionMeta, adjusted, ringOnRefresh, bumpOnRefresh, refreshOnlyOpen, forceActivityFeed,
              nextTitle, nextBody, nextDetail, nextLink, detailChanged, sameText,
            });
            if (refreshedStanding) return refreshedStanding;
            // refreshOnlyOpen: a person closed the row since the probe. Fall through to a fresh row below.
          } else {
            return { notification: existing, deduped: true };
          }
        }
        // A fresh keyed insert takes the same ring gate as a plain one.
        const created = await createPlainAdmin(this, {
          category, title, body, createOpts: { ...createOpts, metadata }, ringGate, callerTrx: trx,
        });
        // create() returns null on an insert failure (PR #3496 review P1):
        // spreading that null would report {deduped:false} as if a row
        // landed. Throw inside the transaction so the failure surfaces as
        // the null return below, never as success.
        if (!created) throw new Error('admin notification insert failed');
        return { notification: created, deduped: false };
    };
    const shape = (persisted) => ({ ...persisted.notification, deduped: persisted.deduped, ...(persisted.refreshed ? { refreshed: true, rung: persisted.rung } : {}) });
    if (callerTrx) return shape(await dedupeAndInsert(callerTrx));
    try {
      let callbackStamp;
      const persisted = await db.transaction(async (trx) => {
        if (!relayFailureCall) return dedupeAndInsert(trx);
        // Extend the existing notification transaction: shared callback claims
        // are final delivery evidence, never a durable pending lease. Holding
        // the call row also fences session takeover until the bell commits.
        await trx.raw("SET LOCAL statement_timeout = '3s'");
        await trx.raw("SET LOCAL idle_in_transaction_session_timeout = '5s'");
        const call = await trx('call_log').where('twilio_call_sid', relayFailureCall.callSid).forUpdate().first('id', 'metadata', 'voicemail_callback_alerted_at');
        let meta = call?.metadata;
        if (typeof meta === 'string') { try { meta = JSON.parse(meta); } catch { meta = null; } }
        if (!call || call.voicemail_callback_alerted_at || ((meta?.relay_session_claim_owner ?? null) !== relayFailureCall.owner)) {
          return { notification: { suppressed: true }, deduped: true };
        }
        if (relayFailureCall.isActive?.() === false) throw new Error('relay callback cancelled');
        const persisted = await dedupeAndInsert(trx);
        if (!persisted.notification.suppressed) {
          const [stamped] = await trx('call_log').where('id', call.id).update({
            voicemail_callback_alerted_at: trx.fn.now(),
            metadata: trx.raw("COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('relay_failure_callback_filed_at', now()::text)"),
          }).returning('metadata');
          callbackStamp = stamped.metadata.relay_failure_callback_filed_at;
        }
        if (relayFailureCall.isActive?.() === false) throw new Error('relay callback cancelled');
        return persisted;
      });
      const receipt = callbackStamp && !persisted.deduped ? {
        callSid: relayFailureCall.callSid, callbackStamp, notificationId: persisted.notification.id,
      } : null;
      // The same conditional compensation handles close during COMMIT and an
      // end-frame failure after the bell result reaches the conversation.
      if (receipt && relayFailureCall.isActive?.() === false) {
        await this.revertRelayFailureCallback(receipt);
        return null;
      }
      if (receipt) relayFailureCall.onCommitted?.(receipt);
      return shape(persisted);
    } catch (err) {
      logger.warn(`[notifications] Admin notification dedupe failed: ${safeErrorSummary(err)}`);
      return null;
    }
  },

  async revertRelayFailureCallback({ callSid, callbackStamp, notificationId }) {
    return db.transaction(async (trx) => {
      // The conversation bounds its own wait. Let this detached compensation
      // finish after a transient row lock rather than abandoning its receipt.
      await trx.raw("SET LOCAL idle_in_transaction_session_timeout = '5s'");
      const call = await trx('call_log').where('twilio_call_sid', callSid).forUpdate().first('id');
      if (!call) return;
      const cleared = await trx('call_log').where('id', call.id)
        .whereRaw("metadata->>'relay_failure_callback_filed_at' = ?", [callbackStamp])
        .update({ voicemail_callback_alerted_at: null, metadata: trx.raw("metadata - 'relay_failure_callback_filed_at'") });
      if (cleared) await trx('notifications').where('id', notificationId).delete();
    });
  },

  // Create customer notification
  async notifyCustomer(customerId, category, title, body, opts = {}) {
    const { preferenceKey, dedupeKey, push = true, awaitPush = false, pushOptions = {}, ...createOptsRaw } = opts;

    // The visit this notification is about (same sources as the deep-link
    // qualifier below): its saved property may own the toggle.
    const preferenceVisitId = createOptsRaw.appointmentId
      || (createOptsRaw.metadata && typeof createOptsRaw.metadata === 'object'
        ? (createOptsRaw.metadata.appointmentId || createOptsRaw.metadata.scheduledServiceId) : null)
      || null;
    if (!(await customerPreferenceEnabled(customerId, preferenceKey, { scheduledServiceId: preferenceVisitId }))) {
      return { id: null, suppressed: true, reason: 'preference_disabled' };
    }

    // Saved-property destination (GATE_APP_PROPERTY_SCOPE, uncapped codex r1t
    // + r1u P1). The visit this notification is about: createOpts.appointmentId,
    // or the emitters' metadata.appointmentId / metadata.scheduledServiceId
    // (the en-route and completed bells). A notification ABOUT A VISIT stores
    // a profile-qualified link — plus the house when the visit is stamped
    // (resolved by the push sink's resolver) — so the same reminder opened
    // from the bell lands where the push does: an unstamped visit belongs to
    // the profile's PRIMARY, which the app's profile-only rule selects. Gate
    // off: nothing is qualified or forwarded — today's link and payload,
    // byte for byte. No visit, no house: untouched.
    const PushService = require('./push-notifications');
    const scopeOn = require('./account-properties').appPropertyScopeEnabled();
    const visitId = scopeOn ? preferenceVisitId : null;
    // Nothing to resolve for a notification about no visit and no house (a
    // receipt, a document): no lookup at all.
    const notifiedPropertyId = scopeOn && (visitId || createOptsRaw.propertyId)
      ? await PushService.resolveNotificationPropertyId(customerId, { propertyId: createOptsRaw.propertyId, appointmentId: visitId })
      : null;
    const createOpts = scopeOn && (visitId || notifiedPropertyId)
      ? {
        ...createOptsRaw,
        ...(visitId ? { appointmentId: visitId } : {}),
        ...(createOptsRaw.link ? { link: qualifyNotificationLink(createOptsRaw.link, customerId, notifiedPropertyId) } : {}),
      }
      : createOptsRaw;

    const metadata = {
      ...createOpts.metadata,
      ...(dedupeKey ? { dedupeKey } : {}),
    };
    const createArgs = {
      recipientType: 'customer',
      recipientId: customerId,
      category,
      title,
      body,
      ...createOpts,
      metadata,
      shouldContinue: pushOptions.shouldContinue,
    };

    let notification;
    let deduped = false;
    if (dedupeKey) {
      try {
        const persisted = await db.transaction(async (trx) => {
          // Serialize this customer's event key across pods. The lock lives
          // only for the transaction; the provider call happens after commit.
          await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [`${customerId}:${dedupeKey}`]);
          const existing = await existingCustomerNotification(customerId, dedupeKey, trx);
          if (existing) return { notification: existing, deduped: true };
          return {
            notification: await this.create({ ...createArgs, connection: trx }),
            deduped: false,
          };
        });
        deduped = persisted.deduped;
        notification = persisted.notification;
      } catch (err) {
        // A failed lock/read cannot safely prove this event is new. Fail closed
        // instead of risking a duplicate bell + native push.
        logger.warn(`[notifications] Customer notification dedupe failed: ${safeErrorSummary(err)}`);
        return null;
      }
    } else {
      notification = await this.create(createArgs);
    }
    if (!notification || notification.suppressed) return notification;

    if (!push || (deduped && !awaitPush)) return { ...notification, deduped, push: null };
    // An event key identifies the committed bell's copy. In particular, a
    // retry after a lost commit acknowledgement must not send a new quote
    // natively while reusing the earlier bell or its provider acceptance.
    if (deduped && ['category', 'title', 'body', 'link']
      .some((field) => (notification[field] || null) !== (createArgs[field] || null))) {
      return { ...notification, deduped, push: {
        queued: false, accepted: 0, reason: 'dedupe_payload_changed',
      } };
    }
    let pushQueued = false;
    try {
      const dispatch = PushService.sendToCustomer(customerId, {
        title,
        body: body || '',
        url: createOpts.link || '/',
        category,
        notificationId: String(notification.id),
        tag: dedupeKey || `customer-notification:${notification.id}`,
        ...(pushOptions.ephemeral ? { ephemeral: true } : {}),
        // Saved-property destination (GATE_APP_PROPERTY_SCOPE): the visit or
        // the house this notification is about, for the push sink's link.
        ...(createOpts.appointmentId ? { appointmentId: createOpts.appointmentId } : {}),
        ...(createOpts.propertyId ? { propertyId: createOpts.propertyId } : {}),
      }, {
        // What the bell is about, for contact devices (contact login): the
        // preference key names the purpose (tech_en_route, service_completed);
        // a bell without one (no key, so none passed) never reaches a contact
        // device. Untyped bells keep today's option shape.
        ...(preferenceKey ? { messageType: preferenceKey } : {}),
        ...pushOptions,
        ...(dedupeKey ? { notificationId: notification.id } : {}),
      });
      pushQueued = true;
      // Scheduled advisories can record provider acceptance separately from
      // bell creation. Request-path callers retain the asynchronous dispatch.
      if (awaitPush) {
        const outcome = await dispatch;
        return { ...notification, deduped, push: {
          queued: true,
          subscriptions: outcome.subscriptions,
          accepted: outcome.sent,
          failed: outcome.failed,
          expired: outcome.expired,
          skipped: outcome.skipped,
          ...(outcome.retryable ? { retryable: outcome.retryable, retryAfterMs: outcome.retryAfterMs } : {}),
          ...(outcome.reason ? { reason: outcome.reason } : {}),
          ...(outcome.deduped ? { deduped: true, acceptedAt: outcome.acceptedAt } : {}),
        } };
      }
      // The bell is already durable, and request paths such as status changes
      // and estimate acceptance must not wait on external push providers.
      void Promise.resolve(dispatch).catch((err) => {
        logger.warn(`[notifications] Customer push dispatch failed: ${err.message}`);
      });
    } catch (err) {
      // Preserve the successful bell even if dispatch fails synchronously.
      logger.warn(`[notifications] Customer push dispatch failed: ${err.message}`);
    }
    return { ...notification, deduped, push: { queued: pushQueued, ...(awaitPush ? { error: 'dispatch_failed' } : {}) } };
  },

  // Get notifications for admin
  // before ({ at, id }): keyset cursor — rows strictly after it in feed
  // order, plain created_at DESC, id DESC (indexable: notifications_admin_open_keyset_idx).
  // The query also selects created_at_cursor (created_at::text, microseconds
  // and offset included) so the route can build a cursor that never rounds
  // away the sub-millisecond part: the ::timestamptz it round-trips through
  // is exact, so rows sharing a millisecond are never skipped or repeated.
  // An owner-only row (metadata.ownerOnly: a Claude plan or copy) is listed for the owner login only (`fullAccess`).
  //
  // The feed order is BELL_RANK_SQL ASC, created_at DESC, id DESC, and every row also selects its rank as bell_rank
  // for the route's cursor. The cursor carries `before.rank`: "strictly after" is a higher rank, or the same rank and an
  // older (created_at, id). The route only passes a cursor of this order (a chronological cursor restarts at page 1).
  // Offset paging uses the same order.
  async getAdminNotifications(limit = 50, offset = 0, { role, technicianId = null, before = null, fullAccess = false } = {}) {
    const query = excludeActivityOnlyFromBell(scopeAdminFeedToRole(
      db('notifications').where({ recipient_type: 'admin' }).whereNull('done_at'),
      role, technicianId,
    ));
    if (!fullAccess) query.whereRaw("COALESCE(metadata->>'ownerOnly', '') <> 'true'");
    hideTurnedDown(query, technicianId);
    if (before) {
      const { rank } = before;
      query.whereRaw(`(${BELL_RANK_SQL} > ? OR (${BELL_RANK_SQL} = ? AND (created_at, id) < (?::timestamptz, ?::uuid)))`,
        [rank, rank, before.at, before.id]);
    }
    const stored = await query
      .select('*', db.raw(`${NOTIFICATION_VERSION_SQL} AS version`), db.raw('created_at::text AS created_at_cursor'),
        db.raw(`${BELL_RANK_SQL} AS bell_rank`), ...(technicianId ? [listedColumn(db, technicianId)] : []))
      .orderByRaw(`${BELL_RANK_SQL} ASC, created_at DESC, id DESC`)
      .limit(limit).offset(offset);
    // Moved to this person's list: shown as read to them, still new to everyone else.
    const rows = technicianId ? stored.map(({ listed, ...row }) => (listed && !row.read_at ? { ...row, read_at: row.created_at } : row)) : stored;
    if (!role || role === 'admin') return rows;
    // A non-admin reads a technician's copy of a row whose trigger names techOmit keys (call content, owner
    // 2026-11-04 D1 A). Lazy require, as in scopeAdminFeedToRole.
    return require('./notification-triggers').technicianRowCopies(rows, db);
  },

  // The current content version of one admin row (see NOTIFICATION_VERSION_SQL),
  // or null when the row is gone. Done route: tells "changed under you" apart
  // from "already done / not found" after a fenced markAdminDone matched nothing.
  async getAdminNotificationState(id, { role, technicianId = null } = {}) {
    const row = await scopeAdminFeedToRole(
      db('notifications').where({ id, recipient_type: 'admin' }),
      role, technicianId,
    ).first('done_at', db.raw(`${NOTIFICATION_VERSION_SQL} AS version`));
    return row ? { done: row.done_at != null, version: row.version } : null;
  },

  // One admin row for Claude-queue actions: the text the bell shows and its content version,
  // role-scoped like the bell list. Null when the row is gone or out of scope.
  async getAdminNotificationForExplainer(id, { role, technicianId = null } = {}) {
    const row = await scopeAdminFeedToRole(
      db('notifications').where({ id, recipient_type: 'admin' }),
      role, technicianId,
    ).first('id', 'category', 'title', 'body', 'detail', 'link', 'metadata', 'created_at', 'done_at',
      db.raw(`${NOTIFICATION_VERSION_SQL} AS version`));
    return row || null;
  },

  // "Send to Claude" (services/admin-alert-send-to-claude.js): merges `patch` (the Claude's-queue fields) into one admin
  // row's metadata, only while the row is open, still in the bell and at the content version the admin saw. A keyed row
  // takes its emitter's dedupe lock first, so a refresh of the same alert can never write over the send with metadata it
  // read before it. Returns the rows written, 0 or 1.
  async markAdminSentToClaude(id, version, patch) {
    return db.transaction(async (trx) => {
      const row = await trx('notifications').where({ id, recipient_type: 'admin' }).first(db.raw("metadata->>'dedupeKey' AS dedupe_key"));
      if (!row) return 0;
      if (row.dedupe_key) await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [`admin:${row.dedupe_key}`]);
      return excludeActivityOnlyFromBell(trx('notifications').where({ id, recipient_type: 'admin' }).whereNull('done_at'))
        .whereRaw(`${NOTIFICATION_VERSION_SQL} = ?`, [version])
        .update({ metadata: trx.raw("COALESCE(metadata, '{}'::jsonb) || ?::jsonb", [JSON.stringify(patch)]) });
    });
  },

  // The undo for a "Send to Claude" (admin-alert-send-to-claude.js): puts the row back in the bell with the who and
  // severity it had before the send (the stamp's `was`; a null value drops the key), and notes the undo. Same dedupe lock
  // as the send. The row is locked and the fence re-checked inside the transaction: open, still in Claude's queue, the
  // send stamped at `at`, and no Mac tab has stamped `startedAt`. Returns the rows written, 0 or 1.
  async markAdminUnsentFromClaude(id, at, by) {
    return db.transaction(async (trx) => {
      const row = await trx('notifications').where({ id, recipient_type: 'admin' }).first(db.raw("metadata->>'dedupeKey' AS dedupe_key"));
      if (!row) return 0;
      if (row.dedupe_key) await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [`admin:${row.dedupe_key}`]);
      const fenced = () => trx('notifications').where({ id, recipient_type: 'admin' }).whereNull('done_at')
        .whereRaw("metadata->>'claudeQueue' = ?", [SENT_TO_CLAUDE_CLASS])
        .whereRaw("metadata->'sentToClaude'->>'at' = ?", [at])
        .whereRaw("metadata->'sentToClaude'->>'startedAt' IS NULL");
      const locked = await fenced().forUpdate().first(db.raw("metadata->'sentToClaude'->'was' AS was"));
      if (!locked) return 0;
      const was = locked.was && typeof locked.was === 'object' ? locked.was : {};
      const restore = {
        ...(typeof was.who === 'string' ? { who: was.who } : {}),
        ...(typeof was.severity === 'string' ? { severity: was.severity } : {}),
        ...(was.claudeQueue === 'ops-job' ? { claudeQueue: 'ops-job' } : {}),
        unsentFromClaude: { at: new Date().toISOString(), by },
      };
      return fenced().update({
        metadata: trx.raw(
          "(COALESCE(metadata, '{}'::jsonb) - 'feed' - 'claudeQueue' - 'sentToClaude' - 'who' - 'severity') || ?::jsonb",
          [JSON.stringify(restore)],
        ),
      });
    });
  },

  // The 10-second Undo of an idea sent from the Intelligence Bar box (admin-claude-ideas.js), or of a guarded copy
  // (`kind` 'guarded-copy', admin-alert-copy-to-claude.js): closes the row as done by the admin. Same dedupe lock as the
  // send; the row is locked and the fence re-checked inside the transaction: open, still in Claude's queue, a send of
  // that `kind` stamped at `at`, and no Mac tab has stamped `startedAt`. Returns the rows written, 0 or 1.
  async markAdminIdeaCancelled(id, at, by, resolution, kind = 'owner-idea') {
    return db.transaction(async (trx) => {
      const row = await trx('notifications').where({ id, recipient_type: 'admin' }).first(db.raw("metadata->>'dedupeKey' AS dedupe_key"));
      if (!row) return 0;
      if (row.dedupe_key) await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [`admin:${row.dedupe_key}`]);
      const fenced = () => trx('notifications').where({ id, recipient_type: 'admin' }).whereNull('done_at')
        .whereRaw("metadata->>'claudeQueue' = ?", [SENT_TO_CLAUDE_CLASS])
        .whereRaw("metadata->'sentToClaude'->>'kind' = ?", [kind])
        .whereRaw("metadata->'sentToClaude'->>'at' = ?", [at])
        .whereRaw("metadata->'sentToClaude'->>'startedAt' IS NULL");
      if (!(await fenced().forUpdate().first('id'))) return 0;
      return fenced().update(doneColumns({ by, resolution, keepExisting: true, conn: trx }));
    });
  },

  // Is this admin row owner-only (metadata.ownerOnly: an idea sent to Claude)? Role-scoped like the others; false when the
  // row is gone, out of scope or not owner-only.
  async isAdminOwnerOnly(id, { role, technicianId = null } = {}) {
    const row = await scopeAdminFeedToRole(
      db('notifications').where({ id, recipient_type: 'admin' }),
      role, technicianId,
    ).first(db.raw("COALESCE(metadata->>'ownerOnly', '') = 'true' AS owner_only"));
    return row?.owner_only === true;
  },

  // Recently done admin rows (the "Recently done" list, so an accidental Done
  // can be reopened). Role-scoped like the bell list, but Activity-only rows
  // are INCLUDED: Activity has its own Done and this is the one recovery
  // path for an accidental one (a reopen puts it back pending in Activity).
  // Newest done first,
  // keyset-paged on (done_at, id) like the bell list, so every row in the
  // window stays reachable however many closed after it. done_at_token is
  // done_at::text at full precision: the cursor source, and the fence a
  // reopen must echo back (see reopenAdminDone). reopenable: a person closed it, or the quiet fall-off did.
  async getAdminDoneNotifications({ role, technicianId = null, limit = 20, days = 7, before = null, fullAccess = false } = {}) {
    const query = scopeAdminFeedToRole(
      db('notifications').where({ recipient_type: 'admin' }).whereNotNull('done_at'),
      role, technicianId,
    )
      .whereRaw("done_at >= now() - (? * interval '1 day')", [days]);
    // An owner-only row (an idea sent to Claude) is listed for the owner login only.
    if (!fullAccess) query.whereRaw("COALESCE(metadata->>'ownerOnly', '') <> 'true'");
    if (before) query.whereRaw('(done_at, id) < (?::timestamptz, ?::uuid)', [before.at, before.id]);
    return query
      .select(
        'id', 'title', 'body', 'link', 'category', 'done_at', 'done_by', 'resolution', 'created_at',
        db.raw('done_at::text AS done_at_token'),
        db.raw(`COALESCE(${REOPENABLE_DONE_BY_SQL}, false) AS reopenable`),
      )
      .orderByRaw('done_at DESC, id DESC')
      .limit(limit);
  },

  // Get unread count for admin
  // trx (optional): run on an existing transaction's connection — the
  // badge ordering section (admin-unread.js) computes counts inside its
  // advisory-lock transaction and must not borrow a second pool
  // connection while holding one.
  // An owner-only row (metadata.ownerOnly) counts for the owner login only (`fullAccess`), as getAdminNotifications lists it.
  async getAdminUnreadCount({ role, technicianId = null, fullAccess = false } = {}, trx = null) {
    const query = excludeActivityOnlyFromBell(scopeAdminFeedToRole(
      (trx || db)('notifications').where({ recipient_type: 'admin' }).whereNull('done_at'),
      role, technicianId,
    ))
      .whereNull('read_at');
    if (!fullAccess) query.whereRaw("COALESCE(metadata->>'ownerOnly', '') <> 'true'");
    hideTurnedDown(query, technicianId, { counting: true });
    const [{ count }] = await query.count('* as count');
    return parseInt(count);
  },

  // Get notifications for a customer
  async getCustomerNotifications(customerId, limit = 50, offset = 0) {
    return db('notifications')
      .where({ recipient_type: 'customer', recipient_id: customerId })
      .orderBy('created_at', 'desc')
      .limit(limit).offset(offset);
  },

  // Get unread count for customer
  async getCustomerUnreadCount(customerId) {
    const [{ count }] = await db('notifications')
      .where({ recipient_type: 'customer', recipient_id: customerId })
      .whereNull('read_at')
      .count('* as count');
    return parseInt(count);
  },

  // Mark as read
  async markRead(notificationId, customerId = null) {
    let q = db('notifications').where({ id: notificationId });
    if (customerId) q = q.where({ recipient_type: 'customer', recipient_id: customerId });
    const updated = await q.update({ read_at: new Date() });
    return updated > 0;
  },

  // Mark a single admin notification read — scoped to recipient_type 'admin' so
  // the admin endpoint can't clear a customer's notification by supplying its id
  // (admin notifications are the shared admin queue; customer rows are off-limits).
  async markReadAdmin(notificationId, { role, technicianId = null, fullAccess = false } = {}) {
    // Same role predicate as the reads: a technician must not be able to
    // mark a hidden adminRoleOnly row read before the owner sees it. Likewise
    // an owner-only row (metadata.ownerOnly) is the owner login's alone.
    const query = scopeAdminFeedToRole(
      db('notifications').where({ id: notificationId, recipient_type: 'admin' }),
      role, technicianId,
    );
    if (!fullAccess) query.whereRaw("COALESCE(metadata->>'ownerOnly', '') <> 'true'");
    const updated = await query.update({ read_at: new Date() });
    return updated > 0;
  },

  // Mark admin rows done: the ONE id-addressed done writer (see doneColumns).
  // Admin rows only, only those not already done, under the same role scope
  // as mark-read. read_at is stamped too so every reader keyed on it agrees.
  // `by`: an admin user id, 'claude', or a system component. Returns the
  // number of rows marked.
  // expectedVersion (single id only): the content version the caller saw
  // (NOTIFICATION_VERSION_SQL). The row is marked only while it still has that
  // version, so a refresh that rewrote the row since cannot be marked done
  // unseen. Callers without it (Claude, system) mark whatever is standing.
  async markAdminDone(ids, { by, resolution = null, role, technicianId = null, expectedVersion = null } = {}, connection = db) {
    const list = [...new Set([].concat(ids ?? []).filter(Boolean).map(String))];
    if (!list.length || !by) return 0;
    if (expectedVersion != null && list.length !== 1) return 0;
    let query = scopeAdminFeedToRole(
      connection('notifications').whereIn('id', list).where({ recipient_type: 'admin' }).whereNull('done_at'),
      role, technicianId,
    );
    if (expectedVersion != null) query = query.whereRaw(`${NOTIFICATION_VERSION_SQL} = ?`, [String(expectedVersion)]);
    const updated = await query.update(doneColumns({ by, resolution, keepExisting: true, conn: connection }));
    if (updated) {
      logger.info(`[notifications] marked ${updated} admin notification(s) done`);
      // A call request on an estimate lives in the bell, so Done closes the request behind it.
      await require('./portal-inbox').closeCallRequestsOfDoneAlerts(list, connection);
    }
    return updated;
  },

  // Put a done admin row back in the bell (read_at is left as it is).
  // expectedDoneAt (required): the done_at token the Recently-done list served
  // (done_at::text, full precision). A stale list must not clear a NEWER
  // completion of the same row, so the row is reopened only while its done_at
  // still equals the token. Only a row a PERSON closed, or the quiet fall-off
  // closed, can be reopened (REOPENABLE_DONE_BY_SQL). The reopen stamps
  // metadata.quietHoldFrom (any reopened row: the fall-off rule waits 72 hours
  // from it). Returns 'reopened', 'changed' (still done, but not
  // by the close the caller saw), 'not_reopenable' (a system close) or
  // 'not_found' (missing, or not done any more).
  async reopenAdminDone(notificationId, { expectedDoneAt, now = new Date() } = {}, connection = db) {
    if (expectedDoneAt == null || expectedDoneAt === '') return 'changed';
    // One transaction with the reopen: a text follow-up alert an older build keyed on the promise or its text takes the
    // customer's key (or folds into the customer's open alert) before anyone sees it open (adoptOlderKeyAlerts).
    const updated = await connection.transaction(async (trx) => {
      await require('./sms-operational-actions').lockOlderKeyAlertCustomers(trx, [notificationId]);
      const reopened = await trx('notifications')
        .where({ id: notificationId, recipient_type: 'admin' })
        .whereNotNull('done_at')
        .whereRaw('done_at = ?::timestamptz', [String(expectedDoneAt)])
        .whereRaw(REOPENABLE_DONE_BY_SQL)
        .update({
          ...DONE_CLEARED,
          metadata: trx.raw("COALESCE(metadata, '{}'::jsonb) || ?::jsonb", [JSON.stringify({ [QUIET_HOLD_KEY]: now.toISOString() })]),
        });
      if (reopened > 0) {
        await require('./sms-operational-actions').adoptOlderKeyAlerts(trx, { notificationIds: [notificationId], now });
        await require('./portal-inbox').reopenCallRequestsOfAlerts([notificationId], trx);
      }
      return reopened;
    });
    if (updated > 0) return 'reopened';
    const row = await connection('notifications')
      .where({ id: notificationId, recipient_type: 'admin' })
      .first('done_at', connection.raw('done_at = ?::timestamptz AS fence_ok', [String(expectedDoneAt)]));
    if (!row || row.done_at == null) return 'not_found';
    if (!row.fence_ok) return 'changed';
    return 'not_reopenable';
  },

  // Mark all read for admin
  // An owner-only row (metadata.ownerOnly) is read only by the owner login (`fullAccess`): another login's "Mark all
  // read" never clears the owner's unread Claude plans. Already-done rows stay untouched (docs/admin-notifications.md §4.5),
  // so quiet-72h fall-offs and system closes never get a retroactive read_at stamp.
  async markAllReadAdmin({ role, technicianId = null, fullAccess = false } = {}) {
    const query = excludeActivityOnlyFromBell(scopeAdminFeedToRole(
      db('notifications').where({ recipient_type: 'admin' }),
      role, technicianId,
    )).whereNull('done_at').whereNull('read_at');
    if (!fullAccess) query.whereRaw("COALESCE(metadata->>'ownerOnly', '') <> 'true'");
    hideTurnedDown(query, technicianId, { counting: true }); // what is not new for this person stays new for the others
    await query.update({ read_at: new Date() });
  },

  // Mark a customer's inbound_sms admin bells read — the ONE writer for
  // thread-scoped bell reads (thread open in Communications, and the webhook's
  // "thread was read while the bell was being written" post-check). Same
  // recipient/role scoping as every other admin read. `before` bounds to bells
  // that existed when the read request entered; `twilioSid` narrows to the
  // single bell written for one inbound message.
  // Retires inbound_sms bells. By customer (the thread deep-link) and/or
  // by the message SID(s) the bell was written for — an unknown-sender
  // bell has no customer, so the SID is its only handle (codex #4210 P2).
  async markInboundSmsReadAdmin({ customerId, before = new Date(), twilioSid = null, twilioSids = null, role } = {}) {
    const sids = [...(twilioSids || []), ...(twilioSid ? [twilioSid] : [])].filter(Boolean);
    if (!customerId && !sids.length) return 0;
    let q = scopeAdminFeedToRole(
      db('notifications')
        .where({ recipient_type: 'admin' })
        .where((b) => b
          .where('category', 'inbound_sms')
          .orWhere((nl) => nl
            .where('category', 'new_lead')
            .where((smsOnly) => smsOnly
              .where('link', 'like', `${'/admin/communications'}%`)
              .orWhereRaw("COALESCE(metadata->>'dedupeKey', '') LIKE 'sms-tracking-thread:%'")))),
      role,
    )
      .whereNull('read_at')
      .where('created_at', '<=', before);
    // A shared thread row (dedupeKey sms-thread:<customerId>) stands for EVERY
    // text from that customer, so reading one message is not reading the row.
    // The ONE rule for it, whichever caller reaches here: a SID never clears it,
    // and a customer-wide clear (the thread open, the webhook's post-write read
    // check, the cross-clear) clears it only when that customer has no unread
    // inbound text left on any business number.
    const THREAD_ROW_SQL = "COALESCE(metadata->>'dedupeKey', '') LIKE 'sms-thread:%'";
    // The thread link, bare or with the alerted message (&message=<sid>, sms_reply).
    if (customerId) {
      q = q.whereRaw("split_part(link, '&message=', 1) = ?", [`/admin/communications?thread=${customerId}`])
        .whereRaw(`(NOT (${THREAD_ROW_SQL}) OR NOT (${CUSTOMER_UNREAD_INBOUND_SQL}))`, [customerId, customerId]);
    }
    if (sids.length) {
      q = q.whereRaw(
        customerId
          ? `(${THREAD_ROW_SQL} OR metadata->'payload'->>'twilioSid' = ANY(?))`
          : `(NOT (${THREAD_ROW_SQL}) AND metadata->'payload'->>'twilioSid' = ANY(?))`,
        [sids],
      );
    }
    return q.update({ read_at: new Date() });
  },

  // Applicant-reply bells for one application, once the owner has opened
  // it in Recruiting (PR #4623 r20): read up to the snapshot they saw.
  // `replyId` narrows the clear to ONE reply's bell (the post-write check in
  // recruiting-inbound.js retires a bell whose reply was already read).
  async markApplicantRepliesReadAdmin({ applicationId, replyId = null, replyIds = null, before = new Date(), role } = {}) {
    if (!applicationId) return 0;
    if (Array.isArray(replyIds) && !replyIds.length) return 0;
    let q = scopeAdminFeedToRole(
      db('notifications').where({ recipient_type: 'admin', category: 'job_application' }),
      role,
    )
      .whereRaw("COALESCE(metadata->>'triggerKey', '') = 'job_applicant_reply'")
      .whereRaw("metadata->'payload'->>'applicationId' = ?", [String(applicationId)])
      .whereNull('read_at')
      .where('created_at', '<=', before);
    if (replyId) q = q.whereRaw("metadata->'payload'->>'replyId' = ?", [String(replyId)]);
    // Bound to the replies the reader actually saw (Codex #4623 r29 P1).
    if (Array.isArray(replyIds)) q = q.whereRaw("metadata->'payload'->>'replyId' = ANY (?::text[])", [replyIds.map(String)]);
    return q.update({ read_at: new Date() });
  },

  // Retire superseded call alerts without crossing triggers: voicemail
  // supersedes a missed call; a booking supersedes a repeat-caller alert.
  // System writer (no role scoping): every admin copy is retired.
  async supersedeMissedCallAdmin({ callLogId, callSid, triggerKey = 'customer_missed_call', resolution = 'Superseded by a newer event on the same call' } = {}) {
    if (!callLogId && callSid) {
      const row = await db('call_log').where('twilio_call_sid', callSid).first('id');
      callLogId = row?.id || null;
    }
    if (!callLogId) return 0;
    // Both triggers share the category; the caller must name which event
    // became obsolete so voicemail and booking cannot retire each other's bell.
    return openToCloser(db('notifications')
      .where({ recipient_type: 'admin', category: 'missed_call' })
      .whereRaw("metadata->>'triggerKey' = ?", [triggerKey]), 'supersede')
      .whereRaw("metadata->'payload'->>'callLogId' = ?", [String(callLogId)])
      .update(doneColumns({ by: 'supersede', resolution, keepExisting: true }));
  },

  // Mark all read for customer
  async markAllReadCustomer(customerId) {
    await db('notifications').where({ recipient_type: 'customer', recipient_id: customerId }).whereNull('read_at').update({ read_at: new Date() });
  },
};

function getCategoryIcon(category) {
  const icons = {
    inbound_sms: '\u{1F4AC}', approval: '\u2705', new_lead: '\u{1F514}', estimate: '\u{1F4CB}',
    payment: '\u{1F4B0}', review: '\u2B50', schedule: '\u{1F4C5}', churn_risk: '\u26A0\uFE0F',
    token_alert: '\u{1F511}', system: '\u{1F527}',
    knowledge: '\u{1F4DA}',
    service: '\u{1F3E0}', appointment: '\u{1F4C5}', billing: '\u{1F4B3}', document: '\u{1F4C4}',
    lawn_health: '\u{1F331}', referral: '\u{1F381}', account: '\u{1F464}',
    visit_prep_photos: '\u{1F4F7}',
  };
  return icons[category] || '\u{1F514}';
}

module.exports = NotificationService;
module.exports.safeErrorSummary = safeErrorSummary;
module.exports._private = {
  resolveRingOnRefresh,
  mergeRefreshMetadata,
  safeErrorSummary,
  CUSTOMER_PREFERENCE_KEYS,
  customerPreferenceEnabled,
  existingCustomerNotification,
  truncateAtWord,
  applyAdminBrevityGuard,
  normalizeAdminNotificationText,
  excludeActivityOnlyFromBell,
  NOTIFICATION_VERSION_SQL,
  REMINDER_STAMP_KEYS,
  doneColumns,
  openToCloser,
  isPersonDoneBy,
  isReopenableDoneBy,
  PERSON_DONE_BY_SQL,
  REOPENABLE_DONE_BY_SQL,
  KEEP_DB_HOLD_SQL,
  QUIET_FALL_OFF_DONE_BY,
  closedByQuietPolicy,
  QUIET_HOLD_KEY,
  DONE_CLEARED,
  MAX_ADMIN_TITLE_CHARS,
  MAX_ADMIN_BODY_CHARS,
  DIGEST_CATEGORY,
};
