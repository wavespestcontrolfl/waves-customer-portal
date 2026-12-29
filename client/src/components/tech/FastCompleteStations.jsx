// client/src/components/tech/FastCompleteStations.jsx
//
// Bait station checks on the one-screen Fast Complete sheet
// (GATE_STATION_FAST_COMPLETE, owner 2026-10-08). With the station map on, the
// full form records a check for every station: each defaults to OK and the
// tech taps only the exceptions. The sheet does the same without the map:
//  - it loads the property's station registry (GET /admin/dispatch/:id/property-map)
//    and shows "N stations, all OK";
//  - the tech's note names exceptions by station number ("station 4 had
//    activity, I replaced the bait in 7"); the server reads them from the note
//    (typed-facts, services/visit-station-facts.js), verified in code, and each
//    shows here as a chip with the words it came from;
//  - a tap on a chip cycles ok, activity, serviced, no access (the rodent
//    program reads "Consumption"); "Flag a station" marks one the note did
//    not name. A fact the tech says out loud comes from talk-to-text, never a
//    new mandatory tap (owner ruling the same day).
// The completion posts `termiteStations` as the full form does (an entry per
// pinned station, `touched` on exceptions) and the typed station counts from
// the one shared rule (lib/station-checks.js stationAutoCounts).
// "Edit map" adds, moves or retires a station (FastCompleteStationMap.jsx), and is
// how a property with no station on record, or a station with no pin, is put right.
// "Inspection only" and "Customer declined" are on the sheet too, so a station visit
// needs the Full form only when the sheet can't load what it needs.
// Scope: termite_bait_station and rodent_bait_station only; a rodent trapping visit
// has its own form and trap map (FastCompleteTrapMap.jsx).
import React, { useEffect, useId, useRef, useState } from 'react';
import { ActionFeedback, Button } from '../ui';
import { Chip } from './FastCompleteParts';
import useStationRegistry, { registryHold } from '../../hooks/useStationRegistry';
import useStationReadState from '../../hooks/useStationReadState';
import useStationMarks from '../../hooks/useStationMarks';
import useStationMapEdits, { planEntries } from '../../hooks/useStationMapEdits';
import StationMapEditor from './FastCompleteStationMap';
import { InspectedStations, inspectionSummary, VisitOutcomeChoice } from './FastCompleteStationInspection';
import { reviewFieldsFor } from '../../lib/visit-outcome-choice';
import { INITIAL_READ_STATE, READ_FAILED_MESSAGES, READ_VIEW, stationSummary } from '../../lib/station-read-state';
import {
  checkedStatuses, rodentConsumptionHold, stationCheckEntry, stationSheetProgram, stationStatusLabel,
} from '../../lib/station-checks';
import { useDraftPart, useDraftSaved, useDraftState } from '../../hooks/useSheetDraft';

// How a report write reads the stations when it is not to (a visit with no
// stations, or the stations checked by hand): nothing to ask, nothing to settle.
export const NO_STATION_READ = Object.freeze({ body: () => ({}), begin: () => {}, check: () => '' });

// The state machine's event for how a read ended.
const settlement = (ok, detail, note) => (ok ? { type: 'readSucceeded', note } : { type: 'readFailed', note, detail });

// What a visit with no stations allows: nothing held.
export const NO_STATION_GATE = Object.freeze({ generate: '', complete: '' });

// The map on the visit step of a visit with no stations: none, and nothing to say
// about how the visit ended.
export const NO_STATION_MAP = Object.freeze({ stationMapOpen: false, capture: null, inspectionOnly: false, visitOutcome: 'completed', textFields: {}, planCard: () => null, mapCard: () => null });
// The map as the sheet uses it: whether it is open with edits to save (the sheet
// waits, as for the tracer), and its card on the visit step under how the visit ended.
export const stationMapOf = (checks, service) => ({
  stationMapOpen: checks.active && checks.map.open,
  // A first visit's stations can be filmed onto the map (VisitCapture): once some are on record or planned, only what changed is worth a photo.
  capture: checks.active && checks.state === 'ready' && !checks.planned && !checks.pinned.length ? { work: `${checks.program}_stations`, onPlaces: checks.map.addFound } : null,
  inspectionOnly: checks.inspectionOnly,
  visitOutcome: checks.outcome.id,
  textFields: checks.outcome.textFields,
  // An install's planned stations open at the top of the visit; every other map sits under how the visit ended.
  planCard: (locked) => (checks.planned ? <StationPlanCard checks={checks} locked={locked} /> : null),
  mapCard: (locked) => (checks.active ? (
    <>
      <VisitOutcomeChoice service={service} value={checks.outcome.id} onChange={checks.setOutcome} notBilled={checks.inspectionOnly} locked={locked} />
      {!checks.planned && <StationMapCard checks={checks} locked={locked} />}
    </>
  ) : null),
});
// How the visit ended: what each outcome adds to the report writer's request, the
// completion and the customer text, and what Complete waits on beyond the note's read.
// `declined`: nothing was checked, so nothing about the stations is read, held or sent.
const OUTCOMES = Object.freeze({
  completed: { id: 'completed', inspectionOnly: false, declined: false, rosterHold: registryHold, writer: {}, completion: {}, textFields: {}, hold: (readHold) => readHold },
  inspection_only: {
    id: 'inspection_only', inspectionOnly: true, declined: false, rosterHold: registryHold, writer: { stationInspectionOnly: true }, completion: { visitOutcome: 'inspection_only' },
    // Not billed: whatever the customer's text asks, it carries no pay link.
    textFields: { includePayLink: false },
    hold: (readHold, checkedCount) => readHold || (checkedCount ? '' : 'Tap each station you checked.'),
  },
  customer_declined: {
    id: 'customer_declined', inspectionOnly: false, declined: true, writer: {}, completion: { visitOutcome: 'customer_declined' },
    textFields: reviewFieldsFor('customer_declined'), hold: () => '',
    // Only an open map, with edits to save, stops it.
    rosterHold: (registry, mapOpen) => (mapOpen ? registryHold(registry, true) : ''),
  },
});

// An install's planned stations are new: the note has nothing to say about their condition, no card asks about them, and only a
// completed visit installs them. Each is sent as a new station where the map shows it: finishing the visit installs them.
// `values`: what the form asks about a station's condition, for stations minutes old; what the note says or the tech picks stays.
const NEW_STATION_VALUES = { termite: { termite_activity: 'None observed', bait_consumption: 'None — bait intact' }, rodent: { bait_consumption: 'None' } };
// A visit left open beside this one (FastCompleteBothVisits.jsx) is not `active`: it shows and sends no plan.
const plannedView = ({ registry, outcomeId, program, active }) => (active && registry.planned ? {
  values: outcomeId === 'completed' ? NEW_STATION_VALUES[program] : null,
  known: outcomeId === 'completed', opensCard: false, asksNote: false,
  entries: planEntries(registry.stations, registry.image).map((entry) => ({ ...entry, status: 'ok' })),
} : null);

// The note's read, kept with the sheet's draft for the stations it was read against. Stations added or taken off since the draft
// was kept drop it, as a change under an open sheet does (`dropped` marks it for the report).
function useKeptStationRead({ note, program, registry }) {
  const name = program && `stationRead:${program}`;
  const kept = useDraftSaved(name);
  const read = useStationReadState(note, kept?.state);
  const [dropped, setDropped] = useState(0);
  const settled = useRef(!kept);
  const ready = registry.state === 'ready';
  const roster = ready ? registry.stations.map((station) => station.id).join() : kept?.roster;
  const { send } = read;
  useEffect(() => {
    if (settled.current || !ready) return;
    settled.current = true;
    if (roster === kept.roster) return;
    send({ type: 'rosterChanged' });
    setDropped(1);
  }, [ready, roster, kept, send]);
  useDraftPart(name, read.state === INITIAL_READ_STATE ? undefined : { state: read.state, roster });
  return { read, dropped };
}

// The station state for one visit, composed from the registry (the property's
// stations), the note's read (a state machine) and the tech's marks. `enabled` is
// the schedule's routing (service.stationsFlow); off, every part answers as absent.
export function useStationChecks({ service, request, enabled = false, note = '' }) {
  const serviceId = service?.id;
  const program = enabled ? stationSheetProgram(service?.typedType) : null;
  const active = enabled && program != null;
  const { registry, registryRef, reload } = useStationRegistry({ serviceId, request, program, active });
  const { read, dropped } = useKeptStationRead({ note, program, registry });
  // How the visit ended: completed (every station checked) unless the tech says it was
  // an inspection only, which is not billed and claims only the stations tapped.
  const [outcomeId, setOutcomeId] = useDraftState(program && `stationOutcome:${program}`, 'completed');
  const outcome = OUTCOMES[outcomeId];
  const { inspectionOnly, declined } = outcome;
  const marks = useStationMarks({ program, registry, registryRef, visitOutcome: outcomeId });
  // The property's stations changed under the sheet (the server said so while
  // reading the note, or refused the completion): nothing read or checked against
  // the old roster stands; the registry loads again. The epoch marks the change
  // for the draft's signature, so the report is written again.
  const [rosterEpoch, setRosterEpoch] = useState(0);
  const rosterChanged = () => {
    read.send({ type: 'rosterChanged' });
    setRosterEpoch((n) => n + 1);
    reload();
  };

  const map = useStationMapEdits({ serviceId, request, program, registry, onRosterChanged: rosterChanged, onMoved: reload });

  const hold = active ? outcome.rosterHold(registry, map.open) : '';
  // No hold: the registry is loaded and every station has its pin.
  const ready = active && !declined && !hold;
  const pinned = registry.stations.filter((station) => station.pinned);
  const plan = plannedView({ registry, outcomeId, program, active });
  const viewOf = (status) => plan || READ_VIEW[status];
  const view = viewOf(read.status);
  // The stations are KNOWN: the note's read succeeded for this note, or the tech
  // checked them by hand. Everything asserted goes through this.
  const known = () => ready && viewOf(read.statusNow()).known;
  const statuses = () => checkedStatuses(marks.marksRef.current, inspectionOnly);
  const checkedCount = Object.keys(checkedStatuses(marks.marks, inspectionOnly)).length;
  const roster = pinned.map((station) => ({ id: station.id, number: station.number }));

  const stationRead = ready && view.asksNote !== false ? {
    body: () => ({ stations: roster }),
    begin: (readNote) => read.send({ type: 'readStarted', note: readNote }),
    // Settles the read for the note it read; '' when it succeeded, else why not.
    // An 'unresolved' read still brings the exceptions that did verify, marked on
    // the chips for the tech to confirm or change.
    check: (facts, readNote) => {
      const { stationRead: verdict, stationReadDetail: detail } = facts;
      if (detail === 'roster_changed') rosterChanged();
      else read.send(settlement(verdict === 'read', detail, readNote));
      if (detail === 'unresolved' && facts.stationExceptions) marks.applyHeard(facts.stationExceptions);
      // A refresh that failed for a note already read ok stands on that read (the
      // state machine kept it): the report is written from the known stations.
      if (verdict === 'read' || read.statusNow() === 'ok') return '';
      return READ_FAILED_MESSAGES[detail] || READ_FAILED_MESSAGES.default;
    },
  } : NO_STATION_READ;

  return {
    active, service,
    planned: plan != null, plan,
    program,
    state: registry.state,
    hold,
    pinned,
    marks: marks.marks,
    map,
    outcome,
    inspectionOnly,
    declined,
    setOutcome: setOutcomeId,
    checkedCount,
    checkedStatuses: (next) => (declined ? {} : checkedStatuses(next, inspectionOnly)),
    readStatus: read.status,
    byHand: read.status === 'hand',
    // The card shows before a report exists when the read failed or was done by hand.
    cardOpen: active && view.opensCard,
    // Nothing to say on the report step: declined, or planned stations, which have their own card at the top of the visit.
    silent: [declined, plan].some(Boolean),
    // What may happen now: Generate waits on the registry; Complete on the stations
    // being known, then on a consumption mark beside "None".
    gate: {
      generate: hold,
      complete: ([ready, !plan].every(Boolean) && outcome.hold(view.hold, checkedCount)) || '',
      conflict: (values) => (active && !declined ? rodentConsumptionHold({ program, statuses: marks.marks.statuses, values }) : null) || '',
    },
    stationRead,
    counts: active ? marks.countsFor(marks.marks) : null,
    countsFor: active ? marks.countsFor : () => null,
    heardMarks: marks.heardMarks,
    applyHeard: marks.applyHeard,
    // `termiteStations` as the full form sends it: an entry per pinned station, and
    // none while the stations are not known (never built from defaults).
    entries: () => (known() ? view.entries || pinned.map((station) => stationCheckEntry(station.id, statuses())) : []),
    // The tech's per-station statuses for the report writer, an exception each by
    // station number (an empty list: every station is OK; on an inspection only, the
    // stations checked, OK included); null while the stations are not known. Authoritative over what the note says.
    currentChecks: () => (known() ? pinned.map(({ id, number }) => ({ number, status: statuses()[id] })).filter((check) => check.status) : null),
    tap: marks.tap,
    checkAll: marks.checkAll,
    flag: marks.flag,
    confirmByHand: () => read.send({ type: 'handConfirmed' }),
    readFromNote: () => read.send({ type: 'handCleared' }),
    reloadRegistry: reload,
    rosterChanged,
    rosterEpoch: rosterEpoch + dropped,
  };
}

// The chips for what is flagged, the words each came from, and how to change one.
function FlaggedStations({ checks, flagged, locked }) {
  const { program, marks } = checks;
  return (
    <>
      <div className="tech-visit-tile-grid" role="group" aria-label="Flagged stations">
        {flagged.map((station) => (
          <Chip
            key={station.id}
            label={`Station ${station.number}: ${stationStatusLabel(marks.statuses[station.id], program)}`}
            pressed
            disabled={locked}
            onClick={() => checks.tap(station.id)}
          />
        ))}
      </div>
      <p className="tech-visit-muted">
        {`Tap a chip to change it: ${stationStatusLabel('activity', program)}, Serviced, No access, then back to OK.`}
      </p>
    </>
  );
}

// "Flag a station" for one the note did not name.
function FlagPicker({ checks, unflagged, locked }) {
  const [picking, setPicking] = useState(false);
  if (!unflagged.length) return null;
  return (
    <>
      <Button aria-label="Flag a station" type="button" variant="primary" className="tech-visit-action mr-2" aria-expanded={picking} disabled={locked} onClick={() => setPicking(!picking)}>
        Flag
      </Button>
      {picking && (
        <div className="tech-visit-tile-grid" role="group" aria-label="Flag a station">
          {unflagged.map((station) => (
            <Chip
              key={station.id}
              label={`Station ${station.number}`}
              pressed={false}
              disabled={locked}
              onClick={() => { checks.flag(station.id); setPicking(false); }}
            />
          ))}
        </div>
      )}
    </>
  );
}

// What the read's status offers, from READ_VIEW: the hand check and its undo.
function ReadActions({ checks, view, locked }) {
  return (
    <>
      {view.retryHint && (
        <p className="tech-visit-muted">Tap Try again below to read your note again. Or mark each station that needs it, then confirm.</p>
      )}
      {view.handButton && (
        <Button type="button" variant="primary" className="tech-visit-action tech-visit-wide" disabled={locked} onClick={checks.confirmByHand}>
          Stations checked by hand
        </Button>
      )}
      {view.undoButton && (
        <Button type="button" variant="primary" className="tech-visit-action" disabled={locked} onClick={checks.readFromNote}>Read the stations from my note instead</Button>
      )}
    </>
  );
}

// The way into the map, or the map itself. Nothing while there is no image to draw on.
export function StationMapPart({ checks, locked }) {
  const { map, state } = checks;
  if (state !== 'ready' || !map.image) return null;
  if (map.open) return <StationMapEditor map={map} locked={locked} />;
  return (
    <>
      {map.error && <ActionFeedback error className="tech-visit-feedback">{map.error}</ActionFeedback>}
      <Button type="button" variant="primary" className="tech-visit-action" disabled={locked} onClick={map.start}>
        Map
      </Button>
    </>
  );
}

// By its kind when rodent and termite stations are on one sheet.
const titleOf = ({ service }) => service.stationsTitle || 'Bait stations';

export const LoadAgain = ({ checks, locked }) => (checks.state === 'failed'
  ? <Button type="button" variant="primary" className="tech-visit-action" disabled={locked} onClick={checks.reloadRegistry}>Retry</Button>
  : null);

// The stations before the report: how many are on the map, what stops the sheet, and
// the map. Their statuses come with the report (StationCard).
export function StationMapCard({ checks, locked = false }) {
  const titleId = useId();
  if (!checks?.active) return null;
  const count = checks.pinned.length;
  const warn = checks.hold && checks.state !== 'loading';
  const summary = checks.inspectionOnly || checks.declined ? inspectionSummary(checks) : `${count} station${count === 1 ? '' : 's'} on the map`;
  return (
    <section className="tech-visit-card" aria-labelledby={titleId}>
      <h3 id={titleId} className="tech-visit-section-title">{titleOf(checks)}</h3>
      {!checks.map.open && (
        <p className={warn ? 'tech-visit-muted tech-visit-status--warn' : 'tech-lane-value'} role="status">
          {checks.hold || summary}
        </p>
      )}
      <LoadAgain checks={checks} locked={locked} />
      {!checks.hold && <InspectedStations checks={checks} locked={locked} />}
      <StationMapPart checks={checks} locked={locked} />
    </section>
  );
}

// An install visit's stations, planned by AI before the visit (GATE_STATION_AI_PLACEMENT): the map is open, a pin can be
// dragged, added or removed, and finishing the visit records them. Nothing has to be tapped.
const PLAN_NOTES = {
  completed: (n) => `${n} planned. Finishing the visit records them as installed.`,
  other: () => 'No station is recorded as installed.',
};
export function StationPlanCard({ checks, locked = false }) {
  const titleId = useId();
  const say = PLAN_NOTES[checks.outcome.id] || PLAN_NOTES.other;
  return (
    <section className="tech-visit-card" aria-labelledby={titleId}>
      <h3 id={titleId} className="tech-visit-section-title">{titleOf(checks)}</h3>
      <p className="tech-lane-value" role="status">{say(checks.map.stations.length)}</p>
      {checks.program === 'termite' && <p className="tech-visit-muted">On your way around, look for wet spots and wood touching the soil.</p>}
      <StationMapEditor map={checks.map} locked={locked} />
    </section>
  );
}

// What each station is marked, and what the read's status offers: the exceptions and
// "Flag a station", or on an inspection only every station to tap.
function StationMarks({ checks, view, locked }) {
  const { marks, pinned } = checks;
  const actions = <ReadActions checks={checks} view={view} locked={locked} />;
  if (checks.inspectionOnly) return <><InspectedStations checks={checks} locked={locked} />{actions}</>;
  const flagged = pinned.filter((station) => marks.statuses[station.id]);
  return (
    <>
      {flagged.length > 0 && <FlaggedStations checks={checks} flagged={flagged} locked={locked} />}
      {actions}
      <FlagPicker checks={checks} unflagged={pinned.filter((station) => !marks.statuses[station.id])} locked={locked} />
    </>
  );
}

// The stations card: "N stations, all OK" (said only when the stations are
// known), a chip for each exception (tap to change it), and "Flag a station".
// Rendered by the report step whenever present; `shown` is whether the report is
// on screen (the card also shows before a report when its read failed).
export function StationCard({ checks, locked = false, shown = true }) {
  const titleId = useId();
  if (!checks?.active || checks.silent || !(shown || checks.cardOpen)) return null;
  const { marks, pinned } = checks;
  const flagged = pinned.filter((station) => marks.statuses[station.id]).length;
  const view = READ_VIEW[checks.readStatus];
  const usable = checks.state === 'ready' && !checks.hold;
  const summary = stationSummary({
    registryState: checks.state, hold: checks.hold, readStatus: checks.readStatus, count: pinned.length, flagged,
    inspected: checks.inspectionOnly && inspectionSummary(checks),
  });
  const warn = (checks.hold && checks.state !== 'loading') || view.warn;
  return (
    <section className="tech-visit-card" aria-labelledby={titleId}>
      <h3 id={titleId} className="tech-visit-section-title">{titleOf(checks)}</h3>
      {!checks.map.open && <p className={warn ? 'tech-visit-muted tech-visit-status--warn' : 'tech-lane-value'} role="status">{summary}</p>}
      <LoadAgain checks={checks} locked={locked} />
      {usable && <StationMarks checks={checks} view={view} locked={locked} />}
      <StationMapPart checks={checks} locked={locked} />
    </section>
  );
}
