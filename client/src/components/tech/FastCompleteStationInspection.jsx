// client/src/components/tech/FastCompleteStationInspection.jsx
//
// "Inspection only" on a bait station visit's Complete service sheet (owner
// 2026-12-23): the visit was an inspection, so it is not billed, and only the
// stations the tech tapped (or the note named) count as checked. The outcome is the
// full form's own (`inspection_only`). Also the sheet's small Full form link, for the
// rare outcomes the sheet does not have ("Customer declined").
import React, { useId } from 'react';
import { Button } from '../ui';
import { attachedVisitInvoice } from '../schedule/visitInvoice';
import { Chip } from './FastCompleteParts';
import { checkedStatuses, stationStatusLabel } from '../../lib/station-checks';

const carriesMoney = (service) => !!attachedVisitInvoice(service) || Number(service?.prepaidAmount) > 0;

export function VisitOutcomeChoice({ service, inspectionOnly, onChange, locked = false }) {
  const titleId = useId();
  return (
    <section className="tech-visit-choice-section" aria-labelledby={titleId}>
      <h3 id={titleId} className="tech-visit-section-title">Visit</h3>
      <div className="tech-visit-tile-grid" role="group" aria-labelledby={titleId}>
        <Chip label="Completed" pressed={!inspectionOnly} disabled={locked} onClick={() => onChange(false)} />
        <Chip label="Inspection only" pressed={inspectionOnly} disabled={locked} onClick={() => onChange(true)} />
      </div>
      {inspectionOnly && (
        <p className="tech-visit-muted" role="status">
          This visit won’t be billed.{carriesMoney(service) ? ' An invoice or payment already on it isn’t removed.' : ''}
        </p>
      )}
    </section>
  );
}

export const inspectionSummary = ({ checkedCount, pinned }) => (
  `${checkedCount} of ${pinned.length} station${pinned.length === 1 ? '' : 's'} checked`
);

// Every station, tapped as it was checked.
export function InspectedStations({ checks, locked }) {
  const { program, marks, pinned } = checks;
  if (!checks.inspectionOnly || checks.map.open) return null;
  const statuses = checkedStatuses(marks, true);
  const quoted = pinned.filter((station) => marks.quotes[station.id]);
  return (
    <>
      <p className="tech-visit-muted">
        {`Tap each station you checked. Tap again for ${stationStatusLabel('activity', program)}, Serviced or No access.`}
      </p>
      <div className="tech-visit-tile-grid" role="group" aria-label="Stations checked">
        {pinned.map(({ id, number }) => (
          <Chip
            key={id}
            label={statuses[id] ? `Station ${number}: ${stationStatusLabel(statuses[id], program)}` : `Station ${number}`}
            pressed={!!statuses[id]}
            disabled={locked}
            onClick={() => checks.tap(id)}
          />
        ))}
      </div>
      {quoted.map(({ id, number }) => <p key={id} className="tech-visit-muted">{`Station ${number}: “${marks.quotes[id]}”`}</p>)}
      {checks.checkedCount < pinned.length && (
        <div className="tech-station-actions">
          <Button type="button" variant="ghost" className="tech-visit-action" disabled={locked} onClick={checks.checkAll}>All stations checked</Button>
        </div>
      )}
    </>
  );
}

// `needed`: the header is offering the Full form already.
export function FullFormLink({ onFullForm, disabled = false, needed = false }) {
  if (needed) return null;
  return <Button type="button" variant="ghost" className="tech-visit-action tech-full-form-link" disabled={disabled} onClick={onFullForm}>Full form</Button>;
}
