/**
 * What a weekly events lineup should cover, and how one event scores in it. The proof email's internal panel reads both
 * (newsletter-proof.js). The selector that picked the lineup was removed with the weekly autopilot (2026-12-31).
 *
 * Score provenance: editorial_score comes from the curation rubric. Rows without one are either operator-starred
 * (admin_status='featured', a deliberate editorial override, treated as hero-grade) or manually approved (treated as
 * exactly floor-grade).
 */

const { etParts } = require('../utils/datetime-et');
const { featureScoreFloor, heroScoreFloor } = require('./event-scoring');

const MIN_WEEKEND = 4;
const MIN_WEEKEND_DAYS = 2;
const MIN_ZONES = 3;
const MIN_FAMILY = 2;
const MIN_PARENTS = 2;
const MIN_FREE = 1;
const MIN_HERO = 1;
const MIN_NOVELTY = 1;

const NOVELTY_SET = new Set([
  'one_time', 'inaugural', 'opening_weekend', 'limited_engagement',
  'special_edition', 'series_debut', 'touring', 'annual_signature',
]);

const norm = (v) => String(v || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

function breakdown(event) {
  const b = event?.score_breakdown;
  if (!b) return {};
  if (typeof b === 'string') { try { return JSON.parse(b); } catch { return {}; } }
  return typeof b === 'object' ? b : {};
}

function tags(event) {
  const t = event?.audience_tags;
  let arr = t;
  if (typeof t === 'string') { try { arr = JSON.parse(t); } catch { arr = []; } }
  return new Set((Array.isArray(arr) ? arr : []).map((x) => String(x).toLowerCase()));
}

/** ET day-of-week (0=Sun … 6=Sat) for the event's start; null when undated. */
function etWeekday(event) {
  if (!event?.start_at) return null;
  const d = new Date(event.start_at);
  if (Number.isNaN(d.getTime())) return null;
  return etParts(d).dayOfWeek;
}

// Weekend = Friday(5), Saturday(6), Sunday(0) in ET.
const isWeekend = (event) => [5, 6, 0].includes(etWeekday(event));
// family_friendly may be null at ingestion while curation confirmed the
// fit — the persisted family_status is an equally valid signal.
const isFamily = (event) => event?.family_friendly === true
  || tags(event).has('family')
  || breakdown(event).family_status === 'confirmed';
const isParents = (event) => tags(event).has('parents_night')
  || breakdown(event).family_status === 'adults_lean';
// The curated 'free' audience tag and explicit zero-dollar price forms
// count too — ingestion flags can be incomplete and price_text may read
// "$0" / "$0.00" rather than the word "free".
const isFreeish = (event) => event?.is_free === true
  || /\bfree\b/i.test(String(event?.price_text || ''))
  || /\$\s*0+(?:\.0+)?(?!\d)/.test(String(event?.price_text || ''))
  || tags(event).has('free');
const isNovel = (event) => NOVELTY_SET.has(String(event?.novelty_type || ''));

/**
 * Effective score for ordering. Starred rows are hero-grade by operator
 * fiat; manually approved unscored rows sit exactly at the floor.
 */
function effectiveScore(event) {
  // A star is a deliberate operator override — it outranks the numeric
  // score. Checking the score first silently stripped hero-grade (or the
  // whole slot, for sub-floor scores) from starred-after-scoring events.
  if (event?.admin_status === 'featured') {
    const scored = Number(event?.editorial_score);
    return Math.max(heroScoreFloor(), Number.isFinite(scored) ? scored : 0);
  }
  const raw = event?.editorial_score;
  // Number(null) === 0 — an unscored row must fall through to provenance,
  // not read as a zero score.
  if (raw !== null && raw !== undefined && Number.isFinite(Number(raw))) return Number(raw);
  return featureScoreFloor();
}

const isHero = (event) => effectiveScore(event) >= heroScoreFloor();

const zoneOf = (event) => norm(event?.region_zone || event?.city);

// `count` is for set-valued minimums (distinct days or zones); otherwise the picks that pass `test` are counted.
const CONSTRAINTS = [
  { key: 'weekend', min: MIN_WEEKEND, test: isWeekend, label: `≥${MIN_WEEKEND} Fri–Sun events` },
  {
    key: 'weekend_days',
    min: MIN_WEEKEND_DAYS,
    count: (picked) => new Set(picked.filter(isWeekend).map(etWeekday)).size,
    test: isWeekend,
    label: `≥${MIN_WEEKEND_DAYS} distinct weekend days`,
  },
  {
    key: 'zones',
    min: MIN_ZONES,
    count: (picked) => new Set(picked.map(zoneOf).filter(Boolean)).size,
    test: () => true,
    label: `≥${MIN_ZONES} zones`,
  },
  { key: 'family', min: MIN_FAMILY, test: isFamily, label: `≥${MIN_FAMILY} family picks` },
  { key: 'parents', min: MIN_PARENTS, test: isParents, label: `≥${MIN_PARENTS} parents'-night picks` },
  { key: 'free', min: MIN_FREE, test: isFreeish, label: `≥${MIN_FREE} free/inexpensive pick` },
  { key: 'hero', min: MIN_HERO, test: isHero, label: `≥${MIN_HERO} hero-grade event` },
  { key: 'novelty', min: MIN_NOVELTY, test: isNovel, label: `≥${MIN_NOVELTY} inaugural/opening/limited/one-time` },
];

function constraintCount(constraint, picked) {
  return constraint.count ? constraint.count(picked) : picked.filter(constraint.test).length;
}

function unmetConstraints(picked) {
  return CONSTRAINTS.filter((c) => constraintCount(c, picked) < c.min);
}

module.exports = {
  effectiveScore,
  isWeekend,
  unmetConstraints,
};
