// @vitest-environment jsdom
// The station map on a bait station visit's sheet: add, place, move and retire, saved
// at once (PUT /admin/dispatch/:id/stations), and what the sheet does while it is open
// and after it saves.
import React from 'react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

// The map tool itself is covered by StationMarkingStep.test.jsx.
vi.mock('../../pages/admin/SchedulePage', () => ({
  StationMarkingStep: ({ stations, onAddStation, onMoveStation, onRemoveStation, disabled, showStatuses }) => (
    <div data-testid="map" data-statuses={String(showStatuses)}>
      <button type="button" disabled={disabled} onClick={() => onAddStation({ cx: 0.2, cy: 0.3 })}>tap ground</button>
      {stations.map((s) => (
        <span key={s.key}>
          <span>{`pin ${s.number}${s.stale ? ' unplaced' : ''}`}</span>
          <button type="button" disabled={disabled} onClick={() => onMoveStation(s.key, { cx: 0.7, cy: 0.6 })}>{`move ${s.number}`}</button>
          <button type="button" disabled={disabled} onClick={() => onRemoveStation(s.key)}>{`remove ${s.number}`}</button>
        </span>
      ))}
    </div>
  ),
}));

import { StationMapCard, StationPlanCard, useStationChecks } from './FastCompleteStations';

afterEach(cleanup);

const circle = { type: 'circle', cx: 0.4, cy: 0.5, r: 0.03 };
const row = (n, extra = {}) => ({ id: `st-${n}`, number: n, program: 'rodent', geometryImage: circle, staleMark: false, ...extra });
const mapOf = (stations, extra = {}) => ({
  available: true, stationsLoaded: true, stations, image: { url: 'x.png', center: { lat: 27.4, lng: -82.5 }, zoom: 20, width: 640, height: 340 },
  nextStationNumberByProgram: { rodent: 7 }, stationCap: 80, ...extra,
});
const SERVICE = { id: 'svc-1', typedType: 'rodent_bait_station' };

function Harness({ request, onChecks }) {
  const checks = useStationChecks({ service: SERVICE, request, enabled: true, note: '' });
  onChecks(checks);
  return checks.planned ? <StationPlanCard checks={checks} /> : <StationMapCard checks={checks} />;
}

async function mount(maps, save = async () => ({ ok: true })) {
  let loads = 0;
  const saved = [];
  const request = vi.fn(async (path, options) => {
    if (options?.method === 'PUT') {
      saved.push({ path, body: JSON.parse(options.body) });
      return save();
    }
    loads += 1;
    const next = maps[Math.min(loads, maps.length) - 1];
    if (next instanceof Error) throw next;
    return next;
  });
  const view = { saved, checks: null, loads: () => loads };
  render(<Harness request={request} onChecks={(checks) => { view.checks = checks; }} />);
  await waitFor(() => expect(view.checks.state).not.toBe('loading'));
  return view;
}
const tap = (name) => fireEvent.click(screen.getByRole('button', { name }));
const openMap = async (name = 'Map') => { tap(name); await screen.findByTestId('map'); };

describe('the station map on the sheet', () => {
  test('a property with no stations: add them, save, and the report is no longer held', async () => {
    const view = await mount([mapOf([], { nextStationNumberByProgram: { rodent: 1 } }), mapOf([row(1), row(2)])]);
    expect(view.checks.gate.generate).toMatch(/No stations on the map yet/);
    await openMap();
    tap('tap ground');
    tap('tap ground');
    expect(screen.getByText('pin 1')).toBeTruthy();
    expect(screen.getByText('pin 2')).toBeTruthy();
    tap('Save map');
    await screen.findByText('2 stations on the map');
    expect(view.saved[0].path).toBe('/admin/dispatch/svc-1/stations');
    expect(view.saved[0].body.program).toBe('rodent');
    expect(view.saved[0].body.stations).toHaveLength(2);
    expect(view.saved[0].body.stations[0]).toMatchObject({ shape: { type: 'circle', cx: 0.2, cy: 0.3, ref: { lat: 27.4, lng: -82.5, zoom: 20, width: 640, height: 340 } } });
    expect(view.checks.gate.generate).toBe('');
  });

  test('new stations are numbered after every number the property has used', async () => {
    await mount([mapOf([row(1), row(6)])]);
    await openMap();
    tap('tap ground');
    expect(screen.getByText('pin 7')).toBeTruthy();
    // Removing the first of two leaves the other with the number the save will give it.
    tap('tap ground');
    expect(screen.getByText('pin 8')).toBeTruthy();
    tap('remove 7');
    expect(screen.getByText('pin 7')).toBeTruthy();
    expect(screen.queryByText('pin 8')).toBeNull();
  });

  test('a station with no pin is placed on the map', async () => {
    const view = await mount([mapOf([row(1), row(4, { geometryImage: null, staleMark: true })]), mapOf([row(1), row(4)])]);
    expect(view.checks.gate.generate).toBe('Station 4 has no pin on the map. Edit the map to place it.');
    await openMap();
    expect(screen.getByText('pin 4 unplaced')).toBeTruthy();
    tap('move 4');
    expect(screen.getByText('pin 4')).toBeTruthy();
    tap('Save map');
    await screen.findByText('2 stations on the map');
    expect(view.saved[0].body.stations).toEqual([expect.objectContaining({ id: 'st-4' })]);
    // The same stations: nothing read from the note is thrown away.
    expect(view.checks.rosterEpoch).toBe(0);
  });

  test('the only station on a map can be retired', async () => {
    const view = await mount([mapOf([row(1)]), mapOf([row(1)])]);
    await openMap();
    tap('remove 1');
    tap('Retire');
    tap('Save map');
    await waitFor(() => expect(view.saved).toHaveLength(1));
    expect(view.saved[0].body.stations).toEqual([{ id: 'st-1', retire: true }]);
  });

  test('retiring asks first: Keep it changes nothing, Retire sends only the retire even after a move', async () => {
    const view = await mount([mapOf([row(1), row(2)]), mapOf([row(1)])]);
    await openMap();
    tap('move 2');
    tap('remove 2');
    expect(screen.getByText('Retire station 2? Techs will stop checking it.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Save map' })).toBeNull();
    tap('Keep it');
    expect(screen.getByText('pin 2')).toBeTruthy();
    tap('remove 2');
    tap('Retire');
    expect(screen.queryByText('pin 2')).toBeNull();
    expect(view.saved).toEqual([]);
    tap('Save map');
    await screen.findByText('1 station on the map');
    expect(view.saved[0].body.stations).toEqual([{ id: 'st-2', retire: true }]);
    // What the map showed goes along, so a change made meanwhile is caught.
    expect(view.saved[0].body.seen).toEqual({ ids: ['st-1', 'st-2'], nextNumber: 7 });
    expect(view.checks.rosterEpoch).toBe(1);
  });

  test('a pin placed by mistake goes away without a question, and Cancel saves nothing', async () => {
    const view = await mount([mapOf([row(1)])]);
    await openMap();
    expect(screen.getByRole('button', { name: 'Save map' }).disabled).toBe(true);
    tap('tap ground');
    tap('remove 7');
    expect(screen.queryByText('pin 7')).toBeNull();
    tap('tap ground');
    tap('Cancel');
    expect(screen.queryByTestId('map')).toBeNull();
    await openMap();
    expect(screen.queryByText('pin 7')).toBeNull();
    expect(view.saved).toEqual([]);
  });

  test('while the map is open the report and the completion wait', async () => {
    const view = await mount([mapOf([row(1)])]);
    await openMap();
    expect(view.checks.gate.generate).toBe('Save or cancel the station map first.');
    expect(view.checks.entries()).toEqual([]);
    tap('Cancel');
    expect(view.checks.gate.generate).toBe('');
  });

  test('a save that fails keeps the edits; one refused because the stations changed loads them again', async () => {
    let failure = Object.assign(new Error('No connection'), {});
    const view = await mount([mapOf([row(1)]), mapOf([row(1), row(2)])], async () => { throw failure; });
    await openMap();
    tap('tap ground');
    tap('Save map');
    await screen.findByText('No connection');
    expect(screen.getByText('pin 7')).toBeTruthy();
    failure = Object.assign(new Error('The stations on this property changed'), { code: 'station_roster_changed' });
    tap('Save map');
    await screen.findByText('2 stations on the map');
    expect(screen.getByText('The stations on this property changed')).toBeTruthy();
    expect(screen.queryByTestId('map')).toBeNull();
    expect(view.loads()).toBe(2);
  });

  test('stations that did not load: no map, and Load the stations again', async () => {
    const view = await mount([new Error('down'), mapOf([row(1)])]);
    expect(screen.queryByRole('button', { name: /map/i })).toBeNull();
    tap('Retry');
    await screen.findByText('1 station on the map');
    expect(view.checks.gate.generate).toBe('');
  });
});

describe('an install visit whose stations AI planned', () => {
  const ref = { lat: 27.4, lng: -82.5, zoom: 20, width: 640, height: 340, photo: 'manatee_2026_rgb' };
  const spots = (...xs) => xs.map((cx) => ({ type: 'circle', cx, cy: 0.5, r: 0.035, ref }));
  const planOf = (shapes) => mapOf([], {
    nextStationNumberByProgram: { rodent: 1 }, stationPlan: { program: 'rodent', shapes }, stationPhoto: { photo: 'manatee_2026_rgb', url: 'county.jpg' },
  });

  test('the map is open, nothing holds the visit, and finishing it sends every planned station as new', async () => {
    const view = await mount([planOf(spots(0.3, 0.6))]);
    await screen.findByTestId('map');
    expect(screen.getByRole('status').textContent).toBe('2 planned. Finishing the visit records them as installed.');
    expect(screen.queryByRole('button', { name: 'Save map' })).toBeNull();
    expect(view.checks.gate).toMatchObject({ generate: '', complete: '' });
    expect(view.checks.map.image.url).toBe('county.jpg');
    const entries = view.checks.entries();
    expect(entries.map((entry) => [entry.id, entry.status, entry.shape.cx, entry.shape.ref.photo])).toEqual([[undefined, 'ok', 0.3, 'manatee_2026_rgb'], [undefined, 'ok', 0.6, 'manatee_2026_rgb']]);
    expect(view.checks.counts).toMatchObject({ stations_checked: '2' });
  });

  test('a moved, added and removed pin is saved to the plan with no "retire" question, and holds the visit until saved', async () => {
    const view = await mount([planOf(spots(0.3, 0.6)), planOf(spots(0.7, 0.2))]);
    await screen.findByTestId('map');
    tap('move 1'); tap('tap ground'); tap('remove 2');
    expect(screen.queryByText(/Retire/)).toBeNull();
    expect(view.checks.gate.generate).toMatch(/Save or cancel/);
    tap('Save map');
    await waitFor(() => expect(view.loads()).toBe(2));
    expect(view.saved[0].path).toBe('/admin/dispatch/svc-1/station-plan');
    expect(view.saved[0].body.stations.map((entry) => [entry.id, entry.shape.cx])).toEqual([[undefined, 0.7], [undefined, 0.2]]);
  });

  test('after a planned pin is removed the rest show the numbers the visit will save', async () => {
    await mount([planOf(spots(0.3, 0.6, 0.9))]);
    await screen.findByTestId('map');
    tap('remove 1');
    expect(screen.getAllByRole('button', { name: /^remove / }).map((el) => el.textContent)).toEqual(['remove 1', 'remove 2']);
  });

  test('inspection only or declined: nothing is sent or counted, and nothing says it was installed', async () => {
    const view = await mount([planOf(spots(0.3, 0.6))]);
    for (const outcome of ['inspection_only', 'customer_declined']) {
      act(() => view.checks.setOutcome(outcome));
      expect(view.checks.entries()).toEqual([]);
      expect(view.checks.currentChecks()).toBeNull();
      expect(view.checks.counts.stations_checked).toBe('0');
      expect(view.checks.gate.complete).toBe('');
      expect(screen.getByRole('status').textContent).toBe('No station is recorded as installed.');
    }
  });

  test('a home that has stations ignores a plan', async () => {
    const view = await mount([{ ...planOf(spots(0.3)), stations: [row(1)] }]);
    expect(view.checks.planned).toBe(false);
    expect(view.checks.entries()).toEqual([]);
  });
});
