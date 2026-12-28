// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import TechMowingDayCard from './TechMowingDayCard';

afterEach(cleanup);

const SERVICE = { id: 'svc-1', customerId: 'cust-1' };

describe('TechMowingDayCard', () => {
  it('stays hidden when not eligible', () => {
    const { container } = render(<TechMowingDayCard service={SERVICE} request={vi.fn()} eligible={false} />);
    expect(container.firstChild).toBeNull();
  });

  it('saves on one tap, stays mounted if eligible flips false, and allows correcting via replacingDay', async () => {
    const request = vi.fn().mockResolvedValue({ ok: true, mowingDays: ['Wed'] });
    const { rerender } = render(<TechMowingDayCard service={SERVICE} request={request} eligible />);
    expect(screen.getByText('Which day is this lawn mowed?')).toBeTruthy();
    // Nothing is printed beside the title until a day is saved.
    expect(screen.queryByText('Optional')).toBeNull();
    expect(screen.getByRole('status').textContent).toBe('');

    fireEvent.click(screen.getByRole('button', { name: 'Wed' }));
    await waitFor(() => expect(screen.getByText('Saved · Wed')).toBeTruthy());
    // The saved day is the pressed choice; the other six are not.
    expect(screen.getAllByRole('button', { pressed: true }).map((b) => b.textContent)).toEqual(['Wed']);
    expect(request).toHaveBeenCalledWith('/admin/lawn-assessment/mowing-day', {
      method: 'POST',
      body: JSON.stringify({ customerId: 'cust-1', serviceId: 'svc-1', mowingDay: 'Wed', replacingDay: null }),
    });

    // Context refresh turns eligible false after save — card stays visible so a wrong tap can be fixed.
    rerender(<TechMowingDayCard service={SERVICE} request={request} eligible={false} />);
    expect(screen.getByTestId('tech-mowing-day-card')).toBeTruthy();

    request.mockResolvedValueOnce({ ok: true, mowingDays: ['Thu'] });
    fireEvent.click(screen.getByRole('button', { name: 'Thu' }));
    await waitFor(() => expect(screen.getByText('Saved · Thu')).toBeTruthy());
    expect(request).toHaveBeenLastCalledWith('/admin/lawn-assessment/mowing-day', {
      method: 'POST',
      body: JSON.stringify({ customerId: 'cust-1', serviceId: 'svc-1', mowingDay: 'Thu', replacingDay: 'Wed' }),
    });
  });

  it('shows customer entry and stops editing on 409 MOWING_ALREADY_SAVED (adminFetch err.details shape)', async () => {
    const err = Object.assign(new Error('Already saved'), {
      status: 409,
      details: {
        code: 'MOWING_ALREADY_SAVED',
        existingMowingDays: ['Tue'],
      },
    });
    const request = vi.fn().mockRejectedValue(err);
    render(<TechMowingDayCard service={SERVICE} request={request} eligible />);
    fireEvent.click(screen.getByRole('button', { name: 'Fri' }));
    await waitFor(() => expect(screen.getByTestId('tech-mowing-day-conflict').textContent).toBe('Saved by customer: Tue'));
    expect(screen.queryByRole('button', { name: 'Fri' })).toBeNull();
  });
});
