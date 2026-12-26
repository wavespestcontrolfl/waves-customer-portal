// client/src/components/tech/SprayGallons.jsx
//
// A spot spray on the lawn, lawn re-service and tree & shrub Complete sheets (owner 2026-12-26: "it needs to be based on the gallons
// they use"): what goes in each gallon, and the gallons sprayed. An amount said aloud or kept from last time stands until gallons are picked.
import React, { useId } from 'react';
import { AmountEntry } from './FastCompleteParts';
import GallonsPicker from './GallonsPicker';
import { inUsageUnit, lawnRateText } from '../../lib/lawn-sheet-rows';
import { perGallonOf } from '../../lib/lawn-weed-gallons';
import { PEST_GALLON_CHOICES } from '../../lib/pest-sheet-rows';

export default function SprayGallons({ row, locked, onChange }) {
  const amountId = useId();
  const shown = inUsageUnit(row);
  const { amount, unit } = perGallonOf(row);
  return (
    <>
      <p className="tech-visit-muted">{lawnRateText(shown, { rate: Number(amount.toPrecision(3)), unit: `${unit}/gal` })}</p>
      <GallonsPicker quiet row={row} ask={`Gallons of ${row.name} sprayed`} options={PEST_GALLON_CHOICES} locked={locked} onChange={(patch) => onChange({ ...patch, ...(row.amountEntered || row.fromLast ? { totalAmount: '' } : {}) })} />
      {row.amountEntered && <AmountEntry id={amountId} row={shown} locked={locked} oneUnit onChange={(patch) => onChange({ amountUnit: shown.amountUnit, amountPicked: true, ...patch })} />}
    </>
  );
}
