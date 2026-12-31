// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import SecondContactSection from './SecondContactSection';
import ContactRequestReview from './ContactRequestReview';

const ASK = { id: 'r1', name: 'Robin Sample', relationship: 'spouse_partner', phone: '+19415550142', email: 'robin@example.com' };
const base = { customerId: 'c1', contacts: [{ name: 'Lee Sample', relationship: 'tenant' }], request: null, canAsk: true, canDecide: false };
const PATH = '/admin/visit-customer-info/svc-1/contact';
const posts = (request) => request.mock.calls.filter(([, o]) => o?.method === 'POST').map(([path, o]) => [path, JSON.parse(o.body)]);
const click = async (name) => fireEvent.click(await screen.findByRole('button', { name }));
const type = (label, value) => fireEvent.change(screen.getByLabelText(label), { target: { value } });

describe('second contact on a visit', () => {
  afterEach(cleanup);

  it('a technician asks, sees it waiting, and can take it back', async () => {
    const request = vi.fn(async (path, options) => {
      if (!options) return { contact: base };
      return { contact: path.endsWith('/withdraw') ? base : { ...base, canAsk: false, request: { ...ASK, mine: true } } };
    });
    render(<SecondContactSection request={request} serviceId="svc-1" />);
    expect(await screen.findByText('Lee Sample')).toBeTruthy();
    await click('Add second contact');
    expect(screen.getByRole('button', { name: 'Send to the office' }).disabled).toBe(true);
    type('Name', 'Robin Sample');
    type('Phone', '941-555-0142');
    type('Who are they to the customer?', 'spouse_partner');
    await click('Send to the office');
    expect(await screen.findByText(/Waiting for the office: Robin Sample/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Approve|Reject/ })).toBeNull();
    await click('Take it back');
    await click('Keep it');
    expect(posts(request)).toHaveLength(1);
    await click('Take it back');
    await click('Yes, take it back');
    expect(await screen.findByText('Taken back. Nothing was saved.')).toBeTruthy();
    expect(posts(request)).toEqual([
      [PATH, { name: 'Robin Sample', phone: '941-555-0142', email: '', relationship: 'spouse_partner', customerId: 'c1' }],
      [`${PATH}/withdraw`, { requestId: 'r1' }],
    ]);
  });

  it('an answer that cannot be read keeps the typing, or shows the ask when it did go through', async () => {
    let contact = base;
    const request = vi.fn(async (_path, options) => (options ? {} : { contact }));
    render(<SecondContactSection request={request} serviceId="svc-1" />);
    await click('Add second contact');
    type('Name', 'Robin Sample');
    type('Phone', '941-555-0142');
    type('Who are they to the customer?', 'spouse_partner');
    await click('Send to the office');
    expect(await screen.findByText(/Couldn't tell if that went through/)).toBeTruthy();
    expect(screen.getByLabelText('Name').value).toBe('Robin Sample');
    contact = { ...base, canAsk: false, request: { ...ASK, mine: true } };
    await click('Send to the office');
    expect(await screen.findByText(/Waiting for the office: Robin Sample/)).toBeTruthy();
    expect(screen.queryByLabelText('Name')).toBeNull();
  });

  it("another customer's contacts are not shown when the visit moved meanwhile", async () => {
    render(<SecondContactSection request={vi.fn(async () => ({ contact: base }))} serviceId="svc-1" customerId="c2" />);
    expect(await screen.findByRole('button', { name: 'Load again' })).toBeTruthy();
    expect(screen.queryByText('Lee Sample')).toBeNull();
  });

  it("an answer that names another customer shows none of its contacts and reads the card again", async () => {
    const onMoved = vi.fn();
    const moved = { ...base, customerId: 'c2', contacts: [{ name: 'Other Person', relationship: 'tenant' }] };
    const request = vi.fn(async (_path, options) => ({ contact: options ? moved : base }));
    render(<SecondContactSection request={request} serviceId="svc-1" customerId="c1" onMoved={onMoved} />);
    await click('Add second contact');
    type('Name', 'Robin Sample');
    type('Phone', '941-555-0142');
    type('Who are they to the customer?', 'spouse_partner');
    await click('Send to the office');
    expect(await screen.findByText(/now belongs to another customer/)).toBeTruthy();
    expect(screen.queryByText('Other Person')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Add second contact' })).toBeNull();
    expect(screen.queryByText('Sent. The office will check it.')).toBeNull();
    expect(onMoved).toHaveBeenCalledTimes(1);
  });

  it("another technician's ask cannot be taken back here, and a refused ask keeps the typing", async () => {
    let contact = { ...base, canAsk: false, request: { id: 'r1', name: 'Robin Sample', relationship: 'tenant', mine: false } };
    const request = vi.fn(async (_path, options) => {
      if (options) throw Object.assign(new Error('That phone or email is already on this account.'), { status: 400 });
      return { contact };
    });
    const { unmount } = render(<SecondContactSection request={request} serviceId="svc-1" />);
    await screen.findByText(/Waiting for the office/);
    expect(screen.queryByRole('button')).toBeNull();
    unmount();
    contact = base;
    render(<SecondContactSection request={request} serviceId="svc-1" />);
    await click('Add second contact');
    type('Name', 'Robin Sample');
    type('Phone', '941-555-0100');
    type('Who are they to the customer?', 'other');
    await click('Send to the office');
    expect((await screen.findByRole('alert')).textContent).toMatch(/already on this account/);
    expect(screen.getByLabelText('Name').value).toBe('Robin Sample');
  });
});

describe('an admin decides', () => {
  afterEach(cleanup);
  const server = (over = {}) => vi.fn(async (path, options) => {
    if (path === '/admin/contact-requests?customerId=c1') return { request: ASK };
    if (options) return over.decide ? over.decide() : { approved: true };
    return over.plan || { request: ASK, version: path.includes('email=1') ? 'with-email' : 'no-email', effects: ['Nothing is sent now.'] };
  });

  it('approving takes two taps, and sends the email only when ticked', async () => {
    const request = server();
    const onDecided = vi.fn();
    render(<ContactRequestReview request={request} customerId="c1" onDecided={onDecided} />);
    await click('Check and approve');
    expect(await screen.findByText('Nothing is sent now.')).toBeTruthy();
    expect(posts(request)).toEqual([]);
    expect(screen.getByRole('switch').getAttribute("aria-checked")).toBe(String(false));
    fireEvent.click(screen.getByRole('switch'));
    await waitFor(() => expect(screen.getByRole('switch').getAttribute("aria-checked")).toBe(String(true)));
    await click('Approve');
    expect(await screen.findByText('Robin Sample is now a contact.')).toBeTruthy();
    expect(posts(request)).toEqual([['/admin/contact-requests/r1/approve', { version: 'with-email', includeEmail: true }]]);
    expect(onDecided).toHaveBeenCalledTimes(1);
  });

  it('an approval whose answer cannot be read is not called done', async () => {
    render(<ContactRequestReview request={server({ decide: () => ({}) })} ask={ASK} />);
    await click('Check and approve');
    await click('Approve');
    expect(await screen.findByText(/Couldn't tell if that went through/)).toBeTruthy();
    expect(screen.queryByText(/is now a contact/)).toBeNull();
  });

  it('a refused approval goes back to the first tap and says why', async () => {
    const request = server({ decide: () => { throw Object.assign(new Error('Something on this account changed, so nothing was saved. Check it again.'), { status: 409 }); } });
    render(<ContactRequestReview request={request} ask={ASK} />);
    await click('Check and approve');
    await click('Approve');
    expect((await screen.findByRole('alert')).textContent).toMatch(/nothing was saved/);
    expect(screen.getByRole('button', { name: 'Check and approve' })).toBeTruthy();
  });

  it('a request that no longer fits can only be rejected, and rejecting asks first', async () => {
    const onDecided = vi.fn();
    const request = server({ plan: { request: ASK, problem: 'This account already has three contacts.' } });
    const { container } = render(<ContactRequestReview request={request} ask={ASK} onDecided={onDecided} />);
    await click('Check and approve');
    expect(await screen.findByText(/three contacts/)).toBeTruthy();
    // Three actions stay on one line and swipe.
    const row = screen.getByRole('group', { name: 'Contact decision' });
    expect(row.querySelectorAll('button')).toHaveLength(3);
    expect(row.style.flexWrap).toBe('nowrap');
    expect(row.style.overflowX).toBe('auto');
    expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull();
    await click('Reject');
    expect(await screen.findByText(/phone and email entered at the visit are cleared/)).toBeTruthy();
    await click('Keep it');
    expect(posts(request)).toEqual([]);
    await click('Reject');
    await click('Reject contact');
    // The handled request leaves the visit card at once, buttons included.
    await waitFor(() => expect(container.innerHTML).toBe(''));
    expect(onDecided).toHaveBeenCalledWith('Rejected. Nothing was saved.');
  });

  it('a request someone else already handled leaves the screen instead of keeping dead buttons', async () => {
    const closed = () => { throw Object.assign(new Error('This request was already handled.'), { status: 409, details: { code: 'request_closed' } }); };
    let open = ASK;
    const request = vi.fn(async (path) => (path.startsWith('/admin/contact-requests?') ? { request: open } : closed()));
    const onDecided = vi.fn();
    render(<ContactRequestReview request={request} customerId="c1" onDecided={onDecided} />);
    await screen.findByRole('button', { name: 'Check and approve' });
    open = null;
    await click('Check and approve');
    expect(await screen.findByText(/already handled, so nothing was changed/)).toBeTruthy();
    expect(screen.queryByRole('button')).toBeNull();
    expect(onDecided).toHaveBeenCalledTimes(1);
  });

  it('on a visit, a handled request brings back the contacts and Add', async () => {
    let contact = { ...base, canAsk: false, canDecide: true, request: { ...ASK, mine: false } };
    const request = vi.fn(async (path) => {
      if (path === PATH) return { contact };
      contact = { ...base, canDecide: true };
      throw Object.assign(new Error('This request was already handled.'), { status: 409, details: { code: 'request_closed' } });
    });
    render(<SecondContactSection request={request} serviceId="svc-1" />);
    await click('Check and approve');
    expect(await screen.findByRole('button', { name: 'Add second contact' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Reject' })).toBeNull();
    expect(screen.getByRole('status').textContent).toMatch(/already handled/);
  });

  it('shows nothing on a customer page with no request', async () => {
    const { container } = render(<ContactRequestReview request={vi.fn(async () => ({ request: null }))} customerId="c1" />);
    await waitFor(() => expect(container.innerHTML).toBe(''));
  });
});
