// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import WebsiteEstimateFlow from '../components/estimate/WebsiteEstimateFlow';
import { EstimateTextUsBar, buildEstimateTextUsHref } from './EstimateViewPage';

beforeEach(() => {
  window.scrollTo = vi.fn();
});

afterEach(() => cleanup());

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

describe('EstimateViewPage Text Us below Accept', () => {
  it('points sms: to the estimate sending line with a short ref and never includes the secret token', () => {
    const secretToken = 'secret_bearer_token_do_not_leak_999';
    const href = buildEstimateTextUsHref('+19412972606', 'EST-A1B2C3D4');
    expect(href).toBe('sms:+19412972606?&body=Hi%20Waves%2C%20I%20have%20a%20question%20about%20estimate%20EST-A1B2C3D4.');
    expect(href).not.toContain(secretToken);

    // Rejects arbitrary / token-shaped ref strings from entering the sms body.
    const fallbackHref = buildEstimateTextUsHref('+19412972606', secretToken);
    expect(fallbackHref).toBe('sms:+19412972606?&body=Hi%20Waves%2C%20I%20have%20a%20question%20about%20my%20estimate.');
    expect(fallbackHref).not.toContain(secretToken);
  });

  it('renders Text Us button in both configure and final review approval states', () => {
    const { rerender } = render(
      <EstimateTextUsBar
        smsPhone="+19412972606"
        smsPhoneDisplay="(941) 297-2606"
        referenceCode="EST-1234ABCD"
        ctaPhase="configure"
      />,
    );
    expect(screen.getByTestId('estimate-text-us-link')).toHaveAttribute(
      'href',
      'sms:+19412972606?&body=Hi%20Waves%2C%20I%20have%20a%20question%20about%20estimate%20EST-1234ABCD.',
    );
    expect(screen.getByText('(941) 297-2606')).toBeInTheDocument();

    rerender(
      <EstimateTextUsBar
        smsPhone="+19412972606"
        smsPhoneDisplay="(941) 297-2606"
        referenceCode="EST-1234ABCD"
        ctaPhase="review"
      />,
    );
    expect(screen.getByTestId('estimate-text-us-link')).toBeInTheDocument();
  });

  it('keeps Text Us available across quote, booking, and reviewing states in WebsiteEstimateFlow without duplication', () => {
    const textUs = (
      <EstimateTextUsBar
        smsPhone="+19412972606"
        smsPhoneDisplay="(941) 297-2606"
        referenceCode="EST-55667788"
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

    // Quote step
    expect(screen.getAllByTestId('estimate-text-us-link')).toHaveLength(1);

    // Booking step
    fireEvent.click(screen.getByRole('button', { name: /Book My Service/i }));
    expect(screen.getByText('Slot Picker')).toBeInTheDocument();
    expect(screen.getAllByTestId('estimate-text-us-link')).toHaveLength(1);

    // Final review / approval step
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
