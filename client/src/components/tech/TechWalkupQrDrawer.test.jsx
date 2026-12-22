// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockToDataURL = vi.fn();
vi.mock('qrcode', () => ({
  default: { toDataURL: (...args) => mockToDataURL(...args) },
}));

import TechWalkupQrDrawer, { WALKUP_PAGE_URL, buildWalkupQrUrl } from './TechWalkupQrDrawer';

const VALID_UUID = '11111111-2222-3333-4444-555555555555';

beforeEach(() => {
  mockToDataURL.mockReset();
  mockToDataURL.mockResolvedValue('data:image/png;base64,MOCKQR');
  window.scrollTo = vi.fn();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('buildWalkupQrUrl', () => {
  it('appends lowercased tech UUID when valid', () => {
    const url = new URL(buildWalkupQrUrl(VALID_UUID.toUpperCase()));
    expect(`${url.origin}${url.pathname}`).toBe(WALKUP_PAGE_URL);
    expect(url.searchParams.get('utm_source')).toBe('tech_walkup');
    expect(url.searchParams.get('utm_medium')).toBe('qr');
    expect(url.searchParams.get('utm_campaign')).toBe('onsite');
    expect(url.searchParams.get('t')).toBe(VALID_UUID);
  });

  it('omits t when techId is missing or invalid', () => {
    for (const bad of [null, undefined, '', 'not-a-uuid', '12345']) {
      const url = new URL(buildWalkupQrUrl(bad));
      expect(`${url.origin}${url.pathname}`).toBe(WALKUP_PAGE_URL);
      expect(url.searchParams.get('utm_source')).toBe('tech_walkup');
      expect(url.searchParams.has('t')).toBe(false);
    }
  });
});

describe('TechWalkupQrDrawer', () => {
  it('renders nothing when closed', () => {
    render(<TechWalkupQrDrawer open={false} onClose={() => {}} staffProfile={{ id: VALID_UUID, name: 'Jordan Lee' }} />);
    expect(screen.queryByRole('dialog', { name: 'Quote' })).not.toBeInTheDocument();
  });

  it('renders the QR code with the credit in its link, and no name or raw UUID in visible text', async () => {
    render(
      <TechWalkupQrDrawer
        open
        onClose={() => {}}
        staffProfile={{ id: VALID_UUID, name: 'Jordan Lee' }}
      />,
    );

    const dialog = screen.getByRole('dialog', { name: 'Quote' });
    expect(dialog).toBeInTheDocument();
    // The credit rides in the code's link; the pop-up does not say it (owner 2026-12-22).
    expect(screen.queryByText(/Credited to/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Jordan Lee/)).not.toBeInTheDocument();
    expect(dialog.textContent).not.toContain(VALID_UUID);

    await waitFor(() => {
      const img = screen.getByRole('img', { name: 'QR code for walk-up quote form' });
      expect(img).toHaveAttribute('src', 'data:image/png;base64,MOCKQR');
    });
    expect(mockToDataURL).toHaveBeenCalledWith(
      buildWalkupQrUrl(VALID_UUID),
      expect.objectContaining({ errorCorrectionLevel: 'M', margin: 4, color: { dark: '#1b2c5b', light: '#ffffff' } }),
    );
  });

  it('closes on Close button, backdrop click, and Escape key', () => {
    const onClose = vi.fn();
    render(<TechWalkupQrDrawer open onClose={onClose} staffProfile={{ id: VALID_UUID, name: 'Jordan Lee' }} />);

    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(onClose).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('dialog', { name: 'Quote' }));
    expect(onClose).toHaveBeenCalledTimes(2);

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(3);
  });

  it('copies the tracked URL and restores button text', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });

    render(<TechWalkupQrDrawer open onClose={() => {}} staffProfile={{ id: VALID_UUID, name: 'Jordan Lee' }} />);

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Copy link' }));
    });
    expect(writeText).toHaveBeenCalledWith(buildWalkupQrUrl(VALID_UUID));
    expect(screen.getByRole('button', { name: 'Copied' })).toBeInTheDocument();
  });

  it('says so when the code or the copy fails', async () => {
    mockToDataURL.mockRejectedValue(new Error('no canvas'));
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined });
    render(<TechWalkupQrDrawer open onClose={() => {}} staffProfile={{ id: VALID_UUID, name: 'Jordan Lee' }} />);
    expect(await screen.findByText(/The code did not load/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Copy link' }));
    expect(await screen.findByText(/The link did not copy/)).toBeInTheDocument();
  });

  it('hides Hand phone to customer when walk-up setup is disabled', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ enabled: false }),
    }));

    render(<TechWalkupQrDrawer open onClose={() => {}} staffProfile={{ id: VALID_UUID, name: 'Jordan Lee' }} />);

    await waitFor(() => expect(fetch).toHaveBeenCalledWith(
      expect.stringContaining('/tech/walkup-estimates/setup'),
      expect.any(Object),
    ));
    expect(screen.queryByRole('button', { name: 'Hand phone to customer' })).not.toBeInTheDocument();
  });

  it('shows Hand phone to customer when setup is enabled and opens hand-phone form', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ enabled: true, consentVersion: 'walkup_device_v1' }),
    }));

    render(<TechWalkupQrDrawer open onClose={() => {}} staffProfile={{ id: VALID_UUID, name: 'Jordan Lee' }} />);

    const handBtn = await screen.findByRole('button', { name: 'Hand phone to customer' });
    fireEvent.click(handBtn);
    expect(screen.getByRole('dialog', { name: 'Get your quote' })).toBeInTheDocument();
  });
});
