// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import BatchRainOutSheet from './BatchRainOutSheet';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  document.body.style.overflow = '';
});

function mockPreviewResponse() {
  return vi.spyOn(globalThis, 'fetch').mockResolvedValue({
    ok: true,
    json: async () => ({
      movable: [
        {
          serviceId: 'svc-1',
          customerName: 'Avery Example',
          serviceType: 'Quarterly Pest Control Service',
          fromWindowStart: '09:00',
          target: { date: '2026-12-04', windowStart: '16:00', rainPct: 13 },
          linkedCount: 1,
          pickLinkEligible: true,
        },
      ],
      officeCallList: [],
      keptIndoorCount: 2,
      keptOutsideBlockCount: 1,
    }),
  });
}

describe('BatchRainOutSheet layering and controls', () => {
  it('mounts through shared ui/Dialog above mobile admin top/bottom chrome with pinned header and footer', async () => {
    mockPreviewResponse();
    const onClose = vi.fn();
    render(
      <BatchRainOutSheet
        initialDate="2026-12-02"
        todayDate="2026-12-02"
        technicians={[{ id: 'tech-1', name: 'Example Tech' }]}
        onClose={onClose}
        onDone={() => {}}
      />,
    );

    const dialog = await screen.findByRole('dialog', { name: 'Rain-Out Route Mover' });
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    // Must clear AdminLayoutV2 mobile header (90), mobile tab bar (95), and desktop sidebar (100).
    expect(Number(dialog.style.zIndex)).toBeGreaterThanOrEqual(120);
    // Shared ui/Dialog carries safe-area insets on the mobile full-screen panel.
    const panel = dialog.querySelector('[data-modal-panel="true"]');
    expect(panel).toBeTruthy();
    expect(panel.className).toContain('max-md:pt-[env(safe-area-inset-top)]');
    expect(panel.className).toContain('max-md:pb-[env(safe-area-inset-bottom)]');

    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Confirm Rain-Out \(1 stop\)/ })).toBeInTheDocument();
    });
    expect(screen.getByRole('button', { name: 'Close' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
