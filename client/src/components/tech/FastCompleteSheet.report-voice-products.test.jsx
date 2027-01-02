// @vitest-environment jsdom
// Voice fill on the report flow (GATE_FAST_COMPLETE_VOICE_FILL, delivered as the
// `voiceFillEnabled` prop; owner 2026-10-03: recurring pest too). On any pest
// visit the sheet opens in the report flow, the products the note names are read
// when the report is written and land as rows:
//  - the read rides beside the note's facts, before the report is written, and
//    the report is written from the rows as the read leaves them;
//  - nothing the read set waits on a tap (the tech is trusted, owner 2026-12-28);
//    a Check for what it could not record does, before Send and finish;
//  - a failed read fills nothing and holds nothing;
//  - the note's mic hands its clip to the sheet (our transcriber), not the
//    browser's speech recognition.
// Gate off, nothing here happens (FastCompleteSheet.report-flow.test.jsx).
import React from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import { dropProduct, sprayBothTanks } from './productLinesTestKit';

vi.mock('./TechTreatmentZoneModal', () => ({ default: () => null }));
vi.mock('./TechServicePhotosModal', () => ({ default: () => null }));
// The note's mic: what the sheet hands it is what matters here.
const mic = { props: null };
vi.mock('./DictationButton', () => ({
  default: (props) => {
    mic.props = props;
    return <button type="button">Talk about the visit</button>;
  },
}));

import FastCompleteSheet from './FastCompleteSheet';
import { NOTE_CLIP_ERROR, PRODUCT_READ_FAILED, useNoteClip } from './FastCompleteVoiceFill';

// Whether the customer was home is only ever said in the note.
const SAID = { 'Home — spoke with them': 'Customer was home, spoke with them.', "Home — didn't speak with them": "Customer was home, no answer at the door.", 'Not home — full access': 'Nobody home, full access.', 'Not home — partial access': 'Nobody home, gate was locked.' };
const pickCustomer = (name) => { const note = screen.getByLabelText('Tell me about the visit'); fireEvent.change(note, { target: { value: `${note.value} ${SAID[name]}`.trim() } }); };

beforeEach(() => { vi.spyOn(window, 'scrollTo').mockImplementation(() => {}); mic.props = null; });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const CATALOG = [
  { id: 'taurus', name: 'Navigator SC', category: 'Insecticide', default_rate: '0.2-0.8', default_unit: 'fl_oz/gal' },
  { id: 'talstar', name: 'LESCO Crosscheck Plus', category: 'Insecticide' },
  { id: 'surfactant', name: 'LESCO 90/10 Nonionic Surfactant', category: 'adjuvant' },
  { id: 'gel', name: 'Advion Ant Bait Gel', category: 'Bait' },
];
const REGULAR = {
  id: 'svc-1', customerName: 'Pat Jones', customerId: 'cust-1', propertyId: 'prop-1', catalogServiceId: 'cat-1',
  serviceType: 'Quarterly Pest Control', scheduledDate: '2026-10-01', address: { line1: '123 Main St' },
  serviceKey: 'pest_general_quarterly', status: 'confirmed',
};
const REPORT = ['WHAT WE FOUND', 'Ants on the counter.', '', 'WHAT WE DID AND WHY', 'We treated the kitchen.', '', 'WHAT TO EXPECT', 'Fewer ants.', '', "WHAT'S NEXT", 'Wipe the counters.'].join('\n');
const NOTE = 'Ants on the kitchen counter. Six ounces of Taurus inside, and five grams of the Advion gel on the counter edge.';
const FACTS = { available: true, status: 'read', areas: ['Inside'], pests: ['ants'] };
const read = (products, unclear = []) => ({ enabled: true, available: true, status: 'read', products, unclear });
const TAURUS_SIX = { productId: 'taurus', amount: 6, unit: 'fl_oz', sameAsLast: false, method: 'spot_treatment', heard: 'Six ounces of Taurus' };
const GEL_FIVE = { productId: 'gel', amount: 5, unit: 'g', sameAsLast: false, method: 'bait_placement', heard: 'five grams of the Advion gel' };

function makeRequest({ fill = read([TAURUS_SIX]), facts = FACTS } = {}) {
  const calls = [];
  const request = vi.fn(async (path, options) => {
    calls.push({ path, options, body: typeof options?.body === 'string' ? JSON.parse(options.body) : null });
    if (path.split('?')[0].endsWith('/pest-recap/context')) return { ok: true, eligible: true, taurusYearly: { count: 0, high: 0, low: 0, eligible: true, eligibleHigh: true, year: 2026 }, reportFlow: true, service: REGULAR, products: CATALOG };
    if (path.endsWith('/tech-rating-allowed')) return { allowed: true, firstVisit: false, scaleLabels: null };
    if (path.endsWith('/tech-tips')) return { available: false };
    if (path.split('?')[0].endsWith('/blog-posts')) return { available: false, posts: [] };
    if (path.endsWith('/photos')) return { photos: [] };
    if (path.split('?')[0].endsWith('/treatment-zone')) return { enabled: true, treatmentZone: null };
    if (path === '/admin/schedule/generate-report') return { report: REPORT };
    if (path.endsWith('/voice-facts')) return facts;
    if (path.endsWith('/voice-fill/products')) {
      const answer = typeof request.fill === 'function' ? request.fill() : request.fill;
      if (answer instanceof Error) throw answer;
      return answer;
    }
    if (path.endsWith('/complete')) return { success: true };
    return {};
  });
  request.fill = fill;
  request.calls = calls;
  request.bodies = (suffix) => calls.filter((call) => call.path.endsWith(suffix)).map((call) => call.body);
  return request;
}

const SERVICE = {
  id: 'svc-1', customerName: 'Pat Jones', serviceType: 'Quarterly Pest Control', address: '123 Main St', timeLabel: '9:00 AM',
  reportFlow: true, traceEligible: true, lat: 27.4, lng: -82.5, technicianName: 'Adam',
};

async function openSheet(request, props = { voiceFillEnabled: true }) {
  render(<FastCompleteSheet service={SERVICE} request={request} onClose={() => {}} onCompleted={() => {}} {...props} />);
  await screen.findByRole('button', { name: /^Navigator SC/ });
  sprayBothTanks();
  expect(screen.getByText('¾ gal · 0.6 fl oz')).toBeTruthy();
}
async function generate(label = 'Generate AI report') {
  if (label === 'Generate AI report') {
    fireEvent.change(screen.getByLabelText('Tell me about the visit'), { target: { value: NOTE } });
  }
  // Generate holds (disabled, its reason in the footer) while the visit's
  // photos load, and a click before then does nothing: wait for
  // it to be live (the CI flake of 2026-10-03, reproduced with a slow photos
  // read).
  await waitFor(() => expect(screen.getByRole('button', { name: label }).disabled).toBe(false), { timeout: 10000 });
  fireEvent.click(screen.getByRole('button', { name: label }));
  await screen.findByText('Report the customer will see', {}, { timeout: 10000 });
}
const completeButton = () => screen.getByRole('button', { name: 'Send and finish' });
const sent = (request) => request.bodies('/complete')[0];

describe('report flow, voice fill off', () => {
  test('no product read is asked for, and the mic is as it was', async () => {
    const request = makeRequest();
    await openSheet(request, {});
    expect(mic.props.clipHandler).toBeUndefined();
    await generate();
    expect(request.bodies('/voice-fill/products')).toEqual([]);
    expect(completeButton().disabled).toBe(false);
  });
});

describe('report flow, voice fill on: products from the note', () => {
  test('the read rides beside the note\'s facts, before the report is written', async () => {
    const request = makeRequest();
    await openSheet(request);
    await generate();
    const order = request.calls.map((call) => call.path).filter((path) => /voice-facts|voice-fill|generate-report/.test(path));
    expect(order).toEqual(['/admin/dispatch/svc-1/voice-facts', '/admin/dispatch/svc-1/fast-complete/voice-fill/products', '/admin/schedule/generate-report']);
    expect(request.bodies('/voice-fill/products')).toEqual([{ note: NOTE }]);
  });

  test('a spoken amount lands on the house-mix row and goes on the record with nothing to confirm', async () => {
    const request = makeRequest();
    await openSheet(request);
    await generate();
    expect(screen.queryByText(/Heard/)).toBeNull();
    expect(screen.queryByRole('button', { name: /^Confirm/ })).toBeNull();
    expect(completeButton().disabled).toBe(false);
    fireEvent.click(completeButton());
    await screen.findByTestId('fast-complete-sent');
    const taurus = sent(request).products.find((p) => p.productId === 'taurus');
    expect(taurus).toMatchObject({ totalAmount: 6, amountUnit: 'fl_oz', applicationMethod: 'spot_treatment' });
    // a product the note did not name keeps the amount it opened with
    expect(sent(request).products.find((p) => p.productId === 'talstar')).toMatchObject({ totalAmount: 1.25, amountUnit: 'fl_oz' });
  });

  test('a spoken amount keeps the strength its line shows; more Taurus than the house tank keeps none', async () => {
    const spoken = async (amount, method = 'spot_treatment') => {
      const request = makeRequest({ fill: read([{ ...TAURUS_SIX, amount, method }]), facts: method === 'perimeter_spray' ? { ...FACTS, areas: ['Outside'], spray: 'perimeter' } : FACTS });
      await openSheet(request);
      await generate();
      fireEvent.click(completeButton());
      await screen.findByTestId('fast-complete-sent');
      const taurus = sent(request).products.find((p) => p.productId === 'taurus');
      cleanup();
      return taurus;
    };
    expect(await spoken(1)).toMatchObject({ totalAmount: 1, rate: 0.8, rateUnit: 'fl_oz/gal' });
    expect(await spoken(6)).not.toHaveProperty('rate');
    const around = await spoken(6, 'perimeter_spray');
    expect(around.applicationMethod).toBe('perimeter_spray');
    expect(around).not.toHaveProperty('rate');
  });

  test('a product the note names that is not on the sheet is added, and the report is written with it', async () => {
    const request = makeRequest({ fill: read([TAURUS_SIX, GEL_FIVE]) });
    await openSheet(request);
    await generate();
    const [payload] = request.bodies('/generate-report');
    expect(payload.products.map((p) => [p.name, p.applicationMethod])).toContainEqual(['Advion Ant Bait Gel', 'bait_placement']);
    expect(payload.productsApplied).toContain('Advion Ant Bait Gel');
    // the report was written from these rows: nothing is stale
    expect(screen.queryByText(/^You changed the visit after/)).toBeNull();
    fireEvent.click(completeButton());
    await screen.findByTestId('fast-complete-sent');
    expect(sent(request).products.find((p) => p.productId === 'gel')).toMatchObject({ totalAmount: 5, amountUnit: 'g', applicationMethod: 'bait_placement' });
  });

  test('a spray\'s way stays the note\'s own read: the product\'s spoken way is not a tap', async () => {
    const request = makeRequest({ fill: read([{ ...TAURUS_SIX, method: 'perimeter_spray' }]) });
    await openSheet(request);
    await generate();
    // voice-facts heard no perimeter, so the spray is a spot treatment
    expect(request.bodies('/generate-report')[0].products.find((p) => p.name === 'Navigator SC').applicationMethod).toBe('spot_treatment');
    expect(screen.queryByRole('region', { name: 'Check' })).toBeNull();
  });

  test('what the read could not settle is a Check that holds the send until the tech taps it', async () => {
    const request = makeRequest({ fill: read([], [{ heard: 'the other stuff', reason: 'unknown_product' }]) });
    await openSheet(request);
    await generate();
    expect(within(screen.getByRole('region', { name: 'Check' })).getByText(/the other stuff/)).toBeTruthy();
    expect(screen.getByText("Check what I couldn't fill.")).toBeTruthy();
    expect(completeButton().disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: '✓ Done' }));
    expect(completeButton().disabled).toBe(false);
  });

  test('a Check the tech answered is not raised again when the report is written again', async () => {
    const request = makeRequest({ fill: read([], [{ heard: 'the other stuff', reason: 'unknown_product' }]) });
    await openSheet(request);
    await generate();
    fireEvent.click(screen.getByRole('button', { name: '✓ Done' }));
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    pickCustomer('Not home — full access');
    await generate('Rewrite');
    await waitFor(() => expect(request.bodies('/voice-fill/products')).toHaveLength(2));
    expect(screen.queryByRole('region', { name: 'Check' })).toBeNull();
    expect(completeButton().disabled).toBe(false);
  });

  test('a product the tech removed after the read stays removed on the next read', async () => {
    const request = makeRequest({ fill: read([GEL_FIVE]) });
    await openSheet(request);
    await generate();
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    dropProduct('Advion Ant Bait Gel');
    // the same note, read again: the reader may quote other words for it this time
    request.fill = read([{ ...GEL_FIVE, heard: 'grams of the Advion gel on the counter edge' }]);
    await generate('Rewrite');
    await waitFor(() => expect(request.bodies('/voice-fill/products')).toHaveLength(2));
    expect(request.bodies('/generate-report')[1].productsApplied).not.toContain('Advion');
  });

  test('a product the note now says was not used leaves the report', async () => {
    const request = makeRequest({ fill: read([GEL_FIVE]) });
    await openSheet(request);
    await generate();
    expect(request.bodies('/generate-report')[0].productsApplied).toContain('Advion');
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    fireEvent.change(screen.getByLabelText('Tell me about the visit'), { target: { value: 'Checked the kitchen. Did not use the Advion gel.' } });
    request.fill = { ...read([]), notUsed: [GEL_FIVE.productId] };
    await generate('Rewrite');
    await waitFor(() => expect(request.bodies('/generate-report')).toHaveLength(2));
    expect(request.bodies('/generate-report')[1].productsApplied).not.toContain('Advion');
  });

  test('saying it again another way (an edited note) brings a removed product back', async () => {
    const request = makeRequest({ fill: read([GEL_FIVE]) });
    await openSheet(request);
    await generate();
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    dropProduct('Advion Ant Bait Gel');
    fireEvent.change(screen.getByLabelText('Tell me about the visit'), { target: { value: `${NOTE} Two grams of the Advion gel by the sink.` } });
    request.fill = read([{ ...GEL_FIVE, amount: 2, heard: 'Two grams of the Advion gel' }]);
    await generate('Rewrite');
    await waitFor(() => expect(request.bodies('/voice-fill/products')).toHaveLength(2));
    expect(request.bodies('/generate-report')[1].productsApplied).toContain('Advion Ant Bait Gel');
    fireEvent.click(completeButton());
    await screen.findByTestId('fast-complete-sent');
    expect(sent(request).products.find((p) => p.productId === 'gel')).toMatchObject({ totalAmount: 2, amountUnit: 'g' });
  });

  test.each([
    ['the read fails', () => ({ enabled: true, available: true, status: 'failed', reason: 'model_failed', products: [], unclear: [] })],
    ['the read is down', () => Object.assign(new Error('down'), { status: 502 })],
  ])('%s: nothing is filled, the report is still written, and the tech is told before the send', async (_name, fill) => {
    const request = makeRequest({ fill });
    await openSheet(request);
    await generate();
    // a product said aloud is not on the record: one Check says so and holds the send
    expect(within(screen.getByRole('region', { name: 'Check' })).getByText(PRODUCT_READ_FAILED)).toBeTruthy();
    expect(completeButton().disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: '✓ Done' }));
    expect(completeButton().disabled).toBe(false);
    fireEvent.click(completeButton());
    await screen.findByTestId('fast-complete-sent');
    expect(sent(request).products.find((p) => p.productId === 'taurus')).toMatchObject({ totalAmount: 0.6 });
  });

  test('the gate going off since the sheet opened (404) stops the read, and the report is still written', async () => {
    const request = makeRequest({ fill: () => Object.assign(new Error('Request failed (404)'), { status: 404 }) });
    await openSheet(request);
    await generate();
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    pickCustomer('Not home — full access');
    await generate('Rewrite');
    await waitFor(() => expect(request.bodies('/generate-report')).toHaveLength(2));
    expect(request.bodies('/voice-fill/products')).toHaveLength(1);
    // voice fill is simply gone: that is not a failed read
    expect(screen.queryByText(PRODUCT_READ_FAILED)).toBeNull();
  });

  test('a read that works after one that failed takes the failure Check away', async () => {
    const request = makeRequest({ fill: () => Object.assign(new Error('down'), { status: 502 }) });
    await openSheet(request);
    await generate();
    expect(screen.getByText(PRODUCT_READ_FAILED)).toBeTruthy();
    request.fill = read([]);
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    pickCustomer('Not home — full access');
    await generate('Rewrite');
    await waitFor(() => expect(request.bodies('/voice-fill/products')).toHaveLength(2));
    expect(screen.queryByText(PRODUCT_READ_FAILED)).toBeNull();
    expect(completeButton().disabled).toBe(false);
  });

  test('a product named with no amount can be given one by saying it: the note is read again before the amount is asked for', async () => {
    const request = makeRequest({ fill: read([{ ...GEL_FIVE, amount: null, unit: '', heard: 'the Advion gel' }]) });
    await openSheet(request);
    await generate();
    expect(screen.getByText('Enter the amount for Advion Ant Bait Gel.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    fireEvent.change(screen.getByLabelText('Tell me about the visit'), { target: { value: `${NOTE} Five grams of the gel.` } });
    request.fill = read([GEL_FIVE]);
    // the missing amount does not hold a note that has not been read yet
    await generate('Rewrite');
    await waitFor(() => expect(request.bodies('/generate-report')).toHaveLength(2));
    expect(request.bodies('/voice-fill/products')).toHaveLength(2);
    expect(screen.queryByText('Enter the amount for Advion Ant Bait Gel.')).toBeNull();
  });

  test('the same note read again still asks for the amount: nothing new was said', async () => {
    const request = makeRequest({ fill: read([{ ...GEL_FIVE, amount: null, unit: '', heard: 'the Advion gel' }]) });
    await openSheet(request);
    await generate();
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    fireEvent.click(screen.getByRole('button', { name: /^Navigator SC/ }));
    expect(screen.getByText('Enter the amount for Advion Ant Bait Gel.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Rewrite' }).disabled).toBe(true);
  });
});

describe('report flow, voice fill on: a pest visit that opens with no product (a first cleanout)', () => {
  const CLEANOUT = { ...REGULAR, serviceType: 'Initial Pest Cleanout', serviceKey: 'pest_initial_cleanout' };
  async function openCleanout(request) {
    request.mockImplementation(((base) => async (path, options) => (path.split('?')[0].endsWith('/pest-recap/context')
      ? { ok: true, eligible: true, reportFlow: true, service: CLEANOUT, products: CATALOG }
      : base(path, options)))(request.getMockImplementation()));
    render(<FastCompleteSheet service={{ ...SERVICE, serviceType: 'Initial Pest Cleanout' }} request={request} onClose={() => {}} onCompleted={() => {}} voiceFillEnabled />);
    await screen.findByRole('button', { name: 'Generate AI report' });
  }

  test('Generate reads the note for products first, then writes the report from them', async () => {
    const request = makeRequest();
    await openCleanout(request);
    expect(document.querySelectorAll('.tech-product-line')).toHaveLength(0);
    await generate();
    const order = request.calls.map((call) => call.path).filter((path) => /voice-facts|voice-fill|generate-report/.test(path)).map((path) => path.split('/').pop());
    expect(order).toEqual(['products', 'voice-facts', 'generate-report']);
    expect(request.bodies('/generate-report')[0].productsApplied).toBe('Navigator SC');
  });

  test('a note that names no product is held on the visit, and no report is written', async () => {
    const request = makeRequest({ fill: read([]) });
    await openCleanout(request);
    fireEvent.change(screen.getByLabelText('Tell me about the visit'), { target: { value: NOTE } });
    fireEvent.click(screen.getByRole('button', { name: 'Generate AI report' }));
    expect(await screen.findByText('Select at least one product.')).toBeTruthy();
    expect(request.bodies('/generate-report')).toEqual([]);
  });
});

describe('report flow, voice fill on: the note\'s mic', () => {
  test('the mic hands its clip to the sheet, which sends it to our transcriber and adds the words to the note', async () => {
    const request = makeRequest();
    request.mockImplementation(((base) => async (path, options) => {
      if (path.endsWith('/voice-fill/dictation')) {
        request.calls.push({ path, options, body: null });
        return { text: 'Six ounces of Taurus inside.' };
      }
      return base(path, options);
    })(request.getMockImplementation()));
    await openSheet(request);
    expect(typeof mic.props.clipHandler).toBe('function');
    await act(async () => { await mic.props.clipHandler(new Blob(['clip'], { type: 'audio/mp4' }), 6.4); });
    const call = request.calls.find((c) => c.path === '/admin/dispatch/svc-1/fast-complete/voice-fill/dictation');
    expect(call.options.method).toBe('POST');
    expect(call.options.body).toBeInstanceOf(FormData);
    expect(call.options.body.get('duration_seconds')).toBe('6');
    expect(call.options.body.get('audio').name).toBe('note.mp4');
    expect(screen.getByLabelText('Tell me about the visit').value).toBe('Six ounces of Taurus inside.');
  });
});

describe('useNoteClip', () => {
  const clip = () => new Blob(['clip'], { type: 'audio/webm;codecs=opus' });
  const setup = (request, onText = vi.fn()) => ({ onText, ...renderHook(() => useNoteClip({ enabled: true, request, serviceId: 'svc-1', onText })) });

  test('off: there is no clip handler, so the mic keeps its own way', () => {
    const { result } = renderHook(() => useNoteClip({ enabled: false, request: vi.fn(), serviceId: 'svc-1', onText: vi.fn() }));
    expect(result.current.onClip).toBeUndefined();
  });

  test('silence asks the tech to try again and adds nothing', async () => {
    const { result, onText } = setup(vi.fn(async () => ({ text: '' })));
    await act(async () => { await result.current.onClip(clip(), 3); });
    expect(onText).not.toHaveBeenCalled();
    expect(result.current.error).toBe("Didn't catch anything. Tap the mic and try again.");
  });

  test('a failed clip shows the short message', async () => {
    const { result, onText } = setup(vi.fn(async () => { throw Object.assign(new Error('x'), { status: 502 }); }));
    await act(async () => { await result.current.onClip(clip(), 3); });
    expect(onText).not.toHaveBeenCalled();
    expect(result.current.error).toBe(NOTE_CLIP_ERROR);
  });

  test('the gate going off (404) hands the mic back, with no error', async () => {
    const { result } = setup(vi.fn(async () => { throw Object.assign(new Error('x'), { status: 404 }); }));
    await act(async () => { await result.current.onClip(clip(), 3); });
    expect(result.current.onClip).toBeUndefined();
    expect(result.current.error).toBe('');
  });

  test('an empty recording asks for nothing', async () => {
    const request = vi.fn();
    const { result } = setup(request);
    await act(async () => { await result.current.onClip(new Blob([]), 0); });
    expect(request).not.toHaveBeenCalled();
  });
});
