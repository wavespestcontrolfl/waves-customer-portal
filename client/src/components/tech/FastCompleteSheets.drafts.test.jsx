// @vitest-environment jsdom
// What a technician enters on a Complete service sheet comes back when the sheet is left and opened again (owner 2026-12-28).
import React from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

vi.mock('../../lib/service-photo-recovery', async (original) => ({
  ...(await original()), getServicePhotos: async () => ({ staged: true, photos: [] }),
}));
vi.mock('./TechTreatmentZoneModal', () => ({ default: () => null }));
vi.mock('../../pages/admin/SchedulePage', () => ({
  StationMarkingStep: ({ stations, onAddStation }) => (
    <div>
      <button type="button" onClick={() => onAddStation({ cx: 0.2, cy: 0.3 })}>tap ground</button>
      {stations.map((trap) => <span key={trap.key}>{`trap ${trap.number}`}</span>)}
    </div>
  ),
}));

import { amountIn, openLine, pickProduct, productLine, tapGallons, tapProduct } from './productLinesTestKit';
import { keepExtrasOpen } from './openExtrasInTests';
import { useReentrySteppers } from '../../hooks/useWrapUpReads';
import { reentrySeedsFrom } from '../../lib/fast-complete-wrap-up';
import { FastCompleteFrame } from './FastCompleteParts';
import FastCompleteAssessmentSheet from './FastCompleteAssessmentSheet';
import FastCompleteLawnReserviceSheet from './FastCompleteLawnReserviceSheet';
import FastCompleteMosquitoSheet from './FastCompleteMosquitoSheet';
import FastCompleteRodentTrappingSheet from './FastCompleteRodentTrappingSheet';
import FastCompleteSheet from './FastCompleteSheet';
import FastCompleteTermiteInspectionSheet from './FastCompleteTermiteInspectionSheet';
import FastCompleteTermiteTreatmentSheet from './FastCompleteTermiteTreatmentSheet';
import FastCompleteTreeShrubSheet from './FastCompleteTreeShrubSheet';

vi.setConfig({ testTimeout: 30000 });
keepExtrasOpen();
beforeEach(() => { vi.spyOn(window, 'scrollTo').mockImplementation(() => {}); });
afterEach(() => { cleanup(); localStorage.clear(); vi.restoreAllMocks(); });

const SERVICE = { id: 'svc-1', customerName: 'Pat Sample', address: '100 Sample Street', routedCustomerId: 'cust-1', routedScheduledDate: '2026-12-23' };
const VISIT = { id: 'svc-1', customerId: 'cust-1', propertyId: 'prop-1', catalogServiceId: 'cat-1', scheduledDate: '2026-12-23', address: { line1: '100 Sample Street' }, status: 'confirmed' };

function requestFor(answers) {
  const calls = [];
  const request = vi.fn(async (path, options) => {
    const bare = path.split('?')[0];
    calls.push({ path: bare, body: typeof options?.body === 'string' ? JSON.parse(options.body) : null });
    const found = Object.entries(answers).find(([end]) => bare.endsWith(end));
    if (found) return typeof found[1] === 'function' ? found[1]() : found[1];
    if (bare.endsWith('/complete')) return { success: true };
    if (bare.endsWith('/photos')) return { photos: [] };
    return {};
  });
  request.sent = (end) => calls.filter((call) => call.path.endsWith(end)).map((call) => call.body);
  return request;
}
async function open(Sheet, request, { service = {}, operatorId = 'tech-1', ...props } = {}) {
  const view = render(<Sheet service={{ ...SERVICE, ...service }} request={request} operatorId={operatorId} onClose={vi.fn()} onCompleted={vi.fn()} onFullForm={vi.fn()} {...props} />);
  await waitFor(() => expect(screen.queryByText(/^Loading|Checking for an unfinished/)).toBeNull());
  await noteBox();
  return view;
}
const noteBox = () => screen.findByRole('textbox', { name: /Tell me about the visit|visit note/i });
const note = async (value) => fireEvent.change(await noteBox(), { target: { value } });
const tap = (name) => fireEvent.click(screen.getByRole('button', { name }));
const type = (label, value) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const status = () => screen.queryByTestId('sheet-draft-status')?.textContent;
const drafts = () => Object.keys(localStorage).filter((key) => key.includes('_sheet_'));
const complete = async () => { fireEvent.click(document.querySelector('.tech-visit-complete')); await waitFor(() => expect(drafts()).toEqual([])); };

const MOSQUITO = {
  '/mosquito/fast-context': { enabled: true, eligible: true, service: { ...VISIT, serviceKey: 'mosquito_monthly' }, wrapUp: true, typed: false, yardSqft: 6500, products: [
    { id: 'poly', name: 'Adjourn SC', category: 'insecticide' }, { id: 'tekko', name: 'Tekko Pro IGR', category: 'IGR' }, { id: 'dunk', name: 'Summit Mosquito Dunk Tablets', category: 'mosquito' },
  ] },
};
const TERMITE = {
  '/termite-treatment/fast-context': { enabled: true, eligible: true, service: VISIT, bookedWork: 'trench', wrapUp: false, products: [
    { id: 'sc', name: 'Navigator SC', category: 'termiticide', epa_reg_number: '93182-23', formulation: 'SC' },
    { id: 'bora', name: 'Bora-Care', category: 'termiticide', epa_reg_number: '64405-1', formulation: 'liquid' },
  ] },
};
const INSPECTION = { '/termite-inspection/fast-context': { enabled: true, eligible: true, service: VISIT, wrapUp: false } };
const LAWN = {
  '/lawn-reservice/fast-context': { enabled: true, eligible: true, service: VISIT, lawnSqft: 6400, products: [
    { id: 'celsius', name: 'Celsius WG', category: 'herbicide', formulation: 'WG' }, { id: 'talak', name: 'Talak 7.9%', category: 'insecticide', formulation: 'SC' },
  ], methods: [{ value: 'spot_treatment', label: 'Spot treatment', common: true, requiresSqft: false }] },
};
const TREE = {
  '/tree-shrub/fast-context': { eligible: true, service: VISIT, products: [
    { id: 'iron', name: 'Chelated Iron Plus', category: 'micronutrient', tsFlags: {} }, { id: 'heritage', name: 'Heritage G', category: 'fungicide', formulation: 'granular', tsFlags: {} },
  ], monthProducts: [{ productId: 'iron', method: 'foliar_spray' }], warnings: [] },
};
const pin = (number) => ({ id: `t${number}`, number, program: 'trapping', geometryImage: { type: 'circle', cx: 0.4, cy: 0.5, r: 0.03 } });
const trapMap = (...numbers) => ({
  available: true, stationsLoaded: true, stations: numbers.map(pin), nextStationNumberByProgram: { trapping: Math.max(0, ...numbers) + 1 },
  image: { url: 'map.png', width: 640, height: 340, center: { lat: 27.4, lng: -82.5 }, zoom: 20 },
});
const TRAPPING = { '/rodent-trapping/fast-context': { enabled: true, eligible: true, service: { ...VISIT, serviceKey: 'rodent_trapping' }, trapsOut: false, wrapUp: false }, '/property-map': { available: true, stations: [] } };
const PEST_PRODUCTS = [
  { id: 'taurus', name: 'Navigator SC', category: 'Insecticide', default_rate: '0.2-0.8', default_unit: 'fl_oz/gal' },
  { id: 'cross', name: 'LESCO Crosscheck Plus', category: 'Insecticide' }, { id: 'surf', name: 'LESCO 90/10 Nonionic Surfactant', category: 'adjuvant' },
  { id: 'gel', name: 'Advion Ant Bait Gel', category: 'Bait', formulation: 'gel bait', default_unit: 'g', inventory_unit: 'g' },
];
const PEST_VISIT = { ...VISIT, serviceType: 'Quarterly Pest Control', serviceKey: 'pest_general_quarterly', isRecurring: true };
const PEST = {
  '/pest-recap/context': { ok: true, eligible: true, taurusYearly: { count: 0, high: 0, low: 0, eligible: true, eligibleHigh: true, year: 2026 }, reportFlow: true, service: PEST_VISIT, products: PEST_PRODUCTS },
  '/tech-rating-allowed': { allowed: true, firstVisit: false, scaleLabels: null }, '/tech-tips': { available: false }, '/blog-posts': { available: false, posts: [] },
  '/treatment-zone': { enabled: true, treatmentZone: null },
  '/generate-report': { report: "WHAT WE FOUND\nAnts.\n\nWHAT WE DID AND WHY\nWe treated.\n\nWHAT TO EXPECT\nFewer.\n\nWHAT'S NEXT\nWipe." },
  '/voice-facts': { available: true, status: 'read', areas: ['Outside'], pests: ['ants'] },
};
const PEST_SERVICE = { serviceType: 'Quarterly Pest Control', reportFlow: true, traceEligible: true };
const pest = (more = {}) => requestFor({ ...PEST, '/pest-recap/context': { ...PEST['/pest-recap/context'], ...more } });

test('assessment: the note comes back, and completing the visit clears it', async () => {
  const request = requestFor({});
  const { unmount } = await open(FastCompleteAssessmentSheet, request, { service: { serviceType: 'Waves Assessment' } });
  expect(status()).toBeUndefined();
  await note('Ants along the back door.');
  unmount();
  await open(FastCompleteAssessmentSheet, request, { service: { serviceType: 'Waves Assessment' } });
  expect((await noteBox()).value).toBe('Ants along the back door.');
  expect(status()).toBe('Draft restored');
  await note('Ants along the back door and lanai.');
  await waitFor(() => expect(status()).toBe('Draft saved on this device'));
  await complete();
  expect(request.sent('/complete')[0].technicianNotes).toBe('Ants along the back door and lanai.');
});

test('mosquito: the yard, amounts and a product turned off come back and are what is sent', async () => {
  const request = requestFor(MOSQUITO);
  const { unmount } = await open(FastCompleteMosquitoSheet, request);
  type('Square feet to spray', '5000');
  await note('Sprayed the shrubs.');
  tapProduct('Tekko Pro IGR');
  const before = document.querySelector('.tech-visit-form-area').textContent;
  unmount();
  await open(FastCompleteMosquitoSheet, request);
  expect(screen.getByLabelText('Square feet to spray').value).toBe('5000');
  expect(document.querySelector('.tech-visit-form-area').textContent.replace('Draft restored', '')).toBe(before.replace(/Draft saved on this device|Draft restored/, ''));
  await complete();
  expect(request.sent('/complete')[0].products.map((row) => row.productId)).toEqual(['poly']);
});

test('the Wrap-up: a re-entry time set by hand comes back, and one the app worked out is worked out again', async () => {
  let seeds = { exteriorMinutes: 30, interiorMinutes: 60 };
  const request = vi.fn(async () => seeds);
  const requestRef = { current: request };
  let steppers;
  function Steppers() {
    steppers = useReentrySteppers({ enabled: true, serviceId: 'svc-1', base: '/admin/dispatch/svc-1', requestRef, applicationsRecorded: true });
    return <button type="button" onClick={() => steppers.stepExt(5)}>later</button>;
  }
  const show = () => render(<FastCompleteFrame draft={{ service: SERVICE, operatorId: 'tech-1' }} onDismiss={vi.fn()}><Steppers /></FastCompleteFrame>);
  const { unmount } = show();
  await waitFor(() => expect(steppers.ext).toBe(reentrySeedsFrom(seeds).exteriorMinutes));
  tap('later');
  const byHand = steppers.ext;
  expect(byHand).not.toBe(reentrySeedsFrom(seeds).exteriorMinutes);
  unmount();
  seeds = { exteriorMinutes: 45, interiorMinutes: 90 };
  show();
  await waitFor(() => expect(steppers.int).toBe(reentrySeedsFrom(seeds).interiorMinutes));
  expect(steppers.ext).toBe(byHand);
});

test('the Wrap-up: a review request turned off stays off', async () => {
  const request = requestFor(MOSQUITO);
  const { unmount } = await open(FastCompleteMosquitoSheet, request);
  const ask = () => screen.findByRole('switch', { name: 'Send review request' });
  expect((await ask()).getAttribute('aria-checked')).toBe('true');
  fireEvent.click(await ask());
  unmount();
  await open(FastCompleteMosquitoSheet, request);
  expect((await ask()).getAttribute('aria-checked')).toBe('false');
  await complete();
  expect(request.sent('/complete')[0].requestReview).toBe(false);
});

test('termite treatment: the feet, strength and products come back', async () => {
  const request = requestFor(TERMITE);
  const { unmount } = await open(FastCompleteTermiteTreatmentSheet, request);
  await note('Trenched around the house for subterranean termites.');
  type('Feet treated', '160');
  tap('0.125%');
  unmount();
  await open(FastCompleteTermiteTreatmentSheet, request);
  expect(screen.getByLabelText('Feet treated').value).toBe('160');
  expect(productLine('Navigator SC').textContent).toContain('64 gal · 102 fl oz');
});

test('termite inspection: the note, notice and credit come back', async () => {
  const service = { inspectionCredit: true };
  const request = requestFor(INSPECTION);
  const { unmount } = await open(FastCompleteTermiteInspectionSheet, request, { service });
  await note('Walked the outside and the garage. No termites. Checked everywhere.');
  tap('No');
  unmount();
  await open(FastCompleteTermiteInspectionSheet, request, { service });
  expect((await noteBox()).value).toContain('No termites');
  expect(screen.getByRole('button', { name: 'No' }).getAttribute('aria-pressed')).toBe('true');
});

test('rodent trapping: the count comes back', async () => {
  const request = requestFor({ ...TRAPPING, '/property-map': () => { throw new Error('network'); } });
  const { unmount } = await open(FastCompleteRodentTrappingSheet, request);
  await note('Set traps in the attic.');
  type('Traps set', '8');
  unmount();
  await open(FastCompleteRodentTrappingSheet, request);
  expect(screen.getByLabelText('Traps set').value).toBe('8');
});

test('a pin not saved yet comes back on the same traps, and not once the traps have changed', async () => {
  let map = trapMap(1);
  const request = requestFor({ ...TRAPPING, '/property-map': () => map });
  const first = await open(FastCompleteRodentTrappingSheet, request);
  await screen.findByText('trap 1');
  tap('tap ground');
  await screen.findByText('trap 2');
  first.unmount();
  const second = await open(FastCompleteRodentTrappingSheet, request);
  await screen.findByText('trap 2');
  second.unmount();
  map = trapMap(1, 5);
  await open(FastCompleteRodentTrappingSheet, request);
  await screen.findByText('trap 5');
  expect(screen.queryByText('trap 6')).toBeNull();
});

test('lawn re-service: an added product and who was home come back', async () => {
  const request = requestFor(LAWN);
  const { unmount } = await open(FastCompleteLawnReserviceSheet, request);
  await note('Weeds along the driveway.');
  pickProduct(/Talak/);
  expect(productLine('Talak 7.9%')).toBeTruthy();
  unmount();
  await open(FastCompleteLawnReserviceSheet, request);
  expect(productLine('Talak 7.9%')).toBeTruthy();
  expect((await noteBox()).value).toBe('Weeds along the driveway.');
});

test('tree and shrub: an amount comes back, and what the catalog says is never kept', async () => {
  const request = requestFor({ '/tree-shrub/fast-context': () => ({ ...TREE['/tree-shrub/fast-context'], products: TREE['/tree-shrub/fast-context'].products.map((product) => ({ ...product, inventory_unit: 'fl_oz', inventory_on_hand: '9' })) }) });
  const { unmount } = await open(FastCompleteTreeShrubSheet, request);
  await note('Fed the hedge.');
  fireEvent.change(amountIn(openLine('Chelated Iron Plus')), { target: { value: '3' } });
  unmount();
  await open(FastCompleteTreeShrubSheet, request);
  expect(amountIn(openLine('Chelated Iron Plus')).value).toBe('3');
  expect(localStorage.getItem(drafts()[0])).not.toContain('inventory_on_hand');
});

test('pest: the note and gallons come back, and the written report with its edits', async () => {
  const request = pest();
  const first = await open(FastCompleteSheet, request, { service: PEST_SERVICE });
  tapGallons('Navigator SC', '2');
  tapGallons('LESCO Crosscheck Plus', '2');
  await note('Ants outside. Sprayed the outside of the house.');
  first.unmount();
  const second = await open(FastCompleteSheet, request, { service: PEST_SERVICE });
  expect(productLine('Navigator SC').textContent).toContain('2 gal');
  await waitFor(() => expect(screen.getByRole('button', { name: 'Generate AI report' }).disabled).toBe(false));
  tap('Generate AI report');
  await screen.findByText('Report the customer will see');
  second.unmount();
  render(<FastCompleteSheet service={{ ...SERVICE, ...PEST_SERVICE }} request={request} operatorId="tech-1" onClose={vi.fn()} onCompleted={vi.fn()} />);
  await screen.findByText('Report the customer will see');
  // Nothing changed, so the report stands: it is not written, or paid for, twice.
  expect(await screen.findByRole('button', { name: 'Send and finish' })).toBeTruthy();
  expect(request.sent('/generate-report')).toHaveLength(1);
});

test('talk-first pest: words already read are not read again, and a hand-picked customer answer stays', async () => {
  const read = { enabled: true, available: true, status: 'read', unclear: [], products: [{ productId: 'gel', heard: '5 grams of the gel', amount: 5, unit: 'g', method: 'bait_placement', sameAsLast: false }] };
  const request = requestFor({ ...PEST, '/pest-recap/context': { ...PEST['/pest-recap/context'], oneTap: true }, '/voice-fill/products': read });
  const props = { service: PEST_SERVICE, voiceFillEnabled: true };
  const { unmount } = await open(FastCompleteSheet, request, props);
  await note('5 grams of the gel by the door.');
  fireEvent.blur(await noteBox());
  await waitFor(() => expect(screen.queryByRole('group', { name: 'Advion Ant Bait Gel' })).toBeTruthy());
  unmount();
  await open(FastCompleteSheet, request, props);
  expect(screen.getByRole('group', { name: 'Advion Ant Bait Gel' }).textContent).toContain('5 g');
  fireEvent.blur(await noteBox());
  await act(async () => {});
  expect(request.sent('/voice-fill/products')).toHaveLength(1);
});

test('classic pest sheet: what was tapped comes back', async () => {
  const service = { serviceType: 'Pest Re-Service' };
  const request = pest({ reportFlow: false, service: { ...PEST_VISIT, serviceType: 'Pest Control Re-Service', serviceKey: 'pest_re_service' } });
  const { unmount } = await open(FastCompleteSheet, request, { service });
  await note('Ants outside.');
  const chip = within(screen.getByRole('dialog')).getAllByRole('button', { name: 'Ants' })[0];
  fireEvent.click(chip);
  unmount();
  await open(FastCompleteSheet, request, { service });
  expect(within(screen.getByRole('dialog')).getAllByRole('button', { name: 'Ants' })[0].getAttribute('aria-pressed')).toBe('true');
  expect((await noteBox()).value).toBe('Ants outside.');
});

test('a sheet only looked at keeps nothing', async () => {
  const { unmount } = await open(FastCompleteMosquitoSheet, requestFor(MOSQUITO));
  tap('Close');
  unmount();
  expect(drafts()).toEqual([]);
});

test('Discard & close throws the draft away', async () => {
  const request = requestFor(MOSQUITO);
  const { unmount } = await open(FastCompleteMosquitoSheet, request);
  await note('Wrong house.');
  await waitFor(() => expect(drafts()).toHaveLength(1));
  tap('Close');
  tap('Discard & close');
  unmount();
  expect(drafts()).toEqual([]);
});

test.each([
  ['by another technician', { operatorId: 'tech-2' }, {}],
  ['for another customer on the appointment', { service: { routedCustomerId: 'cust-2' } }, { customerId: 'cust-2' }],
  ['on another day', { service: { routedScheduledDate: '2026-12-24' } }, { scheduledDate: '2026-12-24' }],
])('a draft is not opened %s', async (_who, change, visit) => {
  const request = requestFor(MOSQUITO);
  const { unmount } = await open(FastCompleteMosquitoSheet, request);
  await note('Sprayed the shrubs.');
  unmount();
  const context = MOSQUITO['/mosquito/fast-context'];
  await open(FastCompleteMosquitoSheet, requestFor({ '/mosquito/fast-context': { ...context, service: { ...context.service, ...visit } } }), change);
  expect((await noteBox()).value).toBe('');
});

test('a draft older than two days is gone', async () => {
  const request = requestFor(MOSQUITO);
  const { unmount } = await open(FastCompleteMosquitoSheet, request);
  await note('Sprayed the shrubs.');
  unmount();
  const [key] = drafts();
  localStorage.setItem(key, JSON.stringify({ ...JSON.parse(localStorage.getItem(key)), savedAt: Date.now() - 49 * 3600 * 1000 }));
  await open(FastCompleteMosquitoSheet, request);
  expect((await noteBox()).value).toBe('');
  expect(drafts()).toEqual([]);
});

test('the phone hiding the page saves at once', async () => {
  await open(FastCompleteMosquitoSheet, requestFor(MOSQUITO));
  await note('Sprayed the shrubs.');
  act(() => { window.dispatchEvent(new Event('pagehide')); });
  expect(JSON.parse(localStorage.getItem(drafts()[0])).answers.form.note).toBe('Sprayed the shrubs.');
});

const STATIONS = {
  serviceType: 'Termite Monitoring', reportFlow: true, typedFlow: true, typedType: 'termite_bait_station', stationsFlow: true, traceEligible: false,
  typedSchema: {
    type: 'termite_bait_station', label: 'Termite Bait Station Inspection',
    fields: [
      { key: 'stations_checked', label: 'Stations checked', type: 'count', required: true },
      { key: 'termite_activity', label: 'Termite activity', type: 'select', required: true, options: ['None observed', 'Active termites present'] },
    ],
  },
};
const stationMap = (...numbers) => ({ ...trapMap(), stations: numbers.map((number) => ({ ...pin(number), program: 'termite' })) });

test('bait stations: the read stands on the same stations, and a station added since is never called OK', async () => {
  let map = stationMap(1, 2);
  const request = requestFor({
    ...PEST, '/pest-recap/context': { ok: true, eligible: false, lane: null, typedType: 'termite_bait_station', service: { ...VISIT, serviceType: 'Termite Monitoring' }, products: [] },
    '/property-map': () => map,
    '/typed-facts': { available: true, status: 'read', type: 'termite_bait_station', heard: {}, unclearFields: [], values: { termite_activity: 'None observed' }, stationRead: 'read', stationExceptions: [] },
  });
  const first = await open(FastCompleteSheet, request, { service: STATIONS });
  await note('Checked every station.');
  await waitFor(() => expect(screen.getByRole('button', { name: 'Generate AI report' }).disabled).toBe(false));
  tap('Generate AI report');
  await screen.findByText('2 stations, all OK');
  first.unmount();
  const reopen = () => render(<FastCompleteSheet service={{ ...SERVICE, ...STATIONS }} request={request} operatorId="tech-1" onClose={vi.fn()} onCompleted={vi.fn()} />);
  const second = reopen();
  await screen.findByText('2 stations, all OK');
  await waitFor(() => expect(screen.getByRole('button', { name: 'Send and finish' }).disabled).toBe(false));
  second.unmount();
  map = stationMap(1, 2, 3);
  reopen();
  await screen.findByText(/3 stations/);
  expect(screen.queryByText('3 stations, all OK')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Send and finish' })?.disabled ?? true).toBe(true);
});

test('a kept nest count never sets a price when the sheet opens', async () => {
  const saves = vi.spyOn(globalThis, 'fetch').mockResolvedValue({ ok: true, json: async () => ({}), text: async () => '', headers: new Headers() });
  let count = 0;
  const request = requestFor({ '/mosquito/fast-context': () => ({ ...MOSQUITO['/mosquito/fast-context'], treatmentAddons: [{ id: 'nest', serviceName: 'Mud dauber nests', nests: { visitId: 'svc-1', count, unitPrice: 10, max: 9 } }] }) });
  const { unmount } = await open(FastCompleteMosquitoSheet, request);
  await note('Knocked down nests.');
  unmount();
  const [key] = drafts();
  const kept = JSON.parse(localStorage.getItem(key));
  kept.answers.addons = { nest: { status: 'done', count: 3, doneNote: '3 nests removed', saving: true } };
  localStorage.setItem(key, JSON.stringify(kept));
  count = 2; // the office changed it since
  const second = await open(FastCompleteMosquitoSheet, request);
  await act(async () => {});
  expect(saves.mock.calls.filter(([url]) => String(url).endsWith('/nests'))).toEqual([]);
  expect(document.querySelector('.tech-visit-form-area').textContent).not.toContain('3 nests removed');
  second.unmount();
});

test('a draft from an older version of a sheet never stops it from opening', async () => {
  const request = requestFor(MOSQUITO);
  const { unmount } = await open(FastCompleteMosquitoSheet, request);
  await note('Sprayed the shrubs.');
  unmount();
  const [key] = drafts();
  const kept = JSON.parse(localStorage.getItem(key));
  localStorage.setItem(key, JSON.stringify({ ...kept, answers: { ...kept.answers, rows: 'old', wrapUp: 7, followups: null, form: { ...kept.answers.form } } }));
  await open(FastCompleteMosquitoSheet, request);
  expect((await noteBox()).value).toBe('Sprayed the shrubs.');
});
