// client/src/components/tech/SprayGallons.jsx
//
// A spot spray on the lawn re-service and tree & shrub Complete sheets (owner 2026-12-26: "it needs to be based on the gallons
// they use"): what goes in each gallon, and the gallons sprayed. An amount said aloud or kept from last time stands until gallons are picked.
import React, { useId } from 'react';
import { AmountEntry } from './FastCompleteParts';
import GallonsPicker from './GallonsPicker';
import { OwnMix } from './LawnProductTabs';
import { pickerRow } from '../../lib/amount-gallons';
import { MOST_LAWN_GALLONS, inUsageUnit, lawnRateText } from '../../lib/lawn-sheet-rows';
import { gallonsOf, perGallonOf } from '../../lib/lawn-weed-gallons';

/** The gallons picked for a spot spray: they replace any amount that stood, outside a different mix. */
export const spotGallonsPatch = (row, patch) => ({ ...patch, ...(row.ownMix ? {} : { totalAmount: '', amountTyped: false }) });

// "Different mix" on keeps the amount as it shows, and any gallons entered. Off, the amount goes back to the gallons entered.
const ownMixPatch = (row, shown) => (row.ownMix
  ? { ownMix: false, ...(gallonsOf(row) && { totalAmount: '', amountTyped: false }) }
  : { ownMix: true, totalAmount: shown.totalAmount, amountUnit: shown.amountUnit, amountTyped: !!row.amountTyped, fromLast: !!row.fromLast, ...keptGallons(row) });
const keptGallons = ({ sprayedGallons = '', gallonsOther = false }) => ({ sprayedGallons, gallonsOther });

export default function SprayGallons({ row, locked, onChange }) {
  const amountId = useId();
  const shown = inUsageUnit(row);
  const { amount, unit } = perGallonOf(row);
  const typed = (patch) => onChange({ amountUnit: shown.amountUnit, ...(row.ownMix ? keptGallons(row) : { sprayedGallons: '', gallonsOther: false }), ...patch });
  return (
    <>
      {!row.ownMix && <p className="tech-visit-muted">{lawnRateText(shown, { rate: Number(amount.toPrecision(3)), unit: `${unit}/gal` })}</p>}
      <GallonsPicker row={pickerRow(row, row.gallonRate)} ask="Gallons sprayed" named={`Gallons of ${row.name} sprayed`} locked={locked} onChange={(patch) => onChange(spotGallonsPatch(row, patch))} />
      <AmountEntry id={amountId} row={shown} locked={locked} oneUnit onChange={typed} />
      <OwnMix label="Different mix" name={`Different mix: ${row.name}`} checked={!!row.ownMix} locked={locked} onChange={() => onChange(ownMixPatch(row, shown))} />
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
