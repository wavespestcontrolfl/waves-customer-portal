// @vitest-environment jsdom
// Waves Assessment Fast Complete: a note gates Complete, and the /complete body
// carries only what the tech said (no outcome, products, rating, texts or review
// ask), with the inspection credit sent only when its toggle was shown.
import React from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import FastCompleteAssessmentSheet, { assessmentCompletionBody, assessmentVisitIdentity } from './FastCompleteAssessmentSheet';

// The admin shell hands the server-returned role down through its Outlet context.
let mockRole = 'admin';
vi.mock('react-router-dom', async () => ({
  ...(await vi.importActual('react-router-dom')),
  useOutletContext: () => (mockRole ? { user: { role: mockRole } } : undefined),
}));

vi.setConfig({ testTimeout: 30000 });

beforeEach(() => { mockRole = 'admin'; vi.spyOn(window, 'scrollTo').mockImplementation(() => {}); });
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// The schedule row Dispatch passes (DispatchPageV2.jsx).
const SERVICE = {
  id: 'svc-a',
  customerName: 'Pat Jones',
  serviceType: 'Waves Assessment',
  address: '123 Main St',
  timeLabel: '2:00 PM',
  routedCustomerId: 'cust-1',
  routedScheduledDate: '2026-10-09',
  routedPropertyId: 'prop-1',
  routedServiceType: 'Waves Assessment',
  completionProfile: { category: 'inspection', serviceKey: 'lawn_inspection' },
  inspectionCreditAvailable: true,
};

function makeRequest({ photos = [], completeError = null, estimate = undefined, estimateError = null, completeResponse = { success: true } } = {}) {
  const calls = [];
  const request = vi.fn(async (path, options = {}) => {
    calls.push({ path, method: options.method || 'GET', body: options.body ? JSON.parse(options.body) : null });
    if (path === '/admin/consultations/svc-a/estimate') {
      if (estimateError) throw estimateError;
      return estimate === undefined ? {} : { estimate };
    }
    if (path === '/tech/services/svc-a/photos') return { photos };
    if (path === '/admin/dispatch/svc-a/complete') {
      if (completeError) throw completeError;
      return completeResponse;
    }
    return {};
  });
  request.calls = calls;
  return request;
}

async function openSheet(request = makeRequest(), service = SERVICE, props = {}) {
  render(<FastCompleteAssessmentSheet service={service} request={request} onClose={() => {}} {...props} />);
  await screen.findByLabelText('Tell me about the visit');
  return request;
}

const note = () => screen.getByLabelText('Tell me about the visit');
const completeButton = () => screen.getByRole('button', { name: 'Complete assessment' });
const posts = (request, suffix) => request.calls.filter((call) => call.method === 'POST' && call.path.endsWith(suffix));

describe('FastCompleteAssessmentSheet', () => {
  test('asks for a note and nothing about how it went, what was recommended or whether it happened', async () => {
    const request = await openSheet();
    expect(note().getAttribute('placeholder')).toBe('What did you find?');
    for (const name of ['Warm', 'Cold', 'Lost', 'Completed', 'Incomplete', 'Quarterly pest', 'Full form']) {
      expect(screen.queryByRole('button', { name })).toBeNull();
    }
    expect(screen.queryByLabelText(/call back/i)).toBeNull();
    expect(screen.queryByText(/recommended|product|rating|pest pressure|review|customer text/i)).toBeNull();
    // The recorded outcome is not read either.
    expect(request.calls.some((call) => call.path.endsWith('/outcome'))).toBe(false);
  });

  test('Complete is blocked without a note, and nothing is sent', async () => {
    const request = await openSheet();
    expect(screen.getByText('Tell me about the visit.', { selector: 'p' })).toBeTruthy();
    expect(completeButton().disabled).toBe(true);
    fireEvent.click(completeButton());
    expect(posts(request, '/complete')).toHaveLength(0);
    fireEvent.change(note(), { target: { value: 'Walked the yard with the owner.' } });
    expect(completeButton().disabled).toBe(false);
  });

  test('makes exactly one write, with the note and the credit as the explicit boolean', async () => {
    const request = await openSheet();
    fireEvent.change(note(), { target: { value: '  Chinch bugs in the front, wants a quote.  ' } });
    fireEvent.click(completeButton());

    await waitFor(() => expect(posts(request, '/complete')).toHaveLength(1));
    const writes = request.calls.filter((call) => call.method === 'POST').map((call) => call.path);
    expect(writes).toEqual(['/admin/dispatch/svc-a/complete']);
    const { idempotencyKey, ...rest } = posts(request, '/complete')[0].body;
    expect(typeof idempotencyKey).toBe('string');
    expect(rest).toEqual({
      visitOutcome: 'completed',
      expectedVisit: { customerId: 'cust-1', propertyId: 'prop-1', serviceType: 'Waves Assessment', scheduledDate: '2026-10-09' },
      technicianNotes: 'Chinch bugs in the front, wants a quote.',
      offerInspectionCredit: true,
      sendCompletionSms: false,
      requestReview: false,
    });
  });

  test('the visit\'s photos show once, in the note\'s box, and one can be removed there', async () => {
    const request = await openSheet(makeRequest({ photos: [{ id: 'ph-1', caption: 'Front lawn', url: 'https://signed.example/1.jpg' }] }));
    await waitFor(() => expect(document.querySelectorAll('img[src="https://signed.example/1.jpg"]')).toHaveLength(1));
    fireEvent.click(screen.getByRole('button', { name: /remove/i }));
    // The removal asks first, and holds Complete meanwhile.
    fireEvent.change(note(), { target: { value: 'Walked it.' } });
    expect(completeButton().disabled).toBe(true);
    expect(request.calls.some((call) => call.method === 'DELETE')).toBe(false);
  });

  test('turning the credit off sends false', async () => {
    const request = await openSheet();
    const toggle = screen.getByRole('switch', { name: 'Credit this inspection toward booked service' });
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    fireEvent.click(toggle);
    fireEvent.change(note(), { target: { value: 'Quick look.' } });
    fireEvent.click(completeButton());
    await waitFor(() => expect(posts(request, '/complete')).toHaveLength(1));
    expect(posts(request, '/complete')[0].body.offerInspectionCredit).toBe(false);
  });

  test.each([
    ['the credit lane is off', { inspectionCreditAvailable: false }],
    ['the profile is not an inspection', { completionProfile: { category: 'lawn_care', serviceKey: 'lawn_inspection' } }],
    ['the profile read failed', { completionProfileLookupFailed: true }],
  ])('the credit toggle is hidden when %s, and the field is not sent', async (_label, overrides) => {
    const request = await openSheet(makeRequest(), { ...SERVICE, ...overrides });
    expect(screen.queryByRole('switch', { name: 'Credit this inspection toward booked service' })).toBeNull();
    fireEvent.change(note(), { target: { value: 'Quick look.' } });
    fireEvent.click(completeButton());
    await waitFor(() => expect(posts(request, '/complete')).toHaveLength(1));
    expect(posts(request, '/complete')[0].body).not.toHaveProperty('offerInspectionCredit');
  });

  test('a refusal of the completion shows the server\'s words, and closing refreshes the schedule', async () => {
    const onClose = vi.fn();
    const request = makeRequest({ completeError: Object.assign(new Error('This visit changed since it was opened.'), { status: 409, code: 'visit_identity_changed' }) });
    await openSheet(request, SERVICE, { onClose });
    fireEvent.change(note(), { target: { value: 'Looked fine.' } });
    fireEvent.click(completeButton());
    expect(await screen.findByText('This visit changed since it was opened.')).toBeTruthy();
    expect(request.calls.filter((call) => call.method === 'POST')).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(onClose).toHaveBeenCalledWith({ refresh: true });
  });

  test('a clean close without any failure does not ask for a refresh', async () => {
    const onClose = vi.fn();
    await openSheet(makeRequest(), SERVICE, { onClose });
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(onClose).toHaveBeenCalledWith(undefined);
  });

  test('a retry after a dropped completion resends the same body and key', async () => {
    const request = makeRequest({ completeError: Object.assign(new Error('Network down'), { status: 503 }) });
    await openSheet(request);
    fireEvent.change(note(), { target: { value: 'Looked fine.' } });
    fireEvent.click(completeButton());
    const retry = await screen.findByRole('button', { name: 'Retry' });
    fireEvent.click(retry);
    await waitFor(() => expect(posts(request, '/complete')).toHaveLength(2));
    // Same body, same idempotency key.
    expect(posts(request, '/complete')[1].body).toEqual(posts(request, '/complete')[0].body);
  });
});

const SENT_ESTIMATE = {
  state: 'found',
  estimate: {
    id: 'est-1', slug: 'EST-2026-0001', status: 'sent', sentAt: '2026-10-03T14:00:00.000Z',
    createdAt: '2026-10-02T14:00:00.000Z', monthlyTotal: 59, annualTotal: 708, onetimeTotal: 0,
  },
};

describe('the estimate line', () => {
  const links = () => screen.getAllByRole('link');

  test('shows the estimate\'s own total, status and a staff link; nothing to type', async () => {
    const request = makeRequest({ estimate: SENT_ESTIMATE });
    await openSheet(request);
    expect(await screen.findByText('Estimate sent Oct 3')).toBeTruthy();
    const link = screen.getByRole('link', { name: 'Open estimate' });
    expect(link.getAttribute('href')).toBe('/admin/estimates?estimateId=est-1');
    expect(link.getAttribute('target')).toBe('_blank');
    // Never the customer's token link.
    expect(links().map((a) => a.getAttribute('href')).join(' ')).not.toMatch(/token|\/estimate\//);
    // No price input anywhere on the sheet.
    expect(screen.queryByPlaceholderText('$')).toBeNull();
    expect(screen.queryByLabelText(/price|amount|quote/i)).toBeNull();
    expect(screen.queryByRole('spinbutton')).toBeNull();
    expect(request.calls.filter((call) => call.path.endsWith('/estimate'))).toEqual([{ path: '/admin/consultations/svc-a/estimate', method: 'GET', body: null }]);
  });

  test('a draft says it is not sent', async () => {
    await openSheet(makeRequest({ estimate: { state: 'found', estimate: { ...SENT_ESTIMATE.estimate, status: 'draft', sentAt: null } } }));
    expect(await screen.findByText('Estimate draft, not sent yet')).toBeTruthy();
  });

  // The stored totals are accounting figures, not the quoted price. Even if a
  // response carried them, the sheet prints no amount and no cadence.
  test.each([
    ['a per-application plan stored as $50 monthly', { monthlyTotal: 50, annualTotal: 600, onetimeTotal: 0 }],
    ['a recurring-or-one-time estimate', { monthlyTotal: 59, annualTotal: 708, onetimeTotal: 249, showOneTimeOption: true }],
  ])('%s: no amount, no "/ month", no added one-time', async (_label, totals) => {
    await openSheet(makeRequest({ estimate: { state: 'found', estimate: { ...SENT_ESTIMATE.estimate, ...totals } } }));
    const line = await screen.findByText('Estimate sent Oct 3');
    const card = line.closest('section');
    expect(card.textContent).toBe('Estimate sent Oct 3Open estimate');
    // The card is the whole estimate line; no dollar figure anywhere on the sheet.
    expect(document.body.textContent).not.toMatch(/\$|\d+\.\d\d|one-time/i);
  });

  test('a suppressed send (status sent, no delivery date) reads "Not sent yet", never a date', async () => {
    await openSheet(makeRequest({ estimate: { state: 'found', estimate: { ...SENT_ESTIMATE.estimate, sentAt: null } } }));
    expect(await screen.findByText('Estimate not sent yet')).toBeTruthy();
  });

  test('no estimate yet: only a link that starts one for this customer', async () => {
    await openSheet(makeRequest({ estimate: { state: 'none' } }));
    await screen.findByRole('link', { name: 'Create estimate' });
    expect(screen.queryByText('No estimate yet')).toBeNull();
    const href = screen.getByRole('link', { name: 'Create estimate' }).getAttribute('href');
    expect(href).toContain('/admin/estimates?');
    expect(href).toContain('customerId=cust-1');
  });

  test('a retired (declined, expired or archived) estimate shows no amount and no open link', async () => {
    await openSheet(makeRequest({ estimate: { state: 'retired', status: 'declined' } }));
    expect(await screen.findByText('No current estimate · the last one was declined')).toBeTruthy();
    expect(screen.queryByText(/\$/)).toBeNull();
    expect(screen.queryByRole('link', { name: 'Open estimate' })).toBeNull();
  });

  test.each([
    ['more than one live estimate', { state: 'ambiguous' }],
    ['an unreadable estimate', { state: 'unavailable' }],
  ])('shows nothing for %s', async (_label, estimate) => {
    const request = makeRequest({ estimate });
    await openSheet(request);
    await waitFor(() => expect(request.calls.some((call) => call.path.endsWith('/estimate'))).toBe(true));
    expect(screen.queryByText(/estimate/i)).toBeNull();
    expect(screen.queryByRole('link')).toBeNull();
  });

  test('a failed estimate read does not block the sheet or the completion', async () => {
    const request = makeRequest({ estimateError: Object.assign(new Error('boom'), { status: 500 }) });
    await openSheet(request);
    fireEvent.change(note(), { target: { value: 'Walked it.' } });
    fireEvent.click(completeButton());
    await waitFor(() => expect(posts(request, '/complete')).toHaveLength(1));
    expect(screen.queryByText(/No estimate yet/)).toBeNull();
  });

  // What the server says about this technician making estimates (GET /tech/walkup-estimates/setup).
  const asTechnician = (enabled) => {
    mockRole = 'technician';
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ enabled }) })));
  };

  test('a technician opens the visit\'s estimate in the estimate tool, not on the office page', async () => {
    asTechnician(true);
    await openSheet(makeRequest({ estimate: SENT_ESTIMATE }));
    const link = await screen.findByRole('link', { name: 'Open estimate' });
    expect(link.getAttribute('href')).toBe(`/admin/walkup-estimate/estimate-${SENT_ESTIMATE.estimate.id}`);
  });

  test('a technician with no estimate yet starts one for this visit', async () => {
    asTechnician(true);
    await openSheet(makeRequest({ estimate: { state: 'none' } }));
    const link = await screen.findByRole('link', { name: 'Create estimate' });
    expect(link.getAttribute('href')).toBe('/admin/walkup-estimate/visit-svc-a');
  });

  test('a technician the office has not let make estimates sees the line and no button', async () => {
    asTechnician(false);
    await openSheet(makeRequest({ estimate: SENT_ESTIMATE }));
    expect(await screen.findByText('Estimate sent Oct 3')).toBeTruthy();
    expect(screen.queryByRole('link')).toBeNull();
  });

  test('an unknown role gets no button', async () => {
    mockRole = null;
    await openSheet(makeRequest({ estimate: SENT_ESTIMATE }));
    expect(await screen.findByText('Estimate sent Oct 3')).toBeTruthy();
    expect(screen.queryByRole('link')).toBeNull();
  });

  test('an admin answer with no id offers no dead Open link', async () => {
    await openSheet(makeRequest({ estimate: { state: 'found', estimate: { status: 'sent', sentAt: '2026-10-03T14:00:00.000Z' } } }));
    expect(await screen.findByText('Estimate sent Oct 3')).toBeTruthy();
    expect(screen.queryByRole('link')).toBeNull();
  });

  test('Create estimate prefills the visit\'s full address, not the short display line', async () => {
    await openSheet(makeRequest({ estimate: { state: 'none' } }), { ...SERVICE, address: '123 Main St', fullAddress: '123 Main St, Bradenton, FL 34201' });
    await screen.findByRole('link', { name: 'Create estimate' });
    const href = screen.getByRole('link', { name: 'Create estimate' }).getAttribute('href');
    expect(new URL(href, 'http://x').searchParams.get('address')).toBe('123 Main St, Bradenton, FL 34201');
  });

  test('coming back to the tab re-reads the estimate, one request at a time, and keeps what the tech typed', async () => {
    let current = { state: 'none' };
    let release = null;
    const base = makeRequest();
    const request = vi.fn(async (path, options) => {
      if (path === '/admin/consultations/svc-a/estimate') {
        base.calls.push({ path, method: 'GET', body: null });
        if (release === 'hold') await new Promise((resolve) => { release = resolve; });
        return { estimate: current };
      }
      return base(path, options);
    });
    request.calls = base.calls;
    const reads = () => request.calls.filter((call) => call.path.endsWith('/estimate')).length;
    await openSheet(request);
    await screen.findByRole('link', { name: 'Create estimate' });
    fireEvent.change(note(), { target: { value: 'Walked the yard.' } });
    // The admin made and sent the estimate in the other tab, then came back.
    screen.getByRole('link', { name: 'Create estimate' }).focus();
    current = SENT_ESTIMATE;
    release = 'hold';
    fireEvent(window, new Event('focus'));
    await waitFor(() => expect(reads()).toBe(2));
    // A second return while the first read is in flight starts no second request.
    fireEvent(window, new Event('focus'));
    fireEvent(document, new Event('visibilitychange'));
    expect(reads()).toBe(2);
    release();
    expect(await screen.findByText('Estimate sent Oct 3')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Open estimate' })).toBeTruthy();
    expect(note().value).toBe('Walked the yard.');
    fireEvent.click(completeButton());
    await waitFor(() => expect(posts(request, '/complete')).toHaveLength(1));
    expect(posts(request, '/complete')[0].body.technicianNotes).toBe('Walked the yard.');
  });

  test('a failed re-read keeps the estimate line already shown', async () => {
    let fail = false;
    const base = makeRequest({ estimate: SENT_ESTIMATE });
    const request = vi.fn(async (path, options) => {
      if (fail && path === '/admin/consultations/svc-a/estimate') throw new Error('offline');
      return base(path, options);
    });
    request.calls = base.calls;
    await openSheet(request);
    await screen.findByText('Estimate sent Oct 3');
    screen.getByRole('link', { name: 'Open estimate' }).focus();
    fail = true;
    fireEvent(window, new Event('focus'));
    await waitFor(() => expect(request.mock.calls.filter(([path]) => path.endsWith('/estimate')).length).toBe(2));
    expect(screen.getByText('Estimate sent Oct 3')).toBeTruthy();
  });

});

describe('assessment sheet helpers', () => {
  test('the visit identity leaves out what the row does not carry', () => {
    expect(assessmentVisitIdentity({ routedCustomerId: null, routedPropertyId: undefined, routedServiceType: null, routedScheduledDate: null })).toEqual({});
    expect(assessmentVisitIdentity({ routedPropertyId: null })).toEqual({ propertyId: null });
  });

  test('the body omits the credit unless it is a boolean and the identity unless it has keys', () => {
    expect(assessmentCompletionBody({ note: ' x ', offerCredit: null, expectedVisit: {} })).toEqual({
      visitOutcome: 'completed', technicianNotes: 'x', sendCompletionSms: false, requestReview: false,
    });
  });
});
