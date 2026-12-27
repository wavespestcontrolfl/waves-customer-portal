/**
 * SpeedZone Southern EW (EPA 2217-1031) by St. Augustine variety (owner 2026-12-26). The label keeps it off Floratam and Bitterblue.
 * Waves holds it on every St. Augustine lawn until the variety on the turf profile is one listed here, and Celsius stays the first
 * choice. `note` is what a technician reads; '' is a variety with nothing to add.
 */
const CELSIUS = 'Use the Celsius mix.';
const UNSURE = /\?|\b(not|maybe|probably|possibly|likely|unknown|unsure|or)\b/i;
const VARIETIES = [
  { match: /floratam/i, hold: true, note: `Not on Floratam. ${CELSIUS}` },
  { match: /bitter\s*blue/i, hold: true, note: `Not on Bitterblue. ${CELSIUS}` },
  { match: /pro\s*vista/i, note: 'Check that ProVista tolerates it first.' },
  { match: /palmetto/i, note: 'Take care on Palmetto.' },
  { match: /citra\s*blue/i, note: 'Take care on CitraBlue.' },
  { match: /\bcommon\b/i, note: '' },
];
const UNCONFIRMED = { hold: true, note: `Not on St. Augustine until the variety is confirmed. ${CELSIUS}` };

/** { hold, note } for the variety on file. Blank, unsure or any other variety holds. */
function speedzoneOnStAugustine(cultivar) {
  const text = String(cultivar || '').trim();
  const found = VARIETIES.find(({ match }) => match.test(text));
  return found && (found.hold || !UNSURE.test(text)) ? { hold: Boolean(found.hold), note: found.note } : UNCONFIRMED;
}

module.exports = { speedzoneOnStAugustine };
