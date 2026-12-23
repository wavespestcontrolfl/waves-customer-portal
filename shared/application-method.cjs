'use strict';

// How a product was applied, as one stored key: the client forms, /complete,
// the reports and voice fill all read a method through this function.
const APPLICATION_METHODS = Object.freeze([
  'perimeter_spray', 'broadcast_spray', 'spot_treatment', 'granular_broadcast', 'soil_drench',
  'bait_placement', 'station_check', 'fog_ulv', 'foliar_spray', 'trunk_injection', 'pin_stream',
  // Bora-Care (borate wood treatment).
  'wood_spray', 'brush_roller', 'wood_injection', 'foam',
]);

// Words in free text ("Bait gel", "perimeter band"), first match wins. A known key never gets
// here, so Bora-Care's wood_injection is not read as a palm trunk_injection.
const METHOD_WORDS = [
  [/trunk|inject/, 'trunk_injection'],
  [/foliar/, 'foliar_spray'],
  [/pin/, 'pin_stream'],
  [/granular/, 'granular_broadcast'],
  [/bait|gel|glue/, 'bait_placement'],
  [/station/, 'station_check'],
  [/fog|ulv/, 'fog_ulv'],
  [/spot/, 'spot_treatment'],
  [/broadcast/, 'broadcast_spray'],
  [/perimeter|band/, 'perimeter_spray'],
];

/** The method's key; '' for nothing; unrecognized text keeps its own snake_case key. */
function normalizeApplicationMethod(value) {
  const key = String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  if (APPLICATION_METHODS.includes(key)) return key;
  const match = METHOD_WORDS.find(([words]) => words.test(key));
  return match ? match[1] : key;
}

module.exports = { APPLICATION_METHODS, normalizeApplicationMethod };
