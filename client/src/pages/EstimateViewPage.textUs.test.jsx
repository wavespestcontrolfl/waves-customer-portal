// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { EstimateTextUsBar, buildEstimateTextUsHref } from './EstimateViewPage';

afterEach(() => cleanup());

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

  it('renders Text Us button and formatted phone number', () => {
    render(
      <EstimateTextUsBar
        smsPhone="+19412972606"
        smsPhoneDisplay="(941) 297-2606"
        referenceCode="EST-1234ABCD"
      />,
    );
    const link = screen.getByTestId('estimate-text-us-link');
    expect(link).toHaveTextContent('Text Us');
    expect(link).toHaveAttribute('href', 'sms:+19412972606?&body=Hi%20Waves%2C%20I%20have%20a%20question%20about%20estimate%20EST-1234ABCD.');
    expect(screen.getByText('(941) 297-2606')).toBeInTheDocument();
  });
});
