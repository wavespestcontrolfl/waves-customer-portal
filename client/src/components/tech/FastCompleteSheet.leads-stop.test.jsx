// @vitest-environment jsdom
// A visit of its own kind on the pest sheet (a typed, lane, Bora-Care or bait station visit) leads a stop with no plain pest visit
// (owner 2027-01-01): the other services are its next pages, and its own record, products and holds are as they are alone.
import React from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

vi.mock('./TechTreatmentZoneModal', () => ({ default: () => <div role="dialog" aria-label="Tracer" /> }));
vi.mock('./TechServicePhotosModal', () => ({ default: () => <div role="dialog" aria-label="Photo manager" /> }));
vi.mock('../../pages/admin/SchedulePage', () => ({ StationMarkingStep: () => null }));
// The lawn page's own form is tested in FastCompleteLawnSheet.test.jsx; here, what the stop's sheet does with its answers.
vi.mock('./FastCompleteLawnStopPage', () => ({
  LawnStopPage: ({ onPart, bodyRef, note, products }) => {
    bodyRef.current = () => ({ technicianNotes: note, products: [{ productId: 'celsius' }], sendCompletionSms: true, requestReview: true });
    return (
      <>
        <button type="button" onClick={() => onPart({ touched: true, missing: '', action: null })}>Feed the lawn</button>
        <output aria-label="Lawn products">{products?.length}</output>
      </>
    );
  },
}));

import FastCompleteSheet from './FastCompleteSheet';
import { pestPageOf } from './FastCompleteStopSheet';
import { pickProduct } from './productLinesTestKit';

beforeEach(() => { globalThis.indexedDB = new IDBFactory(); vi.spyOn(window, 'scrollTo').mockImplementation(() => {}); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const CATALOG = [
  { id: 'gel', name: 'Example Roach Gel', category: 'Insecticide' },
  { id: 'bora', name: 'Bora-Care', epa_reg: '64405-1', category: 'termiticide', default_rate: '1', default_unit: 'gal/gal' },
  { id: 'contrac', name: 'Contrac Blox', category: 'rodenticide', default_unit: 'oz' },
];
const ROACH_SCHEMA = {
  type: 'cockroach', label: 'Cockroach Treatment',
  fields: [
    { key: 'species', label: 'Species', type: 'select', required: true, options: ['German', 'American'] },
    { key: 'activity_level', label: 'Activity level', type: 'select', required: true, options: ['None observed', 'Low', 'Heavy'] },
    { key: 'areas_treated', label: 'Areas treated', type: 'chips', options: ['Kitchen', 'Bathrooms'] },
  ],
  activity: { label: 'Roach Activity', deriveField: 'activity_level', deriveScores: { 'None observed': 0, Low: 2, Heavy: 4 } },
};
const BAIT_SCHEMA = {
  type: 'rodent_bait_station', label: 'Rodent Bait Station Check',
  fields: [
    { key: 'stations_checked', label: 'Stations checked', type: 'count', required: true },
    { key: 'bait_consumption', label: 'Bait consumption level', type: 'select', required: true, options: ['None', 'Light', 'Heavy'] },
  ],
  activity: { label: 'Bait Station Activity', deriveField: 'bait_consumption', deriveScores: { None: 0, Light: 2, Heavy: 4 } },
};
const LAWN = { id: 'svc-lawn', customerName: 'Pat Jones', serviceType: 'Lawn Care', address: '123 Main St', typedType: 'lawn' };
const LEAD = { id: 'svc-lead', customerName: 'Pat Jones', address: '123 Main St', reportFlow: true, traceEligible: false, lat: 27.4, lng: -82.5 };
const ROACH = { ...LEAD, serviceType: 'Cockroach Control', typedFlow: true, typedType: 'cockroach', typedSchema: ROACH_SCHEMA };
const BEE = { ...LEAD, serviceType: 'Bee & Wasp Removal', laneFlow: true, laneKey: 'bee_wasp_removal' };
const BORA = { ...LEAD, serviceType: 'Bora-Care Treatment', boraCareFlow: true };
const BAIT = { ...LEAD, serviceType: 'Rodent Bait Stations', typedFlow: true, typedType: 'rodent_bait_station', typedSchema: BAIT_SCHEMA, stationsFlow: true };
const READ = { available: true, status: 'read', type: 'cockroach', heard: {}, unclearFields: [], values: { species: 'German', activity_level: 'Heavy', areas_treated: 'Kitchen' } };
const BAIT_READ = {
  available: true, status: 'read', type: 'rodent_bait_station', heard: {}, unclearFields: [], values: { bait_consumption: 'Light' },
  stationRead: 'read', stationExceptions: [{ id: 'st-2', number: 2, status: 'activity', quote: 'station 2 had light feeding' }],
};
const STATION = { program: 'rodent', label: null, geometryImage: { type: 'circle', cx: 0.4, cy: 0.5, r: 0.03 }, staleMark: false };

function makeRequest({ service, facts = READ, context = {} }) {
  const completes = [];
  const replies = [
    ['svc-lead/pest-recap/context', () => ({
      ok: true, eligible: false, lane: service.laneKey || null, ...(service.typedType ? { typedType: service.typedType } : {}), ...(service.boraCareFlow ? { boraCare: true } : {}), products: CATALOG,
      service: { id: 'svc-lead', customerName: 'Pat Jones', customerId: 'cust-1', propertyId: 'prop-1', catalogServiceId: 'cat-1', scheduledDate: '2027-01-04', status: 'confirmed', serviceType: service.serviceType, address: { line1: '123 Main St' } },
      // Alone, such a visit's send waits a minute (Undo); with others to send after it, it goes at once.
      undoSend: { enabled: true, seconds: 60 }, ...context,
    })],
    ['/property-map', () => ({ available: true, stationsLoaded: true, image: { url: 'map.png', width: 640, height: 340, center: { lat: 27.4, lng: -82.5 }, zoom: 20 }, stations: [1, 2].map((n) => ({ ...STATION, id: `st-${n}`, number: n })) })],
    ['/typed-facts', () => facts], ['/lane-facts', () => facts],
    ['/tech-rating-allowed', () => ({ allowed: false })], ['/tech-tips', () => ({ available: false })], ['/blog-posts', () => ({ available: false, posts: [] })],
    ['/photos', () => ({ photos: [] })], ['/treatment-zone', () => ({ enabled: true, treatmentZone: null })],
    ['/generate-report', () => ({ report: 'WHAT WE FOUND\nActivity.\n\nWHAT WE DID AND WHY\nWe treated it.' })],
  ];
  const request = vi.fn(async (path, options) => {
    if (path.endsWith('/complete')) { completes.push({ visit: path.split('/')[3], body: JSON.parse(options.body) }); return { success: true }; }
    const hit = replies.find(([suffix]) => path.split('?')[0].endsWith(suffix));
    return hit ? hit[1]() : {};
  });
  return Object.assign(request, { completes });
}

const button = (name) => screen.getByRole('button', { name });
const press = async (name) => {
  await waitFor(() => expect(button(name).disabled).toBe(false), { timeout: 5000 });
  fireEvent.click(button(name));
};
const pageNames = () => within(screen.getByRole('tablist', { name: 'Services' })).getAllByRole('tab').map((tab) => tab.textContent);
const ownPage = (name) => within(screen.getAllByRole('group', { name })[0]);
async function open(service, options = {}) {
  const request = makeRequest({ service, ...options });
  render(<FastCompleteSheet service={{ ...service, alsoFinish: [LAWN] }} request={request} onClose={() => {}} onCompleted={() => {}} />);
  await screen.findByRole('tablist', { name: 'Services' }, { timeout: 10000 });
  return request;
}
async function toReport(note, { lawn = true } = {}) {
  fireEvent.change(screen.getByLabelText('Tell me about the visit'), { target: { value: note } });
  await press('Next');
  const feed = await screen.findByRole('button', { name: 'Feed the lawn' }, { timeout: 5000 });
  if (lawn) fireEvent.click(feed);
  await press('Done');
  await screen.findByText('Report the customer will see', {}, { timeout: 5000 });
}
const sentAll = (request, visits) => waitFor(() => expect(request.completes.map(({ visit }) => visit)).toEqual(visits), { timeout: 5000 });

describe('a cockroach visit leads the stop’s lawn', () => {
  const NOTE = 'German roaches, heavy behind the fridge. Gel bait in the kitchen.';

  test('one button sends both in turn, each with its own record and products', async () => {
    const request = await open(ROACH);
    expect(pageNames()).toEqual(['Roach', 'Lawn']);
    await waitFor(() => expect(screen.getByLabelText('Tell me about the visit').disabled).toBe(false));
    pickProduct('Example Roach Gel');
    fireEvent.change(within(screen.getByRole('group', { name: 'Example Roach Gel' })).getByLabelText('How much?'), { target: { value: '2' } });
    await toReport(NOTE);
    // What was heard is checked where it is alone: under the report.
    expect(screen.getByRole('region', { name: 'Cockroach Treatment details' })).toBeTruthy();
    await press('Send and finish');
    await sentAll(request, ['svc-lead', 'svc-lawn']);
    await screen.findByText('Both visits are finished.', {}, { timeout: 5000 });
    const [roach, lawn] = request.completes.map(({ body }) => body);
    expect(roach).toMatchObject({ structuredFindings: { type: 'cockroach', values: { species: 'German', activity_level: 'Heavy' } } });
    expect(roach.products.map(({ productId }) => productId)).toEqual(['gel']);
    expect(roach).not.toHaveProperty('alsoFinish');
    expect(lawn).toMatchObject({ products: [{ productId: 'celsius' }], requestReview: false, technicianNotes: NOTE });
    expect(lawn).not.toHaveProperty('structuredFindings');
    expect(request.mock.calls.map(([path]) => path).filter((path) => path.includes('pest-recap/context'))).toEqual(['/admin/dispatch/svc-lead/pest-recap/context?include=common_products,lawn_products']);
  });

  test('an answer its form still needs holds the button, and is picked under the report', async () => {
    const request = await open(ROACH, { facts: { ...READ, values: { activity_level: 'Heavy' } } });
    await toReport(NOTE);
    await screen.findByText('Pick Species: tap Change beside it.');
    expect(button('Send and finish').disabled).toBe(true);
    const card = within(screen.getByRole('region', { name: 'Cockroach Treatment details' }));
    fireEvent.click(card.getByRole('button', { name: 'Change Species' }));
    fireEvent.click(card.getByRole('button', { name: 'German' }));
    await press('Rewrite');
    await press('Send and finish');
    await sentAll(request, ['svc-lead', 'svc-lawn']);
    expect(request.completes[0].body.structuredFindings.values.species).toBe('German');
  });

  test('a lawn nobody touched or mentioned stays open', async () => {
    const request = await open(ROACH);
    await toReport(NOTE, { lawn: false });
    expect(screen.getByText('Lawn Care stays open')).toBeTruthy();
    await press('Send and finish');
    await sentAll(request, ['svc-lead']);
  });
});

test('a bee and wasp visit leads with its own record', async () => {
  const facts = {
    available: true, status: 'read', lane: 'bee_wasp_removal', areas: [{ area: 'Eaves / soffit', quote: 'under the eaves' }], unclearGroups: [],
    findings: [
      { group: 'stinging_insect_identification', value: 'Paper wasp', quote: 'paper wasp' }, { group: 'nest_type', value: 'Exposed paper nest', quote: 'nest' },
      { group: 'nest_activity', value: 'Active', quote: 'active' },
    ],
    actions: [{ action: 'Nest physically removed', quote: 'removed' }],
  };
  const request = await open(BEE, { facts });
  expect(pageNames()).toEqual(['Bee & wasp', 'Lawn']);
  await toReport('Removed an active paper wasp nest under the eaves.');
  expect(screen.getByRole('region', { name: /details$/ })).toBeTruthy();
  await press('Send and finish');
  await sentAll(request, ['svc-lead', 'svc-lawn']);
  expect(JSON.stringify(request.completes[0].body.structuredObservations)).toContain('Active');
});

test('a Bora-Care visit leads with its own line on its own page', async () => {
  const boraCare = { atticFloorSqFt: 1554, atticSource: 'accepted_estimate', mixGalPerAtticSqFt: 13.6 / 1554, estimatedConcentrateGal: 6.8, estimatedFinishedGal: 13.6, dilutionLabel: '1:1 mix' };
  const request = await open(BORA, { context: { dosageHints: { boraCare } } });
  expect(pageNames()).toEqual(['Bora-Care', 'Lawn']);
  const own = ownPage('Bora-Care');
  fireEvent.change(await own.findByLabelText(/^Attic floor, sq ft/), { target: { value: '1000' } });
  await toReport('Sprayed the attic.');
  await press('Send and finish');
  await sentAll(request, ['svc-lead', 'svc-lawn']);
  const [bora, lawn] = request.completes.map(({ body }) => body);
  expect(bora.boraCare).toMatchObject({ atticFloorSqFt: 1000 });
  expect(lawn).not.toHaveProperty('boraCare');
});

describe('a bait station visit leads the stop’s lawn', () => {
  const context = { dosageHints: { stationBait: { productId: 'contrac', name: 'Contrac Blox', perStation: null, unit: 'each' } } };
  const NOTE = 'Station 2 had light feeding.';

  test('its stations and its bait are on its own page, and go on its own completion', async () => {
    const request = await open(BAIT, { facts: BAIT_READ, context });
    expect(pageNames()).toEqual(['Rodent', 'Lawn']);
    fireEvent.change(ownPage('Rodent').getByRole('spinbutton', { name: 'Contrac Blox' }), { target: { value: '2' } });
    await toReport(NOTE);
    expect(screen.getByRole('region', { name: 'Rodent Bait Station Check details' })).toBeTruthy();
    await press('Send and finish');
    await sentAll(request, ['svc-lead', 'svc-lawn']);
    const [bait, lawn] = request.completes.map(({ body }) => body);
    expect(bait.products.map(({ productId, totalAmount }) => [productId, Number(totalAmount)])).toEqual([['contrac', 2]]);
    expect(bait.termiteStations).toHaveLength(2);
    expect(bait).not.toHaveProperty('finishedWith');
    expect(lawn).not.toHaveProperty('termiteStations');
  });

  test('bait the note’s read put on with no amount is asked for under the report', async () => {
    const request = await open(BAIT, { facts: BAIT_READ, context });
    await toReport(NOTE);
    await screen.findAllByText('Enter the amount for Contrac Blox.');
    fireEvent.change(within(screen.getByRole('region', { name: 'Bait used' })).getByRole('spinbutton', { name: 'Contrac Blox' }), { target: { value: '1' } });
    await press('Rewrite');
    await press('Send and finish');
    await sentAll(request, ['svc-lead', 'svc-lawn']);
  });

  // As alone: the report then keeps its standard wording, which the full form sends.
  test('nothing eaten still needs the Full form, and sends neither visit', async () => {
    const request = await open(BAIT, { facts: { ...BAIT_READ, values: { bait_consumption: 'None' }, stationExceptions: [] }, context });
    await toReport('All stations fine.');
    expect(screen.getByText(/^Nothing was found on this record/)).toBeTruthy();
    expect(button('Send and finish').disabled).toBe(true);
    expect(button('Full form').disabled).toBe(false);
    expect(request.completes).toEqual([]);
  });
});

test.each([
  ['Pest', { ...LEAD, serviceType: 'Quarterly Pest Control', typedType: null, laneKey: null }], ['Roach', ROACH], ['Bee & wasp', BEE], ['Bora-Care', BORA], ['Rodent', BAIT],
  ['Exclusion', { typedType: 'rodent_exclusion' }], ['Web sweep', { laneKey: 'area_addon_web_sweep' }], ['A new form', { typedType: 'later', serviceType: 'A new form' }],
])('its page reads %s', (label, service) => expect(pestPageOf(service)).toEqual({ key: 'pest', label }));
