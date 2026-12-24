// The trap map on the rodent trapping form (owner 2026-12-24): the map itself, always shown,
// to add, move or retire a trap (FastCompleteStationMap.jsx), how many traps are on it, and
// on a check a chip for each to mark a capture, service or no access. A map that will not
// load never holds the visit.
import React, { useId } from 'react';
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
