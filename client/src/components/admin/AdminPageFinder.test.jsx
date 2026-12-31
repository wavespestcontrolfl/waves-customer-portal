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
  it('names each page once and counts pins only when there are some', () => {
    vi.stubGlobal('fetch', vi.fn(async () => ok({ pins: [] })));
    renderFinder();
    expect(screen.getByRole('link', { name: 'Schedule' })).toBeVisible();
    expect(screen.queryByText(/of 3 pinned/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Pin Schedule' }));
    expect(screen.getByText('1 of 3 pinned')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Unpin Schedule' }));
    expect(screen.queryByText(/of 3 pinned/)).toBeNull();
  });

  it('says what a search leaves out: past visits and archived quotes', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ok({ services: [], estimates: [] })));
    renderFinder();
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'Nobody' } });
    fireEvent.click(screen.getByRole('button', { name: 'Visits' }));
    await act(() => vi.advanceTimersByTimeAsync(200));
    expect(screen.getByText('No matching upcoming visits.')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Quotes' }));
    await act(() => vi.advanceTimersByTimeAsync(200));
    expect(screen.getByText('No matching quotes. Archived quotes are not searched.')).toBeVisible();
  });

  it('sets names that only sound like the typed one apart from the matches', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ok({
      customers: [{ id: 'c1', firstName: 'Fixture', lastName: 'Alpha' }, { id: 'c2', firstName: 'Fixcher', lastName: 'Alpha', approximate: true }],
      total: 1,
    })));
    renderFinder();
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search pages' }), { target: { value: 'Fixture' } });
    await act(async () => { vi.advanceTimersByTime(200); });
    const divider = screen.getByRole('separator', { name: 'Did you mean' });
    const [exact, alike] = screen.getAllByRole('link', { name: /Alpha/ });
    expect(exact.compareDocumentPosition(divider) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(divider.compareDocumentPosition(alike) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.queryByText(/^Showing/)).toBeNull();
  });

  it('shows every name that only sounds like the typed one', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ok({
      customers: Array.from({ length: 8 }, (_, i) => ({ id: `c${i}`, firstName: 'Fixcher', lastName: `Alpha${i}`, approximate: true })), total: 0,
    })));
    renderFinder();
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search pages' }), { target: { value: 'Fixture' } });
    await act(async () => { vi.advanceTimersByTime(200); });
    expect(screen.getAllByRole('link', { name: /Alpha/ })).toHaveLength(8);
  });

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
    // The finder opens focused, so its gray word is already up.
    expect(input).toHaveAttribute('placeholder', 'Search');

    fireEvent.change(input, { target: { value: ' a ' } });
    await act(async () => { vi.advanceTimersByTime(300); });
    expect(fetchMock).not.toHaveBeenCalled();

    fireEvent.change(input, { target: { value: '  Fixture  ' } });
    expect(screen.getByText('Searching customers…')).toBeVisible();
    expect(fetchMock).not.toHaveBeenCalled();

    await act(async () => { vi.advanceTimersByTime(200); });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe('/api/admin/customers?search=Fixture&limit=5&page=1&view=compact&suggest=1');

    const links = screen.getAllByRole('link', { name: /Fixture Alpha/ });
    expect(links).toHaveLength(2);
    expect(links[0]).toHaveAttribute('href', '/admin/customers?customerId=cust%2F1');
    expect(links[0]).toHaveTextContent('(941) 555-0100');
    expect(links[0]).toHaveTextContent('Matched home: 9 Oak Ave, Venice');
    expect(links[1]).toHaveAttribute('href', '/admin/customers?customerId=cust-2');
    expect(links[1]).toHaveTextContent('Service contact (Pat) (941) 555-0199');
    expect(links[1]).toHaveTextContent('200 Pine Rd, Bradenton, FL 34205');
    expect(screen.getByText('Showing 2 of 8')).toBeVisible();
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
    expect(screen.queryByRole('button', { name: 'Quotes' })).not.toBeInTheDocument();
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search pages' }), { target: { value: 'Field' } });
    await act(async () => { vi.advanceTimersByTime(200); });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const link = screen.getByRole('link', { name: /Field Homeowner/ });
    expect(link).toHaveAttribute('href', '/admin/customers?customerId=tech-c1');
    expect(link).toHaveTextContent('(941) 555-0333 · 300 Gulf Dr');
  });

  it('keeps the query, cancels stale requests and resolves a visit on its own day', async () => {
    let complete;
    const fetchMock = vi.fn((url) => url.includes('customers?') ? new Promise((done) => { complete = done; })
      : ok({ services: [{ id: 'v/2', customerName: 'Jamie Reed', scheduledDate: '2026-12-24',
        windowStart: '09:00:00', serviceType: 'Pest', address: '19 Oak Ave' }] }));
    vi.stubGlobal('fetch', fetchMock);
    const { onClose } = renderFinder();
    const input = screen.getByRole('searchbox');
    fireEvent.change(input, { target: { value: 'Oak Ave' } });
    await act(() => vi.advanceTimersByTimeAsync(220));
    fireEvent.click(screen.getByRole('button', { name: 'Visits' }));
    expect(fetchMock.mock.calls[0][1].signal.aborted).toBe(true);
    expect(input).toHaveValue('Oak Ave');
    await act(() => vi.advanceTimersByTimeAsync(220));
    await act(async () => complete(ok({ customers: [{ firstName: 'Stale', id: 'old' }] })));
    expect(screen.queryByText('Stale')).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1][0]).toBe('/api/admin/schedule/list?search=Oak%20Ave&limit=5&page=1');
    const visit = screen.getByRole('link', { name: /Jamie Reed.*Dec 24.*9:00 AM.*Pest.*19 Oak Ave/ });
    expect(visit).toHaveAttribute('href', '/admin/dispatch?tab=schedule&date=2026-12-24&appointment=v%2F2');
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(visit).toHaveFocus();
    fireEvent.click(visit);
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('queries quotes only on request and never links to a public token', async () => {
    const estimates = Array.from({ length: 6 }, (_, i) => ({
      id: 'e/' + i, customerName: 'Jamie Reed', address: 'Bayside', token: 'private', status: 'sent',
    }));
    const fetchMock = vi.fn(async () => ok({ estimates }));
    vi.stubGlobal('fetch', fetchMock);
    renderFinder();
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'Jamie' } });
    fireEvent.click(screen.getByRole('button', { name: 'Quotes' }));
    await act(() => vi.advanceTimersByTimeAsync(250));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe('/api/admin/estimates?search=Jamie&limit=6&page=1');
    const quotes = screen.getAllByRole('link', { name: /Jamie Reed.*Bayside.*sent/ });
    expect(quotes).toHaveLength(5);
    expect(quotes[1]).toHaveAttribute('href', '/admin/pipeline?tab=estimates&selectedQuote=e%2F1');
    expect(screen.getByText(/Showing the first 5/)).toBeVisible();
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: '' } });
    expect(screen.queryByRole('link')).toBeNull();
  });

  it.each([
    ['customers', null, (id) => ({ id, firstName: `Match ${id}` }), true],
    ['estimates', 'Quotes', (id) => ({ id, customerName: `Match ${id}` }), false],
  ])('Load reaches every one of the %s, once each', async (key, category, rowOf, counted) => {
    const all = Array.from({ length: 73 }, (_, at) => rowOf(`r${at}`));
    let down = false;
    const fetchMock = vi.fn(async (url) => {
      if (down) throw new TypeError('Failed to fetch');
      const params = new URL(url, 'http://x').searchParams;
      const [page, limit] = [Number(params.get('page')), Number(params.get('limit'))];
      return ok({ [key]: all.slice((page - 1) * limit, page * limit), ...(counted && { total: all.length }) });
    });
    vi.stubGlobal('fetch', fetchMock);
    renderFinder();
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'Match' } });
    if (category) fireEvent.click(screen.getByRole('button', { name: category }));
    await act(() => vi.advanceTimersByTimeAsync(250));
    const matches = () => screen.getAllByRole('link', { name: /Match r/ });
    const load = async () => { fireEvent.click(screen.getByRole('button', { name: 'Load' })); await act(() => vi.advanceTimersByTimeAsync(10)); };
    expect(matches()).toHaveLength(5);
    down = true;
    await load();
    expect(screen.getByRole('alert')).toHaveTextContent('Could not load more. Try again.');
    expect(matches()).toHaveLength(5);
    down = false;
    await load();
    expect(matches()).toHaveLength(50);
    expect(screen.getByText(counted ? 'Showing 50 of 73' : 'Showing the first 50')).toBeVisible();
    await load();
    expect(matches().map((link) => link.textContent)).toEqual(all.map(({ id }) => `Match ${id}`));
    expect(screen.queryByRole('button', { name: 'Load' })).toBeNull();
  });

  it('reuses only the last matching results per category for 15 seconds while open', async () => {
    const fetchMock = vi.fn(async (url) => url.includes('estimates')
      ? ok({ estimates: [{ id: 'q', customerName: 'Quote match' }] })
      : ok({ customers: [{ id: 'a', firstName: 'Customer match' }] }));
    vi.stubGlobal('fetch', fetchMock);
    const view = renderFinder();
    const input = screen.getByRole('searchbox');
    const run = (ms = 200) => act(() => vi.advanceTimersByTimeAsync(ms));
    const type = (value) => fireEvent.change(screen.getByRole('searchbox'), { target: { value } });
    const category = (name) => fireEvent.click(screen.getByRole('button', { name }));
    type('Person');
    await run();
    category('Quotes');
    await run();
    expect(screen.getByText('Quote match')).toBeVisible();
    category('People & pages');
    expect(screen.getByText('Customer match')).toBeVisible();
    expect(screen.queryByText('Quote match')).toBeNull();
    await run();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    input.focus();
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(input).not.toHaveFocus();
    expect(view.onClose).not.toHaveBeenCalled();
    await run(15_001);
    category('Quotes');
    expect(screen.queryByText('Quote match')).toBeNull();
    await run();
    expect(fetchMock).toHaveBeenCalledTimes(3);
    type('Other');
    expect(screen.queryByText('Quote match')).toBeNull();
    await run();
    expect(fetchMock).toHaveBeenCalledTimes(4);
    view.unmount();
    renderFinder();
    type('Other');
    category('Quotes');
    await run();
    expect(fetchMock).toHaveBeenCalledTimes(5);
  });

  it('drops prior results when the staff account changes and retries empty searches', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(ok({ customers: [{ id: 'a', firstName: 'Old result' }] }))
      .mockResolvedValue(ok({ customers: [] }));
    vi.stubGlobal('fetch', fetchMock);
    const tree = (id) => <MemoryRouter><AdminNavigationProvider enabled user={{ id, role: 'admin' }}>
      <AdminPageFinder onClose={vi.fn()} />
    </AdminNavigationProvider></MemoryRouter>;
    const view = render(tree('a'));
    const search = async (value) => {
      fireEvent.change(screen.getByRole('searchbox'), { target: { value } });
      await act(() => vi.advanceTimersByTimeAsync(200));
    };
    await search('Name');
    expect(screen.getByText('Old result')).toBeVisible();
    view.rerender(tree('b'));
    expect(screen.getByRole('searchbox')).toHaveValue('');
    await search('Name');
    expect(screen.queryByText('Old result')).toBeNull();
    await search('');
    await search('Name');
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });
});
