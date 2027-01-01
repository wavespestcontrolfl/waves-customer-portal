// @vitest-environment jsdom
// A pest visit and the same stop's rodent bait station visit finished on one Complete service sheet
// (GATE_FINISH_PEST_AND_BAIT, owner 2026-12-24): one note, one report, one button, two completions.
import React from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

vi.mock('./TechTreatmentZoneModal', () => ({ default: () => <div role="dialog" aria-label="Tracer" /> }));
// The lawn page's own form is tested in FastCompleteLawnSheet.test.jsx; here, what the stop's sheet does with its answers.
vi.mock('./FastCompleteLawnStopPage', () => ({
  LawnStopPage: ({ onPart, onNote, bodyRef, note, products }) => {
    const [gallons, setGallons] = React.useState('');
    bodyRef.current = () => ({ technicianNotes: note, products: [{ productId: 'celsius' }], sendCompletionSms: true, requestReview: true });
    return (
      <>
        <button type="button" onClick={() => onPart({ touched: true, missing: 'Confirm photos', action: { label: 'Confirm photos', disabled: false, onAction: () => onPart({ touched: true, missing: '', action: null }) } })}>Lawn photos</button>
        <label>Gallons<input value={gallons} onChange={(event) => setGallons(event.target.value)} /></label>
        <button type="button" onClick={() => onNote('Sedge by the drive.')}>Lawn video</button>
        <output aria-label="Lawn products">{products?.length}</output>
        <button type="button" onClick={() => onPart({ touched: true, missing: 'Add products.', action: null })}>No products</button>
      </>
    );
  },
}));
vi.mock('./TechServicePhotosModal', () => ({ default: () => <div role="dialog" aria-label="Photo manager" /> }));
vi.mock('../../pages/admin/SchedulePage', () => ({ StationMarkingStep: () => null }));

import { sprayBothTanks } from './productLinesTestKit';
import FastCompleteSheet from './FastCompleteSheet';
import FastCompleteTreeShrubSheet from './FastCompleteTreeShrubSheet';
import { getFastCompletionAttempt, putFastCompletionAttempt } from '../../lib/completion-resume-store';

beforeEach(() => { globalThis.indexedDB = new IDBFactory(); vi.spyOn(window, 'scrollTo').mockImplementation(() => {}); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const CATALOG = [
  { id: 'taurus', name: 'Navigator SC', category: 'Insecticide', default_rate: '0.2-0.8', default_unit: 'fl_oz/gal' },
  { id: 'contrac', name: 'Contrac Blox', category: 'rodenticide', default_unit: 'oz' },
  { id: 'trelona', name: 'Trelona ATBS', category: 'termite bait', default_unit: 'each' },
];
const STOP = { customerName: 'Pat Jones', customerId: 'cust-1', propertyId: 'prop-1', scheduledDate: '2026-12-24', address: { line1: '123 Main St' }, status: 'confirmed' };
const PEST = { ...STOP, id: 'svc-pest', catalogServiceId: 'cat-1', serviceType: 'Quarterly Pest Control', serviceKey: 'pest_general_quarterly' };
const BAIT = { ...STOP, id: 'svc-bait', catalogServiceId: 'cat-2', serviceType: 'Rodent Bait Stations', serviceKey: 'rodent_bait_quarterly' };
const SCHEMA = {
  type: 'rodent_bait_station',
  label: 'Rodent Bait Station Check',
  fields: [
    { key: 'stations_checked', label: 'Stations checked', type: 'count', required: true },
    { key: 'stations_inaccessible', label: 'Stations inaccessible', type: 'count', detail: true },
    { key: 'bait_consumption', label: 'Bait consumption level', type: 'select', required: true, options: ['None', 'Light', 'Moderate', 'Heavy', 'Empty'] },
  ],
  activity: { label: 'Bait Station Activity', deriveField: 'bait_consumption', deriveScores: { None: 0, Light: 2, Moderate: 3, Heavy: 4, Empty: 5 } },
};
const REGISTRY = {
  available: true, stationsLoaded: true, image: { url: 'map.png', width: 640, height: 340, center: { lat: 27.4, lng: -82.5 }, zoom: 20 },
  stations: [1, 2, 3].map((n) => ({ id: `st-${n}`, number: n, program: 'rodent', label: null, geometryImage: { type: 'circle', cx: 0.4, cy: 0.5, r: 0.03 }, staleMark: false })),
};
const STATIONS_READ = {
  available: true, status: 'read', type: 'rodent_bait_station', heard: {}, unclearFields: [], values: { bait_consumption: 'Light' },
  stationRead: 'read', stationExceptions: [{ id: 'st-3', number: 3, status: 'activity', quote: 'station 3 had light feeding' }],
};
const BILLED = { estimatedPrice: 65, createInvoiceOnComplete: true, billingLane: { prediction: { kind: 'invoice', amount: 65 } } };
const REPORT = 'WHAT WE FOUND\nGhost ants, and light feeding at one bait station.\n\nWHAT WE DID AND WHY\nWe treated around the outside.';
const NOTE = 'Ghost ants by the kitchen, sprayed around the outside. Station 3 had light feeding.';
const SERVICE = {
  id: 'svc-pest', customerName: 'Pat Jones', serviceType: 'Quarterly Pest Control', address: '123 Main St',
  reportFlow: true, traceEligible: true, lat: 27.4, lng: -82.5,
  alsoFinish: {
    id: 'svc-bait', customerName: 'Pat Jones', serviceType: 'Rodent Bait Stations', address: '123 Main St',
    reportFlow: true, typedFlow: true, typedType: 'rodent_bait_station', typedSchema: SCHEMA, stationsFlow: true, traceEligible: false,
  },
};

const answer = (value) => {
  const next = value.length > 1 ? value.shift() : value[0];
  if (next instanceof Error) throw next;
  return next;
};
// The same stop's termite bait station visit (GATE_FINISH_PEST_AND_TERMITE).
const TERMITE_SCHEMA = {
  type: 'termite_bait_station', label: 'Termite Bait Station Inspection',
  fields: [
    { key: 'stations_checked', label: 'Stations checked', type: 'count', required: true },
    { key: 'termite_activity', label: 'Termite activity', type: 'select', required: true, options: ['None observed', 'Active termites present'] },
    { key: 'bait_consumption', label: 'Bait consumption', type: 'select', required: true, options: ['None — bait intact', 'Light feeding'] },
  ],
};
const TERMITE_VISIT = {
  ...SERVICE.alsoFinish, id: 'svc-termite', serviceType: 'Termite Bait Stations', typedType: 'termite_bait_station', typedSchema: TERMITE_SCHEMA,
};
const TERMITE_READ = {
  available: true, status: 'read', type: 'termite_bait_station', heard: {}, unclearFields: [], values: { termite_activity: 'Active termites present', bait_consumption: 'Light feeding' },
  stationRead: 'read', stationExceptions: [{ id: 'tt-1', number: 1, status: 'activity', quote: 'termites in termite station 1' }],
};
const TITLED = (word) => ({ stationsTitle: `${word} bait stations`, baitTitle: `${word} bait used` });
const ALL_THREE = { ...SERVICE, alsoFinish: [{ ...SERVICE.alsoFinish, ...TITLED('Rodent') }, { ...TERMITE_VISIT, ...TITLED('Termite') }] };

function makeRequest({ termiteComplete = [{ success: true }], termiteStations = TERMITE_READ, pestComplete = [{ success: true }], baitComplete = [{ success: true }], products, baitContext = {}, pestContext = {}, stations = STATIONS_READ, registry = REGISTRY } = {}) {
  const calls = [];
  const replies = [
    ['svc-pest/pest-recap/context', () => ({ ok: true, eligible: true, taurusYearly: { count: 0, high: 0, low: 0, eligible: true, eligibleHigh: true, year: 2026 }, reportFlow: true, service: PEST, products: CATALOG, ...pestContext })],
    ['svc-bait/pest-recap/context', () => ({
      ok: true, eligible: false, lane: null, typedType: 'rodent_bait_station', service: BAIT, products: CATALOG,
      dosageHints: { stationBait: { productId: 'contrac', name: 'Contrac Blox', perStation: null, unit: 'each' } }, ...baitContext,
    })],
    ['svc-termite/pest-recap/context', () => ({
      ok: true, eligible: false, lane: null, typedType: 'termite_bait_station', products: CATALOG,
      service: { ...STOP, id: 'svc-termite', catalogServiceId: 'cat-3', serviceType: 'Termite Bait Stations', serviceKey: 'termite_active_bait_quarterly' },
      dosageHints: { stationBait: { productId: 'trelona', name: 'Trelona ATBS', perStation: 2, unit: 'each' } },
    })],
    ['svc-termite/property-map', () => ({ ...REGISTRY, stations: [1, 2].map((n) => ({ ...REGISTRY.stations[0], id: `tt-${n}`, number: n, program: 'termite' })) })],
    ['svc-termite/typed-facts', () => termiteStations],
    ['svc-termite/complete', () => answer(termiteComplete)],
    ['/tech-rating-allowed', () => ({ allowed: true, firstVisit: false })],
    ['/tech-tips', () => ({ available: false })],
    ['/blog-posts', () => ({ available: false, posts: [] })],
    ['/photos', () => ({ photos: [] })],
    ['/treatment-zone', () => ({ enabled: true, treatmentZone: null })],
    ['svc-bait/property-map', () => registry],
    ['/admin/schedule/generate-report', () => ({ report: REPORT })],
    ['svc-pest/voice-facts', () => ({ available: true, status: 'read', areas: ['Outside'], pests: ['ghost ants'], spray: 'perimeter' })],
    ['svc-bait/typed-facts', () => stations],
    ['svc-pest/complete', () => answer(pestComplete)],
    ['/fast-complete/voice-fill/products', () => products],
    ['svc-bait/complete', () => answer(baitComplete)],
  ];
  const request = vi.fn(async (path, options) => {
    calls.push({ path, body: options?.body ? JSON.parse(options.body) : null });
    const hit = replies.find(([suffix]) => path.split('?')[0].endsWith(suffix));
    return hit ? hit[1]() : {};
  });
  request.completes = () => calls.filter((call) => call.path.endsWith('/complete'));
  request.body = (suffix) => calls.find((call) => call.path.endsWith(suffix))?.body;
  return request;
}

const button = (name) => screen.getByRole('button', { name });
const press = async (name) => {
  await waitFor(() => expect(button(name).disabled).toBe(false), { timeout: 5000 });
  fireEvent.click(button(name));
};
async function toReport(request, props = {}) {
  render(<FastCompleteSheet service={SERVICE} request={request} onClose={() => {}} onCompleted={() => {}} {...props} />);
  await screen.findByRole('button', { name: /^(Next|Generate AI report)$/ }, { timeout: 5000 });
  sprayBothTanks();
}
const openPage = (name) => fireEvent.click(screen.getByRole('tab', { name }));
const pageNames = () => within(screen.getByRole('tablist', { name: 'Services' })).getAllByRole('tab').map((tab) => tab.textContent);
// `used`: [page, card, product, amount] for the bait put out. The one Done is on the last service's page.
const CONTRAC = ['Rodent', 'Bait used', 'Contrac Blox', '2'];
const setAmount = ([page, region, product, value]) => {
  openPage(page);
  fireEvent.change(within(screen.getByRole('region', { name: region })).getByRole('spinbutton', { name: product }), { target: { value } });
};
async function generate({ used = [CONTRAC], note = NOTE } = {}) {
  used.forEach(setAmount);
  fireEvent.change(screen.getByLabelText('Tell me about the visit'), { target: { value: note } });
  openPage(pageNames().at(-1));
  await press('Done');
  await screen.findByText('Report the customer will see', {}, { timeout: 5000 });
}

describe('pest and bait stations on one sheet', () => {
  test('one note and one button finish both, the pest visit first, each with its own product', async () => {
    const request = makeRequest();
    await toReport(request);
    expect(pageNames()).toEqual(['Pest', 'Rodent']);
    expect(screen.queryByRole('button', { name: 'Done' })).toBeNull();
    expect(screen.queryByRole('region', { name: 'Bait stations' })).toBeNull();
    await press('Next');
    for (const gone of ['Completed', 'Inspection only', 'Customer declined']) expect(screen.queryByRole('button', { name: gone })).toBeNull();
    expect(screen.getByRole('region', { name: 'Bait stations' })).toBeTruthy();
    await generate();
    expect(request.body('svc-bait/typed-facts').stations).toHaveLength(3);
    expect(request.body('/generate-report').observations).toEqual(['Rodent bait station 3: consumption', '2 other rodent bait stations checked and OK']);
    // Nothing is missing, so the report stands alone.
    for (const name of ['Bait stations', 'Bait used']) expect(screen.queryByRole('region', { name })).toBeNull();
    await press('Send and finish');
    await screen.findByText('Both visits are finished.', {}, { timeout: 5000 });

    const [pest, bait] = request.completes();
    expect(request.completes()).toHaveLength(2);
    expect(pest.path).toBe('/admin/dispatch/svc-pest/complete');
    expect(pest.body.products.map((product) => product.productId)).toEqual(['taurus']);
    expect(pest.body).not.toHaveProperty('alsoFinish');
    expect(pest.body).not.toHaveProperty('termiteStations');
    expect(bait.path).toBe('/admin/dispatch/svc-bait/complete');
    expect(bait.body).toMatchObject({
      finishedWith: 'svc-pest', requestReview: false, technicianNotes: REPORT,
      structuredFindings: { type: 'rodent_bait_station', values: { bait_consumption: 'Light', stations_checked: '3' } },
      products: [{ productId: 'contrac', totalAmount: 2, applicationMethod: 'bait_placement', targets: [] }],
    });
    // Where and what the pest was is the pest visit's own.
    expect(pest.body.products[0]).toMatchObject({ targets: ['ghost ants'], applicationArea: 'Outside' });
    expect(bait.body.products[0]).not.toHaveProperty('applicationArea');
    expect(bait.body.expectedVisit).not.toEqual(pest.body.expectedVisit);
    expect(bait.body.termiteStations).toHaveLength(3);
    expect(bait.body.idempotencyKey).not.toBe(pest.body.idempotencyKey);
  });

  test('stations AI planned are installed with the bait station visit: the pest report never says they were checked', async () => {
    const shapes = [0.3, 0.6].map((cx) => ({ type: 'circle', cx, cy: 0.5, r: 0.035, ref: { lat: 27.4, lng: -82.5, zoom: 20, width: 640, height: 340, photo: 'p' } }));
    const request = makeRequest({
      registry: { ...REGISTRY, stations: [], nextStationNumberByProgram: { rodent: 1 }, stationPlan: { program: 'rodent', shapes }, stationPhoto: { photo: 'p', url: 'county.jpg' } },
      stations: { available: true, status: 'read', type: 'rodent_bait_station', heard: {}, unclearFields: [], values: {} },
    });
    await toReport(request);
    const plan = '2 planned. Finishing the visit records them as installed.';
    openPage('Rodent');
    expect(await screen.findByText(plan)).toBeTruthy();
    // Left open, that visit installs nothing, so its page goes.
    fireEvent.click(button('Leave open: Rodent Bait Stations'));
    expect(screen.queryByText(plan)).toBeNull();
    fireEvent.click(button('Add back: Rodent Bait Stations'));
    openPage('Rodent');
    expect(await screen.findByText(plan)).toBeTruthy();
    await generate({ used: [], note: 'Ghost ants by the kitchen.' });
    expect(request.body('/generate-report').observations).toEqual([]);
    await press('Send and finish');
    await screen.findByText('Both visits are finished.', {}, { timeout: 5000 });
    const [pest, bait] = request.completes();
    expect(pest.body).not.toHaveProperty('termiteStations');
    expect(bait.body.termiteStations.map((entry) => [entry.id, entry.shape.cx])).toEqual([[undefined, 0.3], [undefined, 0.6]]);
    expect(bait.body.structuredFindings.values).toMatchObject({ bait_consumption: 'None', stations_checked: '2' });
  }, 20000);

  test('the sheet closes by itself only once the bait station visit is finished too', async () => {
    let finishBait;
    const plain = makeRequest();
    const request = (path, options) => (path.endsWith('svc-bait/complete')
      ? new Promise((resolve) => { finishBait = () => resolve({ success: true }); }) : plain(path, options));
    const onCompleted = vi.fn();
    await toReport(request, { onCompleted });
    await generate();
    await press('Send and finish');
    await waitFor(() => expect(finishBait).toBeTruthy(), { timeout: 5000 });
    expect(await screen.findByText('Finishing Rodent Bait Stations…')).toBeTruthy();
    expect(onCompleted).not.toHaveBeenCalled();
    finishBait();
    await waitFor(() => expect(onCompleted).toHaveBeenCalledTimes(1), { timeout: 5000 });
  });

  test('money still due on the bait station visit keeps the finished screen open', async () => {
    const request = makeRequest({ baitComplete: [{ success: true, invoiceId: 'inv-2', invoiceTotal: 65, invoiceStatus: 'sent' }] });
    const onCompleted = vi.fn();
    await toReport(request, { onCompleted });
    await generate();
    await press('Send and finish');
    await screen.findByText('Both visits are finished.', {}, { timeout: 5000 });
    expect(await screen.findByRole('button', { name: /Take payment now/ })).toBeTruthy();
    expect(onCompleted).not.toHaveBeenCalled();
  });

  test('the bait station visit fails: the pest visit stays finished, and Retry sends the same request once more', async () => {
    const request = makeRequest({ baitComplete: [Object.assign(new Error('Network down'), { status: 503 }), { success: true }] });
    await toReport(request);
    await generate();
    await press('Send and finish');
    await screen.findByText(/Rodent Bait Stations is not finished/, {}, { timeout: 5000 });
    await press('Retry');
    await screen.findByText('Both visits are finished.', {}, { timeout: 5000 });
    const [, first, second] = request.completes();
    expect(request.completes()).toHaveLength(3);
    expect(second).toEqual(first);
  });

  test.each([
    ['still offers the bait station visit', SERVICE],
    ['no longer does, the pest visit being saved', { ...SERVICE, alsoFinish: undefined }],
  ])('the sheet is closed before the pest visit is confirmed: Retry finishes both when the schedule %s', async (_, reopened) => {
    const lost = Object.assign(new Error('Network down'), { status: 503 });
    const request = makeRequest({ pestComplete: [lost, { success: true }] });
    await toReport(request, { operatorId: 'tech-a' });
    await generate();
    await press('Send and finish');
    await screen.findByText(/We couldn't confirm it saved/, {}, { timeout: 5000 });
    expect(request.completes().map((call) => call.path)).toEqual(['/admin/dispatch/svc-pest/complete']);
    cleanup();
    render(<FastCompleteSheet service={reopened} operatorId="tech-a" request={request} onClose={() => {}} onCompleted={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: /^Retry/ }, { timeout: 5000 }));
    await screen.findByText('Both visits are finished.', {}, { timeout: 5000 });
    const [first, again, bait] = request.completes();
    expect(again).toEqual(first);
    expect(again.body).not.toHaveProperty('alsoFinish');
    expect(bait.body).toMatchObject({ finishedWith: 'svc-pest', products: [{ productId: 'contrac', totalAmount: 2 }] });
    expect(bait.body.termiteStations).toHaveLength(3);
    await waitFor(async () => expect((await getFastCompletionAttempt('svc-bait', 'tech-a')).attempt).toBeNull());
  });

  test('the sheet is closed while the pest visit is being sent: the bait station visit is kept on the device', async () => {
    const request = makeRequest();
    await toReport(request, { operatorId: 'tech-a' });
    await generate();
    const inner = request.getMockImplementation();
    let arrive;
    request.mockImplementation(async (path, options) => {
      const result = await inner(path, options);
      if (path.endsWith('svc-pest/complete')) await new Promise((resolve) => { arrive = resolve; });
      return result;
    });
    await press('Send and finish');
    await waitFor(() => expect(arrive).toBeTruthy(), { timeout: 5000 });
    expect((await getFastCompletionAttempt('svc-bait', 'tech-a')).attempt).toBeNull();
    cleanup();
    arrive();
    await waitFor(async () => expect((await getFastCompletionAttempt('svc-pest', 'tech-a')).attempt).toBeNull());
    const { attempt } = await getFastCompletionAttempt('svc-bait', 'tech-a');
    expect(attempt.body).toMatchObject({ finishedWith: 'svc-pest', products: [{ productId: 'contrac', totalAmount: 2 }] });
    expect(attempt.body.termiteStations).toHaveLength(3);
    expect(attempt.body.idempotencyKey).toBeTruthy();
    expect(request.completes()).toHaveLength(1);
  });

  test('the sheet is closed and the device is full: the copy that holds both stays', async () => {
    const request = makeRequest();
    await toReport(request, { operatorId: 'tech-a' });
    await generate();
    const inner = request.getMockImplementation();
    let arrive;
    request.mockImplementation(async (path, options) => {
      const result = await inner(path, options);
      if (path.endsWith('svc-pest/complete')) await new Promise((resolve) => { arrive = resolve; });
      return result;
    });
    await press('Send and finish');
    await waitFor(() => expect(arrive).toBeTruthy(), { timeout: 5000 });
    cleanup();
    // Saving is refused; reading and deleting still work, as on a full device.
    const refused = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(() => { throw new DOMException('full', 'QuotaExceededError'); });
    arrive();
    await waitFor(() => expect(refused).toHaveBeenCalled());
    await new Promise((resolve) => { setTimeout(resolve, 100); });
    const { attempt } = await getFastCompletionAttempt('svc-pest', 'tech-a');
    expect(attempt.body.alsoFinish.map(({ body }) => body.finishedWith)).toEqual(['svc-pest']);
  });

  test.each([
    ['on', { wrapUp: true }],
    ['off', {}],
  ])('a free re-service with a billed bait station visit: the bill keeps its pay link (Wrap-up %s)', async (_, wrapUp) => {
    const service = { ...SERVICE, alsoFinish: { ...SERVICE.alsoFinish, ...BILLED } };
    const request = makeRequest({ pestContext: { ...wrapUp, service: { ...PEST, serviceKey: 'pest_re_service', isCallback: true } } });
    await toReport(request, { service });
    await generate();
    await press('Send and finish');
    await screen.findByText('Both visits are finished.', {}, { timeout: 5000 });
    expect(request.completes().map((call) => call.body.includePayLink)).toEqual([false, true]);
  });

  test('this device cannot save the bait station visit: the sheet says so and Retry sends it', async () => {
    const request = makeRequest();
    await toReport(request, { operatorId: 'tech-a' });
    await generate();
    const inner = request.getMockImplementation();
    request.mockImplementation(async (path, options) => {
      const result = await inner(path, options);
      if (path.endsWith('svc-pest/complete')) globalThis.indexedDB = { open: () => { throw new Error('full'); } };
      return result;
    });
    await press('Send and finish');
    await screen.findByText(/Rodent Bait Stations is not finished.*reload-safe copy/, {}, { timeout: 5000 });
    expect(request.completes()).toHaveLength(1);
    await press('Retry');
    await screen.findByText('Both visits are finished.', {}, { timeout: 5000 });
    expect(request.completes()).toHaveLength(2);
  });

  test.each([
    ['both visits', true, ['other', 'other']],
    ['only the bait station visit', false, [undefined, 'other']],
  ])('paid another way: the saved card is skipped where %s would charge it', async (_, pestCharges, expected) => {
    const charges = { billingLane: { canSkipCardCharge: true } };
    const service = { ...SERVICE, ...(pestCharges ? charges : {}), alsoFinish: { ...SERVICE.alsoFinish, ...charges } };
    const request = makeRequest({ pestContext: { wrapUp: true } });
    await toReport(request, { service });
    await generate();
    fireEvent.click(await screen.findByLabelText(/charge saved card/, {}, { timeout: 5000 }));
    await press('Send and finish');
    await screen.findByText('Both visits are finished.', {}, { timeout: 5000 });
    expect(request.completes().map((call) => call.body.skipCardCharge)).toEqual(expected);
    expect(request.completes().map((call) => call.body.includePayLink)).toEqual([false, false]);
  });

  test('no bait eaten: the pest report still stands, and both visits finish', async () => {
    const request = makeRequest({ stations: { ...STATIONS_READ, values: { bait_consumption: 'None' }, stationExceptions: [] } });
    await toReport(request);
    await generate({ used: [] });
    await press('Send and finish');
    await screen.findByText('Both visits are finished.', {}, { timeout: 5000 });
    expect(request.completes()[1].body.structuredFindings.values).toMatchObject({ bait_consumption: 'None', stations_checked: '3' });
  });

  test('a report written again after the stations added the bait can still be sent', async () => {
    const serviced = { ...STATIONS_READ, stationExceptions: [{ id: 'st-3', number: 3, status: 'serviced', quote: 'put fresh bait in station 3' }] };
    const request = makeRequest({ stations: serviced, products: { available: true, status: 'read', products: [] } });
    await toReport(request, { voiceFillEnabled: true });
    await generate({ used: [] });
    // The blocks are asked for under the report, and stay while they are typed in.
    fireEvent.change(within(await screen.findByRole('region', { name: 'Bait used' }, { timeout: 5000 })).getByRole('spinbutton', { name: 'Contrac Blox' }), { target: { value: '2' } });
    expect(screen.getByRole('region', { name: 'Bait used' })).toBeTruthy();
    await press('Rewrite');
    await waitFor(() => expect(request.mock.calls.filter(([path]) => path.endsWith('/generate-report'))).toHaveLength(2), { timeout: 5000 });
    await screen.findByText('Report the customer will see', {}, { timeout: 5000 });
    await waitFor(() => expect(button('Send and finish').disabled).toBe(false), { timeout: 5000 });
  });

  test('Leave open: only the pest visit is finished, with nothing of the other on it', async () => {
    const request = makeRequest();
    await toReport(request);
    setAmount(CONTRAC);
    await press('Leave open: Rodent Bait Stations');
    expect(screen.getByText('Rodent Bait Stations stays open')).toBeTruthy();
    expect(screen.queryByRole('tablist', { name: 'Services' })).toBeNull();
    fireEvent.change(screen.getByLabelText('Tell me about the visit'), { target: { value: NOTE } });
    await press('Generate AI report');
    await screen.findByText('Report the customer will see', {}, { timeout: 5000 });
    await press('Send and finish');
    await screen.findByText('Rodent Bait Stations is still open.', {}, { timeout: 5000 });
    expect(request.completes().map((call) => call.path)).toEqual(['/admin/dispatch/svc-pest/complete']);
    expect(request.body('svc-bait/typed-facts')).toBeUndefined();
  });

  test('a bait station visit that changed since the schedule loaded is left out, and says why', async () => {
    const request = makeRequest({ baitContext: { service: { ...BAIT, status: 'completed' } } });
    await toReport(request);
    expect(screen.getByRole('region', { name: 'Rodent Bait Stations stays open' })).toBeTruthy();
    expect(screen.queryByRole('tablist', { name: 'Services' })).toBeNull();
    expect(screen.queryByRole('button', { name: /^(Leave open|Add back)/ })).toBeNull();
  });

  test.each([
    ['nothing of it noted or tapped', 'Ghost ants by the kitchen.'],
    ['the note says it was not done', 'Ghost ants by the kitchen. Did not get to the rodent stations.'],
  ])('%s: it stays open, the sheet says so, and Add back finishes it too', async (_, note) => {
    const request = makeRequest({ stations: { ...STATIONS_READ, values: { bait_consumption: 'None' }, stationExceptions: [] } });
    await toReport(request);
    await generate({ used: [], note });
    expect(screen.getByText('Rodent Bait Stations stays open')).toBeTruthy();
    expect(request.body('svc-bait/typed-facts')).toBeUndefined();
    expect(request.body('/generate-report').observations).toEqual([]);
    await press('Add back: Rodent Bait Stations');
    // The report says nothing of the stations yet, so it is written again first.
    await press('Rewrite');
    await press('Send and finish');
    await screen.findByText('Both visits are finished.', {}, { timeout: 5000 });
    expect(request.completes()[1].body.termiteStations).toHaveLength(3);
  }, 20000);

  test('what was entered on one page is there when it is opened again', async () => {
    await toReport(makeRequest());
    setAmount(CONTRAC);
    openPage('Pest');
    openPage('Rodent');
    expect(within(screen.getByRole('region', { name: 'Bait used' })).getByRole('spinbutton', { name: 'Contrac Blox' }).value).toBe('2');
  });

  test('what the bait stations still need holds the one button', async () => {
    const request = makeRequest({ stations: { ...STATIONS_READ, values: {} } });
    await toReport(request);
    await generate();
    expect(screen.getByText(/Pick Bait consumption level/)).toBeTruthy();
    expect(button('Send and finish').disabled).toBe(true);
  });

  test('bait alone is not a pest treatment: the pest visit still needs its own product', async () => {
    const request = makeRequest();
    await toReport(request);
    await generate();
    await press('Back');
    openPage('Pest');
    fireEvent.click(screen.getByRole('button', { name: /^Navigator SC/ }));
    openPage('Rodent');
    await waitFor(() => expect(screen.getByText('Select at least one product.')).toBeTruthy());
  });
});

describe('termite bait stations on the pest visit’s sheet', () => {
  const RODENT_USED = ['Rodent', 'Rodent bait used', 'Contrac Blox', '2'];
  const ALL_USED = { used: [RODENT_USED, ['Termite', 'Termite bait used', 'Trelona ATBS', '4']] };
  const sentTo = (request) => request.completes().map((call) => call.path.split('/')[3]);

  test('pest and termite: two completions, the termite bait on the termite visit', async () => {
    const request = makeRequest();
    await toReport(request, { service: { ...SERVICE, alsoFinish: [TERMITE_VISIT] } });
    await generate({ used: [['Termite', 'Bait used', 'Trelona ATBS', '2']] });
    expect(request.body('/generate-report').observations).toEqual(['Termite bait station 1: activity', '1 other termite bait station checked and OK']);
    await press('Send and finish');
    await screen.findByText('Both visits are finished.', {}, { timeout: 5000 });
    const [pest, termite] = request.completes();
    expect(sentTo(request)).toEqual(['svc-pest', 'svc-termite']);
    expect(pest.body.products.map(({ productId }) => productId)).toEqual(['taurus']);
    expect(termite.body).toMatchObject({
      finishedWith: 'svc-pest', structuredFindings: { type: 'termite_bait_station', values: { termite_activity: 'Active termites present', stations_checked: '2' } },
      products: [{ productId: 'trelona', totalAmount: 2, applicationMethod: 'bait_placement', targets: [] }],
    });
    expect(termite.body).not.toHaveProperty('noPesticideApplied');
  });

  test('all three: one note and one button, each visit with its own stations and product', async () => {
    const request = makeRequest();
    await toReport(request, { service: ALL_THREE });
    expect(pageNames()).toEqual(['Pest', 'Rodent', 'Termite']);
    for (const word of ['Rodent', 'Termite']) { openPage(word); expect(screen.getByRole('region', { name: `${word} bait stations` })).toBeTruthy(); }
    await generate(ALL_USED);
    expect(request.body('/generate-report').observations).toHaveLength(4);
    await press('Send and finish');
    await screen.findByText('All 3 visits are finished.', {}, { timeout: 5000 });
    expect(sentTo(request)).toEqual(['svc-pest', 'svc-bait', 'svc-termite']);
    expect(request.completes().map(({ body }) => body.products.map(({ productId }) => productId))).toEqual([['taurus'], ['contrac'], ['trelona']]);
    expect(request.completes().map(({ body }) => body.finishedWith)).toEqual([undefined, 'svc-pest', 'svc-pest']);
    expect(request.completes().slice(1).map(({ body }) => body.termiteStations.length)).toEqual([3, 2]);
  }, 20000);

  test('one that fails stops no other, and its Retry sends only itself', async () => {
    const request = makeRequest({ baitComplete: [Object.assign(new Error('Network down'), { status: 503 }), { success: true }] });
    await toReport(request, { service: ALL_THREE });
    await generate(ALL_USED);
    await press('Send and finish');
    await screen.findByText(/Rodent Bait Stations is not finished/, {}, { timeout: 5000 });
    await waitFor(() => expect(sentTo(request)).toEqual(['svc-pest', 'svc-bait', 'svc-termite']), { timeout: 5000 });
    await press('Retry');
    await screen.findByText('All 3 visits are finished.', {}, { timeout: 5000 });
    expect(sentTo(request)).toEqual(['svc-pest', 'svc-bait', 'svc-termite', 'svc-bait']);
  }, 20000);

  test('one left open: the other two finish, with nothing of it on them', async () => {
    const request = makeRequest();
    await toReport(request, { service: ALL_THREE });
    setAmount(ALL_USED.used[1]);
    await press('Leave open: Termite Bait Stations');
    expect(pageNames()).toEqual(['Pest', 'Rodent']);
    await generate({ used: [RODENT_USED] });
    await press('Send and finish');
    await screen.findByText('Termite Bait Stations is still open.', {}, { timeout: 5000 });
    expect(sentTo(request)).toEqual(['svc-pest', 'svc-bait']);
    expect(request.body('svc-termite/typed-facts')).toBeUndefined();
  }, 20000);

  test('what one still needs holds the button and says which', async () => {
    const request = makeRequest({ termiteStations: { ...TERMITE_READ, values: { termite_activity: 'Active termites present' } } });
    await toReport(request, { service: ALL_THREE });
    await generate(ALL_USED);
    expect(screen.getByText(/Termite bait stations: Pick Bait consumption/)).toBeTruthy();
    expect(button('Send and finish').disabled).toBe(true);
  }, 20000);

  test.each([
    ['all three', (alsoFinish) => alsoFinish, ['svc-pest', 'svc-bait', 'svc-termite']],
    // As this device saved it before a sheet could finish three.
    ['the one an earlier version saved', ([{ visit: { typedType, ...visit }, body }]) => ({ visit, body }), ['svc-pest', 'svc-bait']],
  ])('closed before the pest visit is confirmed: Retry after a reload finishes %s', async (_, saved, expected) => {
    const request = makeRequest({ pestComplete: [Object.assign(new Error('Network down'), { status: 503 }), { success: true }] });
    await toReport(request, { service: ALL_THREE, operatorId: 'tech-a' });
    await generate(ALL_USED);
    await press('Send and finish');
    await screen.findByText(/We couldn't confirm it saved/, {}, { timeout: 5000 });
    cleanup();
    const { attempt } = await getFastCompletionAttempt('svc-pest', 'tech-a');
    await putFastCompletionAttempt('svc-pest', 'tech-a', { ...attempt, body: { ...attempt.body, alsoFinish: saved(attempt.body.alsoFinish) }, expectedBody: attempt.body });
    render(<FastCompleteSheet service={{ ...SERVICE, alsoFinish: undefined }} operatorId="tech-a" request={request} onClose={() => {}} onCompleted={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: /^Retry/ }, { timeout: 5000 }));
    await screen.findByText(expected.length === 3 ? 'All 3 visits are finished.' : 'Both visits are finished.', {}, { timeout: 5000 });
    expect(sentTo(request).slice(1)).toEqual(expected);
  }, 20000);
});

describe('the stop’s lawn visit has its own page', () => {
  const WITH_LAWN = { ...SERVICE, alsoFinish: [SERVICE.alsoFinish, { id: 'svc-lawn', customerName: 'Pat Jones', serviceType: 'Every 6 Weeks Lawn Care', address: '123 Main St', typedType: 'lawn' }] };
  const sent = (request) => request.completes().map(({ path }) => path.split('/')[3]);
  const openLawn = async (note) => {
    setAmount(CONTRAC);
    fireEvent.change(screen.getByLabelText('Tell me about the visit'), { target: { value: note } });
    openPage('Lawn');
    await screen.findByRole('button', { name: 'Lawn photos' }, { timeout: 5000 });
  };

  test('Confirm photos comes before Done, and the lawn is sent last with its own products', async () => {
    const request = makeRequest();
    await toReport(request, { service: WITH_LAWN });
    expect(pageNames()).toEqual(['Pest', 'Rodent', 'Lawn']);
    await openLawn(NOTE);
    fireEvent.click(button('Lawn photos'));
    await press('Confirm photos');
    await press('Done');
    await screen.findByText('Report the customer will see', {}, { timeout: 5000 });
    await press('Send and finish');
    await waitFor(() => expect(sent(request)).toEqual(['svc-pest', 'svc-bait', 'svc-lawn']), { timeout: 5000 });
    expect(request.completes()[2].body).toMatchObject({ products: [{ productId: 'celsius' }], requestReview: false, technicianNotes: NOTE });
  });

  test('Back from the report finds what was entered on the lawn’s page, and the products are read once', async () => {
    const request = makeRequest();
    await toReport(request, { service: WITH_LAWN });
    await openLawn(NOTE);
    fireEvent.change(screen.getByLabelText('Gallons'), { target: { value: '12' } });
    fireEvent.click(button('Lawn photos'));
    await press('Confirm photos');
    await press('Done');
    await screen.findByText('Report the customer will see', {}, { timeout: 5000 });
    // The clip is asked for under the report alone.
    expect(request.mock.calls.filter(([path]) => path.endsWith('/visits/svc-pest/clip'))).toHaveLength(1);
    fireEvent.click(button(/^Back/));
    expect(screen.getByLabelText('Gallons').value).toBe('12');
    expect(screen.getByLabelText('Lawn products').textContent).toBe(String(CATALOG.length));
    const reads = request.mock.calls.map(([path]) => path);
    expect(reads.filter((path) => path.startsWith('/admin/dispatch/svc-pest/pest-recap/context'))).toEqual(['/admin/dispatch/svc-pest/pest-recap/context?include=common_products,lawn_products']);
    expect(reads.filter((path) => path.includes('/products/catalog'))).toEqual([]);
  });

  test('what a lawn video says is in the stop’s note, and on the lawn’s own record', async () => {
    const request = makeRequest();
    await toReport(request, { service: WITH_LAWN });
    await openLawn(NOTE);
    fireEvent.click(button('Lawn video'));
    fireEvent.click(button('Lawn photos'));
    await press('Confirm photos');
    await press('Done');
    await screen.findByText('Report the customer will see', {}, { timeout: 5000 });
    await press('Send and finish');
    await waitFor(() => expect(sent(request)).toContain('svc-lawn'), { timeout: 5000 });
    expect(JSON.stringify(request.body('/generate-report'))).toContain('Sedge by the drive.');
    expect(request.completes()[2].body.technicianNotes).toBe(`${NOTE} Sedge by the drive.`);
  });

  test('a noted lawn whose page has not loaded holds Done', async () => {
    await toReport(makeRequest(), { service: WITH_LAWN });
    await openLawn('Ghost ants by the kitchen. Station 3 had light feeding. Fed the lawn.');
    await screen.findByText(/^Lawn: Loading/);
    expect(button('Done').disabled).toBe(true);
  });

  test('something the lawn still needs holds Done, until it is left open', async () => {
    const request = makeRequest();
    await toReport(request, { service: WITH_LAWN });
    await openLawn(NOTE);
    fireEvent.click(button('No products'));
    await screen.findByText('Lawn: Add products.');
    expect(button('Done').disabled).toBe(true);
    fireEvent.click(button('Leave open: Every 6 Weeks Lawn Care'));
    await press('Done');
    await screen.findByText('Every 6 Weeks Lawn Care stays open', {}, { timeout: 5000 });
    await press('Send and finish');
    await waitFor(() => expect(sent(request)).toEqual(['svc-pest', 'svc-bait']), { timeout: 5000 });
  });

  test('a lawn nobody touched or mentioned stays open', async () => {
    const request = makeRequest();
    await toReport(request, { service: WITH_LAWN });
    await generate();
    expect(screen.getByText('Every 6 Weeks Lawn Care stays open')).toBeTruthy();
  });
});

test('a pest visit with only a lawn visit at its stop has the two pages', async () => {
  const request = makeRequest();
  await toReport(request, { service: { ...SERVICE, alsoFinish: [{ id: 'svc-lawn', customerName: 'Pat Jones', serviceType: 'Every 6 Weeks Lawn Care', address: '123 Main St', typedType: 'lawn' }] } });
  expect(pageNames()).toEqual(['Pest', 'Lawn']);
  fireEvent.change(screen.getByLabelText('Tell me about the visit'), { target: { value: 'Ghost ants by the kitchen. Fed the lawn.' } });
  openPage('Lawn');
  fireEvent.click(await screen.findByRole('button', { name: 'Lawn photos' }, { timeout: 5000 }));
  await press('Confirm photos');
  await press('Done');
  await screen.findByText('Report the customer will see', {}, { timeout: 5000 });
  await press('Send and finish');
  await waitFor(() => expect(request.completes().map(({ path }) => path.split('/')[3])).toEqual(['svc-pest', 'svc-lawn']), { timeout: 5000 });
});

// The tree and shrub page is its own sheet's form, tested here as it stands on the stop's sheet.
describe('the stop’s tree and shrub visit has its own page', () => {
  const TREE = { id: 'svc-ts', customerName: 'Pat Jones', serviceType: 'Tree & Shrub Program', address: '123 Main St', typedType: 'tree_shrub' };
  const WITH_TREE = { ...SERVICE, alsoFinish: [SERVICE.alsoFinish, TREE] };
  const ALL = { ...SERVICE, alsoFinish: [TREE, { id: 'svc-lawn', customerName: 'Pat Jones', serviceType: 'Every 6 Weeks Lawn Care', address: '123 Main St', typedType: 'lawn' }] };
  const withTree = (fastContext) => {
    const base = makeRequest();
    const request = vi.fn(async (path, options) => (path.endsWith('/tree-shrub/fast-context') ? {
      eligible: true, reason: null, warnings: [], lastVisit: { products: [] },
      service: { ...STOP, id: 'svc-ts', catalogServiceId: 'cat-ts', serviceType: 'Tree & Shrub Program' },
      products: [
        { id: 'iron', name: 'Chelated Iron Plus', category: 'micronutrient', service_lines: ['tree_shrub'], tsFlags: {} },
        { id: 'heritage', name: 'Heritage G', category: 'fungicide', service_lines: ['tree_shrub'], formulation: 'granular', tsFlags: {} },
      ],
      // Last time's amount puts a product on by itself.
      monthProducts: [{ productId: 'iron', method: 'foliar_spray', lastAmount: { totalAmount: 1, amountUnit: 'fl_oz', serviceDate: '2026-11-01' } }, { productId: 'heritage', method: 'soil_drench' }],
      ...fastContext,
    } : base(path, options)));
    return Object.assign(request, { completes: base.completes, body: base.body });
  };
  const treePage = () => screen.getByRole('group', { name: 'Tree & shrub' });
  const openTree = async ({ bait = true } = {}) => {
    if (bait) setAmount(CONTRAC);
    fireEvent.change(screen.getByLabelText('Tell me about the visit'), { target: { value: NOTE } });
    openPage('Tree & shrub');
    await screen.findByRole('button', { name: /^Chelated Iron Plus/ }, { timeout: 5000 });
  };
  const finish = async () => {
    await press('Done');
    await screen.findByText('Report the customer will see', {}, { timeout: 5000 });
  };
  const sent = (request) => request.completes().map(({ path }) => path.split('/')[3]);

  test('a product tapped there finishes it, with its own products, after the pest visit', async () => {
    const request = withTree();
    await toReport(request, { service: WITH_TREE });
    expect(pageNames()).toEqual(['Pest', 'Rodent', 'Tree & shrub']);
    await openTree();
    fireEvent.click(screen.getByRole('button', { name: /^Heritage G/ }));
    await screen.findByText('Tree & shrub: Enter the amount for Heritage G.');
    fireEvent.change(within(treePage()).getAllByLabelText('How much?').at(-1), { target: { value: '4' } });
    await finish();
    await press('Send and finish');
    await waitFor(() => expect(sent(request)).toEqual(['svc-pest', 'svc-bait', 'svc-ts']), { timeout: 5000 });
    const { body } = request.completes()[2];
    expect(body.products.map(({ productId }) => productId)).toEqual(['iron', 'heritage']);
    expect(body).toMatchObject({ requestReview: false, technicianNotes: NOTE, structuredFindings: { type: 'tree_shrub' } });
    expect(request.completes()[0].body.products.map(({ productId }) => productId)).not.toContain('iron');
    // The tip and the blog post are the pest visit's.
    expect(request.mock.calls.filter(([path]) => /svc-ts\/(tech-tips|blog-posts)/.test(path))).toEqual([]);
  });

  test('opened and left alone, it stays open, even with last time’s product on', async () => {
    const request = withTree();
    await toReport(request, { service: WITH_TREE });
    await openTree();
    await finish();
    expect(screen.getByText('Tree & Shrub Program stays open')).toBeTruthy();
    await press('Send and finish');
    await waitFor(() => expect(sent(request)).toEqual(['svc-pest', 'svc-bait']), { timeout: 5000 });
  });

  test('an insect answer alone finishes it: nobody has to tap a product again', async () => {
    const request = withTree({
      pestCheck: { insectTypes: [] },
      products: [{ id: 'merit', name: 'Merit 2F', category: 'insecticide', service_lines: ['tree_shrub'], tsFlags: { insectFamily: true } }],
      monthProducts: [{ productId: 'merit', method: 'foliar_spray', lastAmount: { totalAmount: 1, amountUnit: 'fl_oz', serviceDate: '2026-11-01' } }],
    });
    await toReport(request, { service: WITH_TREE });
    setAmount(CONTRAC);
    fireEvent.change(screen.getByLabelText('Tell me about the visit'), { target: { value: NOTE } });
    openPage('Tree & shrub');
    await screen.findByText('Live insects found?', {}, { timeout: 5000 });
    fireEvent.click(within(treePage()).getByRole('button', { name: 'No' }));
    await finish();
    await press('Send and finish');
    await waitFor(() => expect(sent(request)).toEqual(['svc-pest', 'svc-bait', 'svc-ts']), { timeout: 5000 });
  });

  test('one that cannot be finished here says why and holds nothing', async () => {
    const request = withTree({ eligible: false, reason: 'already_completed' });
    await toReport(request, { service: WITH_TREE });
    setAmount(CONTRAC);
    fireEvent.change(screen.getByLabelText('Tell me about the visit'), { target: { value: `${NOTE} Did the trees and shrubs.` } });
    openPage('Tree & shrub');
    await waitFor(() => expect(screen.queryByText(/^Tree & shrub: Loading/)).toBeNull(), { timeout: 5000 });
    await finish();
    await press('Send and finish');
    await waitFor(() => expect(sent(request)).toEqual(['svc-pest', 'svc-bait']), { timeout: 5000 });
  });

  test('with a lawn too, both are finished in turn, the lawn last', async () => {
    const request = withTree();
    await toReport(request, { service: ALL });
    expect(pageNames()).toEqual(['Pest', 'Tree & shrub', 'Lawn']);
    await openTree({ bait: false });
    fireEvent.click(screen.getByRole('button', { name: /^Chelated Iron Plus/ }));
    fireEvent.change(within(treePage()).getAllByLabelText('How much?')[0], { target: { value: '2' } });
    openPage('Lawn');
    fireEvent.click(await screen.findByRole('button', { name: 'Lawn photos' }, { timeout: 5000 }));
    await press('Confirm photos');
    await finish();
    await press('Send and finish');
    await waitFor(() => expect(sent(request)).toEqual(['svc-pest', 'svc-ts', 'svc-lawn']), { timeout: 5000 });
  });

  // No pest visit at the stop: the tree and shrub sheet leads, with no report step.
  describe('and leads a stop with a lawn and no pest visit', () => {
    const LEADS = { ...TREE, alsoFinish: [{ id: 'svc-lawn', customerName: 'Pat Jones', serviceType: 'Every 6 Weeks Lawn Care', address: '123 Main St', typedType: 'lawn' }] };
    const openLead = async (service = LEADS) => {
      const request = withTree();
      const onCompleted = vi.fn();
      request.mockImplementation(((own) => async (path, options) => (path.startsWith('/admin/dispatch/products/catalog') ? { products: CATALOG } : own(path, options)))(request.getMockImplementation()));
      render(<FastCompleteTreeShrubSheet service={service} request={request} operatorId="tech-a" onClose={() => {}} onCompleted={onCompleted} />);
      await screen.findByRole('button', { name: /^Chelated Iron Plus/ }, { timeout: 5000 });
      return { request, onCompleted };
    };
    const reads = (request) => request.mock.calls.map(([path]) => path).filter((path) => path.includes('products/catalog'));

    test('one button sends both, each as its own visit, and the lawn asks for no review', async () => {
      const { request } = await openLead();
      expect(pageNames()).toEqual(['Tree & shrub', 'Lawn']);
      expect(screen.queryByRole('button', { name: 'Send and finish' })).toBeNull();
      fireEvent.change(screen.getByLabelText('Tell me about the visit'), { target: { value: 'Fed the palms.' } });
      await press('Next');
      fireEvent.click(await screen.findByRole('button', { name: 'Lawn photos' }, { timeout: 5000 }));
      expect(screen.getByLabelText('Lawn products').textContent).toBe(String(CATALOG.length));
      await press('Confirm photos');
      await press('Send and finish');
      await screen.findByText('Both visits are finished.', {}, { timeout: 5000 });
      expect(sent(request)).toEqual(['svc-ts', 'svc-lawn']);
      const [tree, lawn] = request.completes().map(({ body }) => body);
      expect(tree.alsoFinish).toBeUndefined();
      expect(tree.products.map(({ productId }) => productId)).toEqual(['iron']);
      expect(lawn).toMatchObject({ products: [{ productId: 'celsius' }], requestReview: false, technicianNotes: 'Fed the palms.' });
      expect(reads(request)).toHaveLength(1);
    });

    test('an untouched lawn is named before it is left open', async () => {
      const { request } = await openLead();
      await press('Next');
      await screen.findByRole('button', { name: 'Lawn photos' }, { timeout: 5000 });
      expect(screen.getByText('Every 6 Weeks Lawn Care stays open')).toBeTruthy();
      await press('Send and finish');
      await waitFor(() => expect(sent(request)).toEqual(['svc-ts']), { timeout: 5000 });
    });

    test('what the lawn still needs holds the button', async () => {
      await openLead();
      await press('Next');
      fireEvent.click(await screen.findByRole('button', { name: 'No products' }, { timeout: 5000 }));
      await screen.findByText('Lawn: Add products.');
      expect(button('Send and finish').disabled).toBe(true);
    });

    test('alone at its stop, the sheet is as it was and reads no lawn products', async () => {
      const { request } = await openLead(TREE);
      expect(screen.queryByRole('tab', { name: 'Lawn' })).toBeNull();
      expect(button('Send and finish').disabled).toBe(false);
      expect(reads(request)).toEqual([]);
    });
  });
});
