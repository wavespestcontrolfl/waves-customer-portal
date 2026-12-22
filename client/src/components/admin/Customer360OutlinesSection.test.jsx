// @vitest-environment jsdom
import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import Customer360OutlinesSection from './Customer360OutlinesSection';

const mockAdminFetch = vi.fn();
vi.mock('../../utils/admin-fetch', () => ({
  adminFetch: (...args) => mockAdminFetch(...args),
}));

vi.mock('../tech/TechTreatmentZoneModal', () => ({
  default: ({ serviceId, lawnMode, yardMode, openVisitOnly, onSaved, onClose }) => (
    <div data-testid="mock-zone-modal">
      <span>{`svc:${serviceId}|lawn:${String(lawnMode)}|yard:${String(yardMode)}|openOnly:${String(openVisitOnly)}`}</span>
      <button type="button" onClick={onSaved}>Save mock outline</button>
      <button type="button" onClick={onClose}>Close mock outline</button>
    </div>
  ),
}));

describe('Customer360OutlinesSection', () => {
  it('stays collapsed by default, fetches lazily on expand, and opens TechTreatmentZoneModal for desktop outlining', async () => {
    mockAdminFetch.mockReset();
    mockAdminFetch.mockResolvedValue({
      enabled: true,
      reuseLive: false,
      customerName: 'Jane Doe',
      address: '123 Palm Ave, Sarasota, FL 34232',
      lat: 27.3,
      lng: -82.5,
      items: [
        {
          family: 'pest',
          outline: { scheduledServiceId: 's1', linearFt: 230, serviceDate: '2026-10-01', snapshotUrl: 'https://signed.example/p.png' },
          targetVisit: { id: 's-next', propertyId: 'p1', status: 'pending', lawnMode: false, yardMode: false },
        },
        {
          family: 'lawn',
          outline: null,
          targetVisit: { id: 's-lawn', propertyId: 'p1', status: 'completed', lawnMode: true, yardMode: false },
        },
        {
          family: 'mosquito',
          outline: null,
          targetVisit: null,
        },
      ],
    });

    const { container } = render(<Customer360OutlinesSection customerId="cust-1" />);
    expect(mockAdminFetch).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Outline property' }));
    await waitFor(() => {
      expect(mockAdminFetch).toHaveBeenCalledWith('/admin/dispatch/customers/cust-1/property-outlines');
    });

    expect(await screen.findByText(/Saved · 230 ft/)).toBeTruthy();
    expect(screen.getByText('No visit yet')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Outline lawn' }));
    const tool = await screen.findByTestId('mock-zone-modal');
    // Outside the page's scroll area, so iOS never paints it under the phone's top and tab bars.
    expect(tool.parentElement).toBe(document.body);
    expect(container.contains(tool)).toBe(false);
    expect(screen.getByText('svc:s-lawn|lawn:true|yard:false|openOnly:false')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Save mock outline' }));
    await waitFor(() => expect(mockAdminFetch).toHaveBeenCalledTimes(2));
  });

  it('does not loop requests after a failed load and retries only when Retry is clicked', async () => {
    mockAdminFetch.mockReset();
    mockAdminFetch.mockRejectedValueOnce(new Error('Network down'));
    mockAdminFetch.mockResolvedValueOnce({ enabled: true, customerName: 'Jane Doe', address: '123 Palm Ave', lat: null, lng: null, items: [] });

    render(<Customer360OutlinesSection customerId="cust-err" />);
    fireEvent.click(screen.getByRole('button', { name: 'Outline property' }));

    expect(await screen.findByText('Network down')).toBeTruthy();
    await new Promise((r) => setTimeout(r, 30));
    expect(mockAdminFetch).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(mockAdminFetch).toHaveBeenCalledTimes(2));
  });
});
