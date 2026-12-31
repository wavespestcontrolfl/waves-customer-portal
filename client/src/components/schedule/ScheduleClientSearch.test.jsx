// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { cleanup, render, screen, fireEvent } from '@testing-library/react';

const { adminFetch } = vi.hoisted(() => ({ adminFetch: vi.fn() }));
vi.mock('../../utils/admin-fetch', () => ({ adminFetch }));
vi.mock('../tech/DictationButton', () => ({
  default: ({ title, onAppend }) => <button type="button" onClick={() => onAppend('Jordan Brooks')}>{title}</button>,
}));

import ScheduleClientSearch from './ScheduleClientSearch';

describe('ScheduleClientSearch', () => {
  afterEach(cleanup);
  beforeEach(() => {
    adminFetch.mockReset();
    adminFetch.mockResolvedValue({
      services: [{ id: 'v1', customerId: 'c1', customerName: 'Jordan Brooks', serviceType: 'Pest Control', scheduledDate: '2099-01-05' }],
      total: 1,
    });
  });

  it('says Search and shows its mic before it is tapped, and adds the plus once it is', () => {
    render(<ScheduleClientSearch onSelect={() => {}} />);
    const box = screen.getByRole('searchbox', { name: 'Search' });
    expect(box).toHaveAttribute('placeholder', 'Search');
    expect(screen.getByRole('button', { name: 'Tap to talk' })).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Add a photo' })).toBeNull();
    fireEvent.focus(box);
    expect(screen.getByRole('button', { name: 'Tap to talk' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Add a photo' })).toBeVisible();
  });

  it('opens the results when the mic is used without tapping the box first', async () => {
    const onSelect = vi.fn();
    render(<ScheduleClientSearch onSelect={onSelect} />);
    fireEvent.click(screen.getByRole('button', { name: 'Tap to talk' }));
    expect(screen.getByRole('searchbox', { name: 'Search' })).toHaveValue('Jordan Brooks');
    fireEvent.click(await screen.findByRole('button', { name: /Pest Control/ }));
    expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ id: 'v1' }));
  });

  it('counts what is coming up, or the visits found elsewhere with how each ended and its year', async () => {
    render(<ScheduleClientSearch onSelect={() => {}} />);
    const box = screen.getByRole('searchbox', { name: 'Search' });
    fireEvent.focus(box);
    fireEvent.change(box, { target: { value: 'jordan' } });
    expect(await screen.findByText('1 upcoming')).toBeVisible();
    adminFetch.mockResolvedValue({
      services: [{ id: 'v2', customerId: 'c1', customerName: 'Jordan Brooks', serviceType: 'Lawn Care', scheduledDate: '2020-03-04', status: 'cancelled' }],
      total: 1, upcomingOnly: false,
    });
    fireEvent.change(box, { target: { value: 'jordan cancelled' } });
    expect(await screen.findByText('1 visit')).toBeVisible();
    expect(screen.getByText(/Mar 4, 2020 · Cancelled/)).toBeVisible();
    adminFetch.mockResolvedValue({ services: [], total: 0, upcomingOnly: false });
    fireEvent.change(box, { target: { value: 'nobody past' } });
    expect(await screen.findByText(/^No appointments for/)).toBeVisible();
  });
});
