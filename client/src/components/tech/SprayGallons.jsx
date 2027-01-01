// client/src/components/tech/SprayGallons.jsx
//
// A spot spray on the lawn re-service and tree & shrub Complete sheets (owner 2026-12-26: "it needs to be based on the gallons
// they use"): what goes in each gallon, and the gallons sprayed. An amount said aloud or kept from last time stands until gallons are picked.
import React, { useId } from 'react';
import { AmountEntry } from './FastCompleteParts';
import GallonsPicker from './GallonsPicker';
import { hasAmount } from '../../lib/fast-complete-products';
import { pickerRow } from '../../lib/amount-gallons';
import { MOST_LAWN_GALLONS, inUsageUnit, lawnRateText } from '../../lib/lawn-sheet-rows';
import { gallonsOf, perGallonOf } from '../../lib/lawn-weed-gallons';

/** The gallons picked for a spot spray: they fill the amount in, and one the technician typed stays. */
export const spotGallonsPatch = (row, patch) => (row.amountTyped && hasAmount(row) ? { ...patch, ownMix: true } : { ...patch, ownMix: false, totalAmount: '', amountTyped: false });

// An amount typed over the one the gallons filled in keeps both (owner 2027-01-01).
const sizeWith = (row, patch) => {
  const { sprayedGallons = '', gallonsOther = false } = row;
  const stays = row.ownMix || (gallonsOf(row) && 'totalAmount' in patch);
  return stays ? { ownMix: true, sprayedGallons, gallonsOther } : { sprayedGallons: '', gallonsOther: false };
};

export default function SprayGallons({ row, locked, onChange }) {
  const amountId = useId();
  const shown = inUsageUnit(row);
  const { amount, unit } = perGallonOf(row);
  const typed = (patch) => onChange({ amountUnit: shown.amountUnit, ...sizeWith(row, patch), ...patch });
  return (
    <>
      {!row.ownMix && <p className="tech-visit-muted">{lawnRateText(shown, { rate: Number(amount.toPrecision(3)), unit: `${unit}/gal` })}</p>}
      <GallonsPicker row={pickerRow(row, row.gallonRate)} ask="Gallons sprayed" named={`Gallons of ${row.name} sprayed`} locked={locked} onChange={(patch) => onChange(spotGallonsPatch(row, patch))} />
      <AmountEntry id={amountId} row={shown} locked={locked} oneUnit onChange={typed} />
    </>
  );
}

/** The gallons picked for a whole-lawn spray (`tank` is lawnTank's answer): the amount they come to. Gallons left empty or not usable
 * clear it, so an earlier amount is never recorded for them; the area stays the lawn's. */
export function lawnGallonsPatch(row, { each }, patch) {
  if (!('sprayedGallons' in patch)) return patch;
  const picked = gallonsOf(patch, MOST_LAWN_GALLONS);
  return { ...patch, totalAmount: picked ? Math.round(picked * each * 1000) / 1000 : '', amountUnit: row.amountUnit, amountPicked: true };
}
