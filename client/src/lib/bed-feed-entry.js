// client/src/lib/bed-feed-entry.js
//
// The 13-0-13 bed feed by its pounds or its square feet (owner 2026-12-30), with the lawn sheets' own rules (lawn-spray-entry.js).
// Its normal rate is the county's most, so worked-out feet never show it over: past the home's own beds they do.
import { BED_FEED_CAP_LB_PER_1000, bedFeedRatePer1000 } from './bed-feed-rate';
import { convertAmount } from './lawn-weed-gallons';
import { pastLawn, recordedSqft, sqftBox, stampEntries, withEntries } from './lawn-spray-entry';
import { treatedSqftOf } from './lawn-sheet-rows';

const alone = (row) => ({ ...row, tankId: null });

/** The row after a change, marked with what was entered. */
export const stampedBed = (before, after) => stampEntries([alone(before)], [alone(after)])[0];

export function bedStrength(row) {
  const per1000 = convertAmount(BED_FEED_CAP_LB_PER_1000, 'lb', row.amountUnit, row.dimension);
  return per1000 ? { per1000 } : null;
}

// Never rounded up: that would read as over the county's most.
const poundsFor = (sqft, { per1000 }) => Math.floor((per1000 * sqft) / 10 + 1e-6) / 100;

/** The row as the sheet shows, checks and sends it. `bedSqft`: the home's beds, or null. */
export function workedBed(row, bedSqft) {
  const strength = bedStrength(row);
  const [worked] = withEntries([alone(row)], () => strength);
  if (!worked.tankEntry) return worked;
  const sqft = treatedSqftOf(worked);
  const filled = worked.tankEntry === 'sqft' && !worked.typedAmount && strength && sqft ? { totalAmount: poundsFor(sqft, strength) || '' } : {};
  return { ...worked, ...filled, areaValue: recordedSqft(worked, sqft, bedSqft) || '', areaEstimated: false };
}

export const bedSqftBox = (row, bedSqft) => sqftBox(row, row.areaValue, bedSqft);

/** The pounds per 1,000 sq ft it went down at, or null when nothing measured says. */
export function bedRate(row, bedSqft) {
  if (!row.areaWorked) return bedFeedRatePer1000({ totalAmount: row.totalAmount, amountUnit: row.amountUnit, areaValue: row.areaValue, areaUnit: 'sqft' });
  return pastLawn(row, bedStrength(row), bedSqft) * BED_FEED_CAP_LB_PER_1000 || null;
}
