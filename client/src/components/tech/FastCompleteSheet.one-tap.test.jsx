// @vitest-environment jsdom
// The one-tap report (GATE_ONE_TAP_REPORT, owner 2026-10-17): on the recurring
// pest report sheet, whose context says `oneTap: true`,
//  - the report is written in the background when the tech taps the 1-5 rating;
//  - the note is not read for products (its facts are still read);
//  - a product at 0 in stock still holds unless the context also says stockAdvisory
//    (the server sends it on a pest visit: FastCompleteSheet.report-flow.test.jsx);
//  - the trace is optional (owner 2026-10-22: required for no service): an untraced perimeter spray holds nothing, and typed feet are optional;
//  - the photo and trace reads hold nothing: a read still loading or failed sends with its field left out.
// A re-service gets the same sheet (the server sends the key for a recurring series or
// a re-service only). Every lane, typed, station and prepare path, a first cleanout that
// opens with no house mix, and a context without the key keep the sheet as it was
// (FastCompleteSheet.report-flow.test.jsx).
import React from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

vi.mock('./TechTreatmentZoneModal', () => ({ default: () => null }));
vi.mock('./TechServicePhotosModal', () => ({ default: () => null }));

import FastCompleteSheet from './FastCompleteSheet';

beforeEach(() => { vi.spyOn(window, 'scrollTo').mockImplementation(() => {}); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const CATALOG = [
  { id: 'taurus', name: 'Taurus SC', category: 'Insecticide', default_rate: '0.2-0.8', default_unit: 'fl_oz/gal' },
  { id: 'talstar', name: 'LESCO Crosscheck Plus', category: 'Insecticide' },
  { id: 'surfactant', name: 'LESCO 90/10 Nonionic Surfactant', category: 'adjuvant' },
];
const REGULAR = {
  id: 'svc-1', customerName: 'Pat Jones', customerId: 'cust-1', propertyId: 'prop-1', catalogServiceId: 'cat-1',
  serviceType: 'Quarterly Pest Control', scheduledDate: '2026-10-01', address: { line1: '123 Main St' },
  // As the server sends them: a free callback or not, and a visit of a recurring series (the one-tap scope).
  serviceKey: 'pest_general_quarterly', status: 'confirmed', isCallback: false, isRecurring: true,
};
const RESERVICE = { ...REGULAR, serviceType: 'Pest Control Re-Service', serviceKey: 'pest_re_service', isRecurring: false };
const REPORT = ['WHAT WE FOUND', 'Ants on the counter.', '', 'WHAT WE DID AND WHY', 'We treated the kitchen.', '', 'WHAT TO EXPECT', 'Fewer ants.', '', "WHAT'S NEXT", 'Wipe the counters.'].join('\n');
const NOTE = 'Ants on the kitchen counter, light. Sprayed around the outside of the house.';
const FACTS = { available: true, status: 'read', areas: ['Inside', 'Outside'], pests: ['ants'] };
const PERIMETER = { ...FACTS, spray: 'perimeter' };
const NO_STOCK = () => CATALOG.map((p) => (p.id === 'taurus' ? { ...p, inventory_unit: 'fl_oz', inventory_on_hand: '0.0000' } : p));

function makeRequest({
  service = REGULAR, facts = FACTS, trace = { enabled: true, treatmentZone: null }, products = CATALOG, context = { oneTap: true }, reportGate = null,
  photos = { photos: [] },
} = {}) {
  const calls = [];
  const request = vi.fn(async (path, options) => {
    calls.push({ path, options, body: options?.body ? JSON.parse(options.body) : null });
    if (path.split('?')[0].endsWith('/pest-recap/context')) return { ok: true, eligible: true, taurusYearly: { count: 0, high: 0, low: 0, eligible: true, year: 2026 }, reportFlow: true, service, products: typeof products === 'function' ? products() : products, ...context };
    if (path.endsWith('/tech-rating-allowed')) return { allowed: true, firstVisit: false, scaleLabels: null };
    if (path.endsWith('/tech-tips')) return { available: false };
    if (path.split('?')[0].endsWith('/promises')) return { available: false, promises: [] };
    if (path.split('?')[0].endsWith('/blog-posts')) return { available: false, posts: [] };
    // `photos` / `trace` may be functions: a read that never answers, or one that fails.
    if (path.endsWith('/photos')) return typeof photos === 'function' ? photos() : photos;
    if (path.split('?')[0].endsWith('/treatment-zone')) return typeof trace === 'function' ? trace() : trace;
    if (path === '/admin/schedule/generate-report') {
      if (reportGate) await reportGate;
      return { report: REPORT };
    }
    if (path.endsWith('/voice-facts')) return facts;
    if (path.endsWith('/voice-fill/products')) return { enabled: true, available: true, status: 'read', products: [], unclear: [] };
    if (path.endsWith('/complete')) return { success: true };
    return {};
  });
  request.calls = calls;
  request.bodies = (suffix) => calls.filter((call) => call.path.endsWith(suffix)).map((call) => call.body);
  return request;
}

const SERVICE = {
  id: 'svc-1', customerName: 'Pat Jones', serviceType: 'Quarterly Pest Control', address: '123 Main St', timeLabel: '9:00 AM',
  reportFlow: true, traceEligible: true, lat: 27.4, lng: -82.5, technicianName: 'Adam',
};

async function openSheet(request, props = {}) {
  render(<FastCompleteSheet service={SERVICE} request={request} onClose={() => {}} onCompleted={() => {}} voiceFillEnabled {...props} />);
  await screen.findByText(/Taurus SC 1.6 fl oz/);
}
const writeNote = () => fireEvent.change(screen.getByLabelText('Tell me about the visit'), { target: { value: NOTE } });
const tapRating = () => fireEvent.click(screen.getByRole('button', { name: 'No (All clear)' }));
const reportCalls = (request) => request.bodies('/generate-report');
const completeButton = () => screen.getByRole('button', { name: 'Complete & send' });
// The footer button waits on the visit's photos and promises; opening the report is its click.
// (Once the rating tap's write has landed the label reads "Back to the report".)
const STEP_BUTTON = /^(Generate AI report|Back to the report)$/;
async function openReport() {
  await waitFor(() => expect(screen.getByRole('button', { name: STEP_BUTTON }).disabled).toBe(false), { timeout: 10000 });
  fireEvent.click(screen.getByRole('button', { name: STEP_BUTTON }));
  await screen.findByText('Report the customer will see', {}, { timeout: 10000 });
}

describe('one-tap: the rating tap starts the writer', () => {
  test('a rating tap writes the report while the visit step stays shown; Generate then shows it with no second write', async () => {
    const request = makeRequest();
    await openSheet(request);
    writeNote();
    tapRating();
    await waitFor(() => expect(reportCalls(request)).toHaveLength(1));
    // still the visit step
    expect(screen.getByLabelText('Tell me about the visit')).toBeTruthy();
    expect(screen.queryByText('Report the customer will see')).toBeNull();
    // the note's facts were read, the products were not
    expect(request.bodies('/voice-facts')).toEqual([{ note: NOTE }]);
    await openReport();
    expect(reportCalls(request)).toHaveLength(1);
    expect(request.bodies('/voice-fill/products')).toEqual([]);
    expect(screen.queryByText('Confirm the products I filled.')).toBeNull();
    expect(screen.queryByText("Check what I couldn't fill.")).toBeNull();
    await waitFor(() => expect(completeButton().disabled).toBe(false));
    // a change after the write makes the report stale as it always did
    fireEvent.click(screen.getByRole('button', { name: 'Back to the visit' }));
    fireEvent.change(screen.getByLabelText('Tell me about the visit'), { target: { value: `${NOTE} Two nests.` } });
    expect(screen.getByRole('button', { name: 'Write it again' }).disabled).toBe(false);
    expect(reportCalls(request)).toHaveLength(1);
  });

  test('while the write runs the button stays live and only opens the report; it never starts a second write', async () => {
    let release;
    const reportGate = new Promise((resolve) => { release = resolve; });
    const request = makeRequest({ reportGate });
    await openSheet(request);
    writeNote();
    tapRating();
    await waitFor(() => expect(reportCalls(request)).toHaveLength(1));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Generate AI report' }).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: 'Generate AI report' }));
    expect(await screen.findByText('Writing the report…')).toBeTruthy();
    expect(reportCalls(request)).toHaveLength(1);
    release();
    await screen.findByText('Report the customer will see');
    expect(reportCalls(request)).toHaveLength(1);
  });

  test('one rating tap is one write: a second tap on a current report asks for nothing', async () => {
    const request = makeRequest();
    await openSheet(request);
    writeNote();
    tapRating();
    await waitFor(() => expect(reportCalls(request)).toHaveLength(1));
    tapRating();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(reportCalls(request)).toHaveLength(1);
  });

  test('a context without the key writes nothing on the tap, and reads the note for products', async () => {
    const request = makeRequest({ context: {} });
    await openSheet(request);
    writeNote();
    tapRating();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(reportCalls(request)).toHaveLength(0);
    await openReport();
    expect(request.bodies('/voice-fill/products')).toEqual([{ note: NOTE }]);
  });
});

describe('one-tap: a product at 0 in stock', () => {
  // Without `stockAdvisory` in the context, /complete refuses a deduction below zero (the server sends the key on a pest,
  // lawn or tree & shrub visit), so the one-tap report keeps the hold: letting it through would only move the refusal to the last tap.
  test.each([['gate on', { oneTap: true }], ['gate off', {}]])('%s: the hold stays, and nothing says the visit can still go', async (_label, context) => {
    const request = makeRequest({ products: NO_STOCK, context });
    await openSheet(request);
    writeNote();
    tapRating();
    expect(screen.getByText('Taurus SC shows 0 in stock. Update inventory or remove it.')).toBeTruthy();
    expect(screen.queryByText(/You can still send/)).toBeNull();
    expect(screen.getByRole('button', { name: 'Check stock' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Generate AI report' }).disabled).toBe(true);
    // The rating tap's write waits on the same hold.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(reportCalls(request)).toHaveLength(0);
  });

  test('with stockAdvisory too: each product at 0 gets its own line and one Check stock, and the rating tap writes', async () => {
    const twoOut = () => CATALOG.map((p) => (p.id === 'surfactant' ? p : { ...p, inventory_unit: 'fl_oz', inventory_on_hand: '0.0000' }));
    const request = makeRequest({ products: twoOut, context: { oneTap: true, stockAdvisory: true } });
    await openSheet(request);
    expect(screen.getByText('Taurus SC shows 0 in stock. You can still send. The office will restock it.')).toBeTruthy();
    expect(screen.getByText('LESCO Crosscheck Plus shows 0 in stock. You can still send. The office will restock it.')).toBeTruthy();
    expect(screen.getAllByRole('button', { name: 'Check stock' })).toHaveLength(1);
    writeNote();
    tapRating();
    await waitFor(() => expect(reportCalls(request)).toHaveLength(1));
  });
});

// The photo and trace reads hold nothing on the one-tap report (owner 2026-10-17, the scope page's "Loading photos"
// and "Check the trace" holds and their Full form escapes). The body then omits the field of a read that did not
// answer, so /complete skips that check instead of refusing a mismatch (an answered read still sends it).
describe('one-tap: the photo and trace reads hold nothing', () => {
  const never = () => new Promise(() => {});
  const failed = () => Promise.reject(Object.assign(new Error('Read failed'), { status: 503 }));
  const openWithFullForm = async (request) => {
    const onFullForm = vi.fn();
    render(<FastCompleteSheet service={SERVICE} request={request} onClose={() => {}} onCompleted={() => {}} onFullForm={onFullForm} voiceFillEnabled />);
    await screen.findByText(/Taurus SC 1.6 fl oz/);
    return onFullForm;
  };
  const sentBody = async (request) => {
    await waitFor(() => expect(completeButton().disabled).toBe(false));
    fireEvent.click(completeButton());
    await waitFor(() => expect(request.bodies('/complete')).toHaveLength(1));
    return request.bodies('/complete')[0];
  };

  test('a photo read still loading: the tap writes, the report opens and sends, with no photoCaptionsSeen', async () => {
    const request = makeRequest({ photos: never });
    await openWithFullForm(request);
    writeNote();
    tapRating();
    await waitFor(() => expect(reportCalls(request)).toHaveLength(1));
    await openReport();
    const body = await sentBody(request);
    expect('photoCaptionsSeen' in body).toBe(false);
    // the trace read answered (none saved), so its check still goes
    expect(body.traceSeen).toBeNull();
    expect(screen.queryByRole('button', { name: 'Full form' })).toBeNull();
  });

  test('a photo read that failed (photos outside the note box): it sends, with no photoCaptionsSeen', async () => {
    const request = makeRequest({ photos: failed });
    await openSheet(request);
    writeNote();
    tapRating();
    await openReport();
    const body = await sentBody(request);
    // an empty list would be refused if saved photos carry descriptions
    expect('photoCaptionsSeen' in body).toBe(false);
  });

  test('a trace read that failed: no hold, no Full form, typed feet cover the spray, and the body omits traceSeen', async () => {
    const request = makeRequest({ facts: PERIMETER, trace: failed });
    await openWithFullForm(request);
    writeNote();
    tapRating();
    await openReport();
    expect(screen.queryByText(/Couldn’t check for a saved trace/)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Full form' })).toBeNull();
    // its retry stays offered
    expect(screen.getByRole('button', { name: 'Check the trace again' })).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Feet sprayed'), { target: { value: '150' } });
    const body = await sentBody(request);
    expect('traceSeen' in body).toBe(false);
    // the photo read answered, so its check still goes
    expect(body.photoCaptionsSeen).toEqual([]);
    expect(body.products.find((p) => p.applicationMethod === 'perimeter_spray')).toMatchObject({ areaValue: 150, areaUnit: 'linear_ft' });
  });

  test('a trace read still loading: the feet box shows and the body omits traceSeen', async () => {
    const request = makeRequest({ facts: PERIMETER, trace: never });
    await openSheet(request);
    writeNote();
    tapRating();
    await openReport();
    expect(screen.queryByText('Checking for a saved trace…')).toBeNull();
    fireEvent.change(screen.getByLabelText('Feet sprayed'), { target: { value: '120' } });
    const body = await sentBody(request);
    expect('traceSeen' in body).toBe(false);
  });

  test('gate off: a trace read that failed still holds and offers the Full form', async () => {
    const request = makeRequest({ facts: PERIMETER, trace: failed, context: {} });
    await openWithFullForm(request);
    expect(await screen.findByRole('button', { name: 'Full form' })).toBeTruthy();
  });
});

describe('one-tap: the trace is optional', () => {
  // Codex #6452: the trace is offered beside a perimeter spray only, which the rating tap's write makes known, so the
  // visit step offers it on the same page right after that write.
  test('the rating tap\'s write shows the perimeter, and the visit step then offers the trace as optional', async () => {
    const request = makeRequest({ facts: PERIMETER });
    await openSheet(request);
    expect(screen.queryByRole('button', { name: 'Trace where we sprayed' })).toBeNull();
    writeNote();
    tapRating();
    const traceButton = await screen.findByRole('button', { name: 'Trace where we sprayed' }, { timeout: 10000 });
    expect(within(traceButton.closest('section')).getByText('Optional')).toBeTruthy();
    // still the visit step
    expect(screen.getByLabelText('Tell me about the visit')).toBeTruthy();
  });

  test('a perimeter spray with no saved trace holds nothing: the feet box is optional, and typed feet go on the record', async () => {
    const request = makeRequest({ facts: PERIMETER });
    await openSheet(request);
    writeNote();
    tapRating();
    await openReport();
    // owner 2026-10-22: no trace, and no typed feet, is required
    expect(screen.queryByText('Type the feet you sprayed, or trace it.')).toBeNull();
    expect(screen.queryByText(/Use the Full form/)).toBeNull();
    expect(completeButton().disabled).toBe(false);
    // the trace stays offered
    expect(screen.getByRole('button', { name: 'Trace where we sprayed' })).toBeTruthy();
    const feet = screen.getByLabelText('Feet sprayed');
    expect(feet.getAttribute('inputmode')).toBe('numeric');
    fireEvent.change(feet, { target: { value: '180' } });
    // typed feet are not what the writer reads: the report is still current
    expect(screen.queryByRole('button', { name: 'Write it again' })).toBeNull();
    expect(reportCalls(request)).toHaveLength(1);
    expect(completeButton().disabled).toBe(false);
    fireEvent.click(completeButton());
    await screen.findByTestId('fast-complete-sent');
    const [body] = request.bodies('/complete');
    const perimeter = body.products.filter((product) => product.applicationMethod === 'perimeter_spray');
    expect(perimeter.length).toBeGreaterThan(0);
    for (const product of perimeter) expect([product.areaValue, product.areaUnit]).toEqual([180, 'linear_ft']);
  });

  test('a perimeter spray with no saved trace and no feet sends: the perimeter row goes with no length (areaValue null)', async () => {
    const request = makeRequest({ facts: PERIMETER });
    await openSheet(request);
    writeNote();
    tapRating();
    await openReport();
    expect(completeButton().disabled).toBe(false);
    fireEvent.click(completeButton());
    await screen.findByTestId('fast-complete-sent');
    const [body] = request.bodies('/complete');
    expect(body.traceSeen).toBeNull();
    for (const product of body.products.filter((p) => p.applicationMethod === 'perimeter_spray')) {
      expect(product.areaValue).toBeNull();
    }
  });

  test('a saved trace gives the feet: no input, and the trace\'s feet are sent', async () => {
    const zone = { linear_ft: 150, capture_mode: 'perimeter', updated_at: '2026-10-02T05:00:00.000Z' };
    const request = makeRequest({ facts: PERIMETER, trace: { enabled: true, treatmentZone: zone } });
    await openSheet(request);
    writeNote();
    tapRating();
    await openReport();
    expect(screen.queryByLabelText('Feet sprayed')).toBeNull();
    await waitFor(() => expect(completeButton().disabled).toBe(false));
    fireEvent.click(completeButton());
    await screen.findByTestId('fast-complete-sent');
    const [body] = request.bodies('/complete');
    for (const product of body.products.filter((p) => p.applicationMethod === 'perimeter_spray')) {
      expect([product.areaValue, product.areaUnit]).toEqual([150, 'linear_ft']);
    }
  });

  test('a saved trace that gives no feet (an outline) keeps the saved-trace consistency hold: no feet box', async () => {
    const outline = { linear_ft: null, capture_mode: 'yard', updated_at: '2026-10-02T05:00:00.000Z' };
    const request = makeRequest({ facts: PERIMETER, trace: { enabled: true, treatmentZone: outline } });
    await openSheet(request);
    writeNote();
    tapRating();
    await openReport();
    expect(screen.queryByLabelText('Feet sprayed')).toBeNull();
    expect(screen.queryByText('Type the feet you sprayed, or trace it.')).toBeNull();
    // An outline beside a perimeter spray would show on the report as the area sprayed (Codex #6452): it holds.
    expect(await screen.findByText('Your saved trace is an outline, not the perimeter you sprayed. Remove the trace, or trace the perimeter.')).toBeTruthy();
    expect(completeButton().disabled).toBe(true);
    expect(screen.getByRole('button', { name: 'Remove the trace' })).toBeTruthy();
  });

  // Typed feet are optional, but a typed mistake is corrected, never dropped (Codex #6452).
  test('typed feet that are not a whole number above 0 hold the send; an empty box does not', async () => {
    const request = makeRequest({ facts: PERIMETER });
    await openSheet(request);
    writeNote();
    tapRating();
    await openReport();
    const feet = screen.getByLabelText('Feet sprayed');
    for (const bad of ['0', '-4', '12.5']) {
      fireEvent.change(feet, { target: { value: bad } });
      expect(screen.getByText('Type the feet as a whole number above 0, or leave the box empty.')).toBeTruthy();
      expect(completeButton().disabled).toBe(true);
    }
    fireEvent.change(feet, { target: { value: '' } });
    expect(screen.queryByText('Type the feet as a whole number above 0, or leave the box empty.')).toBeNull();
    expect(completeButton().disabled).toBe(false);
  });

  test('a visit that cannot be traced still takes typed feet, with no Full form hold and no hold at all', async () => {
    const request = makeRequest({ facts: PERIMETER });
    render(<FastCompleteSheet service={{ ...SERVICE, traceEligible: false }} request={request} onClose={() => {}} onCompleted={() => {}} voiceFillEnabled />);
    await screen.findByText(/Taurus SC 1.6 fl oz/);
    writeNote();
    tapRating();
    await openReport();
    expect(screen.queryByText('Type the feet you sprayed, or trace it.')).toBeNull();
    expect(screen.queryByText(/can’t be traced here/)).toBeNull();
    expect(completeButton().disabled).toBe(false);
    fireEvent.change(screen.getByLabelText('Feet sprayed'), { target: { value: '90' } });
    expect(completeButton().disabled).toBe(false);
  });

  test('gate off: no trace hold either, and there is no feet input', async () => {
    const request = makeRequest({ facts: PERIMETER, context: {} });
    await openSheet(request, { voiceFillEnabled: false });
    writeNote();
    tapRating();
    await openReport();
    // owner 2026-10-22: no untraced-perimeter hold on any visit, gate on or off
    expect(screen.queryByText('Trace where you sprayed: Taurus SC is a perimeter spray.')).toBeNull();
    expect(screen.queryByLabelText('Feet sprayed')).toBeNull();
    expect(completeButton().disabled).toBe(false);
    expect(screen.getByRole('button', { name: 'Trace where we sprayed' })).toBeTruthy();
  });
});

describe('one-tap: the visit identity echoes the series', () => {
  async function completeVisit(request, props) {
    await openSheet(request, props);
    writeNote();
    tapRating();
    await openReport();
    await waitFor(() => expect(completeButton().disabled).toBe(false));
    fireEvent.click(completeButton());
    await screen.findByTestId('fast-complete-sent');
    return request.bodies('/complete')[0];
  }

  test('gate on: /complete sends isRecurring with the visit identity, for the server to re-check under its lock', async () => {
    const body = await completeVisit(makeRequest());
    expect(body.expectedVisit).toMatchObject({ isRecurring: true, isCallback: false });
  });

  test('gate off: the identity is as it was, with no series', async () => {
    const body = await completeVisit(makeRequest({ context: {} }), { voiceFillEnabled: false });
    expect(body.expectedVisit).toMatchObject({ isCallback: false });
    expect('isRecurring' in body.expectedVisit).toBe(false);
  });
});

describe('one-tap: a re-service', () => {
  const openReservice = async (request) => {
    render(<FastCompleteSheet service={{ ...SERVICE, serviceType: 'Pest Control Re-Service' }} request={request} onClose={() => {}} onCompleted={() => {}} voiceFillEnabled />);
    await screen.findByText(/Taurus SC/);
  };

  test('gets the one-tap sheet: the tap writes, the note is not read for products, an untraced spray holds nothing and typed feet are optional', async () => {
    const request = makeRequest({ service: RESERVICE, facts: PERIMETER });
    await openReservice(request);
    writeNote();
    tapRating();
    await waitFor(() => expect(reportCalls(request)).toHaveLength(1));
    await openReport();
    expect(reportCalls(request)).toHaveLength(1);
    expect(request.bodies('/voice-fill/products')).toEqual([]);
    expect(screen.queryByText('Type the feet you sprayed, or trace it.')).toBeNull();
    expect(screen.getByLabelText('Feet sprayed')).toBeTruthy();
    expect(completeButton().disabled).toBe(false);
  });

  test('a context without the key keeps the re-service sheet as it was', async () => {
    const request = makeRequest({ service: RESERVICE, facts: PERIMETER, context: {} });
    await openReservice(request);
    writeNote();
    tapRating();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(reportCalls(request)).toHaveLength(0);
    await openReport();
    expect(request.bodies('/voice-fill/products')).toEqual([{ note: NOTE }]);
    expect(screen.queryByLabelText('Feet sprayed')).toBeNull();
  });
});

describe('one-tap: not a plain recurring pest report', () => {
  test('a first cleanout opens with no house mix: the tap writes nothing and Generate still reads the note for products', async () => {
    const CLEANOUT = { ...REGULAR, serviceType: 'Initial Pest Cleanout', serviceKey: 'pest_initial_cleanout' };
    const request = makeRequest({ service: CLEANOUT });
    render(<FastCompleteSheet service={{ ...SERVICE, serviceType: 'Initial Pest Cleanout' }} request={request} onClose={() => {}} onCompleted={() => {}} voiceFillEnabled />);
    await screen.findByRole('button', { name: 'Generate AI report' });
    expect(screen.getByText('None selected')).toBeTruthy();
    writeNote();
    tapRating();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(reportCalls(request)).toHaveLength(0);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Generate AI report' }).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: 'Generate AI report' }));
    await waitFor(() => expect(request.bodies('/voice-fill/products')).toEqual([{ note: NOTE }]));
  });
});
