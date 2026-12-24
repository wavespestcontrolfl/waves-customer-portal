'use strict';

// The two dead rodent services (engine line key = catalog service_key). Both carry the sold access tier and its
// on-site minutes, which size the booked slot.
const DEAD_RODENT_LINE_KEYS = Object.freeze(['rodent_dead_animal_removal', 'rodent_dead_animal_sanitation']);
const isDeadRodentLine = (service) => DEAD_RODENT_LINE_KEYS.includes(service);

// A label or key that names one of them, or null. The combined service first: its name contains the other's.
function deadRodentKeyForText(raw = '') {
  if (!/dead[\s_-]*(?:rodent|animal)/i.test(raw)) return null;
  return /sanitation/i.test(raw) ? 'rodent_dead_animal_sanitation' : 'rodent_dead_animal_removal';
}

module.exports = { DEAD_RODENT_LINE_KEYS, isDeadRodentLine, deadRodentKeyForText };
