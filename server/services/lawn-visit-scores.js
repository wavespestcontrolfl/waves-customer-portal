/** The legacy-unit words and stressor levels of a lawn photo read, and what of it an assessment row keeps. */
const { FUNGUS_DISPLAY, THATCH_DISPLAY } = require('./lawn-assessment');
const { NO_OBSERVATIONS } = require('./lawn-visit-customer-copy');

const SCORE_KEYS = ['turf_density', 'weed_suppression', 'color_health', 'stress_damage', 'fungus_control', 'thatch_level'];

const knownLevel = (level, map) => (level && level !== 'unknown' && map[level] != null ? map[level] : null);

/**
 * Fungus, thatch and stress in their legacy units, derived from the run's severities:
 * NULL where the model could not determine a value. stress_damage is the worst KNOWN
 * stressor; an unknown signal never counts as healthy. The read carries no density,
 * weed or color number (owner 2026-12-22), and nothing here is stored as a score.
 */
function deriveLegacyScores(analysis) {
  if (!analysis || analysis.status !== 'complete') return null;
  const { severities } = analysis;
  const level = (key) => severities?.[key]?.level;
  const fungus = knownLevel(level('fungal_activity'), FUNGUS_DISPLAY);
  const thatch = knownLevel(level('thatch_visibility'), THATCH_DISPLAY);
  const stressParts = [fungus, thatch, ...['insect_damage', 'drought_stress', 'mechanical_damage'].map((key) => knownLevel(level(key), FUNGUS_DISPLAY))]
    .filter((value) => value != null);
  const drought = level('drought_stress');
  return {
    fungus_control: fungus,
    thatch_level: thatch,
    stress_damage: stressParts.length ? Math.min(...stressParts) : null,
    overwatering_signal: level('overwatering_signal') === 'yes',
    drought_stress: drought && drought !== 'unknown' ? drought : null,
    // Model prose stays on the internal run until technician review.
    observations: NO_OBSERVATIONS,
  };
}

// The words of a photo read (watering and drought signals, the note), without
// its numbers: what an assessment row keeps (owner 2026-12-22).
function withoutScores(read) {
  return read ? Object.fromEntries(Object.entries(read).filter(([key]) => !SCORE_KEYS.includes(key))) : null;
}

// What calibration compares against the AI read: the technician's scores,
// without the Fungus/Thatch keys that hold no reading (the retired Condition fill).
// The technician did not score those: counted, one Condition entry would
// weigh up to three times in avg_delta and bias_direction.
function calibrationScores(finalScores, synthetic) {
  const skip = Array.isArray(synthetic) ? synthetic : [];
  return { ...finalScores, ...Object.fromEntries(skip.map((key) => [key, null])) };
}

module.exports = { SCORE_KEYS, deriveLegacyScores, withoutScores, calibrationScores };
