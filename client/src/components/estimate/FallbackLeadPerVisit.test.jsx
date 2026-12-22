// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import PriceCard, { perApplicationNetForFrequency } from './PriceCard';
import WhatYouPayBox from './WhatYouPayBox';
import PaymentPreferenceButtons, { firstVisitTotalPreview } from './PaymentPreferenceButtons';
import EstimateProposalDocument from '../../pages/EstimateProposalDocument';
import { resolvePageMonthlyAverage, sectionAverageLine, singleServiceAverageContext } from '../../lib/estimateMonthlyAverage';
import bundleUtils from '../../../../server/services/estimate-pricing-bundle-utils';

afterEach(() => cleanup());

const repairedFrequency = {
  key: 'quarterly',
  label: 'Quarterly',
  monthly: 45,
  annual: 540,
  perVisit: 135,
  perTreatment: 135,
  visitsPerYear: 4,
  sameDayTreatmentTotal: 135,
  perServiceTreatments: [{
    service: 'pest_control',
    label: 'Pest Control',
    perTreatment: 135,
    displayPrice: 135,
    visitsPerYear: 4,
    monthlyBase: 45,
    monthly: 45,
    waveGuardDiscountEligible: true,
    pricingVersion: 'v2',
  }],
};

const unreparedFrequency = {
  key: 'quarterly',
  label: 'Quarterly',
  monthly: 45,
  annual: 540,
  perVisit: null,
};

const setupFee = { service: 'waveguard_setup', amount: 99, label: 'WaveGuard setup', waivedWithPrepay: true };

describe('Website lead fallback per-application price parity', () => {
  it('repaired quarterly pest fallback renders "$135.00 / application", monthly average, What you pay, $234 first visit, and matches booking copy', () => {
    // Client perApplicationNetForFrequency and server displayedPerApplication stay in lockstep.
    expect(perApplicationNetForFrequency(repairedFrequency)).toBe(135);
    expect(bundleUtils.displayedPerApplication(repairedFrequency)).toEqual({ amount: 135, visits: 4 });

    const services = [{
      key: 'pest_control',
      label: 'Pest Control',
      isRecurring: true,
      defaultFrequencyKey: 'quarterly',
      frequencies: [repairedFrequency],
    }];
    const avg = resolvePageMonthlyAverage({
      serviceMode: 'recurring',
      estimate: { isOneTimeOnly: false },
      billsMonthly: false,
      isCommercialEstimate: false,
      cta: { terminalState: null, quoteRequired: false },
      paymentPreference: 'pay_at_visit',
      services,
      selected: { pest_control: 'quarterly' },
      combinedFrequency: repairedFrequency,
      pricing: { firstVisitFees: [setupFee] },
    }, () => 0);

    expect(avg?.model).toMatchObject({ planMonthly: 45, showPlan: false });

    const firstVisit = firstVisitTotalPreview({
      serviceMode: 'recurring',
      paymentPreference: 'pay_at_visit',
      invoiceMode: false,
      siteConfirmationHold: false,
      setupFee,
      extraInvoiceRows: [],
      selectedFrequency: repairedFrequency,
      oneTimeExtrasTotal: 0,
      firstVisitFees: [setupFee],
      creditApplies: false,
      cardPerApplicationTotal: avg.model.services[0].perApplication,
    });
    expect(firstVisit).toEqual({ firstApplication: 135, setup: 99, total: 234 });

    const whatYouPay = {
      selection: { frequency: 'quarterly', serviceCadences: null },
      lines: [{ key: 'pest_control', label: 'Pest Control', perApplication: 135, applicationsPerYear: 4 }],
      setupFee: 99,
      setupWaivedWithPrepay: true,
      firstVisitTotal: 234,
    };

    const { container } = render(
      <div>
        <PriceCard
          frequency={repairedFrequency}
          waveGuardTier="Bronze"
          preferPerApplicationPrice
          monthlyAverageLine={sectionAverageLine(avg, 'pest_control')}
          monthlyAverageContext={singleServiceAverageContext(avg, true)}
        />
        <WhatYouPayBox box={whatYouPay} />
        <PaymentPreferenceButtons
          onSelect={() => {}}
          serviceMode="recurring"
          setupFee={setupFee}
          annualPrepayEligible
          selectedFrequency={repairedFrequency}
        />
      </div>,
    );

    expect(container.textContent).toContain('$135.00');
    expect(container.textContent).toContain('/ application');
    expect(container.textContent).not.toContain('/quarter');
    expect(container.textContent).toContain('$45.00 a month');
    expect(container.textContent).toContain('Averaged over the year. You pay after each application.');
    expect(screen.getByText('What you pay')).toBeInTheDocument();
    expect(screen.getByText('First visit total')).toBeInTheDocument();
    expect(container.textContent).toContain('$234.00');
    expect(screen.getByText('First application')).toBeInTheDocument();
    expect(screen.getAllByText('WaveGuard Membership Setup').length).toBeGreaterThanOrEqual(1);
  });

  it('unrepaired fallback keeps null per-application derivation and hides first-visit preview', () => {
    expect(perApplicationNetForFrequency(unreparedFrequency)).toBeNull();
    expect(bundleUtils.displayedPerApplication(unreparedFrequency)).toBeNull();
    expect(firstVisitTotalPreview({
      serviceMode: 'recurring',
      paymentPreference: 'pay_at_visit',
      setupFee,
      selectedFrequency: unreparedFrequency,
      firstVisitFees: [setupFee],
      cardPerApplicationTotal: null,
    })).toBeNull();
  });

  it('customer document prints Protected 4× a year (never 12×) for quarterly pest and never turns a synthesized billing-month line into 12×', () => {
    const baseDoc = {
      estimate: {
        estimateNumber: 'EST-2026-9999',
        category: 'RESIDENTIAL',
        customerName: 'Jordan Sample',
        address: '100 Example Lane, Bradenton, FL 34205',
        createdAt: '2026-12-21T16:00:00Z',
        expiresAt: '2027-01-04T16:00:00Z',
      },
      cta: { commercialProposal: false, commercialAutoPriced: false, terminalState: null },
    };

    const quarterlyPerAppDoc = {
      ...baseDoc,
      proposal: {
        enabled: false,
        synthesized: true,
        title: 'Service Proposal',
        preparedFor: 'Jordan Sample',
        propertyAddress: '100 Example Lane, Bradenton, FL 34205',
        buildings: [{
          name: '100 Example Lane, Bradenton, FL 34205',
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
        totals: { annualRecurring: 540, monthlyEquivalent: 45, oneTime: 0, totalTax: 0, firstYearTotal: 540, hasTax: false, isMultiBuilding: false },
      },
    };
    const { container: c1, unmount } = render(<EstimateProposalDocument data={quarterlyPerAppDoc} token="tok-synth" />);
    expect(c1.textContent).toContain('$135.00');
    expect(c1.textContent).toContain('per application');
    expect(c1.textContent).toContain('Protected 4× a year');
    expect(c1.textContent).not.toContain('Protected 12× a year');
    unmount();

    // Defense in depth: even if a synthesized legacy document carries an unverified billing-month line
    // (no visitsPerYear and no pricing cadence), EstimateProposalDocument omits the visit-count claim
    // rather than fabricating either 12× or 4×.
    const legacyMonthlyBillingDoc = {
      ...baseDoc,
      proposal: {
        ...quarterlyPerAppDoc.proposal,
        buildings: [{
          name: '100 Example Lane, Bradenton, FL 34205',
          note: null,
          lineItems: [{
            description: 'Recurring Pest Control',
            quantity: 1,
            unitPrice: 45,
            amount: 45,
            frequency: 'monthly',
            frequencyLabel: 'Monthly',
            taxable: false,
          }],
        }],
      },
    };
    const { container: c2, unmount: unmount2 } = render(<EstimateProposalDocument data={legacyMonthlyBillingDoc} token="tok-synth" />);
    expect(c2.textContent).not.toContain('Protected 12× a year');
    expect(c2.textContent).not.toContain('Protected 4× a year');
    unmount2();

    // Genuine 12-application monthly pest plan in legacy mode (e.g. annual prepay) preserves Protected 12× a year.
    const genuineMonthlyDoc = {
      ...legacyMonthlyBillingDoc,
      estimate: { ...baseDoc.estimate, acceptedFrequencyKey: 'monthly' },
      pricing: {
        frequencies: [
          { key: 'quarterly', annual: 540, perServiceTreatments: [{ service: 'pest_control', visitsPerYear: 4 }] },
          { key: 'monthly', annual: 1263.6, perServiceTreatments: [{ service: 'pest_control', visitsPerYear: 12 }] },
        ],
      },
    };
    const { container: c3 } = render(<EstimateProposalDocument data={genuineMonthlyDoc} token="tok-synth" />);
    expect(c3.textContent).toContain('Protected 12× a year');
  });
});
