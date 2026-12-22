// client/src/components/tech/WeedMixCard.jsx
//
// "Weed spots": one card per weed mix, measured in gallons sprayed (owner 2026-12-21), on the lawn Complete sheet and the lawn re-service
// sheet. The gallons start empty and are never carried over from another visit. "Different mix" opens the product boxes (`editors`), where
// a typed amount stands over the worked-out one. `onChange(patch)` lands on every product of the mix. Technician surface only.
import React, { useId } from 'react';
import { Button, Input } from '../ui';
import { Chip } from './FastCompleteParts';
import { GALLON_CHOICES, gallonsDose, gallonsOf, mixName, resultLine } from '../../lib/lawn-weed-gallons';

export default function WeedMixCard({ rows, notes = [], locked, onChange, onRemove, editors, children = null }) {
  const askId = useId();
  const [{ sprayedGallons, gallonsOther = false, mixOpen = false }] = rows;
  const line = resultLine(rows);
  // A product with no program rate cannot be worked out: its amount box shows by itself, or Complete would wait on a box nobody can see.
  const mustType = gallonsOf(rows[0]) && rows.some((row) => !row.spotExempt && !gallonsDose(row));
  return (
    <div role="group" aria-label="Weed spots" className="tech-product-editor">
      <div className="tech-product-editor-head">
        <h4 className="tech-product-editor-name">Weed spots</h4>
        <span className="tech-visit-muted">{`Mix: ${rows.map(mixName).join(', ')}`}</span>
      </div>
      <div role="group" aria-labelledby={askId} className="tech-spot-area">
        <div>
          <p id={askId} className="tech-product-editor-label tech-weed-ask">How many gallons did you spray at this stop?</p>
          <p className="tech-visit-muted">Pick the closest. A full backpack is 4 gallons.</p>
        </div>
        <div className="tech-visit-tile-grid tech-visit-tile-grid--4">
          {GALLON_CHOICES.map(([value, label]) => (
            <Chip key={value} label={label} disabled={locked} pressed={!gallonsOther && Number(sprayedGallons) === value} onClick={() => onChange({ sprayedGallons: value, gallonsOther: false })} />
          ))}
          <Chip label="Other" disabled={locked} pressed={gallonsOther} onClick={() => onChange({ gallonsOther: true, ...(gallonsOther ? {} : { sprayedGallons: '' }) })} />
        </div>
        {gallonsOther && (
          <Input className="tech-visit-control" type="number" inputMode="decimal" min="0" max="40" step="any" aria-label="Gallons sprayed" placeholder="Gallons" disabled={locked} value={sprayedGallons ?? ''} onChange={(e) => onChange({ sprayedGallons: e.target.value })} />
        )}
        {gallonsOther && Number(sprayedGallons) > 0 && !gallonsOf(rows[0]) && <p className="tech-visit-warning" role="status">Enter 40 gallons or less.</p>}
        {line && <p className="tech-visit-muted" role="status">{line}</p>}
      </div>
      {notes.map((note) => <p key={note} className="tech-visit-muted" role="status">{note}</p>)}
      {children}
      {(mixOpen || mustType) && editors}
      <div className="tech-product-editor-actions">
        <Button type="button" variant="secondary" className="tech-visit-action" aria-expanded={!!(mixOpen || mustType)} disabled={locked} onClick={() => onChange({ mixOpen: !mixOpen })}>Different mix</Button>
        <Button type="button" variant="secondary" className="tech-visit-action tech-product-remove" disabled={locked} onClick={onRemove}>Remove</Button>
      </div>
    </div>
  );
}
