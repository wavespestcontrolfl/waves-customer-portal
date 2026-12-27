// The bait station or trap map on a visit's Complete service sheet: add, move or retire a
// station, or place one that has no pin. It opens in the page, as the spray tracer
// does (owner 2026-10-22), and saves at once (hooks/useStationMapEdits.js). It draws
// with the full form's own map tool, positions only: a station's status is set on
// its chip.
import React, { Suspense } from 'react';
import { ActionFeedback, Button } from '../ui';
import { lazyPanel } from '../LazyPanel';
import { pinNoun } from '../../lib/station-checks';

const StationMarkingStep = lazyPanel(() => import('../../pages/admin/SchedulePage').then((module) => ({ default: module.StationMarkingStep })));

const isDark = () => document.documentElement.dataset.adminTheme === 'dark';

function RetireQuestion({ noun, station, onAnswer }) {
  return (
    <div role="group" className="tech-station-map-question" aria-label={`Retire ${noun} ${station.number}`}>
      <p className="tech-lane-value">{`Retire ${noun} ${station.number}? Techs will stop checking it.`}</p>
      <div className="tech-station-map-actions">
        <Button aria-label="Keep it" type="button" variant="ghost" className="tech-visit-action" onClick={() => onAnswer(false)}>Keep</Button>
        <Button type="button" className="tech-visit-action" onClick={() => onAnswer(true)}>Retire</Button>
      </div>
    </div>
  );
}

// `inPage`: the map is always on the form, so a swipe over it scrolls the page until a pin is
// picked or being placed, the form's own title stands for the map's, and Save and Cancel show
// once there is something to save.
// `hint`: the one instruction above the map, in place of its own. `savesLater`: finishing the visit saves the map.
export default function StationMapEditor({ map, locked = false, inPage = false, hint, savesLater = false }) {
  const busy = locked || map.saving;
  return (
    <div className={inPage ? 'tech-station-map tech-station-map--page' : 'tech-station-map'}>
      <Suspense fallback={<p className="tech-visit-muted">Loading the map…</p>}>
        <StationMarkingStep
          map={{ available: true, image: map.image }}
          stations={map.stations}
          statuses={{}}
          showStatuses={false}
          program={map.program}
          maxStations={map.cap}
          dark={isDark()}
          hint={hint}
          disabled={busy || !!map.retiring}
          onAddStation={map.add}
          onMoveStation={map.move}
          onSetStatus={() => {}}
          onRemoveStation={map.remove}
        />
      </Suspense>
      {map.error && <ActionFeedback error className="tech-visit-feedback">{map.error}</ActionFeedback>}
      {map.retiring && <RetireQuestion noun={pinNoun(map.program)} station={map.retiring} onAnswer={map.answerRetire} />}
      {!map.retiring && map.open && !savesLater && (
        <div className="tech-station-map-actions">
          <Button type="button" variant="ghost" className="tech-visit-action" disabled={busy} onClick={map.cancel}>Cancel</Button>
          <Button aria-label="Save map" type="button" className="tech-visit-action" loading={map.saving} disabled={busy || !map.canSave} onClick={map.save}>Save</Button>
        </div>
      )}
    </div>
  );
}
