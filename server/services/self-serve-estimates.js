/**
 * Self-serve estimates: plan restart (cancellation restart, GATE_CANCEL_FLOW_V2),
 * plan start (the portal pricing card's first-plan quote, GATE_PORTAL_PLAN_START)
 * and the service report's priced cross-sell tap (service_report_cta,
 * GATE_REPORT_CLICK_TO_ESTIMATE) publish an estimate as 'sent' when the customer
 * taps, with nothing delivered. Their sent_at is a mint stamp, not a send, and
 * the mint promises no follow-up (the zero-follow-up contract, codex GH #3671;
 * AGENTS.md gives the report-card and restart mints the same bounds).
 *
 * A staff-facing reader that reads sent_at or a sent status as "we sent this"
 * (a send count or funnel, a staff follow-up prompt) leaves such a row out,
 * unless staff really delivered it later: the admin send path stamps
 * estimate_data.deliveryState.firstDeliveredAt. A report that dates a send or a
 * view (a funnel, a period count, win/loss) reads sentAtSql /
 * countableViewAtSql. The staff follow-up surfaces (the Estimates list and its
 * 9 AM push, the Pipeline board) read a delivered one as stored, as they read
 * any estimate. Customer comms use the separate noEngagementAutomation rule
 * (estimate-comms-eligibility.js).
 *
 * A leaf module (no requires), so any reader can load it with no cycle.
 */
const SELF_SERVE_ESTIMATE_SOURCES = Object.freeze(['plan_restart', 'plan_start', 'service_report_cta']);

// One test for "staff delivered it", in JavaScript and in SQL alike (codex
// pre-push P1: the list and the 9 AM push must agree): firstDeliveredAt is
// there and is not the empty string. SQL reads the value as text (#>>), so a
// JSON null is absent in both forms, and any other value is present in both.
function hasDeliveryStamp(estimateData) {
  const stamp = estimateData?.deliveryState?.firstDeliveredAt;
  return stamp !== undefined && stamp !== null && stamp !== '';
}

// SQL helpers for a row under `alias` (a code constant, never input). A
// self-serve row reads its delivery from firstDeliveredAt, as a timestamptz
// (NULL when absent or unreadable). Any other row keeps its own column.
const SELF_SERVE_SOURCES_SQL = SELF_SERVE_ESTIMATE_SOURCES.map((source) => `'${source}'`).join(', ');
const deliveryStampSql = (alias) => `${alias}.estimate_data #>> '{deliveryState,firstDeliveredAt}'`;
// The stamp as text, NULL when absent or empty: hasDeliveryStamp in SQL.
const presentStampSql = (alias) => `NULLIF(${deliveryStampSql(alias)}, '')`;

// Knex where-callback that keeps every row except an undelivered self-serve
// one, for the estimates table under `alias`. NULL-aware (codex GH #3671 r20
// P2): legacy rows carry source NULL, which a bare NOT IN would drop.
function whereNotUndeliveredSelfServe(alias) {
  return function notUndeliveredSelfServe() {
    this.whereNull(`${alias}.source`)
      .orWhereNotIn(`${alias}.source`, SELF_SERVE_ESTIMATE_SOURCES)
      .orWhereRaw(`${presentStampSql(alias)} IS NOT NULL`);
  };
}

// The same rule on a row already read (its source and parsed estimate_data).
function isUndeliveredSelfServe(source, estimateData) {
  return SELF_SERVE_ESTIMATE_SOURCES.includes(String(source || '')) && !hasDeliveryStamp(estimateData);
}

// A deliveryState stamp PostgreSQL reads as a real instant: a date shape AND
// a value it can read. The shape alone lets an ISO-looking but impossible
// value (Feb 30) abort a whole query at the cast; pg_input_is_valid alone
// accepts special literals such as 'now' and 'infinity' (codex pre-push P1).
// estimate-draft-retire.js's rule, exactly as on main; deliveryInstantSql
// builds on it. `expr` is SQL text built from code constants. No ? in a
// pattern here: these strings go into raw SQL with bindings.
function isoInstantSql(expr) {
  return `(${expr} ~ '^[0-9]{4}-' AND pg_input_is_valid(${expr}, 'timestamptz'))`;
}

// A clock time followed by Z or a numeric offset: the stamp names its own
// zone. Without one, PostgreSQL reads it in the session's zone, so the same
// row could read 4 or 5 hours apart on two connections (codex pre-push P1).
// The clock time keeps a date-only stamp ('2005-07-04') from passing its
// month-day as an offset. The send path always writes toISOString().
const ZONED_STAMP_PATTERN = '[0-9]{2}:[0-9]{2}(:[0-9]{2}([.][0-9]+){0,1}){0,1} {0,1}(Z|[+-][0-9]{2}(:{0,1}[0-9]{2}){0,1})$';

// The stamp deliveryState.<key> of the row under `alias` as a timestamptz,
// for the readers that read it in SQL alone (the two watchers, the dashboard
// service-line card's prefilter). NULL when absent, unreadable or without a
// zone, so a bad stamp never aborts a query and every session reads the same
// instant; a watcher then keeps its task open. `key` is a code constant,
// never input.
function instantAtPathSql(alias, path) {
  const stamp = `(${alias}.estimate_data #>> '{${path}}')`;
  return `(CASE WHEN ${isoInstantSql(stamp)} AND ${stamp} ~ '${ZONED_STAMP_PATTERN}' THEN ${stamp}::timestamptz END)`;
}
function deliveryInstantSql(alias, key) {
  return instantAtPathSql(alias, `deliveryState,${key}`);
}
// When the website quote's link was texted (estimate_data.websiteLinkText.at, a TOP-LEVEL key staff sends never touch).
const websiteLinkTextAtSql = (alias) => instantAtPathSql(alias, 'websiteLinkText,at');

// The reports date a send by firstDeliveredAt in SQL (the Intelligence Bar)
// and in JavaScript (win/loss, the service-line card). Both must read the
// same instant, or both none (codex pre-push P1), so both read only a
// complete ISO instant with an explicit offset: what the send path writes
// (toISOString()), up to the microseconds PostgreSQL's own JSON carries.
// PostgreSQL alone also reads a zone name or a missing offset; JavaScript
// alone rolls an impossible day over (Feb 30 to Mar 1), so that day is
// checked in JavaScript too. Any other stamp is present but unreadable in
// both, and both date the send by sent_at. {0,1} stands for ?.
const ISO_INSTANT_PATTERN = '^(19|20)[0-9]{2}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])'
  + 'T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]([.][0-9]{1,6}){0,1}(Z|[+-](0[0-9]|1[0-4]):[0-5][0-9])$';
const ISO_INSTANT_RE = new RegExp(ISO_INSTANT_PATTERN);
function firstDeliveredAtSql(alias) {
  const stamp = `(${alias}.estimate_data #>> '{deliveryState,firstDeliveredAt}')`;
  return `(CASE WHEN ${stamp} ~ '${ISO_INSTANT_PATTERN}' AND pg_input_is_valid(${stamp}, 'timestamptz') THEN ${stamp}::timestamptz END)`;
}
// In epoch ms; JavaScript keeps whole milliseconds, so it lands on the same
// side of every day and month boundary as PostgreSQL's microseconds.
function firstDeliveredAtMs(estimateData) {
  const stamp = estimateData?.deliveryState?.firstDeliveredAt;
  if (typeof stamp !== 'string' || !ISO_INSTANT_RE.test(stamp)) return null;
  const [year, month, day] = stamp.slice(0, 10).split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, day)).getUTCDate() === day ? Date.parse(stamp) : null;
}
function selfServeOr(alias, selfServeSql, otherSql) {
  return `(CASE WHEN ${alias}.source IN (${SELF_SERVE_SOURCES_SQL}) THEN ${selfServeSql} ELSE ${otherSql} END)`;
}

// isUndeliveredSelfServe as a SQL boolean, for a reader that selects the flag
// rather than load estimate_data (the 9 AM Call today push reads 2,000 rows).
// A source-NULL row gives NULL, which reads as false.
function undeliveredSelfServeSql(alias) {
  return `(${alias}.source IN (${SELF_SERVE_SOURCES_SQL}) AND ${presentStampSql(alias)} IS NULL)`;
}

// A self-serve row's delivery instant: its first real delivery. Its sent_at is
// the mint stamp, and the admin send path rewrites sent_at on every later
// attempt, suppressed ones too (codex pre-push r16 P1), while firstDeliveredAt
// never moves. An undelivered one has none (NULL). A stamp present but
// unreadable still records a staff send, dated by sent_at, so the rows dated
// here are exactly the delivered ones whereNotUndeliveredSelfServe keeps.
// Win/loss reads the same anchor in JavaScript (estimate-winloss.js
// sentAnchorMs).
function deliveredAtSql(alias) {
  const unreadableStamp = `CASE WHEN ${presentStampSql(alias)} IS NOT NULL THEN ${alias}.sent_at END`;
  return `COALESCE(${firstDeliveredAtSql(alias)}, ${unreadableStamp})`;
}

// The instant a row counts as sent: a self-serve row's delivery instant, any
// other row's sent_at.
function sentAtSql(alias) {
  return selfServeOr(alias, deliveredAtSql(alias), `${alias}.sent_at`);
}

// The earliest durable delivery evidence of a row, in SQL: the twin of
// estimate-winloss.js sentAnchorMs, stricter where "delivered" is at stake.
// firstDeliveredAt is the only marker that a send really reached the customer:
// sendEstimateNow stamps it only when a channel really delivered, while a
// suppressed send still rewrites sent_at. So:
//  - a self-serve row reads firstDeliveredAt alone (strict ISO); present but
//    unreadable, or absent, is NULL (its sent_at is only the mint stamp);
//  - any other row takes the earliest of its firstDeliveredAt (lenient:
//    deliveryInstantSql, any zoned stamp such as '2026-10-01 12:00:00.000+00'),
//    its website-link text (estimate_data.websiteLinkText.at, recorded when the
//    quote wizard's text was accepted), its first view and its acceptance.
//    sent_at counts only on a legacy row:
//    created before #3391 began stamping firstDeliveredAt (2026-08-13; the same
//    cutoff lead-reach-stats uses) and with no deliveryState at all;
//  - a staff row whose stamp is PRESENT but unreadable in SQL (unzoned) is NULL,
//    never a fallback, so the reclaim fails closed on it.
const FIRST_DELIVERY_STAMP_SINCE = '2026-08-15T00:00:00-04:00';
function firstDeliveryEvidenceSql(alias) {
  const staffStamp = deliveryInstantSql(alias, 'firstDeliveredAt');
  const unreadableStaffStamp = `(${presentStampSql(alias)} IS NOT NULL AND ${staffStamp} IS NULL)`;
  // Legacy = created before the stamp existed AND no delivery tracking at all (no deliveryState,
  // which every send since writes, suppressed ones too): a pre-cutoff draft sent after the
  // rollout, with every send suppressed, has a deliveryState and is not delivered.
  const legacySentAt = `CASE WHEN ${alias}.created_at < '${FIRST_DELIVERY_STAMP_SINCE}'::timestamptz AND (${alias}.estimate_data -> 'deliveryState') IS NULL THEN ${alias}.sent_at END`;
  return selfServeOr(alias, firstDeliveredAtSql(alias),
    `CASE WHEN ${unreadableStaffStamp} THEN NULL ELSE LEAST(${staffStamp}, ${websiteLinkTextAtSql(alias)}, ${legacySentAt}, ${alias}.viewed_at, ${alias}.accepted_at) END`);
}

const FIRST_DELIVERY_STAMP_SINCE_MS = Date.parse(FIRST_DELIVERY_STAMP_SINCE);
const ZONED_INSTANT_RE = new RegExp(`^[0-9]{4}-[0-9]{2}-[0-9]{2}[T ]${ZONED_STAMP_PATTERN}`);

function parseEstimateData(estimateData) {
  if (!estimateData) return null;
  if (typeof estimateData === 'string') {
    try { return JSON.parse(estimateData); } catch { return null; }
  }
  return typeof estimateData === 'object' ? estimateData : null;
}

function parseZonedDeliveryMs(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!ZONED_INSTANT_RE.test(trimmed)) return null;
  const [year, month, day] = trimmed.slice(0, 10).split('-').map(Number);
  if (new Date(Date.UTC(year, month - 1, day)).getUTCDate() !== day) return null;
  const normalized = trimmed
    .replace(' ', 'T')
    .replace(/ (Z|[+-]\d{2}(?::?\d{2})?)$/, '$1')
    .replace(/([+-]\d{2})$/, '$1:00')
    .replace(/([+-]\d{2})(\d{2})$/, '$1:$2');
  const ms = Date.parse(normalized);
  return Number.isFinite(ms) ? ms : null;
}

function parseColumnInstantMs(value) {
  if (!value) return null;
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof value === 'string' && value.trim()) {
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

function legacySentEvidenceMs(row, estimateData) {
  if (estimateData && Object.prototype.hasOwnProperty.call(estimateData, 'deliveryState')) return null;
  const createdMs = parseColumnInstantMs(row.created_at);
  if (createdMs == null || createdMs >= FIRST_DELIVERY_STAMP_SINCE_MS) return null;
  return parseColumnInstantMs(row.sent_at);
}

// JS twin of firstDeliveryEvidenceSql(alias) for readers inspecting loaded estimate rows.
function firstDeliveryEvidenceMs(row) {
  if (!row || row.archived_at) return null;
  const data = parseEstimateData(row.estimate_data);
  if (isUndeliveredSelfServe(row.source, data)) return null;
  if (SELF_SERVE_ESTIMATE_SOURCES.includes(String(row.source || ''))) {
    return firstDeliveredAtMs(data);
  }
  const stampPresent = hasDeliveryStamp(data);
  const staffStampMs = stampPresent ? parseZonedDeliveryMs(data?.deliveryState?.firstDeliveredAt) : null;
  if (stampPresent && staffStampMs == null) return null;
  const candidates = [
    staffStampMs,
    parseZonedDeliveryMs(data?.websiteLinkText?.at),
    parseColumnInstantMs(row.viewed_at),
    parseColumnInstantMs(row.accepted_at),
    legacySentEvidenceMs(row, data),
  ].filter((ms) => ms != null);
  return candidates.length ? Math.min(...candidates) : null;
}

// A delivery stamp is present (firstDeliveredAt, not empty or JSON null): the
// row WAS delivered even when the stamp is unreadable in SQL.
const deliveryStampPresentSql = (alias) => `(${presentStampSql(alias)} IS NOT NULL)`;

// The instant a row counts as viewed. A self-serve quote is opened in the
// portal before any send, so a later staff send must not turn that look into
// a viewed send (codex pre-push r15): only a view at or after its delivery
// instant (deliveredAtSql, the same anchor its send is dated by) counts. The
// first such view is the earliest one known at or after the delivery: the per-open log (estimate_views), viewed_at and
// last_viewed_at (LEAST skips a NULL). A later open then never moves it to a
// later period (codex pre-push P1), also when the view handler stamped
// viewed_at but its log insert failed, and a legacy row the log predates
// still counts.
function countableViewAtSql(alias) {
  const delivered = deliveredAtSql(alias);
  const firstLoggedOpen = `(SELECT MIN(ev.viewed_at) FROM estimate_views ev WHERE ev.estimate_id = ${alias}.id AND ev.viewed_at >= ${delivered})`;
  const fromDelivery = (column) => `CASE WHEN ${alias}.${column} >= ${delivered} THEN ${alias}.${column} END`;
  return selfServeOr(alias,
    `LEAST(${firstLoggedOpen}, ${fromDelivery('viewed_at')}, ${fromDelivery('last_viewed_at')})`,
    `${alias}.viewed_at`);
}


module.exports = {
  SELF_SERVE_ESTIMATE_SOURCES, firstDeliveryEvidenceSql, firstDeliveryEvidenceMs, deliveryStampPresentSql, whereNotUndeliveredSelfServe, isUndeliveredSelfServe, undeliveredSelfServeSql,
  sentAtSql, countableViewAtSql, isoInstantSql, deliveryInstantSql, firstDeliveredAtMs,
};
