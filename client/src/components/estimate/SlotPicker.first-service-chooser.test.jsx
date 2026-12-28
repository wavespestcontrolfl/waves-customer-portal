// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import SlotPicker from './SlotPicker';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('SlotPicker first-visit service chooser', () => {
  it('renders choices for multi-service estimates and refetches with firstVisitService when switched', async () => {
    const urls = [];
    const fetchMock = vi.fn(async (url) => {
      urls.push(String(url));
      const isLawn = String(url).includes('firstVisitService=lawn_care');
      return {
        ok: true,
        status: 200,
        json: async () => ({
          primary: [
            {
              slotId: isLawn ? '2026-12-06_10-00_tech1.1.sig' : '2026-12-06_09-00_tech1.1.sig',
              date: '2026-12-06',
              windowStart: isLawn ? '10:00' : '09:00',
              windowEnd: isLawn ? '11:00' : '10:00',
              label: isLawn ? '10:00 AM - 12:00 PM' : '9:00 AM - 11:00 AM',
            },
          ],
          expander: [],
          metadata: {
            serviceProfile: {
              serviceMode: 'recurring',
              durationMinutes: 60,
              selectedFirstService: isLawn ? 'lawn_care' : 'pest_control',
              firstVisitChoices: [
                { service: 'pest_control', label: 'Pest Control' },
                { service: 'lawn_care', label: 'Lawn Care' },
              ],
            },
          },
        }),
      };
    });
    vi.stubGlobal('fetch', fetchMock);

    const onChange = vi.fn();
    const onBooked = vi.fn();
    const { rerender } = render(
      <SlotPicker
        token="sean-token-123"
        selectedSlotId={null}
        onSelect={vi.fn()}
        firstVisitService={null}
        onFirstVisitServiceChange={onChange}
        onFirstServiceBooked={onBooked}
      />,
    );

    expect(await screen.findByText('Which service would you like first?')).toBeInTheDocument();
    const pestBtn = screen.getByRole('button', { name: 'Pest Control' });
    const lawnBtn = screen.getByRole('button', { name: 'Lawn Care' });
    expect(pestBtn).toHaveAttribute('aria-pressed', 'true');
    expect(lawnBtn).toHaveAttribute('aria-pressed', 'false');
    // The page learns the default service without the customer choosing one.
    expect(onBooked).toHaveBeenLastCalledWith('pest_control');

    fireEvent.click(lawnBtn);
    expect(onChange).toHaveBeenCalledWith('lawn_care');

    rerender(
      <SlotPicker
        token="sean-token-123"
        selectedSlotId={null}
        onSelect={vi.fn()}
        firstVisitService="lawn_care"
        onFirstVisitServiceChange={onChange}
      />,
    );

    await waitFor(() => {
      expect(urls.some((u) => u.includes('firstVisitService=lawn_care'))).toBe(true);
    });
    expect(screen.getByRole('button', { name: 'Lawn Care' })).toHaveAttribute('aria-pressed', 'true');
  });
});
