// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import BeforeYouGoBox from './BeforeYouGoBox';
import { OnSiteContactSection } from './OnSiteContactRow';

const line = { callId: 'call-1', key: 'access', label: 'Getting in', text: 'Key is under the blue pot.', saidBy: 'Dana (landlord)', saidOn: '2026-12-12', state: 'on_visit' };
const offer = { callId: 'call-1', key: 'contact:ab', label: 'Call to get in', text: '', saidBy: 'Dana', saidOn: '2026-12-12', person: { name: 'Terry Sample', roleLabel: 'Tenant', phone: '(941) 555-0142' } };
const box = (fields = {}) => ({ lines: [], contact: null, offers: [], ...fields });

const signIn = (role) => localStorage.setItem('waves_admin_user', JSON.stringify({ role }));
afterEach(() => { cleanup(); vi.restoreAllMocks(); localStorage.clear(); });

describe('BeforeYouGoBox', () => {
  it('shows nothing when no caller told us anything, and nothing on a 404', async () => {
    const empty = vi.fn().mockResolvedValue(box());
    const { container, rerender } = render(<BeforeYouGoBox visitId="v1" request={empty} />);
    await waitFor(() => expect(empty).toHaveBeenCalled());
    expect(container).toBeEmptyDOMElement();
    const gone = vi.fn().mockRejectedValue(Object.assign(new Error('no'), { status: 404 }));
    rerender(<BeforeYouGoBox visitId="v2" request={gone} />);
    await waitFor(() => expect(gone).toHaveBeenCalled());
    expect(container).toBeEmptyDOMElement();
  });

  it('tells the office which person the technician already sees', async () => {
    signIn('admin');
    render(<BeforeYouGoBox visitId="v1" request={vi.fn().mockResolvedValue(box({ offers: [{ ...offer, techSees: true }] }))} />);
    expect(await screen.findByText('The tech sees this person.')).toBeInTheDocument();
    expect(screen.queryByText(/Techs can't see these/)).not.toBeInTheDocument();
    cleanup();
    // No number: nothing to save, and a name heard wrong can still come off.
    render(<BeforeYouGoBox visitId="v1" request={vi.fn().mockResolvedValue(box({ offers: [{ ...offer, techSees: true, person: { ...offer.person, phone: null } }] }))} />);
    expect(await screen.findByRole('button', { name: /Not needed/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Add to visit/ })).not.toBeInTheDocument();
  });

  it('says so when the notes could not be read', async () => {
    render(<BeforeYouGoBox visitId="v1" request={vi.fn().mockRejectedValue(new Error('offline'))} />);
    expect(await screen.findByText("Couldn't load notes from calls.")).toBeInTheDocument();
    cleanup();
    const request = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(box({ lines: [line] }));
    render(<BeforeYouGoBox visitId="v1" request={request} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('Getting in:')).toBeInTheDocument();
    expect(screen.queryByText("Couldn't load notes from calls.")).not.toBeInTheDocument();
  });

  it('reads again on a refresh, keeps the old notes if that fails, and never lets a slow refresh undo a tap', async () => {
    let answerSlow;
    let answerDuring;
    let answerSave;
    const request = vi.fn()
      .mockResolvedValueOnce(box({ lines: [line] }))
      .mockRejectedValueOnce(new Error('offline'))
      .mockImplementationOnce(() => new Promise((resolve) => { answerSlow = resolve; }))
      .mockImplementationOnce(() => new Promise((resolve) => { answerSave = resolve; }))
      .mockImplementationOnce(() => new Promise((resolve) => { answerDuring = resolve; }));
    const { rerender } = render(<BeforeYouGoBox visitId="v1" request={request} refreshKey="a" />);
    await screen.findByText('Getting in:');
    rerender(<BeforeYouGoBox visitId="v1" request={request} refreshKey="b" />);
    await screen.findByText("Couldn't load notes from calls.");
    expect(screen.getByText('Getting in:')).toBeInTheDocument();
    rerender(<BeforeYouGoBox visitId="v1" request={request} refreshKey="c" />);
    fireEvent.click(screen.getByRole('button', { name: 'Mark a note done or wrong' }));
    fireEvent.click(screen.getByRole('button', { name: 'Done: Getting in' }));
    rerender(<BeforeYouGoBox visitId="v1" request={request} refreshKey="d" />);
    await act(async () => { answerSave(box({ lines: [{ ...line, state: 'done' }] })); });
    await screen.findByText('Getting in (done):');
    await act(async () => { answerDuring(box({ lines: [line] })); });
    await act(async () => { answerSlow(box({ lines: [line] })); });
    expect(screen.getByText('Getting in (done):')).toBeInTheDocument();
  });

  it('shows who said it and the calendar day, and keeps Done and Wrong away until asked for', async () => {
    const request = vi.fn().mockResolvedValueOnce(box({ lines: [line] })).mockResolvedValueOnce(box({ lines: [{ ...line, state: 'done' }] }));
    render(<BeforeYouGoBox visitId="v1" request={request} />);
    expect(await screen.findByText('From a call: Dana (landlord), Dec 12')).toBeInTheDocument();
    expect(screen.getAllByRole('button')).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'Mark a note done or wrong' }));
    fireEvent.click(screen.getByRole('button', { name: 'Done: Getting in' }));
    expect(await screen.findByText('Getting in (done):')).toBeInTheDocument();
    expect(request).toHaveBeenLastCalledWith('/admin/schedule/v1/visit-notes', { method: 'POST', body: JSON.stringify({ callId: 'call-1', key: 'access', action: 'done' }) });
  });

  it('sends the technician to the office for a part it held back', async () => {
    render(<BeforeYouGoBox visitId="v1" request={vi.fn().mockResolvedValue(box({ lines: [{ ...line, text: '', withheld: true }] }))} />);
    expect(await screen.findByText('Ask the office about this note.')).toBeInTheDocument();
    cleanup();
    render(<BeforeYouGoBox visitId="v1" request={vi.fn().mockResolvedValue(box({ lines: [{ ...line, withheld: true, heldCode: true }, { ...line, key: 'pets', label: 'Pets', saidOn: '2026-12-14' }] }))} />);
    expect(await screen.findByText('This note mentions a code. Ask the office.')).toBeInTheDocument();
    expect(screen.getByText('Dana (landlord), Dec 14')).toBeInTheDocument();
  });

  it("tells the technician when part of the contact's note was held back", async () => {
    const contact = { callId: 'call-1', key: 'contact:ab', name: 'Terry Sample', text: '', withheld: true, heldCode: true, saidBy: 'Dana', saidOn: '2026-12-12', confirmed: false };
    render(<BeforeYouGoBox visitId="v1" request={vi.fn().mockResolvedValue(box({ contact }))} />);
    expect(await screen.findByText('This note mentions a code. Ask the office.')).toBeInTheDocument();
  });

  it('a technician in visit Details gets no office button; the office does', async () => {
    const contact = { callId: 'call-1', key: 'contact:ab', name: 'Terry Sample', text: '', saidBy: 'Dana', saidOn: '2026-12-12', confirmed: false };
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => ({ ok: true, json: async () => box({ contact }) }));
    signIn('technician');
    render(<OnSiteContactSection service={{ id: 'v1' }} canMessage={false} />);
    await screen.findByText('Call to get in');
    expect(screen.queryByRole('button', { name: 'Mark confirmed' })).not.toBeInTheDocument();
    cleanup();
    signIn('admin');
    render(<OnSiteContactSection service={{ id: 'v1' }} canMessage />);
    expect(await screen.findByRole('button', { name: 'Mark confirmed' })).toBeInTheDocument();
  });

  it('writes the name once: the contact card has it, and a confirmed contact with nothing to add leaves no box', async () => {
    const contact = { callId: 'call-1', key: 'contact:ab', name: 'Terry Sample', text: 'Lives there.', saidBy: 'Dana', saidOn: '2026-12-12', confirmed: false };
    const { container } = render(<BeforeYouGoBox visitId="v1" nameShown request={vi.fn().mockResolvedValue(box({ contact }))} />);
    expect(await screen.findByText('Lives there.')).toBeInTheDocument();
    expect(screen.getByText(/Not confirmed yet/)).toBeInTheDocument();
    expect(container).not.toHaveTextContent('Terry Sample');
    cleanup();
    const request = vi.fn().mockResolvedValue(box({ contact: { ...contact, text: '', confirmed: true } }));
    const quiet = render(<BeforeYouGoBox visitId="v1" nameShown request={request} />);
    await waitFor(() => expect(request).toHaveBeenCalled());
    expect(quiet.container).toBeEmptyDOMElement();
  });

  it('never draws a suggestion outside the office, even if one is sent', async () => {
    signIn('technician');
    render(<BeforeYouGoBox visitId="v1" request={vi.fn().mockResolvedValue(box({ lines: [line], offers: [offer] }))} />);
    await screen.findByText('Getting in:');
    expect(screen.queryByText(/Terry Sample/)).not.toBeInTheDocument();
  });

  it('keeps the old answer and says why when a tap is refused', async () => {
    const request = vi.fn().mockResolvedValueOnce(box({ offers: [offer] })).mockRejectedValueOnce(new Error('This visit already has an on-site contact.'));
    signIn('admin');
    render(<BeforeYouGoBox visitId="v1" request={request} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Add to visit: Terry Sample' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('This visit already has an on-site contact.');
    expect(screen.getByText(/Terry Sample/)).toBeInTheDocument();
  });

  it('drops an answer that arrives after the screen moved to another visit', async () => {
    let answerFirst;
    const request = vi.fn((path) => (path.includes('/v1/') ? new Promise((resolve) => { answerFirst = resolve; }) : Promise.resolve(box())));
    const { container, rerender } = render(<BeforeYouGoBox visitId="v1" request={request} />);
    rerender(<BeforeYouGoBox visitId="v2" request={request} />);
    answerFirst(box({ lines: [line] }));
    await waitFor(() => expect(request).toHaveBeenCalledTimes(2));
    expect(container).toBeEmptyDOMElement();
  });

  it('shows the office the Call and Text buttons as soon as the contact is added', async () => {
    signIn('admin');
    const saved = { name: 'Terry Sample', phone: '+19415550142', formattedPhone: '(941) 555-0142', role: 'tenant', roleLabel: 'Tenant' };
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce({ ok: true, json: async () => box({ offers: [offer] }) })
      .mockResolvedValueOnce({ ok: true, json: async () => box({ contact: { callId: 'call-1', key: offer.key, name: 'Terry Sample', saidBy: 'Dana', saidOn: '2026-12-12', confirmed: false }, onSiteContact: saved }) });
    render(<OnSiteContactSection service={{ id: 'v1' }} canMessage onMessage={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Add to visit: Terry Sample' }));
    expect(await screen.findByTestId('onsite-contact-row')).toHaveTextContent('Terry Sample');
    expect(screen.getByText(/Not confirmed/)).toBeInTheDocument();
  });
});
