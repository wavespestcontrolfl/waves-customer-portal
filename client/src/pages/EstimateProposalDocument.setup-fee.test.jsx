// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render } from '@testing-library/react';
import EstimateProposalDocument from './EstimateProposalDocument';

afterEach(() => {
  cleanup();
});

function makeDocData(setupFeeDisplay = undefined) {
  return {
    publicOrigin: 'https://portal.wavespestcontrol.com',
    estimate: {
      token: 'tok-synth-setup',
      slug: 'EST-2099-0099',
      customerName: 'Jordan Sample',
      customerPhone: '+19415550199',
      customerEmail: 'jordan@example.com',
      address: '100 Example Lane, Bradenton, FL 34202',
      createdAt: '2026-12-21T15:00:00.000Z',
      expiresAt: '2027-01-04T00:00:00.000Z',
      licenseNumber: 'JB351547',
      category: 'RESIDENTIAL',
      isOneTimeOnly: false,
      intelligence: null,
      satelliteUrl: null,
    },
    proposal: {
      enabled: false,
      synthesized: true,
      pestRecurringOnly: true,
      title: 'Service Proposal',
      preparedFor: 'Jordan Sample',
      propertyAddress: '100 Example Lane, Bradenton, FL 34202',
      taxLabel: 'Sales tax',
      terms: null,
      buildings: [{
        name: '100 Example Lane, Bradenton, FL 34202',
        note: null,
        lineItems: [{
          description: 'Pest Control — 4 applications/yr',
          quantity: 1,
          unitPrice: 135,
          amount: 135,
          frequency: 'per_application',
          frequencyLabel: 'Per application',
          visitsPerYear: 4,
          taxable: false,
        }],
      }],
      totals: {
        annualRecurring: 540,
        monthlyEquivalent: 45,
        oneTime: 0,
        totalTax: 0,
        firstYearTotal: 540,
        hasTax: false,
        isMultiBuilding: false,
      },
      monthlyAverage: {
        planMonthly: 45,
        credit: null,
        bundleDiscountPct: 0,
        oneTime: null,
      },
      ...(setupFeeDisplay !== undefined ? { setupFeeDisplay } : {}),
    },
    cta: { commercialProposal: false, commercialAutoPriced: false },
  };
}

describe('EstimateProposalDocument setup fee and first-visit total', () => {
  it('prints setup fee with prepay bracket and First visit total, preserves Field layout, and never prints $X/mo as the price', () => {
    const { container } = render(
      <EstimateProposalDocument
        data={makeDocData({ amount: 99, waivedWithPrepay: true, firstVisitTotal: 234 })}
        token="tok-synth-setup"
      />,
    );
    expect(container.querySelector('.waves-field-document.estimate-document-v1')).toBeTruthy();
    const setupLine = container.querySelector('[data-setup-fee-line]');
    const firstVisitLine = container.querySelector('[data-first-visit-total-line]');
    expect(setupLine?.textContent).toBe('One-time setup: $99.00 (waived if you prepay the year)');
    expect(firstVisitLine?.textContent).toBe('First visit total: $234.00');
    expect(container.textContent).not.toMatch(/\$45\.00\/mo/);
  });

  it('explains the monthly average before the setup fee, so the note never reads as describing the first visit total', () => {
    const { container } = render(
      <EstimateProposalDocument
        data={makeDocData({ amount: 99, waivedWithPrepay: true, firstVisitTotal: 234 })}
        token="tok-synth-setup"
      />,
    );
    const text = container.textContent;
    const order = ['$45.00 a month', 'Averaged over the year.', 'One-time setup:', 'First visit total:'].map((part) => text.indexOf(part));
    expect(order.every((at) => at >= 0)).toBe(true);
    expect(order).toEqual([...order].sort((x, y) => x - y));
  });

  it('uses the amount from proposal.setupFeeDisplay rather than a hardcoded 99', () => {
    const { container } = render(
      <EstimateProposalDocument
        data={makeDocData({ amount: 129, waivedWithPrepay: true, firstVisitTotal: 264 })}
        token="tok-synth-setup"
      />,
    );
    expect(container.querySelector('[data-setup-fee-line]')?.textContent).toBe(
      'One-time setup: $129.00 (waived if you prepay the year)',
    );
    expect(container.querySelector('[data-first-visit-total-line]')?.textContent).toBe(
      'First visit total: $264.00',
    );
    expect(container.textContent).not.toContain('$99.00');
  });

  it('omits the prepay bracket when waivedWithPrepay is false', () => {
    const { container } = render(
      <EstimateProposalDocument
        data={makeDocData({ amount: 99, waivedWithPrepay: false, firstVisitTotal: 234 })}
        token="tok-synth-setup"
      />,
    );
    expect(container.querySelector('[data-setup-fee-line]')?.textContent).toBe('One-time setup: $99.00');
    expect(container.querySelector('[data-first-visit-total-line]')?.textContent).toBe('First visit total: $234.00');
  });

  it('prints only the setup fee line when firstVisitTotal is null', () => {
    const { container } = render(
      <EstimateProposalDocument
        data={makeDocData({ amount: 99, waivedWithPrepay: true, firstVisitTotal: null })}
        token="tok-synth-setup"
      />,
    );
    expect(container.querySelector('[data-setup-fee-line]')?.textContent).toBe(
      'One-time setup: $99.00 (waived if you prepay the year)',
    );
    expect(container.querySelector('[data-first-visit-total-line]')).toBeNull();
  });

  it('renders neither line when setupFeeDisplay is absent or null', () => {
    const { container } = render(<EstimateProposalDocument data={makeDocData(null)} token="tok-synth-setup" />);
    expect(container.querySelector('[data-setup-fee-display]')).toBeNull();
    expect(container.textContent).not.toContain('One-time setup:');
    expect(container.textContent).not.toContain('First visit total:');
  });
});
