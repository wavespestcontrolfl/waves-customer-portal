// client/src/components/tech/GallonsPicker.jsx
//
// "How many gallons did you spray?": the one gallons question on the Complete sheets (the lawn weed mix and a sprayed product on the
// pest sheet). The gallons start empty and are never carried over from another visit. `onChange` gets `{ sprayedGallons, gallonsOther }`.
import React, { useId } from 'react';
import { Input } from '../ui';
import { Chip } from './FastCompleteParts';
import SlideRow from './SlideRow';
import { GALLON_CHOICES, gallonsOf } from '../../lib/lawn-weed-gallons';
import { gallonsText } from '../../lib/pest-tanks';

// The gallons offered, with the planned ones and any kept from before as buttons too.
function choicesWith(options, values) {
  const missing = [...new Set(values)].filter((value) => value && !options.some(([listed]) => listed === value));
  return [...options, ...missing.map((value) => [value, gallonsText(value).replace(' gal', '')])].sort((a, b) => a[0] - b[0]);
}

export default function GallonsPicker({ row, ask = 'How many gallons did you spray?', hint = null, quiet, planned = null, options = GALLON_CHOICES, showPlan = false, locked, onChange, children = null }) {
  const askId = useId();
  const { sprayedGallons, gallonsOther = false } = row;
  // The planned gallons are always one tap, never picked in advance: `showPlan` outlines them until one is picked.
  const choices = choicesWith(options, [planned, !gallonsOther && gallonsOf(row)]);
  const outlined = showPlan && !gallonsOther && !gallonsOf(row) ? planned : null;
  return (
    <div role="group" aria-labelledby={askId} className="tech-spot-area">
      <div className={quiet ? 'sr-only' : undefined}>
        <p id={askId} className="tech-product-editor-label tech-weed-ask">{ask}</p>
        {hint && <p className="tech-visit-muted">{hint}</p>}
      </div>
      <SlideRow>
        {choices.map(([value, label]) => (
          <Chip key={value} className={value === outlined ? 'tech-gallons-planned' : undefined} label={label} disabled={locked} pressed={!gallonsOther && Number(sprayedGallons) === value} onClick={() => onChange({ sprayedGallons: value, gallonsOther: false })} />
        ))}
        <Chip label="Other" disabled={locked} pressed={gallonsOther} onClick={() => onChange({ gallonsOther: true, ...(gallonsOther ? {} : { sprayedGallons: '' }) })} />
      </SlideRow>
      {gallonsOther && (
        <Input className="tech-visit-control" type="number" inputMode="decimal" min="0" max="40" step="any" aria-label="Gallons sprayed" placeholder="Gallons" disabled={locked} value={sprayedGallons ?? ''} onChange={(e) => onChange({ sprayedGallons: e.target.value })} />
      )}
      {gallonsOther && Number(sprayedGallons) > 0 && !gallonsOf(row) && <p className="tech-visit-warning" role="status">Enter 40 gallons or less.</p>}
      {children}
    </div>
  );
}
