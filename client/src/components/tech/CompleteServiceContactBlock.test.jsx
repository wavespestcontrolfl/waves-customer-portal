// @vitest-environment jsdom
import React from 'react';
import { MemoryRouter, Outlet, Route, Routes } from 'react-router-dom';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { clearEmailDrafts, loadEmailDrafts, updateEmailDrafts } from '../../lib/emailDrafts';
import { AdminPortalShellContext } from './fieldPortal';
import { VisitBody, SheetHeader } from './FastCompleteParts';
import { CustomerRecordContext, VisitDetailsContext } from './FastCompleteHeaderParts';
import CompleteServiceContactBlock from './CompleteServiceContactBlock';

vi.mock('../../hooks/useIsMobile', () => ({ default: () => false }));

const staff = { id: 'test-operator', role: 'admin' };
const service = {
  id: 'test-visit', customerId: 'customer/1', customerName: 'Pat Example', serviceType: 'Pest Control',
  customerPhone: '+19415550124', customerEmail: 'pat@example.com', gateWaypoint: { lat: 27, lng: -82 },
  address: '123 Example Ln',
};
function mount(props = {}, user = staff, details = null) {
  return render(
    <MemoryRouter>
      <Routes>
        <Route element={<Outlet context={{ user }} />}>
          <Route index element={<AdminPortalShellContext.Provider value="admin-shell-v2">
            <VisitDetailsContext.Provider value={details}><CompleteServiceContactBlock service={service} {...props} /></VisitDetailsContext.Provider>
          </AdminPortalShellContext.Provider>} />
        </Route>
      </Routes>
    </MemoryRouter>,
  );
}
beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ success: true, customers: [] }) })));
});
afterEach(() => {
  cleanup();
  clearEmailDrafts();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('Admin Complete Service', () => {
  test('opens the current Customer 360 separately and keeps the visitor entrance in directions', () => {
    mount({ visit: { serviceType: 'Lawn Care', customerName: 'Pat Jones', address: { line1: '5 Example St', city: 'Bradenton' } } });
    for (const name of ['Pat Jones', 'Lawn Care']) {
      const link = screen.getByRole('link', { name });
      expect(link.getAttribute('href')).toBe('/admin/customers?customerId=customer%2F1');
      expect(link.target).toBe('_blank');
      expect(link.rel).toContain('noopener');
    }
    const address = screen.getByRole('link', { name: '5 Example St, Bradenton' });
    expect(new URL(address.href).searchParams.get('waypoints')).toBe('27,-82');
  });

  test('opens the customer over the form where the page can hold it', () => {
    const openRecord = vi.fn();
    render(<MemoryRouter><AdminPortalShellContext.Provider value="admin-shell-v2"><CustomerRecordContext.Provider value={openRecord}>
      <CompleteServiceContactBlock service={service} />
    </CustomerRecordContext.Provider></AdminPortalShellContext.Provider></MemoryRouter>);
    expect(screen.queryByRole('link', { name: 'Pat Example' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Pat Example' }));
    expect(openRecord).toHaveBeenCalledWith('customer/1');
  });

  test('uses the Waves call confirmation and targets the portal text composer without sending on open', async () => {
    mount();
    expect(document.querySelector('a[href^="tel:"],a[href^="mailto:"]')).toBeNull();
    const text = new URL(screen.getByRole('link', { name: 'Text' }).href);
    expect(text.pathname).toBe('/admin/communications');
    expect(Object.fromEntries(text.searchParams)).toEqual({ phone: service.customerPhone, action: 'sms', customerId: service.customerId });
    expect(text.hash).toBe('#tab=sms');
    const call = screen.getByRole('button', { name: /Call .* via Waves/ });
    expect(call.textContent).toBe('Call');
    fireEvent.click(call);
    const question = () => screen.getByRole('dialog', { name: 'Confirmation' });
    expect(question().textContent).toContain('Waves will call your phone first');
    await act(async () => { fireEvent.click(within(question()).getByRole('button', { name: 'Cancel' })); });
    expect(fetch).not.toHaveBeenCalled();
    fireEvent.click(call);
    await act(async () => { fireEvent.click(within(question()).getByRole('button', { name: 'Call' })); });
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, options] = fetch.mock.calls[0];
    expect(url).toMatch(/\/admin\/communications\/call$/);
    expect(JSON.parse(options.body)).toMatchObject({ to: service.customerPhone, customerIdHint: service.customerId });
  });

  test('prefills the portal composer and clears just an untouched prefill on close', () => {
    mount();
    fireEvent.click(screen.getByRole('button', { name: 'Email pat@example.com' }));
    expect(screen.getByRole('dialog', { name: 'New email' })).toBeTruthy();
    expect(screen.getByDisplayValue('pat@example.com').id).toBe('email-compose-to');
    // Opening sends nothing: the one request reads the signature to show.
    expect(fetch.mock.calls.map(([url, options]) => [url, options?.method])).toEqual([['/api/admin/email/signature', undefined]]);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(loadEmailDrafts(staff.id).drafts.compose.to).toBe('');
  });

  test.each([
    ['a file still uploading', () => {}],
    ['an attached file', async (finish) => finish({ ok: true, json: async () => ({ file: { id: 'f1', name: 'plan.pdf', size: 2048 } }) })],
  ])('a new email holding only %s keeps its recipient and is never handed to another customer', async (_, settle) => {
    let finish;
    fetch.mockImplementation((url) => (String(url).endsWith('/email/files')
      ? new Promise((resolve) => { finish = resolve; }) : Promise.resolve({ ok: true, json: async () => ({ customers: [] }) })));
    const { unmount } = mount();
    const session = loadEmailDrafts(staff.id);
    fireEvent.click(screen.getByRole('button', { name: 'Email pat@example.com' }));
    await act(async () => { fireEvent.change(document.querySelector('[role=dialog] .ask-bar input[type=file]'), { target: { files: [new File(['x'], 'plan.pdf')] } }); });
    await act(async () => { await settle(finish); });
    fireEvent.click(screen.getAllByRole('button', { name: 'Close' })[0]);
    expect(session.drafts.compose.to).toBe('pat@example.com');
    unmount();
    mount({ service: { ...service, customerEmail: 'sam@example.com' } });
    fireEvent.click(screen.getByRole('button', { name: 'Email sam@example.com' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByText(/existing draft/)).toBeTruthy();
    expect(session.drafts.compose.to).toBe('pat@example.com');
  });

  test('Undo brings an email to the customer back unsent; leaving the visit sends it', async () => {
    const sent = () => fetch.mock.calls.filter(([url]) => String(url).endsWith('/email/send')).length;
    const { unmount } = mount();
    fireEvent.click(screen.getByRole('button', { name: 'Email pat@example.com' }));
    fireEvent.change(screen.getByLabelText(/^Message/), { target: { value: 'On our way' } });
    const send = () => fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    send();
    expect(screen.queryByRole('dialog')).toBeNull();
    // Inside the block, so the visit sheet's Tab order reaches it.
    expect(screen.getByRole('group', { name: 'Contact customer' }).contains(screen.getByRole('button', { name: 'Undo' }))).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    expect(screen.getByLabelText(/^Message/).value).toBe('On our way');
    send();
    expect(sent()).toBe(0);
    await act(async () => { unmount(); });
    expect(sent()).toBe(1);
  });

  test('preserves a different recipient’s draft', () => {
    const session = loadEmailDrafts(staff.id);
    const draft = { to: 'someone@example.com', subject: 'Earlier email', body: 'Unsaved text' };
    updateEmailDrafts(session, existing => ({ ...existing, compose: draft }));
    mount();
    fireEvent.click(screen.getByRole('button', { name: /Email pat/ }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByText(/existing draft/)).toBeTruthy();
    expect(session.drafts.compose).toEqual(draft);
  });

  test('does not restore stale schedule contacts over an explicitly empty live contact', () => {
    mount({ contact: { phone: null, email: null } });
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.queryByRole('link', { name: 'Text' })).toBeNull();
  });

  test('Details follows Call, Text and Email, and stays when the customer has no phone or email', () => {
    const open = vi.fn();
    mount({}, staff, { open });
    const row = screen.getByRole('group', { name: 'Contact customer' });
    expect([...row.querySelectorAll('a,button')].map((el) => el.textContent.trim().slice(0, 7))).toEqual(['Call', 'Text', 'Emailpa', 'Details']);
    cleanup();
    mount({ contact: { phone: null, email: null } }, staff, { open });
    fireEvent.click(screen.getByRole('button', { name: 'Details' }));
    expect(open).toHaveBeenCalledTimes(1);
    cleanup();
    mount({}, staff, { open, disabled: true });
    expect(screen.getByRole('button', { name: 'Details' }).disabled).toBe(true);
  });

  test('keeps technician texts scoped and never falls back to the device dialer or mail app', () => {
    mount({}, { id: 'tech', role: 'technician' });
    expect(screen.queryByRole('button')).toBeNull();
    expect(document.querySelector('a[href^="tel:"],a[href^="mailto:"]')).toBeNull();
    const text = new URL(screen.getByRole('link', { name: 'Text' }).href);
    expect(text.searchParams.get('thread')).toBe(service.customerId);
    cleanup();
    mount({ service: { ...service, customerId: null } }, { id: 'tech', role: 'technician' });
    expect(screen.queryByRole('link', { name: 'Text' })).toBeNull();
    expect(screen.queryByRole('link', { name: 'Pat Example' })).toBeNull();
  });

  test('keeps Today and field layouts isolated from the admin header', () => {
    function sheet(shell) {
      return <AdminPortalShellContext.Provider value={shell}>
        <VisitDetailsContext.Provider value={{ open: () => {} }}>
          <SheetHeader title="Complete service" bodyContact service={service} />
          <VisitBody service={service} ctx={{}} />
        </VisitDetailsContext.Provider>
      </AdminPortalShellContext.Provider>;
    }
    const { rerender } = render(sheet(''));
    expect(screen.getByRole('button', { name: 'Pat Example' }).closest('header')).toBeTruthy();
    expect(document.querySelector('.waves-cs-contact')).toBeNull();
    expect(screen.getByRole('button', { name: 'Details' }).closest('.tech-visit-contact')).toBeTruthy();
    rerender(sheet('admin-shell-v2'));
    expect(screen.getByRole('link', { name: 'Pat Example' }).closest('.tech-visit-body')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Details' }).closest('.waves-cs-contact-actions')).toBeTruthy();
  });
});
