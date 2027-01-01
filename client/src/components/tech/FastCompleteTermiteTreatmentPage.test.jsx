// @vitest-environment jsdom
// The termite treatment as a page of a stop's Complete sheet, and as the sheet that leads a stop with no pest visit: every answer its
// own sheet requires still holds the one button, nothing the form opens with finishes it, and its completion is its own sheet's.
import React from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

vi.mock('./FastCompleteLawnStopPage', () => ({
  LawnStopPage: ({ onPart, bodyRef, note }) => {
    bodyRef.current = () => ({ technicianNotes: note, products: [{ productId: 'celsius' }], requestReview: true });
    return <button type="button" onClick={() => onPart({ touched: true, missing: '', action: null })}>Lawn photos</button>;
  },
}));
vi.mock('./TechServicePhotosModal', () => ({ default: () => null }));
vi.mock('../../pages/admin/SchedulePage', () => ({ StationMarkingStep: () => null }));

import { productLine, sprayBothTanks, tapProduct } from './productLinesTestKit';
import FastCompleteSheet from './FastCompleteSheet';
import FastCompleteTermiteTreatmentSheet from './FastCompleteTermiteTreatmentSheet';
import { validateTypedFindings } from '../../../../server/services/service-report/activity-indicators.js';

vi.setConfig({ testTimeout: 30000 });
beforeEach(() => { globalThis.indexedDB = new IDBFactory(); localStorage.clear(); vi.spyOn(window, 'scrollTo').mockImplementation(() => {}); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const STOP = { customerName: 'Pat Sample', customerId: 'cust-1', propertyId: 'prop-1', scheduledDate: '2027-01-01', address: { line1: '100 Sample Street' }, status: 'confirmed' };
const TAURUS = { id: 'taurus', name: 'Navigator SC', category: 'Insecticide', default_rate: '0.2-0.8', default_unit: 'fl_oz/gal' };
const TRELONA = { id: 'trelona', name: 'Trelona ATBS', category: 'termite bait', default_unit: 'each' };
const TREATMENT_PRODUCTS = [
  { id: 'sc', name: 'Navigator SC', category: 'termiticide / insecticide', service_lines: ['termite', 'pest'], epa_reg_number: '93182-23', formulation: 'SC' },
  { id: 'foam', name: 'Termidor Foam', category: 'termiticide', epa_reg_number: '499-563', active_ingredient: 'Fipronil 0.005%', formulation: 'liquid' },
];
const TREATMENT = { id: 'svc-tt', customerName: 'Pat Sample', serviceType: 'Termite Trenching Service', address: '100 Sample Street', typedType: 'termite_treatment' };
const LAWN = { id: 'svc-lawn', customerName: 'Pat Sample', serviceType: 'Every 6 Weeks Lawn Care', address: '100 Sample Street', typedType: 'lawn' };
const BAIT = {
  id: 'svc-bait', customerName: 'Pat Sample', serviceType: 'Termite Bait Stations', address: '100 Sample Street', reportFlow: true, typedFlow: true, stationsFlow: true, traceEligible: false,
  typedType: 'termite_bait_station',
  typedSchema: {
    type: 'termite_bait_station', label: 'Termite Bait Station Inspection',
    fields: [
      { key: 'stations_checked', label: 'Stations checked', type: 'count', required: true },
      { key: 'termite_activity', label: 'Termite activity', type: 'select', required: true, options: ['None observed', 'Active termites present'] },
      { key: 'bait_consumption', label: 'Bait consumption', type: 'select', required: true, options: ['None — bait intact', 'Light feeding'] },
    ],
  },
};
const PEST = { id: 'svc-pest', customerName: 'Pat Sample', serviceType: 'Quarterly Pest Control', address: '100 Sample Street', reportFlow: true, traceEligible: true, lat: 27.4, lng: -82.5 };
const REPORT = 'WHAT WE FOUND\nGhost ants.\n\nWHAT WE DID AND WHY\nWe treated around the outside.';
const ANTS = 'Ghost ants by the kitchen, foamed the wall void and sprayed around the outside.';

function makeRequest(treatment = {}) {
  const calls = [];
  const live = (id, serviceType, serviceKey) => ({ ...STOP, id, catalogServiceId: `cat-${id}`, serviceType, serviceKey });
  const replies = {
    'svc-pest/pest-recap/context': { ok: true, eligible: true, taurusYearly: { count: 0, high: 0, low: 0, eligible: true, eligibleHigh: true, year: 2027 }, reportFlow: true, service: live('svc-pest', 'Quarterly Pest Control', 'pest_general_quarterly'), products: [TAURUS, TRELONA] },
    'svc-bait/pest-recap/context': {
      ok: true, eligible: false, lane: null, typedType: 'termite_bait_station', service: live('svc-bait', 'Termite Bait Stations', 'termite_active_bait_quarterly'), products: [TAURUS, TRELONA],
      dosageHints: { stationBait: { productId: 'trelona', name: 'Trelona ATBS', perStation: 2, unit: 'each' } },
    },
    'svc-bait/typed-facts': {
      available: true, status: 'read', type: 'termite_bait_station', heard: {}, unclearFields: [], values: { termite_activity: 'Active termites present', bait_consumption: 'Light feeding' },
      stationRead: 'read', stationExceptions: [{ id: 'tt-1', number: 1, status: 'activity', quote: 'termites in station 1' }],
    },
    'svc-bait/property-map': {
      available: true, stationsLoaded: true, image: { url: 'map.png', width: 640, height: 340, center: { lat: 27.4, lng: -82.5 }, zoom: 20 },
      stations: [1, 2].map((n) => ({ id: `tt-${n}`, number: n, program: 'termite', label: null, geometryImage: { type: 'circle', cx: 0.4, cy: 0.5, r: 0.03 }, staleMark: false })),
    },
    'termite-treatment/fast-context': {
      enabled: true, eligible: true, reason: null, service: live('svc-tt', 'Termite Trenching Service', 'termite_trenching'), bookedWork: 'trench', wrapUp: true, products: TREATMENT_PRODUCTS, ...treatment,
    },
    '/tech-rating-allowed': { allowed: true, firstVisit: false },
    '/tech-tips': { available: false }, '/blog-posts': { available: false, posts: [] }, '/photos': { photos: [] }, '/treatment-zone': { enabled: true, treatmentZone: null },
    '/generate-report': { report: REPORT }, 'svc-pest/voice-facts': { available: true, status: 'read', areas: ['Outside'], pests: ['ghost ants'], spray: 'perimeter' },
    '/products/catalog': { products: [TAURUS] }, '/complete': { success: true },
  };
  const request = vi.fn(async (path, options) => {
    calls.push({ path, body: options?.body ? JSON.parse(options.body) : null });
    const hit = Object.keys(replies).find((suffix) => path.split('?')[0].endsWith(suffix));
    return hit ? replies[hit] : {};
  });
  const completes = () => calls.filter(({ path }) => path.endsWith('/complete'));
  return Object.assign(request, { sent: () => completes().map(({ path }) => path.split('/')[3]), bodyOf: (id) => completes().find(({ path }) => path.includes(`/${id}/`))?.body });
}

const button = (name) => screen.getByRole('button', { name });
const press = async (name) => {
  await waitFor(() => expect(button(name).disabled).toBe(false), { timeout: 5000 });
  fireEvent.click(button(name));
};
const note = (value) => fireEvent.change(screen.getByLabelText('Tell me about the visit'), { target: { value } });
const openPage = (name) => fireEvent.click(screen.getByRole('tab', { name }));
const pageNames = () => within(screen.getByRole('tablist', { name: 'Services' })).getAllByRole('tab').map((tab) => tab.textContent);
const type = (label, value) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const page = () => screen.getByRole('group', { name: 'Termite treatment' });
const notice = (answer) => fireEvent.click(within(page()).getByRole('button', { name: answer }));

// On the treatment's page, beside a pest visit. `treatment`: what its fast-context says.
async function besidePest({ treatment, others = [], text = ANTS, operatorId = 'tech-1' } = {}) {
  const request = makeRequest(treatment);
  render(<FastCompleteSheet service={{ ...PEST, alsoFinish: [...others, TREATMENT] }} operatorId={operatorId} request={request} onClose={() => {}} onCompleted={() => {}} />);
  await screen.findByRole('button', { name: 'Next' }, { timeout: 5000 });
  sprayBothTanks();
  note(text);
  openPage('Termite treatment');
  await within(page()).findByText('Notice posted?', {}, { timeout: 5000 });
  return request;
}
async function toReport() {
  await press('Done');
  await screen.findByText('Report the customer will see', {}, { timeout: 5000 });
}
async function finish() {
  await toReport();
  await press('Send and finish');
}

// Everything on file, so the form needs nothing more from the technician.
const ALL_ON_FILE = { homeFeet: 182 };

describe('beside a pest visit', () => {
  test('opened and left alone it stays open, though its feet, depth, notice and product fill in by themselves', async () => {
    const request = await besidePest({ treatment: ALL_ON_FILE });
    expect(screen.getByLabelText('Feet treated').value).toBe('182');
    expect(productLine('Navigator SC').textContent).toContain('72.8 gal');
    expect(button('Done').disabled).toBe(false);
    await finish();
    await waitFor(() => expect(request.sent()).toEqual(['svc-pest']), { timeout: 5000 });
  });

  test.each([
    ['the feet', () => type('Feet treated', '160')],
    ['the depth', () => type('Treatment depth (ft)', '2')],
    ['the trench', () => type('Trench width (in)', '8')],
    ['the notice, on the answer it opened with', () => notice('Yes')],
    ['a stronger mix', () => fireEvent.click(button('0.09%'))],
    ['a product added', () => tapProduct('Termidor Foam')],
    ['a product taken off and put back', () => { tapProduct('Navigator SC'); tapProduct('Navigator SC'); }],
  ])('a tap or a number finishes it: %s', async (_, act) => {
    await besidePest({ treatment: ALL_ON_FILE });
    expect(screen.queryByRole('button', { name: /^Leave open/ })).toBeNull();
    act();
    await screen.findByRole('button', { name: 'Leave open: Termite Trenching Service' });
  });

  test('looking at the gallons is not an answer', async () => {
    await besidePest({ treatment: ALL_ON_FILE });
    fireEvent.click(within(page()).getByRole('button', { name: 'Change amount' }));
    expect(within(page()).getByLabelText('Gallons sprayed')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^Leave open/ })).toBeNull();
  });

  test('an add-on answered there counts, and what it still needs holds Done', async () => {
    await besidePest({ treatment: { ...ALL_ON_FILE, treatmentAddons: [{ id: 'add-1', serviceName: 'Garage treatment' }] } });
    expect(screen.queryByRole('button', { name: /^Leave open/ })).toBeNull();
    fireEvent.click(within(page()).getByRole('button', { name: 'Done' }));
    await screen.findByText('Termite treatment: Add a short treatment note for Garage treatment before closing');
  });

  test('each answer its own sheet requires holds Done', async () => {
    await besidePest();
    const waitsFor = async (line) => {
      await screen.findByText(`Termite treatment: ${line}`);
      expect(button('Done').disabled).toBe(true);
    };
    notice('No');
    await waitsFor('Enter the feet treated.');
    type('Feet treated', '160');
    await waitsFor('Post the notice, then tap Yes.');
    type('Treatment depth (ft)', '');
    await waitsFor('Enter the treatment depth.');
    type('Treatment depth (ft)', '1');
    tapProduct('Navigator SC');
    await waitsFor('Pick the product you applied.');
    tapProduct('Termidor Foam');
    await waitsFor('Enter the amount for Termidor Foam.');
    fireEvent.change(within(productLine('Termidor Foam')).getByLabelText('How much?'), { target: { value: '20' } });
    await waitsFor('Post the notice, then tap Yes.');
    notice('Yes');
    await waitFor(() => expect(button('Done').disabled).toBe(false));
  });

  test('the pest visit’s foam for ants leaves the treatment a trench job, which still needs its feet', async () => {
    await besidePest({ text: 'Foamed the wall void for ants. Spot treated the kitchen.' });
    notice('Yes');
    await screen.findByText('Termite treatment: Enter the feet treated.');
    expect(productLine('Termidor Foam').textContent).toContain('Not used');
  });

  test('a note that says it was done waits for its page, then for what the record needs', async () => {
    const request = makeRequest();
    render(<FastCompleteSheet service={{ ...PEST, alsoFinish: [TREATMENT, LAWN] }} request={request} onClose={() => {}} onCompleted={() => {}} />);
    await screen.findByRole('button', { name: 'Next' }, { timeout: 5000 });
    sprayBothTanks();
    note(`${ANTS} Trenched around the whole house.`);
    openPage('Lawn');
    await screen.findByText('Termite treatment: Loading…');
    expect(button('Done').disabled).toBe(true);
    openPage('Termite treatment');
    await screen.findByLabelText('Feet treated', {}, { timeout: 5000 });
    openPage('Lawn');
    await screen.findByText('Termite treatment: Enter the feet treated.');
    expect(button('Done').disabled).toBe(true);
  });

  test('what was entered is still there, and still counts, when the sheet is opened again', async () => {
    await besidePest({ treatment: ALL_ON_FILE });
    notice('Yes');
    await screen.findByRole('button', { name: /^Leave open/ });
    cleanup();
    await besidePest({ treatment: ALL_ON_FILE });
    await screen.findByRole('button', { name: 'Leave open: Termite Trenching Service' });
  });

  test('a termite bait station visit there too: trenching finishes only the treatment, and its own products go with it', async () => {
    const request = await besidePest({ treatment: ALL_ON_FILE, others: [BAIT], text: 'Ghost ants by the kitchen, sprayed outside. Trenched around the house for termites.' });
    expect(pageNames()).toEqual(['Pest', 'Termite', 'Termite treatment']);
    await toReport();
    expect(screen.getByText('Termite Bait Stations stays open')).toBeTruthy();
    expect(screen.queryByText('Termite Trenching Service stays open')).toBeNull();
    await press('Send and finish');
    await screen.findByText('Termite Bait Stations is still open.', {}, { timeout: 5000 });
    await waitFor(() => expect(request.sent()).toEqual(['svc-pest', 'svc-tt']), { timeout: 5000 });
    expect(request.bodyOf('svc-pest').products.map(({ productId }) => productId)).toEqual(['taurus']);
    expect(request.bodyOf('svc-tt').products.map(({ productId }) => productId)).toEqual(['sc']);
  });

  test('termites seen at a station leave the treatment open', async () => {
    await besidePest({ treatment: ALL_ON_FILE, others: [BAIT], text: 'Ghost ants by the kitchen. Termites in station 1.' });
    await toReport();
    expect(screen.getByText('Termite Trenching Service stays open')).toBeTruthy();
    expect(screen.queryByText('Termite Bait Stations stays open')).toBeNull();
  });

  test('its completion is the one its own sheet sends', async () => {
    const TEXT = 'Trenched around the foundation for subterranean termites.';
    const answerForm = async () => {
      type('Feet treated', '160');
      fireEvent.click(button('0.09%'));
      fireEvent.click(button('Yes'));
    };
    const own = makeRequest();
    render(<FastCompleteTermiteTreatmentSheet service={TREATMENT} request={own} operatorId="tech-1" onClose={() => {}} onCompleted={() => {}} />);
    await screen.findByLabelText('Feet treated', {}, { timeout: 5000 });
    note(TEXT);
    await answerForm();
    await press('Send and finish');
    await waitFor(() => expect(own.sent()).toEqual(['svc-tt']), { timeout: 5000 });
    cleanup();
    globalThis.indexedDB = new IDBFactory();

    const request = await besidePest({ text: TEXT });
    await answerForm();
    await finish();
    await waitFor(() => expect(request.sent()).toEqual(['svc-pest', 'svc-tt']), { timeout: 5000 });
    // The stop's: the key of the send, and the choices the pest visit's sheet makes once.
    const LEADS_OWN = ['idempotencyKey', 'sendCompletionSms', 'includePayLink', 'requestReview', 'reviewTiming', 'customerInteraction', 'techTips', 'backfill'];
    const ofTreatment = (body) => Object.fromEntries(Object.entries(body).filter(([key]) => !LEADS_OWN.includes(key)));
    const sent = request.bodyOf('svc-tt');
    expect(ofTreatment(sent)).toEqual(ofTreatment(own.bodyOf('svc-tt')));
    expect(sent.requestReview).toBe(false);
    expect(sent.structuredFindings.values).toMatchObject({ posted_notice: 'Yes', treatment_depth_ft: '1', percent_solution: '0.09%', trench_size: '6 in wide × 6 in deep' });
    expect(validateTypedFindings({ type: 'termite_treatment', values: sent.structuredFindings.values, expectedType: 'termite_treatment', enforceRequired: true })).toEqual({ ok: true, errors: [], missing: [] });
    expect(sent.products).toEqual([expect.objectContaining({ productId: 'sc', totalAmount: 76.8, areaValue: 160, areaUnit: 'linear_ft' })]);
  });
});

describe('leading a stop with a lawn and no pest visit', () => {
  const lead = async () => {
    const request = makeRequest({ wrapUp: false });
    render(<FastCompleteTermiteTreatmentSheet service={{ ...TREATMENT, alsoFinish: [LAWN] }} request={request} operatorId="tech-1" onClose={() => {}} onCompleted={() => {}} />);
    await screen.findByLabelText('Feet treated', {}, { timeout: 5000 });
    return request;
  };
  test('what its record needs holds the one button; then each is its own completion', async () => {
    const request = await lead();
    expect(pageNames()).toEqual(['Termite treatment', 'Lawn']);
    note('Spot treated the weeds. Trenched around the house for subterranean termites.');
    await press('Next');
    fireEvent.click(await screen.findByRole('button', { name: 'Lawn photos' }, { timeout: 5000 }));
    await screen.findByText('Enter the feet treated.');
    expect(button('Send and finish').disabled).toBe(true);
    openPage('Termite treatment');
    type('Feet treated', '160');
    notice('No');
    openPage('Lawn');
    await screen.findByText('Post the notice, then tap Yes.');
    openPage('Termite treatment');
    notice('Yes');
    openPage('Lawn');
    await press('Send and finish');
    await screen.findByText('Both visits are finished.', {}, { timeout: 5000 });
    expect(request.sent()).toEqual(['svc-tt', 'svc-lawn']);
    const body = request.bodyOf('svc-tt');
    expect(body.alsoFinish).toBeUndefined();
    expect(body.structuredFindings.values).toMatchObject({ treatment_method: 'Trenching', posted_notice: 'Yes' });
    expect(request.bodyOf('svc-lawn')).toMatchObject({ products: [{ productId: 'celsius' }], requestReview: false });
  });

  test('the lawn’s spot spraying never turns a trench job into one that needs no feet or notice', async () => {
    await lead();
    note('Spot treated the weeds by the garage.');
    expect(screen.getByLabelText('Feet treated')).toBeTruthy();
  });
});
