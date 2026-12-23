// client/src/components/tech/GallonsPicker.jsx
//
// "How many gallons did you spray?": the one gallons question on the Complete sheets (the lawn weed mix and a sprayed product on the
// pest sheet). The gallons start empty and are never carried over from another visit. `onChange` gets `{ sprayedGallons, gallonsOther }`.
import React, { useId } from 'react';
import { Input } from '../ui';
import { Chip } from './FastCompleteParts';
import { GALLON_CHOICES, gallonsOf } from '../../lib/lawn-weed-gallons';

export default function GallonsPicker({ row, ask = 'How many gallons did you spray?', hint = null, locked, onChange, children = null }) {
  const askId = useId();
  const { sprayedGallons, gallonsOther = false } = row;
  return (
    <div role="group" aria-labelledby={askId} className="tech-spot-area">
      <div>
        <p id={askId} className="tech-product-editor-label tech-weed-ask">{ask}</p>
        {hint && <p className="tech-visit-muted">{hint}</p>}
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
      {gallonsOther && Number(sprayedGallons) > 0 && !gallonsOf(row) && <p className="tech-visit-warning" role="status">Enter 40 gallons or less.</p>}
      {children}
    </div>
  );
}
