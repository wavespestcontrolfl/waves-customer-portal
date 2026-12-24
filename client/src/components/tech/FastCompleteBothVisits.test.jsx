// @vitest-environment jsdom
// A pest visit and the same stop's rodent bait station visit finished on one Complete service sheet
// (GATE_FINISH_PEST_AND_BAIT, owner 2026-12-24): one note, one report, one button, two completions.
import React from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

vi.mock('./TechTreatmentZoneModal', () => ({ default: () => <div role="dialog" aria-label="Tracer" /> }));
vi.mock('./TechServicePhotosModal', () => ({ default: () => <div role="dialog" aria-label="Photo manager" /> }));
vi.mock('../../pages/admin/SchedulePage', () => ({ StationMarkingStep: () => null }));

import FastCompleteSheet from './FastCompleteSheet';

beforeEach(() => { vi.spyOn(window, 'scrollTo').mockImplementation(() => {}); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const CATALOG = [
  { id: 'taurus', name: 'Taurus SC', category: 'Insecticide', default_rate: '0.2-0.8', default_unit: 'fl_oz/gal' },
  { id: 'contrac', name: 'Contrac Blox', category: 'rodenticide', default_unit: 'oz' },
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
const REPORT = 'WHAT WE FOUND\nGhost ants, and light feeding at one bait station.\n\nWHAT WE DID AND WHY\nWe treated around the outside.';
const NOTE = 'Ghost ants by the kitchen, sprayed around the outside. Station 3 had light feeding.';
const SERVICE = {
  id: 'svc-pest', customerName: 'Pat Jones', serviceType: 'Quarterly Pest Control', address: '123 Main St',
  reportFlow: true, traceEligible: true, lat: 27.4, lng: -82.5,
  alsoFinish: {
    id: 'svc-bait', customerName: 'Pat Jones', serviceType: 'Rodent Bait Stations', address: '123 Main St',
    outcomeTitle: 'Bait station visit', reportFlow: true, typedFlow: true, typedType: 'rodent_bait_station', typedSchema: SCHEMA, stationsFlow: true, traceEligible: false,
  },
};

const answer = (value) => {
  const next = value.length > 1 ? value.shift() : value[0];
  if (next instanceof Error) throw next;
  return next;
};
function makeRequest({ baitComplete = [{ success: true }], baitContext = {}, stations = STATIONS_READ } = {}) {
  const calls = [];
  const replies = [
    ['svc-pest/pest-recap/context', () => ({ ok: true, eligible: true, taurusYearly: { count: 0, high: 0, low: 0, eligible: true, year: 2026 }, reportFlow: true, service: PEST, products: CATALOG })],
    ['svc-bait/pest-recap/context', () => ({
      ok: true, eligible: false, lane: null, typedType: 'rodent_bait_station', service: BAIT, products: CATALOG,
      dosageHints: { stationBait: { productId: 'contrac', name: 'Contrac Blox', perStation: null, unit: 'each' } }, ...baitContext,
    })],
    ['/tech-rating-allowed', () => ({ allowed: true, firstVisit: false })],
    ['/tech-tips', () => ({ available: false })],
    ['/promises', () => ({ available: false, promises: [] })],
    ['/blog-posts', () => ({ available: false, posts: [] })],
    ['/photos', () => ({ photos: [] })],
    ['/treatment-zone', () => ({ enabled: true, treatmentZone: null })],
    ['svc-bait/property-map', () => REGISTRY],
    ['/admin/schedule/generate-report', () => ({ report: REPORT })],
    ['svc-pest/voice-facts', () => ({ available: true, status: 'read', areas: ['Outside'], pests: ['ghost ants'], spray: 'perimeter' })],
    ['svc-bait/typed-facts', () => stations],
    ['svc-pest/complete', () => ({ success: true })],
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
async function toReport(request) {
  render(<FastCompleteSheet service={SERVICE} request={request} onClose={() => {}} onCompleted={() => {}} />);
  await screen.findByRole('button', { name: 'Generate AI report' }, { timeout: 5000 });
}
async function generate() {
  fireEvent.change(screen.getByLabelText('Tell me about the visit'), { target: { value: NOTE } });
  await press('Generate AI report');
  await screen.findByText('Report the customer will see', {}, { timeout: 5000 });
}
const setBaitAmount = () => {
  const card = within(screen.getByRole('region', { name: 'Bait used' }));
  fireEvent.change(card.getByRole('spinbutton', { name: 'Contrac Blox' }), { target: { value: '2' } });
};

describe('pest and bait stations on one sheet', () => {
  test('one note and one button finish both, the pest visit first, each with its own product', async () => {
    const request = makeRequest();
    await toReport(request);
    expect(screen.getByRole('region', { name: 'Finishing both visits' })).toBeTruthy();
    expect(within(screen.getByRole('region', { name: 'Bait station visit' })).getByRole('button', { name: 'Customer declined' })).toBeTruthy();
    await generate();
    expect(request.body('svc-bait/typed-facts').stations).toHaveLength(3);
    expect(request.body('/generate-report').observations).toEqual(['Rodent bait station 3: consumption', '2 other rodent bait stations checked and OK']);
    expect(within(screen.getByRole('region', { name: 'Bait stations' })).getByText('3 stations, 1 flagged, the rest OK')).toBeTruthy();
    setBaitAmount();
    await press('Send and finish both');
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
      products: [{ productId: 'contrac', totalAmount: 2, applicationMethod: 'bait_placement' }],
    });
    expect(bait.body.expectedVisit).not.toEqual(pest.body.expectedVisit);
    expect(bait.body.termiteStations).toHaveLength(3);
    expect(bait.body.idempotencyKey).not.toBe(pest.body.idempotencyKey);
  });

  test('the bait station visit fails: the pest visit stays finished, and Retry sends the same request once more', async () => {
    const request = makeRequest({ baitComplete: [Object.assign(new Error('Network down'), { status: 503 }), { success: true }] });
    await toReport(request);
    await generate();
    setBaitAmount();
    await press('Send and finish both');
    await screen.findByText(/Rodent Bait Stations is not finished/, {}, { timeout: 5000 });
    await press('Retry');
    await screen.findByText('Both visits are finished.', {}, { timeout: 5000 });
    const [, first, second] = request.completes();
    expect(request.completes()).toHaveLength(3);
    expect(second).toEqual(first);
  });

  test('Leave open: only the pest visit is finished, with nothing of the other on it', async () => {
    const request = makeRequest();
    await toReport(request);
    await press('Leave open');
    expect(screen.getByText('Rodent Bait Stations stays open')).toBeTruthy();
    expect(screen.queryByRole('region', { name: 'Bait stations' })).toBeNull();
    await generate();
    await press('Send and finish');
    await screen.findByText('Rodent Bait Stations is still open.', {}, { timeout: 5000 });
    expect(request.completes().map((call) => call.path)).toEqual(['/admin/dispatch/svc-pest/complete']);
    expect(request.body('svc-bait/typed-facts')).toBeUndefined();
  });

  test('a bait station visit that changed since the schedule loaded is left out, and says why', async () => {
    const request = makeRequest({ baitContext: { service: { ...BAIT, status: 'completed' } } });
    await toReport(request);
    expect(screen.getByRole('region', { name: 'Finishing this visit only' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Leave open' })).toBeNull();
  });

  test('what the bait stations still need holds the one button', async () => {
    const request = makeRequest({ stations: { ...STATIONS_READ, values: {} } });
    await toReport(request);
    await generate();
    setBaitAmount();
    expect(screen.getByText(/Pick Bait consumption level/)).toBeTruthy();
    expect(button('Send and finish both').disabled).toBe(true);
  });

  test('bait alone is not a pest treatment: the pest visit still needs its own product', async () => {
    const request = makeRequest();
    await toReport(request);
    await generate();
    setBaitAmount();
    await press('Back');
    if (screen.queryByRole('button', { name: 'Edit' })) fireEvent.click(button('Edit'));
    fireEvent.click(screen.getByRole('button', { name: /Taurus/, pressed: true }));
    await waitFor(() => expect(screen.getByText('Select at least one product.')).toBeTruthy());
  });
});
