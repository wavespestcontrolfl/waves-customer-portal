// @vitest-environment jsdom
// The same stop's rodent trapping visit as a page of a stop's Complete service sheet, and leading one with no pest visit: when it
// counts as done, and that an unsaved trap map is saved, or holds the button, before anything is sent.
import React from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

vi.mock('./TechTreatmentZoneModal', () => ({ default: () => null }));
vi.mock('./TechServicePhotosModal', () => ({ default: () => null }));
vi.mock('./FastCompleteLawnStopPage', () => ({
  LawnStopPage: ({ onPart, bodyRef }) => {
    bodyRef.current = () => ({ products: [{ productId: 'celsius' }] });
    return <button type="button" onClick={() => onPart({ touched: true, missing: 'Confirm photos', action: { label: 'Confirm photos', disabled: false, onAction: () => onPart({ touched: true, missing: '', action: null }) } })}>Lawn photos</button>;
  },
}));
vi.mock('../../pages/admin/SchedulePage', () => ({
  StationMarkingStep: ({ stations, onAddStation, onRemoveStation, onMoveStation }) => (
    <div>
      <button type="button" onClick={() => onAddStation({ cx: 0.2, cy: 0.3 })}>tap ground</button>
      {stations.map((pin) => (
        <React.Fragment key={pin.key}>
          <button type="button" onClick={() => onRemoveStation(pin.key)}>{`remove ${pin.number}`}</button>
          <button type="button" onClick={() => onMoveStation(pin.key, { cx: 0.7, cy: 0.7 })}>{`move ${pin.number}`}</button>
        </React.Fragment>
      ))}
    </div>
  ),
}));

import { sprayBothTanks } from './productLinesTestKit';
import FastCompleteSheet from './FastCompleteSheet';
import FastCompleteRodentTrappingSheet from './FastCompleteRodentTrappingSheet';

vi.setConfig({ testTimeout: 30000 });
beforeEach(() => { globalThis.indexedDB = new IDBFactory(); localStorage.clear(); vi.spyOn(window, 'scrollTo').mockImplementation(() => {}); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const SLOW = { timeout: 5000 };
const STOP = { customerName: 'Pat Sample', customerId: 'cust-1', propertyId: 'prop-1', scheduledDate: '2026-12-24', address: { line1: '100 Sample Street' }, status: 'confirmed' };
const sheetOf = (fields) => ({ customerName: 'Pat Sample', address: '100 Sample Street', ...fields });
const TRAPPING = sheetOf({ id: 'svc-trap', serviceType: 'Rodent Trapping Service', typedType: 'rodent_trapping' });
const LAWN = sheetOf({ id: 'svc-lawn', serviceType: 'Every 6 Weeks Lawn Care', typedType: 'lawn' });
const BAIT = sheetOf({
  id: 'svc-bait', serviceType: 'Rodent Bait Stations', reportFlow: true, typedFlow: true, typedType: 'rodent_bait_station', stationsFlow: true, traceEligible: false,
  typedSchema: { type: 'rodent_bait_station', label: 'Rodent Bait Station Check', fields: [{ key: 'stations_checked', label: 'Stations checked', type: 'count', required: true }] },
});
const PEST = sheetOf({ id: 'svc-pest', serviceType: 'Quarterly Pest Control', reportFlow: true, traceEligible: true, lat: 27.4, lng: -82.5, alsoFinish: [TRAPPING] });
const LEADS = { ...TRAPPING, alsoFinish: [LAWN] };
const PRODUCTS = [{ id: 'taurus', name: 'Navigator SC', category: 'Insecticide', default_rate: '0.2-0.8', default_unit: 'fl_oz/gal' }, { id: 'contrac', name: 'Contrac Blox', category: 'rodenticide', default_unit: 'oz' }];
const pin = (program) => (number) => ({ id: `${program[0]}${number}`, number, program, geometryImage: { type: 'circle', cx: 0.4, cy: 0.5, r: 0.03 } });
const mapOf = (program, numbers) => ({
  available: true, stationsLoaded: true, stations: numbers.map(pin(program)), nextStationNumberByProgram: { [program]: Math.max(0, ...numbers) + 1 },
  image: { url: 'map.png', width: 640, height: 340, center: { lat: 27.4, lng: -82.5 }, zoom: 20 },
});
const next = (list) => (list.length > 1 ? list.shift() : list[0]);

// `maps`: the traps each load of the map answers. `saves`: what each save of it answers. `films`: GATE_VISIT_CAPTURE.
function makeRequest({ maps = [[1, 2]], saves = [{ success: true }], films = true } = {}) {
  const replies = [
    ['svc-pest/pest-recap/context', () => ({ ok: true, eligible: true, taurusYearly: { count: 0, high: 0, low: 0, eligible: true, eligibleHigh: true, year: 2026 }, reportFlow: true, products: PRODUCTS, service: { ...STOP, id: 'svc-pest', catalogServiceId: 'cat-1', serviceType: 'Quarterly Pest Control', serviceKey: 'pest_general_quarterly' } })],
    ['svc-bait/pest-recap/context', () => ({ ok: true, eligible: false, lane: null, typedType: 'rodent_bait_station', products: PRODUCTS, service: { ...STOP, id: 'svc-bait', catalogServiceId: 'cat-2', serviceType: 'Rodent Bait Stations', serviceKey: 'rodent_bait_quarterly' } })],
    ['/rodent-trapping/fast-context', () => ({ enabled: true, eligible: true, reason: null, trapsOut: false, wrapUp: false, service: { ...STOP, id: 'svc-trap', catalogServiceId: 'cat-r', serviceKey: 'rodent_trapping', serviceType: 'Rodent Trapping Service' } })],
    ['svc-trap/property-map', () => { const map = next(maps); if (map instanceof Error) throw map; return mapOf('trapping', map); }],
    ['svc-bait/property-map', () => mapOf('rodent', [1, 2])],
    ['svc-trap/stations', () => { const saved = next(saves); if (saved instanceof Error) throw saved; return saved; }],
    ['/visit-captures/visits/svc-trap', () => ({ enabled: films })],
    ['/tech-rating-allowed', () => ({ allowed: true, firstVisit: false })],
    ['/treatment-zone', () => ({ enabled: true, treatmentZone: null })],
    ['/photos', () => ({ photos: [] })],
    ['/admin/schedule/generate-report', () => ({ report: 'WHAT WE FOUND\nGhost ants.\n\nWHAT WE DID AND WHY\nWe treated around the outside.' })],
    ['svc-pest/voice-facts', () => ({ available: true, status: 'read', areas: ['Outside'], pests: ['ghost ants'], spray: 'perimeter' })],
    ['/complete', () => ({ success: true })],
  ];
  const calls = [];
  const request = vi.fn(async (path, options) => {
    calls.push({ path, body: options?.body ? JSON.parse(options.body) : null });
    const hit = replies.find(([suffix]) => path.split('?')[0].endsWith(suffix));
    return hit ? hit[1]() : {};
  });
  const ending = (suffix) => calls.filter(({ path }) => path.endsWith(suffix));
  return Object.assign(request, {
    sent: () => ending('/complete').map(({ path }) => path.split('/')[3]),
    body: (id) => ending(`${id}/complete`)[0]?.body,
    mapSaves: () => ending('svc-trap/stations').map(({ body }) => body),
    order: () => calls.map(({ path }) => path).filter((path) => /\/(?:stations|complete)$/.test(path)),
  });
}

const button = (name) => screen.getByRole('button', { name });
const press = async (name) => {
  await waitFor(() => expect(button(name).disabled).toBe(false), SLOW);
  fireEvent.click(button(name));
};
const openPage = (name) => fireEvent.click(screen.getByRole('tab', { name }));
const openTab = () => screen.getByRole('tab', { selected: true }).textContent;
const note = (value) => fireEvent.change(screen.getByLabelText('Tell me about the visit'), { target: { value } });
const trapPage = () => within(document.querySelector('[role="group"][aria-label="Trapping"]'));
const mapReady = () => screen.findByRole('button', { name: 'tap ground' }, SLOW);

async function openPest(request, props = {}) {
  const view = render(<FastCompleteSheet service={PEST} request={request} operatorId="tech-a" onClose={() => {}} onCompleted={() => {}} {...props} />);
  await screen.findByRole('button', { name: 'Next' }, SLOW);
  sprayBothTanks();
  note('Ghost ants by the kitchen, sprayed around the outside.');
  return view;
}
async function openTraps() {
  openPage('Trapping');
  await mapReady();
}
const finish = async () => {
  await press('Done');
  await screen.findByText('Report the customer will see', {}, SLOW);
  await press('Send and finish');
};
const sends = (request, ids) => waitFor(() => expect(request.sent()).toEqual(ids), SLOW);

describe('the trapping page beside a pest visit', () => {
  test('opened and left alone, it stays open', async () => {
    const request = makeRequest();
    await openPest(request);
    await openTraps();
    await finish();
    await waitFor(() => expect(request.sent()).toContain('svc-pest'), SLOW);
    await screen.findByText('Rodent Trapping Service is still open.', {}, SLOW);
    expect(request.sent()).toEqual(['svc-pest']);
  });

  test('a marked trap finishes it, sent after the pest visit on its own record', async () => {
    const request = makeRequest();
    await openPest(request);
    await openTraps();
    fireEvent.click(await trapPage().findByRole('button', { name: /^1\. Trap/ }, SLOW));
    await finish();
    await sends(request, ['svc-pest', 'svc-trap']);
    expect(request.body('svc-trap')).toMatchObject({
      requestReview: false, products: [], structuredFindings: { type: 'rodent_trapping', values: { trap_visit_type: 'Follow-up check', traps_checked: '2' } },
      termiteStations: [{ id: 't1', status: 'activity', touched: true }, { id: 't2', status: 'ok' }],
    });
  });

  test.each([
    ['moved', () => fireEvent.click(button('move 2'))],
    ['retired', () => { fireEvent.click(button('remove 2')); fireEvent.click(button('Retire')); }],
    ['added', () => fireEvent.click(button('tap ground'))],
  ])('a trap %s is work: the button saves the map first, then sends what was saved', async (_what, act_) => {
    const request = makeRequest({ maps: [[1, 2], [1, 2, 3]] });
    await openPest(request);
    await openTraps();
    act_();
    await press('Save map');
    await finish();
    await sends(request, ['svc-pest', 'svc-trap']);
    expect(request.mapSaves()).toHaveLength(1);
    expect(request.order()[0]).toContain('svc-trap/stations');
    expect(request.body('svc-trap').termiteStations.map(({ id }) => id)).toEqual(['t1', 't2', 't3']);
  });

  test('an answer typed, and no more: done', async () => {
    const request = makeRequest();
    await openPest(request);
    await openTraps();
    fireEvent.click(await screen.findByRole('button', { name: 'One less trap' }, SLOW));
    await finish();
    await sends(request, ['svc-pest', 'svc-trap']);
    expect(request.body('svc-trap').trapsUsed).toBe(-1);
  });

  test.each([
    ['the button’s own step', true, () => expect(button('Saving…').disabled).toBe(true)],
    ['the map’s Save', false, async () => { await screen.findByText('Trapping: Loading the traps…', {}, SLOW); expect(button('Done').disabled).toBe(true); }],
  ])('saved with %s, nothing can be sent until the traps are read again', async (_how, films, waits) => {
    const request = makeRequest({ films });
    let land;
    await openPest(request);
    await openTraps();
    fireEvent.click(button('move 1'));
    const own = request.getMockImplementation();
    request.mockImplementation((path, options) => (path.endsWith('svc-trap/property-map') ? new Promise((resolve) => { land = () => resolve(own(path, options)); }) : own(path, options)));
    await press('Save map');
    await waitFor(() => expect(land).toBeTypeOf('function'), SLOW);
    await waits();
    await act(async () => land());
    await finish();
    await sends(request, ['svc-pest', 'svc-trap']);
  });

  test.each([['', false], [', also once its visit was left open', true]])('Discard & close also throws away what was entered on the page%s', async (_, leftOpen) => {
    const keys = () => Object.keys(localStorage).filter((key) => key.includes('_sheet_'));
    const view = await openPest(makeRequest());
    await openTraps();
    fireEvent.click(await screen.findByRole('button', { name: 'One less trap' }, SLOW));
    await waitFor(() => expect(keys().some((key) => key.includes('svc-trap'))).toBe(true), SLOW);
    if (leftOpen) await press('Leave open: Rodent Trapping Service');
    await press('Close');
    await press('Discard & close');
    view.unmount();
    expect(keys()).toEqual([]);
  });

  test('a save that fails opens the trapping page with the reason, and nothing is sent or lost', async () => {
    const request = makeRequest({ saves: [new Error('No signal. Try again.'), { success: true }] });
    await openPest(request, { service: { ...PEST, alsoFinish: [TRAPPING, LAWN] } });
    await openTraps();
    fireEvent.click(button('move 1'));
    openPage('Lawn');
    fireEvent.click(await screen.findByRole('button', { name: 'Lawn photos' }, SLOW));
    // The map first, then the lawn's own step, on the one button.
    await press('Save map');
    await trapPage().findByText('No signal. Try again.', {}, SLOW);
    await waitFor(() => expect(openTab()).toBe('Trapping'), SLOW);
    expect(request.sent()).toEqual([]);
    openPage('Lawn');
    await press('Save map');
    await press('Confirm photos');
    await finish();
    await sends(request, ['svc-pest', 'svc-trap', 'svc-lawn']);
    expect(request.mapSaves().map(({ stations }) => stations[0].id)).toEqual(['t1', 't1']);
  });

  test('traps changed by someone else: the page opens on why, and the visit is still counted as worked on', async () => {
    const changed = Object.assign(new Error('The stations on this property changed.'), { code: 'station_roster_changed' });
    const request = makeRequest({ maps: [[1, 2], [1]], saves: [changed] });
    await openPest(request, { service: { ...PEST, alsoFinish: [TRAPPING, LAWN] } });
    await openTraps();
    fireEvent.click(button('move 1'));
    openPage('Lawn');
    await press('Save map');
    await trapPage().findByText('The stations on this property changed.', {}, SLOW);
    await waitFor(() => expect(openTab()).toBe('Trapping'), SLOW);
    openPage('Lawn');
    await finish();
    await sends(request, ['svc-pest', 'svc-trap']);
    expect(request.body('svc-trap').termiteStations.map(({ id }) => id)).toEqual(['t1']);
  });

  test('without the capture card, the map’s own Save holds the button; what it needs holds nothing until it is done on', async () => {
    const request = makeRequest({ maps: [[], [1]], films: false });
    await openPest(request);
    await openTraps();
    expect(screen.queryByText(/^Trapping:/)).toBeNull();
    fireEvent.click(button('tap ground'));
    await screen.findByText('Trapping: Save or cancel the trap map first.', {}, SLOW);
    expect(button('Done').disabled).toBe(true);
    await press('Save map');
    await finish();
    await sends(request, ['svc-pest', 'svc-trap']);
    expect(request.body('svc-trap').structuredFindings.values).toMatchObject({ trap_visit_type: 'Initial setup', traps_checked: '1' });
  });

  test('closing asks first, and the unsaved pins are there when the sheet opens again', async () => {
    const request = makeRequest();
    const onClose = vi.fn();
    const view = await openPest(request, { onClose });
    await openTraps();
    const ground = button('tap ground');
    fireEvent.pointerDown(ground);
    fireEvent.click(ground);
    await screen.findByRole('button', { name: 'remove 3' });
    openPage('Pest');
    openPage('Trapping');
    expect(button('remove 3')).toBeTruthy();
    fireEvent.click(button('Close'));
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole('alertdialog')).toBeTruthy();
    view.unmount(); // Details, another screen, a reload
    await openPest(request);
    await openTraps();
    expect(await screen.findByRole('button', { name: 'remove 3' }, SLOW)).toBeTruthy();
    expect(button('Save map')).toBeTruthy();
  });

  test('left open with pins not saved, then added back: the stop waits for the page, which has them', async () => {
    const request = makeRequest();
    await openPest(request);
    await openTraps();
    fireEvent.click(button('tap ground'));
    await screen.findByRole('button', { name: 'Save map' });
    await press('Leave open: Rodent Trapping Service');
    expect(screen.queryByRole('button', { name: 'Save map' })).toBeNull();
    fireEvent.click(button('Add back: Rodent Trapping Service'));
    expect(screen.queryByRole('button', { name: 'Save map' })).toBeNull();
    openPage('Trapping');
    expect(await screen.findByRole('button', { name: 'remove 3' }, SLOW)).toBeTruthy();
    await press('Save map');
    await waitFor(() => expect(request.mapSaves()).toHaveLength(1), SLOW);
  });

  test('beside a bait station visit, a note about traps finishes trapping and leaves the stations open', async () => {
    const request = makeRequest();
    await openPest(request, { service: { ...PEST, alsoFinish: [BAIT, TRAPPING] } });
    note('Ghost ants by the kitchen, sprayed around the outside. Roach droppings under the sink. Reset the rat traps.');
    await openTraps();
    await finish();
    await sends(request, ['svc-pest', 'svc-trap']);
    // Only its own part of the note is on its record.
    expect(request.body('svc-trap').structuredFindings.values).toEqual({ species: 'Unknown', trap_visit_type: 'Follow-up check', traps_checked: '2', trap_actions: 'Traps reset' });
  });
});

describe('the trapping sheet leading a stop with a lawn', () => {
  const openLead = async (request) => {
    render(<FastCompleteRodentTrappingSheet service={LEADS} request={request} operatorId="tech-a" onClose={() => {}} onCompleted={() => {}} />);
    await mapReady();
  };
  const lawnDone = async () => {
    openPage('Lawn');
    fireEvent.click(await screen.findByRole('button', { name: 'Lawn photos' }, SLOW));
    await press('Confirm photos');
  };

  test('one tap saves the map, reads it again, then sends both visits', async () => {
    const request = makeRequest({ maps: [[1], [1, 2]] });
    await openLead(request);
    fireEvent.click(button('tap ground'));
    await lawnDone();
    await press('Send and finish');
    await sends(request, ['svc-trap', 'svc-lawn']);
    expect(request.order()[0]).toContain('svc-trap/stations');
    expect(request.mapSaves()).toHaveLength(1);
    expect(request.body('svc-trap').termiteStations.map(({ id }) => id)).toEqual(['t1', 't2']);
    expect(request.body('svc-trap').alsoFinish).toBeUndefined();
    expect(request.body('svc-lawn').products).toEqual([{ productId: 'celsius' }]);
  });

  test('two quick taps save and send once', async () => {
    const request = makeRequest({ maps: [[1], [1, 2]] });
    await openLead(request);
    fireEvent.click(button('tap ground'));
    await lawnDone();
    const send = button('Send and finish');
    act(() => { send.click(); send.click(); });
    await sends(request, ['svc-trap', 'svc-lawn']);
    expect(request.mapSaves()).toHaveLength(1);
  });

  test('a save that fails sends neither and opens the trapping page', async () => {
    const request = makeRequest({ saves: [new Error('No signal. Try again.')] });
    await openLead(request);
    fireEvent.click(button('tap ground'));
    await lawnDone();
    await press('Send and finish');
    await trapPage().findByText('No signal. Try again.', {}, SLOW);
    await waitFor(() => expect(openTab()).toBe('Trapping'), SLOW);
    expect(request.sent()).toEqual([]);
  });
});
