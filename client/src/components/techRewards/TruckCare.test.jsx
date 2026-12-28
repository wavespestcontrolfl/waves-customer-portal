// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const adminFetch = vi.fn();
vi.mock('../../lib/adminFetch', () => ({ adminFetch: (...args) => adminFetch(...args) }));
import TruckCare from './TruckCare';

const ok = data => Promise.resolve({ ok: true, status: 200, json: async () => data });
const PATH = '/admin/tech-rewards-scoreboard/tech-1/truck-care';
const SIGNED = { letter: 'Offer letter v13', signedOn: '2027-01-20', startsOn: '2027-02-01' };
const board = (truckCare, asOf, tasks) => ({
  technician: { id: 'tech-1', name: 'Sample Alpha' }, asOf, truckCare,
  monthly: { parts: [{ key: 'truck', weight: tasks ? 15 : 0, tasks }] },
});

describe('truck care in the score', () => {
  beforeEach(() => { adminFetch.mockReset(); adminFetch.mockImplementation(() => ok({})); });
  afterEach(cleanup);

  it('saves the signed letter of a technician it does not count for yet', async () => {
    const onSaved = vi.fn();
    render(<TruckCare board={board(null, '2027-01-20')} onSaved={onSaved} />);
    expect(screen.getByText('Not in their score')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Add the signed letter' }));
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Letter name and version'), { target: { value: 'Offer letter v13' } });
    fireEvent.change(screen.getByLabelText('Signed on'), { target: { value: '2027-01-20' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(adminFetch.mock.calls[0][0]).toBe(PATH);
    expect(adminFetch.mock.calls[0][1].method).toBe('PUT');
  });

  it('once it counts, the letter is fixed and each missed task can be excused', async () => {
    const onSaved = vi.fn();
    render(<TruckCare onSaved={onSaved} board={board(SIGNED, '2027-02-20', [
      { key: 'check:2027-02-07', label: 'Check, Feb 1 to Feb 7', state: 'done' }, { key: 'check:2027-02-14', label: 'Check, Feb 8 to Feb 14', state: 'missed' },
    ])} />);
    expect(screen.queryByRole('button', { name: 'Edit the signed letter' })).not.toBeInTheDocument();
    expect(screen.queryByText('Check, Feb 1 to Feb 7')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Excuse Check, Feb 8 to Feb 14' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(adminFetch.mock.calls[0][0]).toBe(`${PATH}/excuse`);
  });
});
