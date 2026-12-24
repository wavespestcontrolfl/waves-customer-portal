// @vitest-environment jsdom
// The regular lawn Fast Complete sheet with the Wrap-up section: with no wrapUp key
// it is as it was (no section, no extra reads, the four customer-text flags); with the key and
// untouched it posts the same four flags; each change rides the /complete body. Synthetic data only.
import React from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import FastCompleteLawnSheet from './FastCompleteLawnSheet';
import { keepExtrasOpen } from './openExtrasInTests';

keepExtrasOpen();

vi.mock('./TechTreatmentZoneModal', () => ({ default: () => null }));
vi.setConfig({ testTimeout: 30000 });

const P_TALAK = 'aaaaaaaa-0000-4000-8000-000000000001';
const CATALOG = [{ id: P_TALAK, name: 'Talak 7.9%', category: 'insecticide', formulation: 'SC', service_lines: ['lawn', 'pest'] }];
const VISIT = {
  id: 'svc-lawn', customerId: 'cust-1', customerName: 'Pat Jones', serviceType: 'Lawn Care', status: 'confirmed',
  scheduledDate: '2026-10-04T13:00:00.000Z', propertyId: 'prop-1', catalogServiceId: null,
  address: { line1: '123 Main St', line2: null, city: 'Bradenton', state: 'FL', zip: '34205' },
  hasPhone: true, category: 'lawn_care', serviceKey: 'lawn_care_recurring', isCallback: false, technicianId: null,
};
const SERVICE = {
  id: 'svc-lawn', customerId: 'cust-1', customerName: 'Pat Jones', serviceType: 'Lawn Care', address: '123 Main St', timeLabel: '2:00 PM',
  findingsType: null, routedCustomerId: 'cust-1', routedScheduledDate: '2026-10-04', routedPropertyId: 'prop-1', routedAddress: '123 Main St',
  estimatedPrice: 90, createInvoiceOnComplete: true,
};
const PLANNED = [{ productId: P_TALAK, name: 'Talak 7.9%', applicationMethod: 'spot_treatment', amount: 2, amountUnit: 'fl_oz', approvedForReport: true, wateringRule: null, wateringSummary: 'No rule', mowHoldDays: null }];
const context = (wrapUp, extra = {}) => ({
  enabled: true, eligible: true, reason: null, visitType: 'recurring', findingsType: null, service: VISIT, visitDate: '2026-10-04', turfHeightCapture: false,
  plannedProducts: { source: 'plan', items: PLANNED }, plannedProductsUnavailable: null,
  methods: [{ value: 'spot_treatment', label: 'Spot treatment', common: true, requiresSqft: false }],
  assessment: { exists: false, id: null, confirmed: false }, photoStatus: null, previousFrontPhoto: null, readFailures: [],
  ...(wrapUp ? { wrapUp: true } : {}),
  ...extra,
});
const SCORES = { turf_density: 80, weed_suppression: 70, color_health: 60, stress_damage: 50 };
const ASSESSED = { id: 'assessment-1', confirmed_by_tech: false, ...SCORES };
const REVIEW = { status: 'complete', findings: [{ finding_id: 'f-1', name: 'Dollarweed', confidence: 'high' }], photoQuality: [] };
const PREVIEW = { schedulerEnabled: true, at: '2026-10-12T14:00:00.000Z', bucket: 'b1', reviewSequencesEnabled: true, cadenceTickMinutesOfHour: [14, 44] };

let requests;
// `holdRereads`: the first preview read answers, every later one waits until request.release().
function makeRequest({ wrapUp = true, contextExtra = {}, previews = [PREVIEW], seeds = { exteriorMinutes: 30, interiorMinutes: 120 }, nextVisit = null, holdRereads = false } = {}) {
  const queue = [...previews];
  const held = [];
  let previewReads = 0;
  const request = vi.fn(async (path, options = {}) => {
    const body = options.body ? JSON.parse(options.body) : null;
    requests.push({ path, options, body });
    if (path.split('?')[0].endsWith('/lawn-fast/context')) return context(wrapUp, contextExtra);
    if (path.endsWith('/property-areas')) return { enabled: true, propertyId: 'prop-1', customerId: 'cust-1', addressKey: 'k', version: 'a'.repeat(64), areas: { beds: null, lawn: { sqft: 5000, source: 'recorded', reviewedAt: null }, mosquito: null } };
    if (/^\/admin\/customers\/[^/]+$/.test(path)) return { customer: { email: '' } };
    if (path.endsWith('/tech-tips')) return { available: false, groups: [] };
    if (path.includes('/blog-posts')) return { available: false, posts: [] };
    if (path === '/admin/dispatch/products/catalog') return { products: CATALOG };
    if (path.includes('/lawn-assessment/service/')) return { shotListEnabled: true, assessment: null };
    if (path.endsWith('/lawn-assessment/assess')) return { success: true, assessment: ASSESSED, visitAssessment: REVIEW, adjustedScores: SCORES, observations: 'Synthetic observation' };
    if (path.endsWith('/lawn-assessment/confirm')) return { success: true, confirmed: true, assessment: { ...ASSESSED, confirmed_by_tech: true }, visitAssessment: REVIEW };
    if (path.includes('/reentry-defaults')) return seeds;
    if (path.startsWith('/admin/schedule/next-visit')) return { nextVisit };
    if (path.startsWith('/admin/reviews/send-time-preview')) {
      previewReads += 1;
      if (holdRereads && previewReads > 1) return new Promise((resolve) => { held.push(() => resolve(PREVIEW)); });
      return queue.length > 1 ? queue.shift() : queue[0];
    }
    if (path.endsWith('/complete')) return { success: true, invoiceId: null };
    return {};
  });
  request.release = () => held.forEach((resolve) => resolve());
  return request;
}

class FixtureFileReader {
  readAsDataURL() {
    this.result = 'data:image/jpeg;base64,cGhvdG8=';
    this.onload({ target: { result: this.result } });
  }
}
class FixtureImage {
  set src(_value) {
    this.width = 800;
    this.height = 600;
    this.onload();
  }
}

beforeEach(() => {
  requests = [];
  localStorage.clear();
  vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
  vi.stubGlobal('FileReader', FixtureFileReader);
  vi.stubGlobal('Image', FixtureImage);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
});

async function openSheet({ request = makeRequest(), props = {} } = {}) {
  render(<FastCompleteLawnSheet service={SERVICE} request={request} catalog={CATALOG} onClose={() => {}} onCompleted={() => {}} onFullForm={() => {}} {...props} />);
  await screen.findByRole('heading', { name: 'Lawn assessment' });
  return request;
}
const completeButton = () => document.querySelector('.tech-visit-footer .tech-visit-complete');
const completeCalls = () => requests.filter((r) => r.path.endsWith('/complete'));
// Photos, Confirm photos: the sheet is then ready to complete.
async function confirmAssessment() {
  const input = await screen.findByLabelText('Add turf photos');
  await waitFor(() => expect(screen.queryByTestId('lawn-photo-mode-pending')).toBeNull());
  fireEvent.change(input, { target: { files: [new File(['a'], 'front.jpg', { type: 'image/jpeg' }), new File(['b'], 'closeup.jpg', { type: 'image/jpeg' })] } });
  await screen.findByLabelText('Slot for photo 2');
  fireEvent.click((await screen.findAllByRole('button', { name: 'Confirm photos' }))[0]);
  await screen.findByText('Photos confirmed');
  await waitFor(() => expect(completeButton().disabled).toBe(false));
}
async function complete() {
  fireEvent.click(completeButton());
  await waitFor(() => expect(completeCalls().length).toBeGreaterThan(0));
  return completeCalls()[0].body;
}
const FOUR_FLAGS = { sendCompletionSms: true, requestReview: true, includePayLink: true, reviewTiming: 'auto' };
const WRAP_UP_KEYS = ['timeOnSite', 'reentryExteriorMinutes', 'reentryInteriorMinutes', 'nextVisitAdjustmentNote', 'reviewDelayMinutes', 'reviewScheduledFor', 'wrapUpReviewAsk'];
const reads = (pattern) => requests.filter((r) => pattern.test(r.path));

describe('no wrapUp key in the context', () => {
  test('no Wrap-up, no extra reads, and the four flags exactly', async () => {
    await openSheet({ request: makeRequest({ wrapUp: false }) });
    expect(screen.queryByRole('heading', { name: 'Wrap-up' })).toBeNull();
    await confirmAssessment();
    const body = await complete();
    expect(body).toMatchObject(FOUR_FLAGS);
    for (const key of WRAP_UP_KEYS) expect(body).not.toHaveProperty(key);
    expect(reads(/reentry-defaults|next-visit|send-time-preview/)).toEqual([]);
  });
});

describe('wrapUp key in the context', () => {
  test('shows the section after the treatment zone map; untouched it posts the same four flags', async () => {
    await openSheet();
    const wrap = await screen.findByRole('heading', { name: 'Wrap-up' });
    const map = screen.getByRole('heading', { name: 'Treatment zone map' });
    expect(map.compareDocumentPosition(wrap) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    await confirmAssessment();
    const body = await complete();
    expect(body).toMatchObject(FOUR_FLAGS);
    for (const key of WRAP_UP_KEYS) expect(body).not.toHaveProperty(key);
  });

  test('each change rides the body', async () => {
    localStorage.setItem('waves_admin_user', JSON.stringify({ id: 'op-1', role: 'admin' }));
    await openSheet({ request: makeRequest({ nextVisit: { id: 'svc-2', date: '2026-11-05', serviceType: 'Lawn Care' } }) });
    fireEvent.change(await screen.findByLabelText('Adjust time on site (minutes)'), { target: { value: '35' } });
    fireEvent.click(screen.getByRole('checkbox', { name: /Include payment link in the text/ }));
    fireEvent.change(screen.getByLabelText('Review request timing'), { target: { value: 'tomorrow_8' } });
    await confirmAssessment();
    const body = await complete();
    expect(body).toMatchObject({
      sendCompletionSms: true, requestReview: true, includePayLink: false, reviewTiming: 'tomorrow_8', reviewDelayMinutes: 0,
      timeOnSite: 35,
    });
    expect(body.reviewScheduledFor).toMatch(/^\d{4}-\d{2}-\d{2}T08:00$/);
    expect(body).not.toHaveProperty('reentryExteriorMinutes');
  });

  test('re-entry is one line from the labels, with nothing to set and nothing posted', async () => {
    await openSheet({ request: makeRequest({ seeds: { exteriorMinutes: 30, interiorMinutes: 120, labelTime: 'Once watered in and dry' } }) });
    expect(await screen.findByText('Once watered in and dry')).toBeTruthy();
    expect(screen.queryByText('Re-entry countdown')).toBeNull();
    expect(screen.queryByRole('button', { name: /re-entry|Exterior/i })).toBeNull();
    await confirmAssessment();
    const body = await complete();
    expect(body).not.toHaveProperty('reentryExteriorMinutes');
    expect(body).not.toHaveProperty('reentryInteriorMinutes');
  });

  test('the plan\'s spray row asks for the re-entry seeds with its products and applicationsRecorded=1', async () => {
    await openSheet();
    await screen.findByRole('heading', { name: 'Wrap-up' });
    await waitFor(() => expect(reads(/reentry-defaults/).map((r) => r.path.split('?')[1])).toEqual([expect.stringMatching(/^applicationsRecorded=1&products=[^&]+%3A[a-z_]+/)]));
  });

  test('Phase 1 on (fastCompletePhase1: true): renders inline Send an estimate chips above always-open Wrap-up with zero reveal clicks', async () => {
    localStorage.setItem('waves_admin_user', JSON.stringify({ id: 'op-1', role: 'admin' }));
    await openSheet({ request: makeRequest({ contextExtra: { fastCompletePhase1: true } }) });
    const estimateBar = await screen.findByRole('region', { name: 'Send an estimate' });
    const wrap = screen.getByRole('region', { name: 'Wrap-up' });
    const zoneMap = screen.getByRole('region', { name: 'Treatment zone map' });
    expect(zoneMap.compareDocumentPosition(estimateBar) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(estimateBar.compareDocumentPosition(wrap) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.queryByRole('region', { name: 'Wrap-up summary' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Edit wrap-up' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Add' })).toBeNull();
    expect(screen.queryByRole('button', { name: /Saw something/i })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Spot & flag for office' })).toBeNull();
  });

  test('follow-up text bar sits inside consolidated always-open Wrap-up and untouched mounted payload stays byte-identical', async () => {
    localStorage.setItem('waves_admin_user', JSON.stringify({ id: 'op-1', role: 'admin' }));
    const baseReq = makeRequest({ contextExtra: { fastCompletePhase1: true } });
    const reqWithComposer = vi.fn(async (path, options = {}) => {
      if (path.includes('/send-time-preview')) {
        return {
          schedulerEnabled: true,
          visitFollowupComposerEnabled: true,
          reviewComposerEnabled: true,
          firstName: 'Pat',
          techName: 'Adam',
          serviceDate: '2026-10-18',
          pendingFollowups: [],
        };
      }
      return baseReq(path, options);
    });
    await openSheet({ request: reqWithComposer });
    // Follow-up text bar is directly inside consolidated Wrap-up below Send an estimate (no split, no extra clicks).
    const wrap = await screen.findByRole('region', { name: 'Wrap-up' });
    const estimateBar = screen.getByRole('region', { name: 'Send an estimate' });
    expect(estimateBar.compareDocumentPosition(wrap) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const followUpInput = await screen.findByLabelText('Follow-up 1 message');
    expect(wrap.contains(followUpInput)).toBe(true);
    expect(screen.getAllByLabelText('Follow-up 1 message')).toHaveLength(1);
    expect(screen.queryByRole('button', { name: 'Edit wrap-up' })).toBeNull();
    expect(screen.queryByRole('status', { name: 'Wrap-up status' })).toBeNull();

    // Focusing and blurring the follow-up bar without typing must NOT pollute payload or block submit.
    fireEvent.focus(followUpInput);
    fireEvent.blur(followUpInput);

    // Flipping Completion text OFF surfaces a warning pill in the sticky footer status strip; restoring clears it.
    const smsBox = screen.getByRole('checkbox', { name: 'Send completion text' });
    fireEvent.click(smsBox);
    expect(screen.getByRole('status', { name: 'Wrap-up status' }).textContent).toContain('Completion text is OFF');
    fireEvent.click(smsBox);
    expect(screen.queryByRole('status', { name: 'Wrap-up status' })).toBeNull();

    await confirmAssessment();
    const body = await complete();
    // Guard: untouched always-mounted Wrap-up + composer posts byte-identical completion SMS & review flags.
    expect(body).toMatchObject(FOUR_FLAGS);
    for (const key of WRAP_UP_KEYS) expect(body).not.toHaveProperty(key);
    expect(body).not.toHaveProperty('visitFollowups');
    expect(body).not.toHaveProperty('reviewCustomNote');
    expect(body).not.toHaveProperty('blogPostId');
    expect(body).not.toHaveProperty('fieldSpotFlag');
    expect(body.techTips).toBeNull();
  });

  test('the Time on-site clock still shows once, from the shared component', async () => {
    await openSheet({ props: { service: { ...SERVICE, onSiteAt: new Date(Date.now() - 5 * 60 * 1000).toISOString() } } });
    expect(screen.getAllByRole('heading', { name: 'Time on-site' })).toHaveLength(1);
  });
});

describe('while the review send time is being re-checked', () => {
  const previewReads = () => reads(/send-time-preview/).length;

  async function startHeldComplete(props = {}) {
    const request = makeRequest({ holdRereads: true });
    await openSheet({ request, props });
    await confirmAssessment();
    await waitFor(() => expect(previewReads()).toBeGreaterThan(0));
    fireEvent.click(completeButton());
    await waitFor(() => expect(screen.getByRole('button', { name: 'Back' }).disabled).toBe(true));
    return request;
  }

  test('the form, Complete, Back and Details are inert, a second tap does nothing, and nothing is posted', async () => {
    const onClose = vi.fn();
    const onViewDetails = vi.fn();
    const request = await startHeldComplete({ onClose, onViewDetails });
    expect(screen.getByRole('checkbox', { name: 'Send completion text' }).matches(':disabled')).toBe(true);
    expect(screen.getByRole('button', { name: 'Details' }).disabled).toBe(true);
    expect(completeButton().disabled).toBe(true);
    const before = previewReads();
    fireEvent.click(completeButton());
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    fireEvent.click(screen.getByRole('button', { name: 'Details' }));
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(previewReads()).toBe(before);
    expect(onClose).not.toHaveBeenCalled();
    expect(onViewDetails).not.toHaveBeenCalled();
    expect(completeCalls()).toHaveLength(0);
    // The answer lands: the sheet unlocks and posts once.
    await act(async () => { request.release(); });
    await waitFor(() => expect(completeCalls().length).toBe(1));
  });

  test('an answer that lands after the sheet is gone posts nothing', async () => {
    const request = await startHeldComplete();
    cleanup();
    await act(async () => { request.release(); });
    await act(async () => { await Promise.resolve(); });
    expect(completeCalls()).toHaveLength(0);
  });

  test("the sprinkler card shows nothing of another customer the visit was moved to", async () => {
    const base = makeRequest();
    const request = vi.fn(async (path, options) => (path.includes('/visit-customer-info/')
      ? { info: { customerId: 'cust-2', editable: true, sprinklers: { irrigationZones: 9, version: 's1' } } } : base(path, options)));
    await openSheet({ request });
    expect(await screen.findByText(/now belongs to another customer/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Edit sprinklers' })).toBeNull();
  });
});
