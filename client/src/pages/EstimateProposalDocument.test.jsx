// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render } from '@testing-library/react';
import EstimateProposalDocument from './EstimateProposalDocument';
import { GLASS_COPY } from '../lib/estimate-glass-copy';
import { RATE_REVIEW_TERMS_LINE } from '@estimate-copy-claims';
import { MISTING_LEGEND_KEYS } from '../lib/mistingLayoutCounts';

afterEach(() => {
  delete window.__WAVES_PDF_IMAGE_FAILURES;
});

const BASE_DATA = {
  publicOrigin: 'https://portal.wavespestcontrol.com',
  estimate: {
    token: 'tok-123',
    slug: 'EST-2099-0001',
    customerName: 'Pat Example',
    customerPhone: '+19415551234',
    customerEmail: 'pat@example.com',
    address: '600 Sample Plaza Dr, Sarasota, FL 34299',
    createdAt: '2026-08-06T14:57:32.162Z',
    expiresAt: '2026-09-06T00:00:00.000Z',
    licenseNumber: 'JB351547',
    category: 'COMMERCIAL',
    isOneTimeOnly: false,
    intelligence: {
      title: 'Waves AI reviewed your property',
      body: 'We measured your building and lot before pricing this plan.',
      metrics: [{ label: 'Building', value: '2,446 sq ft' }],
      signals: [],
    },
    satelliteUrl: null,
  },
  proposal: {
    enabled: true,
    synthesized: false,
    pestRecurringOnly: true,
    title: 'Commercial Service Proposal',
    preparedFor: 'Pat Example',
    propertyAddress: '600 Sample Plaza Dr, Sarasota, FL 34299',
    taxLabel: 'Sales tax',
    terms: null,
    buildings: [{
      name: '600 Sample Plaza Dr',
      note: null,
      lineItems: [{
        description: 'Recurring service plan',
        quantity: 1,
        unitPrice: 120,
        amount: 120,
        frequency: 'quarterly',
        frequencyLabel: 'Quarterly',
        taxable: true,
      }],
    }],
    totals: {
      annualRecurring: 480.00,
      monthlyEquivalent: 40.00,
      oneTime: 0,
      totalTax: 33.60,
      firstYearTotal: 513.60,
      hasTax: true,
      isMultiBuilding: false,
    },
  },
  cta: { commercialProposal: true, commercialAutoPriced: false },
};

describe('EstimateProposalDocument', () => {
  it('marks only an admin draft preview as an internal unsent draft', () => {
    const { rerender } = render(<EstimateProposalDocument data={{ ...BASE_DATA, adminDraftPreview: true }} token="tok-123" />);
    expect(document.querySelector('[data-testid="estimate-document-draft-mark"]')?.textContent).toContain('DRAFT — INTERNAL PREVIEW · NOT SENT TO CUSTOMER');

    rerender(<EstimateProposalDocument data={{ ...BASE_DATA, verifiedStaffPreview: true }} token="tok-123" />);
    expect(document.querySelector('[data-testid="estimate-document-draft-mark"]')).toBeNull();
  });

  it('shows the tax row with its rate and amount when the proposal carries tax, and none when it does not', () => {
    const taxed = render(<EstimateProposalDocument data={{
      ...BASE_DATA, proposal: { ...BASE_DATA.proposal, totals: { ...BASE_DATA.proposal.totals, taxRate: 0.07 } },
    }} token="tok-123" />).container.textContent;
    expect(taxed).toContain('Sales tax (7.00%)');
    expect(taxed).toContain('$33.60');
    const untaxed = render(<EstimateProposalDocument data={{
      ...BASE_DATA, proposal: { ...BASE_DATA.proposal, totals: { ...BASE_DATA.proposal.totals, totalTax: 0, hasTax: false, firstYearTotal: 480 } },
    }} token="tok-123" />).container.textContent;
    expect(untaxed).not.toContain('Sales tax (');
  });

  it('renders the authored commercial proposal as a document', () => {
    const { container } = render(<EstimateProposalDocument data={BASE_DATA} token="tok-123" />);
    expect(container.querySelector('.waves-field-document.estimate-document-v1')).toBeTruthy();
    expect(container.querySelector('.field-document-masthead img').getAttribute('src')).toBe('/waves-logo-small.png');
    expect(container.querySelectorAll('.field-section-heading').length).toBeGreaterThan(0);
    const text = container.textContent;
    expect(text).toContain('Commercial Service Proposal');
    expect(text).toContain('Recurring service plan');
    expect(text).toContain('$513.60');
    expect(text).toContain('What your commercial pest service includes');
    expect(text).toContain('Valid through');
    // Commercial terms only — no residential guarantee claims anywhere.
    expect(text).toContain('No long-term contract · Licensed & insured · Satisfaction guaranteed');
    expect(text).not.toMatch(/Auto Pay|cancel your plan in the app/i);
    // The residential rate-review disclosure never prints on a commercial document.
    expect(text).not.toContain(RATE_REVIEW_TERMS_LINE);
    expect(text).not.toMatch(/90-day/i);
    expect(text).not.toMatch(/money-back/i);
    // Account-manager next step, not self-checkout.
    expect(text).toContain('account manager');
    // Links point at the canonical public origin, never the render host.
    expect(container.querySelector('a[href^="https://portal.wavespestcontrol.com/estimate/tok-123"]')).toBeTruthy();
    // Image-failure channel reports zero when nothing failed.
    expect(window.__WAVES_PDF_IMAGE_FAILURES).toBe(0);
  });

  it('keeps a neutral commercial document free of included re-service and no-contract promises', () => {
    const { container } = render(<EstimateProposalDocument data={{
      ...BASE_DATA, proposal: { ...BASE_DATA.proposal, noGuaranteeClaims: true },
    }} token="tok-123" />);
    expect(container.textContent).toContain('Recurring exterior treatment');
    expect(container.textContent).toContain('$513.60');
    expect(container.textContent).not.toMatch(/re-service requests are included|no long.term contract|cancel online|no cancellation fee|guarantee/i);
  });

  it('an authored commercial proposal the server marks terms-neutral keeps only its satisfaction clause (Codex #4982)', () => {
    const { container } = render(<EstimateProposalDocument data={{
      ...BASE_DATA, proposal: { ...BASE_DATA.proposal, noEstimateWideGuarantee: true },
    }} token="tok-123" />);
    const text = container.textContent;
    expect(text).toContain('Recurring service plan');
    expect(text).toContain('Licensed & insured · Satisfaction guaranteed');
    expect(text).not.toMatch(/re-service requests are included|no long.term contract|cancel online|no cancellation fee|money[- ]back|callbacks?/i);
  });

  // Owner ruling 2026-09-27: each service carries its own terms; the terms
  // line covers the whole document, so it needs every service.
  const pestRodentDocument = (proposalOverrides = {}, estimateOverrides = {}) => ({
    ...BASE_DATA,
    estimate: { ...BASE_DATA.estimate, category: 'RESIDENTIAL', ...estimateOverrides },
    proposal: {
      ...BASE_DATA.proposal,
      enabled: false,
      synthesized: true,
      title: 'Service Proposal',
      buildings: [{
        name: '123 Palm Way',
        note: null,
        lineItems: [
          { description: 'Quarterly Pest Control', quantity: 1, unitPrice: 150, amount: 150, frequency: 'quarterly', frequencyLabel: 'Quarterly', taxable: false, termsScope: 'all' },
          { description: 'Rodent Bait Stations', quantity: 1, unitPrice: 40, amount: 40, frequency: 'monthly', frequencyLabel: 'Monthly', taxable: false, termsScope: 'satisfaction' },
        ],
      }],
      totals: { annualRecurring: 1080, monthlyEquivalent: 90, oneTime: 0, totalTax: 0, firstYearTotal: 1080, hasTax: false, isMultiBuilding: false },
      ...proposalOverrides,
    },
    cta: { commercialProposal: false, commercialAutoPriced: false },
  });

  it('a pest service keeps its own terms beside a rodent service, while the terms line stays neutral', () => {
    const { container } = render(<EstimateProposalDocument data={pestRodentDocument({ noEstimateWideGuarantee: true })} token="tok-123" />);
    const text = container.textContent;
    expect(text).toMatch(/90-day money-back guarantee — if we can’t solve/);
    expect(text).toContain('Licensed & insured · Satisfaction guaranteed');
    expect(text).not.toContain(GLASS_COPY.ctaMicro);
  });

  it('the page-level decision also neutralizes the terms line (engine commercial marks the document rows drop)', () => {
    const pestOnly = pestRodentDocument({
      buildings: [{ name: '123 Palm Way', note: null, lineItems: [
        { description: 'Quarterly Pest Control', quantity: 1, unitPrice: 150, amount: 150, frequency: 'quarterly', frequencyLabel: 'Quarterly', taxable: false, termsScope: 'all' },
      ] }],
    }, { noEstimateWideGuarantee: true });
    const { container } = render(<EstimateProposalDocument data={pestOnly} token="tok-123" />);
    expect(container.textContent).toContain('Licensed & insured · Satisfaction guaranteed');
    expect(container.textContent).not.toContain(GLASS_COPY.ctaMicro);
  });

  it('renders a residential estimate with the recurring terms and approve-online next step', () => {
    const residential = {
      ...BASE_DATA,
      estimate: { ...BASE_DATA.estimate, category: 'RESIDENTIAL' },
      proposal: {
        ...BASE_DATA.proposal,
        enabled: false,
        synthesized: true,
        title: 'Service Proposal',
        buildings: [{
          name: '123 Palm Way',
          note: null,
          lineItems: [{
            description: 'Quarterly Pest Control',
            quantity: 1,
            unitPrice: 150,
            amount: 150,
            frequency: 'quarterly',
            frequencyLabel: 'Quarterly',
            taxable: false,
          }],
        }],
        totals: { annualRecurring: 600, monthlyEquivalent: 50, oneTime: 0, totalTax: 0, firstYearTotal: 600, hasTax: false, isMultiBuilding: false },
      },
      cta: { commercialProposal: false, commercialAutoPriced: false },
    };
    const { container } = render(<EstimateProposalDocument data={residential} token="tok-123" />);
    const text = container.textContent;
    expect(text).toContain('Service Estimate');
    expect(text).toContain('Quarterly Pest Control');
    // Residential recurring terms line (the shipped CTA micro claims) plus
    // the annual rate review disclosure (owner ruling 2026-09-30), appended
    // under the same plan-terms scope.
    expect(text).toContain(`${GLASS_COPY.ctaMicro} · ${RATE_REVIEW_TERMS_LINE}`);
    // Residential pest inclusions stack rides along.
    expect(text).toContain('Protected 4× a year — full perimeter, entry points, eaves & harborage zones, every visit');
    expect(text).toContain('Accept & pick a start date');
    expect(text).toContain('Price valid through');
    expect(text).not.toContain('What your commercial pest service includes');
  });

  it('suppresses plan roll-ups for synthesized per-application plans (AGENTS.md price copy)', () => {
    const perApp = {
      ...BASE_DATA,
      estimate: { ...BASE_DATA.estimate, category: 'RESIDENTIAL' },
      proposal: {
        ...BASE_DATA.proposal,
        enabled: false,
        synthesized: true,
        title: 'Service Proposal',
        buildings: [{
          name: '123 Palm Way',
          note: null,
          lineItems: [{
            description: 'Pest Control — per application',
            quantity: 1,
            unitPrice: 94,
            amount: 94,
            frequency: 'per_application',
            frequencyLabel: 'Per application',
            visitsPerYear: 4,
            taxable: false,
          }],
        }],
        totals: { annualRecurring: 376, monthlyEquivalent: 31.33, oneTime: 0, totalTax: 0, firstYearTotal: 376, hasTax: false, isMultiBuilding: false },
      },
      cta: { commercialProposal: false, commercialAutoPriced: false },
    };
    const { container } = render(<EstimateProposalDocument data={perApp} token="tok-123" />);
    const text = container.textContent;
    // The per-application line itself prints; every recurring roll-up
    // (annualized, monthly equivalent, first-year fold-in) stays out —
    // mirrors estimate-pdf.js suppressPlanTotals/totalsBlock exactly.
    expect(text).toContain('Pest Control — per application');
    expect(text).not.toContain('Recurring service (per year)');
    expect(text).not.toContain('First-year total');
    expect(text).not.toContain('/month across the year');
    expect(text).not.toContain('$376.00');
  });

  it('lists the priced palms with the Tree & Shrub inclusions, and only there', () => {
    const PALM_LINE = 'Includes care for your 4 palms — slow-release palm fertilizer, plus insect treatment when needed';
    const line = (description) => ({ description, quantity: 1, unitPrice: 95.83, amount: 95.83, frequency: 'per_application', frequencyLabel: 'Per application', visitsPerYear: 6, taxable: false });
    const doc = (lines, pricing, synthesized = true) => ({
      ...BASE_DATA,
      estimate: { ...BASE_DATA.estimate, category: 'RESIDENTIAL' },
      proposal: { ...BASE_DATA.proposal, enabled: !synthesized, synthesized, buildings: [{ name: 'Home', note: null, lineItems: lines }] },
      cta: { commercialProposal: false, commercialAutoPriced: false },
      pricing,
    });
    const text = (data) => render(<EstimateProposalDocument data={data} token="tok-123" />).container.textContent;
    const shrub = line('Tree & Shrub Care — per application');
    const rows = { frequencies: [{ key: 'standard', perServiceTreatments: [{ service: 'tree_shrub', palmCount: 4 }] }] };
    const split = { services: [{ key: 'tree_shrub', frequencies: [{ key: 'standard', palmCount: 4 }] }] };
    expect(text(doc([shrub], rows))).toContain(PALM_LINE);
    expect(text(doc([shrub], split))).toContain(PALM_LINE);
    expect(text(doc([shrub], { serviceCadenceCombos: [{ selection: {}, ...rows.frequencies[0] }] }))).toContain(PALM_LINE);
    expect(text(doc([shrub], { frequencies: [{ perServiceTreatments: [{ service: 'palm_injection', palmCount: 9 }, { service: 'tree_shrub', palmCount: 4 }] }] }))).toContain(PALM_LINE);
    expect(text(doc([shrub], { frequencies: [{ perServiceTreatments: [{ service: 'tree_shrub' }] }] }))).not.toContain('Includes care for your');
    expect(text(doc([line('Lawn Care — per application')], rows))).not.toContain(PALM_LINE);
    expect(text(doc([shrub], rows, false))).not.toContain(PALM_LINE);
  });

  it('follows the CTA state in next steps — accepted documents never say approve online', () => {
    const accepted = {
      ...BASE_DATA,
      cta: { ...BASE_DATA.cta, terminalState: 'accepted' },
    };
    const { container } = render(<EstimateProposalDocument data={accepted} token="tok-123" />);
    const text = container.textContent;
    expect(text).toContain('has been approved');
    expect(text).not.toContain('Accept & pick a start date');
    expect(text).not.toContain('Price valid through');
    expect(container.querySelector('[data-testid="doc-action-online"]').textContent).toBe('See your visit details');
  });

  // Owner 2026-10-19: the emailed PDF must be clickable for a customer who
  // cannot open the estimate link — every action is a real anchor, which
  // Chromium's page.pdf keeps as a PDF link annotation.
  it('renders tappable accept, call and email actions as real links', () => {
    const { container } = render(<EstimateProposalDocument data={BASE_DATA} token="tok-123" />);
    const href = (id) => container.querySelector(`[data-testid="${id}"]`).getAttribute('href');
    expect(href('doc-action-online')).toBe('https://portal.wavespestcontrol.com/estimate/tok-123');
    expect(href('doc-action-call')).toBe('tel:+19412975749');
    expect(href('doc-action-email')).toBe('mailto:contact@wavespestcontrol.com?subject=Estimate%20EST-2099-0001');
  });

  // GATE_COMMERCIAL_PROPOSAL_SIGN: a PDF cannot POST, so the sign button is a real link to the estimate page.
  it('commercial signing: the primary action is a link to the estimate page, and only when the server offers it', () => {
    const offered = { ...BASE_DATA, cta: { ...BASE_DATA.cta, quoteRequired: true, commercialAgreement: { canSign: true, state: 'none' } } };
    const { container } = render(<EstimateProposalDocument data={offered} token="tok-123" />);
    const online = container.querySelector('[data-testid="doc-action-online"]');
    expect(online.tagName).toBe('A');
    expect(online.textContent).toBe('Accept & sign agreement');
    expect(online.getAttribute('href')).toBe('https://portal.wavespestcontrol.com/estimate/tok-123');
    expect(container.textContent).toContain('tap Accept & sign agreement above to review and sign your service agreement online');
    const absent = render(<EstimateProposalDocument data={{ ...BASE_DATA, cta: { ...BASE_DATA.cta, quoteRequired: true } }} token="tok-123" />).container;
    expect(absent.querySelector('[data-testid="doc-action-online"]').textContent).toBe('View estimate online');
    expect(absent.textContent).not.toContain('Accept & sign agreement');
  });

  it('offers no accept button where the customer cannot self-book', () => {
    const declined = { ...BASE_DATA, cta: { ...BASE_DATA.cta, terminalState: 'declined' } };
    const { container: d } = render(<EstimateProposalDocument data={declined} token="tok-123" />);
    expect(d.querySelector('[data-testid="doc-action-online"]')).toBeNull();
    expect(d.querySelector('[data-testid="doc-action-call"]')).not.toBeNull();
    const expired = { ...BASE_DATA, cta: { ...BASE_DATA.cta, terminalState: 'expired' } };
    const { container: e } = render(<EstimateProposalDocument data={expired} token="tok-123" />);
    expect(e.querySelector('[data-testid="doc-action-online"]')).toBeNull();
    expect(e.textContent).not.toContain('Price valid through');
    expect(e.textContent).toContain('This estimate has expired');
    expect(e.textContent).not.toContain('tap Accept');
    const review = { ...BASE_DATA, cta: { ...BASE_DATA.cta, reviewBeforeBooking: true } };
    const { container: r } = render(<EstimateProposalDocument data={review} token="tok-123" />);
    expect(r.querySelector('[data-testid="doc-action-online"]').textContent).toBe('View estimate online');
  });

  it('resolves residential terms from the line services — lawn never claims pest callbacks', () => {
    const lawn = {
      ...BASE_DATA,
      estimate: { ...BASE_DATA.estimate, category: 'RESIDENTIAL' },
      proposal: {
        ...BASE_DATA.proposal,
        enabled: false,
        synthesized: true,
        pestRecurringOnly: false,
        title: 'Service Proposal',
        buildings: [{
          name: '123 Palm Way',
          note: null,
          lineItems: [{
            description: 'Lawn Care Program',
            quantity: 1,
            unitPrice: 85,
            amount: 85,
            frequency: 'monthly',
            frequencyLabel: 'Monthly',
            taxable: false,
          }],
        }],
        totals: { annualRecurring: 1020, monthlyEquivalent: 85, oneTime: 0, totalTax: 0, firstYearTotal: 1020, hasTax: false, isMultiBuilding: false },
      },
      cta: { commercialProposal: false, commercialAutoPriced: false },
    };
    const { container } = render(<EstimateProposalDocument data={lawn} token="tok-123" />);
    const text = container.textContent;
    expect(text).not.toContain('Unlimited free callbacks');
    expect(text).toContain('Free between-visit service calls');
    // Lawn is a recurring residential plan: the rate-review disclosure prints.
    expect(text).toContain(`90-day money-back guarantee · ${RATE_REVIEW_TERMS_LINE}`);
  });

  // codex #5434 r1 P1: the server classifies rows by its own taxonomy
  // (an "Ornamental Care Program" is tree & shrub work there; "Weed
  // Control" and other lawn synonyms are its call too) that glassServiceSlug
  // cannot mirror, so the disclosure keys on the SERVER's projected decision
  // — never a client reclassification of the description.
  describe('rate-review disclosure follows the server decision, not a client description match', () => {
    const weedControl = (proposalOverrides = {}, estimateOverrides = {}, description = 'Weed Control') => ({
      ...BASE_DATA,
      estimate: { ...BASE_DATA.estimate, category: 'RESIDENTIAL', ...estimateOverrides },
      proposal: {
        ...BASE_DATA.proposal,
        enabled: false,
        synthesized: true,
        pestRecurringOnly: false,
        noGuaranteeClaims: false,
        title: 'Service Proposal',
        buildings: [{
          name: '123 Palm Way',
          note: null,
          lineItems: [{
            description,
            quantity: 1,
            unitPrice: 85,
            amount: 85,
            frequency: 'monthly',
            frequencyLabel: 'Monthly',
            taxable: false,
            termsScope: 'all',
          }],
        }],
        totals: { annualRecurring: 1020, monthlyEquivalent: 85, oneTime: 0, totalTax: 0, firstYearTotal: 1020, hasTax: false, isMultiBuilding: false },
        ...proposalOverrides,
      },
      cta: { commercialProposal: false, commercialAutoPriced: false },
    });

    it.each(['Weed Control', 'Ornamental Care Program'])('a "%s" recurring row the server decided carries the plan terms prints the disclosure', (description) => {
      const { container } = render(<EstimateProposalDocument data={weedControl({ rateReviewTermsEligible: true }, {}, description)} token="tok-123" />);
      expect(container.textContent).toContain(RATE_REVIEW_TERMS_LINE);
    });

    it('the server saying no (e.g. no recurring visit after normalization) wins even for a classifiable row', () => {
      const data = weedControl({ rateReviewTermsEligible: false });
      data.proposal.buildings[0].lineItems[0].description = 'Lawn Care Program';
      const { container } = render(<EstimateProposalDocument data={data} token="tok-123" />);
      expect(container.textContent).not.toContain(RATE_REVIEW_TERMS_LINE);
    });

    it('without the projected decision (dev harness payload), the stamped per-line termsScope decides', () => {
      const stamped = render(<EstimateProposalDocument data={weedControl()} token="tok-123" />);
      expect(stamped.container.textContent).toContain(RATE_REVIEW_TERMS_LINE);
      const satisfaction = weedControl();
      satisfaction.proposal.buildings[0].lineItems[0].termsScope = 'satisfaction';
      const { container } = render(<EstimateProposalDocument data={satisfaction} token="tok-123" />);
      expect(container.textContent).not.toContain(RATE_REVIEW_TERMS_LINE);
    });

    it('never beside authored terms, even when the server decision is true', () => {
      const { container } = render(<EstimateProposalDocument data={weedControl({ rateReviewTermsEligible: true, terms: 'Custom authored terms apply.' })} token="tok-123" />);
      expect(container.textContent).not.toContain(RATE_REVIEW_TERMS_LINE);
    });
  });

  it.each(['Termite Trenching', 'WDO Inspection', 'Unclassified Specialty Work'])('a neutral estimate with %s filters recurring terms while retaining scope and prices', (oneTimeLabel) => {
    const lines = [
      { description: 'Pest Control', quantity: 1, unitPrice: 55, amount: 55, frequency: 'monthly', frequencyLabel: 'Monthly', taxable: false },
      { description: oneTimeLabel, quantity: 1, unitPrice: 1200, amount: 1200, frequency: 'one_time', frequencyLabel: 'One-time', taxable: false },
    ];
    const termite = {
      ...BASE_DATA,
      estimate: { ...BASE_DATA.estimate, category: 'RESIDENTIAL', noGuaranteeClaims: true },
      proposal: {
        ...BASE_DATA.proposal,
        enabled: false,
        synthesized: true,
        pestRecurringOnly: false,
        title: 'Service Proposal',
        buildings: [{ name: '123 Palm Way', note: null, lineItems: lines }],
        totals: { annualRecurring: 660, monthlyEquivalent: 55, oneTime: 1200, totalTax: 0, firstYearTotal: 1860, hasTax: false, isMultiBuilding: false },
      },
      cta: { commercialProposal: false, commercialAutoPriced: false },
    };
    const PEST_TERMS = 'Cancel online anytime · Unlimited free callbacks · 90-day money-back guarantee';
    const { container } = render(<EstimateProposalDocument data={termite} token="tok-123" />);
    // The document-wide terms line drops to the neutral line: no guarantee.
    expect(container.textContent).not.toContain(PEST_TERMS);
    expect(container.textContent).not.toMatch(/Satisfaction guaranteed/);
    expect(container.textContent).toContain('Licensed & insured');
    expect(container.textContent).not.toMatch(/callbacks?|guarantee|warrant|money[- ]back|re[- ]?treat|no long.term contract|cancel anytime|cancel online/i);
    // No guarantee scope ⇒ no rate-review disclosure either (termite work).
    expect(container.textContent).not.toContain(RATE_REVIEW_TERMS_LINE);
    expect(container.textContent).toContain('Premium non-repellent + repellent solutions');
    expect(container.textContent).toContain('Pest Control');
    expect(container.textContent).toContain('$55.00');
    expect(container.textContent).toContain(oneTimeLabel);
    expect(container.textContent).toContain('$1,200.00');

    // Without the flag the same recurring plan keeps its normal terms and
    // inclusion guarantees.
    const { container: flagless } = render(<EstimateProposalDocument data={{ ...termite, estimate: { ...termite.estimate, noGuaranteeClaims: undefined } }} token="tok-123" />);
    expect(flagless.textContent).toContain(`${PEST_TERMS} · ${RATE_REVIEW_TERMS_LINE}`);
    expect(flagless.textContent).toMatch(/90-day money-back guarantee — if we can’t solve/);
  });

  it('uses the rendered-row policy for retained disabled termite itemization beside current pest pricing', () => {
    const retainedTermite = {
      ...BASE_DATA,
      estimate: {
        ...BASE_DATA.estimate,
        category: 'RESIDENTIAL',
        // The ordinary page classifies its current pest rows and keeps its
        // guarantee; document mode must use the different rows below.
        noGuaranteeClaims: false,
      },
      proposal: {
        ...BASE_DATA.proposal,
        enabled: false,
        synthesized: false,
        noGuaranteeClaims: true,
        pestRecurringOnly: false,
        title: 'Service Proposal',
        buildings: [{
          name: '123 Palm Way',
          note: 'Retained inspection scope',
          lineItems: [
            { description: 'Termite trenching', quantity: 1, unitPrice: 1200, amount: 1200, frequency: 'one_time', frequencyLabel: 'One-time', taxable: false },
          ],
        }],
        totals: { annualRecurring: 0, monthlyEquivalent: 0, oneTime: 1200, totalTax: 0, firstYearTotal: 1200, hasTax: false, isMultiBuilding: false },
      },
      cta: { commercialProposal: false, commercialAutoPriced: false },
    };

    const { container } = render(<EstimateProposalDocument data={retainedTermite} token="tok-123" />);
    const text = container.textContent;
    expect(text).toContain('Termite trenching');
    expect(text).toContain('$1,200.00');
    expect(text).toContain('Retained inspection scope');
    expect(text).toContain('Licensed & insured');
    expect(text).not.toMatch(/callbacks?|guarantee|warrant|money[- ]back|re[- ]?treat|no long.term contract|cancel anytime|cancel online/i);
  });

  it('keeps ordinary pest-document guarantees when its rendered rows classify as pest', () => {
    const pest = {
      ...BASE_DATA,
      estimate: { ...BASE_DATA.estimate, category: 'RESIDENTIAL', noGuaranteeClaims: false },
      proposal: {
        ...BASE_DATA.proposal,
        enabled: false,
        synthesized: true,
        noGuaranteeClaims: false,
        pestRecurringOnly: true,
        title: 'Service Proposal',
        buildings: [{
          name: '123 Palm Way',
          note: null,
          lineItems: [
            { description: 'Pest Control', quantity: 1, unitPrice: 55, amount: 55, frequency: 'monthly', frequencyLabel: 'Monthly', taxable: false },
          ],
        }],
        totals: { annualRecurring: 660, monthlyEquivalent: 55, oneTime: 0, totalTax: 0, firstYearTotal: 660, hasTax: false, isMultiBuilding: false },
      },
      cta: { commercialProposal: false, commercialAutoPriced: false },
    };

    const { container } = render(<EstimateProposalDocument data={pest} token="tok-123" />);
    expect(container.textContent).toContain('Pest Control');
    expect(container.textContent).toContain('$55.00');
    expect(container.textContent).toMatch(/90-day money-back guarantee — if we can’t solve/);
    expect(container.textContent).toContain('Cancel online anytime');
  });

  it('applies the same inclusion filter to a mosquito stack and preserves its neutral treatment scope', () => {
    const mosquito = {
      ...BASE_DATA,
      estimate: { ...BASE_DATA.estimate, category: 'RESIDENTIAL', noGuaranteeClaims: true },
      proposal: {
        ...BASE_DATA.proposal,
        enabled: false,
        synthesized: true,
        pestRecurringOnly: false,
        buildings: [{
          name: '123 Palm Way',
          note: null,
          lineItems: [
            { description: 'Mosquito Control', quantity: 1, unitPrice: 65, amount: 65, frequency: 'monthly', frequencyLabel: 'Monthly', taxable: false },
            { description: 'WDO Inspection', quantity: 1, unitPrice: 175, amount: 175, frequency: 'one_time', frequencyLabel: 'One-time', taxable: false },
          ],
        }],
        totals: { annualRecurring: 780, monthlyEquivalent: 65, oneTime: 175, totalTax: 0, firstYearTotal: 955, hasTax: false, isMultiBuilding: false },
      },
      cta: { commercialProposal: false, commercialAutoPriced: false },
    };
    const { container } = render(<EstimateProposalDocument data={mosquito} token="tok-123" />);
    expect(container.textContent).not.toMatch(/callbacks?|guarantee|warrant|money[- ]back|re[- ]?treat|no long.term contract|cancel anytime|cancel online/i);
    expect(container.textContent).toContain('Barrier treatment where mosquitoes actually rest');
    expect(container.textContent).toContain('Weather-aware timing');
    expect(container.textContent).toContain('Mosquito Control');
    expect(container.textContent).toContain('$65.00');

    const { container: control } = render(<EstimateProposalDocument data={{
      ...mosquito,
      estimate: { ...mosquito.estimate, noGuaranteeClaims: undefined },
    }} token="tok-123" />);
    expect(control.textContent).toMatch(/90-day money-back guarantee — if we can’t solve/);
  });

  it('authored terms govern — inclusions and plan-terms claims stay out beside them', () => {
    const authoredTerms = {
      ...BASE_DATA,
      proposal: {
        ...BASE_DATA.proposal,
        terms: '12-month service commitment. Cancellation requires 30 days written notice.',
      },
    };
    const { container } = render(<EstimateProposalDocument data={authoredTerms} token="tok-123" />);
    const text = container.textContent;
    expect(text).toContain('12-month service commitment');
    expect(text).not.toContain('What your commercial pest service includes');
    expect(text).not.toMatch(/No long-term contract|cancel online|no cancellation fee/i);
  });

  it('keeps non-pest commercial proposals terms-neutral with no pest inclusions', () => {
    const termite = {
      ...BASE_DATA,
      proposal: {
        ...BASE_DATA.proposal,
        pestRecurringOnly: false,
        buildings: [{
          name: '600 Sample Plaza Dr',
          note: null,
          lineItems: [{
            description: 'Termite bait station monitoring',
            quantity: 1,
            unitPrice: 200,
            amount: 200,
            frequency: 'quarterly',
            frequencyLabel: 'Quarterly',
            taxable: false,
          }],
        }],
      },
    };
    const { container } = render(<EstimateProposalDocument data={termite} token="tok-123" />);
    const text = container.textContent;
    expect(text).toContain('Termite bait station monitoring');
    expect(text).not.toContain('What your commercial pest service includes');
    expect(text).not.toMatch(/No long-term contract|cancel online|no cancellation fee/i);
    expect(text).toContain('Licensed & insured · Satisfaction guaranteed');
  });

  it('renders the structured agreement sections when authored (slice 1A-i)', () => {
    const { container } = render(<EstimateProposalDocument data={{
      ...BASE_DATA,
      proposal: {
        ...BASE_DATA.proposal,
        propertyScope: { items: [{ label: 'Units', value: '4 residential units' }] },
        correctiveWork: [{ label: 'German roach cleanout', amount: 450, taxable: true, includes: ['Both kitchens'] }],
        customerResponsibilities: ['Provide unit access with 24-hour tenant notice'],
        commercialTerms: {
          validDays: 30, paymentTerms: 'net30', initialTermMonths: 12,
          renewal: null, priceAdjustment: null, cancellation: '30-day written notice', accessRequirements: null,
        },
      },
    }} token="tok-123" />);
    const text = container.textContent;
    expect(text).toContain('Property scope');
    expect(text).toContain('4 residential units');
    expect(text).toContain('Corrective work (one-time)');
    expect(text).toContain('$450.00 *');
    expect(text).toContain('Both kitchens');
    expect(text).toContain('Customer responsibilities');
    expect(text).toContain('Service terms');
    // validDays never renders — expires_at ("Valid through") is the only
    // validity date any surface may print (codex 1A-i r1).
    expect(text).not.toContain('30 days from issue');
    expect(text).toContain('Net-30');
    expect(text).toContain('12 months');
    // Structured terms are authored terms: the canned commercial inclusions
    // stack (with its no-long-term-contract claim beside a 12-month initial
    // term) must not render.
    expect(text).not.toContain('What your commercial pest service includes');
    expect(text).not.toMatch(/No long-term contract|cancel online|no cancellation fee/i);
    // Neutral terms line still present.
    expect(text).toContain('Licensed & insured · Satisfaction guaranteed');
  });

  it('demotes free-text terms to Additional terms beside structured terms and keeps them inline otherwise', () => {
    const structured = render(<EstimateProposalDocument data={{
      ...BASE_DATA,
      proposal: {
        ...BASE_DATA.proposal,
        terms: 'Interior visits billed per visit.',
        commercialTerms: {
          validDays: null, paymentTerms: null, initialTermMonths: null,
          renewal: null, priceAdjustment: null, cancellation: '30-day written notice', accessRequirements: null,
        },
      },
    }} token="tok-123" />);
    expect(structured.container.textContent).toContain('Additional terms');
    expect(structured.container.textContent).toContain('Interior visits billed per visit.');
    const legacy = render(<EstimateProposalDocument data={{
      ...BASE_DATA,
      proposal: { ...BASE_DATA.proposal, terms: 'Interior visits billed per visit.' },
    }} token="tok-123" />);
    expect(legacy.container.textContent).not.toContain('Additional terms');
    expect(legacy.container.textContent).toContain('Interior visits billed per visit.');
  });

  it('renders a legacy proposal with no structured keys without any new section headings', () => {
    const { container } = render(<EstimateProposalDocument data={BASE_DATA} token="tok-123" />);
    const text = container.textContent;
    expect(text).not.toContain('Property scope');
    expect(text).not.toContain('Corrective work');
    expect(text).not.toContain('Customer responsibilities');
    expect(text).not.toContain('Service terms');
  });

  it('renders programs-mode documents: program section, Investment header, stack suppression (slice 1A-ii)', () => {
    const { container } = render(<EstimateProposalDocument data={{
      ...BASE_DATA,
      proposal: {
        ...BASE_DATA.proposal,
        buildings: [],
        programs: [{
          service: 'pest',
          label: 'Quarterly pest program',
          frequencyPerYear: 4,
          pricePerApplication: 120,
          annual: 480,
          taxable: false,
          inclusions: ['4 scheduled applications per year'],
          exclusions: ['Termite treatment — separate program'],
          buildings: [{ name: 'Tower A' }],
        }],
      },
    }} token="tok-123" />);
    const text = container.textContent;
    expect(text).toContain('Service programs');
    expect(text).toContain('Quarterly pest program');
    expect(text).toContain('4 applications per year');
    expect(text).toContain('per application');
    expect(text).toContain('Covers: Tower A');
    expect(text).toContain('Investment');
    // Programs carry authored inclusions — canned stacks stay out.
    expect(text).not.toContain('What your commercial pest service includes');
  });

  it('keeps a plain Total for one-time-only documents', () => {
    const oneTime = {
      ...BASE_DATA,
      estimate: { ...BASE_DATA.estimate, category: 'RESIDENTIAL', isOneTimeOnly: true },
      proposal: {
        ...BASE_DATA.proposal,
        enabled: false,
        synthesized: true,
        title: 'Service Proposal',
        buildings: [{
          name: '123 Palm Way',
          note: null,
          lineItems: [{
            description: 'Pre-Slab Termiticide Treatment',
            quantity: 1,
            unitPrice: 1850,
            amount: 1850,
            frequency: 'one_time',
            frequencyLabel: 'One-time',
            taxable: false,
          }],
        }],
        totals: { annualRecurring: 0, monthlyEquivalent: 0, oneTime: 1850, totalTax: 0, firstYearTotal: 1850, hasTax: false, isMultiBuilding: false },
      },
      cta: { commercialProposal: false, commercialAutoPriced: false },
    };
    const { container } = render(<EstimateProposalDocument data={oneTime} token="tok-123" />);
    const text = container.textContent;
    expect(text).toContain('One-time services');
    // A single real charge keeps its total — labeled Total, never First-year.
    expect(text).toContain('Total');
    expect(text).not.toContain('First-year total');
    // No recurring line ⇒ no rate to review ⇒ no rate-review disclosure.
    expect(text).not.toContain(RATE_REVIEW_TERMS_LINE);
  });

  it('identifies taxable lines like the pdfkit document — marker, rate, disclosure (codex #3281 r3)', () => {
    const mixed = {
      ...BASE_DATA,
      proposal: {
        ...BASE_DATA.proposal,
        buildings: [{
          name: '600 Sample Plaza Dr',
          note: null,
          lineItems: [
            {
              description: 'Recurring service plan',
              quantity: 1,
              unitPrice: 120,
              amount: 120,
              frequency: 'quarterly',
              frequencyLabel: 'Quarterly',
              taxable: true,
            },
            {
              description: 'Grounds maintenance',
              quantity: 1,
              unitPrice: 200,
              amount: 200,
              frequency: 'quarterly',
              frequencyLabel: 'Quarterly',
              taxable: false,
            },
          ],
        }],
        totals: {
          annualRecurring: 1280.00,
          monthlyEquivalent: 106.67,
          oneTime: 0,
          taxRate: 0.07,
          totalTax: 33.60,
          firstYearTotal: 1313.60,
          hasTax: true,
          isMultiBuilding: false,
        },
      },
    };
    const { container } = render(<EstimateProposalDocument data={mixed} token="tok-123" />);
    const text = container.textContent;
    // The taxed amount carries the marker; the exempt one doesn't.
    expect(text).toContain('$120.00 *');
    expect(text).toContain('$200.00 quarterly');
    expect(text).not.toContain('$200.00 *');
    // The tax total states its rate, and the marker is explained.
    expect(text).toContain('Sales tax (7.00%)');
    expect(text).toContain('* Taxable line.');
  });

  it('omits estimator pricing intelligence on authored proposals (codex #3281 r4)', () => {
    // BASE_DATA is an authored proposal with estimator intelligence attached —
    // the operator entered these lines/prices, so the satellite-measurement
    // story must not claim to have built them.
    const authored = render(<EstimateProposalDocument data={BASE_DATA} token="tok-123" />);
    expect(authored.container.textContent).not.toContain('How your price was built');
    // A synthesized (engine-priced) document keeps the section — there the
    // methodology claim is true.
    const synthesized = {
      ...BASE_DATA,
      proposal: { ...BASE_DATA.proposal, enabled: false, synthesized: true },
    };
    const engine = render(<EstimateProposalDocument data={synthesized} token="tok-123" />);
    expect(engine.container.textContent).toContain('How your price was built');
  });

  it('explains the taxable marker even when totals omit the rate', () => {
    // BASE_DATA's totals carry hasTax without taxRate — the label stays
    // plain and the disclosure still renders beside the marked line.
    const { container } = render(<EstimateProposalDocument data={BASE_DATA} token="tok-123" />);
    const text = container.textContent;
    expect(text).toContain('$120.00 *');
    expect(text).toContain('* Taxable line.');
    expect(text).not.toContain('(NaN');
  });
});

// codex #6343 r5: the document follows the server's acceptance contract
// (data.estimate.acceptance.mode), using EstimateViewPage's own wording, and
// never advertises an online action the page does not offer.
describe('acceptance mode', () => {
  const RESIDENTIAL = {
    ...BASE_DATA,
    estimate: { ...BASE_DATA.estimate, category: 'RESIDENTIAL' },
    proposal: {
      ...BASE_DATA.proposal,
      enabled: false,
      synthesized: true,
      title: 'Service Proposal',
      buildings: [{ name: '123 Palm Way', note: null, lineItems: [{ description: 'Quarterly Pest Control', quantity: 1, unitPrice: 150, amount: 150, frequency: 'quarterly', frequencyLabel: 'Quarterly', taxable: false }] }],
      totals: { annualRecurring: 600, monthlyEquivalent: 50, oneTime: 0, totalTax: 0, firstYearTotal: 600, hasTax: false, isMultiBuilding: false },
    },
    cta: { commercialProposal: false, commercialAutoPriced: false },
  };
  const withMode = (acceptance, cta = {}) => ({
    ...RESIDENTIAL,
    estimate: { ...RESIDENTIAL.estimate, ...(acceptance === undefined ? {} : { acceptance }) },
    cta: { ...RESIDENTIAL.cta, ...cta },
  });
  const view = (data) => {
    const { container } = render(<EstimateProposalDocument data={data} token="tok-123" />);
    return {
      container,
      text: container.textContent,
      button: container.querySelector('[data-testid="doc-action-online"]'),
      nextSteps: [...container.querySelectorAll('p')].find((p) => /go ahead|Call .*renewal|Our team will confirm/.test(p.textContent)),
    };
  };

  it('standard (or no contract at all): Accept & pick a start date, with the start-date promise', () => {
    for (const acceptance of [undefined, { mode: 'standard_slot_pick', ctaLabel: 'Pick appointment' }]) {
      const v = view(withMode(acceptance));
      expect(v.button.textContent).toBe('Accept & pick a start date');
      expect(v.nextSteps.textContent).toContain('tap Accept & pick a start date above');
      expect(v.nextSteps.textContent).toContain('pick a start date with you');
    }
  });

  it('existing_appointment: Confirm appointment, and no start-date promise', () => {
    const v = view(withMode({ mode: 'existing_appointment', ctaLabel: 'Confirm invoice option' }));
    expect(v.button.textContent).toBe('Confirm appointment');
    expect(v.text).not.toContain('Accept & pick a start date');
    expect(v.nextSteps.textContent).toContain('tap Confirm appointment above');
    expect(v.nextSteps.textContent).toContain('your appointment stays as scheduled');
    expect(v.nextSteps.textContent).not.toMatch(/start date/);
  });

  it('invoice_only: Accept + send invoice, no appointment and no start-date promise', () => {
    const v = view(withMode({ mode: 'invoice_only', ctaLabel: 'Accept estimate' }));
    expect(v.button.textContent).toBe('Accept + send invoice');
    expect(v.nextSteps.textContent).toContain('tap Accept + send invoice above');
    expect(v.nextSteps.textContent).toContain('no appointment is needed');
    expect(v.nextSteps.textContent).toContain('send your invoice by text and email');
    expect(v.nextSteps.textContent).not.toMatch(/start date/);
  });

  it('commercial_site_confirmation: Approve estimate, and the team schedules after approval', () => {
    const v = view(withMode({ mode: 'commercial_site_confirmation', ctaLabel: 'Approve estimate' }));
    expect(v.button.textContent).toBe('Approve estimate');
    expect(v.nextSteps.textContent).toContain('tap Approve estimate above');
    expect(v.nextSteps.textContent).toContain('a Waves team member reaches out to schedule your service');
    expect(v.nextSteps.textContent).toContain('confirms the exact price on a quick site visit');
    expect(v.nextSteps.textContent).not.toMatch(/pick a start date/);
  });

  it('multi_hour_office_schedule: Approve estimate, and office calls to schedule a dedicated block', () => {
    const v = view(withMode({ mode: 'multi_hour_office_schedule', ctaLabel: 'Approve estimate', estimatedMinutes: 210 }));
    expect(v.button.textContent).toBe('Approve estimate');
    expect(v.nextSteps.textContent).toContain('tap Approve estimate above');
    expect(v.nextSteps.textContent).toContain('call to schedule a dedicated time block');
    expect(v.nextSteps.textContent).not.toMatch(/pick a start date/);
  });

  it('contact_office: no online button, call and email only, in the page\'s wording', () => {
    const v = view(withMode({ mode: 'contact_office', ctaLabel: 'Call Waves' }));
    expect(v.button).toBeNull();
    expect(v.container.querySelector('[data-testid="doc-action-call"]')).not.toBeNull();
    expect(v.container.querySelector('[data-testid="doc-action-email"]')).not.toBeNull();
    expect(v.text).not.toContain('Accept');
    expect(v.text).not.toContain('tap ');
    expect(v.nextSteps.textContent).toContain('to finish this renewal');
    expect(v.nextSteps.textContent).toContain('no appointment is needed');
    expect(v.nextSteps.textContent).toContain('set up your invoice and activate your coverage');
  });

  it.each(['quote_required', 'inspection_request', 'some_future_mode'])('%s: no online accept either (never advertise what the page does not offer)', (mode) => {
    const v = view(withMode({ mode, ctaLabel: 'Call Waves' }));
    expect(v.button).toBeNull();
    expect(v.text).not.toContain('Accept & pick a start date');
    expect(v.nextSteps.textContent).toContain('Our team will confirm the final details');
  });

  it('terminal states and review/quote gating still outrank the mode', () => {
    const accepted = view(withMode({ mode: 'invoice_only' }, { terminalState: 'accepted' }));
    expect(accepted.button.textContent).toBe('View your estimate');
    expect(accepted.text).toContain('has been approved');
    const expired = view(withMode({ mode: 'existing_appointment' }, { terminalState: 'expired' }));
    expect(expired.button).toBeNull();
    const review = view(withMode({ mode: 'invoice_only' }, { reviewBeforeBooking: true }));
    expect(review.button.textContent).toBe('View estimate online');
  });

  // The accepted-estimate record uses data.acceptance (the recorded terms),
  // a different object from estimate.acceptance (the contract): do not confuse them.
  it('reads the contract from estimate.acceptance, not from the accepted-terms record', () => {
    const v = view({ ...withMode(undefined), acceptance: { mode: 'contact_office' } });
    expect(v.button.textContent).toBe('Accept & pick a start date');
  });
});

describe('accepted wording follows the acceptance mode (codex #6343 r7)', () => {
  const accepted = (acceptance) => {
    const data = {
      ...BASE_DATA,
      estimate: { ...BASE_DATA.estimate, ...(acceptance ? { acceptance } : {}) },
      proposal: { ...BASE_DATA.proposal, enabled: false, synthesized: true },
      cta: { terminalState: 'accepted' },
    };
    const { container } = render(<EstimateProposalDocument data={data} token="tok-123" />);
    const next = [...container.querySelectorAll('p')].find((p) => /has been approved/.test(p.textContent));
    return { button: container.querySelector('[data-testid="doc-action-online"]').textContent, next: next.textContent, text: container.textContent };
  };

  it.each([undefined, { mode: 'standard_slot_pick' }, { mode: 'existing_appointment' }])('%j keeps the visit-details wording', (acceptance) => {
    const v = accepted(acceptance);
    expect(v.button).toBe('See your visit details');
    expect(v.next).toContain('has your visit details');
  });

  it.each(['invoice_only', 'contact_office', 'commercial_site_confirmation', 'multi_hour_office_schedule', 'quote_required', 'some_future_mode'])('%s: acceptance-neutral wording, no visit promise', (mode) => {
    const v = accepted({ mode });
    expect(v.button).toBe('View your estimate');
    expect(v.next).toContain('This estimate has been approved.');
    expect(v.next).toContain('has the details.');
    expect(v.next).toContain('Questions? Call');
    expect(v.text).not.toMatch(/visit details/);
  });
});

describe('Next steps text size', () => {
  const sizes = (data) => {
    const { container } = render(<EstimateProposalDocument data={data} token="tok-123" />);
    const header = [...container.querySelectorAll('div')].find((d) => d.textContent === 'Next steps');
    const paragraphs = [...header.parentElement.querySelectorAll('p')];
    return paragraphs.map((p) => p.style.fontSize);
  };
  const open = { ...BASE_DATA, cta: { commercialProposal: false }, proposal: { ...BASE_DATA.proposal, enabled: false } };

  it('every Next steps paragraph is 14px in every branch, including the valid-through and expired lines', () => {
    const branches = [
      open,
      { ...open, cta: { terminalState: 'accepted' } },
      { ...open, cta: { terminalState: 'declined' } },
      { ...open, cta: { terminalState: 'expired' } },
      BASE_DATA, // authored proposal
      { ...open, cta: { quoteRequired: true } },
      { ...open, estimate: { ...open.estimate, acceptance: { mode: 'contact_office' } } },
      { ...open, estimate: { ...open.estimate, acceptance: { mode: 'invoice_only' } } },
    ];
    for (const data of branches) {
      const found = sizes(data);
      expect(found.length).toBeGreaterThan(0);
      expect(found.every((size) => size === '14px')).toBe(true);
    }
    // The open branch carries the valid-through line as a second paragraph.
    expect(sizes(open)).toHaveLength(2);
  });
});

// Monthly average (owner 2026-10-20): "$X a month" under each
// per-application line, one plan line for two or more services. The server ships
// proposal.monthlyAverage only for a reconciling plan, so an
// absent key is the document without an average.
describe('EstimateProposalDocument — monthly average beside per-application prices', () => {
  const perAppLine = (description, unitPrice, visitsPerYear) => ({
    description, quantity: 1, unitPrice, amount: unitPrice, frequency: 'per_application',
    frequencyLabel: 'Per application', visitsPerYear, taxable: false,
  });
  const docData = ({ lines, monthlyAverage, oneTime = 0 }) => ({
    ...BASE_DATA,
    estimate: { ...BASE_DATA.estimate, category: 'RESIDENTIAL' },
    proposal: {
      ...BASE_DATA.proposal,
      enabled: false,
      synthesized: true,
      title: 'Service Proposal',
      buildings: [{
        name: '123 Palm Way',
        note: null,
        lineItems: [
          ...lines,
          ...(oneTime ? [{ description: 'WaveGuard setup', quantity: 1, unitPrice: oneTime, amount: oneTime, frequency: 'one_time', frequencyLabel: 'One-time', taxable: false }] : []),
        ],
      }],
      totals: { annualRecurring: 0, monthlyEquivalent: 0, oneTime, totalTax: 0, firstYearTotal: oneTime, hasTax: false, isMultiBuilding: false },
      ...(monthlyAverage ? { monthlyAverage } : {}),
    },
    cta: { commercialProposal: false, commercialAutoPriced: false },
  });
  const single = { lines: [perAppLine('Pest Control — 4 applications/yr', 94, 4)], monthlyAverage: { planMonthly: 31.33, credit: null, bundleDiscountPct: 0, oneTime: null } };
  const bundle = {
    lines: [perAppLine('Lawn Care — 9 applications/yr', 56.4, 9), perAppLine('Pest Control — 4 applications/yr', 90, 4)],
    monthlyAverage: { planMonthly: 72.3, credit: null, bundleDiscountPct: 0.1, oneTime: { amount: 99, setup: true } },
    oneTime: 99,
  };
  const render1 = (data) => render(<EstimateProposalDocument data={data} token="tok-123" />).container.textContent;

  it('single service: the average sits under the line, the context line prints once, no plan line', () => {
    const { container } = render(<EstimateProposalDocument data={docData(single)} token="tok-123" />);
    const text = container.textContent;
    expect(text).toContain('Pest Control — 4 applications/yr');
    expect(text).toContain('$94.00');
    expect(text).toContain('$31.33 a month');
    expect(text.match(/Averaged over the year\. You pay after each application\./g)).toHaveLength(1);
    expect(text).not.toContain('Your plan averages');
  });

  it('multi service: per-service lines add up to the plan line, which is the stored monthly total', () => {
    const { container } = render(<EstimateProposalDocument data={docData(bundle)} token="tok-123" />);
    const text = container.textContent;
    const perLine = [...container.querySelectorAll('[data-monthly-average-line]')].map((el) => el.textContent);
    expect(perLine).toEqual(['$42.30 a month', '$30.00 a month']);
    expect(text).toContain('Your plan averages (10% bundle savings included)');
    expect(container.querySelector('[data-monthly-average-plan]').textContent).toContain('$72.30 a month');
    const cents = (s) => Math.round(parseFloat(s.match(/\$([\d.,]+)/)[1].replace(/,/g, '')) * 100);
    expect(perLine.reduce((sum, s) => sum + cents(s), 0)).toBe(7230);
    // One-time charges stay out of the average and are said so; the combined
    // roll-ups stay suppressed (AGENTS.md price copy).
    expect(text).toContain('One-time charges are not in the average.');
    expect(text).not.toContain('Recurring service (per year)');
    expect(text).not.toContain('/mo');
  });

  it('rounding remainder: lines that do not divide evenly still sum to the plan to the cent', () => {
    const data = docData({
      lines: [
        perAppLine('Lawn Care — 9 applications/yr', 47.33, 9),
        perAppLine('Pest Control — 4 applications/yr', 33.17, 4),
        perAppLine('Tree & Shrub — 9 applications/yr', 58.37, 9),
      ],
      monthlyAverage: { planMonthly: 90.33, credit: null, bundleDiscountPct: 0.15, oneTime: null },
    });
    const { container } = render(<EstimateProposalDocument data={data} token="tok-123" />);
    const perLine = [...container.querySelectorAll('[data-monthly-average-line]')].map((el) => el.textContent);
    expect(perLine).toEqual(['$35.50 a month', '$11.06 a month', '$43.77 a month']);
    expect(container.querySelector('[data-monthly-average-plan]').textContent).toContain('$90.33 a month');
  });

  it('a plan credit prints as its own negative line', () => {
    const data = docData({
      lines: bundle.lines,
      monthlyAverage: { planMonthly: 62.3, credit: { label: 'Referral Credit', monthly: 10 }, bundleDiscountPct: 0.1, oneTime: null },
    });
    const text = render1(data);
    expect(text).toContain('Referral Credit');
    expect(text).toContain('−$10.00 a month');
    expect(text).toContain('$62.30 a month');
  });

  it('single service with a plan credit: the credit and plan lines make the arithmetic visible', () => {
    const data = docData({
      lines: single.lines,
      monthlyAverage: { planMonthly: 21.33, credit: { label: 'Referral Credit', monthly: 10 }, bundleDiscountPct: 0, oneTime: null },
    });
    const { container } = render(<EstimateProposalDocument data={data} token="tok-123" />);
    const text = container.textContent;
    expect(container.querySelector('[data-monthly-average-line]').textContent).toBe('$31.33 a month');
    expect(text).toContain('−$10.00 a month');
    expect(container.querySelector('[data-monthly-average-plan]').textContent).toContain('$21.33 a month');
  });

  it('no monthlyAverage from the server: the document is exactly as before', () => {
    for (const fixture of [{ ...single, monthlyAverage: null }, { ...bundle, monthlyAverage: null }]) {
      const text = render1(docData(fixture));
      expect(text).not.toMatch(/a month|Averaged over the year|Your plan averages/);
    }
  });

  it('withholds the average when the inputs do not reconcile to the lines', () => {
    const text = render1(docData({ ...single, monthlyAverage: { planMonthly: 99, credit: null, bundleDiscountPct: 0, oneTime: null } }));
    expect(text).not.toMatch(/a month|Averaged over the year/);
  });

  it('a commercial proposal never carries it', () => {
    const data = docData(single);
    const text = render1({ ...data, proposal: { ...data.proposal, enabled: true }, cta: { commercialProposal: true } });
    expect(text).not.toMatch(/Averaged over the year/);
  });

  // Application months (owner 2026-10-22): the page's "What you pay" rows in the PDF.
  describe('application months', () => {
    const pestMosquito = {
      lines: [perAppLine('Pest Control — 4 applications/yr', 115.2, 4), perAppLine('Mosquito — 12 applications/yr', 74.7, 12)],
      monthlyAverage: { planMonthly: 113.1, credit: null, bundleDiscountPct: 0.1, oneTime: null },
    };

    it('prints the two month rows, then the plan average, and no per-service monthly slice', () => {
      const { container } = render(<EstimateProposalDocument data={docData(pestMosquito)} token="tok-123" />);
      const applied = container.querySelector('[data-application-months-applied]');
      const other = container.querySelector('[data-application-months-other]');
      expect(applied.textContent).toBe('Months with Pest Control (4 a year)Pest Control + Mosquito$189.90');
      expect(other.textContent).toBe('Other months (8 a year)Mosquito only$74.70');
      expect(container.textContent).toContain('What you pay');
      expect(container.querySelector('[data-monthly-average-plan]').textContent).toContain('$113.10 a month');
      expect(container.textContent).toContain('Your plan averages (10% bundle savings included)');
      expect(container.querySelectorAll('[data-monthly-average-line]')).toHaveLength(0);
      expect(container.textContent).not.toContain('/mo');
      expect(container.textContent).not.toContain('applications/yr (');
    });

    it('a plan the breakdown does not cover keeps the monthly-average document, with no month rows', () => {
      for (const fixture of [single, bundle]) {
        expect(render(<EstimateProposalDocument data={docData(fixture)} token="tok-123" />).container.innerHTML)
          .not.toContain('data-application-months');
      }
    });

    it('no monthly average inputs from the server shows nothing', () => {
      const text = render1(docData({ ...pestMosquito, monthlyAverage: null }));
      expect(text).not.toMatch(/What you pay|a month|Averaged over the year/);
    });

    it('a plan credit has no fixed month: the document keeps the credit lines and no month rows', () => {
      const data = docData({ ...pestMosquito, monthlyAverage: { planMonthly: 108.1, credit: { label: 'Referral Credit', monthly: 5 }, bundleDiscountPct: 0.1, oneTime: null } });
      const { container } = render(<EstimateProposalDocument data={data} token="tok-123" />);
      expect(container.querySelector('[data-application-months]')).toBeNull();
    });
  });

  describe('Proposed misting layout (GATE_MISTING_LAYOUT_DESIGNER)', () => {
    const layout = {
      imageUrl: 'https://files.example/layout.png?sig=abc',
      address: '600 Sample Plaza Dr',
      counts: { nozzles: 12, eave: 8, fence: 4, risers: 3, linearFt: 118.6, zones: 2, pump: true },
    };

    it('prints the sketch, the counts and the concept note when the server sends a saved layout', () => {
      const { container } = render(<EstimateProposalDocument data={{ ...BASE_DATA, mistingLayout: layout }} token="tok-123" />);
      const section = container.querySelector('[data-testid="doc-misting-layout"]');
      expect(section).toBeTruthy();
      expect(section.textContent).toContain('Proposed misting layout');
      expect(section.textContent).toContain('Nozzles: 12 (eave 8, fence 4)');
      expect(section.textContent).toContain('Risers: 3');
      expect(section.textContent).toContain('Pump: placed');
      expect(section.textContent).toContain('Concept layout — final placement at the design visit and install.');
      expect(section.querySelector('img').getAttribute('src')).toBe(layout.imageUrl);
      expect(window.__WAVES_PDF_IMAGE_FAILURES).toBe(0);
    });

    it('holds the plain picture in the estimate template\'s card, with a legend in text beside the counts', () => {
      const { container } = render(<EstimateProposalDocument data={{ ...BASE_DATA, mistingLayout: layout }} token="tok-123" />);
      const section = container.querySelector('[data-testid="doc-misting-layout"]');
      // The estimate card (tan, bordered, shadowed) around the section, and the white inner box around the picture.
      expect(section.style.background).toBe('rgb(242, 238, 224)'); // ESTIMATE_CARD_BG
      expect(section.style.boxShadow).not.toBe('');
      expect(section.querySelector('img').parentElement.style.background).toBe('rgb(255, 255, 255)');
      // The legend explains the marks in HTML, not baked into the picture.
      const legend = section.querySelector('[data-testid="doc-misting-legend"]');
      expect([...legend.querySelectorAll('li')].map((li) => li.textContent)).toEqual(MISTING_LEGEND_KEYS.map((k) => k.label));
      expect(legend.textContent).toContain('Near water or in a no-mist zone');
      expect(legend.textContent).toContain('Arrow = spray direction');
    });

    describe('in the satellite photo\'s place', () => {
      // A residential estimate (not an authored commercial proposal), which is what carries the "How your price was built" block.
      const residential = docData(single);
      const withSatellite = { ...residential, estimate: { ...residential.estimate, satelliteUrl: 'https://files.example/sat.png' } };
      const satImg = (container) => container.querySelector('img[alt^="Satellite view"]');

      it('without a layout the satellite photo prints as always, and a failed one counts', () => {
        const { container } = render(<EstimateProposalDocument data={withSatellite} token="tok-123" />);
        expect(satImg(container)).toBeTruthy();
        expect(container.querySelector('[data-testid="doc-misting-layout"]')).toBeNull();
        fireEvent.error(satImg(container));
        expect(window.__WAVES_PDF_IMAGE_FAILURES).toBe(1);
      });

      it('with a layout the card takes the photo\'s position and the satellite photo is not shown', () => {
        const without = render(<EstimateProposalDocument data={withSatellite} token="tok-123" />).container;
        const photo = satImg(without);
        const slot = photo.parentElement; // the "How your price was built" block holds the photo
        const textBefore = [...slot.children].map((el) => el.tagName);
        cleanup();

        const { container } = render(<EstimateProposalDocument data={{ ...withSatellite, mistingLayout: layout }} token="tok-123" />);
        expect(satImg(container)).toBeNull();
        expect(container.innerHTML).not.toContain('files.example/sat.png');
        const card = container.querySelector('[data-testid="doc-misting-layout"]');
        expect(card).toBeTruthy();
        // Same place: the last thing in the same block, after its heading, body and metrics.
        expect(card.parentElement.textContent).toContain('How your price was built');
        expect(card.parentElement.lastElementChild).toBe(card);
        expect([...card.parentElement.children].slice(0, -1).map((el) => el.tagName)).toEqual(textBefore.slice(0, -1));
        // It is printed once.
        expect(container.querySelectorAll('[data-testid="doc-misting-layout"]')).toHaveLength(1);
      });

      it('counts only the layout image: a failed layout counts one, a satellite photo that was never shown counts none', () => {
        const { container } = render(<EstimateProposalDocument data={{ ...withSatellite, mistingLayout: layout }} token="tok-123" />);
        expect(window.__WAVES_PDF_IMAGE_FAILURES).toBe(0);
        fireEvent.error(container.querySelector('[data-testid="doc-misting-layout"] img'));
        expect(window.__WAVES_PDF_IMAGE_FAILURES).toBe(1);
        expect(container.querySelector('[data-testid="doc-misting-layout"]')).toBeNull();
        expect(satImg(container)).toBeNull(); // a dropped layout does not bring the photo back
      });

      it('still prints the layout, once, when there is no price block to hold it', () => {
        const noBlock = { ...withSatellite, estimate: { ...withSatellite.estimate, intelligence: null }, mistingLayout: layout };
        const { container } = render(<EstimateProposalDocument data={noBlock} token="tok-123" />);
        expect(container.querySelectorAll('[data-testid="doc-misting-layout"]')).toHaveLength(1);
        expect(satImg(container)).toBeNull();
        expect(container.textContent).not.toContain('How your price was built');
      });
    });

    it('adds the pump notice under the counts when the load (nozzles plus risers) is over what one pump runs, and not before', () => {
      const text = (counts) => {
        const { container } = render(<EstimateProposalDocument data={{ ...BASE_DATA, mistingLayout: { ...layout, counts: { ...layout.counts, ...counts } } }} token="tok-123" />);
        const el = container.querySelector('[data-testid="doc-misting-pump-notice"]');
        cleanup();
        return el ? { text: el.textContent, color: el.style.color } : null;
      };
      expect(text({ nozzles: 50, risers: 10 })).toBeNull(); // 60 exactly: the pump runs it
      expect(text({ nozzles: 50, risers: 11 })).toEqual({ text: 'Over 60 nozzles: needs a Pynamite Zone Kit (up to 120)', color: 'rgb(146, 64, 14)' });
      expect(text({ nozzles: 100, risers: 20 })).toMatchObject({ text: 'Over 60 nozzles: needs a Pynamite Zone Kit (up to 120)' });
      expect(text({ nozzles: 100, risers: 21 })).toEqual({ text: 'Over 120 nozzles: needs a second system', color: 'rgb(185, 28, 28)' });
    });

    it('shows the pump as its cabinet and a bed line in the legend, and no blue square', () => {
      const { container } = render(<EstimateProposalDocument data={{ ...BASE_DATA, mistingLayout: layout }} token="tok-123" />);
      const legend = container.querySelector('[data-testid="doc-misting-legend"]');
      expect(legend.textContent).toContain('Pump (cabinet)');
      expect(legend.textContent).toContain('Bed line (risers about every 10 ft)');
      expect(legend.innerHTML).not.toContain('#1d4ed8');
      expect(legend.innerHTML.toLowerCase()).toContain('rgb(216, 197, 155)'); // the cabinet's tan
    });

    it('adds no section and no text when the key is absent, so the document is unchanged', () => {
      const without = render(<EstimateProposalDocument data={BASE_DATA} token="tok-123" />).container.innerHTML;
      expect(without).not.toContain('doc-misting-layout');
      expect(without).not.toContain('Proposed misting layout');
      // An empty block (no image) is the same as absent.
      const emptyBlock = render(<EstimateProposalDocument data={{ ...BASE_DATA, mistingLayout: { counts: {} } }} token="tok-123" />).container.innerHTML;
      expect(emptyBlock).toBe(without);
    });

    it('drops the section and counts one failed image when the sketch cannot load', () => {
      const { container } = render(<EstimateProposalDocument data={{ ...BASE_DATA, mistingLayout: layout }} token="tok-123" />);
      fireEvent.error(container.querySelector('[data-testid="doc-misting-layout"] img'));
      expect(container.querySelector('[data-testid="doc-misting-layout"]')).toBeNull();
      expect(window.__WAVES_PDF_IMAGE_FAILURES).toBe(1);
    });
  });

  describe('one-time service inclusions parity on synthesized PDFs (2026-11-29 audit)', () => {
    it('renders resolved one-time protocol bullets, outcome, and terms on synthesized PDFs', () => {
      const roachDoc = {
        ...BASE_DATA,
        estimate: { ...BASE_DATA.estimate, isOneTimeOnly: true },
        proposal: {
          enabled: false,
          synthesized: true,
          title: 'Service Proposal',
          buildings: [{
            name: '123 Main St',
            lineItems: [{
              description: 'German Roach Cleanout Service — 2 Visit Program',
              quantity: 1,
              unitPrice: 350,
              amount: 350,
              frequency: 'one_time',
              frequencyLabel: 'One-time',
              taxable: false,
              termsScope: 'all',
            }],
          }],
          totals: { annualRecurring: 0, monthlyEquivalent: 0, oneTime: 350, firstYearTotal: 350, totalTax: 0, hasTax: false },
        },
        pricing: {
          oneTimeBreakdown: {
            items: [{
              service: 'german_roach',
              label: 'German Roach Cleanout Service — 2 Visit Program',
              amount: 350,
              termsScope: 'all',
              copy: {
                key: 'german_roach',
                outcome: 'Two targeted visits that clear the roaches.',
                includes: [
                  'Gel bait placed where German roaches live',
                  'Non-repellent crack-and-crevice spray plus a one-time IGR',
                ],
                terms: 'Pay on service day. No recurring schedule, no contract.',
              },
            }],
          },
        },
      };
      const { container } = render(<EstimateProposalDocument data={roachDoc} token="tok-roach" />);
      const section = container.querySelector('[data-testid="doc-inclusions-one-time-german_roach"]');
      expect(section).toBeTruthy();
      expect(section.textContent).toContain('What German Roach Cleanout Service — 2 Visit Program includes');
      expect(section.textContent).toContain('Two targeted visits that clear the roaches.');
      expect(section.textContent).toContain('Non-repellent crack-and-crevice spray plus a one-time IGR');
      expect(section.textContent).toContain('Pay on service day.');
    });

    it('keeps whole-home rodent exclusion 1-year re-entry guarantee while stripping guarantee claims on no-guarantee Bora-Care PDFs', () => {
      const exclusionDoc = {
        ...BASE_DATA,
        estimate: { ...BASE_DATA.estimate, isOneTimeOnly: true, noEstimateWideGuarantee: true },
        proposal: {
          enabled: false,
          synthesized: true,
          noEstimateWideGuarantee: true,
          title: 'Service Proposal',
          buildings: [{
            name: '123 Main St',
            lineItems: [{
              description: 'Whole-Home Rodent Exclusion',
              quantity: 1,
              unitPrice: 895,
              amount: 895,
              frequency: 'one_time',
              frequencyLabel: 'One-time',
              taxable: false,
              termsScope: 'satisfaction',
            }],
          }],
          totals: { annualRecurring: 0, monthlyEquivalent: 0, oneTime: 895, firstYearTotal: 895, totalTax: 0, hasTax: false },
        },
        pricing: {
          oneTimeBreakdown: {
            items: [{
              service: 'rodent_exclusion',
              label: 'Whole-Home Rodent Exclusion',
              amount: 895,
              includesReentryGuarantee: true,
              guaranteeRenewalPrice: 249,
              termsScope: 'satisfaction',
              copy: {
                key: 'rodent_exclusion',
                outcome: 'Every entry point sealed.',
                includes: [
                  'Full home inspection',
                  'Includes a 1-year re-entry guarantee: if a rodent gets back in through the work we sealed, Waves reseals and traps at no extra charge.',
                ],
                terms: 'Pay on service day. Renew the guarantee yearly for $249.',
              },
            }],
          },
        },
      };
      const { container } = render(<EstimateProposalDocument data={exclusionDoc} token="tok-excl" />);
      const section = container.querySelector('[data-testid="doc-inclusions-one-time-rodent_exclusion"]');
      expect(section).toBeTruthy();
      expect(section.textContent).toContain('Includes a 1-year re-entry guarantee');
      expect(section.textContent).toContain('Renew the guarantee yearly for $249.');
    });

    it('preserves separate purchased one-time jobs that share the same copy pack key', () => {
      const multiLawnDoc = {
        ...BASE_DATA,
        estimate: { ...BASE_DATA.estimate, isOneTimeOnly: true, noEstimateWideGuarantee: true },
        proposal: {
          enabled: false,
          synthesized: true,
          noEstimateWideGuarantee: true,
          title: 'Service Proposal',
          buildings: [{
            name: '123 Main St',
            lineItems: [
              {
                description: 'Weed Treatment',
                quantity: 1,
                unitPrice: 145,
                amount: 145,
                frequency: 'one_time',
                frequencyLabel: 'One-time',
                taxable: false,
                termsScope: 'satisfaction',
              },
              {
                description: 'Lawn Pest Treatment',
                quantity: 1,
                unitPrice: 175,
                amount: 175,
                frequency: 'one_time',
                frequencyLabel: 'One-time',
                taxable: false,
                termsScope: 'satisfaction',
              },
            ],
          }],
          totals: { annualRecurring: 0, monthlyEquivalent: 0, oneTime: 320, firstYearTotal: 320, totalTax: 0, hasTax: false },
        },
        pricing: {
          oneTimeBreakdown: {
            items: [
              {
                service: 'one_time_weed_treatment',
                label: 'Weed Treatment',
                amount: 145,
                termsScope: 'satisfaction',
                copy: {
                  key: 'one_time_lawn',
                  outcome: 'Targeted broadleaf and sedge weed treatment.',
                  includes: ['Targeted post-emergent spot treatment for active weeds'],
                  terms: 'Pay on service day. One-time service.',
                },
              },
              {
                service: 'one_time_lawn_pest',
                label: 'Lawn Pest Treatment',
                amount: 175,
                termsScope: 'satisfaction',
                copy: {
                  key: 'one_time_lawn',
                  outcome: 'Targeted turf insect treatment.',
                  includes: ['Targeted turf application for active chinch bugs or armyworms'],
                  terms: 'Pay on service day. One-time treatment.',
                },
              },
            ],
          },
        },
      };
      const { container } = render(<EstimateProposalDocument data={multiLawnDoc} token="tok-multi-lawn" />);
      const first = container.querySelector('[data-testid="doc-inclusions-one-time-one_time_lawn"]');
      const second = container.querySelector('[data-testid="doc-inclusions-one-time-one_time_lawn-2"]');
      expect(first).toBeTruthy();
      expect(second).toBeTruthy();
      expect(first.textContent).toContain('What Weed Treatment includes');
      expect(first.textContent).toContain('Targeted post-emergent spot treatment for active weeds');
      expect(second.textContent).toContain('What Lawn Pest Treatment includes');
      expect(second.textContent).toContain('Targeted turf application for active chinch bugs or armyworms');
    });
  });
});
