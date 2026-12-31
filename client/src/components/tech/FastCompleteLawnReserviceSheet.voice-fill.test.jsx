// @vitest-environment jsdom
// Voice fill on the lawn re-service sheet (GATE_FAST_COMPLETE_VOICE_FILL, the
// `voiceFillEnabled` prop; owner 2026-10-03: "and lawn as well"):
//  - the note's mic hands its clip to the sheet (our transcriber);
//  - "Fill products from my note" reads the products the note names and lands
//    them on the sheet's own rows: a suggestion tile turned on, an amount, a way;
//  - nothing the read set waits on a tap (the tech is trusted, owner 2026-12-28);
//    what it could not record does, before Complete;
//  - what the tech set is kept, and a tile the tech
//    turned back off stays off on the next read.
// Off, the sheet is exactly as before (FastCompleteLawnReserviceSheet.test.jsx).
import React from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { dropProduct, isOnVisit, openLine } from './productLinesTestKit';

const mic = { props: null };
vi.mock('./DictationButton', () => ({
  default: (props) => {
    mic.props = props;
    return <button type="button">Talk about the visit</button>;
  },
}));

import FastCompleteLawnReserviceSheet from './FastCompleteLawnReserviceSheet';
import { LAWN_FILL_ERROR } from './FastCompleteVoiceFill';

vi.setConfig({ testTimeout: 30000 });
beforeEach(() => { vi.spyOn(window, 'scrollTo').mockImplementation(() => {}); mic.props = null; });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const CATALOG = [
  { id: 'celsius', name: 'Celsius WG', category: 'herbicide', formulation: 'WG' },
  { id: 'headway', name: 'Headway G', category: 'fungicide', formulation: 'granular' },
  { id: 'dismiss', name: 'Dismiss NXT', category: 'herbicide', formulation: 'SC' },
];
const VISIT = {
  id: 'svc-lawn', customerId: 'cust-1', propertyId: 'prop-1', catalogServiceId: 'cat-lawn', serviceKey: 'lawn_re_service',
  serviceType: 'Lawn Care Re-Service', scheduledDate: '2026-10-04', address: { line1: '123 Main St' }, status: 'confirmed',
};
const SERVICE = { id: 'svc-lawn', customerName: 'Pat Jones', serviceType: 'Lawn Re-Service', address: '123 Main St', timeLabel: '2:00 PM' };
const CONTEXT = {
  enabled: true, eligible: true, reason: null, service: VISIT, customerRequest: null, products: CATALOG,
  methods: [
    { value: 'spot_treatment', label: 'Spot treatment', common: true, requiresSqft: false },
    { value: 'broadcast_spray', label: 'Broadcast spray', common: true, requiresSqft: true },
    { value: 'granular_broadcast', label: 'Granular broadcast', common: true, requiresSqft: true },
  ],
  lawnSqft: 6400,
  lastVisit: {
    serviceRecordId: 'rec-1', serviceDate: '2026-09-20', serviceType: 'Lawn Care',
    products: [
      { productId: 'celsius', name: 'Celsius WG', totalAmount: 1.5, amountUnit: 'oz', method: 'spot_treatment', areaValue: null, areaUnit: null },
      { productId: 'headway', name: 'Headway G', totalAmount: null, amountUnit: null, method: null, areaValue: null, areaUnit: null },
    ],
  },
};
const NOTE = 'Spot treated the dollarweed out back with half an ounce of Celsius and put down three pounds of Headway.';
const read = (products, unclear = []) => ({ enabled: true, available: true, status: 'read', products, unclear });
const CELSIUS_HALF = { productId: 'celsius', amount: 0.5, unit: 'oz', sameAsLast: false, method: 'spot_treatment', heard: 'half an ounce of Celsius' };
const HEADWAY_THREE = { productId: 'headway', amount: 3, unit: 'lb', sameAsLast: false, method: 'granular_broadcast', heard: 'three pounds of Headway' };

function makeRequest({ fill = read([CELSIUS_HALF]), context = CONTEXT } = {}) {
  const calls = [];
  const request = vi.fn(async (path, options) => {
    calls.push({ path, options });
    if (path.endsWith('/lawn-reservice/fast-context')) return context;
    if (path.endsWith('/voice-fill/products')) {
      const answer = typeof request.fill === 'function' ? request.fill() : request.fill;
      if (answer instanceof Error) throw answer;
      return answer;
    }
    if (path.endsWith('/voice-fill/dictation')) return { text: 'Half an ounce of Celsius out back.' };
    if (path.endsWith('/complete')) return { success: true };
    return {};
  });
  request.fill = fill;
  request.calls = calls;
  request.fills = () => calls.filter((c) => c.path.endsWith('/voice-fill/products')).map((c) => JSON.parse(c.options.body));
  return request;
}

async function openSheet(request, props = { voiceFillEnabled: true }) {
  render(<FastCompleteLawnReserviceSheet service={SERVICE} request={request} onClose={() => {}} {...props} />);
  await screen.findByRole('button', { name: /^Celsius WG/ });
}
const typeNote = (text = NOTE) => fireEvent.change(screen.getByLabelText('Tell me about the visit'), { target: { value: text } });
const fillButton = () => screen.getByRole('button', { name: 'Fill products from my note' });
async function fill(request, count = 1) {
  fireEvent.click(fillButton());
  await waitFor(() => expect(request.fills()).toHaveLength(count));
  await waitFor(() => expect(fillButton().getAttribute('aria-busy')).not.toBe('true'));
}
const tile = (name) => screen.getByRole('button', { name: new RegExp(`^${name}`) });
const editorFor = (name) => openLine(name);
const completeButton = () => screen.getByRole('button', { name: 'Send and finish' });

describe('lawn re-service, voice fill off', () => {
  test('no fill button, and the mic is as it was', async () => {
    await openSheet(makeRequest(), {});
    expect(screen.queryByRole('button', { name: 'Fill products from my note' })).toBeNull();
    expect(mic.props.clipHandler).toBeUndefined();
  });
});

describe('lawn re-service, voice fill on, the one-tap report (GATE_ONE_TAP_REPORT)', () => {
  test('no fill button and no products read; the note\'s mic stays', async () => {
    const request = makeRequest({ context: { ...CONTEXT, oneTap: true } });
    await openSheet(request);
    typeNote();
    expect(screen.queryByRole('button', { name: 'Fill products from my note' })).toBeNull();
    expect(typeof mic.props.clipHandler).toBe('function');
    expect(request.fills()).toEqual([]);
  });
});

describe('lawn re-service, voice fill on', () => {
  test('the note\'s mic hands its clip to the sheet, and the words join the note', async () => {
    const request = makeRequest();
    await openSheet(request);
    await act(async () => { await mic.props.clipHandler(new Blob(['clip'], { type: 'audio/webm' }), 5); });
    const call = request.calls.find((c) => c.path === '/admin/dispatch/svc-lawn/fast-complete/voice-fill/dictation');
    expect(call.options.body).toBeInstanceOf(FormData);
    expect(screen.getByLabelText('Tell me about the visit').value).toBe('Half an ounce of Celsius out back.');
  });

  test('the Full form link waits while a dictated clip is still being taken', async () => {
    const onFullForm = vi.fn();
    await openSheet(makeRequest(), { voiceFillEnabled: true, onFullForm });
    fireEvent.click(tile('Celsius WG'));
    const link = () => within(editorFor('Celsius WG')).getByRole('button', { name: 'Full form' });
    act(() => mic.props.onPendingChange(true));
    expect(link().disabled).toBe(true);
    act(() => mic.props.onPendingChange(false));
    fireEvent.click(link());
    expect(onFullForm).toHaveBeenCalledTimes(1);
  });

  test('the fill button waits for a note, then sends it', async () => {
    const request = makeRequest();
    await openSheet(request);
    expect(fillButton().disabled).toBe(true);
    typeNote();
    expect(fillButton().disabled).toBe(false);
    await fill(request);
    expect(request.fills()).toEqual([{ note: NOTE }]);
  });

  test('a suggestion tile the note names is turned on with the spoken amount, with nothing to confirm', async () => {
    const request = makeRequest();
    await openSheet(request);
    expect(isOnVisit('Celsius WG')).toBe(false);
    typeNote();
    await fill(request);
    expect(isOnVisit('Celsius WG')).toBe(true);
    // the spoken amount replaces last time's 1.5 oz on a tile nobody had tapped
    expect(within(editorFor('Celsius WG')).getByLabelText('How much?').value).toBe('0.5');
    expect(screen.queryByText(/Heard/)).toBeNull();
    expect(screen.queryByRole('button', { name: /^Confirm/ })).toBeNull();
  });

  test('a fill holds nothing: Complete sends it', async () => {
    const request = makeRequest();
    await openSheet(request);
    typeNote();
    await fill(request);
    expect(completeButton().disabled).toBe(false);
    fireEvent.click(completeButton());
    await waitFor(() => expect(request.calls.some((c) => c.path.endsWith('/complete'))).toBe(true));
    const body = JSON.parse(request.calls.find((c) => c.path.endsWith('/complete')).options.body);
    expect(body.products).toEqual([expect.objectContaining({ productId: 'celsius', totalAmount: 0.5, amountUnit: 'oz', applicationMethod: 'spot_treatment' })]);
  });

  test('a granule the note names is filled on its one way, and the sheet asks for the square feet that way needs', async () => {
    const request = makeRequest({ fill: read([HEADWAY_THREE]) });
    await openSheet(request);
    typeNote();
    await fill(request);
    expect(isOnVisit('Headway G')).toBe(true);
    expect(within(editorFor('Headway G')).queryByRole('group', { name: 'How' })).toBeNull();
    // With no rate on file 3 lb says nothing of the size, so the whole lawn is not assumed.
    expect(within(editorFor('Headway G')).getByLabelText('How much?').value).toBe('3');
    expect(within(editorFor('Headway G')).getByLabelText('Sq ft treated').value).toBe('');
  });

  test('an added granule with no rate on file asks for its square feet too', async () => {
    const context = { ...CONTEXT, lastVisit: { ...CONTEXT.lastVisit, products: CONTEXT.lastVisit.products.slice(0, 1) } };
    const request = makeRequest({ context, fill: read([HEADWAY_THREE]) });
    await openSheet(request);
    typeNote();
    await fill(request);
    expect(within(editorFor('Headway G')).getByLabelText('Sq ft treated').value).toBe('');
    expect(completeButton().disabled).toBe(true);
  });

  test('a product the note names that is not a tile is added from the catalog', async () => {
    const request = makeRequest({ fill: read([{ productId: 'dismiss', amount: 2, unit: 'fl_oz', sameAsLast: false, method: '', heard: 'two ounces of Dismiss' }]) });
    await openSheet(request);
    typeNote();
    await fill(request);
    expect(within(editorFor('Dismiss NXT')).getByLabelText('How much?').value).toBe('2');
  });

  test('a product named with no amount and no way is still added, and the sheet asks for both', async () => {
    const request = makeRequest({ fill: read([{ productId: 'dismiss', amount: null, unit: '', sameAsLast: false, method: '', heard: 'used Dismiss' }]) });
    await openSheet(request);
    typeNote('I used Dismiss on the sedge.');
    await fill(request);
    expect(within(editorFor('Dismiss NXT')).getByLabelText('How much?').value).toBe('');
    expect(screen.getByText('Enter the amount for Dismiss NXT.')).toBeTruthy();
    expect(completeButton().disabled).toBe(true);
  });

  test('an amount the tech typed is kept, and nothing is asked', async () => {
    const request = makeRequest();
    await openSheet(request);
    fireEvent.click(tile('Celsius WG'));
    fireEvent.change(within(editorFor('Celsius WG')).getByLabelText('How much?'), { target: { value: '2' } });
    typeNote();
    await fill(request);
    expect(within(editorFor('Celsius WG')).getByLabelText('How much?').value).toBe('2');
    expect(screen.queryByRole('region', { name: 'Check' })).toBeNull();
  });

  test('the same amount typed over what a read filled is the tech\'s own from then on', async () => {
    const request = makeRequest();
    await openSheet(request);
    typeNote();
    await fill(request);
    for (const value of ['', '0.5']) fireEvent.change(within(editorFor('Celsius WG')).getByLabelText('How much?'), { target: { value } });
    typeNote('A full ounce of Celsius.');
    request.fill = read([{ ...CELSIUS_HALF, amount: 1, heard: 'A full ounce of Celsius' }]);
    await fill(request, 2);
    expect(within(editorFor('Celsius WG')).getByLabelText('How much?').value).toBe('0.5');
  });

  test('newer words correct an amount an earlier read set', async () => {
    const request = makeRequest({ fill: read([{ productId: 'celsius', amount: null, unit: '', sameAsLast: true, method: '', heard: 'same Celsius as last time' }]) });
    await openSheet(request);
    typeNote('Same Celsius as last time.');
    await fill(request);
    typeNote('Same Celsius as last time. Actually half an ounce of Celsius.');
    request.fill = read([CELSIUS_HALF]);
    await fill(request, 2);
    typeNote('Same Celsius as last time. Actually one ounce of Celsius.');
    request.fill = read([{ ...CELSIUS_HALF, amount: 1 }]);
    await fill(request, 3);
    expect(within(editorFor('Celsius WG')).getByLabelText('How much?').value).toBe('1');
    expect(screen.queryByRole('region', { name: 'Check' })).toBeNull();
  });

  test('what the read could not settle is a Check the tech taps away, and it is not raised again', async () => {
    const request = makeRequest({ fill: read([], [{ heard: 'the blue stuff', reason: 'unknown_product' }]) });
    await openSheet(request);
    typeNote();
    await fill(request);
    expect(within(screen.getByRole('region', { name: 'Check' })).getByText(/the blue stuff/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '✓ Done' }));
    await fill(request, 2);
    expect(screen.queryByRole('region', { name: 'Check' })).toBeNull();
  });

  test('a tile the tech turned back off stays off on the next read', async () => {
    const request = makeRequest();
    await openSheet(request);
    typeNote();
    await fill(request);
    dropProduct('Celsius WG');
    expect(isOnVisit('Celsius WG')).toBe(false);
    // the same note, read again: the reader may quote other words for it this time
    request.fill = read([{ ...CELSIUS_HALF, heard: 'an ounce of Celsius' }]);
    await fill(request, 2);
    expect(isOnVisit('Celsius WG')).toBe(false);
  });

  test.each([['with the amount the note gave', '', false], ['but stays with an amount the tech typed', '2', true]])('a product the corrected note says was not used comes back off, %s', async (_name, typed, stays) => {
    const request = makeRequest();
    await openSheet(request);
    typeNote();
    await fill(request);
    if (typed) fireEvent.change(within(editorFor('Celsius WG')).getByLabelText('How much?'), { target: { value: typed } });
    typeNote('Did not use Celsius.');
    request.fill = { ...read([]), notUsed: ['celsius'] };
    await fill(request, 2);
    expect(isOnVisit('Celsius WG')).toBe(stays);
  });

  test('a product whose square feet the tech typed stays when a corrected note says it was not used', async () => {
    const request = makeRequest({ fill: read([HEADWAY_THREE]) });
    await openSheet(request);
    typeNote();
    await fill(request);
    fireEvent.change(within(editorFor('Headway G')).getByLabelText('Sq ft treated'), { target: { value: '2000' } });
    typeNote('Did not use Headway.');
    request.fill = { ...read([]), notUsed: ['headway'] };
    await fill(request, 2);
    expect(isOnVisit('Headway G')).toBe(true);
  });

  test('saying it again another way (an edited note) brings a turned-off product back', async () => {
    const request = makeRequest();
    await openSheet(request);
    typeNote();
    await fill(request);
    dropProduct('Celsius WG');
    typeNote('Actually I used a full ounce of Celsius out back.');
    request.fill = read([{ ...CELSIUS_HALF, amount: 1, heard: 'a full ounce of Celsius' }]);
    await fill(request, 2);
    expect(isOnVisit('Celsius WG')).toBe(true);
    expect(within(editorFor('Celsius WG')).getByLabelText('How much?').value).toBe('1');
  });

  test.each([
    ['the read fails', () => ({ enabled: true, available: true, status: 'failed', reason: 'model_failed', products: [], unclear: [] })],
    ['the read is down', () => Object.assign(new Error('down'), { status: 502 })],
  ])('%s: a short message, nothing filled, nothing held', async (_name, answer) => {
    const request = makeRequest({ fill: answer });
    await openSheet(request);
    typeNote();
    await fill(request);
    expect(screen.getByText(LAWN_FILL_ERROR)).toBeTruthy();
    expect(isOnVisit('Celsius WG')).toBe(false);
  });

  test('the gate going off since the sheet opened (404) takes the button away, with no error', async () => {
    const request = makeRequest({ fill: () => Object.assign(new Error('Request failed (404)'), { status: 404 }) });
    await openSheet(request);
    typeNote();
    fireEvent.click(fillButton());
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Fill products from my note' })).toBeNull());
    expect(screen.queryByText(LAWN_FILL_ERROR)).toBeNull();
  });
});
