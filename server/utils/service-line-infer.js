/**
 * Service-line inference for ad_service_attribution rows. Single source of truth
 * shared by the web lead path (routes/lead-webhook.js) and the call attribution
 * path (services/ads/call-attribution.js) so both populate service_line /
 * specific_service / service_bucket identically — otherwise /admin/ads
 * service-line ROI buckets phone leads differently from web leads.
 */
// 'palmetto bugs' is the everyday SWFL word for roaches — a bare
// includes('palm') would bucket those pest leads under tree_shrub /
// palm_injection. Negative lookahead keeps palm/palms/palm tree matching
// while palmetto stays a pest term.
const PALM_NOT_PALMETTO_RE = /palm(?!etto)/;

function inferServiceLine(interest) {
  const t = (interest || '').toLowerCase();
  if (/lawn|grass|turf|top[\s-]?dress|dethatch/.test(t)) return 'lawn';
  // 'misting' alone (no "mosquito") still routes here — the misting system
  // pages (catalog: 20260924000020 mosquito_misting_system) don't always
  // say "mosquito" in their lead copy.
  if (t.includes('mosquito') || t.includes('misting')) return 'mosquito';
  if (t.includes('termite')) return 'termite';
  if (t.includes('rodent') || t.includes('rat') || t.includes('mouse')) return 'rodent';
  if (t.includes('tree') || t.includes('shrub') || PALM_NOT_PALMETTO_RE.test(t)) return 'tree_shrub';
  if (t.includes('bed bug') || t.includes('exclusion') || t.includes('bora')) return 'specialty';
  return 'pest';
}

// ' + Cockroach Treatment' is an ADD-ON marker publicQuotePestLabel appends
// to a recurring pest label — strip it so the PRIMARY service drives
// classification. Left in place, 'roach' matches the cockroach case and a
// recurring pest quote misbuckets as one_time_entry. The marker's name is
// admin-configurable per species (pest_base.initial_roach.display), so the
// strip list is the CURRENT configured names plus the shipped defaults and
// the retired pre-rename label (older stored interests carry
// ' + Roach Knockdown'). Longest-first so a name that prefixes another
// can't partially strip it and leave a stray token behind.
function roachAddOnMarkerPattern() {
  // 'roach' / 'german roach' are the compact forms compactRoachInterestPart
  // (routes/public-quote.js) writes into the 32-char
  // customers.lead_service_interest field — keep in sync.
  const names = new Set([
    'roach knockdown', 'cockroach treatment', 'german cockroach treatment',
    'roach', 'german roach',
  ]);
  try {
    const display = require('../services/pricing-engine/constants').PEST?.pestInitialRoach?.display || {};
    for (const cfg of Object.values(display)) {
      if (cfg && typeof cfg.name === 'string' && cfg.name.trim()) {
        names.add(cfg.name.trim().toLowerCase().replace(/\s+/g, ' '));
      }
    }
  } catch { /* constants unavailable — defaults above still strip */ }
  const escaped = [...names]
    .sort((a, b) => b.length - a.length)
    .map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  return new RegExp(`\\s*\\+\\s*(?:${escaped.join('|')})`, 'g');
}

function inferSpecificService(interest) {
  const t = (interest || '').toLowerCase().replace(roachAddOnMarkerPattern(), '');
  if (t.includes('rodent exclusion') || t.includes('rat exclusion')) return 'rodent_exclusion';
  if (t.includes('bed bug')) return 'bed_bug';
  if (t.includes('termite trench')) return 'termite_trenching';
  if (t.includes('termite bait')) return 'termite_bait_station';
  if (t.includes('bora')) return 'bora_care';
  // Mosquito MISTING SYSTEM (install + on-site design visit) is a distinct,
  // high-ticket lead identity from the recurring barrier program
  // (mosquito_monthly / mosquito_one_time / mosquito_seasonal) — must be
  // checked before the bare 'mosquito' catch-all below, or every misting
  // lead misbuckets as the recurring program (catalog: 20260924000020
  // mosquito_misting_system).
  if (t.includes('misting')) return 'mosquito_misting';
  if (t.includes('mosquito')) return 'mosquito_program';
  if (t.includes('flea') || t.includes('tick')) return 'flea_tick';
  if (t.includes('cockroach') || t.includes('roach')) return 'cockroach';
  if (t.includes('wasp') || t.includes('bee')) return 'wasp_bee';
  if (t.includes('lawn plug')) return 'lawn_plugging';
  // 'Lawn Pest Control' (the one-time turf-pest knockdown) must not fall
  // through to quarterly_pest — it's a lawn-line one-time product.
  if (t.includes('lawn pest')) return 'lawn_pest_control';
  // Not offered; still named here so the ad report files the lead under lawn, not pest.
  if (/top[\s-]?dress|dethatch/.test(t)) return 'lawn_question';
  // palm_injection is already bucketed high_ticket_specialty below; without
  // this case 'Palm Injections' fell through to quarterly_pest.
  if (PALM_NOT_PALMETTO_RE.test(t)) return 'palm_injection';
  if (/tree|shrub/.test(t)) return 'tree_shrub_spray';
  if (t.includes('one-time') || t.includes('one time')) return 'one_time_pest';
  return 'quarterly_pest';
}

function inferServiceBucket(interest) {
  const specific = inferSpecificService(interest);
  const recurring = ['mosquito_program', 'termite_bait_station', 'rodent_bait_station', 'quarterly_pest'];
  const highTicket = ['rodent_exclusion', 'bed_bug', 'termite_trenching', 'bora_care', 'palm_injection', 'mosquito_misting'];
  const lawnSeasonal = ['lawn_plugging', 'lawn_question', 'tree_shrub_spray'];
  if (recurring.includes(specific)) return 'recurring';
  if (highTicket.includes(specific)) return 'high_ticket_specialty';
  if (lawnSeasonal.includes(specific)) return 'lawn_seasonal';
  return 'one_time_entry';
}

module.exports = { inferServiceLine, inferSpecificService, inferServiceBucket };
