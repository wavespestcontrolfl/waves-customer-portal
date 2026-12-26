// @vitest-environment jsdom
// The photo assessment on the customer estimate page (owner 2026-12-20: the assessment and its estimate are one page).
// The server decides whether an estimate carries one and sends the report (GET /api/estimates/:token/data
// `photoAssessment`). The page prints it with the cards the assessment's own report page uses: above the price while
// the estimate is on offer, under the booking once it is accepted. It adds no price and no button of its own.
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import EstimateViewPage from './EstimateViewPage';
import LawnReportViewPage from './LawnReportViewPage';
import PestReportViewPage from './PestReportViewPage';
import PhotoAssessmentSection from '../components/estimate/PhotoAssessmentSection';
import { setGlassDefault } from '../lib/estimate-glass-copy';

// Every page here reads its :token from the router. The rest of the router is real: the report pages render inside
// one (below), so whatever else they read from the address bar works as it does in the app.
vi.mock('react-router-dom', async (importOriginal) => ({
  ...(await importOriginal()),
  useParams: () => ({ token: 'photo-assessment-token' }),
}));
vi.mock('../lib/stripeLoader', () => ({ loadStripeSdk: vi.fn(async () => null) }));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  setGlassDefault(false);
});

// What the report pages are served. The estimate page gets the same report without the keys in LEFT_OUT: the
// estimate greets the customer, carries the price, and is the next step.
const LAWN = {
  first_name: 'Dana',
  city: 'Venice',
  overall_status: 'Keep an eye on it',
  summary: 'We saw stress along the sunny edge and treated it as suspected insect pressure.',
  primary_finding: 'Chinch bug pressure',
  confidence: 'moderate',
  findings: [
    {
      name: 'Chinch bug pressure', confidence: 'moderate', severity: 'moderate',
      customer_note: 'Most consistent with suspected insect pressure.',
      evidence: { why: 'Chinch bug damage shows as irregular yellow patches in full sun.', certainty: 'How sure we are: moderate.', confirm: 'What would settle it: a float test.' },
    },
    { name: 'Weed pressure', confidence: 'high', severity: 'mild', customer_note: 'We saw weed pressure near the drive.' },
  ],
  basis: 'Based on 4 photos.',
  watering: { customer_sequence: 'Water Wednesday and Saturday only.', restriction_summary: 'Sarasota County allows two days a week.' },
  expectations: { weeds: 'Weeds fade over two to three visits.', fungus: null, insects: 'The key sign is whether the edge stops expanding.' },
  watch_items: ['Watch the sunny edge for spread.'],
  seasonal_context: 'Peak chinch bug season in Southwest Florida.',
  pricing: { service_label: 'Your lawn program', tiers: [{ label: 'Standard', monthly: 58.5, annual: 702, visits_per_year: 9 }], basis_note: 'Priced for a 5,000 sq ft lawn.' },
};
const PEST = {
  first_name: 'Dana',
  city: 'Venice',
  identified: { label: 'Subterranean termite signs', hedged: true, category: 'termite', confidence: 'high' },
  not_a_pest: false,
  urgency: 'high',
  safety: { structural_threat: true },
  about: 'Mud tubes along a slab edge are how subterranean termites travel.',
  next_step: 'This one is worth addressing quickly — request your quote below.',
  recommendation: { service_label: 'Termite protection', inspection_required: true, note: 'A photo is suggestive, never proof.' },
  pricing: { service_label: 'Quarterly pest plan', tiers: [{ label: 'Quarterly', monthly: 33, annual: 396, visits_per_year: 4 }] },
};
const LEFT_OUT = ['first_name', 'city', 'pricing', 'next_step'];
const forEstimate = (report) => Object.fromEntries(Object.entries(report).filter(([key]) => !LEFT_OUT.includes(key)));

const estimateBlock = {
  customerFirstName: 'Dana', address: '77 Preview Lane, Venice, FL 34285', serviceCategory: 'pest_control',
  acceptance: { mode: 'standard_slot_pick' }, defaultServiceMode: 'recurring', isOneTimeOnly: false,
  showOneTimeOption: false, billByInvoice: false, membership: null, intelligence: null, askToken: 'ask-token',
  acceptedServiceMode: null, acceptedFrequencyKey: null,
};
const pestSection = {
  key: 'pest_control', label: 'Pest Control', isRecurring: true, isPest: true, waveGuardTierEligible: true,
  defaultFrequencyKey: 'quarterly', copy: { priceWording: {} },
  frequencies: [{
    key: 'quarterly', label: 'Quarterly', monthly: 33, annual: 396, perVisit: 99, perTreatment: 99, visitsPerYear: 4,
    perServiceTreatments: [{ service: 'pest_control', label: 'Pest Control', displayPrice: 99, perTreatment: 99, visitsPerYear: 4, monthly: 33 }],
    included: [{ key: 'pest_control', label: 'Pest Control', detail: null }], addOns: [],
  }],
};
// An estimate the customer can still book: the layout with the price and the booking steps.
const bookable = (extra = {}) => ({
  glassDefault: true,
  estimate: estimateBlock,
  pricing: {
    services: [pestSection], waveGuardTier: 'Bronze', askChips: [], defaultServiceMode: 'recurring',
    frequencies: pestSection.frequencies, renderFlags: {}, oneTimeBreakdown: { total: 0, items: [] },
  },
  cta: { canAccept: true, terminalState: null, quoteRequired: false, reviewBeforeBooking: false },
  ...extra,
});
// The three layouts with no booking steps: a specialist reviews first, a custom quote, and already booked.
const closed = (cta, extra = {}) => ({
  estimate: estimateBlock,
  pricing: { services: [], askChips: [], defaultServiceMode: 'recurring', renderFlags: {} },
  cta: { canAccept: false, terminalState: null, quoteRequired: false, reviewBeforeBooking: false, ...cta },
  ...extra,
});

// One stub for every page under test: the report pages read /api/public/..., the estimate page reads its /data.
function serve({ estimate = null, report = null } = {}) {
  vi.stubGlobal('fetch', vi.fn(async (url) => {
    const address = String(url);
    let body = estimate;
    if (address.includes('/available-slots')) body = { primary: [], expander: [] };
    if (address.includes('/public/')) body = { success: true, report };
    return { ok: true, status: 200, json: async () => body };
  }));
}
const section = () => screen.queryByTestId('estimate-photo-assessment');
const cardTexts = (root) => [...root.querySelectorAll('[data-glass="card"]')].map((card) => card.textContent);
// True when `later` comes after `earlier` in the document.
const follows = (later, earlier) => Boolean(earlier.compareDocumentPosition(later) & Node.DOCUMENT_POSITION_FOLLOWING);

async function renderEstimate(payload, loadedText) {
  serve({ estimate: payload });
  const view = render(<EstimateViewPage />);
  if (loadedText) await screen.findAllByText(loadedText);
  else await waitFor(() => expect(view.container.querySelector('#estimate-price-section')).not.toBeNull());
  return view;
}

describe('the photo assessment section', () => {
  it('prints nothing without a report it knows how to show', () => {
    const nothing = [undefined, null, {}, { type: 'lawn' }, { type: 'lawn', report: null }, { type: 'tree_shrub', report: forEstimate(LAWN) }, { report: forEstimate(LAWN) }];
    for (const assessment of nothing) {
      const { container } = render(<PhotoAssessmentSection assessment={assessment} />);
      expect(container).toBeEmptyDOMElement();
      cleanup();
    }
  });

  it('a lawn assessment reads as the lawn report does, under its own heading', () => {
    render(<PhotoAssessmentSection assessment={{ type: 'lawn', report: forEstimate(LAWN) }} />);
    const lawn = screen.getByRole('region', { name: 'Your lawn assessment' });
    // The heading is printed, once, as the first line of the section.
    expect(lawn.firstElementChild).toHaveTextContent(/^Your lawn assessment$/);
    expect(lawn.textContent.split('Your lawn assessment')).toHaveLength(2);
    expect(lawn).toHaveTextContent('Overall: Keep an eye on it');
    expect(lawn).toHaveTextContent(LAWN.summary);
    expect(lawn).toHaveTextContent('What we found');
    expect(lawn).toHaveTextContent('Based on 4 photos.');
    expect(lawn).toHaveTextContent('Chinch bug pressure');
    expect(lawn).toHaveTextContent('Why we think so');
    expect(lawn).toHaveTextContent('Weed pressure');
    expect(lawn).toHaveTextContent('Water Wednesday and Saturday only.');
    // The report no longer lists what to keep an eye on (owner 2026-12-26).
    expect(lawn).not.toHaveTextContent('Watch the sunny edge for spread.');
    expect(lawn).toHaveTextContent('Peak chinch bug season in Southwest Florida.');
  });

  it('a pest identification reads as the pest report does, under its own heading', () => {
    render(<PhotoAssessmentSection assessment={{ type: 'pest', report: forEstimate(PEST) }} />);
    const pest = screen.getByRole('region', { name: 'Your pest identification report' });
    expect(pest.firstElementChild).toHaveTextContent(/^Your pest identification report$/);
    // A termite-sign photo is suggestive, never proof: the hedge stays on the estimate page too.
    expect(pest).toHaveTextContent('Possible Subterranean termite signs');
    expect(pest).toHaveTextContent('Worth addressing quickly');
    expect(pest).toHaveTextContent('Can damage structures');
    expect(pest).toHaveTextContent(PEST.about);
    expect(pest).toHaveTextContent('Termite protection — starting with a free inspection');
    expect(pest).toHaveTextContent(PEST.recommendation.note);
  });

  it('shows no price, no button and no link of its own, even if a report arrives with its price still on it', () => {
    for (const assessment of [{ type: 'lawn', report: LAWN }, { type: 'pest', report: PEST }]) {
      render(<PhotoAssessmentSection assessment={assessment} />);
      const shown = screen.getByTestId('estimate-photo-assessment');
      expect(shown.textContent).not.toMatch(/\$|per month|per application|Your lawn program|Quarterly pest plan|Priced for/);
      expect(shown.querySelectorAll('button, a, input, form')).toHaveLength(0);
      cleanup();
    }
  });
});

describe('the assessment reads the same on its own report page and on the estimate page', () => {
  const cases = [
    { name: 'lawn', type: 'lawn', report: LAWN, Page: LawnReportViewPage, heading: /Here's what we saw at your Venice lawn/i },
    { name: 'pest', type: 'pest', report: PEST, Page: PestReportViewPage, heading: /Dana, here's what we identified/i },
  ];
  for (const { name, type, report, Page, heading } of cases) {
    it(`${name}: the same cards, word for word and in the same order`, async () => {
      serve({ report });
      const reportPage = render(<MemoryRouter><Page /></MemoryRouter>);
      await screen.findByRole('heading', { level: 1, name: heading });
      const onReportPage = cardTexts(reportPage.container);
      cleanup();

      await renderEstimate(bookable({ photoAssessment: { type, report: forEstimate(report) } }));
      const onEstimatePage = cardTexts(section());
      expect(onEstimatePage.length).toBeGreaterThan(2);
      // The one sentence the estimate page leaves out of a card: the pest report's "request your quote below", which
      // points at the report page's own form. The estimate below is the quote.
      const reportCards = onReportPage.map((text) => (report.next_step ? text.replace(report.next_step, '') : text));
      if (report.next_step) expect(onReportPage.join(' ')).toContain(report.next_step);
      // The report page goes on to its own price and "get my plan" cards; the estimate page stops at the report.
      expect(reportCards.slice(0, onEstimatePage.length)).toEqual(onEstimatePage);
      expect(onReportPage.length).toBeGreaterThan(onEstimatePage.length);
      expect(section().textContent).not.toContain('request your quote below');
    });
  }
});

describe('where the estimate page puts the assessment', () => {
  const photoAssessment = { type: 'lawn', report: forEstimate(LAWN) };

  it('an estimate that can be booked: once, above the price', async () => {
    const { container } = await renderEstimate(bookable({ photoAssessment }));
    expect(screen.getAllByTestId('estimate-photo-assessment')).toHaveLength(1);
    expect(follows(container.querySelector('#estimate-price-section'), section())).toBe(true);
    expect(section()).toHaveTextContent('Overall: Keep an eye on it');
  });

  it('an estimate with no assessment is the page it was: no section, no heading', async () => {
    for (const extra of [{}, { photoAssessment: null }, { photoAssessment: { type: 'lawn' } }]) {
      const { container } = await renderEstimate(bookable(extra));
      expect(container.querySelector('#estimate-price-section')).not.toBeNull();
      expect(section()).toBeNull();
      expect(container.textContent).not.toContain('Your lawn assessment');
      cleanup();
    }
  });

  it('an estimate a specialist reviews before booking: above the review card', async () => {
    const payload = closed({ reviewBeforeBooking: true, reviewReason: 'contact_review' }, { photoAssessment });
    await renderEstimate(payload, 'Overall: Keep an eye on it');
    expect(screen.getAllByTestId('estimate-photo-assessment')).toHaveLength(1);
    expect(follows(screen.getByText('Waves will confirm & schedule this service'), section())).toBe(true);
  });

  it('an estimate that needs a custom quote still shows it', async () => {
    const payload = closed({ terminalState: 'quote_required', quoteRequired: true, quoteRequiredReason: 'severe_infestation' }, { photoAssessment });
    await renderEstimate(payload, 'Overall: Keep an eye on it');
    expect(screen.getAllByTestId('estimate-photo-assessment')).toHaveLength(1);
  });

  it('a booked estimate keeps it, under the booking', async () => {
    const payload = closed({ terminalState: 'accepted' }, { photoAssessment });
    await renderEstimate(payload, 'Overall: Keep an eye on it');
    expect(screen.getAllByTestId('estimate-photo-assessment')).toHaveLength(1);
    const booked = screen.getByText(/Your estimate for 77 Preview Lane, Venice, FL 34285 is accepted\./);
    expect(follows(section(), booked)).toBe(true);
  });
});
