// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import WebsiteEstimateFlow from '../components/estimate/WebsiteEstimateFlow';
import EstimateViewPage, { EstimateTextUsBar, buildEstimateTextUsHref } from './EstimateViewPage';

vi.mock('react-router-dom', () => ({ useParams: () => ({ token: 'secret_bearer_token_do_not_leak_999' }) }));
vi.mock('../lib/stripeLoader', () => ({ loadStripeSdk: vi.fn(async () => null) }));

beforeEach(() => {
  window.scrollTo = vi.fn();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const sampleServices = [
  {
    key: 'pest_control',
    label: 'Pest Control',
    isPest: true,
    isRecurring: true,
    defaultFrequencyKey: 'quarterly',
    frequencies: [
      { key: 'quarterly', label: 'Quarterly', visitsPerYear: 4, perTreatment: 129, perServiceTreatments: [{ service: 'pest_control', visitsPerYear: 4, perTreatment: 129 }] },
    ],
  },
];

function actionableEstimatePayload(extraEstimate = {}) {
  return {
    estimate: {
      id: 'a1b2c3d4-e5f6-4789-abcd-ef0123456789',
      token: 'secret_bearer_token_do_not_leak_999',
      slug: 'EST-2026-0042',
      referenceCode: 'EST-2026-0042',
      smsPhone: '+19412972606',
      smsPhoneDisplay: '(941) 297-2606',
      customerFirstName: 'Pat',
      address: '100 Main St, Sarasota, FL 34236',
      serviceCategory: 'pest',
      acceptance: { mode: 'standard_slot_pick' },
      defaultServiceMode: 'recurring',
      isOneTimeOnly: false,
      showOneTimeOption: false,
      billByInvoice: false,
      membership: null,
      intelligence: null,
      acceptedServiceMode: null,
      acceptedFrequencyKey: null,
      ...extraEstimate,
    },
    pricing: { services: sampleServices, askChips: [], renderFlags: {} },
    cta: { canAccept: true, terminalState: null, quoteRequired: false, reviewBeforeBooking: false },
  };
}

describe('EstimateViewPage Text Us below Accept', () => {
  it('accepts EST-YYYY-NNNN slugs and legacy EST- refs while rejecting bearer tokens', () => {
    const secretToken = 'secret_bearer_token_do_not_leak_999';
    expect(buildEstimateTextUsHref('+19412972606', 'EST-2026-0042')).toBe(
      'sms:+19412972606?&body=Hi%20Waves%2C%20I%20have%20a%20question%20about%20estimate%20EST-2026-0042.',
    );
    expect(buildEstimateTextUsHref('+19412972606', 'EST-A1B2C3D4')).toBe(
      'sms:+19412972606?&body=Hi%20Waves%2C%20I%20have%20a%20question%20about%20estimate%20EST-A1B2C3D4.',
    );

    const fallbackHref = buildEstimateTextUsHref('+19412972606', secretToken);
    expect(fallbackHref).toBe('sms:+19412972606?&body=Hi%20Waves%2C%20I%20have%20a%20question%20about%20my%20estimate.');
    expect(fallbackHref).not.toContain(secretToken);
  });

  it('mounts the real EstimateViewPage for an actionable estimate without TDZ error and renders Text Us with the estimate slug', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url) => {
      if (String(url).includes('/slots')) {
        return { ok: true, status: 200, json: async () => ({ slots: [] }) };
      }
      return { ok: true, status: 200, json: async () => actionableEstimatePayload() };
    }));

    render(<EstimateViewPage />);
    const link = await screen.findByTestId('estimate-text-us-link');
    expect(link).toHaveTextContent('Text Us');
    expect(link).toHaveAttribute(
      'href',
      'sms:+19412972606?&body=Hi%20Waves%2C%20I%20have%20a%20question%20about%20estimate%20EST-2026-0042.',
    );
    expect(link.getAttribute('href')).not.toContain('secret_bearer_token_do_not_leak_999');
  });

  it('hides Text Us during inline payment confirmation or payment method switch', () => {
    const { rerender } = render(
      <EstimateTextUsBar
        smsPhone="+19412972606"
        smsPhoneDisplay="(941) 297-2606"
        referenceCode="EST-2026-0042"
        ctaPhase="review"
        inlineConfirmBusy
      />,
    );
    expect(screen.queryByTestId('estimate-text-us-link')).toBeNull();

    rerender(
      <EstimateTextUsBar
        smsPhone="+19412972606"
        smsPhoneDisplay="(941) 297-2606"
        referenceCode="EST-2026-0042"
        ctaPhase="review"
        replacingPaymentMethod
      />,
    );
    expect(screen.queryByTestId('estimate-text-us-link')).toBeNull();

    rerender(
      <EstimateTextUsBar
        smsPhone="+19412972606"
        smsPhoneDisplay="(941) 297-2606"
        referenceCode="EST-2026-0042"
        ctaPhase="configure"
        staleQuoteNote="This quote needs to be updated."
      />,
    );
    expect(screen.queryByTestId('estimate-text-us-link')).toBeNull();
  });

  it('keeps Text Us available across quote, booking, and reviewing states in WebsiteEstimateFlow without duplication', () => {
    const textUs = (
      <EstimateTextUsBar
        smsPhone="+19412972606"
        smsPhoneDisplay="(941) 297-2606"
        referenceCode="EST-2026-0042"
        ctaPhase="configure"
      />
    );
    const { rerender } = render(
      <WebsiteEstimateFlow
        services={sampleServices}
        selected={{ pest_control: 'quarterly' }}
        onFrequencyChange={() => {}}
        lockedSection={() => false}
        oneTime={false}
        oneTimeBreakdown={null}
        combinedFrequency={sampleServices[0].frequencies[0]}
        fees={[]}
        bookingContent={<div>Slot Picker</div>}
        reviewContent={<div>Confirm Card{textUs}</div>}
        reviewing={false}
        busy={false}
        timer={null}
        phone="(941) 297-5749"
        phoneHref="tel:+19412975749"
        canBook
        error={null}
        callbackContent={<button type="button">Request a Callback</button>}
        textUsContent={textUs}
        quoteNotice={null}
      />,
    );

    expect(screen.getAllByTestId('estimate-text-us-link')).toHaveLength(1);

    fireEvent.click(screen.getByRole('button', { name: /Book My Service/i }));
    expect(screen.getByText('Slot Picker')).toBeInTheDocument();
    expect(screen.getAllByTestId('estimate-text-us-link')).toHaveLength(1);

    rerender(
      <WebsiteEstimateFlow
        services={sampleServices}
        selected={{ pest_control: 'quarterly' }}
        onFrequencyChange={() => {}}
        lockedSection={() => false}
        oneTime={false}
        oneTimeBreakdown={null}
        combinedFrequency={sampleServices[0].frequencies[0]}
        fees={[]}
        bookingContent={<div>Slot Picker</div>}
        reviewContent={<div>Confirm Card{textUs}</div>}
        reviewing
        busy={false}
        timer={null}
        phone="(941) 297-5749"
        phoneHref="tel:+19412975749"
        canBook
        error={null}
        callbackContent={<button type="button">Request a Callback</button>}
        textUsContent={textUs}
        quoteNotice={null}
      />,
    );
    expect(screen.getByText('Confirm Card')).toBeInTheDocument();
    expect(screen.getAllByTestId('estimate-text-us-link')).toHaveLength(1);
  });
});
