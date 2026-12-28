/**
 * Stale-visit sweep — exception-based ops guard for past-dated open visits.
 *
 * The 6PM missed-appointment check only looks at a yesterday→today window of
 * pending/confirmed rows, and the late/unassigned detectors are today-scoped —
 * anything that slips past them just accumulates silently. The July 2026 audit
 * found 250 past-dated scheduled_services still sitting in an open status
 * (pending/confirmed/en_route/on_site) with no surface listing them anywhere.
 * This sweep rings ONE admin bell summarizing that backlog.
 *
 * Detection-only by design (owner's standing rule: hands-off + exception-based
 * — green auto-applies, exceptions park for review): the sweep NEVER mutates
 * the rows. Closing a stale visit out stays a human call — complete it (the
 * dispatch backfill path), reschedule it, or cancel it.
 *
 * Quiet when clean, quiet when unchanged: the bell re-rings only when the
 * backlog summary differs from the last bell's, or when that bell is older
 * than REMIND_DAYS (a frozen backlog shouldn't go silent forever).
 *
 * One open row: a new bell closes the older open ones (their list is out of
 * date), and a clean sweep clears them all, dismissed ones too. Before, each changed night left
 * its own row open for 3 days (2026-11: three rows with one title, the
 * counts 61, 64 and 67). Through admin-alert-episodes.js, as the WDO
 * attention sweep does; ALERT_EPISODES off = no close.
 *
 * Gate: staleVisitSweep (GATE_STALE_VISIT_SWEEP). Reads scheduled_services;
 * writes nothing but admin notifications.
 */

const crypto = require('crypto');

const db = require('../models/db');
const logger = require('./logger');
const NotificationService = require('./notification-service');
const { etCalendarDaysUntil, etDateString } = require('../utils/datetime-et');
const { LATE_CLOSE_ASK_MAX_DAYS } = require('./review-visit-day');

const OPEN_STATUSES = ['pending', 'confirmed', 'en_route', 'on_site'];
const REMIND_DAYS = 7;
const CATEGORY = 'stale_visit_sweep';
const SUPERSEDED_RESOLUTION = 'Replaced by a newer list of stale visits';
const CLEARED_RESOLUTION = 'Cleared: no past-dated visit is still open';
const CLEAR_REASON = 'stale_visits_clear';

function applyStaleVisitEligibility(query, today, tableAlias = null) {
  const { heldVisitSubquery } = require('./street-level-hold');
  const { INTERNAL_TEST_CUSTOMER_IDS } = require('./internal-test-customers');
  const col = (name) => (tableAlias ? `${tableAlias}.${name}` : name);
  const tableRef = tableAlias || 'scheduled_services';
  require('./visit-hold').excludeHeld(query.whereIn(col('status'), OPEN_STATUSES), tableRef)
    .where(col('scheduled_date'), '<', today)
    .where((q) => q.whereNotNull(col('customer_id')).orWhereNull(col('reservation_expires_at')))
    .whereNotExists(function unclearedAddressHold() {
      heldVisitSubquery(this, tableRef);
    });
  if (INTERNAL_TEST_CUSTOMER_IDS.length) {
    query.where((q) => q.whereNull(col('customer_id')).orWhereNotIn(col('customer_id'), INTERNAL_TEST_CUSTOMER_IDS));
  }
  return query;
}

// Query failures propagate — a schema/connection outage must surface as a
// failed sweep in the scheduler's error log, never as clean:true (this sweep
// exists to catch silence; it can't be allowed to produce it).
async function findStaleVisits(now = new Date()) {
  // scheduled_date is an ET wall-clock DATE — compare it to an ET calendar
  // date string, never a UTC instant (a JS timestamp cutoff would flag a
  // visit on its own scheduled evening once UTC rolls past midnight). No age
  // floor on purpose: same-day misses belong to the 6PM checker; by this
  // sweep's definition every match is at least a day past.
  const today = etDateString(now);
  const { isInternalTestCustomerId } = require('./internal-test-customers');
  const rows = await applyStaleVisitEligibility(db('scheduled_services'), today, null)
    .select('id', 'status', 'scheduled_date', 'customer_id');
  return rows.filter((row) => !isInternalTestCustomerId(row.customer_id));
}

// Plain DATE columns come back from pg as Date objects — normalize to the
// YYYY-MM-DD string the summary/signature compare on.
function dateOnly(value) {
  return value ? String(value instanceof Date ? value.toISOString() : value).slice(0, 10) : null;
}

function countsByStatus(visits) {
  const counts = {};
  for (const status of OPEN_STATUSES) counts[status] = 0;
  for (const v of visits) {
    if (counts[v.status] == null) counts[v.status] = 0;
    counts[v.status] += 1;
  }
  return counts;
}

function oldestDate(visits) {
  let oldest = null;
  for (const v of visits) {
    const d = dateOnly(v.scheduled_date);
    if (d && (!oldest || d < oldest)) oldest = d;
  }
  return oldest;
}

// Open past-dated visits still inside the 7-day late-close review-ask window (owner 2026-12-15):
// closing these before day 8 still sends the customer's normal review ask.
function recentReviewWindowCount(visits, now = new Date()) {
  let count = 0;
  for (const v of visits) {
    const d = dateOnly(v.scheduled_date);
    if (!d) continue;
    const gap = etCalendarDaysUntil(d, now);
    if (gap < 0 && gap >= -LATE_CLOSE_ASK_MAX_DAYS) count += 1;
  }
  return count;
}

// Stable fingerprint of the backlog picture: total + per-status counts +
// oldest date + a hash of the sorted member IDs. Identical picture two nights
// running → no second bell. The ID hash is what makes MEMBERSHIP churn ring
// (WDO-attention precedent — its bells cover per-item ids): one visit
// resolving while another goes stale can leave every count and the oldest
// date unchanged, and that swap must still bell.
function summarySignature(visits) {
  const counts = countsByStatus(visits);
  const parts = Object.keys(counts).sort().map((s) => `${s}:${counts[s]}`);
  const idHash = crypto.createHash('sha256')
    .update(visits.map((v) => String(v.id)).sort().join('|'))
    .digest('hex')
    .slice(0, 16);
  return `total:${visits.length}|${parts.join('|')}|oldest:${oldestDate(visits) || 'none'}|ids:${idHash}`;
}

function summarize(visits, now = new Date()) {
  const counts = countsByStatus(visits);
  const breakdown = OPEN_STATUSES
    .filter((s) => counts[s] > 0)
    .map((s) => `${counts[s]} ${s.replace('_', ' ')}`)
    .join(', ');
  const oldest = oldestDate(visits);
  const recent = recentReviewWindowCount(visits, now);
  const recentPart = recent > 0
    ? `, ${recent} from the last ${LATE_CLOSE_ASK_MAX_DAYS} days (inside review-ask window)`
    : '';
  return `${visits.length} past-dated visit${visits.length === 1 ? '' : 's'} still open (${breakdown})${recentPart}${oldest ? `, oldest ${oldest}` : ''}`;
}

// Latest prior bell for this category — the dedupe baseline. Propagates on
// failure (same contract as findStaleVisits): a broken dedupe read must fail
// the sweep loudly, not silently re-ring or go quiet.
async function lastBell() {
  const prior = await db('notifications')
    .where({ recipient_type: 'admin', category: CATEGORY })
    .orderBy('created_at', 'desc')
    .first('metadata', 'created_at');
  if (!prior) return null;
  let meta = prior.metadata;
  if (typeof meta === 'string') { try { meta = JSON.parse(meta); } catch { meta = null; } }
  // A row a clean sweep closed is no baseline: the backlog went to zero after it, so the same visits open
  // again are a new backlog and must ring, not read as the list the owner was already told about.
  if (meta?.autoClearedReason === CLEAR_REASON) return null;
  return { signature: meta?.summary_signature || null, createdAt: prior.created_at };
}

// This sweep's rows nobody has closed. Read BEFORE a new bell is written, so the new row is never in the list.
// Empty while ALERT_EPISODES is off (the close kill switch every episodes caller reads): nothing is closed then.
async function openRowIds() {
  if (!require('../config/feature-gates').alertEpisodesLive()) return [];
  const rows = await db('notifications')
    .where({ recipient_type: 'admin', category: CATEGORY })
    .whereNull('done_at')
    .select('id');
  return rows.map((r) => r.id);
}

// A newer list replaced these rows. By id: only the rows that were open before the new bell.
async function closeSuperseded(ids, now) {
  if (!ids.length) return 0;
  return Number(await require('./admin-alert-episodes').closeAdminAlertIds(db, ids, 'stale_visits_superseded', { now, resolution: SUPERSEDED_RESOLUTION })) || 0;
}

// Nothing is stale: stamp every row of this sweep that is not yet cleared, done or not, as the WDO attention
// sweep does. A row a person (or the 3-day rule) already closed keeps its own done stamps and still gets the
// clear stamp, so lastBell stops reading it as the baseline and the same visits open again ring.
async function closeCleared(now) {
  if (!require('../config/feature-gates').alertEpisodesLive()) return 0;
  const episodes = require('./admin-alert-episodes');
  const keys = await episodes.openAdminAlertKeys(db, `${CATEGORY}:`);
  if (!keys.length) return 0;
  return Number(await episodes.closeAdminAlertKeys(db, keys, CLEAR_REASON, { now, resolution: CLEARED_RESOLUTION })) || 0;
}

function etDayNumber(value) {
  const date = value instanceof Date ? value : new Date(value);
  const [y, m, d] = etDateString(date).split('-').map(Number);
  return Date.UTC(y, m - 1, d) / 86400000;
}

function priorBellCovers(prior, signature, now = new Date()) {
  if (!prior || prior.signature !== signature) return false;
  // ET calendar days, not elapsed hours — the cron fires at a fixed ET
  // wall-clock time, and a DST transition would otherwise stretch the
  // seven-night window to an eighth night.
  return etDayNumber(now) - etDayNumber(prior.createdAt) < REMIND_DAYS;
}

async function runStaleVisitSweep({ now = new Date() } = {}) {
  const { isEnabled } = require('../config/feature-gates');
  if (!isEnabled('staleVisitSweep')) return { skipped: true, reason: 'gated_off' };

  // Read-then-notify with no unique constraint — serialize across replicas
  // and deploy overlap the same way the WDO attention sweep does.
  const { runExclusive } = require('../utils/cron-lock');
  return runExclusive('stale-visit-sweep', async () => {
    const visits = await findStaleVisits(now);
    if (!visits.length) {
      return { ok: true, clean: true, closed: await closeCleared(now) };
    }

    const signature = summarySignature(visits);
    if (priorBellCovers(await lastBell(), signature, now)) {
      return { ok: true, deduped: true, items: visits.length };
    }

    const standing = await openRowIds();
    const recentCount = recentReviewWindowCount(visits, now);
    const summary = summarize(visits, now);
    const bell = await NotificationService.notifyAdmin(
      CATEGORY,
      'Stale visits need attention',
      `${summary}. Each is a past day the schedule still shows as open — complete (backfill), reschedule, or cancel them from Schedule follow-ups.`,
      {
        link: '/admin/dispatch?tab=schedule&view=follow-ups',
        metadata: {
          area: 'Schedule', severity: 'needs-you', who: 'person',
          dedupeKey: `${CATEGORY}:${signature}`.slice(0, 200),
          summary_signature: signature,
          counts: countsByStatus(visits),
          total: visits.length,
          recent_count: recentCount,
          review_window_days: LATE_CLOSE_ASK_MAX_DAYS,
          oldest_date: oldestDate(visits),
        },
      },
    );
    // notifyAdmin returns null when the insert fails (its create() swallows
    // the error) — a bell that didn't land must fail the sweep loudly, not
    // record a ring and go quiet until the picture changes. (Intentional
    // suppression returns a truthy sentinel and correctly counts as rung.)
    if (!bell) throw new Error('admin notification insert failed — bell not recorded');
    logger.info(`[stale-visit-sweep] rang: ${summary}`);
    // A suppressed write (the sentinel { id: null, suppressed: true }) left no new row: the older rows stay.
    const closed = bell.suppressed === true ? 0 : await closeSuperseded(standing, now);
    return { ok: true, rang: true, items: visits.length, closed };
  });
}

module.exports = {
  OPEN_STATUSES,
  applyStaleVisitEligibility,
  runStaleVisitSweep,
  _private: { findStaleVisits, countsByStatus, oldestDate, recentReviewWindowCount, summarySignature, summarize, priorBellCovers },
};
