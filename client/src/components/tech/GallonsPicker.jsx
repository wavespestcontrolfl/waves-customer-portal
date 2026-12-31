// client/src/components/tech/GallonsPicker.jsx
//
// "How many gallons did you spray?": the one gallons question on the Complete sheets (the lawn weed mix and a sprayed product on the
// pest sheet). The gallons start empty, or at the whole lawn's on the lawn
// sheet, and are never carried over from another visit. `named` is what a screen reader hears where one screen has several. `onChange` gets `{ sprayedGallons, gallonsOther }`.
import React, { useId } from 'react';
import { Input } from '../ui';
import { Chip } from './FastCompleteParts';
import SlideRow from './SlideRow';
import { GALLON_CHOICES, MAX_GALLONS, gallonsOf } from '../../lib/lawn-weed-gallons';
import { gallonsText } from '../../lib/pest-tanks';

// The gallons offered, with the planned ones and any kept from before as buttons too. More than the list goes to (a whole lawn's) comes
// first: the row opens on what is picked, and at the end it would slide ¼ to 1 off a phone.
function choicesWith(options, values) {
  const missing = [...new Set(values)].filter((value) => value && !options.some(([listed]) => listed === value));
  const most = Math.max(...options.map(([listed]) => listed));
  const place = ([value]) => (value > most ? value - Number.MAX_SAFE_INTEGER : value);
  return [...options, ...missing.map((value) => [value, gallonsText(value).replace(' gal', '')])].sort((a, b) => place(a) - place(b));
}

export default function GallonsPicker({ row, ask = 'How many gallons did you spray?', hint, named, planned, options = GALLON_CHOICES, showPlan, most = MAX_GALLONS, locked, onChange, children }) {
  const askId = useId();
  const { sprayedGallons, gallonsOther = false } = row;
  const tapped = !gallonsOther && gallonsOf(row, most);
  // The planned gallons are always one tap, never picked in advance: `showPlan` outlines them until one is picked.
  const choices = choicesWith(options, [planned, tapped]);
  const outlined = showPlan && !gallonsOther && !tapped ? planned : null;
  return (
    <div role="group" {...(named ? { 'aria-label': named } : { 'aria-labelledby': askId })} className="tech-spot-area">
      <p id={askId} className="tech-product-editor-label tech-weed-ask">{ask}</p>
      {hint && <p className="tech-visit-muted">{hint}</p>}
      <SlideRow>
        {choices.map(([value, label]) => (
          <Chip key={value} className={value === outlined ? 'tech-gallons-planned' : undefined} label={label} disabled={locked} pressed={tapped === value} onClick={() => onChange({ sprayedGallons: value, gallonsOther: false })} />
        ))}
        <Chip label="Other" disabled={locked} pressed={gallonsOther} onClick={() => onChange({ gallonsOther: true, ...(gallonsOther ? {} : { sprayedGallons: '' }) })} />
      </SlideRow>
      {gallonsOther && (
        <Input className="tech-visit-control" type="number" inputMode="decimal" min="0" max={most} step="any" aria-label="Gallons sprayed" placeholder="Gallons" disabled={locked} value={sprayedGallons ?? ''} onChange={(e) => onChange({ sprayedGallons: e.target.value })} />
      )}
      {gallonsOther && Number(sprayedGallons) > most && <p className="tech-visit-warning" role="status">Enter {most} gallons or less.</p>}
      {children}
    </div>
  );
}
