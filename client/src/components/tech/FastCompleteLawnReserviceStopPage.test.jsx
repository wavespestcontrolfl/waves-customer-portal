// @vitest-environment jsdom
// A stop's lawn re-service as one page of its Complete service sheet (owner 2027-01-01): finished only once something on it was
// done, never billed or sent a pay link for it, and a pest re-service beside a billable visit leaves that visit's bill alone.
import React from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

vi.mock('./TechTreatmentZoneModal', () => ({ default: () => null }));
// A photo is read at once: this browser cannot draw one.
vi.mock('../../lib/completion-photo', async (original) => {
  const photo = async () => ({ data: 'data:image/jpeg;base64,eA==', name: 'yard.jpg' });
  return { ...(await original()), prepareCompletionPhoto: photo, completionPhotoFromUrl: photo };
});
vi.mock('./TechServicePhotosModal', () => ({ default: () => null }));
vi.mock('../../pages/admin/SchedulePage', () => ({ StationMarkingStep: () => null }));

import { openLine, sprayBothTanks } from './productLinesTestKit';
import FastCompleteSheet from './FastCompleteSheet';
import FastCompleteTreeShrubSheet from './FastCompleteTreeShrubSheet';
import { keepVisitPick } from '../../lib/visit-rates';

vi.setConfig({ testTimeout: 30000 });
beforeEach(() => { globalThis.indexedDB = new IDBFactory(); vi.spyOn(window, 'scrollTo').mockImplementation(() => {}); });
afterEach(() => { cleanup(); localStorage.clear(); vi.restoreAllMocks(); });

const STOP = { customerName: 'Pat Jones', customerId: 'cust-1', propertyId: 'prop-1', scheduledDate: '2026-12-24', address: { line1: '123 Main St' }, status: 'confirmed' };
const ROW = { customerName: 'Pat Jones', address: '123 Main St' };
const BILLED = { estimatedPrice: 95, createInvoiceOnComplete: true, billingLane: { canSkipCardCharge: true, prediction: { kind: 'invoice', amount: 95 } } };
const FREE = { isCallback: true, estimatedPrice: 0, billingLane: { prediction: { kind: 'none', amount: 0 } } };
const LAWN_RE = { ...ROW, ...FREE, id: 'svc-lr', serviceType: 'Lawn Re-Service', typedType: 'lawn_reservice' };
const TREE = { ...ROW, ...BILLED, id: 'svc-ts', serviceType: 'Tree & Shrub Program', typedType: 'tree_shrub' };
const PEST = { ...ROW, id: 'svc-pest', serviceType: 'Quarterly Pest Control', reportFlow: true, traceEligible: true, lat: 27.4, lng: -82.5 };
const PEST_RE = { ...PEST, ...FREE, serviceType: 'Pest Control Re-Service' };
const TAURUS = { id: 'taurus', name: 'Navigator SC', category: 'Insecticide', default_rate: '0.2-0.8', default_unit: 'fl_oz/gal' };
const NOTE = 'Ghost ants by the kitchen, sprayed around the outside.';

function makeRequest({ pestVisit = {}, pestContext = {}, lawnContext = {}, asks = { items: [] }, capture } = {}) {
  const calls = [];
  const replies = [
    ['svc-pest/pest-recap/context', () => ({
      ok: true, eligible: true, reportFlow: true, taurusYearly: { count: 0, high: 0, low: 0, eligible: true, eligibleHigh: true, year: 2026 }, products: [TAURUS],
      service: { ...STOP, id: 'svc-pest', catalogServiceId: 'cat-1', serviceType: 'Quarterly Pest Control', serviceKey: 'pest_general_quarterly', ...pestVisit }, ...pestContext,
    })],
    ['svc-lr/lawn-reservice/fast-context', () => ({
      enabled: true, eligible: true, reason: null, wrapUp: true, lawnSqft: 6400,
      service: { ...STOP, id: 'svc-lr', catalogServiceId: 'cat-lr', serviceKey: 'lawn_re_service', serviceType: 'Lawn Care Re-Service' },
      customerRequest: { text: 'Weeds are back along the driveway.', pests: ['Weeds'] },
      products: [{ id: 'celsius', name: 'Celsius WG', category: 'herbicide', formulation: 'WG' }, { id: 'headway', name: 'Headway G', category: 'fungicide', formulation: 'granular' }],
      methods: [{ value: 'spot_treatment', label: 'Spot treatment', common: true, requiresSqft: false }, { value: 'broadcast_spray', label: 'Broadcast spray', common: true, requiresSqft: true }],
      lastVisit: { products: [{ productId: 'celsius', name: 'Celsius WG', totalAmount: 1.5, amountUnit: 'oz', method: 'spot_treatment' }] },
      ...lawnContext,
    })],
    ['svc-lr/reservice-asks', () => asks],
    ['svc-ts/tree-shrub/fast-context', () => ({
      eligible: true, reason: null, warnings: [], lastVisit: { products: [] },
      service: { ...STOP, id: 'svc-ts', catalogServiceId: 'cat-ts', serviceType: 'Tree & Shrub Program' },
      products: [{ id: 'iron', name: 'Chelated Iron Plus', category: 'micronutrient', service_lines: ['tree_shrub'], tsFlags: {} }],
      monthProducts: [{ productId: 'iron', method: 'foliar_spray' }],
    })],
    ['/tech-rating-allowed', () => ({ allowed: true, firstVisit: false })],
    ['/tech-tips', () => ({ available: false })],
    ['/blog-posts', () => ({ available: false, posts: [] })],
    ['/photos', () => ({ photos: [] })],
    ['/treatment-zone', () => ({ enabled: true, treatmentZone: null })],
    ['/admin/schedule/generate-report', () => ({ report: 'WHAT WE FOUND\nGhost ants.\n\nWHAT WE DID AND WHY\nWe treated around the outside.' })],
    ['svc-pest/voice-facts', () => ({ available: true, status: 'read', areas: ['Outside'], pests: ['ghost ants'], spray: 'perimeter' })],
    ['/visit-captures/visits/svc-lr', () => (capture ? { enabled: true, pictures: {} } : {})],
    ['/visit-captures/visits/svc-lr/photos', () => ({ capture })],
    ['/complete', () => ({ success: true })],
  ];
  const request = vi.fn(async (path, options) => {
    calls.push({ path, body: typeof options?.body === 'string' ? JSON.parse(options.body) : null });
    const hit = replies.find(([suffix]) => path.split('?')[0].endsWith(suffix));
    return hit ? hit[1]() : {};
  });
  request.sent = () => calls.filter(({ path }) => path.endsWith('/complete')).map(({ path, body }) => ({ id: path.split('/')[3], body }));
  return request;
}

const button = (name) => screen.getByRole('button', { name });
const press = async (name) => {
  await waitFor(() => expect(button(name).disabled).toBe(false), { timeout: 5000 });
  fireEvent.click(button(name));
};
const pageNames = () => within(screen.getByRole('tablist', { name: 'Services' })).getAllByRole('tab').map((tab) => tab.textContent);
const openPage = (name) => fireEvent.click(screen.getByRole('tab', { name }));
const page = (name) => screen.getByRole('group', { name });
const say = (note) => fireEvent.change(screen.getByLabelText('Tell me about the visit'), { target: { value: note } });

async function openPest(request, service, note = NOTE) {
  render(<FastCompleteSheet service={service} request={request} operatorId="tech-a" onClose={() => {}} onCompleted={() => {}} />);
  await screen.findByRole('button', { name: 'Next' }, { timeout: 5000 });
  sprayBothTanks();
  say(note);
}
const openReservice = async () => {
  openPage('Lawn re-service');
  await within(page('Lawn re-service')).findByRole('button', { name: /^Celsius WG/ }, { timeout: 5000 });
};
const tapCelsius = () => fireEvent.click(within(page('Lawn re-service')).getByRole('button', { name: /^Celsius WG/ }));
const toReport = async () => {
  await press('Done');
  await screen.findByText('Report the customer will see', {}, { timeout: 5000 });
};
const sendAll = async (request, ids) => {
  await press('Send and finish');
  await waitFor(() => expect(request.sent().map(({ id }) => id)).toEqual(ids), { timeout: 5000 });
  return request.sent().map(({ body }) => body);
};
const beside = (...visits) => ({ ...PEST, ...BILLED, alsoFinish: visits });

describe('beside a pest visit', () => {
  test('a product tapped there finishes it after the pest visit, with its own record and no pay link', async () => {
    const request = makeRequest();
    await openPest(request, beside(LAWN_RE));
    expect(pageNames()).toEqual(['Pest', 'Lawn re-service']);
    await openReservice();
    expect(screen.getByText('“Weeds are back along the driveway.”')).toBeTruthy();
    // The stop's sheet has the note and the one way to the full form.
    expect(screen.getAllByLabelText('Tell me about the visit')).toHaveLength(1);
    tapCelsius();
    openLine('Celsius WG');
    expect(within(page('Lawn re-service')).queryByText(/Perimeter spray/)).toBeNull();
    await toReport();
    const [pest, lawn] = await sendAll(request, ['svc-pest', 'svc-lr']);
    expect(pest.includePayLink).toBe(true);
    expect(pest.products.map(({ productId }) => productId)).toEqual(['taurus']);
    expect(lawn).toMatchObject({
      includePayLink: false, requestReview: false, sendCompletionSms: true, technicianNotes: NOTE,
      structuredFindings: { type: 'one_time_lawn_treatment', values: {} },
      products: [{ productId: 'celsius', totalAmount: 1.5, amountUnit: 'oz', applicationMethod: 'spot_treatment' }],
    });
    for (const key of ['skipCardCharge', 'invoiceAlreadySent', 'wrapUpReviewAsk', 'reviewTiming', 'finishedWith']) expect(lawn).not.toHaveProperty(key);
  });

  test('opened and left alone, it stays open', async () => {
    const request = makeRequest();
    await openPest(request, beside(LAWN_RE));
    await openReservice();
    await toReport();
    expect(screen.getByText('Lawn Re-Service stays open')).toBeTruthy();
    await sendAll(request, ['svc-pest']);
  });

  test('a product Diagnose’s Use put on by itself is not work, until it is changed here', async () => {
    keepVisitPick('svc-lr', 'lawn', 'celsius');
    await openPest(makeRequest(), beside(LAWN_RE));
    await openReservice();
    await waitFor(() => expect(within(page('Lawn re-service')).getByRole('button', { name: /^Celsius WG/ }).hasAttribute('aria-label')).toBe(false));
    expect(screen.queryByRole('button', { name: 'Leave open: Lawn Re-Service' })).toBeNull();
    fireEvent.change(within(openLine('Celsius WG')).getByLabelText('How much?'), { target: { value: '2' } });
    expect(button('Leave open: Lawn Re-Service')).toBeTruthy();
  });

  test('an answer to what the customer told us is work, and what the page still needs holds Done', async () => {
    const request = makeRequest({ asks: { items: [{ id: 'form:1', source: 'request_form', at: '2026-10-06T14:00:00.000Z', text: 'Weeds again', quoted: true, lead: null, kind: 'problem', pests: ['Weeds'] }] } });
    await openPest(request, beside({ ...LAWN_RE, reserviceAsksEnabled: true }));
    await openReservice();
    await screen.findByText('They told us · 1 item');
    fireEvent.click(within(page('Lawn re-service')).getByRole('button', { name: 'Not today' }));
    await screen.findByText('Lawn re-service: Select at least one product.');
    expect(button('Done').disabled).toBe(true);
    fireEvent.click(button('Leave open: Lawn Re-Service'));
    // The pest visit is the only one left, so its button reads as it always did.
    await press('Generate AI report');
    await screen.findByText('Report the customer will see', {}, { timeout: 5000 });
    await sendAll(request, ['svc-pest']);
  });

  test('photos taken on its page are work on it', async () => {
    const request = makeRequest({ capture: { id: 'cap-1', note: '', places: [], pictures: [] } });
    await openPest(request, beside(LAWN_RE));
    await openReservice();
    const input = await within(page('Lawn re-service')).findByLabelText('Photos file');
    fireEvent.change(input, { target: { files: [new File(['x'], 'yard.jpg', { type: 'image/jpeg' })] } });
    await screen.findByRole('button', { name: 'Leave open: Lawn Re-Service' }, { timeout: 5000 });
  });

  test('one that is not a lawn re-service any more says so and holds nothing', async () => {
    const request = makeRequest({ lawnContext: { eligible: false, reason: 'not_eligible' } });
    await openPest(request, beside(LAWN_RE), `${NOTE} Did the lawn re-service.`);
    openPage('Lawn re-service');
    await within(page('Lawn re-service')).findByText('This visit needs the full form.', {}, { timeout: 5000 });
    await toReport();
    await sendAll(request, ['svc-pest']);
  });
});

describe('a pest re-service leads', () => {
  const reservice = (...visits) => ({ ...PEST_RE, alsoFinish: visits });
  const ironOn = async () => {
    openPage('Tree & shrub');
    fireEvent.click(await screen.findByRole('button', { name: /^Chelated Iron Plus/ }, { timeout: 5000 }));
    fireEvent.change(within(page('Tree & shrub')).getAllByLabelText('How much?')[0], { target: { value: '2' } });
  };
  const PEST_RE_VISIT = { serviceKey: 'pest_re_service', isCallback: true, serviceType: 'Pest Control Re-Service' };

  test('beside a billable visit: that one keeps its pay link, the re-service gets none', async () => {
    const request = makeRequest({ pestVisit: PEST_RE_VISIT });
    await openPest(request, reservice(TREE));
    await ironOn();
    await toReport();
    const [pest, tree] = await sendAll(request, ['svc-pest', 'svc-ts']);
    expect([pest.includePayLink, tree.includePayLink]).toEqual([false, true]);
    expect([pest, tree].map((body) => 'skipCardCharge' in body)).toEqual([false, false]);
  });

  test('beside a billable visit and a lawn re-service: only the billable one has a pay link', async () => {
    const request = makeRequest({ pestVisit: PEST_RE_VISIT });
    await openPest(request, reservice(TREE, LAWN_RE));
    expect(pageNames()).toEqual(['Pest', 'Tree & shrub', 'Lawn re-service']);
    await ironOn();
    await openReservice();
    tapCelsius();
    await toReport();
    const bodies = await sendAll(request, ['svc-pest', 'svc-ts', 'svc-lr']);
    expect(bodies.map(({ includePayLink }) => includePayLink)).toEqual([false, true, false]);
  });

  test('"Don’t charge saved card" goes to the billable visit alone', async () => {
    const request = makeRequest({ pestVisit: PEST_RE_VISIT, pestContext: { wrapUp: true } });
    await openPest(request, reservice(TREE, LAWN_RE));
    await ironOn();
    await openReservice();
    tapCelsius();
    await toReport();
    fireEvent.click(await screen.findByRole('switch', { name: 'Don\'t charge saved card' }));
    const bodies = await sendAll(request, ['svc-pest', 'svc-ts', 'svc-lr']);
    expect(bodies.map(({ skipCardCharge }) => skipCardCharge)).toEqual([undefined, 'other', undefined]);
    expect(bodies.map(({ includePayLink }) => includePayLink)).toEqual([false, false, false]);
  });

  test('beside a lawn re-service alone: neither has a pay link', async () => {
    const request = makeRequest({ pestVisit: PEST_RE_VISIT });
    await openPest(request, reservice(LAWN_RE));
    await openReservice();
    tapCelsius();
    await toReport();
    const bodies = await sendAll(request, ['svc-pest', 'svc-lr']);
    expect(bodies.map(({ includePayLink }) => includePayLink)).toEqual([false, false]);
  });
});

test('beside a tree and shrub visit with no pest visit there, one button sends both', async () => {
  const request = makeRequest();
  render(<FastCompleteTreeShrubSheet service={{ ...TREE, alsoFinish: [LAWN_RE] }} request={request} operatorId="tech-a" onClose={() => {}} onCompleted={() => {}} />);
  const iron = await screen.findByRole('button', { name: /^Chelated Iron Plus/ }, { timeout: 5000 });
  expect(pageNames()).toEqual(['Tree & shrub', 'Lawn re-service']);
  fireEvent.click(iron);
  fireEvent.change(screen.getAllByLabelText('How much?')[0], { target: { value: '2' } });
  say('Fed the palms.');
  await openReservice();
  tapCelsius();
  const [tree, lawn] = await sendAll(request, ['svc-ts', 'svc-lr']);
  expect([tree.includePayLink, lawn.includePayLink]).toEqual([true, false]);
  expect([lawn.requestReview, lawn.technicianNotes]).toEqual([false, 'Fed the palms.']);
});
