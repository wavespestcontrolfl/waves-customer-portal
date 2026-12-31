// @vitest-environment jsdom
// The lawn assessment on the Complete assessment sheet: an admin builds one from
// the visit's own photos and gets a link to its review, before Complete while the
// visit is on site, or on the saved view. Nothing is built before the button, one
// build runs at a time, one already built is offered for review instead of a
// second paid build, and the section is absent with the switch off.
import React from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import FastCompleteAssessmentSheet from './FastCompleteAssessmentSheet';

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
  vi.restoreAllMocks();
});

const SERVICE = {
  id: 'svc-a',
  customerName: 'Pat Jones',
  serviceType: 'Waves Assessment',
  address: '123 Main St',
  timeLabel: '2:00 PM',
  routedCustomerId: 'cust-1',
  routedScheduledDate: '2026-12-20',
  routedPropertyId: 'prop-1',
  routedServiceType: 'Waves Assessment',
  completionProfile: { category: 'inspection', serviceKey: 'lawn_inspection' },
};
const OFFER_PATH = '/admin/photo-assessments/visit/svc-a/photos';
const photo = (n, caption = null) => ({ id: `ph-${n}`, caption, url: `https://signed.example/ph-${n}.jpg` });
const THREE = [photo(1), photo(2, 'Thin turf by the driveway'), photo(3)];
const SEVEN = [1, 2, 3, 4, 5, 6, 7].map((n) => photo(n));
const offerOf = (photos) => ({ enabled: true, photos, max_photos: 5 });

function makeRequest({ offer = offerOf(THREE), offerError = null, build = async () => ({ success: true, id: 'assess-1', type: 'lawn' }) } = {}) {
  const calls = [];
  const request = vi.fn(async (path, options = {}) => {
    const body = options.body ? JSON.parse(options.body) : null;
    calls.push({ path, method: options.method || 'GET', body });
    if (path === '/tech/services/svc-a/photos') return { photos: [] };
    if (path === OFFER_PATH) {
      if (offerError) throw offerError;
      return offer;
    }
    if (options.method === 'POST' && path.startsWith('/admin/photo-assessments/')) return build(path, body);
    if (path === '/admin/dispatch/svc-a/complete') return { success: true };
    return {};
  });
  request.calls = calls;
  return request;
}
const builds = (request) => request.calls.filter((call) => call.method === 'POST' && call.path.startsWith('/admin/photo-assessments/'));
const asked = (request) => request.calls.filter((call) => call.path === OFFER_PATH);

async function openSheet(request) {
  render(<MemoryRouter><FastCompleteAssessmentSheet service={SERVICE} request={request} onClose={() => {}} /></MemoryRouter>);
  await screen.findByLabelText('Tell me about the visit');
}
// Completes the visit; the saved view is then on screen.
async function saveVisit(request = makeRequest()) {
  await openSheet(request);
  fireEvent.change(screen.getByLabelText('Tell me about the visit'), { target: { value: 'Chinch bugs in the front, wants a quote.' } });
  fireEvent.click(screen.getByRole('button', { name: 'Complete assessment' }));
  await screen.findByRole('button', { name: 'Next stop' });
  return request;
}
// The saved view with the section loaded.
async function openSection(request = makeRequest()) {
  await saveVisit(request);
  await screen.findByRole('region', { name: 'Send assessment' });
  return request;
}
const section = () => within(screen.getByRole('region', { name: 'Send assessment' }));
const buildButton = () => section().getByRole('button', { name: 'Build lawn assessment' });
// The saved view is still whole and offers no Send assessment.
const expectNoSection = () => {
  expect(screen.getByRole('button', { name: 'Next stop' })).toBeTruthy();
  expect(screen.queryByRole('region', { name: 'Send assessment' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Build lawn assessment' })).toBeNull();
};

describe('Send assessment on the Complete assessment sheet', () => {
  test('one button, no lawn or pest choice and no second set of photos', async () => {
    const request = await openSection();
    expect(section().queryByRole('button', { name: 'Pest' })).toBeNull();
    expect(section().queryByRole('img')).toBeNull();
    expect(section().queryByRole('textbox')).toBeNull();
    expect(buildButton().disabled).toBe(false);
    expect(builds(request)).toHaveLength(0);
  });

  test('the build sends this visit and its photos, then links to the review of what was built', async () => {
    const request = await openSection();
    fireEvent.click(buildButton());
    const link = await section().findByRole('link', { name: 'Review and send' });
    expect(link.getAttribute('href')).toBe('/admin/lawn-assessments?open=lawn:assess-1');
    expect(section().getByText('Assessment ready.')).toBeTruthy();
    expect(builds(request)).toEqual([{
      path: '/admin/photo-assessments/lawn',
      method: 'POST',
      body: { visit_photos: { scheduled_service_id: 'svc-a', photo_ids: ['ph-1', 'ph-2', 'ph-3'] } },
    }]);
    // Built once: the build control is gone.
    expect(section().queryByRole('button', { name: 'Build lawn assessment' })).toBeNull();
  });

  test('more photos than one assessment takes: the first five go, and the sheet says so', async () => {
    const request = await openSection(makeRequest({ offer: offerOf(SEVEN) }));
    expect(section().getByText('Uses the first 5 of 7 photos.')).toBeTruthy();
    fireEvent.click(buildButton());
    await section().findByRole('link', { name: 'Review and send' });
    expect(builds(request)[0].body.visit_photos.photo_ids).toEqual(['ph-1', 'ph-2', 'ph-3', 'ph-4', 'ph-5']);
  });

  test('while the analysis runs nothing can start a second one', async () => {
    let finish;
    const request = await openSection(makeRequest({ build: () => new Promise((resolve) => { finish = resolve; }) }));
    fireEvent.click(buildButton());
    expect(await section().findByText('Reading the photos. This can take a minute.')).toBeTruthy();
    expect(buildButton().disabled).toBe(true);
    fireEvent.click(buildButton());
    expect(builds(request)).toHaveLength(1);

    finish({ success: true, id: 'assess-1', type: 'lawn' });
    await section().findByRole('link', { name: 'Review and send' });
    expect(builds(request)).toHaveLength(1);
  });

  test('a refusal shows the server\'s own words, and the build can be tried again', async () => {
    const refusal = Object.assign(new Error('One of the photos is not on this visit — reopen the visit and try again.'), { status: 400 });
    let attempts = 0;
    const request = await openSection(makeRequest({
      build: async () => {
        attempts += 1;
        if (attempts === 1) throw refusal;
        return { success: true, id: 'assess-2', type: 'lawn' };
      },
    }));
    fireEvent.click(buildButton());
    expect((await section().findByRole('alert')).textContent).toBe(refusal.message);
    expect(buildButton().disabled).toBe(false);

    fireEvent.click(buildButton());
    const link = await section().findByRole('link', { name: 'Review and send' });
    expect(link.getAttribute('href')).toBe('/admin/lawn-assessments?open=lawn:assess-2');
    expect(builds(request)).toHaveLength(2);
  });

  test("the server's own 503 with a reason is shown as a refusal too", async () => {
    const reason = 'Could not fetch the photo from storage — try again in a moment.';
    await openSection(makeRequest({ build: async () => { throw Object.assign(new Error(reason), { status: 503, details: { error: reason } }); } }));
    fireEvent.click(buildButton());
    expect((await section().findByRole('alert')).textContent).toBe(reason);
  });

  // The analysis keeps running on the server after the connection is gone, so each of these may have built it.
  test.each([
    ['no answer at all', new TypeError('Failed to fetch')],
    ['an edge timeout on a long run', Object.assign(new Error('Request failed (524)'), { status: 524 })],
    ['an edge 503 page with no reason from the server', Object.assign(new Error('Request failed (503)'), { status: 503 })],
    ['a server error', Object.assign(new Error('Internal server error'), { status: 500, details: { error: 'Internal server error' } })],
  ])('%s warns that the assessment may have been built anyway', async (_name, failure) => {
    await openSection(makeRequest({ build: async () => { throw failure; } }));
    fireEvent.click(buildButton());
    expect((await section().findByRole('alert')).textContent)
      .toBe('Could not confirm the build. The assessment may still have been built: check Assessments before building again.');
  });

  test('a visit with no photos says so and offers no build', async () => {
    await openSection(makeRequest({ offer: offerOf([]) }));
    expect(section().getByText('No photos on this visit.')).toBeTruthy();
    expect(section().queryByRole('button', { name: 'Build lawn assessment' })).toBeNull();
  });

  test.each([
    ['the switch is off', { offer: { enabled: false } }],
    ['the read is refused', { offerError: Object.assign(new Error('Visit not found'), { status: 404 }) }],
    ['the read fails', { offerError: new TypeError('Failed to fetch') }],
    ['the reply carries no photo list', { offer: { enabled: true } }],
  ])('no section when %s, and the saved view is unchanged', async (_name, options) => {
    const request = await saveVisit(makeRequest(options));
    // Asked when the sheet opened and again on the saved view.
    await waitFor(() => expect(asked(request)).toHaveLength(2));
    // Let the answer land before looking.
    await Promise.resolve();
    expectNoSection();
  });

  test('a technician builds it as the office does: one tap, one build', async () => {
    mockRole = 'technician';
    const request = await saveVisit();
    fireEvent.click(await screen.findByRole('button', { name: 'Build lawn assessment' }));
    expect((await screen.findByRole('link', { name: 'Review and send' })).getAttribute('href')).toBe('/admin/lawn-assessments?open=lawn:assess-1');
    expect(builds(request)).toHaveLength(1);
  });

  test('a visit that is not on site offers no build before it is saved', async () => {
    const request = makeRequest();
    await openSheet(request);
    await waitFor(() => expect(asked(request)).toHaveLength(1));
    await Promise.resolve();
    expect(screen.queryByRole('button', { name: 'Build lawn assessment' })).toBeNull();
    expect(builds(request)).toHaveLength(0);
  });
});

describe('Photo assessment before Complete, while the visit is on site', () => {
  const onSite = (over = {}) => ({ ...offerOf(THREE), on_site: true, built: [], ...over });
  const early = async () => within(await screen.findByRole('region', { name: 'Photo assessment' }));
  const complete = async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Complete assessment' }));
    await screen.findByRole('button', { name: 'Next stop' });
  };
  const NOTE = 'Chinch bugs in the front, wants a quote.';
  const typeNote = () => fireEvent.change(screen.getByLabelText('Tell me about the visit'), { target: { value: NOTE } });

  test('builds from the open visit, opens the review in a new tab and keeps the typed note; Complete then offers no second build', async () => {
    const request = makeRequest({ offer: onSite() });
    await openSheet(request);
    typeNote();
    const area = await early();
    fireEvent.click(area.getByRole('button', { name: 'Build lawn assessment' }));
    const link = await area.findByRole('link', { name: 'Review assessment' });
    expect(link.getAttribute('href')).toBe('/admin/lawn-assessments?open=lawn:assess-1');
    expect(link.getAttribute('target')).toBe('_blank');
    expect(screen.getByLabelText('Tell me about the visit').value).toBe(NOTE);

    await complete();
    expect(await section().findByRole('link', { name: 'Review and send' })).toBeTruthy();
    expect(section().queryByRole('button', { name: 'Build lawn assessment' })).toBeNull();
    expect(builds(request)).toHaveLength(1);
  });

  test('a build still running when the visit completes is still the one build', async () => {
    let finish;
    const request = makeRequest({ offer: onSite(), build: () => new Promise((resolve) => { finish = resolve; }) });
    await openSheet(request);
    typeNote();
    const area = await early();
    fireEvent.click(area.getByRole('button', { name: 'Build lawn assessment' }));
    await complete();
    expect(await section().findByText('Reading the photos. This can take a minute.')).toBeTruthy();
    expect(buildButton().disabled).toBe(true);
    finish({ success: true, id: 'late-9', type: 'lawn' });
    expect((await section().findByRole('link', { name: 'Review and send' })).getAttribute('href')).toBe('/admin/lawn-assessments?open=lawn:late-9');
    expect(builds(request)).toHaveLength(1);
  });

  test('with no photos on the visit yet there is nothing to build, so nothing shows', async () => {
    const request = makeRequest({ offer: onSite({ photos: [] }) });
    await openSheet(request);
    await waitFor(() => expect(asked(request)).toHaveLength(1));
    await Promise.resolve();
    expect(screen.queryByRole('region', { name: 'Photo assessment' })).toBeNull();
  });

  test('a sheet opened again offers the review of what the visit already has, not another paid build', async () => {
    const request = makeRequest({ offer: onSite({ built: [{ type: 'lawn', id: 'assess-0' }] }) });
    await openSheet(request);
    const area = await early();
    expect(area.getByRole('link', { name: 'Review assessment' }).getAttribute('href')).toBe('/admin/lawn-assessments?open=lawn:assess-0');
    expect(area.queryByRole('button', { name: 'Build lawn assessment' })).toBeNull();
  });
});
