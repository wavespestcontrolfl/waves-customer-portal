// The trap map on the rodent trapping form (owner 2026-12-24): the map itself, always shown,
// to add, move or retire a trap (FastCompleteStationMap.jsx), how many traps are on it, and
// on a check a chip for each to mark a capture, service or no access. A map that will not
// load never holds the visit.
import React, { useId, useState } from 'react';
import { Button, Input } from '../ui';
import { stationStatusLabel } from '../../lib/station-checks';
import { CaptureButtons } from './VisitCapture';
import SlideRow from './SlideRow';
import { Chip } from './FastCompleteParts';
import { InspectedStations, inspectionSummary, pinLabel } from './FastCompleteStationInspection';
import { LoadAgain } from './FastCompleteStations';
import StationMapEditor from './FastCompleteStationMap';

function summaryOf(traps) {
  if (traps.state === 'loading') return 'Loading the traps…';
  if (traps.state === 'failed') return 'Couldn’t load the trap map. You can complete without it.';
  if (traps.inspectionOnly && traps.pinned.length) return inspectionSummary(traps);
  const count = traps.pinned.length;
  const onMap = count ? `${count} trap${count === 1 ? '' : 's'} on the map` : 'No traps on the map';
  return traps.unpinned ? `${onMap}, ${traps.unpinned} to place again` : onMap;
}

function TrapChips({ traps, locked }) {
  return (
    <>
      <p className="tech-visit-muted">Tap a trap with a capture. Tap again for Serviced or No access.</p>
      <div className="tech-visit-tile-grid" role="group" aria-label="Traps">
        {traps.pinned.map(({ id, number }) => (
          <Chip key={id} label={pinLabel(traps.program, number, traps.statuses[id])} pressed={!!traps.statuses[id]} disabled={locked} onClick={() => traps.tap(id)} />
        ))}
      </div>
    </>
  );
}

const nameOf = ({ number, label }) => `${number}. ${label || 'Trap'}`;

// A trap as a picture card. Without a picture it is its name alone.
function TrapCard({ trap, picture, status, pressed, locked, onClick, children }) {
  return (
    <div className="tech-trap-card">
      <Button type="button" variant="secondary" aria-pressed={pressed} className="tech-visit-action tech-visit-product tech-trap-card-button" disabled={locked} onClick={onClick}>
        {picture && <img src={picture} alt="" />}
        <span className="tech-trap-card-text">{nameOf(trap)}{status && <span>{status}</span>}</span>
      </Button>
      {children}
    </div>
  );
}

// The traps out before today: a tap marks a capture, then serviced, then no access.
function MarkCards({ traps, pictures, locked }) {
  return (
    <SlideRow role="group" aria-label="Traps">
      {traps.pinned.map((trap) => {
        const status = traps.statuses[trap.id];
        return (
          <TrapCard key={trap.id} trap={trap} picture={pictures[trap.id]} status={status && stationStatusLabel(status, traps.program)} pressed={!!status} locked={locked} onClick={() => traps.tap(trap.id)} />
        );
      })}
    </SlideRow>
  );
}

// The traps set today, before they are saved: a tap opens the name to fix.
function NewCards({ map, locked }) {
  const [editing, setEditing] = useState(null);
  const id = useId();
  const added = map.stations.filter((trap) => !trap.id);
  const open = added.find((trap) => trap.key === editing);
  if (!added.length) return null;
  return (
    <>
      <SlideRow role="group" aria-label="Traps">
        {added.map((trap) => (
          <TrapCard key={trap.key} trap={trap} picture={trap.picture} status={trap.shape ? '' : 'Not on the map'} pressed={trap.key === editing} locked={locked} onClick={() => setEditing(trap.key === editing ? null : trap.key)}>
            <button type="button" className="tech-ts-slot-remove" aria-label={`Remove ${nameOf(trap)}`} disabled={locked} onClick={() => map.remove(trap.key)}><span aria-hidden="true">×</span></button>
          </TrapCard>
        ))}
      </SlideRow>
      {open && (
        <div>
          <label htmlFor={id} className="tech-product-editor-label">{`Where trap ${open.number} is`}</label>
          <Input id={id} className="tech-visit-control" type="text" maxLength={40} disabled={locked} value={open.label || ''} onChange={(event) => map.rename(open.key, event.target.value)} />
        </div>
      )}
    </>
  );
}

const MOVE = 'Drag a pin to move it.';
const instructionFor = ({ traps, marking }) => {
  if (!traps.map.stations.some((trap) => trap.shape)) return '';
  return marking && traps.pinned.length ? `${MOVE} Tap a trap below to mark it.` : MOVE;
};

// Video and Photos are for a home's first traps: a check marks only what changed.
export const offersCapture = ({ state, pinned }) => state === 'ready' && !pinned.length;

// The card with Video and Photos (GATE_VISIT_CAPTURE): the pins and the pictures are the answer, and finishing the visit saves them.
export function TrapCaptureCard({ traps, capture, marking, locked = false, children }) {
  const titleId = useId();
  const { map, state, pinned } = traps;
  const onMap = state === 'ready' && map.image;
  return (
    <section className="tech-visit-card" aria-labelledby={titleId}>
      <h3 id={titleId} className="tech-visit-section-title">Trap map</h3>
      {(!onMap || traps.unpinned > 0) && <p className="tech-visit-muted" role="status">{summaryOf(traps)}</p>}
      <LoadAgain checks={traps} locked={locked} />
      {offersCapture(traps) && <CaptureButtons capture={capture} locked={locked} />}
      {onMap && <StationMapEditor map={map} locked={locked} inPage hint={instructionFor({ traps, marking })} savesLater />}
      {marking && pinned.length > 0 && <MarkCards traps={traps} pictures={capture.pictures} locked={locked} />}
      <NewCards map={map} locked={locked} />
      {!map.open && children}
    </section>
  );
}

// `marking`: the traps are being checked today, so each can be marked. `children`: the counts, when the map has none.
export default function TrapMapCard({ traps, marking, locked = false, children }) {
  const titleId = useId();
  const Marks = traps.inspectionOnly ? InspectedStations : TrapChips;
  return (
    <section className="tech-visit-card" aria-labelledby={titleId}>
      <h3 id={titleId} className="tech-visit-section-title">Trap map</h3>
      {!traps.map.open && <p className="tech-visit-muted" role="status">{summaryOf(traps)}</p>}
      <LoadAgain checks={traps} locked={locked} />
      {traps.state === 'ready' && traps.map.image && <StationMapEditor map={traps.map} locked={locked} inPage />}
      {marking && !traps.map.open && traps.pinned.length > 0 && <Marks checks={traps} traps={traps} locked={locked} />}
      {!traps.map.open && children}
    </section>
  );
}
