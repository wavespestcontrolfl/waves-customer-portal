/**
 * Lawn v13 May Tetrino rate at a chinch-mapped lawn (GATE_LAWN_CHINCH_TETRINO_RATE, owner 2026-10-22).
 *
 * Tetrino label (EPA 432-1591), chinch bugs: 16 to 32 fl oz per acre (0.367 to 0.735 fl oz per 1,000 sq ft), the top rate "under high
 * pest pressure"; no more than 2 maximum-rate applications a year, 4 weeks apart, 64 fl oz per acre a year (1.469 fl oz per 1,000 sq ft).
 * The v13 May visit offers Tetrino at 0.367 fl oz per 1,000 sq ft after a qualifying scouting decision. Only when that
 * decision records HIGH current chinch pressure AND the property has a mapped trouble area of type `troubleType` that is ACTIVE or was
 * resolved within `resolvedWithinDays` days is the May line planned at the top rate instead. History alone never raises the rate.
 *
 * The entry applies to the visit whose month number is `month`, to the one product `productName`, and only RAISES its stated rate
 * (a row already at or above `ratePer1000` is unchanged). Nothing else moves. The raise must fit the label limits the Tetrino entry of
 * lawn-v13-count-caps.js enforces (1.47 fl oz per 1,000 sq ft a year = two maximum-rate passes, 28 days between applications); if it does
 * not, the visit plans `normalRate` (waveguard-plan-engine chinchRaiseFits).
 * Kept in code, not in a protocol row, so no migration is needed and the gate off leaves every stored row as it was.
 */
const V13_CHINCH_TETRINO = Object.freeze({
  month: 5,
  productName: 'Tetrino Insecticide',
  troubleType: 'chinch',
  resolvedWithinDays: 365,
  normalRate: 0.367,
  ratePer1000: 0.735,
  rateUnit: 'fl oz',
});

// The key of the line note a raised Tetrino rate carries (plan gateNotes), so the Fast Complete sheet can pick that one note out.
const CHINCH_TETRINO_NOTE_KEY = 'chinchTetrinoRate';
const CHINCH_TETRINO_NOTE = `High current chinch pressure plus mapped history: Tetrino at the label's high rate, ${V13_CHINCH_TETRINO.ratePer1000} fl oz per 1,000 sq ft.`;

// The staged Tetrino rows (migration 20261229040000): the chinch bug product after Arena in any month, by itself from FlowZone #2 or #3
// (owner 2026-12-29). May's row is also for grubs, so only May's waits for the scouting record.
const TETRINO_BACKUP_TRIGGER = 'chinch_second_product';
const TETRINO_MAY_TRIGGER = 'chinch_second_product_or_grubs';

module.exports = { TETRINO_BACKUP_TRIGGER, TETRINO_MAY_TRIGGER, V13_CHINCH_TETRINO, CHINCH_TETRINO_NOTE_KEY, CHINCH_TETRINO_NOTE };
