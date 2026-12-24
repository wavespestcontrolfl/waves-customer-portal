// client/src/components/tech/FastCompleteStationInspection.jsx
//
// How a bait station or rodent trapping visit ended, on its Complete service sheet
// (owner 2026-12-23, 2026-12-24): Completed, Inspection only or, for bait stations,
// Customer declined, the full form's own outcomes. On an inspection only, just the stations or traps the tech
// tapped (or the note named) count as checked.
import React, { useId } from 'react';
import { Button } from '../ui';
import InspectionNotBilledNote from '../schedule/InspectionNotBilledNote';
import { Chip } from './FastCompleteParts';
import { checkedStatuses, pinNoun, stationStatusLabel } from '../../lib/station-checks';
import { VISIT_OUTCOME_CHOICES } from '../../lib/visit-outcome-choice';

// `notBilled`: this outcome mints no invoice (a bait station inspection only).
export function VisitOutcomeChoice({ service, choices = VISIT_OUTCOME_CHOICES, value, onChange, notBilled = false, locked = false }) {
  const titleId = useId();
  return (
    <section className="tech-visit-choice-section" aria-labelledby={titleId}>
      <h3 id={titleId} className="tech-visit-section-title">{service?.outcomeTitle || 'Visit'}</h3>
      <div className="tech-visit-tile-grid" role="group" aria-labelledby={titleId}>
        {choices.map((choice) => (
          <Chip key={choice.value} label={choice.label} pressed={value === choice.value} disabled={locked} onClick={() => onChange(choice.value)} />
        ))}
      </div>
      {notBilled && <InspectionNotBilledNote service={service} className="tech-visit-muted" />}
    </section>
  );
}

export const inspectionSummary = ({ checkedCount, declined, program, pinned }) => (declined
  ? `No ${pinNoun(program)}s checked`
  : `${checkedCount} of ${pinned.length} ${pinNoun(program)}${pinned.length === 1 ? '' : 's'} checked`);

/** A pin's chip: "Station 4", or "Trap 4: Capture" once it has a status. */
export const pinLabel = (program, number, status) => {
  const noun = pinNoun(program);
  const name = `${noun[0].toUpperCase()}${noun.slice(1)} ${number}`;
  return status ? `${name}: ${stationStatusLabel(status, program)}` : name;
};

// Every station, tapped as it was checked.
export function InspectedStations({ checks, locked }) {
  const { program, marks, pinned } = checks;
  if (!checks.inspectionOnly || checks.map.open) return null;
  const statuses = checkedStatuses(marks, true);
  const quoted = pinned.filter((station) => marks.quotes[station.id]);
  return (
    <>
      <p className="tech-visit-muted">
        {`Tap each ${pinNoun(program)} you checked. Tap again for ${stationStatusLabel('activity', program)}, Serviced or No access.`}
      </p>
      <div className="tech-visit-tile-grid" role="group" aria-label={`${pinNoun(program)}s checked`}>
        {pinned.map(({ id, number }) => (
          <Chip
            key={id}
            label={pinLabel(program, number, statuses[id])}
            pressed={!!statuses[id]}
            disabled={locked}
            onClick={() => checks.tap(id)}
          />
        ))}
      </div>
      {quoted.map(({ id, number }) => <p key={id} className="tech-visit-muted">{`Station ${number}: “${marks.quotes[id]}”`}</p>)}
      {checks.checkedCount < pinned.length && (
        <div className="tech-station-actions">
          <Button type="button" variant="ghost" className="tech-visit-action" disabled={locked} onClick={checks.checkAll}>{`All ${pinNoun(program)}s checked`}</Button>
        </div>
      )}
    </>
  );
}
