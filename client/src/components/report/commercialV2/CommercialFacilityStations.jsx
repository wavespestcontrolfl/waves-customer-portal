import { useState } from 'react';
import { COLORS, FONTS } from '../../../theme-brand';
import { StationMapCard } from '../../StationMapCard';

const ACTIVITY_NOTE_BY_PROGRAM = {
  trapping: 'Activity (capture) logged at this station during this visit.',
  termite: 'Termite activity logged at this station during this visit.',
  rodent: 'Bait consumption or activity logged at this station during this visit.',
};

const STATION_DEFAULT_NOTES = {
  activity: 'Activity logged at this station during this visit.',
  inaccessible: 'Station was obstructed or inaccessible during this visit.',
  not_checked: 'No station check was recorded on this visit.',
  serviced: 'Station inspected and serviced during this visit.',
  setup: 'Trap placed during this visit; scheduled for inspection on follow-up.',
  ok: 'Intact and clear with no activity observed on this visit.',
};

function defaultNoteForStation(station, program) {
  if (!station) return null;
  if (station.notes) return station.notes;
  if (station.status === 'activity') {
    return ACTIVITY_NOTE_BY_PROGRAM[program] || STATION_DEFAULT_NOTES.activity;
  }
  if (station.status === 'setup' && program !== 'trapping') return 'Bait station installed during this visit; it is checked on follow-up visits.';
  return STATION_DEFAULT_NOTES[station.status] || STATION_DEFAULT_NOTES.not_checked;
}

function hasRenderableStationMap(stationMap) {
  return Boolean(
    stationMap?.available
    && Array.isArray(stationMap.stations)
    && stationMap.stations.length > 0
    && stationMap.image?.url,
  );
}

export default function CommercialFacilityStations({ facilityStations, stationMap = null }) {
  const stations = Array.isArray(facilityStations?.stations) ? facilityStations.stations : [];
  const [selectedId, setSelectedId] = useState(stations[0]?.id || null);
  const showMap = hasRenderableStationMap(stationMap);

  if (!stations.length && !showMap) return null;

  const activeStation = stations.find((s) => s.id === selectedId) || stations[0] || null;
  const activeDetail = defaultNoteForStation(activeStation, facilityStations?.program || stationMap?.program);

  return (
    <section
      data-glass="card"
      className="cp-card"
      data-section="commercial-facility-stations"
      id="facility-stations"
      style={{ fontFamily: FONTS.body }}
    >
      <div className="cp-eyebrow">Facility Monitoring (Exceptions First)</div>
      <h3 style={{ fontSize: 20, fontWeight: 700, color: COLORS.glassNavy, margin: '0 0 6px', fontFamily: FONTS.heading }}>
        Facility Bait &amp; Monitoring Stations
      </h3>
      {facilityStations?.summaryLine && (
        <p className="cp-sub">{facilityStations.summaryLine}</p>
      )}

      {stations.length > 0 && (
        <>
          <div className="cp-chip-row" role="group" aria-label="Facility monitoring stations">
            {stations.map((station) => {
              const selected = activeStation?.id === station.id;
              return (
                <button
                  key={station.id}
                  type="button"
                  className={`cp-chip${selected ? ' cp-chip--active' : ''}`}
                  aria-pressed={selected}
                  onClick={() => setSelectedId(station.id)}
                >
                  {`${station.code} · ${station.statusLabel}`}
                </button>
              );
            })}
          </div>
          {activeStation && (
            <div className="cp-detail-box">
              <strong>{`${activeStation.code} (${activeStation.label}): `}</strong>
              <span>{activeDetail}</span>
            </div>
          )}
        </>
      )}

      {showMap && (
        <div style={{ marginTop: 14 }}>
          <StationMapCard
            stationMap={stationMap}
            variant="report"
            trapPins={stationMap?.program === 'trapping'}
            hideTitle
          />
        </div>
      )}
    </section>
  );
}
