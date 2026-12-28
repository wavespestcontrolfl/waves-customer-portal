// client/src/components/tech/SprayGallons.jsx
//
// A spot spray on the lawn, lawn re-service and tree & shrub Complete sheets (owner 2026-12-26: "it needs to be based on the gallons
// they use"): what goes in each gallon, and the gallons sprayed. An amount said aloud or kept from last time stands until gallons are picked.
import React, { useId } from 'react';
import { AmountEntry } from './FastCompleteParts';
import GallonsPicker from './GallonsPicker';
import { MOST_LAWN_GALLONS, inUsageUnit, lawnRateText } from '../../lib/lawn-sheet-rows';
import { gallonsOf, perGallonOf } from '../../lib/lawn-weed-gallons';

export default function SprayGallons({ row, locked, onChange }) {
  const amountId = useId();
  const shown = inUsageUnit(row);
  const { amount, unit } = perGallonOf(row);
  return (
    <>
      <p className="tech-visit-muted">{lawnRateText(shown, { rate: Number(amount.toPrecision(3)), unit: `${unit}/gal` })}</p>
      <GallonsPicker row={row} ask="Gallons sprayed" named={`Gallons of ${row.name} sprayed`} locked={locked} onChange={(patch) => onChange({ ...patch, ...(row.amountEntered || row.fromLast ? { totalAmount: '' } : {}) })} />
      {row.amountEntered && <AmountEntry id={amountId} row={shown} locked={locked} oneUnit onChange={(patch) => onChange({ amountUnit: shown.amountUnit, amountPicked: true, ...patch })} />}
    </>
  );
}

/** A whole-lawn spray in the same look: `tank` is lawnTank's answer for the row. Picked gallons change the amount, and
 * gallons left empty or not usable clear it, so an earlier amount is never recorded for them; the area stays the lawn's. */
export function LawnGallons({ row, tank, locked, onChange }) {
  const { each, gallons } = tank;
  const change = (patch) => {
    if (!('sprayedGallons' in patch)) return onChange(patch);
    const picked = gallonsOf(patch, MOST_LAWN_GALLONS);
    return onChange({ ...patch, totalAmount: picked ? Math.round(picked * each * 1000) / 1000 : '', amountUnit: row.amountUnit, amountPicked: true });
  };
  return (
    <>
      <p className="tech-visit-muted">{lawnRateText(row, { rate: Number(each.toPrecision(3)), unit: `${row.amountUnit}/gal` })}</p>
      <GallonsPicker row={{ sprayedGallons: row.gallonsOther ? row.sprayedGallons : gallons, gallonsOther: row.gallonsOther }} ask="Gallons sprayed" named={`Gallons of ${row.name} sprayed`} most={MOST_LAWN_GALLONS} locked={locked} onChange={change} />
    </>
  );
}
