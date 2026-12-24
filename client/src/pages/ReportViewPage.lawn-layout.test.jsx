// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ReportViewPage from './ReportViewPage';
import ServiceReportDocument from './ServiceReportDocument';
import spotOn from './__fixtures__/lawn-layout/spot-on.json';
import spotOff from './__fixtures__/lawn-layout/spot-off.json';
import granularOn from './__fixtures__/lawn-layout/granular-on.json';
import cleanOn from './__fixtures__/lawn-layout/clean-on.json';
import cleanOff from './__fixtures__/lawn-layout/clean-off.json';
import granularOff from './__fixtures__/lawn-layout/granular-off.json';
import tree from './__fixtures__/tree-shrub-report-v2.json';

// GATE_LAWN_REPORT_LAYOUT: the live lawn report in the phone order. The payloads are saved synthetic
// lawn reports built by scripts/generate-lawn-report-layout-fixtures.js with the real server builders
// (the watering banner, the v6 copy, the lead); the "-on" files carry the key the server adds while the
// gate is live. Without the key the page is exactly what it was.

const clone = (value) => structuredClone(value);

function renderReport(payload, search = '', token = 'tok') {
  window.history.pushState({}, '', `/report/${token}${search}`);
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => payload })));
  return render(
    <MemoryRouter initialEntries={[`/report/${token}`]}>
      <Routes><Route path="/report/:token" element={<ReportViewPage />} /></Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  const store = {};
  vi.stubGlobal('localStorage', {
    getItem: (key) => (key in store ? store[key] : null),
    setItem: (key, value) => { store[key] = String(value); },
    removeItem: (key) => { delete store[key]; },
    clear: () => { Object.keys(store).forEach((key) => delete store[key]); },
  });
  // The fixtures are a visit that finished at 10:56 AM ET on Oct 9, 2026.
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-10-09T15:10:00Z'));
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });

const waitForReport = () => screen.findByText(/This report is provided for your records/);
// The page text without its <style> blocks (their comments are not on the page).
const text = (container) => {
  const copy = container.cloneNode(true);
  copy.querySelectorAll('style').forEach((node) => node.remove());
  return copy.textContent;
};
const positions = (container, markers) => markers.map((marker) => text(container).indexOf(marker));
const count = (container, needle) => text(container).split(needle).length - 1;

describe('gate off (no lawnLayout key): the standard page', () => {
  it('keeps the timeline, the re-entry card and the watering banner above the lead, and has no layout', async () => {
    const { container } = renderReport(clone(spotOff));
    await waitForReport();
    expect(text(container)).toContain('Visit Timeline');
    expect(text(container)).toContain('Ready to Re-enter');
    expect(screen.queryByTestId('lawn-your-part')).toBeNull();
    expect(container.querySelector('.lawn-layout')).toBeNull();
    expect(screen.getByTestId('lawn-lead-region')).toBeInTheDocument();
  });

  it('a payload with the key but no lead is the standard page too', async () => {
    const payload = clone(spotOn);
    delete payload.reportV2.lead;
    const { container } = renderReport(payload);
    await waitForReport();
    expect(container.querySelector('.lawn-layout')).toBeNull();
    expect(screen.queryByTestId('lawn-your-part')).toBeNull();
  });

  it('tree & shrub and the static render never take the layout', async () => {
    const treePayload = { ...clone(tree), lawnLayout: { mowingRange: null } };
    const first = renderReport(treePayload);
    await waitForReport();
    expect(first.container.querySelector('.lawn-layout')).toBeNull();
    cleanup();
    const second = renderReport(clone(spotOn), '?mode=static');
    await waitForReport();
    expect(second.container.querySelector('.lawn-layout')).toBeNull();
    expect(screen.queryByTestId('lawn-your-part')).toBeNull();
  });
});

describe('gate on: the phone order (the story order)', () => {
  it('hides the timeline, the re-entry card, the Weather call block and the watering banner above the lead', async () => {
    const { container } = renderReport(clone(spotOn));
    await waitForReport();
    expect(text(container)).not.toContain('Visit Timeline');
    expect(text(container)).not.toContain('Ready to Re-enter');
    expect(screen.queryByTestId('lawn-lead-region')).toBeNull();
    const wrapper = container.querySelector('.lawn-layout');
    expect(wrapper).not.toBeNull();
    expect(wrapper.querySelector('style').textContent).toMatch(/\.lawn-layout \.hero-conditions \{ display: none; \}/);
  });

  it('Your part: the re-entry line, the watering instruction once, and the label mow hold, with no invented hold', async () => {
    const { container } = renderReport(clone(spotOn));
    await waitForReport();
    const card = screen.getByTestId('lawn-your-part');
    expect(card).toHaveTextContent('Walking on the lawn');
    expect(card).toHaveTextContent('Exterior ready at 11:41 AM.');
    expect(card).toHaveTextContent('Keep pets off treated turf until it is fully dry.');
    expect(card).toHaveTextContent('Skip your turf watering until today’s treatment has dried.');
    expect(card).toHaveTextContent('Mowing: hold off until Sat 11 AM');
    expect(screen.getAllByTestId('lawn-watering-banner')).toHaveLength(1);
    expect(card).not.toHaveTextContent('Nothing for you to do');
    cleanup();
    const noHold = clone(spotOn);
    delete noHold.reportV2.banner.mowHold;
    renderReport(noHold);
    await waitForReport();
    expect(screen.getByTestId('lawn-your-part')).not.toHaveTextContent(/Mowing/);
    expect(container).toBeTruthy();
  });

  it('Your part prints a frozen water-in condition in plain words (no clock), beside the water-in amount and the setup link', async () => {
    renderReport(clone(granularOn));
    await waitForReport();
    const card = screen.getByTestId('lawn-your-part');
    expect(card).toHaveTextContent('Keep people and pets off until the treatment is watered in and the grass is dry again. After that, it is fine to use.');
    expect(card).toHaveTextContent('Water in today’s treatment with about ½ inch by Sat 10 AM.');
    expect(screen.getByTestId('lawn-watering-banner-setup')).toBeInTheDocument();
  });

  it('a visit with nothing for the customer to do says so in one fixed sentence', async () => {
    renderReport(clone(cleanOn));
    await waitForReport();
    const card = screen.getByTestId('lawn-your-part');
    expect(card).toHaveTextContent('Nothing for you to do after this visit.');
    expect(screen.queryByTestId('lawn-watering-banner')).toBeNull();
  });

  it('prints each fact once, and never drops a distinct instruction', async () => {
    const payload = clone(spotOn);
    const [line, second] = payload.reportV2.banner.lines;
    // a finding step that mixes the banner's own sentences with a distinct one keeps the distinct one
    payload.reportV2.insights[1].customerAction = `${line} ${second} Fix the broken head on the shaded side zone.`;
    // the paragraph's applied sentence lists only what the lead's applied sentence says
    payload.reportV2.lead.techParagraph = 'Our technician saw thin turf in the front yard. Today we applied azoxystrobin and propiconazole.';
    const { container } = renderReport(payload);
    await waitForReport();
    // the banner's own heading is the one place the instruction prints
    expect(screen.getAllByText(line)).toHaveLength(1);
    expect(text(container)).toContain('Fix the broken head on the shaded side zone.');
    expect(text(container)).not.toContain(second.replace(/\.$/, '') + '. Fix');
    // the finding's own distinct step is untouched
    expect(text(container)).toContain('Check that the sprinkler zone by the driveway reaches the edge evenly.');
    expect(screen.getByTestId('lawn-lead-tech')).toHaveTextContent('Our technician saw thin turf in the front yard.');
    expect(screen.getByTestId('lawn-lead-tech')).not.toHaveTextContent('Today we applied');
    // the product cards carry what was applied; the lead's applied sentence is not printed beside them
    expect(count(container, payload.reportV2.lead.applied)).toBe(0);
  });

  it('an applied sentence the lead does not fully say stays in the technician paragraph', async () => {
    const payload = clone(spotOn);
    payload.reportV2.lead.techParagraph = 'Today we applied a disease control product.';
    renderReport(payload);
    await waitForReport();
    expect(screen.getByTestId('lawn-lead-tech')).toHaveTextContent('Today we applied a disease control product.');
  });

  it('the Watching line that only repeats the findings is dropped', async () => {
    const payload = clone(spotOn);
    payload.reportV2.lead.watching = 'We are also keeping an eye on thin areas.';
    renderReport(payload);
    await waitForReport();
    expect(screen.queryByTestId('lawn-lead-watching')).toBeNull();
  });

  it('the root cause and every finding print, with no score (owner 2026-12-22)', async () => {
    const payload = clone(spotOn);
    const why = 'Uneven sprinkler coverage and short mowing are stressing the driveway edge.';
    payload.reportV2.lead.why = why;
    payload.reportV2.insights = [1, 2, 3, 4, 5].map((n) => ({ priority: n, status: 'watch', category: 'coverage', headline: `Finding ${n}`, whatWeSaw: `Seen ${n}.` }));
    const { container } = renderReport(payload);
    await waitForReport();
    expect(count(container, why)).toBe(1);
    [1, 2, 3, 4, 5].forEach((n) => expect(text(container)).toContain(`Seen ${n}.`));
    expect(text(container)).not.toMatch(/\d+\s*\/\s*100|Score details/);
  });

  it('the Visit Summary starts collapsed', async () => {
    const { container } = renderReport(clone(spotOn));
    await waitForReport();
    const details = [...container.querySelectorAll('details.lawn-layout-collapse')];
    expect(details.map((d) => d.className.includes('lawn-story-summary'))).toEqual([true]);
    details.forEach((d) => expect(d.open).toBe(false));
  });

  it('the photo slider sits right under the greeting, above the status card, and its photo is not repeated in the strip', async () => {
    const payload = clone(spotOn);
    const [front] = payload.reportV2.photoSet || payload.reportV2.photos;
    Object.assign(front, { url: 'https://img.test/dec.jpg', inSlider: true });
    const frame = (label, date, url) => ({ label, date, url, originalUrl: url, isDefaultBaseline: false });
    payload.progressSlider = { subject: 'lawn', note: null, frames: [frame('Oct 28', '2026-10-28', 'https://img.test/oct.jpg'), frame('Dec 9', '2026-12-09', front.url)] };
    const { container } = renderReport(payload);
    await waitForReport();
    const hero = container.querySelector('#service-status');
    expect([...hero.children].map((el) => el.dataset.testid || el.className)).toEqual([
      expect.stringContaining('report-header'), 'progress-slider', 'service-status-card',
    ]);
    expect([...container.querySelectorAll('img')].filter((img) => img.getAttribute('src') === front.url)).toHaveLength(1);
  });

  it('segments engagement CTAs across front (review), middle (cross-sell), and last (referral), and tags nested boxes with lawn-glass-inner', async () => {
    const payload = clone(spotOn);
    payload.crossSell = { headline: 'Want a quote for pest control?', body: 'Tap below and we will follow up.', cta: 'Request an Estimate', serviceKey: 'general_pest' };
    payload.referral = { headline: 'Know someone who could use Waves?', offer: 'They get $25. You get $25.', cta: 'Send My Referral Link' };
    const { container } = renderReport(payload);
    await waitForReport();
    const order = [...container.querySelectorAll('.lawn-story-section')].map((el) => el.dataset.storySection);
    expect(order.indexOf('personal')).toBeLessThan(order.indexOf('crossSell'));
    expect(order.indexOf('score')).toBeLessThan(order.indexOf('crossSell'));
    expect(order.indexOf('crossSell')).toBeLessThan(order.indexOf('water'));
    expect(order.indexOf('blog')).toBeLessThan(order.indexOf('referral'));
    expect(container.querySelectorAll('.lawn-glass-inner').length).toBeGreaterThan(0);
  });

  it('the mowing line comes from the server table row: printed with no gauge, absent with a gauge or an unlisted grass', async () => {
    renderReport(clone(granularOn));
    await waitForReport();
    expect(screen.getByTestId('lawn-mowing-line')).toHaveTextContent('Mow your St. Augustine at 3.5 to 4 inches, with a sharp blade.');
    cleanup();
    const unlisted = clone(granularOn);
    unlisted.lawnLayout.mowingRange = null;
    renderReport(unlisted);
    await waitForReport();
    expect(screen.queryByTestId('lawn-mowing-line')).toBeNull();
    cleanup();
    renderReport(clone(spotOn));
    await waitForReport();
    expect(screen.queryByTestId('lawn-mowing-line')).toBeNull();
    expect(screen.getByText('Ideal range')).toBeInTheDocument();
  });

  it('When to call: one fixed sentence with the office number the report already prints', async () => {
    renderReport(clone(spotOn));
    await waitForReport();
    const block = screen.getByTestId('lawn-when-to-call');
    expect(block).toHaveTextContent('Call or text us at (941) 297-5749 if the area we treated gets worse or you see new damage.');
  });

  it('the Visit Summary paragraph stays; only an applied sentence the lead says in full is left out of it', async () => {
    const { container } = renderReport(clone(spotOn));
    await waitForReport();
    expect(container.querySelector('#visit-summary')).not.toBeNull();
    expect(container.querySelector('#visit-summary')).toHaveTextContent('We visited today and treated your front, back, and side yards');
    cleanup();
    const covered = clone(spotOn);
    covered.summary = 'Today we applied azoxystrobin and propiconazole. The photos read as thin turf in the front yard.';
    renderReport(covered);
    await waitForReport();
    expect(document.querySelector('#visit-summary')).toHaveTextContent('The photos read as thin turf in the front yard.');
    expect(document.querySelector('#visit-summary')).not.toHaveTextContent('Today we applied');
    cleanup();
    const seasonal = clone(spotOn);
    seasonal.summary = 'Today we applied azoxystrobin and propiconazole, which fits the fall season.';
    renderReport(seasonal);
    await waitForReport();
    expect(document.querySelector('#visit-summary')).toHaveTextContent('which fits the fall season');
  });

  it("keeps the technician's own note whole: no applied sentence is taken out of it", async () => {
    // The server sends a note only on a pest report today; the layout keeps a
    // note whole wherever one prints (summaryIsOwnNote).
    const note = clone(spotOn);
    note.summary = 'Today we applied azoxystrobin and propiconazole. The photos read as thin turf in the front yard. — Dana';
    note.summarySource = 'technician_report';
    note.summaryIsOwnNote = true;
    expect(note.reportV2.lead.applied).toBeTruthy();
    renderReport(note);
    await waitForReport();
    expect(document.querySelector('#visit-summary')).toHaveTextContent(note.summary);
  });

  it('the lead\'s next-visit date is dropped only when Your plan prints that lawn visit', async () => {
    const { container } = renderReport(clone(spotOn));
    await waitForReport();
    // Your plan prints the service and its date on two lines (owner 2026-10-22).
    expect(container.querySelector('.plan-visit-service')).toHaveTextContent('Lawn Care');
    expect(container.querySelector('.plan-visit-when')).toHaveTextContent('Fri, Oct 23');
    expect(text(container)).not.toContain('Friday, October 23');
    cleanup();
    const pestOnly = clone(spotOn);
    pestOnly.upcomingVisitsCard.visits[0].serviceType = 'Quarterly Pest Control';
    const second = renderReport(pestOnly);
    await waitForReport();
    expect(text(second.container)).toContain('Friday, October 23');
    cleanup();
    const empty = clone(spotOn);
    empty.upcomingVisitsCard = { visits: [], merged: true };
    const third = renderReport(empty);
    await waitForReport();
    expect(text(third.container)).toContain('Friday, October 23');
  });

  it('the plan-only fallback (upcoming-visits gate off): the date prints once, in Your plan, not again under Next visit', async () => {
    const payload = clone(spotOn);
    delete payload.upcomingVisitsCard;
    payload.nextAppointment = { serviceType: 'Lawn Care', scheduledDate: '2026-10-23' };
    const { container } = renderReport(payload, '', 'tok-planonly');
    await waitForReport();
    expect(text(container)).toContain('Your next Lawn Care visit is Fri, Oct 23.');
    expect(text(container)).not.toContain('Friday, October 23');
    cleanup();
    payload.nextAppointment = { serviceType: 'Quarterly Pest Control', scheduledDate: '2026-10-23' };
    const second = renderReport(payload, '', 'tok-planonly-pest');
    await waitForReport();
    expect(text(second.container)).toContain('Friday, October 23');
  });

  it('a clean visit with no irrigation schedule on file shows the setup invitation and still says there is nothing to do', async () => {
    const payload = clone(cleanOn);
    payload.reportV2.lead.yourPart = [];
    payload.reportV2.water = { ...payload.reportV2.water, scheduleOnFile: false, irrigationInches: null, weekPlan: null, coverageWatch: false };
    const { container } = renderReport(payload, '', 'tok-cta');
    await waitForReport();
    expect(text(container)).toContain('Add your watering schedule');
    expect(screen.getByTestId('lawn-your-part')).toHaveTextContent('Nothing for you to do after this visit.');
  });

  it('the status card\'s "Next service" is left off when Your plan prints that appointment, and kept when it does not', async () => {
    const payload = clone(spotOn);
    delete payload.upcomingVisitsCard;
    payload.nextAppointment = { serviceType: 'Lawn Care', scheduledDate: '2026-10-23' };
    const { container } = renderReport(payload, '', 'tok-next-service-drop');
    await waitForReport();
    expect(text(container)).not.toContain('Next service');
    expect(text(container)).toContain('Your next Lawn Care visit is Fri, Oct 23.');
    expect(text(container)).not.toContain('Friday, October 23');
    cleanup();
    delete payload.planSummary;
    const second = renderReport(payload, '', 'tok-next-service-keep');
    await waitForReport();
    expect(text(second.container)).toContain('Next service');
    expect(text(second.container)).toContain('Lawn Care · Fri, Oct 23');
    expect(text(second.container)).not.toContain('Friday, October 23');
  });

  it('the Visit Summary\'s "Next visit:" date is left off when the plan area prints that same visit, and printed when nothing earlier does', async () => {
    const sections = [
      { key: 'found', title: 'What we found', paragraphs: ['Thin turf along the driveway edge.'] },
      { key: 'whatsNext', title: 'What\u2019s next', paragraphs: ['We will recheck the edge.'] },
    ];
    const payload = clone(spotOn);
    payload.summarySource = 'technician_report';
    payload.reportSections = sections;
    payload.summary = sections.map((section) => section.paragraphs.join(' ')).join(' ');
    payload.nextSameServiceAppointment = { serviceType: 'Lawn Care', scheduledDate: '2026-10-23' };
    const { container } = renderReport(payload, '', 'tok-whatsnext-drop');
    await waitForReport();
    expect(text(container)).not.toContain('Next visit: Lawn Care');
    cleanup();
    payload.upcomingVisitsCard = { visits: [], merged: true };
    delete payload.planSummary;
    const second = renderReport(payload, '', 'tok-whatsnext-keep');
    await waitForReport();
    expect(text(second.container)).toContain('Next visit: Lawn Care · Fri, Oct 23');
  });

  it('a finished re-entry keeps its pet advisory in Your part', async () => {
    const payload = clone(cleanOn);
    payload.dynamicContext.reentry.petAdvisory = 'Keep pets off treated turf until it is fully dry.';
    renderReport(payload);
    await waitForReport();
    expect(screen.getByTestId('lawn-your-part')).toHaveTextContent('Keep pets off treated turf until it is fully dry.');
    expect(screen.getByTestId('lawn-your-part')).not.toHaveTextContent('Nothing for you to do');
  });
});

// The banner clock (useBannerClock) is a setTimeout to the banner's expiry. Real timers raced the test's clock jump
// on a slow runner (the timer fired before the jump and never fired again), so these tests fake setTimeout and Date
// together and fire the timer explicitly. shouldAdvanceTime keeps React's own scheduler (which uses setTimeout in
// jsdom) running; the banner expires 30 fake seconds after the pinned start, far beyond any real render time, so the
// first assertions never see an expired banner, and advancing the fake clock past it fires the timer.
const BANNER_EXPIRES_AT = '2026-10-09T15:10:30.000Z';
function pinBannerClock() {
  vi.useRealTimers();
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
  vi.setSystemTime(new Date('2026-10-09T15:10:00Z'));
}
const jumpPastExpiry = () => act(() => { vi.advanceTimersByTime(60000); });

describe('gate on: nothing the standard page shows is lost', () => {
  const eventNames = () => globalThis.fetch.mock.calls
    .filter(([url]) => String(url).includes('/events'))
    .map(([, init]) => JSON.parse(init.body).eventName);

  it('keeps the screened four-section technician report in the Visit Summary, whole, beside the lead\'s applied sentence', async () => {
    const payload = clone(spotOn);
    const sections = [
      { key: 'found', title: 'What we found', paragraphs: ['Thin turf along the driveway edge.'] },
      { key: 'did', title: 'What we did and why', paragraphs: ['Today we applied azoxystrobin and propiconazole to the spot.'] },
      { key: 'expect', title: 'What to expect', paragraphs: ['The edge should hold steady.'] },
      { key: 'whatsNext', title: 'What\u2019s next', paragraphs: ['We will recheck the edge.'] },
    ];
    payload.summarySource = 'technician_report';
    payload.reportSections = sections;
    payload.summary = sections.map((section) => section.paragraphs.join(' ')).join(' ');
    expect(payload.reportV2.lead.applied).toBeTruthy();
    const { container } = renderReport(payload);
    await waitForReport();
    const summary = container.querySelector('#visit-summary');
    expect(summary).not.toBeNull();
    expect(summary.querySelector('[data-report-sections]')).not.toBeNull();
    ['What we found', 'What we did and why', 'What to expect', 'What\u2019s next'].forEach((title) => expect(summary).toHaveTextContent(title));
    expect(summary).toHaveTextContent('Today we applied azoxystrobin and propiconazole to the spot.');
  });

  it('prints approved service highlights (technician photos, captions, locations) in the photos and findings group', async () => {
    const payload = clone(spotOn);
    payload.proofMoments = [{ id: 'm1', mediaUrl: 'https://example.test/edge.jpg', mediaType: 'image', tagLabel: 'Driveway edge', locationArea: 'Front yard', customerCaption: 'The thin strip before treatment.' }];
    const { container } = renderReport(payload);
    await waitForReport();
    const highlights = container.querySelector('#service-highlights');
    expect(highlights).not.toBeNull();
    expect(highlights).toHaveTextContent('Driveway edge');
    expect(highlights).toHaveTextContent('Front yard');
    expect(highlights).toHaveTextContent('The thin strip before treatment.');
    const at = (needle) => text(container).indexOf(needle);
    expect(at('What we found and what we did')).toBeLessThan(at('Service Highlights'));
    expect(at('Service Highlights')).toBeLessThan(at('What to expect'));
  });

  it('records the re-entry timer view once for timed content, and not for a condition-only card', async () => {
    renderReport(clone(spotOn), '', 'tok-timed');
    await waitForReport();
    await waitFor(() => expect(eventNames()).toContain('reentry_timer_viewed'));
    expect(eventNames().filter((name) => name === 'reentry_timer_viewed')).toHaveLength(1);
    cleanup();
    renderReport(clone(granularOn), '', 'tok-condition');
    await waitForReport();
    await waitFor(() => expect(eventNames()).toContain('service_report_viewed'));
    expect(eventNames()).not.toContain('reentry_timer_viewed');
  });

  it('keeps the Poison Control note outside the collapsed products block, and labels a poison-only slot as Poison Control', async () => {
    const { container } = renderReport(clone(spotOn), '', 'tok-products');
    await waitForReport();
    const notes = [...container.querySelectorAll('[data-testid="poison-control-note"]')];
    expect(notes.some((note) => !note.closest('details'))).toBe(true);
    cleanup();
    const poisonOnly = clone(spotOn);
    poisonOnly.applications = [];
    poisonOnly.applicationMade = true;
    const second = renderReport(poisonOnly, '', 'tok-poison');
    await waitForReport();
    const section = second.container.querySelector('#poison-control');
    expect(section).not.toBeNull();
    expect(section.closest('details')).toBeNull();
    expect(section).toHaveTextContent('Poison Control');
    expect(text(second.container)).not.toContain('Products Applied');
  });

  it('prints no products block at all when the standard page prints none', async () => {
    const payload = clone(spotOn);
    payload.applications = [];
    payload.applicationMade = false;
    const { container } = renderReport(payload, '', 'tok-none');
    await waitForReport();
    expect(container.querySelector('#poison-control')).toBeNull();
    expect(text(container)).not.toContain('Products Applied');
  });

  it('labels the moved comparison block with the prior visit\'s day, as the lead card does', async () => {
    const payload = clone(spotOn);
    payload.reportV2.lead.sinceLast = { priorDate: '2026-10-02', lines: ['Last visit we applied a feeding.'] };
    renderReport(payload, '', 'tok-since');
    await waitForReport();
    expect(screen.getByTestId('lawn-since-last')).toHaveTextContent('Since your last visit, Oct 2');
  });

  it('drops the lead\'s date when the upcoming card (all service lines, no merge) lists that lawn visit, and keeps it when only a pest visit is listed', async () => {
    const payload = clone(spotOn);
    delete payload.planSummary;
    payload.upcomingVisitsCard = { visits: [
      { serviceType: 'Quarterly Pest Control', scheduledDate: '2026-10-20' },
      { serviceType: 'Lawn Care Treatment Program', scheduledDate: '2026-10-23' },
    ] };
    const { container } = renderReport(payload, '', 'tok-up1');
    await waitForReport();
    expect(text(container)).toContain('Your upcoming visits');
    expect(text(container)).not.toContain('Friday, October 23');
    cleanup();
    payload.upcomingVisitsCard.visits.pop();
    const second = renderReport(payload, '', 'tok-up2');
    await waitForReport();
    expect(text(second.container)).toContain('Friday, October 23');
  });

  it('re-evaluates the banner rules when the banner expires, with no refresh', async () => {
    const payload = clone(spotOn);
    const [line] = payload.reportV2.banner.lines;
    payload.reportV2.banner.expiresAt = BANNER_EXPIRES_AT;
    payload.reportV2.insights[0].customerAction = line;
    pinBannerClock();
    const { container } = renderReport(payload, '', 'tok-expiry');
    await waitForReport();
    await act(async () => {}); // effects flushed: the banner timer is registered
    expect(container.querySelector('.lawn-layout-banner')).not.toBeNull();
    expect(text(container)).not.toContain(`Your next step: ${line}`);
    jumpPastExpiry();
    await waitFor(() => expect(container.querySelector('.lawn-layout-banner')).toBeNull());
    // Expired visit-day watering notes hide on screen (no stale box); a still-active mow hold stays visible.
    expect(screen.queryByTestId('lawn-watering-banner-ended')).toBeNull();
    expect(text(container)).not.toContain('This watering note was for the day of your visit.');
    expect(text(container)).toContain(`Your next step: ${line}`);
  });

  it('a banner whose expiry passes between the first render and its effect is still re-evaluated (the clock is re-read once)', async () => {
    const payload = clone(spotOn);
    const [line] = payload.reportV2.banner.lines;
    payload.reportV2.banner.expiresAt = BANNER_EXPIRES_AT;
    payload.reportV2.insights[0].customerAction = line;
    pinBannerClock();
    const { container } = renderReport(payload, '', 'tok-expiry-early');
    // jump before the page has rendered at all: the first render may read the old clock, the effect sees the new one
    vi.setSystemTime(new Date('2026-10-09T15:12:00Z'));
    await waitForReport();
    await waitFor(() => expect(container.querySelector('.lawn-layout-banner')).toBeNull());
    expect(text(container)).toContain(`Your next step: ${line}`);
  });

  it('never claims "nothing to do" while a later section carries an instruction', async () => {
    const quiet = clone(cleanOn);
    quiet.reportV2.lead.yourPart = [];
    const first = renderReport(quiet, '', 'tok-quiet');
    await waitForReport();
    expect(screen.getByTestId('lawn-your-part')).toHaveTextContent('Nothing for you to do after this visit.');
    first.unmount();
    const withRec = clone(quiet);
    withRec.recommendations = ['Trim the hedge back from the sprinkler head by the driveway.'];
    const second = renderReport(withRec, '', 'tok-rec');
    await waitForReport();
    expect(screen.queryByTestId('lawn-your-part')).toBeNull();
    expect(text(second.container)).not.toContain('Nothing for you to do');
    expect(text(second.container)).toContain('Trim the hedge back from the sprinkler head by the driveway.');
    second.unmount();
    const withStep = clone(quiet);
    withStep.reportV2.insights = [{ priority: 1, status: 'watch', category: 'coverage', headline: 'Thin edge', whatWeSaw: 'x', customerAction: 'Check the zone by the fence.' }];
    const third = renderReport(withStep, '', 'tok-step');
    await waitForReport();
    expect(screen.queryByTestId('lawn-your-part')).toBeNull();
    expect(text(third.container)).toContain('Check the zone by the fence.');
  });
});

describe('gate on: the call block, the recorded findings and the review card tell the truth about their position', () => {
  const eventBodies = () => globalThis.fetch.mock.calls
    .filter(([url]) => String(url).includes('/events'))
    .map(([, init]) => JSON.parse(init.body));

  it('a visit with no application asks only about new damage; a treated visit names the treated area too', async () => {
    const none = clone(spotOn);
    none.applications = [];
    none.applicationMade = false;
    renderReport(none, '', 'tok-call-none');
    await waitForReport();
    const block = screen.getByTestId('lawn-when-to-call');
    expect(block).toHaveTextContent('Call or text us at (941) 297-5749 if you see new damage in your lawn.');
    expect(block).not.toHaveTextContent('the area we treated');
    cleanup();
    renderReport(clone(spotOn), '', 'tok-call-treated');
    await waitForReport();
    const treated = screen.getByTestId('lawn-when-to-call');
    expect(treated).toHaveTextContent('if the area we treated gets worse or you see new damage.');
  });

  it('an unknown application verdict keeps the treatment line', async () => {
    const unknown = clone(spotOn);
    unknown.applications = [];
    unknown.applicationMade = null;
    renderReport(unknown, '', 'tok-call-unknown');
    await waitForReport();
    expect(screen.getByTestId('lawn-when-to-call')).toHaveTextContent('if the area we treated gets worse');
  });

  it('prints each recorded finding as a card, once', async () => {
    const payload = clone(spotOn);
    payload.protocol = { structuredObservations: ['Thin turf near the mailbox'], structuredObservationsProvenance: 'completion_form_snapshot' };
    const { container } = renderReport(payload, '', 'tok-recorded');
    await waitForReport();
    expect(screen.getAllByTestId('lawn-finding')[0]).toHaveTextContent('What we saw: Thin turf near the mailbox');
    expect(container.querySelector('ul[aria-label="Recorded lawn findings"]')).toBeNull();
    expect(count(container, 'Thin turf near the mailbox')).toBe(1);
  });

  it('the review card reports the layout\'s own placement, not "top"', async () => {
    const { container } = renderReport(clone(spotOn), '', 'tok-review-layout');
    await waitForReport();
    const card = container.querySelector('[data-section^="review-request-"]');
    expect(card.getAttribute('data-section')).toBe('review-request-lawn-layout');
    expect(card.className).toContain('review-request-card-lawn-layout');
    expect(card.className).not.toContain('review-request-card-top');
    fireEvent.click(card.querySelector('a.review-cta'));
    const click = eventBodies().find((body) => body.eventName === 'review_request_clicked');
    expect(click.metadata.placement).toBe('lawn-layout');
    cleanup();
    const standard = renderReport(clone(spotOff), '', 'tok-review-standard');
    await waitForReport();
    expect(standard.container.querySelector('[data-section="review-request-top"]')).not.toBeNull();
  });
});

describe('the story order', () => {
  it('puts the review and technician note before Your part, photos and findings before treatment details, and the plan after weekly care', async () => {
    const payload = clone(spotOn);
    payload.techNote = { technicianFirstName: 'Alex', tips: [{ id: 'watering', source: 'library', copy: 'Check sprinkler coverage in the flagged area.' }] };
    const { container } = renderReport(payload);
    await waitForReport();
    const markers = [
      'How did Alex do today', 'A note from Alex', 'Your part', 'Lawn photos', 'What we found and what we did', 'Your treatment, explained',
      'What to expect', 'Lawn care this week', 'Water This Week', 'Ideal range', 'Ask Waves', 'Your plan', 'When to call us',
    ];
    const at = positions(container, markers);
    at.forEach((index, i) => expect(index, markers[i]).toBeGreaterThan(-1));
    expect(at).toEqual([...at].sort((a, b) => a - b));
    expect(container.querySelector('.lawn-layout')).toHaveClass('lawn-story-layout');
    // Ask Waves prints once, in its own section, not floating above the report.
    expect(container.querySelectorAll('.waves-ask-card')).toHaveLength(1);
    expect(container.querySelector('[data-story-section="ask"] .waves-ask-card')).not.toBeNull();
  });

  it('uses compact neutral/navy toolbar, one hero card, yellow active Your part, tap-open treatment details, and one stacked weekly care card', async () => {
    const payload = clone(spotOn);
    const { container } = renderReport(payload, '', 'tok-hybrid');
    await waitForReport();
    const bar = container.querySelector('.report-action-bar.report-action-bar-compact');
    expect(bar).not.toBeNull();
    expect(bar.querySelectorAll('[data-glass-accent]')).toHaveLength(0);
    expect(bar.querySelector('.report-tool-primary')).toHaveTextContent('Download PDF');
    expect(bar.querySelectorAll('.report-tool-secondary').length).toBeGreaterThanOrEqual(3);

    // Active Your part card gets solid Waves Yellow; empty clean visit stays quiet.
    expect(container.querySelector('.lawn-your-part-action')).not.toBeNull();

    // Treatment card keeps product name + Poison Control visible and folds long prose inside tap-open details that expand on Print.
    const products = container.querySelector('#products-applied');
    const firstDetail = products.querySelector('details.solution-detail');
    expect(firstDetail.open).toBe(false);
    expect(firstDetail.querySelector('summary')).toHaveTextContent('Product & label details');
    expect(firstDetail).toHaveTextContent('Why we used it');
    expect(products.querySelector('.poison-control-note').closest('details')).toBeNull();
    act(() => { window.dispatchEvent(new Event('beforeprint')); });
    await waitFor(() => expect(firstDetail.open).toBe(true));

    // Water + Rain + Mowing stack inside ONE Lawn care this week card (no tabs).
    const weeklyCare = screen.getByTestId('lawn-weekly-care');
    expect(weeklyCare).toHaveTextContent('Lawn care this week');
    expect(weeklyCare).toHaveTextContent('Water This Week');
    expect(weeklyCare).toHaveTextContent('Ideal range');
    expect(weeklyCare.querySelectorAll('[role="tablist"]')).toHaveLength(0);

    cleanup();
    renderReport(clone(cleanOn), '', 'tok-quiet-yourpart');
    await waitForReport();
    expect(document.querySelector('.lawn-your-part-action')).toBeNull();
    expect(document.querySelector('.lawn-your-part-quiet')).not.toBeNull();
  });

  it('drops the Full visit summary when everything in it is already on the page, and keeps any other sentence', async () => {
    const payload = clone(cleanOn);
    payload.summary = 'We completed the Lawn Care Service visit in Front yard, Back yard. We treated Front yard, Back yard.';
    const { container } = renderReport(payload, '', 'tok-dup-summary');
    await waitForReport();
    expect(container.querySelector('#visit-summary')).toBeNull();
    cleanup();
    payload.summary = payload.reportV2.todaysResult;
    renderReport(payload, '', 'tok-own-summary');
    await waitForReport();
    expect(document.querySelector('#visit-summary')).toHaveTextContent('checked the thin strip by the driveway');
  });

  it('the applied sentence opens the products section; the products and the Poison Control note stay visible; the summary is collapsed', async () => {
    const payload = clone(spotOn);
    const { container } = renderReport(payload);
    await waitForReport();
    expect(count(container, 'Your treatment, explained')).toBe(1);
    expect(count(container, 'What we applied today')).toBe(0);
    expect(count(container, 'Products Applied')).toBe(0);
    const products = container.querySelector('#products-applied');
    expect(products.closest('details')).toBeNull();
    expect(products.querySelectorAll('.treatment-story-card')).toHaveLength(payload.applications.length);
    expect(products).toHaveTextContent('Why we used it');
    expect(products).toHaveTextContent('Poison Control');
    expect(products.querySelector('.poison-control-note').closest('details')).toBeNull();
    expect(count(container, 'Poison Control Center')).toBe(count(products, 'Poison Control Center'));
    const details = [...container.querySelectorAll('details.lawn-layout-collapse')];
    expect(details.map((d) => d.className.includes('lawn-story-summary'))).toEqual([true]);
    details.forEach((d) => expect(d.open).toBe(false));
    expect(screen.getByText('Full visit summary')).toBeInTheDocument();
  });

  it('a product with approved report copy prints no generic why line, so recorded free-text targets never reach the card', async () => {
    const payload = clone(spotOn);
    const talstar = payload.applications.find((app) => /Talstar/.test(app.productName || app.product?.name || ''));
    talstar.targets = ['gate code 1234'];
    talstar.product = { ...talstar.product, report_copy: { how_it_works: 'Approved how-it-works line.', pets_kids: 'Approved pets line.' } };
    const { container } = renderReport(payload);
    await waitForReport();
    const products = container.querySelector('#products-applied');
    expect(products).not.toHaveTextContent('gate code 1234');
    const card = [...products.querySelectorAll('.treatment-story-card')].find((node) => node.textContent.includes('Talstar'));
    expect(card).toHaveTextContent('Approved how-it-works line.');
    expect(card).toHaveTextContent('Approved pets line.');
    expect(card).not.toHaveTextContent('Why we used it');
    // The products without approved copy keep their why line, as the record card does.
    expect(products).toHaveTextContent('Why we used it');
  });

  it('the status card names the lawn service plainly, and a payload full of scores prints none', async () => {
    const payload = clone(spotOn);
    expect(payload.reportV2.snapshot.overallScore).toBeGreaterThan(0);
    expect(payload.reportV2.diagnosis.length).toBeGreaterThan(0);
    const { container } = renderReport(payload);
    await waitForReport();
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(/your lawn care service/i);
    const page = text(container);
    expect(page).not.toMatch(/\/\s?100|\bscore|Turf Health Analysis|Lawn Health Trend|Your lawn today|Overall Lawn/i);
    expect(container.querySelector('#lawn-section-score')).toBeNull();
    expect(container.querySelector('svg[aria-label^="Score"]')).toBeNull();
    // The findings and their status words stay.
    expect(page).toContain('What we found and what we did');
  });
});

describe('the plain-words story on the page (owner 2026-12-24)', () => {
  const DRY = 'Stay off treated areas until the application has dried.';
  const story = () => {
    const payload = clone(spotOn);
    delete payload.reportV2.banner;
    payload.dynamicContext.reentry.targets.forEach((target) => { target.durationMin = 30; });
    payload.protocol = { structuredObservationsProvenance: 'completion_form_snapshot', structuredObservations: [
      'Sedge growth was observed; the species has not been confirmed. Location: Throughout inspected lawn. Extent: Scattered patches.',
    ] };
    payload.applications = [{
      ...payload.applications[0], method: 'spot_treatment', areaUse: 'Spot treatment, about 250 sq ft', targets: ['Yellow nutsedge'],
      product: { name: 'Test sedge product', category: 'herbicide', reentry_hours: 0, reentry_summary: DRY },
    }];
    return payload;
  };

  it('the top card: what was treated, who came and when, and one walk-on rule (never "Ready now")', async () => {
    const { container } = renderReport(story(), '', 'tok-story-top');
    await waitForReport();
    const hero = container.querySelector('#service-status');
    expect(hero).toHaveTextContent('Service report \u00B7 Lawn care');
    expect(hero.querySelector('.smart-status-result')).toHaveTextContent('We treated your lawn for sedge.');
    expect(hero.querySelector('.sr-meta').textContent).toMatch(/^Alex \u00B7 \w+day, \w+ \d+, \d{4}/);
    expect(hero.querySelector('.status-badge')).toHaveTextContent('OK to walk on once dry');
    expect(screen.getByTestId('lawn-your-part')).toHaveTextContent('Keep people and pets off until the lawn is dry.');
    expect(text(container)).not.toMatch(/Ready now|What Waves did today|completed the visit/);
  });

  it('a spot product says "Spot treatment" with no area; the standard page and the print page keep theirs', async () => {
    const { container } = renderReport(story(), '', 'tok-story-spot');
    await waitForReport();
    expect(container.querySelector('.treatment-story-area')).toHaveTextContent(/^Spot treatment$/);
    expect(text(container)).not.toContain('Your whole lawn');
    cleanup();
    const second = renderReport(story(), '?mode=static', 'tok-story-static');
    await waitForReport();
    expect(text(second.container)).toContain('Spot treatment, about 250 sq ft');
    expect(text(second.container)).not.toContain('What we found and what we did');
  });

  it('next visit names the recorded findings; with none, the saved next-visit line stays', async () => {
    const payload = story();
    payload.reportV2.followUp = { scheduled: true, reason: 'Recheck the driveway strip.' };
    payload.reportV2.lead.next = 'Recheck the driveway strip.';
    const { container } = renderReport(payload, '', 'tok-story-next');
    await waitForReport();
    const next = () => container.querySelector('[data-story-section="nextVisit"]');
    expect(next()).toHaveTextContent('We’ll check the sedge again');
    expect(text(container)).not.toContain('Recheck the driveway strip.');
    cleanup();
    const second = renderReport({ ...clone(payload), protocol: {} }, '', 'tok-story-followup');
    await waitForReport();
    expect(second.container.querySelector('[data-story-section="nextVisit"]')).toHaveTextContent('Recheck the driveway strip.');
  });

  it('a visit with no findings says so plainly', async () => {
    const payload = clone(cleanOn);
    renderReport(payload, '', 'tok-story-clean');
    await waitForReport();
    expect(document.querySelector('[data-story-section="photos"]')).toHaveTextContent('We did not find any lawn problems on this visit.');
  });

  it('asks for the watering schedule once: not on the water card when the technician\'s tip already asks', async () => {
    const payload = clone(cleanOn);
    payload.reportV2.water = { ...payload.reportV2.water, scheduleOnFile: false, irrigationInches: null, weekPlan: null };
    const { container } = renderReport(payload, '', 'tok-story-cta');
    await waitForReport();
    expect(text(container)).toContain('Add your watering schedule once and every report will count it too.');
    expect(text(container)).not.toMatch(/Why this reading|Tracking/);
    cleanup();
    payload.techNote = { technicianFirstName: 'Alex', tips: [{ id: 'lawn_irrigation_portal', source: 'library', copy: 'Add your irrigation settings.' }] };
    const second = renderReport(payload, '', 'tok-story-cta-tip');
    await waitForReport();
    expect(text(second.container)).not.toContain('Add your watering schedule once');
  });
});

describe('the re-entry timer-view event, state by state (standard card vs the lawn layout)', () => {
  // Standard ReentryReadinessCard: renders whenever a re-entry context exists and sends the event unless the
  // context is a frozen condition. Layout Your part card: sends it when it RENDERS timed readiness content
  // (a row for timed targets); the one state it differs in is "all ready, no advisory", where it renders no
  // re-entry row at all, so nothing was seen and nothing is recorded.
  const sent = async (payload, token) => {
    renderReport(payload, '', token);
    await waitForReport();
    await waitFor(() => expect(globalThis.fetch.mock.calls.some(([url]) => String(url).includes('/events'))).toBe(true));
    const names = globalThis.fetch.mock.calls.filter(([url]) => String(url).includes('/events')).map(([, init]) => JSON.parse(init.body).eventName);
    cleanup();
    return names.includes('reentry_timer_viewed');
  };
  const ready = (base, advisory) => {
    const payload = clone(base);
    if (advisory) payload.dynamicContext.reentry.petAdvisory = 'Keep pets off treated turf until it is fully dry.';
    return payload;
  };

  it('pending timer: the standard card sends it, the layout sends it', async () => {
    expect(await sent(clone(spotOff), 'tok-st-pending')).toBe(true);
    expect(await sent(clone(spotOn), 'tok-ly-pending')).toBe(true);
  });

  it('all ready WITH a pet advisory: the standard card sends it, the layout (which renders the advisory row) sends it', async () => {
    expect(await sent(ready(cleanOff, true), 'tok-st-readyadv')).toBe(true);
    expect(await sent(ready(cleanOn, true), 'tok-ly-readyadv')).toBe(true);
  });

  it('all ready WITHOUT an advisory: the standard card sends it (it renders "Ready now"), the layout does not (it renders no re-entry row)', async () => {
    expect(await sent(ready(cleanOff, false), 'tok-st-readynone')).toBe(true);
    expect(await sent(ready(cleanOn, false), 'tok-ly-readynone')).toBe(false);
  });

  it('frozen condition: neither the standard card nor the layout sends it', async () => {
    expect(await sent(clone(granularOff), 'tok-st-cond')).toBe(false);
    expect(await sent(clone(granularOn), 'tok-ly-cond')).toBe(false);
  });
});

describe('the banner dedupe follows what the banner prints, on screen and in print', () => {
  it('after expiry the repeats come back; while the page is printing the banner prints its lines again and the dedupe returns', async () => {
    const payload = clone(spotOn);
    const [line] = payload.reportV2.banner.lines;
    payload.reportV2.banner.expiresAt = BANNER_EXPIRES_AT;
    payload.reportV2.insights[0].customerAction = line;
    pinBannerClock();
    const { container } = renderReport(payload, '', 'tok-print-expiry');
    await waitForReport();
    await act(async () => {}); // effects flushed: the banner timer is registered
    expect(container.querySelector('.lawn-layout-banner')).not.toBeNull();
    jumpPastExpiry();
    await waitFor(() => expect(container.querySelector('.lawn-layout-banner')).toBeNull());
    expect(screen.queryByTestId('lawn-watering-banner-ended')).toBeNull();
    expect(text(container)).toContain(`Your next step: ${line}`);
    // the browser's print pass: the banner prints its lines (not the ended note) ...
    act(() => { window.dispatchEvent(new Event('beforeprint')); });
    await waitFor(() => expect(screen.getByTestId('lawn-watering-banner-heading')).toHaveTextContent(line));
    // ... and the layout drops the same instruction from the finding, so it prints once
    expect(container.querySelector('.lawn-layout-banner')).not.toBeNull();
    expect(text(container)).not.toContain(`Your next step: ${line}`);
  });
});

describe('the PDF document', () => {
  const doc = (extra = {}) => ({
    serviceRecordId: '00000000-0000-4000-8000-000000000003',
    serviceDate: '2026-10-08T00:00:00.000Z',
    serviceDisplayName: 'Lawn Care',
    serviceLine: 'lawn',
    technicianName: 'Adam',
    customerName: 'Test Customer',
    serviceAddress: '123 Main St, Bradenton, FL 34209',
    ...extra,
  });

  it('prints the same document with or without the layout key', () => {
    const off = render(<ServiceReportDocument data={doc()} token="tok123" />).container.innerHTML;
    cleanup();
    const on = render(<ServiceReportDocument data={doc({ lawnLayout: { mowingRange: null } })} token="tok123" />).container.innerHTML;
    expect(on).toBe(off);
  });
});

describe('the shared fixtures', () => {
  it('the "-on" payloads are the "-off" payloads plus the key', () => {
    const { lawnLayout, ...rest } = clone(spotOn);
    expect(lawnLayout).toBeDefined();
    expect(rest).toEqual(clone(spotOff));
  });
});
