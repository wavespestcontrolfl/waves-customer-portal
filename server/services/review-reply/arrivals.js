/**
 * When we first saw a review (google_reviews.created_at) against when it was
 * written, and what that means for the auto-reply lane (runner.js).
 * Owner ruling 2026-12-26: the reply goes out within 6 hours of first seen.
 */

const db = require('../../models/db');

const HOUR_MS = 60 * 60 * 1000;
// The reply is due by 5.5 h after first seen, so the 5-minute cron and a busy
// batch still land it inside the owner's 6 h.
const REPLY_WITHIN_MS = 6 * HOUR_MS;
const REPLY_DUE_CAP_MS = 5.5 * HOUR_MS;
// A review written more than 48 h before we first saw it is either one Google
// withheld (55 h and 169 h in Dec 2026) or imported history (2026-06-11: the
// first GBP pull brought 22, 93 and 42 old reviews to three locations that
// already had rows). The insert cannot tell them apart, so it queues neither;
// the catch-up decides once the whole pull is visible (arrivedLateAlone).
const LATE_AFTER_MS = 48 * HOUR_MS;
const LATE_MAX_WRITTEN_MS = 14 * 24 * HOUR_MS;
const LATE_SETTLE_MS = 1.5 * HOUR_MS; // spans two hourly syncs
const IMPORT_SPAN_MS = 24 * HOUR_MS;
const LATE_GROUP_MAX = 3;

const ms = (value) => (value ? new Date(value).getTime() : NaN);
const isLateArrival = (row) => ms(row.created_at) - ms(row.review_created_at) > LATE_AFTER_MS;

function insideQueueAge(writtenAt, firstSeenAt, { now, cfg, lateOk }) {
  if (Number.isNaN(ms(writtenAt))) return false;
  if (now.getTime() - ms(firstSeenAt) > cfg.maxQueueAgeHours * HOUR_MS) return false;
  return lateOk || !isLateArrival({ review_created_at: writtenAt, created_at: firstSeenAt });
}

// The two cutoffs every queued row must pass: first seen inside the queue
// age, and not written before anything the lane could have let in (a backstop
// for a row that reached the queue some other way).
function ageCutoffs(now, cfg) {
  const windowMs = cfg.maxQueueAgeHours * HOUR_MS;
  return {
    firstSeen: new Date(now.getTime() - windowMs).toISOString(),
    written: new Date(now.getTime() - windowMs - LATE_MAX_WRITTEN_MS).toISOString(),
  };
}

/**
 * One review Google showed us late, as opposed to imported history: it came
 * from the full GBP pull (not the Places sample), was written at most 14 days
 * before we saw it, the location already had reviews a day earlier (a rebuilt
 * table or a new location has none), and at most 3 late rows landed there
 * within a day of it. `cache` holds each location's rows for one run.
 */
async function arrivedLateAlone(row, { now, cfg, cache }) {
  if (!isLateArrival(row)) return false;
  const seen = ms(row.created_at);
  const settle = Math.min(LATE_SETTLE_MS, (cfg.maxQueueAgeHours * HOUR_MS) / 4);
  if (!row.gbp_review_name || seen - ms(row.review_created_at) > LATE_MAX_WRITTEN_MS || now.getTime() - seen < settle) return false;
  if (!cache.has(row.location_id)) {
    cache.set(row.location_id, await db('google_reviews')
      .where('location_id', row.location_id)
      .where('reviewer_name', '!=', '_stats')
      .select('created_at', 'review_created_at'));
  }
  const rows = cache.get(row.location_id);
  const locationKnown = rows.some((r) => seen - ms(r.created_at) >= IMPORT_SPAN_MS);
  const lateGroup = rows.filter((r) => isLateArrival(r) && Math.abs(ms(r.created_at) - seen) < IMPORT_SPAN_MS).length;
  return locationKnown && lateGroup <= LATE_GROUP_MAX;
}

module.exports = { HOUR_MS, REPLY_WITHIN_MS, REPLY_DUE_CAP_MS, ms, insideQueueAge, ageCutoffs, arrivedLateAlone };
