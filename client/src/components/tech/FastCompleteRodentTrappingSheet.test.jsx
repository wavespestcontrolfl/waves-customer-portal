// @vitest-environment jsdom
// Rodent trapping short form: what it asks for each kind of visit, what holds
// Complete, and the /complete body checked against the server's own rules.
import React from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

vi.mock('../../lib/service-photo-recovery', async (original) => ({
  ...(await original()), getServicePhotos: async () => ({ staged: true, photos: [] }),
}));
vi.mock('../../lib/completion-photo', () => ({
  prepareCompletionPhoto: async (file) => ({ data: `data:image/jpeg;base64,${file.name}`, name: file.name, capturedAt: null }),
}));
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import FastCompleteRodentTrappingSheet from './FastCompleteRodentTrappingSheet';
import { validateTypedFindings } from '../../../../server/services/service-report/activity-indicators.js';

vi.setConfig({ testTimeout: 30000 });
beforeEach(() => { vi.spyOn(window, 'scrollTo').mockImplementation(() => {}); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const VISIT = {
  id: 'svc-r', customerId: 'cust-1', propertyId: 'prop-1', catalogServiceId: 'cat-r', serviceKey: 'rodent_trapping',
  serviceType: 'Rodent Trapping Service', scheduledDate: '2026-12-23', address: { line1: '100 Sample Street' }, status: 'confirmed',
};
const SERVICE = { id: 'svc-r', customerName: 'Pat Sample', serviceType: 'Rodent Trapping Service', address: '100 Sample Street' };

vi.mock('../../pages/admin/SchedulePage', () => ({
  StationMarkingStep: ({ stations, onAddStation, onRemoveStation }) => (
    <div data-testid="map">
      <button type="button" onClick={() => onAddStation({ cx: 0.2, cy: 0.3 })}>tap ground</button>
      {stations.map((trap) => <button key={trap.key} type="button" onClick={() => onRemoveStation(trap.key)}>{`remove ${trap.number}`}</button>)}
    </div>
  ),
}));
const pin = (number) => ({ id: `t${number}`, number, program: 'trapping', geometryImage: { type: 'circle', cx: 0.4, cy: 0.5, r: 0.03 } });
const mapWith = (...numbers) => ({
  available: true, stationsLoaded: true, stations: numbers.map(pin), nextStationNumberByProgram: { trapping: Math.max(0, ...numbers) + 1 },
  image: { url: 'map.png', width: 640, height: 340, center: { lat: 27.4, lng: -82.5 }, zoom: 20 },
});

// `maps`: what each load of the property's map answers, the last one again after that.
async function open({ serviceKey = 'rodent_trapping', trapsOut = false, maps = null, films = false } = {}) {
  const calls = [];
  const request = vi.fn(async (path, options) => {
    calls.push({ path, options });
    if (path.endsWith('/rodent-trapping/fast-context')) return { enabled: true, eligible: true, reason: null, service: { ...VISIT, serviceKey }, trapsOut, wrapUp: false };
    if (path.endsWith('/property-map') && maps) {
      const map = maps.length > 1 ? maps.shift() : maps[0];
      if (map instanceof Error) throw map;
      return map;
    }
    if (path.endsWith('/property-map')) return { available: true, stations: [] };
    if (path.endsWith('/complete')) return { success: true };
    if (films && path.includes('/visit-captures/')) return { enabled: true };
    if (films && path.includes('/social-videos/')) return { clip: null };
    return {};
  });
  render(<FastCompleteRodentTrappingSheet service={SERVICE} request={request} operatorId="tech-1" onClose={vi.fn()} onCompleted={vi.fn()} onFullForm={vi.fn()} />);
  await waitFor(() => expect(screen.queryByText('Loading…')).toBeNull());
  await waitFor(() => expect(screen.queryByText(/Checking for an unfinished/)).toBeNull());
  await waitFor(() => expect(screen.queryByText('Loading the traps…')).toBeNull());
  return {
    saved: () => JSON.parse(calls.findLast((call) => call.path.endsWith('/stations')).options.body),
    body: () => JSON.parse(calls.findLast((call) => call.path.endsWith('/complete')).options.body),
  };
}
const tap = (name) => fireEvent.click(screen.getByRole('button', { name }));
const type = (label, value) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const note = (value) => fireEvent.change(screen.getByPlaceholderText('What did you find?'), { target: { value } });
const footer = () => document.querySelector('.tech-visit-complete');
const page = () => document.querySelector('.tech-visit-form-area').textContent;
async function addPhoto(label) {
  fireEvent.change(screen.getByLabelText(`${label} photo file`), { target: { files: [new File(['x'], `${label}.jpg`, { type: 'image/jpeg' })] } });
  await screen.findByRole('button', { name: `Retake ${label} photo` });
}
const finish = async () => { fireEvent.click(footer()); await screen.findByText('Service complete'); };
const accepted = (values) => validateTypedFindings({ type: 'rodent_trapping', values, expectedType: 'rodent_trapping', enforceRequired: true });

const NO_MAP = [new Error('network')];
const values = (sent) => sent.structuredFindings.values;

describe('rodent trapping short form', () => {
  test('a first visit asks only for the traps, and the record is one the server accepts', async () => {
    const { body } = await open({ maps: NO_MAP });
    for (const gone of ['Traps', 'Which rodent?', 'How active?']) expect(screen.queryByRole('heading', { name: gone })).toBeNull();
    for (const gone of ['Customer declined', 'Add Anything else photo']) expect(screen.queryByRole('button', { name: gone })).toBeNull();
    expect(page()).toContain('Signs or way in');
    note('Roof rat droppings in the attic. Reset the garage door. Set traps in the attic. Recommend sealing the roof gap.');
    expect(footer().disabled).toBe(true);
    expect(page()).toContain('How many traps did you set?');
    type('Traps set', '0');
    expect(footer().disabled).toBe(true);
    type('Traps set', '8 traps');
    // Photos are optional (owner 2026-12-24).
    expect(footer().disabled).toBe(false);
    expect(screen.queryByText(/take the photos/)).toBeNull();
    await addPhoto('Traps');
    await finish();

    const sent = body();
    expect(sent.structuredFindings).toEqual({ type: 'rodent_trapping', quoted: ['trap_activity_locations', 'recommendations'], values: {
      species: 'Roof rat', evidence_observed: 'Droppings', trap_visit_type: 'Initial setup', traps_checked: '8',
      trap_activity_locations: 'Roof rat droppings in the attic. Set traps in the attic.',
    } });
    expect(accepted(values(sent))).toEqual({ ok: true, errors: [], missing: [] });
    expect(sent).toMatchObject({ visitOutcome: 'completed', requestReview: true, recommendations: ['Recommend sealing the roof gap.'], products: [] });
    expect(sent).not.toHaveProperty('activityScore');
    expect(sent).not.toHaveProperty('termiteStations');
    expect(sent.completionPhotos.map((photo) => photo.caption)).toEqual(['Traps']);
  });

  test.each([
    ['booked as a check', { serviceKey: 'rodent_trapping_followup' }],
    ['after a visit that left traps out', { trapsOut: true }],
  ])('a visit %s is a check; a missing count is a reminder, not a hold', async (_when, setup) => {
    const { body } = await open({ ...setup, maps: NO_MAP });
    note('Reset the attic traps.');
    expect(page()).toContain('No trap count yet.');
    expect(footer().disabled).toBe(false);
    type('Traps checked', '8');
    type('Caught', '2');
    await finish();
    expect(values(body())).toEqual({ species: 'Unknown', trap_visit_type: 'Follow-up check', traps_checked: '8', captures: '2', trap_actions: 'Traps reset' });
    expect(accepted(values(body()))).toEqual({ ok: true, errors: [], missing: [] });
  });
});

describe('the trap map on the form', () => {
  const trapCard = () => within(screen.getByRole('region', { name: 'Trap map' }));

  test('the map is there without a tap; traps placed on a first visit are saved, counted and sent as set', async () => {
    const { body, saved } = await open({ maps: [mapWith(), mapWith(1, 2)] });
    await screen.findByTestId('map');
    expect(screen.queryByRole('button', { name: 'Map' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Save map' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Close' }).disabled).toBe(false);
    expect(page()).toContain('Add the traps to the map, or enter how many you set.');
    tap('tap ground');
    tap('tap ground');
    expect(screen.getByRole('button', { name: 'Close' }).disabled).toBe(true);
    expect(page()).toContain('Save or cancel the trap map first.');
    tap('Save map');
    await trapCard().findByText('2 traps on the map');
    expect(saved()).toMatchObject({ program: 'trapping', seen: { ids: [], nextNumber: 1 } });
    // The traps this visit placed do not turn it into a check.
    expect(screen.queryByLabelText('Traps set')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Trap 1' })).toBeNull();
    await finish();
    expect(values(body())).toMatchObject({ trap_visit_type: 'Initial setup', traps_checked: '2' });
    expect(body().termiteStations).toEqual([{ id: 't1', status: 'ok' }, { id: 't2', status: 'ok' }]);
  });

  test('traps on the map make it a check, counted from the map; No access is not counted', async () => {
    const { body } = await open({ maps: [mapWith(1, 2, 3)] });
    tap('Trap 1');
    tap('Trap 3'); tap('Trap 3: Capture'); tap('Trap 3: Serviced');
    expect(screen.queryByLabelText('Traps checked')).toBeNull();
    note('Removed all the traps.');
    await finish();
    expect(body().termiteStations).toEqual([{ id: 't1', status: 'activity', touched: true }, { id: 't2', status: 'ok' }, { id: 't3', status: 'inaccessible', touched: true }]);
    expect(values(body())).toEqual({ species: 'Unknown', trap_visit_type: 'Follow-up check', traps_checked: '2', trap_actions: 'All traps removed (final check)' });
    expect(accepted(values(body()))).toEqual({ ok: true, errors: [], missing: [] });
  });

  test.each([['none yet', []], ['two already out', [1, 2]]])('one Clip button: traps on the map, %s', async (_label, out) => {
    await open({ maps: [mapWith(...out)], films: true });
    await screen.findByRole('button', { name: 'Clip' });
    expect(screen.getAllByRole('button', { name: 'Clip' })).toHaveLength(1);
  });

  test('retiring a trap asks first, and Cancel puts the map back', async () => {
    const { saved } = await open({ maps: [mapWith(1, 2), mapWith(1)] });
    await screen.findByTestId('map');
    tap('remove 2');
    expect(page()).toContain('Retire trap 2? Techs will stop checking it.');
    tap('Retire');
    tap('Cancel');
    expect(trapCard().getByText('2 traps on the map')).toBeTruthy();
    tap('remove 2');
    tap('Retire');
    tap('Save map');
    await trapCard().findByText('1 trap on the map');
    expect(saved().stations).toEqual([{ id: 't2', retire: true }]);
  });
});

describe('Victor traps and inventory', () => {
  const minus = () => tap('One less trap');

  test('on a check, minus three puts three back; plus takes them off; a zero sends nothing', async () => {
    const { body } = await open({ maps: [mapWith(1, 2, 3)] });
    minus(); minus(); minus();
    expect(screen.getByLabelText('Victor traps').value).toBe('-3');
    expect(page()).toContain('3 back in inventory');
    await finish();
    expect(body().trapsUsed).toBe(-3);
    expect(values(body())).toMatchObject({ trap_visit_type: 'Follow-up check', traps_checked: '3' });

    cleanup();
    const second = await open({ serviceKey: 'rodent_trapping_followup', maps: NO_MAP });
    tap('One more trap'); tap('One more trap');
    expect(page()).toContain('2 off inventory');
    minus(); minus();
    await finish();
    expect(second.body()).not.toHaveProperty('trapsUsed');
  });

  test('a minus on what looked like a setup makes it a check', async () => {
    const { body } = await open({ maps: NO_MAP });
    type('Traps set', '-3');
    expect(screen.getByLabelText('Victor traps').value).toBe('-3');
    await finish();
    expect(body().trapsUsed).toBe(-3);
    expect(values(body())).toEqual({ species: 'Unknown', trap_visit_type: 'Follow-up check' });
  });

  test('a setup sends its count on the record only, and an inspection only has no box', async () => {
    const { body } = await open({ maps: NO_MAP });
    type('Traps set', '8');
    tap('Inspection only');
    expect(screen.queryByRole('button', { name: 'One less trap' })).toBeNull();
    tap('Completed');
    await finish();
    expect(body()).not.toHaveProperty('trapsUsed');
    expect(values(body())).toMatchObject({ trap_visit_type: 'Initial setup', traps_checked: '8' });
  });
});

test('Inspection only needs no photo, sets no traps, and sends just the traps tapped', async () => {
  const { body } = await open({ maps: [mapWith(1, 2, 3)] });
  tap('Inspection only');
  expect(page()).toContain('0 of 3 traps checked');
  tap('Trap 2');
  expect(page()).toContain('1 of 3 traps checked');
  await finish();
  expect(body()).toMatchObject({ visitOutcome: 'inspection_only', termiteStations: [{ id: 't2', status: 'ok', touched: true }] });
  expect(values(body())).toEqual({ species: 'Unknown', trap_visit_type: 'Follow-up check', traps_checked: '1' });
});

test('Inspection only on a first visit is not a setup', async () => {
  const { body } = await open({ maps: [mapWith()] });
  tap('Inspection only');
  await finish();
  expect(values(body())).toEqual({ species: 'Unknown', trap_visit_type: 'Follow-up check' });
  expect(accepted(values(body()))).toEqual({ ok: true, errors: [], missing: [] });
});
