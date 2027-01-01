// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { adminFetch } from '../../../utils/admin-fetch';
import InsuranceCard from './InsuranceCard';

vi.mock('../../../utils/admin-fetch', async (original) => ({ ...(await original()), adminFetch: vi.fn() }));

const truck = { id: 'v1', name: 'Sample truck' };
const pdf = { id: 'd1', url: 'https://signed/first', picture: false, expires: '2099-01-31', expired: false };
const show = (answer) => { adminFetch.mockResolvedValue(answer); render(<MemoryRouter><InsuranceCard onClose={() => {}} /></MemoryRouter>); };

describe('InsuranceCard', () => {
  afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); adminFetch.mockReset(); });

  it('shows when the card expires, and Open takes a new link in a tab opened by the tap', async () => {
    const tab = { location: { assign: vi.fn() }, close: vi.fn() };
    vi.stubGlobal('open', vi.fn(() => tab));
    show({ truck, card: pdf });
    expect(await screen.findByText('Expires Jan 31, 2099')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
    adminFetch.mockResolvedValue({ truck, card: { ...pdf, url: 'https://signed/second' } });
    fireEvent.click(screen.getByRole('button', { name: 'Open' }));
    expect(window.open).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(tab.location.assign).toHaveBeenCalledWith('https://signed/second'));
    expect(adminFetch.mock.calls).toEqual([['/tech/truck-check/insurance'], ['/tech/truck-check/insurance']]);
  });

  it('shows a picture at once, and says when the card has expired', async () => {
    show({ truck, card: { ...pdf, picture: true, expires: '2020-01-31', expired: true } });
    expect((await screen.findByRole('img', { name: 'Insurance card' })).getAttribute('src')).toBe('https://signed/first');
    expect(screen.getByText('Expired Jan 31, 2020')).toBeTruthy();
  });

  it('says who to ask when there is no card, and when there is no truck', async () => {
    show({ truck, card: null });
    expect(await screen.findByText('No insurance card on file. Ask the office.')).toBeTruthy();
    cleanup();
    show({ truck: null, card: null });
    expect(await screen.findByText('No truck is assigned to you.')).toBeTruthy();
  });

  it('closes the empty tab and says so when the card does not open', async () => {
    const tab = { location: { assign: vi.fn() }, close: vi.fn() };
    vi.stubGlobal('open', vi.fn(() => tab));
    show({ truck, card: pdf });
    await screen.findByText('Expires Jan 31, 2099');
    adminFetch.mockRejectedValue(new Error('No signal.'));
    fireEvent.click(screen.getByRole('button', { name: 'Open' }));
    expect(await screen.findByText('No signal.')).toBeTruthy();
    expect(tab.close).toHaveBeenCalled();
  });
});
