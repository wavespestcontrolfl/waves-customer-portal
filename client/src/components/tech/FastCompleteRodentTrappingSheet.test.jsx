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
async function open({ serviceKey = 'rodent_trapping', traps = 0, maps = null } = {}) {
  const calls = [];
  const request = vi.fn(async (path, options) => {
    calls.push({ path, options });
    if (path.endsWith('/rodent-trapping/fast-context')) return { enabled: true, eligible: true, reason: null, service: { ...VISIT, serviceKey }, wrapUp: false };
    if (path.endsWith('/property-map') && maps) {
      const map = maps.length > 1 ? maps.shift() : maps[0];
      if (map instanceof Error) throw map;
      return map;
    }
    if (path.endsWith('/property-map')) return { available: true, stations: Array.from({ length: traps }, (_, i) => ({ id: `t${i}`, number: i + 1, program: 'trapping' })) };
    if (path.endsWith('/complete')) return { success: true };
    return {};
  });
  render(<FastCompleteRodentTrappingSheet service={SERVICE} request={request} operatorId="tech-1" onClose={vi.fn()} onCompleted={vi.fn()} onFullForm={vi.fn()} />);
  await waitFor(() => expect(screen.queryByText('Loading…')).toBeNull());
  await waitFor(() => expect(screen.queryByText(/Checking for an unfinished/)).toBeNull());
  return {
    saved: () => JSON.parse(calls.findLast((call) => call.path.endsWith('/stations')).options.body),
    body: () => JSON.parse(calls.findLast((call) => call.path.endsWith('/complete')).options.body),
  };
}
const tap = (name) => fireEvent.click(screen.getByRole('button', { name }));
const choice = (question, name) => within(screen.getByRole('heading', { name: question }).closest('section')).getByRole('button', { name });
const answer = (question, name) => fireEvent.click(choice(question, name));
const type = (label, value) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const note = (value) => fireEvent.change(screen.getByPlaceholderText(/Where the traps are/), { target: { value } });
const footer = () => document.querySelector('.tech-visit-complete');
const page = () => document.querySelector('.tech-visit-form-area').textContent;
async function addPhoto(label) {
  fireEvent.change(screen.getByLabelText(`${label} photo file`), { target: { files: [new File(['x'], `${label}.jpg`, { type: 'image/jpeg' })] } });
  await screen.findByRole('button', { name: `Retake ${label} photo` });
}
const finish = async () => { fireEvent.click(footer()); await screen.findByText('Rodent trapping complete'); };
const accepted = (values) => validateTypedFindings({ type: 'rodent_trapping', values, expectedType: 'rodent_trapping', enforceRequired: true });

describe('rodent trapping short form', () => {
  test('setting traps: each question holds in turn, and the record is one the server accepts', async () => {
    const { body } = await open();
    const holds = (text) => { expect(footer().disabled).toBe(true); expect(page()).toContain(text); };
    note('Droppings in the attic. Reset the garage door. Set traps in the attic. Recommend sealing the roof gap.');
    holds('Were you setting, checking or taking out traps?');
    answer('Traps', 'Setting traps');
    holds('How many traps did you set?');
    type('Traps set', '0');
    holds('How many traps did you set?');
    type('Traps set', '8 traps');
    holds('Which rodent is it?');
    answer('Which rodent?', 'Roof rat');
    holds('How active is it?');
    answer('How active?', 'Medium');
    expect(screen.queryByRole('button', { name: 'Traps reset' })).toBeNull(); // not work a setup can record
    expect(footer().textContent).toBe('Add the 2 required photos');
    await addPhoto('Traps');
    await addPhoto('Signs or way in');
    await finish();

    const sent = body();
    expect(sent.structuredFindings).toEqual({ type: 'rodent_trapping', quoted: ['trap_activity_locations', 'recommendations'], values: {
      species: 'Roof rat', evidence_observed: 'Droppings', trap_visit_type: 'Initial setup', traps_checked: '8',
      trap_activity_locations: 'Droppings in the attic. Set traps in the attic.',
    } });
    expect(accepted(sent.structuredFindings.values)).toEqual({ ok: true, errors: [], missing: [] });
    expect(sent).toMatchObject({ activityScore: 3, recommendations: ['Recommend sealing the roof gap.'], products: [] });
    expect(sent.completionPhotos.map((photo) => photo.caption)).toEqual(['Traps', 'What we found']);
    expect(sent).not.toHaveProperty('termiteStations');
  });

  test('a booked check opens as one; None beside a catch and a missing count are reminders, not holds', async () => {
    const { body } = await open({ serviceKey: 'rodent_trapping_followup' });
    expect(choice('Traps', 'Checking traps').getAttribute('aria-pressed')).toBe('true');
    note('Reset the attic traps.');
    answer('Which rodent?', 'More than one');
    answer('How active?', 'None');
    tap('Can’t take the photos?');
    expect(page()).toContain('No trap count yet.');
    type('Traps checked', '8');
    type('Caught', '2');
    expect(page()).toContain('You caught 2, but activity says None.');
    expect(footer().disabled).toBe(false);
    await finish();
    const { activityScore, structuredFindings: { values } } = body();
    expect(activityScore).toBe(0);
    expect(values).toEqual({ species: 'Mixed', trap_visit_type: 'Follow-up check', traps_checked: '8', captures: '2', trap_actions: 'Traps reset' });
    expect(accepted(values)).toEqual({ ok: true, errors: [], missing: [] });
  });

  test('taking traps out warns when some on the map are left, and does not say all came out', async () => {
    const { body } = await open({ traps: 8 });
    await waitFor(() => expect(choice('Traps', 'Checking traps').getAttribute('aria-pressed')).toBe('true'));
    answer('Traps', 'Taking traps out');
    answer('Which rodent?', 'Not sure');
    answer('How active?', 'None');
    tap('Can’t take the photos?');
    type('Traps taken out', '0');
    expect(footer().disabled).toBe(true);
    type('Traps taken out', '6');
    expect(page()).toContain('Removed 6 of 8 traps');
    expect(footer().disabled).toBe(false);
    type('Traps taken out', '8');
    expect(page()).not.toContain('of 8 traps');
    await finish();
    const { values } = body().structuredFindings;
    expect(values).toEqual({ species: 'Unknown', trap_visit_type: 'Follow-up check', traps_removed: '8', trap_actions: 'All traps removed (final check)' });
    expect(accepted(values)).toEqual({ ok: true, errors: [], missing: [] });
  });
});

describe('the trap map on the form', () => {
  const trapCard = () => within(screen.getByRole('region', { name: 'Trap map' }));
  const rest = () => { answer('Which rodent?', 'Roof rat'); answer('How active?', 'Low'); tap('Can’t take the photos?'); };
  const value = (label) => screen.getByLabelText(label).value;

  test('traps placed on a first visit are saved, counted as set, and sent as set', async () => {
    const { body, saved } = await open({ maps: [mapWith(), mapWith(1, 2)] });
    await trapCard().findByText('No traps on the map');
    tap('Map');
    await screen.findByTestId('map');
    expect(screen.getByRole('button', { name: 'Close' }).disabled).toBe(true);
    expect(page()).toContain('Save or cancel the trap map first.');
    tap('tap ground');
    tap('tap ground');
    tap('Save map');
    await trapCard().findByText('2 traps on the map');
    expect(saved()).toMatchObject({ program: 'trapping', seen: { ids: [], nextNumber: 1 } });
    // The traps this visit placed do not turn it into a check.
    expect(choice('Traps', 'Checking traps').getAttribute('aria-pressed')).toBe('false');
    answer('Traps', 'Setting traps');
    expect(value('Traps set')).toBe('2');
    expect(screen.queryByRole('button', { name: 'Trap 1' })).toBeNull();
    rest();
    await finish();
    expect(body().structuredFindings.values).toMatchObject({ trap_visit_type: 'Initial setup', traps_checked: '2' });
    expect(body().termiteStations).toEqual([{ id: 't1', status: 'ok' }, { id: 't2', status: 'ok' }]);
  });

  test('a check marks the trap with the catch; No access is not counted; Caught 0 beside a capture holds', async () => {
    const { body } = await open({ maps: [mapWith(1, 2, 3)] });
    await waitFor(() => expect(value('Traps checked')).toBe('3'));
    tap('Trap 1');
    tap('Trap 3'); tap('Trap 3: Capture'); tap('Trap 3: Serviced');
    expect(value('Traps checked')).toBe('2');
    type('Caught', '0');
    expect(page()).toContain('A trap is marked Capture, but Caught says 0.');
    expect(footer().disabled).toBe(true);
    type('Caught', '1');
    rest();
    await finish();
    expect(body().termiteStations).toEqual([{ id: 't1', status: 'activity', touched: true }, { id: 't2', status: 'ok' }, { id: 't3', status: 'inaccessible', touched: true }]);
    expect(body().structuredFindings.values).toMatchObject({ traps_checked: '2', captures: '1' });
  });

  test('a typed count that is not the map’s says nothing of the traps the tech did not tap', async () => {
    const { body } = await open({ maps: [mapWith(1, 2, 3)] });
    await waitFor(() => expect(value('Traps checked')).toBe('3'));
    tap('Trap 1');
    type('Traps checked', '2');
    rest();
    await finish();
    expect(body().structuredFindings.values.traps_checked).toBe('2');
    expect(body().termiteStations).toEqual([{ id: 't1', status: 'activity', touched: true }]);
  });

  test('retiring a trap asks first, and traps taken off the map today still count as left out', async () => {
    const { saved } = await open({ maps: [mapWith(1, 2), mapWith(1)] });
    await trapCard().findByText('2 traps on the map');
    tap('Map');
    await screen.findByTestId('map');
    tap('remove 2');
    expect(page()).toContain('Retire trap 2? Techs will stop checking it.');
    tap('Retire');
    tap('Save map');
    await trapCard().findByText('1 trap on the map');
    expect(saved().stations).toEqual([{ id: 't2', retire: true }]);
    answer('Traps', 'Taking traps out');
    rest();
    type('Traps taken out', '1');
    expect(page()).toContain('Removed 1 of 2 traps');
  });

  test('a map that did not load never holds the visit', async () => {
    const { body } = await open({ serviceKey: 'rodent_trapping_followup', maps: [new Error('network')] });
    await trapCard().findByText('Couldn’t load the trap map. You can complete without it.');
    type('Traps checked', '4');
    rest();
    await finish();
    expect(body().structuredFindings.values.traps_checked).toBe('4');
    expect(body()).not.toHaveProperty('termiteStations');
  });
});

describe('how a trapping visit ended', () => {
  test('Inspection only counts and sends just the traps tapped, and says nothing about billing', async () => {
    const { body } = await open({ maps: [mapWith(1, 2, 3)] });
    await waitFor(() => expect(choice('Traps', 'Checking traps').getAttribute('aria-pressed')).toBe('true'));
    answer('Visit', 'Inspection only');
    expect(page()).toContain('0 of 3 traps checked');
    expect(page()).not.toContain('won’t be billed');
    tap('Trap 2');
    expect(page()).toContain('1 of 3 traps checked');
    expect(screen.queryByLabelText('Traps checked')).toBeNull();
    answer('Which rodent?', 'Not sure');
    answer('How active?', 'None');
    tap('Can’t take the photos?');
    await finish();
    expect(body()).toMatchObject({ visitOutcome: 'inspection_only', requestReview: true, termiteStations: [{ id: 't2', status: 'ok', touched: true }] });
    expect(body().structuredFindings.values).toEqual({ species: 'Unknown', trap_visit_type: 'Follow-up check', traps_checked: '1' });
  });

  test('Customer declined asks nothing about the traps or photos, claims no trap work, and asks for no review', async () => {
    const { body } = await open({ maps: [mapWith(1, 2)] });
    await waitFor(() => expect(choice('Traps', 'Checking traps').getAttribute('aria-pressed')).toBe('true'));
    tap('Trap 1');
    note('Reset the traps.');
    answer('Visit', 'Customer declined');
    expect(screen.queryByRole('heading', { name: 'Traps' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Traps reset' })).toBeNull();
    answer('Which rodent?', 'Not sure');
    answer('How active?', 'None');
    await finish();
    expect(body()).toMatchObject({ visitOutcome: 'customer_declined', requestReview: false, reviewSuppression: 'customer_declined' });
    expect(body()).not.toHaveProperty('termiteStations');
    const { values } = body().structuredFindings;
    expect(values).toEqual({ species: 'Unknown', trap_visit_type: 'Follow-up check' });
    expect(accepted(values)).toEqual({ ok: true, errors: [], missing: [] });
  });
});
