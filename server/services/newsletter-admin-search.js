/**
 * What the two staff search boxes on /admin/newsletter understand (owner
 * 2026-12-24: search replaces filters).
 *
 * Every typed word must match the row. A state word is that state and nothing
 * else, so it finds exactly the rows its old filter button found. Every other
 * word is looked for in the row's text.
 */
const { startOfETDay } = require('../utils/datetime-et');

// Bounds the query: words past the eighth are left out.
const MAX_WORDS = 8;
const words = (text) => String(text || '').toLowerCase().split(/\s+/).filter(Boolean).slice(0, MAX_WORDS);

// A typed % or _ is text, not a wildcard.
const contains = (word) => `%${word.replace(/[\\%_]/g, '\\$&')}%`;

const status = (value) => (query) => query.where('status', value);
const SUBSCRIBER_STATES = new Map([
  ['all', () => {}],
  ['active', status('active')],
  ['pending', status('pending')],
  ['unsubscribed', status('unsubscribed')],
  ['inactive', status('inactive')],
  ['waitlist', status('waitlist')],
  // No status is "bounced": it is any subscriber with a bounce on record.
  ['bounced', (query) => query.where('bounce_count', '>', 0)],
]);

function applySubscriberSearch(query, q) {
  for (const word of words(q)) {
    const state = SUBSCRIBER_STATES.get(word);
    if (state) {
      state(query);
    } else {
      const term = contains(word);
      query.where((text) => text.where('email', 'ilike', term).orWhere('first_name', 'ilike', term).orWhere('last_name', 'ilike', term));
    }
  }
  return query;
}

// The old Freshness choices, typed. "past" is read by scopeEventsByDate.
const EVENT_STATES = new Map([
  ['fresh', (query) => query.where('e.freshness_status', 'like', 'fresh\\_%')],
  ['stale', (query) => query.whereIn('e.freshness_status', ['stale_recurring', 'expired'])],
  ['review', (query) => query.where('e.freshness_status', 'needs_review')],
  ['past', () => {}],
]);
const eventWords = (q) => words(String(q || '').toLowerCase().replace(/needs[\s_]+review/g, 'review'));

// Expects events_raw as `e` joined to event_sources as `s`.
function applyEventSearch(query, q) {
  for (const word of eventWords(q)) {
    const state = EVENT_STATES.get(word);
    if (state) {
      state(query);
    } else {
      const term = contains(word);
      query.where((text) => text.where('e.title', 'ilike', term)
        .orWhere('e.city', 'ilike', term)
        .orWhere('e.venue_name', 'ilike', term)
        .orWhere('s.name', 'ilike', term)
        .orWhereRaw("replace(e.region_zone, '_', ' ') ilike ?", [term]));
    }
  }
  return query;
}

// An event is over once it ended before today, Eastern: the nightly expiry
// sweep's own test (scheduler.js). One with no date is never over.
// Events that are over stay out of the rows and the counts. Typing "past"
// shows only those. A caller that names its own dates gets those dates.
function scopeEventsByDate(query, { q, date_from: from, date_to: to } = {}) {
  const ended = 'COALESCE(e.end_at, e.start_at)';
  if (eventWords(q).includes('past')) return query.whereRaw(`${ended} < ?`, [startOfETDay()]);
  if (from || to) return query;
  return query.whereRaw(`(${ended} IS NULL OR ${ended} >= ?)`, [startOfETDay()]);
}

module.exports = { applySubscriberSearch, applyEventSearch, scopeEventsByDate };
