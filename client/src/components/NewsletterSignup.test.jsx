// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '@testing-library/jest-dom/vitest';

const mockGetToken = vi.fn();
const mockReset = vi.fn();
const mockOnToken = vi.fn();
let mockNonce = 0;

vi.mock('../lib/useTurnstile', () => ({
  useTurnstile: () => ({
    nonce: mockNonce,
    onToken: mockOnToken,
    getToken: mockGetToken,
    reset: () => {
      mockNonce += 1;
      mockReset();
    },
  }),
}));

let lastTurnstileProps = null;

vi.mock('./TurnstileWidget', () => ({
  default: (props) => {
    lastTurnstileProps = props;
    return <div data-testid="turnstile-widget" data-theme={props.theme} />;
  },
}));

import NewsletterSignup from './NewsletterSignup';

describe('NewsletterSignup Turnstile integration', () => {
  beforeEach(() => {
    lastTurnstileProps = null;
    mockNonce = 0;
    mockGetToken.mockReset();
    mockReset.mockReset();
    mockOnToken.mockReset();
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('sends turnstile_token on submit and renders TurnstileWidget with matching theme', async () => {
    mockGetToken.mockResolvedValue('tok_portal_123');
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ success: true, pending: true }),
    }));
    vi.stubGlobal('fetch', fetchMock);

    render(<NewsletterSignup variant="dark" source="newsletter_archive" />);
    expect(screen.getByTestId('turnstile-widget')).toHaveAttribute('data-theme', 'dark');

    fireEvent.change(screen.getByLabelText('Email address'), { target: { value: 'reader@example.com' } });
    fireEvent.click(screen.getByRole('button', { name: 'Subscribe' }));

    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(/check your inbox/i));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [, init] = fetchMock.mock.calls[0];
    expect(JSON.parse(init.body)).toEqual({
      email: 'reader@example.com',
      source: 'newsletter_archive',
      turnstile_token: 'tok_portal_123',
    });
    expect(mockReset).not.toHaveBeenCalled();
  });

  it('resets Turnstile and shows curated error on 403 verification failure', async () => {
    mockGetToken.mockResolvedValue('tok_bad');
    const fetchMock = vi.fn(async () => ({
      ok: false,
      status: 403,
      json: async () => ({ error: 'Verification failed. Please try again.' }),
    }));
    vi.stubGlobal('fetch', fetchMock);

    render(<NewsletterSignup variant="light" source="newsletter_archive" />);
    fireEvent.change(screen.getByLabelText('Email address'), { target: { value: 'reader@example.com' } });
    fireEvent.click(screen.getByRole('button', { name: 'Subscribe' }));

    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Verification failed. Please try again.'));
    expect(mockReset).toHaveBeenCalledTimes(1);
  });

  it('preserves active Turnstile widget when token timed out empty and server returns 403', async () => {
    mockGetToken.mockResolvedValue('');
    const fetchMock = vi.fn(async () => ({
      ok: false,
      status: 403,
      json: async () => ({ error: 'Verification failed. Please try again.' }),
    }));
    vi.stubGlobal('fetch', fetchMock);

    render(<NewsletterSignup variant="light" source="newsletter_archive" />);
    fireEvent.change(screen.getByLabelText('Email address'), { target: { value: 'reader@example.com' } });
    fireEvent.click(screen.getByRole('button', { name: 'Subscribe' }));

    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Please complete the verification check and try again.'));
    expect(mockReset).not.toHaveBeenCalled();
  });

  it('omits turnstile_token when unavailable and preserves widget on network error', async () => {
    mockGetToken.mockResolvedValue('');
    const fetchMock = vi.fn(async () => { throw new Error('network down'); });
    vi.stubGlobal('fetch', fetchMock);

    render(<NewsletterSignup source="public_form" />);
    fireEvent.change(screen.getByLabelText('Email address'), { target: { value: 'reader@example.com' } });
    fireEvent.click(screen.getByRole('button', { name: 'Subscribe' }));

    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Something went wrong.'));
    const [, init] = fetchMock.mock.calls[0];
    expect(JSON.parse(init.body)).toEqual({
      email: 'reader@example.com',
      source: 'public_form',
    });
    expect(mockReset).not.toHaveBeenCalled();
  });

  it('says the signup failed only when the server refused it', async () => {
    mockGetToken.mockResolvedValue('');
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 400, json: async () => ({}) })));

    render(<NewsletterSignup source="public_form" />);
    fireEvent.change(screen.getByLabelText('Email address'), { target: { value: 'reader@example.com' } });
    fireEvent.click(screen.getByRole('button', { name: 'Subscribe' }));

    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent("We couldn't sign you up."));
  });

  it('disables email input during verification wait and retries Turnstile mount after script load failure', async () => {
    let resolveToken;
    mockGetToken.mockImplementation(() => new Promise((r) => { resolveToken = r; }));
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ success: true, pending: true }),
    }));
    vi.stubGlobal('fetch', fetchMock);

    render(<NewsletterSignup source="public_form" />);
    lastTurnstileProps.onLoadError();
    const input = screen.getByLabelText('Email address');
    fireEvent.change(input, { target: { value: 'reader@example.com' } });
    fireEvent.click(screen.getByRole('button', { name: 'Subscribe' }));

    expect(input).toBeDisabled();
    expect(mockReset).toHaveBeenCalledTimes(1);
    resolveToken('tok_recovered');
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(/check your inbox/i));
  });
});
