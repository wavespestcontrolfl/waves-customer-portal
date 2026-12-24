// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import MobileServiceEditSheet from './MobileServiceEditModal';
import MobileAppointmentDetailSheet from './MobileAppointmentDetailSheet';

const SERVICE = { id: 'svc-1', serviceType: 'Quarterly Pest Control', estimatedPrice: 135, status: 'confirmed', scheduledDate: '2099-01-15' };
const reply = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

beforeEach(() => { localStorage.setItem('waves_admin_token', 'x'); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); localStorage.clear(); });

const open = (props = {}) => render(<MobileServiceEditSheet priceOnly service={SERVICE} {...props} />);
const type = (label, value) => fireEvent.change(screen.getByLabelText(label), { target: { value } });

describe('a technician\'s price sheet', () => {
  it('holds the price and the reason only, and saves once both are filled', async () => {
    const fetchMock = vi.fn(async () => reply(200, { success: true, price: 110 }));
    vi.stubGlobal('fetch', fetchMock);
    const onSaved = vi.fn();
    open({ onSaved });
    expect(screen.queryByText('Staff')).not.toBeInTheDocument();
    expect(screen.queryByText('Duration')).not.toBeInTheDocument();
    const save = screen.getByRole('button', { name: 'Save' });
    expect(save).toBeDisabled();
    type('Price', '110');
    expect(save).toBeDisabled();
    type('Reason', 'Smaller yard');
    fireEvent.click(save);
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    const [url, options] = fetchMock.mock.calls[0];
    expect(url).toMatch(/\/admin\/schedule\/svc-1\/price$/);
    expect([options.method, JSON.parse(options.body)]).toEqual(['PUT', { price: 110, was: 135, reason: 'Smaller yard' }]);
  });

  it('keeps what was typed and says why when the server refuses', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => reply(409, { error: 'The price is now $150.00.' })));
    const onSaved = vi.fn();
    open({ onSaved });
    type('Price', '110');
    type('Reason', 'Smaller yard');
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('The price is now $150.00.')).toBeInTheDocument();
    expect(screen.getByLabelText('Price')).toHaveValue('110');
    expect(onSaved).not.toHaveBeenCalled();
  });

  it('will not save a price that is not a price', () => {
    open();
    type('Reason', 'Smaller yard');
    for (const bad of ['', '.', '1.2.3', '110.555', '135']) {
      type('Price', bad);
      expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    }
  });
});

describe('Edit on the visit', () => {
  const sheet = (props) => render(<MemoryRouter><MobileAppointmentDetailSheet service={SERVICE} onClose={() => {}} adminActions={false} {...props} /></MemoryRouter>);

  it('shows for a technician only when price changes are on', () => {
    vi.stubGlobal('fetch', vi.fn(async () => reply(200, {})));
    const { unmount } = sheet({});
    expect(screen.queryByRole('button', { name: 'Edit appointment' })).not.toBeInTheDocument();
    unmount();
    const onEdit = vi.fn();
    sheet({ canEditPrice: true, onEdit });
    fireEvent.click(screen.getByRole('button', { name: 'Edit appointment' }));
    expect(onEdit).toHaveBeenCalledTimes(1);
  });
});
