'use strict';

// One on-file address that covers SEVERAL units ("12 Example Loop, Unit A And B" for the owner of a duplex). The unit
// readers in address-normalizer.js know one unit per line, so such a profile reads as having no unit, or one odd one,
// and a caller who says "Unit B" never matches their own home. This reads the set. ON-FILE side only: a stated
// "1-2" or "A/B" is one unit as the caller said it.

const { unitLineValueKey, normalizeUnitLine } = require('./address-normalizer');

const DESIGNATOR = '(?:units?|apts?|apartments?|suites?|ste|#)';
const VALUE = '[A-Za-z]{0,3}\\d{1,5}[A-Za-z]?|[A-Za-z]';
const ITEM = `(?:${DESIGNATOR}\\.?\\s*#?\\s*)?(?:${VALUE})`;
const JOIN = '\\s*(?:\\band\\b|&|\\+|/|-)\\s*';
const LIST = `${ITEM}(?:${JOIN}${ITEM})+`;
const WHOLE_LIST_RE = new RegExp(`^${LIST}$`, 'i');
// On a street line the list needs its designator, or "100 Avenue A & B" would read as two units.
const STREET_TAIL_RE = new RegExp(`^(.*?\\d.*?)[\\s,]+(${DESIGNATOR}\\.?\\s*#?\\s*(?:${VALUE})(?:${JOIN}${ITEM})+)\\s*(?:,.*)?$`, 'i');
const ITEM_VALUE_RE = new RegExp(`^(?:${DESIGNATOR}\\.?\\s*#?\\s*)?(${VALUE})$`, 'i');

const keyOf = (unitText) => unitLineValueKey(normalizeUnitLine(unitText));

// "1-2" and "A/B" name two units only when they are neighbours; "4-B", "200-A" and "5-101" are one unit's own name.
function areNeighbours(a, b) {
  if (/^\d+$/.test(a) && /^\d+$/.test(b)) return Number(b) - Number(a) === 1;
  return /^[a-z]$/i.test(a) && /^[a-z]$/i.test(b) && b.toLowerCase().charCodeAt(0) - a.toLowerCase().charCodeAt(0) === 1;
}

function unitsInList(text, { spokenJoinsOnly = false } = {}) {
  const line = String(text || '').trim();
  if (!WHOLE_LIST_RE.test(line)) return null;
  const parts = line.split(new RegExp(`(${JOIN})`, 'i'));
  const values = parts.filter((_, i) => i % 2 === 0).map((p) => (p.trim().match(ITEM_VALUE_RE) || [])[1]);
  if (values.some((v) => !v)) return null;
  const tight = parts.filter((_, i) => i % 2 === 1).map((j) => /[/-]/.test(j));
  if (tight.some((isTight, i) => isTight && (spokenJoinsOnly || !areNeighbours(values[i], values[i + 1])))) return null;
  const keys = [...new Set(values.map(keyOf))];
  return keys.length > 1 ? keys : null;
}

// { units: ['a', 'b'], whole, street } when the on-file address covers several units, else null. `whole` is the list
// as written, and `street` is line 1 without it, for comparing the street itself.
function combinedUnitsOnFile(line1, line2) {
  const street = String(line1 || '').trim();
  const second = String(line2 || '').trim();
  if (second) {
    const units = unitsInList(second);
    return units ? { units, whole: keyOf(second), street } : null;
  }
  const tail = street.match(STREET_TAIL_RE);
  const units = tail ? unitsInList(tail[2]) : null;
  return units ? { units, whole: keyOf(tail[2]), street: tail[1].trim() } : null;
}

// Does the unit a caller stated ("B", "Unit B", "A and B") belong to this on-file set? Every unit they named must be in
// it, or they gave the list as it is on file ("1-2"). No stated unit fits: the account holds the whole building.
function statedUnitFits(combined, unitText) {
  const text = String(unitText || '').trim();
  if (!text || keyOf(text) === combined.whole) return true;
  return (unitsInList(text, { spokenJoinsOnly: true }) || [keyOf(text)]).every((unit) => combined.units.includes(unit));
}

module.exports = { combinedUnitsOnFile, statedUnitFits };
