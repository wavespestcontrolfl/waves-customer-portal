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
const TECH = { id: VALID_UUID, name: 'Jordan Lee', role: 'technician' };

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
    render(<TechWalkupQrDrawer open={false} onClose={() => {}} staffProfile={TECH} />);
    expect(screen.queryByRole('dialog', { name: 'Show a code' })).not.toBeInTheDocument();
  });

  it('shows the Quote code with nothing about credit on it', async () => {
    render(<TechWalkupQrDrawer open onClose={() => {}} staffProfile={TECH} />);
    const dialog = screen.getByRole('dialog', { name: 'Show a code' });
    expect(await screen.findByRole('img', { name: 'QR code: Scan for a quote' })).toHaveAttribute('src', 'data:image/png;base64,MOCKQR');
    expect(dialog.textContent).not.toMatch(/credit|Jordan/i);
    expect(dialog.textContent).not.toContain(VALID_UUID);
    expect(mockToDataURL).toHaveBeenCalledWith(
      buildWalkupQrUrl(VALID_UUID),
      expect.objectContaining({ errorCorrectionLevel: 'H', margin: 4, color: { dark: '#1b2c5b', light: '#ffffff' } }),
    );
  });

  it('puts the Waves logo on the Quote code and the Review code', async () => {
    render(<TechWalkupQrDrawer open onClose={() => {}} staffProfile={TECH} />);
    const logo = (code) => code.parentElement.querySelector('img[src="/waves-logo-ui.png"]');
    expect(logo(await screen.findByRole('img', { name: 'QR code: Scan for a quote' }))).toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: 'Review' }));
    expect(logo(await screen.findByRole('img', { name: 'QR code: Scan to leave a Google review' }))).toBeInTheDocument();
  });

  it.each(['admin', undefined])('puts nobody in the code of a login whose role is %s', async (role) => {
    render(<TechWalkupQrDrawer open onClose={() => {}} staffProfile={{ ...TECH, role }} />);
    await screen.findByRole('img', { name: 'QR code: Scan for a quote' });
    expect(new URL(mockToDataURL.mock.calls[0][0]).searchParams.has('t')).toBe(false);
  });

  it('opens the Review code for the office nearest the phone, and asks for the position only then', async () => {
    const getCurrentPosition = vi.fn((ok) => ok({ coords: { latitude: 27.57, longitude: -82.42, accuracy: 20 } }));
    vi.stubGlobal('navigator', { ...navigator, geolocation: { getCurrentPosition } });
    render(<TechWalkupQrDrawer open onClose={() => {}} staffProfile={TECH} />);
    await screen.findByRole('img', { name: 'QR code: Scan for a quote' });
    expect(getCurrentPosition).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('tab', { name: 'Review' }));
    expect(await screen.findByRole('img', { name: 'QR code: Scan to leave a Google review' })).toBeInTheDocument();
    expect(mockToDataURL).toHaveBeenLastCalledWith('https://portal.wavespestcontrol.com/rv?office=parrish', expect.anything());
    expect(screen.queryByRole('button', { name: 'Fill in here' })).not.toBeInTheDocument();
  });

  it('closes on Close button, backdrop click, and Escape key', () => {
    const onClose = vi.fn();
    render(<TechWalkupQrDrawer open onClose={onClose} staffProfile={TECH} />);

    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(onClose).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('dialog', { name: 'Show a code' }));
    expect(onClose).toHaveBeenCalledTimes(2);

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(3);
  });

  it('shares the link through the share sheet, or copies it where there is none', async () => {
    const share = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { share });
    const { unmount } = render(<TechWalkupQrDrawer open onClose={() => {}} staffProfile={TECH} />);
    await screen.findByRole('img', { name: 'QR code: Scan for a quote' });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Share' })); });
    expect(share).toHaveBeenCalledWith(expect.objectContaining({ url: buildWalkupQrUrl(VALID_UUID) }));
    unmount();

    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    render(<TechWalkupQrDrawer open onClose={() => {}} staffProfile={TECH} />);
    await screen.findByRole('img', { name: 'QR code: Scan for a quote' });
    fireEvent.click(screen.getByRole('button', { name: 'Share' }));
    expect(await screen.findByText('Link copied.')).toBeInTheDocument();
    expect(writeText).toHaveBeenCalledWith(buildWalkupQrUrl(VALID_UUID));
  });

  it('says so when the code fails, and has nothing to share', async () => {
    mockToDataURL.mockRejectedValue(new Error('no canvas'));
    render(<TechWalkupQrDrawer open onClose={() => {}} staffProfile={TECH} />);
    expect(await screen.findByText(/The code did not load/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Share' })).toBeDisabled();
  });

  it('hides Fill in here when walk-up setup is disabled', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ enabled: false }),
    }));

    render(<TechWalkupQrDrawer open onClose={() => {}} staffProfile={TECH} />);

    await waitFor(() => expect(fetch).toHaveBeenCalledWith(
      expect.stringContaining('/tech/walkup-estimates/setup'),
      expect.any(Object),
    ));
    expect(screen.queryByRole('button', { name: 'Fill in here' })).not.toBeInTheDocument();
  });

  it('shows Fill in here when setup is enabled and opens hand-phone form', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ enabled: true, consentVersion: 'walkup_device_v1' }),
    }));

    render(<TechWalkupQrDrawer open onClose={() => {}} staffProfile={TECH} />);

    const handBtn = await screen.findByRole('button', { name: 'Fill in here' });
    fireEvent.click(handBtn);
    expect(screen.getByRole('dialog', { name: 'Get your quote' })).toBeInTheDocument();
  });
});
