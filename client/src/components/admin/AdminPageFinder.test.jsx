// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import AdminPageFinder from './AdminPageFinder';
import { AdminNavigationContext, AdminNavigationProvider } from '../../hooks/useAdminNavigation';

const ok = (body) => ({ ok: true, status: 200, json: async () => body });

function renderFinder({ role = 'admin', groups = null, onClose = vi.fn(), onAsk = vi.fn(), onNavigate = vi.fn() } = {}) {
  const tree = groups
    ? <AdminNavigationContext.Provider value={{ groups, pinnedItems: [], togglePin: vi.fn() }}>
        <AdminPageFinder onClose={onClose} onAsk={onAsk} onNavigate={onNavigate} />
      </AdminNavigationContext.Provider>
    : <AdminNavigationProvider user={{ id: `user-${role}`, role }} enabled>
        <AdminPageFinder onClose={onClose} onAsk={onAsk} onNavigate={onNavigate} />
      </AdminNavigationProvider>;
  const view = render(<MemoryRouter initialEntries={['/admin/schedule']}>{tree}</MemoryRouter>);
  return { ...view, onClose, onAsk, onNavigate };
}

beforeEach(() => {
  vi.useFakeTimers();
  const store = new Map([['waves_admin_token', 'fixture-token']]);
  vi.stubGlobal('localStorage', {
    getItem: (k) => store.get(k) ?? null,
    setItem: vi.fn((k, v) => store.set(k, v)),
    removeItem: (k) => store.delete(k),
  });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('AdminPageFinder customer lookup', () => {
  it('debounces 2+ trimmed chars, renders phone/matched home/matched contact/same names, narrows, and navigates without PII', async () => {
    const fetchMock = vi.fn(async () => ok({
      customers: [
        {
          id: 'cust/1', firstName: 'Fixture', lastName: 'Alpha', phone: '+19415550100',
          address: '100 Main St, Sarasota, FL 34232', matchedHomeAddress: '9 Oak Ave, Venice',
        },
        {
          id: 'cust-2', firstName: 'Fixture', lastName: 'Alpha', phone: '+19415550200',
          address: '200 Pine Rd, Bradenton, FL 34205',
          matchedContact: { kind: 'service_contact', label: 'Service contact (Pat)', phone: '+19415550199', name: 'Pat' },
        },
      ],
      total: 8,
    }));
    vi.stubGlobal('fetch', fetchMock);
    const { onClose, onNavigate } = renderFinder();
    const input = screen.getByRole('searchbox', { name: 'Search pages' });

    fireEvent.change(input, { target: { value: ' a ' } });
    await act(async () => { vi.advanceTimersByTime(300); });
    expect(fetchMock).not.toHaveBeenCalled();

    fireEvent.change(input, { target: { value: '  Fixture  ' } });
    expect(screen.getByText('Searching customers…')).toBeVisible();
    expect(fetchMock).not.toHaveBeenCalled();

    await act(async () => { vi.advanceTimersByTime(200); });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe('/api/admin/customers?search=Fixture&limit=5');

    const links = screen.getAllByRole('link', { name: /Fixture Alpha/ });
    expect(links).toHaveLength(2);
    expect(links[0]).toHaveAttribute('href', '/admin/customers?customerId=cust%2F1');
    expect(links[0]).toHaveTextContent('(941) 555-0100');
    expect(links[0]).toHaveTextContent('Matched home: 9 Oak Ave, Venice');
    expect(links[1]).toHaveAttribute('href', '/admin/customers?customerId=cust-2');
    expect(links[1]).toHaveTextContent('Service contact (Pat) (941) 555-0199');
    expect(links[1]).toHaveTextContent('200 Pine Rd, Bradenton, FL 34205');
    expect(screen.getByText('Showing 2 of 8. Keep typing to narrow results.')).toBeVisible();
    expect(localStorage.setItem).not.toHaveBeenCalled();

    fireEvent.click(links[0], { metaKey: true });
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(links[0]);
    expect(onClose).toHaveBeenCalledOnce();
    expect(onNavigate).toHaveBeenCalledOnce();
  });

  it('aborts superseded requests and ignores stale late responses or cleared queries', async () => {
    const calls = [];
    vi.stubGlobal('fetch', vi.fn((url, options) => new Promise((resolve) => {
      calls.push({ url, signal: options.signal, resolve });
    })));
    renderFinder();
    const input = screen.getByRole('searchbox', { name: 'Search pages' });

    fireEvent.change(input, { target: { value: 'First' } });
    await act(async () => { vi.advanceTimersByTime(200); });
    expect(calls).toHaveLength(1);
    expect(calls[0].signal.aborted).toBe(false);

    fireEvent.change(input, { target: { value: 'Second' } });
    expect(calls[0].signal.aborted).toBe(true);
    await act(async () => { vi.advanceTimersByTime(200); });
    expect(calls).toHaveLength(2);

    await act(async () => {
      calls[0].resolve(ok({ customers: [{ id: 'stale-1', firstName: 'Stale', lastName: 'Person', phone: '9415550111' }], total: 1 }));
    });
    expect(screen.queryByText('Stale Person')).not.toBeInTheDocument();

    await act(async () => {
      calls[1].resolve(ok({ customers: [{ id: 'fresh-1', firstName: 'Fresh', lastName: 'Person', phone: '9415550222' }], total: 1 }));
    });
    expect(screen.getByRole('link', { name: /Fresh Person/ })).toBeVisible();

    fireEvent.change(input, { target: { value: 'F' } });
    expect(screen.queryByText('Fresh Person')).not.toBeInTheDocument();
  });

  it('handles empty state and failure with immediate retry', async () => {
    let attempt = 0;
    const fetchMock = vi.fn(async () => {
      attempt += 1;
      if (attempt === 1) return { ok: false, status: 500, statusText: 'Error', text: async () => 'fail', clone() { return this; }, json: async () => ({ error: 'fail' }) };
      return ok({ customers: [], total: 0 });
    });
    vi.stubGlobal('fetch', fetchMock);
    renderFinder();
    const input = screen.getByRole('searchbox', { name: 'Search pages' });

    fireEvent.change(input, { target: { value: 'Nobody' } });
    await act(async () => { vi.advanceTimersByTime(200); });
    expect(screen.getByRole('alert')).toHaveTextContent('Couldn’t search customers.');

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Retry' })); });
    await act(async () => { vi.advanceTimersByTime(0); });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(screen.getByText('No matching customers.')).toBeVisible();
  });

  it('never auto-opens customers on query Enter, keeps pages above customers, and arrows across both groups', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ok({
      customers: [
        { id: 'c1', firstName: 'Billing', lastName: 'One', phone: '9415550101', address: '1 Bay St' },
        { id: 'c2', firstName: 'Billing', lastName: 'Two', phone: '9415550102', address: '2 Bay St' },
      ],
      total: 2,
    })));
    const { onClose, onNavigate } = renderFinder();
    const input = screen.getByRole('searchbox', { name: 'Search pages' });

    // Query matching both pages ("Recovery" / "Invoices" / "Payers") and customers
    fireEvent.change(input, { target: { value: 'Billing' } });
    await act(async () => { vi.advanceTimersByTime(200); });
    const allLinks = screen.getAllByRole('link');
    const firstCustomerIdx = allLinks.findIndex((a) => a.getAttribute('href') === '/admin/customers?customerId=c1');
    expect(firstCustomerIdx).toBeGreaterThan(0);

    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(allLinks[0]).toHaveFocus();
    fireEvent.keyDown(document.activeElement, { key: 'End' });
    expect(allLinks[allLinks.length - 1]).toHaveFocus();
    fireEvent.keyDown(document.activeElement, { key: 'ArrowUp' });
    expect(allLinks[firstCustomerIdx]).toHaveFocus();

    // Query matching NO pages, only multiple customers -> Enter must NOT open a customer
    fireEvent.change(input, { target: { value: 'Zzzperson' } });
    await act(async () => { vi.advanceTimersByTime(200); });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onClose).not.toHaveBeenCalled();
    expect(onNavigate).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(screen.getByRole('link', { name: /Billing One/ })).toHaveFocus();
  });

  it('skips customer lookup when customers destination is not accessible, and supports technician-trimmed rows', async () => {
    const fetchMock = vi.fn(async () => ok({
      customers: [{ id: 'tech-c1', firstName: 'Field', lastName: 'Homeowner', phone: '9415550333', address: '300 Gulf Dr' }],
      total: 1,
    }));
    vi.stubGlobal('fetch', fetchMock);

    const restricted = renderFinder({ groups: [{ id: 'daily', label: 'Daily', items: [{ id: 'schedule', path: '/admin/schedule', label: 'Schedule', icon: () => null }] }] });
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search pages' }), { target: { value: 'Field' } });
    await act(async () => { vi.advanceTimersByTime(300); });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.queryByRole('heading', { name: 'Customers' })).not.toBeInTheDocument();
    restricted.unmount();

    renderFinder({ role: 'technician' });
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search pages' }), { target: { value: 'Field' } });
    await act(async () => { vi.advanceTimersByTime(200); });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const link = screen.getByRole('link', { name: /Field Homeowner/ });
    expect(link).toHaveAttribute('href', '/admin/customers?customerId=tech-c1');
    expect(link).toHaveTextContent('(941) 555-0333 · 300 Gulf Dr');
  });
});
