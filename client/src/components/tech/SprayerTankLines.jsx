// client/src/components/tech/SprayerTankLines.jsx
//
// One product under each sprayer it goes out of: "1 gallon", then "4 gallon", each with its own gallons.
import React, { useId } from 'react';
import { SPRAYER_TANKS, tankAmount, tankPatch } from '../../lib/sprayer-tanks';
import { pestAmountText, rateText } from '../../lib/pest-sheet-rows';
import GallonsPicker from './GallonsPicker';
import LawnProductLine from './LawnProductLine';

function SprayerTank({ row, sprayer, locked, onRow }) {
  const titleId = useId();
  const tank = row.tanks?.[sprayer.key] || {};
  const change = (patch) => onRow(row.productId, tankPatch(row, sprayer.key, patch));
  const detail = pestAmountText({ ...row, ...tank, plannedGallons: null, totalAmount: String(tankAmount(row, tank) || '') });
  return (
    <section aria-labelledby={titleId}>
      <h4 id={titleId} className="tech-visit-section-title">{sprayer.label}</h4>
      <LawnProductLine row={{ ...row, active: !!tank.on }} state={tank.on ? 'on' : 'off'} detail={detail} locked={locked} onTap={() => change({ on: !tank.on })}>
        <p className="tech-visit-muted">{rateText(row, { amount: row.mixRate, unit: row.amountUnit })}</p>
        <GallonsPicker quiet row={tank} ask="Gallons sprayed" options={sprayer.gallons} locked={locked} onChange={change} />
      </LawnProductLine>
    </section>
  );
}

export default function SprayerTankLines(props) {
  return SPRAYER_TANKS.map((sprayer) => <SprayerTank key={sprayer.key} sprayer={sprayer} {...props} />);
}
