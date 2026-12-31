/**
 * The week's event pool, as the weekly newsletter's lineup is picked from it. The proof email's internal panel reads it
 * (newsletter-proof.js). The autopilot that wrote the weekly draft was retired 2026-12-15 and removed 2026-12-31.
 */

const db = require('../models/db');
const {
  isEligibleForFreshDigest,
  scoreFreshEvent,
  dedupeDigestEvents,
  excludeRoutineRecurringFromQuery,
  getActiveNewsletterIssueDay,
  getNewsletterIssueWindow,
} = require('./event-freshness');
const {
  filterPreviouslyFeaturedIdentities,
  filterRepeatedDateIdentities,
  loadSharedYearPool,
} = require('./newsletter-event-selection');

/**
 * Build the digest plan — same query as POST /events/digest-plan
 * in admin-newsletter.js, but without the HTTP layer.
 */
async function buildDigestPlan({ reference = new Date() } = {}) {
  const weekOf = getActiveNewsletterIssueDay(reference);
  // Thursday 00:00 through Sunday 23:59 ET.
  const { start: startDate, end: endDate } = getNewsletterIssueWindow(weekOf);

  const query = db('events_raw as e')
    .leftJoin('event_sources as s', 's.id', 'e.source_id')
    .select(
      'e.id', 'e.title', 'e.description', 'e.start_at', 'e.end_at',
      'e.venue_name', 'e.venue_address', 'e.city', 'e.event_url', 'e.image_url',
      'e.event_type', 'e.recurrence_type', 'e.freshness_status', 'e.freshness_score',
      'e.admin_status', 'e.times_featured', 'e.last_featured_at', 'e.last_featured_occurrence_at', 'e.pulled_at', 'e.source_id',
      'e.region_zone', 'e.family_friendly', 'e.is_free', 'e.price_text',
      'e.editorial_score', 'e.score_breakdown', 'e.novelty_type', 'e.audience_tags',
      's.name as source_name', 's.priority_tier as source_priority_tier',
    )
    .whereIn('e.admin_status', ['approved', 'featured'])
    .whereNull('e.merged_into')
    .where('e.start_at', '>=', startDate)
    .where('e.start_at', '<=', endDate)
    .whereNotNull('e.event_url')
    // 'stale_recurring' is deliberately NOT excluded here (Codex P1,
    // 2026-09-27, second pass) — it used to be, ANDed at this top level,
    // which unconditionally removed EVERY routine row before
    // excludeRoutineRecurringFromQuery's own OR-group ever got a chance to
    // admit a genuine first-of-year occurrence (a continuity-proven weekly/
    // monthly row keeps the normalizer's 'stale_recurring' classification —
    // classifyFreshness has no pool access to know about continuity). A
    // stale_recurring row's fate is decided entirely by
    // excludeRoutineRecurringFromQuery below, never by a blanket exclusion
    // outside it.
    .whereNotIn('e.freshness_status', ['expired'])
    .orderByRaw('e.freshness_score DESC NULLS LAST');

  const rows = await excludeRoutineRecurringFromQuery(query);

  // One calendar-year identity pool for this batch, shared by both filters
  // below (Codex P2, 2026-09-27: "Reuse the calendar-year pool across
  // eligibility filters") instead of each loading its own copy.
  const yearPool = await loadSharedYearPool(db, rows, startDate);
  const nonRepeatedRows = await filterRepeatedDateIdentities(rows, { reference: startDate, yearPool });
  const historicallyNewRows = await filterPreviouslyFeaturedIdentities(nonRepeatedRows, { reference: startDate, yearPool });
  const eligible = historicallyNewRows.filter((r) => isEligibleForFreshDigest(r, startDate));
  const scored = dedupeDigestEvents(eligible
    .map((r) => ({ ...r, compositeScore: scoreFreshEvent(r) }))
    .sort((a, b) => b.compositeScore - a.compositeScore));

  return { rows, eligible, scored, startDate, endDate, weekOf };
}

module.exports = {
  buildDigestPlan,
  // Exported for unit tests — pure listwise re-rank pieces.
};
