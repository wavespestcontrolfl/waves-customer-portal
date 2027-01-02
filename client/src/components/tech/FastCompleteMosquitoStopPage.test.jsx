// @vitest-environment jsdom
// The mosquito visit and the termite inspection as a page of a stop's Complete service sheet, beside a pest visit or leading a stop
// with none (owner 2027-01-01): what finishes each, what holds the one button, and that each is sent as its own sheet sends it.
import React from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

vi.mock('../../lib/service-photo-recovery', async (original) => ({ ...(await original()), getServicePhotos: async () => ({ staged: true, photos: [] }) }));
vi.mock('./TechTreatmentZoneModal', () => ({ default: () => null }));
vi.mock('./TechServicePhotosModal', () => ({ default: () => null }));
vi.mock('../../pages/admin/SchedulePage', () => ({ StationMarkingStep: () => null }));

import { amountIn, productLine, sprayBothTanks, tapGallons, tapProduct } from './productLinesTestKit';
import FastCompleteSheet from './FastCompleteSheet';
import FastCompleteMosquitoSheet from './FastCompleteMosquitoSheet';
import FastCompleteTermiteInspectionSheet from './FastCompleteTermiteInspectionSheet';

vi.setConfig({ testTimeout: 30000 });
beforeEach(() => { globalThis.indexedDB = new IDBFactory(); localStorage.clear(); vi.spyOn(window, 'scrollTo').mockImplementation(() => {}); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const STOP = { customerName: 'Pat Sample', customerId: 'cust-1', propertyId: 'prop-1', scheduledDate: '2026-12-24', address: { line1: '100 Sample Street' }, status: 'confirmed' };
const sheetRow = (id, serviceType, more) => ({ id, customerName: 'Pat Sample', serviceType, address: '100 Sample Street', ...more });
const MOSQUITO = sheetRow('svc-m', 'Mosquito Control', { typedType: 'mosquito' });
const INSPECTION = sheetRow('svc-i', 'Termite Inspection Service', { typedType: 'termite_inspection', inspectionCredit: true });
const PEST = sheetRow('svc-pest', 'Quarterly Pest Control', { reportFlow: true, traceEligible: true, lat: 27.4, lng: -82.5, alsoFinish: [INSPECTION, MOSQUITO] });
const PRODUCTS = [
  { id: 'poly', name: 'Adjourn SC', category: 'insecticide' }, { id: 'tekko', name: 'Tekko Pro IGR', category: 'IGR' },
  { id: 'dunk', name: 'Summit Mosquito Dunk Tablets', category: 'mosquito' }, { id: 'bits', name: 'Mosquito Bits', category: 'mosquito', service_lines: ['mosquito'] },
];
const DUNKS = 'Summit Mosquito Dunk Tablets';
const PEST_NOTE = 'Ghost ants by the kitchen, sprayed around the outside. Mosquitoes were bad in the back yard.';
const CLEAR = 'No termites. Checked everywhere.';

function makeRequest(mosquito = {}) {
  const sent = [];
  const replies = [
    ['svc-m/mosquito/fast-context', { enabled: true, eligible: true, service: { ...STOP, id: 'svc-m', catalogServiceId: 'cat-m', serviceType: 'Mosquito Control' }, wrapUp: false, products: PRODUCTS, typed: false, yardSqft: 6500, ...mosquito }],
    ['svc-i/termite-inspection/fast-context', { enabled: true, eligible: true, service: { ...STOP, id: 'svc-i', catalogServiceId: 'cat-i', serviceType: 'Termite Inspection Service' }, wrapUp: false }],
    ['svc-pest/pest-recap/context', {
      ok: true, eligible: true, taurusYearly: { count: 0, high: 0, low: 0, eligible: true, eligibleHigh: true, year: 2026 }, reportFlow: true,
      service: { ...STOP, id: 'svc-pest', catalogServiceId: 'cat-1', serviceType: 'Quarterly Pest Control', serviceKey: 'pest_general_quarterly' },
      products: [{ id: 'taurus', name: 'Navigator SC', category: 'Insecticide', default_rate: '0.2-0.8', default_unit: 'fl_oz/gal' }],
    }],
    ['/tech-rating-allowed', { allowed: true, firstVisit: false }],
    ['/tech-tips', { available: false }],
    ['/blog-posts', { available: false, posts: [] }],
    ['/photos', { photos: [] }],
    ['/treatment-zone', { enabled: true, treatmentZone: null }],
    ['/generate-report', { report: 'WHAT WE FOUND\nGhost ants.\n\nWHAT WE DID AND WHY\nWe treated around the outside.' }],
    ['/voice-facts', { available: true, status: 'read', areas: ['Outside'], pests: ['ghost ants'], spray: 'perimeter' }],
    ['/complete', { success: true }],
  ];
  const request = vi.fn(async (path, options) => {
    if (path.endsWith('/complete')) sent.push({ id: path.split('/')[3], body: JSON.parse(options.body) });
    return replies.find(([suffix]) => path.split('?')[0].endsWith(suffix))?.[1] || {};
  });
  return Object.assign(request, { sent, ids: () => sent.map(({ id }) => id), bodyOf: (id) => sent.find((one) => one.id === id)?.body });
}

const SHEETS = { 'svc-pest': FastCompleteSheet, 'svc-m': FastCompleteMosquitoSheet, 'svc-i': FastCompleteTermiteInspectionSheet };
async function open(service, mosquito) {
  const request = makeRequest(mosquito);
  const Sheet = SHEETS[service.id];
  render(<Sheet service={service} request={request} operatorId="tech-a" onClose={() => {}} onCompleted={() => {}} />);
  await screen.findByRole('button', { name: /^(Next|Send and finish)$/ }, { timeout: 5000 });
  if (service === PEST) sprayBothTanks();
  return request;
}
const note = (value) => fireEvent.change(document.querySelector('.tech-visit-form textarea'), { target: { value } });
const openPage = async (name, shows) => { fireEvent.click(screen.getByRole('tab', { name })); await screen.findByText(shows, {}, { timeout: 5000 }); };
const openMosquito = () => openPage('Mosquito', 'Square feet to spray');
const openInspection = () => openPage('Termite inspection', 'Notice posted?');
const notice = (name) => fireEvent.click(within(screen.getByRole('heading', { name: 'Notice posted?' }).closest('section')).getByRole('button', { name }));
const press = async (name) => {
  await waitFor(() => expect(screen.getByRole('button', { name }).disabled).toBe(false), { timeout: 5000 });
  fireEvent.click(screen.getByRole('button', { name }));
};
async function finish(request, ids, { report = false } = {}) {
  if (report) {
    await press('Done');
    await screen.findByText('Report the customer will see', {}, { timeout: 5000 });
  }
  await press('Send and finish');
  await waitFor(() => expect(request.ids()).toEqual(ids), { timeout: 5000 });
}
const staysOpen = (name) => screen.queryByText(`${name} stays open`);
// Leave open is on a page only once its visit will be finished.
const finishes = (name) => !!screen.queryByRole('button', { name: `Leave open: ${name}`, hidden: true });
const yard = (value) => fireEvent.change(screen.getByLabelText('Square feet to spray'), { target: { value } });

describe('beside a pest visit', () => {
  test('both pages opened and left alone: both visits stay open and hold nothing', async () => {
    const request = await open(PEST);
    note(PEST_NOTE);
    await openInspection();
    await openMosquito();
    expect([finishes('Mosquito Control'), finishes('Termite Inspection Service')]).toEqual([false, false]);
    await press('Done');
    await screen.findByText('Report the customer will see', {}, { timeout: 5000 });
    expect(staysOpen('Mosquito Control')).toBeTruthy();
    expect(staysOpen('Termite Inspection Service')).toBeTruthy();
    await finish(request, ['svc-pest']);
  });

  test.each([
    ['gallons tapped', () => tapGallons('Adjourn SC', '2')],
    ['the planned gallons tapped', () => fireEvent.click(productLine('Adjourn SC').querySelector('.tech-gallons-planned'))],
    ['an amount typed', () => fireEvent.change(amountIn(productLine('Tekko Pro IGR')), { target: { value: '3' } })],
    ['a product taken off', () => tapProduct('Tekko Pro IGR')],
    ['a product put on', () => tapProduct(DUNKS)],
    ['a product added', () => {
      const page = within(screen.getByRole('group', { name: 'Mosquito' }));
      fireEvent.change(page.getByLabelText('Search products'), { target: { value: 'Mosquito Bits' } });
      fireEvent.click(within(page.getByRole('group', { name: 'Matching products' })).getAllByRole('button', { name: /^Mosquito Bits/ })[0]);
      fireEvent.change(amountIn(productLine('Mosquito Bits')), { target: { value: '1' } });
    }],
    ['a yard size typed', () => yard('5000')],
    ['a product tapped off and on again', () => { tapProduct('Adjourn SC'); tapProduct('Adjourn SC'); }],
  ])('%s finishes the mosquito visit, and only it', async (_, act) => {
    const request = await open(PEST);
    note(PEST_NOTE);
    await openMosquito();
    act();
    await waitFor(() => expect(finishes('Mosquito Control')).toBe(true));
    expect(finishes('Termite Inspection Service')).toBe(false);
    await finish(request, ['svc-pest', 'svc-m'], { report: true });
    expect(request.bodyOf('svc-m')).toMatchObject({ requestReview: false, technicianNotes: PEST_NOTE });
    expect(request.bodyOf('svc-pest').products.map(({ productId }) => productId)).toEqual(['taurus']);
  });

  test('what the mosquito page still needs holds the button by its name, until it is left open', async () => {
    const request = await open(PEST);
    note(PEST_NOTE);
    await openMosquito();
    tapProduct(DUNKS);
    fireEvent.change(amountIn(productLine(DUNKS)), { target: { value: '0' } });
    await screen.findByText('Mosquito: How many dunks did you use?');
    expect(screen.getByRole('button', { name: 'Done' }).disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Leave open: Mosquito Control' }));
    await finish(request, ['svc-pest'], { report: true });
  });

  test.each([
    ['the notice it opened on', () => notice('Yes')],
    ['the credit turned off', () => fireEvent.click(screen.getByRole('switch', { name: /Credit this inspection/ }))],
  ])('%s finishes the inspection once the note says what was found', async (_, act) => {
    const request = await open(PEST);
    note(PEST_NOTE);
    await openInspection();
    act();
    await openMosquito();
    await screen.findByText('Termite inspection: Say in your note: no termites, old damage, or live termites.');
    note(`${PEST_NOTE} ${CLEAR}`);
    await finish(request, ['svc-pest', 'svc-i'], { report: true });
    expect(request.bodyOf('svc-i').structuredFindings.values).toMatchObject({ activity_status: 'No activity', areas_not_inspected: 'None', inspection_notice_affixed: 'Yes' });
  });

  test('each record leaves out what the note says of the other visits', async () => {
    const request = await open(PEST);
    note(`Sprayed the lanai for ants. Old damage from rats in the attic. Did the termite inspection. ${CLEAR} Sprayed the fence line for mosquitoes.`);
    await openInspection();
    await openMosquito();
    await finish(request, ['svc-pest', 'svc-i', 'svc-m'], { report: true });
    const { values } = request.bodyOf('svc-i').structuredFindings;
    expect(values).toMatchObject({ activity_status: 'No activity', termite_type: 'None observed' });
    expect(values).not.toHaveProperty('infestation_extent');
    expect(JSON.stringify(request.bodyOf('svc-m').areasServiced)).not.toMatch(/Lanai/);
  });

  test('a notice not posted holds the button', async () => {
    await open(PEST);
    note(`${PEST_NOTE} ${CLEAR}`);
    await openInspection();
    notice('No');
    await openMosquito();
    await screen.findByText('Termite inspection: Post the notice, then tap Yes.');
  });

  test('the note alone finishes both', async () => {
    const request = await open(PEST);
    note(`${PEST_NOTE} Did the termite inspection. ${CLEAR} Did the mosquito spray.`);
    await openInspection();
    await openMosquito();
    await finish(request, ['svc-pest', 'svc-i', 'svc-m'], { report: true });
  });
});

describe('what was entered before the page was closed', () => {
  const reopen = async (act) => {
    await open(PEST);
    await openInspection();
    await openMosquito();
    act();
    cleanup();
    await open(PEST);
    await openInspection();
    await openMosquito();
  };
  test('still counts', async () => {
    await reopen(() => { yard('5000'); });
    expect(screen.getByLabelText('Square feet to spray').value).toBe('5000');
    await waitFor(() => expect(finishes('Mosquito Control')).toBe(true));
    expect(finishes('Termite Inspection Service')).toBe(false);
  });
  test('an answer that changed nothing still counts', async () => {
    await reopen(() => { fireEvent.click(screen.getByRole('tab', { name: 'Termite inspection' })); notice('Yes'); });
    await waitFor(() => expect(finishes('Termite Inspection Service')).toBe(true));
    expect(finishes('Mosquito Control')).toBe(false);
  });
  test('the note alone is not work on a page', async () => {
    await reopen(() => { fireEvent.click(document.querySelector('.tech-service-pages [aria-label="Mosquito"]')); note(PEST_NOTE); });
    expect(finishes('Mosquito Control')).toBe(false);
    expect(finishes('Termite Inspection Service')).toBe(false);
  });
  test('on the visit’s own sheet, too', async () => {
    await open(MOSQUITO);
    fireEvent.click(document.querySelector('.tech-visit-form'));
    fireEvent.pointerDown(screen.getByLabelText('Square feet to spray'));
    fireEvent.input(screen.getByLabelText('Square feet to spray'), { target: { value: '5000' } });
    cleanup();
    await open(PEST);
    await openMosquito();
    await waitFor(() => expect(finishes('Mosquito Control')).toBe(true));
  });
});

describe('leading a stop with no pest visit', () => {
  const LEAD = { ...MOSQUITO, alsoFinish: [INSPECTION] };
  test('one button sends the mosquito visit, then the inspection', async () => {
    const request = await open(LEAD);
    expect(screen.queryByRole('button', { name: 'Send and finish' })).toBeNull();
    note(`Sprayed the shrubs. ${CLEAR}`);
    await openInspection();
    notice('Yes');
    await finish(request, ['svc-m', 'svc-i']);
    await screen.findByText('Both visits are finished.', {}, { timeout: 5000 });
    expect(request.bodyOf('svc-m')).not.toHaveProperty('alsoFinish');
    expect(request.bodyOf('svc-m').products.map(({ productId }) => productId)).toEqual(['poly', 'tekko']);
    expect(request.bodyOf('svc-i')).toMatchObject({ products: [], requestReview: false });
  });
  test('an untouched inspection is named, stays open and holds nothing', async () => {
    const request = await open(LEAD);
    await openInspection();
    expect(staysOpen('Termite Inspection Service')).toBeTruthy();
    await finish(request, ['svc-m']);
  });
  test('what either still needs holds the button', async () => {
    await open(LEAD);
    yard('');
    await openInspection();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Send and finish' }).disabled).toBe(true));
    expect(screen.getByText('How many gallons did you spray?', { selector: '.tech-visit-footer *' })).toBeTruthy();
    notice('Yes');
    await screen.findByText('Termite inspection: What did you find?');
  });
  test('the inspection leads, with the mosquito visit on its page', async () => {
    const request = await open({ ...INSPECTION, alsoFinish: [MOSQUITO] });
    note(CLEAR);
    await openMosquito();
    tapGallons('Adjourn SC', '2');
    await finish(request, ['svc-i', 'svc-m']);
    expect(request.bodyOf('svc-m').products.map((row) => [row.productId, row.sprayedGallons])).toEqual([['poly', 2], ['tekko', 2]]);
  });
  test('an extra treatment confirmed on its page finishes it, and until then is not asked for', async () => {
    const request = await open({ ...INSPECTION, alsoFinish: [MOSQUITO] }, { treatmentAddons: [{ id: 'add-1', serviceName: 'Wasp Nest Removal' }] });
    note(CLEAR);
    await openMosquito();
    expect(screen.queryByText(/^Mosquito: Confirm/)).toBeNull();
    fireEvent.click(within(screen.getByRole('group', { name: 'Status for Wasp Nest Removal' })).getByRole('button', { name: /^Not done/ }));
    await waitFor(() => expect(finishes('Mosquito Control')).toBe(true));
    await finish(request, ['svc-i', 'svc-m']);
    expect(request.bodyOf('svc-m').notDoneTreatmentAddons).toEqual([{ id: 'add-1', serviceName: 'Wasp Nest Removal' }]);
  });
});

// The lead owns the review ask and the tip; each send has its own key.
const ownFields = ({ idempotencyKey: _key, requestReview: _review, reviewTiming: _timing, techTips: _tips, ...body }) => body;
describe('each page sends what its own sheet sends', () => {
  const SAID = `Sprayed the shrubs. Dumped a bucket. Recommend cleaning the gutters. ${CLEAR}`;
  const sentBy = async (service, id, act) => {
    const request = await open(service);
    note(SAID);
    if (service.alsoFinish) await (id === 'svc-m' ? openMosquito() : openInspection());
    act();
    await press('Send and finish');
    await waitFor(() => expect(request.bodyOf(id)).toBeTruthy(), { timeout: 5000 });
    cleanup();
    localStorage.clear();
    globalThis.indexedDB = new IDBFactory();
    return ownFields(request.bodyOf(id));
  };
  test('mosquito', async () => {
    const act = () => { yard('5000'); tapGallons('Adjourn SC', '2'); tapProduct(DUNKS); };
    const own = await sentBy(MOSQUITO, 'svc-m', act);
    expect(own.products).toHaveLength(3);
    expect(await sentBy({ ...INSPECTION, alsoFinish: [MOSQUITO] }, 'svc-m', act)).toEqual(own);
  });
  test('termite inspection', async () => {
    const act = () => { notice('Yes'); fireEvent.click(screen.getByRole('switch', { name: /Credit this inspection/ })); };
    const own = await sentBy(INSPECTION, 'svc-i', act);
    expect(own.offerInspectionCredit).toBe(false);
    expect(await sentBy({ ...MOSQUITO, alsoFinish: [INSPECTION] }, 'svc-i', act)).toEqual(own);
  });
});
