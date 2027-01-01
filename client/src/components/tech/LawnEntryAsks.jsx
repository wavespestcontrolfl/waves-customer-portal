// client/src/components/tech/LawnEntryAsks.jsx
//
// What one tank on the lawn re-service sheet asks (owner 2026-12-30): its square feet, its gallons or an amount, whichever the technician
// knows; the others are worked out (lib/lawn-spray-entry.js). The lawn sheet's own boxes, under each product instead of under its tabs.
import React from 'react';
import GallonsPicker from './GallonsPicker';
import { Amount, UsualStrength, SqftTreated } from './LawnProductTabs';
import { mixOff, mixOn } from '../../lib/lawn-spray-entry';

/**
 * `tank`: its rows, `{ row, shown, gallons, sqft, from, rate, strong, byGallons, apart }`. `named`: the product, where the sheet has several.
 * `onRow(row, patch)`, and `onTank(patch)` for every product in it.
 */
export default function LawnEntryAsks({ tank, named, lawnSqft, locked, onRow, onTank }) {
  const [first] = tank;
  const { row, sqft, byGallons, apart } = first;
  const ownMix = row.tankEntry === 'mix';
  const ofName = (words) => (named ? `${words}: ${named}` : words);
  // With no water on file the square feet stand beside the gallons, and work out nothing.
  const onArea = (text) => onTank(apart ? { area: text } : { treatedSqft: text, areaCarried: false, amountPicked: true, entering: 'sqft' });
  const onGallons = (patch) => onTank({ gallonsOther: !!row.gallonsOther, ...patch, amountPicked: true, entering: 'gallons' });
  const onAmount = (entry, patch) => onRow(entry.row, { amountUnit: entry.shown.amountUnit, amountPicked: true, entering: 'amount', ...patch });
  const onOwnMix = () => [...tank].sort((a, b) => (a.row.enteredSeq || 0) - (b.row.enteredSeq || 0))
    .forEach((entry) => onRow(entry.row, (ownMix ? mixOff : mixOn)(entry)));
  return (
    <>
      {sqft && <SqftTreated sqft={sqft} lawnSqft={lawnSqft} locked={locked} onChange={onArea} />}
      {first.from && <p className="tech-visit-muted">{first.from}</p>}
      {byGallons && <GallonsPicker row={{ sprayedGallons: first.gallons ?? row.sprayedGallons, gallonsOther: row.gallonsOther }} ask="Gallons sprayed" named={named && `Gallons of ${named} sprayed`} locked={locked} onChange={onGallons} />}
      {tank.map((entry) => <Amount key={entry.row.productId} label={named && 'How much?'} entry={byGallons ? entry : { ...entry, sqft: null }} locked={locked} onAmount={onAmount} />)}
      {(byGallons || (sqft && first.strong)) && <UsualStrength label={byGallons ? 'Usual strength' : 'Usual rate'} name={ofName(byGallons ? 'Usual strength' : 'Usual rate')} ownMix={ownMix} locked={locked} onChange={onOwnMix} />}
    </>
  );
}
