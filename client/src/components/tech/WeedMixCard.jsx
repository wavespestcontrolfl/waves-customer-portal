// client/src/components/tech/WeedMixCard.jsx
//
// "Weed spots": one line per weed mix, measured in gallons sprayed (owner 2026-12-21), on the lawn Complete sheet and the lawn re-service
// sheet. It shows what goes in each gallon; the tapped gallons work out each product (owner 2026-12-26). The lawn sheet starts
// at the gallons the whole lawn takes (withLawnGallons); the re-service starts empty. They are never carried over
// from another visit. `onChange(patch)` lands on every product of the mix. Technician surface only.
import React, { useId } from 'react';
import { AmountEntry } from './FastCompleteParts';
import GallonsPicker from './GallonsPicker';
import LawnProductLine from './LawnProductLine';
import { weedAmountText } from '../../lib/lawn-sheet-rows';
import { gallonsDose, gallonsOf, perGallonLine, resultLine } from '../../lib/lawn-weed-gallons';
import { PEST_GALLON_CHOICES } from '../../lib/pest-sheet-rows';

// A product with no program rate cannot be worked out from the gallons, and a dictated amount stands over the worked-out one.
const typesAmount = (row) => row.amountEntered || (gallonsOf(row) && !row.spotExempt && !gallonsDose(row));

function TypedAmount({ row, locked, onChange }) {
  const id = useId();
  return (
    <div role="group" aria-label={row.name}>
      <span className="tech-product-editor-label">{row.name}</span>
      <AmountEntry id={id} row={row} locked={locked} oneUnit onChange={(patch) => onChange({ amountUnit: row.amountUnit, ...patch })} />
    </div>
  );
}

/** `on`: the mix is on the visit. Before that its line waits, and the first tap on the gallons adds it. */
export default function WeedMixCard({ rows, on = true, notes = [], locked, onChange, onAmount, onRemove, children = null }) {
  const each = perGallonLine(rows);
  const line = resultLine(rows);
  return (
    <LawnProductLine row={{ productId: rows[0].weedGroup, name: 'Weed spots' }} state={on ? 'on' : 'waiting'} detail={weedAmountText(rows[0])} locked={locked} onTap={on ? onRemove : undefined} onAmountTap={() => onChange({ gallonsOther: true })}>
      {each && <p className="tech-visit-muted">{each}</p>}
      <GallonsPicker quiet row={rows[0]} ask="Gallons sprayed" options={PEST_GALLON_CHOICES} locked={locked} onChange={onChange} />
      {line && <p className="tech-weed-result" role="status">{line}</p>}
      {on && rows.filter(typesAmount).map((row) => <TypedAmount key={row.productId} row={row} locked={locked} onChange={(patch) => onAmount(row, patch)} />)}
      {notes.map((note) => <p key={note} className="tech-visit-muted" role="status">{note}</p>)}
      {children}
    </LawnProductLine>
  );
}
