// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import PriceCard, { perApplicationNetForFrequency } from './PriceCard';
import WhatYouPayBox from './WhatYouPayBox';
import PaymentPreferenceButtons, { firstVisitTotalPreview } from './PaymentPreferenceButtons';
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
});
