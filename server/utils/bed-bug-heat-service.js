'use strict';

/**
 * Is this visit a bed bug HEAT or HYBRID job, judged by its service name?
 *
 * Heat and hybrid bed bug work share one prep sheet (prep.bed_bug_heat);
 * chemical work keeps prep.bed_bug (owner ruling 2026-09-24 kept that guide
 * chemical-only). The names come from the pricing engine labels ("Bed Bug
 * Heat Treatment", "Bed Bug Hybrid Heat + Residual Program") and the protocol
 * matcher terms ("heat bed bug", "hybrid bed bug").
 *
 * One list feeds the appointment tagger, the manual prep sender (both the
 * heat guide's match and the chemical guide's exclusion) so the two guides
 * never claim the same visit.
 */

const BED_BUG_HEAT_KEYWORDS = Object.freeze([
  'bed bug heat',
  'bed bug hybrid',
  'heat bed bug',
  'hybrid bed bug',
]);

// The two catalog rows bed bug work books: chemical, and heat or hybrid (migration 20261228235700). Whatever keys off the
// first keys off both; only the prep guide and the technician's card tell them apart.
const BED_BUG_HEAT_SERVICE_KEY = 'bed_bug_heat_treatment';
const BED_BUG_SERVICE_KEYS = Object.freeze(['bed_bug_treatment', BED_BUG_HEAT_SERVICE_KEY]);
const isBedBugServiceKey = (key) => BED_BUG_SERVICE_KEYS.includes(key);

/**
 * The heat row's key when an estimate line sold heat or hybrid bed bug work, else null (chemical, another service, or a line
 * that does not say). The engine stamps the key on new lines. An older line has its method (raw engine rows), its legacy
 * engine key, or only the name the engine gave it.
 */
function soldBedBugHeatKey(line) {
  if (!line || typeof line !== 'object') return null;
  if (line.catalogServiceKey) return line.catalogServiceKey === BED_BUG_HEAT_SERVICE_KEY ? BED_BUG_HEAT_SERVICE_KEY : null;
  const name = [line.name, line.label, line.displayName].filter(Boolean).join(' ');
  const service = String(line.service || '').trim().toLowerCase();
  if (service ? !['bed_bug', 'bed_bug_heat'].includes(service) : !/\bbed\s*bugs?\b/i.test(name)) return null;
  const method = String(line.method || '').trim().toUpperCase();
  const heat = method ? ['HEAT', 'HYBRID'].includes(method) : service === 'bed_bug_heat' || /\b(?:heat|hybrid)\b/i.test(name);
  return heat ? BED_BUG_HEAT_SERVICE_KEY : null;
}

function isBedBugHeatServiceType(serviceType) {
  // Plain lowercase substring, the same test the manual sender's SQL runs
  // (LOWER(service_type) LIKE '%keyword%'), so the two always agree.
  const name = String(serviceType || '').toLowerCase();
  return BED_BUG_HEAT_KEYWORDS.some((keyword) => name.includes(keyword));
}

module.exports = { BED_BUG_HEAT_KEYWORDS, BED_BUG_HEAT_SERVICE_KEY, isBedBugHeatServiceType, isBedBugServiceKey, soldBedBugHeatKey };
