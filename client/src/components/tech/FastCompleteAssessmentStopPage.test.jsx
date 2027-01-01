// @vitest-environment jsdom
// A stop's Waves Assessment as one page of its Complete service sheet (owner 2027-01-01): finished only once something on it was done or
// the note names it, never with a text, a pay link or a review ask, and sent to the customer from the finished screen as on its own sheet.
import React from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { MemoryRouter } from 'react-router-dom';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

vi.mock('react-router-dom', async () => ({ ...(await vi.importActual('react-router-dom')), useOutletContext: () => ({ user: { role: 'admin' } }) }));
vi.mock('./TechTreatmentZoneModal', () => ({ default: () => null }));
vi.mock('./TechServicePhotosModal', () => ({ default: ({ serviceId, onClose }) => <div role="dialog" aria-label={`Photos of ${serviceId}`}><button type="button" onClick={onClose}>Close photos</button></div> }));
vi.mock('../../pages/admin/SchedulePage', () => ({ StationMarkingStep: () => null }));

import { sprayBothTanks } from './productLinesTestKit';
import FastCompleteSheet from './FastCompleteSheet';
import { getFastCompletionAttempt } from '../../lib/completion-resume-store';
import { assessmentSheetService } from '../../pages/tech/assessmentSheetService';
import { savedCompletionKind } from '../../hooks/useSavedFastCompletions';

vi.setConfig({ testTimeout: 30000 });
beforeEach(() => { globalThis.indexedDB = new IDBFactory(); vi.spyOn(window, 'scrollTo').mockImplementation(() => {}); });
afterEach(() => { cleanup(); localStorage.clear(); vi.restoreAllMocks(); });

const STOP = { customerName: 'Pat Jones', customerId: 'cust-1', propertyId: 'prop-1', scheduledDate: '2026-12-24', address: { line1: '123 Main St' }, status: 'confirmed' };
const ASSESSMENT = {
  ...assessmentSheetService({
    id: 'svc-a', customerName: 'Pat Jones', serviceType: 'Waves Assessment', serviceTypeRaw: 'Waves Assessment', address: '123 Main St', customerId: 'cust-1', scheduledDate: '2026-12-24', propertyId: 'prop-1',
    completionProfile: { category: 'inspection', serviceKey: 'lawn_inspection' }, inspectionCreditAvailable: true,
  }),
  typedType: 'assessment',
};
const SERVICE = {
  id: 'svc-pest', customerName: 'Pat Jones', serviceType: 'Quarterly Pest Control', address: '123 Main St', reportFlow: true, traceEligible: true, lat: 27.4, lng: -82.5,
  estimatedPrice: 95, createInvoiceOnComplete: true, billingLane: { canSkipCardCharge: true, prediction: { kind: 'invoice', amount: 95 } }, alsoFinish: [ASSESSMENT],
};
const NOTE = 'Ghost ants by the kitchen, sprayed around the outside.';

function makeRequest({ photos = [[]], offer = {}, build = async () => ({ success: true, id: 'assess-1', type: 'lawn' }), pestComplete = async () => ({ success: true }) } = {}) {
  const calls = [];
  const replies = [
    ['svc-pest/pest-recap/context', () => ({
      ok: true, eligible: true, reportFlow: true, taurusYearly: { count: 0, high: 0, low: 0, eligible: true, eligibleHigh: true, year: 2026 },
      products: [{ id: 'taurus', name: 'Navigator SC', category: 'Insecticide', default_rate: '0.2-0.8', default_unit: 'fl_oz/gal' }],
      service: { ...STOP, id: 'svc-pest', catalogServiceId: 'cat-1', serviceType: 'Quarterly Pest Control', serviceKey: 'pest_general_quarterly' },
    })],
    ['/tech-rating-allowed', () => ({ allowed: true, firstVisit: false })],
    ['/tech-tips', () => ({ available: false })],
    ['/blog-posts', () => ({ available: false, posts: [] })],
    ['/consultations/svc-a/estimate', () => ({ estimate: { state: 'none' } })],
    ['/photo-assessments/visit/svc-a/photos', () => offer],
    ['/photo-assessments/lawn', () => build()],
    ['/services/svc-a/photos', () => {
      const next = photos.length > 1 ? photos.shift() : photos[0];
      if (next === 'down') throw new Error('offline');
      return next === 'slow' ? new Promise(() => {}) : { photos: next };
    }],
    ['/photos', () => ({ photos: [] })],
    ['/treatment-zone', () => ({ enabled: true, treatmentZone: null })],
    ['/admin/schedule/generate-report', () => ({ report: 'WHAT WE FOUND\nGhost ants.\n\nWHAT WE DID AND WHY\nWe treated around the outside.' })],
    ['svc-pest/voice-facts', () => ({ available: true, status: 'read', areas: ['Outside'], pests: ['ghost ants'], spray: 'perimeter' })],
    ['svc-pest/complete', () => pestComplete()],
    ['svc-a/complete', () => ({ success: true })],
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
async function open(request, note = NOTE) {
  render(<MemoryRouter><FastCompleteSheet service={SERVICE} request={request} operatorId="tech-a" onClose={() => {}} onCompleted={() => {}} /></MemoryRouter>);
  await screen.findByRole('button', { name: 'Next' }, { timeout: 5000 });
  sprayBothTanks();
  fireEvent.change(screen.getByLabelText('Tell me about the visit'), { target: { value: note } });
  fireEvent.click(screen.getByRole('tab', { name: 'Assessment' }));
  await waitFor(() => expect(page().getAllByRole('button', { name: 'Add a photo' })[0].disabled).toBe(false), { timeout: 5000 });
}
const page = () => within(screen.getByRole('group', { name: 'Assessment' }));
const addPhoto = () => fireEvent.click(page().getAllByRole('button', { name: 'Add a photo' })[0]);
const toReport = async () => {
  await press('Done');
  await screen.findByText('Report the customer will see', {}, { timeout: 5000 });
};
const sent = (request, ids) => waitFor(() => expect(request.sent().map(({ id }) => id)).toEqual(ids), { timeout: 5000 });
const PHOTO = { id: 'ph-1', url: 'https://signed.example/ph-1.jpg', caption: null };

describe('beside a pest visit', () => {
  test('a photo added there finishes it, with no text, pay link, card choice or review ask of the stop’s', async () => {
    const request = makeRequest({ photos: [[], [PHOTO]] });
    await open(request);
    // One note and one way to the customer's messages: the stop's.
    expect(screen.getAllByLabelText('Tell me about the visit')).toHaveLength(1);
    addPhoto();
    expect(screen.getByRole('dialog', { name: 'Photos of svc-a' })).toBeTruthy();
    fireEvent.click(button('Close photos'));
    await screen.findByRole('button', { name: 'Leave open: Waves Assessment' }, { timeout: 5000 });
    await toReport();
    await press('Send and finish');
    await sent(request, ['svc-pest', 'svc-a']);
    const [pest, { body }] = request.sent();
    expect(pest.body).toMatchObject({ sendCompletionSms: true, includePayLink: true });
    expect(body).toEqual({
      idempotencyKey: expect.any(String), visitOutcome: 'completed', technicianNotes: NOTE, offerInspectionCredit: true, sendCompletionSms: false, requestReview: false,
      expectedVisit: { customerId: 'cust-1', propertyId: 'prop-1', serviceType: 'Waves Assessment', scheduledDate: '2026-12-24' },
    });
  });

  test.each([['left alone', () => {}], ['its photos opened and closed again', () => { addPhoto(); fireEvent.click(button('Close photos')); }]])('%s, it stays open', async (_, act) => {
    const request = makeRequest({ photos: [[PHOTO]] });
    await open(request);
    act();
    await toReport();
    expect(screen.getByText('Waves Assessment stays open')).toBeTruthy();
    await press('Send and finish');
    await sent(request, ['svc-pest']);
  });

  test('photos already on the visit, read only after Add a photo was tapped, are not work', async () => {
    const request = makeRequest({ photos: ['down', [PHOTO]] });
    await open(request);
    addPhoto();
    fireEvent.click(button('Close photos'));
    await waitFor(() => expect(request.mock.calls.filter(([path]) => path.endsWith('/services/svc-a/photos')).length).toBeGreaterThan(1));
    await toReport();
    expect(screen.getByText('Waves Assessment stays open')).toBeTruthy();
  });

  test('Add a photo waits for the first read of the photos', async () => {
    render(<MemoryRouter><FastCompleteSheet service={SERVICE} request={makeRequest({ photos: ['slow'] })} operatorId="tech-a" onClose={() => {}} onCompleted={() => {}} /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('tab', { name: 'Assessment' }, { timeout: 5000 }));
    await waitFor(() => expect(page().getAllByRole('button', { name: 'Add a photo' })[0].disabled).toBe(true), { timeout: 5000 });
  });

  test('a photo added before the sheet was closed still counts when it is opened again', async () => {
    await open(makeRequest({ photos: [[], [PHOTO]] }));
    addPhoto();
    fireEvent.click(button('Close photos'));
    await screen.findByRole('button', { name: 'Leave open: Waves Assessment' }, { timeout: 5000 });
    cleanup();
    render(<MemoryRouter><FastCompleteSheet service={SERVICE} request={makeRequest({ photos: [[PHOTO]] })} operatorId="tech-a" onClose={() => {}} onCompleted={() => {}} /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('tab', { name: 'Assessment' }, { timeout: 5000 }));
    await screen.findByRole('button', { name: 'Leave open: Waves Assessment' }, { timeout: 5000 });
  });

  test('the credit turned off is work, and goes on its record', async () => {
    const request = makeRequest();
    await open(request);
    fireEvent.click(page().getByRole('switch', { name: /Credit this inspection/ }));
    await toReport();
    await press('Send and finish');
    await sent(request, ['svc-pest', 'svc-a']);
    expect(request.sent()[1].body.offerInspectionCredit).toBe(false);
  });

  test('the note alone can name it, and the finished screen still builds and sends the assessment', async () => {
    const request = makeRequest({ offer: { enabled: true, photos: [PHOTO], max_photos: 5, on_site: false } });
    await open(request, `${NOTE} Assessed the lawn, thin turf by the drive.`);
    expect(page().queryByRole('region', { name: 'Photo assessment' })).toBeNull();
    await toReport();
    await press('Send and finish');
    await screen.findByText('Both visits are finished.', {}, { timeout: 5000 });
    const section = within(await screen.findByRole('region', { name: 'Send assessment' }, { timeout: 5000 }));
    fireEvent.click(section.getByRole('button', { name: 'Build lawn assessment' }));
    expect((await section.findByRole('link', { name: 'Review and send' })).getAttribute('href')).toBe('/admin/lawn-assessments?open=lawn:assess-1');
  });

  test('one built on the page is work', async () => {
    await open(makeRequest({ offer: { enabled: true, photos: [PHOTO], max_photos: 5, on_site: true } }));
    fireEvent.click(await page().findByRole('button', { name: 'Build lawn assessment' }));
    await screen.findByRole('button', { name: 'Leave open: Waves Assessment' });
  });

  test.each([
    ['the stop is finished', async () => {
      await toReport();
      await press('Send and finish');
      await screen.findByText('Both visits are finished.', {}, { timeout: 5000 });
      return within(await screen.findByRole('region', { name: 'Send assessment' }, { timeout: 5000 }));
    }, 'Review and send'],
    ['the visit is left open and added back', async () => {
      await press('Leave open: Waves Assessment');
      await press('Add back: Waves Assessment');
      return within(await page().findByRole('region', { name: 'Photo assessment' }, { timeout: 5000 }));
    }, 'Review assessment'],
  ])('one still building when %s is not built, or paid for, twice', async (_, leave, review) => {
    let land;
    const request = makeRequest({ offer: { enabled: true, photos: [PHOTO], max_photos: 5, on_site: true }, build: () => new Promise((resolve) => { land = () => resolve({ success: true, id: 'assess-1', type: 'lawn' }); }) });
    await open(request);
    fireEvent.click(await page().findByRole('button', { name: 'Build lawn assessment' }));
    const section = await leave();
    expect(section.getByRole('button', { name: /Build lawn assessment/ }).disabled).toBe(true);
    land();
    await section.findByRole('link', { name: review });
    expect(request.mock.calls.filter(([path]) => path.endsWith('/photo-assessments/lawn'))).toHaveLength(1);
  });

  test('closed while the pest visit is still sending: its saved copy opens the assessment’s own sheet', async () => {
    let finishPest;
    const request = makeRequest({ pestComplete: () => new Promise((resolve) => { finishPest = () => resolve({ success: true }); }) });
    await open(request, `${NOTE} Did the assessment.`);
    await toReport();
    await press('Send and finish');
    await waitFor(() => expect(finishPest).toBeTruthy(), { timeout: 5000 });
    cleanup();
    finishPest();
    await waitFor(async () => expect((await getFastCompletionAttempt('svc-a', 'tech-a')).attempt?.sheet).toBe('assessment'), { timeout: 5000 });
    const { attempt } = await getFastCompletionAttempt('svc-a', 'tech-a');
    expect(savedCompletionKind(attempt, { fastCompletionRecoveryOnly: true })).toBe('assessment');
    expect(request.sent().map(({ id }) => id)).toEqual(['svc-pest']);
  });
});
