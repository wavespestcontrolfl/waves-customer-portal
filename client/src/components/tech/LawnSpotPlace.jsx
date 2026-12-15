// client/src/components/tech/LawnSpotPlace.jsx
//
// The place of a spot treatment and the lawn's known trouble areas, for the lawn Fast Complete sheet
// (GATE_LAWN_TROUBLE_AREAS, owner 2026-10-09). The server decides every word and every closed place
// (lib/lawn-trouble-places.js reads it); this file renders:
//   - PlaceControl         "Where" with one chip per place of the closed list (any number pressed), under a spot row's area. A place
//                          the maps do not take for the row (a take-all row on an unmapped place) stays open; its words ride the Complete footer.
//                          A yearly limit never closes a chip: its words are a warning on the Complete footer.
//   - PlaceAddButtons      the place buttons of a one-tap entry (Weed spots, Chinch bugs found): the tap names the
//                          place and adds what that place takes, so the place costs no extra tap there.
//   - KnownTroubleAreas    a compact line above the guide cards: place, type, last treated date; Clear asks once.
// Technician surface only.
import React, { useCallback, useEffect, useId, useRef, useState } from 'react';
import { Button } from '../ui';
import { Chip } from './FastCompleteParts';
import { knownPlacesOfType, troubleTypeOfRow } from '../../lib/lawn-trouble-places';

// The reason line under a row's chips: why a place is off (a hold; a yearly limit is only a warning, on the Complete footer), or that
// the place came from a known trouble area.
function placeNote(row) {
  // A place the maps do not take only warns (owner 2026-11-26): the chips stay open and the warning rides the Complete footer.
  if (row.placeNowhere && !row.places?.length) return `${row.placeNowhere} You can still pick a place and complete.`;
  if (row.placeUnreadable) return 'The limits could not be checked for this place. Record what you applied; the office will review it.';
  if (row.placeDefaulted) return 'Set from the known trouble area. Tap another place to change it.';
  return null;
}

/**
 * "Where on the lawn": one chip per place of the closed list, any number of them pressed (one spray on the Front and the Back is one
 * application at both). `onChange(placeIds)` gets the whole new list, in the closed list's order; [] is allowed (the sheet then asks for a place).
 */
export function PlaceControl({ areas, row, title = null, locked, onChange }) {
  const known = knownPlacesOfType(areas, troubleTypeOfRow(row));
  const note = placeNote(row);
  const current = row.places || [];
  // A place the sheet set from a known trouble area is REPLACED by the first tap on another chip (one tap, as before multi-select),
  // so a tech moving the spot never records the default as well. After that, taps add and remove places.
  const toggle = (id) => (row.placeDefaulted && !current.includes(id)
    ? onChange([id])
    : onChange(areas.places.map((place) => place.id).filter((other) => (other === id ? !current.includes(id) : current.includes(other)))));
  return (
    <div role="group" aria-label={title ? `${title} place` : `Place for ${row.name}`} className="tech-spot-area">
      <p className="tech-product-editor-label">Where on the lawn</p>
      <div className="tech-visit-tile-grid">
        {areas.places.map((place) => (
          <Chip
            key={place.id}
            disabled={locked}
            label={known.has(place.id) ? `${place.label} · known` : place.label}
            pressed={current.includes(place.id)}
            onClick={() => toggle(place.id)}
          />
        ))}
      </div>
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
          {choice.known ? `${choice.label} · known` : choice.label}
        </Button>
      ))}
    </span>
  );
}

const dateLabel = (day) => {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(day || ''));
  if (!match) return null;
  return new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]), 12)).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
};

function setIdFlag(setter, id, active) {
  setter((prev) => {
    if (active) return { ...prev, [id]: true };
    if (!prev[id]) return prev;
    const next = { ...prev };
    delete next[id];
    return next;
  });
}

function usePendingAreaClears({ clear, clearDelayMs, flushRef }) {
  const [pendingIds, setPendingIds] = useState({});
  const [failedIds, setFailedIds] = useState({});
  const [committingIds, setCommittingIds] = useState({});
  const timersRef = useRef(new Map());
  const inFlightRef = useRef(new Map());
  const failedRef = useRef(new Set());
  const clearRef = useRef(clear);
  clearRef.current = clear;

  const markFailed = useCallback((id, active) => {
    if (active) failedRef.current.add(id);
    else failedRef.current.delete(id);
    setIdFlag(setFailedIds, id, active);
  }, []);

  const commitClear = useCallback((id) => {
    const existing = inFlightRef.current.get(id);
    if (existing) return existing;
    const timer = timersRef.current.get(id);
    if (timer) { clearTimeout(timer); timersRef.current.delete(id); }
    setIdFlag(setCommittingIds, id, true);
    const request = Promise.resolve()
      .then(() => clearRef.current(id))
      .then(() => { setIdFlag(setPendingIds, id, false); markFailed(id, false); return true; })
      .catch(() => { setIdFlag(setPendingIds, id, false); markFailed(id, true); return false; })
      .finally(() => { inFlightRef.current.delete(id); setIdFlag(setCommittingIds, id, false); });
    inFlightRef.current.set(id, request);
    return request;
  }, [markFailed]);

  const flushPending = useCallback(async () => {
    const started = [...timersRef.current.keys()].map((id) => commitClear(id));
    const all = [...new Set([...started, ...inFlightRef.current.values()])];
    const outcomes = all.length ? await Promise.all(all) : [];
    return outcomes.every(Boolean) && failedRef.current.size === 0;
  }, [commitClear]);

  useEffect(() => {
    if (flushRef) {
      flushRef.current = {
        hasPending: () => timersRef.current.size > 0 || inFlightRef.current.size > 0 || failedRef.current.size > 0,
        flush: flushPending,
      };
    }
    return () => { if (flushRef) flushRef.current = null; };
  }, [flushRef, flushPending]);

  useEffect(() => () => {
    for (const [id, timer] of [...timersRef.current.entries()]) {
      clearTimeout(timer);
      timersRef.current.delete(id);
      Promise.resolve(clearRef.current?.(id)).catch(() => {});
    }
  }, []);

  const startClear = (id) => {
    if (timersRef.current.has(id) || inFlightRef.current.has(id)) return;
    markFailed(id, false);
    setIdFlag(setPendingIds, id, true);
    if (clearDelayMs <= 0) { void commitClear(id); return; }
    timersRef.current.set(id, setTimeout(() => { void commitClear(id); }, clearDelayMs));
  };

  const undoClear = (id) => {
    if (inFlightRef.current.has(id)) return;
    const timer = timersRef.current.get(id);
    if (timer) { clearTimeout(timer); timersRef.current.delete(id); }
    setIdFlag(setPendingIds, id, false);
  };

  const dismissFailed = (id) => markFailed(id, false);
  return { pendingIds, committingIds, failedIds, startClear, undoClear, dismissFailed };
}

/**
 * "Known trouble areas": unified single card for the lawn's open trouble areas.
 * 1-tap Cleared starts a brief undo window before posting to the server (flushed
 * immediately on Complete or unmount so there is zero race); 1-tap Treat lets
 * the tech jump straight to treating that spot.
 */
export function KnownTroubleAreas({ known, unavailable = false, locked, treatDisabled = false, clear, onTreat = null, clearDelayMs = 3000, flushRef = null }) {
  const headId = useId();
  const { pendingIds, committingIds, failedIds, startClear, undoClear, dismissFailed } = usePendingAreaClears({ clear, clearDelayMs, flushRef });

  if (!known.length && !unavailable) return null;

  return (
    <div className="tech-protocol-addons" role="group" aria-labelledby={headId}>
      <div className="tech-protocol-addons-head">
        <h4 id={headId} className="tech-protocol-addons-title">Known trouble areas</h4>
      </div>
      {unavailable && !known.length && <p className="tech-visit-muted" role="status">The known trouble areas could not be loaded.</p>}
      {known.map((area) => {
        const treated = dateLabel(area.lastTreatedOn);
        const name = `${area.placeLabel}, ${area.typeLabel.toLowerCase()}`;
        const pending = !!pendingIds[area.id];
        const committing = !!committingIds[area.id];
        const failed = !!failedIds[area.id];
        return (
          <div key={area.id} className="tech-protocol-addon">
            <span className="tech-protocol-addon-text">
              <span className="tech-protocol-addon-name">{pending ? `Cleared · ${area.placeLabel} · ${area.typeLabel}` : `${area.placeLabel} · ${area.typeLabel}`}</span>
              {!pending && treated && <span className="tech-visit-muted">{`Last treated ${treated}`}</span>}
              {failed && (
                <span className="tech-visit-muted" role="status">
                  {'Could not clear it. Try again. '}
                  <button type="button" className="underline" disabled={locked} onClick={() => dismissFailed(area.id)}>Keep open</button>
                </span>
              )}
            </span>
            {pending ? (
              committing ? (
                <Button type="button" variant="secondary" className="tech-visit-action tech-protocol-addon-add" disabled>Clearing…</Button>
              ) : (
                <Button type="button" variant="secondary" className="tech-visit-action tech-protocol-addon-add" disabled={locked} aria-label={`Undo clear ${name}`} onClick={() => undoClear(area.id)}>Undo</Button>
              )
            ) : (
              <span className="tech-guide-actions">
                {onTreat && (
                  <Button type="button" variant="secondary" className="tech-visit-action tech-protocol-addon-add" disabled={locked || treatDisabled} aria-label={`Treat ${name}`} onClick={() => onTreat(area)}>Treat</Button>
                )}
                <Button type="button" variant="secondary" className="tech-visit-action tech-protocol-addon-add" disabled={locked} aria-label={`Clear ${name}`} onClick={() => startClear(area.id)}>Cleared</Button>
              </span>
            )}
          </div>
        );
      })}
    </div>
  );
}
