// client/src/components/tech/LawnSpotPlace.jsx
//
// The place of a spot treatment, for the lawn Fast Complete sheet (GATE_LAWN_TROUBLE_AREAS, owner 2026-10-09). The server decides every
// word and every closed place (lib/lawn-trouble-places.js reads it); this file renders:
//   - PlaceControl     All and one chip per place of the closed list (any number pressed), under a spot row. A place the maps do not
//                      take for the row, or a yearly limit, never closes a chip: its words are a warning on the Complete footer.
//   - PlaceAddButtons  the place buttons of an entry whose places take different products: the tap names the place and adds what
//                      that place takes.
// Technician surface only.
import React from 'react';
import { Button } from '../ui';
import { Chip } from './FastCompleteParts';
import SlideRow from './SlideRow';

// Why no place is open, or that the limits could not be read there.
function placeNote(row) {
  // A place the maps do not take only warns (owner 2026-11-26): the chips stay open and the warning rides the Complete footer.
  if (row.placeNowhere && !row.places?.length) return `${row.placeNowhere} You can still pick a place and complete.`;
  if (row.placeUnreadable) return 'The limits could not be checked for this place. Record what you applied; the office will review it.';
  return null;
}

/**
 * Where on the lawn: All, or any of the places (one spray on the Front and the Back is one application at both). Nothing is picked in
 * advance (owner 2026-12-26). `onChange(placeIds)` gets the whole new list, in the closed list's order; [] is allowed (the sheet then
 * asks for a place).
 */
export function PlaceControl({ areas, row, title = null, locked, onChange }) {
  const note = placeNote(row);
  const current = row.places || [];
  const ids = areas.places.map((place) => place.id);
  const all = ids.every((id) => current.includes(id));
  const toggle = (id) => onChange(ids.filter((other) => (other === id ? !current.includes(id) : current.includes(other))));
  return (
    <div role="group" aria-label={title ? `${title} place` : `Place for ${row.name}`} className="tech-spot-area">
      <SlideRow>
        <Chip label="All" disabled={locked} pressed={all} onClick={() => onChange(all ? [] : ids)} />
        {areas.places.map((place) => (
          <Chip
            key={place.id}
            disabled={locked}
            label={place.label.replace(/ side$/, '')}
            pressed={current.includes(place.id)}
            onClick={() => toggle(place.id)}
          />
        ))}
      </SlideRow>
      {note && <p className="tech-visit-muted" role="status">{note}</p>}
    </div>
  );
}

/**
 * The place buttons of an entry that adds products in one tap. `choices` are the places the entry can add for
 * (`{ id, label, known }`); `onPick(placeId)` adds what that place takes and sets the place. An entry with no choice
 * left renders nothing (its line says why).
 */
export function PlaceAddButtons({ choices, locked, ariaPrefix, onPick }) {
  if (!choices.length) return null;
  return (
    <span className="tech-guide-actions" role="group" aria-label={`${ariaPrefix} place`}>
      {choices.map((choice) => (
        <Button
          key={choice.id}
          type="button"
          variant="secondary"
          className="tech-visit-action tech-protocol-addon-add"
          aria-label={`${ariaPrefix}: ${choice.label}`}
          disabled={locked}
          onClick={() => onPick(choice.id)}
        >
          {choice.label}
        </Button>
      ))}
    </span>
  );
}
