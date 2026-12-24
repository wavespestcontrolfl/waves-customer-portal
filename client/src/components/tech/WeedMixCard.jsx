// client/src/components/tech/WeedMixCard.jsx
//
// "Weed spots": one card per weed mix, measured in gallons sprayed (owner 2026-12-21), on the lawn Complete sheet and the lawn re-service
// sheet. The gallons start empty and are never carried over from another visit. "Different mix" opens the product boxes (`editors`), where
// a typed amount stands over the worked-out one. `onChange(patch)` lands on every product of the mix. Technician surface only.
import React from 'react';
import { Button } from '../ui';
import GallonsPicker from './GallonsPicker';
import { gallonsDose, gallonsOf, mixName, resultLine } from '../../lib/lawn-weed-gallons';

export default function WeedMixCard({ rows, notes = [], locked, onChange, onRemove, editors, children = null }) {
  const [{ mixOpen = false }] = rows;
  const line = resultLine(rows);
  // A product with no program rate cannot be worked out: its amount box shows by itself, or Complete would wait on a box nobody can see.
  const mustType = gallonsOf(rows[0]) && rows.some((row) => !row.spotExempt && !gallonsDose(row));
  return (
    <div role="group" aria-label="Weed spots" className="tech-product-editor">
      <div className="tech-product-editor-head">
        <h4 className="tech-product-editor-name">Weed spots</h4>
        <span className="tech-visit-muted">{`Mix: ${rows.map(mixName).join(', ')}`}</span>
      </div>
      <GallonsPicker row={rows[0]} ask="How many gallons did you spray at this stop?" hint="Pick the closest. A full backpack is 4 gallons." locked={locked} onChange={onChange}>
        {line && <p className="tech-visit-muted" role="status">{line}</p>}
      </GallonsPicker>
      {notes.map((note) => <p key={note} className="tech-visit-muted" role="status">{note}</p>)}
      {children}
      {(mixOpen || mustType) && rows.map((row, index) => (
        <div key={row.productId} role="group" aria-label={row.name}>
          <h4 className="tech-product-editor-name">{row.name}</h4>
          {editors[index]}
        </div>
      ))}
      <div className="tech-product-editor-actions">
        <Button type="button" variant="secondary" className="tech-visit-action" aria-expanded={!!(mixOpen || mustType)} disabled={locked} onClick={() => onChange({ mixOpen: !mixOpen })}>Different mix</Button>
        <Button type="button" variant="secondary" className="tech-visit-action tech-product-remove" disabled={locked} onClick={onRemove}>Remove</Button>
      </div>
    </div>
  );
}
