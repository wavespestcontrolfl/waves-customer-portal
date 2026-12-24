/**
 * Dashboard "By service line" card (GET /api/admin/dashboard/service-lines).
 *
 * Three numbers per service line for the selected dashboard period:
 *   1. close rate   - RESOLVED-ONLY denominator, same rule as the client's
 *                     PipelineAnalytics + estimate-winloss.js: won = accepted or
 *                     booked another way (booked_other_way is the latter's count),
 *                     lost = declined or expired, resolution date = accepted_at /
 *                     declined_at / expires_at (same fallback chain) inside the
 *                     window, archived rows out, dead dispositions leave the math.
 *   2. aging7       - live backlog: sent/viewed estimates sent over 7 days ago.
 *                     NOT period-bound.
 *   3. ret90        - first-90-day retention of customers who converted in
 *                     [from - 180d, to - 90d] (every member has had 90 days).
 *
 * The cost to win a customer is not split by line. It has one formula, all paid
 * marketing in the last 90 days over the plan customers it won, shown on the scorecard
 * (dashboard plan step 2, owner 2026-12-20). Ad spend tied to single leads covers
 * too little of that spend to divide by line.
 *
 * Read-only. Each query is wrapped in its own try/catch so one
 * failing query returns that field as null plus a caveat, never a 500
 * (the /retention-cohort pattern). The math is split into pure functions so
 * the test can call it without Express.
 */

const db = require('../models/db');
const logger = require('./logger');
const { CUSTOMER_STAGES, CONVERSION_DATE_SQL } = require('./customer-stages');
const { INTERNAL_TEST_CUSTOMERS } = require('./internal-test-customers');
const { inferEstimateServiceLines, SERVICE_LINE_LABELS } = require('./estimate-service-lines');
// Canonical win/loss helpers (estimate-winloss.js owns the fallback chains and
// the excluded-disposition rule; this card must never carry its own copy).
const { sentAnchorMs, resolutionDateMs, effectiveDisposition, excludedFromRatesRow, isBookedOtherWayRow } = require('./estimate-winloss');
const { parseETDateTime } = require('../utils/datetime-et');

const DAY_MS = 86400000;
const RESOLVED_STATUSES = ['accepted', 'declined', 'expired'];
const OPEN_STATUSES = ['sent', 'viewed'];
const UNKNOWN_KEY = 'unknown';
const ALWAYS_KEYS = ['pest', 'lawn'];
const CHUNK = 500;

const BASE_CAVEATS = [
  'An estimate or customer with several service lines counts once in EACH of its lines, so rows add up to more than the totals.',
  'Close rate = (accepted + booked another way) / (accepted + booked another way + declined or expired) resolved in the period; open offers and dead rows are left out.',
  'Open >7d is the live backlog today (sent or viewed over 7 days ago), not limited to the period.',
];

function labelFor(key) {
  if (key === UNKNOWN_KEY) return 'Other / unclear';
  return SERVICE_LINE_LABELS[key] || key;
}

// Distinct service-line keys of an estimate row; never empty.
function estimateLineKeys(row) {
  let lines = [];
  try { lines = inferEstimateServiceLines(row) || []; } catch { lines = []; }
  const keys = [...new Set(lines.map((l) => l && l.key).filter(Boolean))];
  return keys.length ? keys : [UNKNOWN_KEY];
}

const pct1 = (num, den) => (den >= 1 ? Math.round((num / den) * 1000) / 10 : null);

// First durable delivery evidence, not sent_at alone: an accept that won the
// in-flight send claim has deliveryState.firstDeliveredAt and no sent_at, and
// a resend must not reset the age (estimate-winloss rule).
function tallyDelivery(row, keys, cell, win, agingCutoff) {
  const sentMs = sentAnchorMs(row);
  const open = OPEN_STATUSES.includes(row.status);
  const sentInWindow = sentMs != null && sentMs >= win.fromMs && sentMs < win.toMs;
  const aging = open && sentMs != null && sentMs < agingCutoff;
  for (const k of keys) {
    if (sentInWindow) {
      cell(k).sent += 1;
      if (open) cell(k).open += 1;
    }
    if (aging) cell(k).aging7 += 1;
  }
}

// 'accepted' | 'booked' | 'lost' for a row resolved inside the window, else
// null. Dead rows leave the math; an expired offer whose customer converted
// another way (reclaimed) is a win.
function closeOutcome(row, win) {
  if (!RESOLVED_STATUSES.includes(row.status)) return null;
  const disposition = effectiveDisposition(row);
  if (excludedFromRatesRow(row, disposition)) return null;
  const booked = isBookedOtherWayRow(row, disposition);
  const at = resolutionDateMs(row);
  if (at == null || at < win.fromMs || at >= win.toMs) return null;
  if (row.status === 'accepted') return 'accepted';
  return booked ? 'booked' : 'lost';
}

// ── 1 + 2: close rate, sent, open, aging ─────────────────────────────────
// win = { fromMs, toMs } with toMs EXCLUSIVE (ET midnight after the last day).
function buildCloseStats(rows, win, nowMs) {
  const byLine = new Map();
  const cell = (key) => {
    if (!byLine.has(key)) byLine.set(key, { sent: 0, accepted: 0, booked: 0, lost: 0, open: 0, aging7: 0 });
    return byLine.get(key);
  };
  const agingCutoff = nowMs - 7 * DAY_MS;
  for (const row of rows) {
    if (row.archived_at) continue;
    const keys = estimateLineKeys(row);
    tallyDelivery(row, keys, cell, win, agingCutoff);
    const outcome = closeOutcome(row, win);
    if (!outcome) continue;
    for (const k of keys) {
      // `accepted` is the won count: accepted online plus booked another
      // way; `booked` says how many of those were booked another way.
      if (outcome === 'lost') cell(k).lost += 1;
      else cell(k).accepted += 1;
      if (outcome === 'booked') cell(k).booked += 1;
    }
  }
  return byLine;
}

// ── 3: first-90-day retention ────────────────────────────────────────────
// customers: { id, pipeline_stage, churned_at: 'YYYY-MM-DD'|null, conv: 'YYYY-MM-DD' }
// linesByCustomer: Map(customerId -> [keys]) from accepted estimates.
function addDaysStr(dateStr, n) {
  const [y, m, d] = String(dateStr).slice(0, 10).split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

// Exit date by CAUSE, mirroring /retention-cohort: live now = active, not
// deleted, in a customer stage. Otherwise churned/dormant exit on churned_at
// (else the stage-change date); a soft delete exits on deleted_at; an
// active=false row with neither is an undatable deactivation and is dropped
// from the cohort (null), never backdated or counted as retained.
const LEFT_STAGES = new Set(['churned', 'dormant']);
function exitDateStr(c) {
  const liveNow = c.active === true && c.deleted_at == null && CUSTOMER_STAGES.includes(c.pipeline_stage);
  if (liveNow) return Infinity;
  let exit = null;
  if (LEFT_STAGES.has(c.pipeline_stage)) exit = c.churned_at || c.stage_changed_at;
  else if (c.deleted_at) exit = c.deleted_at;
  return exit ? String(exit).slice(0, 10) : null;
}

// true = retained past day 90, false = left inside 90 days, null = undatable (excluded).
function isRetained90(c) {
  const exit = exitDateStr(c);
  if (exit === Infinity) return true;
  if (exit == null || !c.conv) return null;
  return exit > addDaysStr(c.conv, 90);
}

function buildRetention(customers, linesByCustomer) {
  const byLine = new Map();
  for (const c of customers) {
    const keys = linesByCustomer.get(c.id) || [UNKNOWN_KEY];
    const retained = isRetained90(c);
    if (retained == null) continue; // undatable deactivation → not in the cohort
    for (const k of keys) {
      if (!byLine.has(k)) byLine.set(k, { cohort: 0, retained: 0 });
      const cell = byLine.get(k);
      cell.cohort += 1;
      if (retained) cell.retained += 1;
    }
  }
  return byLine;
}

// ── assembly ─────────────────────────────────────────────────────────────
// Each input is a Map or null (query failed -> that field null).
function assembleLines({ close, retention }) {
  const keys = new Set(ALWAYS_KEYS);
  for (const m of [close, retention]) if (m) for (const k of m.keys()) keys.add(k);
  const lines = [];
  for (const key of keys) {
    const c = close ? (close.get(key) || { sent: 0, accepted: 0, booked: 0, lost: 0, open: 0, aging7: 0 }) : null;
    const r = retention ? (retention.get(key) || { cohort: 0, retained: 0 }) : null;
    lines.push({
      key,
      label: labelFor(key),
      sent: c ? c.sent : null,
      accepted: c ? c.accepted : null,
      booked_other_way: c ? c.booked : null,
      lost: c ? c.lost : null,
      resolved: c ? c.accepted + c.lost : null,
      open: c ? c.open : null,
      close_rate: c ? pct1(c.accepted, c.accepted + c.lost) : null,
      aging7: c ? c.aging7 : null,
      ret90: r ? { cohort: r.cohort, retained: r.retained, rate: pct1(r.retained, r.cohort) } : null,
    });
  }
  const isEmpty = (l) => !(l.sent || l.accepted || l.lost || l.open || l.aging7
    || (l.ret90 && l.ret90.cohort));
  return lines
    .filter((l) => ALWAYS_KEYS.includes(l.key) || !isEmpty(l))
    .sort((x, y) => (y.sent || 0) - (x.sent || 0) || x.label.localeCompare(y.label));
}

// ── queries ──────────────────────────────────────────────────────────────
function excludeInternalLeadNames(qb) {
  if (!INTERNAL_TEST_CUSTOMERS.length) return qb;
  return qb.whereNotIn(
    db.raw("LOWER(COALESCE(first_name, '') || ' ' || COALESCE(last_name, ''))"),
    INTERNAL_TEST_CUSTOMERS,
  );
}

// Same exclusion as excludeInternalEstimates in intelligence-bar/dashboard-tools.js
// (not exported there): estimates `e` joined to customers `c`, matched on the
// denormalized customer_name AND the joined customer's name.
function excludeInternalEstimateRows(qb) {
  if (!INTERNAL_TEST_CUSTOMERS.length) return qb;
  return qb
    .whereNotIn(db.raw("LOWER(COALESCE(e.customer_name, ''))"), INTERNAL_TEST_CUSTOMERS)
    .whereNotIn(
      db.raw("LOWER(COALESCE(c.first_name, '') || ' ' || COALESCE(c.last_name, ''))"),
      INTERNAL_TEST_CUSTOMERS,
    );
}

const ET_TS = "?::timestamp AT TIME ZONE 'America/New_York'";
// The durable first-delivery stamp, cast wherever PostgreSQL can read it, as
// main's direct cast did, but NULL where the cast would throw, so one bad
// row never aborts the card query (codex pre-push P1). A superset prefilter:
// a staff quote's stamp with no zone or no time stays a candidate, because
// sentAnchorMs still reads it (codex pre-push P1); sentAnchorMs anchors.
const FIRST_DELIVERED_STAMP = "(e.estimate_data #>> '{deliveryState,firstDeliveredAt}')";
const FIRST_DELIVERED_SQL = `(CASE WHEN pg_input_is_valid(${FIRST_DELIVERED_STAMP}, 'timestamptz') THEN ${FIRST_DELIVERED_STAMP}::timestamptz END)`;
const RESOLVED_AT_SQL = `CASE e.status
  WHEN 'accepted' THEN COALESCE(e.accepted_at, e.created_at)
  WHEN 'declined' THEN COALESCE(e.declined_at, e.updated_at, e.created_at)
  WHEN 'expired' THEN COALESCE(e.expires_at, e.updated_at, e.created_at)
END`;

async function fetchEstimateRows(win, nowMs) {
  const fromTs = `${win.from}T00:00:00`;
  const toTs = `${addDaysStr(win.to, 1)}T00:00:00`;
  const agingTs = new Date(nowMs - 7 * DAY_MS).toISOString();
  const qb = db({ e: 'estimates' })
    .leftJoin({ c: 'customers' }, 'e.customer_id', 'c.id')
    .whereNull('e.archived_at')
    .where(function coarseWindow() {
      // Sent/open/aging anchor on the first delivery evidence (sentAnchorMs):
      // superset prefilter on sent_at, viewed_at, accepted_at and the durable
      // deliveryState.firstDeliveredAt; the precise anchoring happens in JS.
      this.whereRaw(`(e.sent_at >= ${ET_TS} AND e.sent_at < ${ET_TS})`, [fromTs, toTs])
        .orWhereRaw(`(e.viewed_at >= ${ET_TS} AND e.viewed_at < ${ET_TS})`, [fromTs, toTs])
        .orWhereRaw(`(${FIRST_DELIVERED_SQL} >= ${ET_TS} AND ${FIRST_DELIVERED_SQL} < ${ET_TS})`, [fromTs, toTs])
        .orWhereRaw(
          `(e.status IN ('accepted','declined','expired') AND (${RESOLVED_AT_SQL}) >= ${ET_TS} AND (${RESOLVED_AT_SQL}) < ${ET_TS})`,
          [fromTs, toTs],
        )
        .orWhereRaw(`(e.status IN ('sent','viewed') AND (e.sent_at < ? OR e.viewed_at < ? OR ${FIRST_DELIVERED_SQL} < ?))`, [agingTs, agingTs, agingTs]);
    });
  return excludeInternalEstimateRows(qb).select(
    'e.id', 'e.status', 'e.sent_at', 'e.accepted_at', 'e.declined_at', 'e.expires_at',
    'e.created_at', 'e.updated_at', 'e.archived_at', 'e.disposition', 'e.decline_reason',
    'e.viewed_at', 'e.view_count', 'e.last_viewed_at', 'e.source',
    'e.estimate_data', 'e.service_interest', 'e.notes',
  );
}

async function fetchRetentionInputs(win) {
  const cohortFrom = addDaysStr(win.from, -180);
  const cohortTo = addDaysStr(win.to, -90);
  const qb = db('customers')
    .whereRaw(`${CONVERSION_DATE_SQL} >= ?`, [cohortFrom])
    .whereRaw(`${CONVERSION_DATE_SQL} <= ?`, [cohortTo])
    // Same cohort stages as /retention-cohort: past_customer is an archival
    // label, not a churn event (owner ruling 2026-08-07), so it stays out.
    .whereIn('pipeline_stage', [...CUSTOMER_STAGES, 'churned', 'dormant']);
  excludeInternalLeadNames(qb);
  const customers = await qb.select(
    'id',
    'pipeline_stage',
    'active',
    db.raw("to_char((deleted_at AT TIME ZONE 'America/New_York')::date, 'YYYY-MM-DD') as deleted_at"),
    db.raw("to_char((pipeline_stage_changed_at AT TIME ZONE 'America/New_York')::date, 'YYYY-MM-DD') as stage_changed_at"),
    db.raw("to_char(churned_at, 'YYYY-MM-DD') as churned_at"),
    db.raw(`to_char(${CONVERSION_DATE_SQL}, 'YYYY-MM-DD') as conv`),
  );
  // Lines come from the estimates accepted in the customer's FIRST 90 days
  // only (accepted_at, else created_at, on or before conv + 90d) — a lawn
  // upsell a year later must not rewrite the historical lawn cohort.
  const day90ByCustomer = new Map(customers.filter((c) => c.conv).map((c) => [c.id, addDaysStr(c.conv, 90)]));
  const linesByCustomer = new Map();
  const ids = customers.map((c) => c.id);
  for (let i = 0; i < ids.length; i += CHUNK) {
    const rows = await db('estimates')
      .whereIn('customer_id', ids.slice(i, i + CHUNK))
      .where('status', 'accepted')
      .select('customer_id', 'estimate_data', 'service_interest', 'notes',
        db.raw("to_char(COALESCE(accepted_at, created_at) AT TIME ZONE 'America/New_York', 'YYYY-MM-DD') as accepted_on"));
    for (const row of rows) {
      const day90 = day90ByCustomer.get(row.customer_id);
      if (day90 && row.accepted_on && String(row.accepted_on).slice(0, 10) > day90) continue;
      const set = new Set(linesByCustomer.get(row.customer_id) || []);
      for (const k of estimateLineKeys(row)) set.add(k);
      linesByCustomer.set(row.customer_id, [...set]);
    }
  }
  return { customers, linesByCustomer };
}

async function computeServiceLines(win, { now = new Date() } = {}) {
  const nowMs = now.getTime();
  const winMs = {
    fromMs: parseETDateTime(`${win.from}T00:00`).getTime(),
    toMs: parseETDateTime(`${addDaysStr(win.to, 1)}T00:00`).getTime(),
  };
  const caveats = [...BASE_CAVEATS];
  const guard = async (name, fn) => {
    try {
      return await fn();
    } catch (err) {
      logger.error(`[admin-dashboard] /service-lines ${name} query failed: ${err.message}`);
      caveats.push(`${name} could not be loaded right now, so those columns show "—".`);
      return null;
    }
  };

  const [close, retention] = await Promise.all([
    guard('Close rate and open estimates', async () => buildCloseStats(await fetchEstimateRows(win, nowMs), winMs, nowMs)),
    guard('90-day retention', async () => {
      const { customers, linesByCustomer } = await fetchRetentionInputs(win);
      return buildRetention(customers, linesByCustomer);
    }),
  ]);

  return { period: win, lines: assembleLines({ close, retention }), caveats };
}

module.exports = {
  computeServiceLines,
  buildCloseStats,
  buildRetention,
  assembleLines,
  isRetained90,
  exitDateStr,
  BASE_CAVEATS,
};
