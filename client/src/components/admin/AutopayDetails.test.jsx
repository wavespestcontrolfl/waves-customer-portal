// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const adminFetch = vi.fn();
vi.mock('../../utils/admin-fetch', () => ({ adminFetch: (...a) => adminFetch(...a) }));
import AutopayDetails from './AutopayDetails';

const dates = { fmtDate: (d) => d, fmtDateOnly: (d) => d };
const active = { state: 'active', next_charge_date: '2027-01-15' };

const open = (onDone = vi.fn()) => {
  render(<AutopayDetails state={active} canTurnOff {...dates} customerId="cust-1" customerName="Pat Lee" onDone={onDone} />);
  fireEvent.click(screen.getByRole('button', { name: 'Turn off Auto Pay' }));
  return onDone;
};

afterEach(() => { cleanup(); adminFetch.mockReset(); });

describe('AutopayDetails', () => {
  it('asks first, saying the card stays and what can still charge it, and changes nothing on Keep on', async () => {
    const onDone = open();
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('The card stays on file.');
    expect(dialog).toHaveTextContent('card hold, or a late-cancel fee they agreed to, can still charge it');
    fireEvent.click(screen.getByRole('button', { name: 'Keep on' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(adminFetch).not.toHaveBeenCalled();
    expect(onDone).not.toHaveBeenCalled();
  });

  it('turns Auto Pay off once confirmed, then refreshes', async () => {
    adminFetch.mockResolvedValue({ success: true, turned_off: true });
    const onDone = open();
    fireEvent.click(await screen.findByRole('button', { name: 'Turn off' }));
    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
    expect(adminFetch).toHaveBeenCalledWith('/admin/customers/cust-1/autopay-off', { method: 'POST' });
  });

  it('shows a failure and does not refresh', async () => {
    adminFetch.mockRejectedValue(new Error('Server is busy'));
    const onDone = open();
    fireEvent.click(await screen.findByRole('button', { name: 'Turn off' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Server is busy');
    expect(onDone).not.toHaveBeenCalled();
  });

  it('shows the button only to someone who may use it, on an account with Auto Pay on', () => {
    const { rerender, container } = render(<AutopayDetails state={active} canTurnOff={false} {...dates} />);
    expect(container).toHaveTextContent('Next charge 2027-01-15');
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
    rerender(<AutopayDetails state={{ ...active, state: 'paused', paused_until: '2027-02-01' }} canTurnOff {...dates} />);
    expect(container).toHaveTextContent('Next charge 2027-01-15 · Paused until 2027-02-01');
    expect(screen.getByRole('button', { name: 'Turn off Auto Pay' })).toBeInTheDocument();
    rerender(<AutopayDetails state={{ ...active, state: 'disabled' }} canTurnOff {...dates} />);
    expect(container).toBeEmptyDOMElement();
    rerender(<AutopayDetails state={null} canTurnOff {...dates} />);
    expect(container).toBeEmptyDOMElement();
  });
});
