// @vitest-environment jsdom
// The technician's own-line box has the buttons of every other text box (owner 2026-12-23).
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import LineTextBox from './LineTextBox';
import { adminFetch } from '../../utils/admin-fetch';

vi.mock('../../utils/admin-fetch', () => ({ adminFetch: vi.fn() }));

const PHOTO = { url: 'https://example.invalid/gate.png', key: 'fixture/gate', fileName: 'gate.png', size: 4, mimeType: 'image/png', attachmentToken: 'fixture-token' };
const CUSTOMER = { customerId: 'cust-a', phone: '+19415550101' };
const LIBRARY = { links: [{ key: 'l1', name: 'Lawn care page', url: 'wavespestcontrol.com/lawn-care', clause: 'Lawn care', category: 'website' }], labels: [], referralPartners: [], techLinkTextsEnabled: true };
const box = () => screen.getByRole('textbox', { name: 'Message' });
const setup = (props) => {
  const onSend = vi.fn(async () => ({ success: true }));
  render(<LineTextBox heading="Text from your line" to={CUSTOMER} onSend={onSend} onClose={vi.fn()} {...props} />);
  fireEvent.focus(box());
  return onSend;
};
const addPhoto = async () => {
  const picker = screen.getByRole('button', { name: 'Add a photo' }).parentElement.querySelector('input[type="file"]');
  fireEvent.change(picker, { target: { files: [new File(['gate'], 'gate.png', { type: 'image/png' })] } });
  await screen.findByRole('img', { name: 'gate.png' });
};
const openLinks = async () => {
  fireEvent.click(screen.getByRole('button', { name: 'Quick Links' }));
  const sheet = await screen.findByRole('dialog', { name: 'Quick Links' });
  await within(sheet).findByText('Lawn care page');
  return sheet;
};

beforeEach(() => {
  localStorage.setItem('waves_admin_user', JSON.stringify({ id: 'tech-a', role: 'technician' }));
  adminFetch.mockReset();
  adminFetch.mockImplementation(async (path) => {
    if (path === '/admin/communications/link-library') return LIBRARY;
    if (path === '/admin/communications/reservice-link') return { url: 'https://waves.link/l/r1', line: 'Book your free re-service: https://waves.link/l/r1', firstName: 'Avery', lanes: [] };
    if (path === '/admin/communications/rewrite-sms') return { body: 'We are on our way.' };
    return {};
  });
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ attachments: [PHOTO] }), { status: 200, headers: { 'Content-Type': 'application/json' } })));
  URL.createObjectURL = () => 'blob:gate';
  URL.revokeObjectURL = () => {};
});
afterEach(() => { cleanup(); localStorage.clear(); vi.unstubAllGlobals(); });

describe('LineTextBox', () => {
  it.each([['a customer', CUSTOMER], ['an on-site contact', { onSiteVisitId: 'visit-1' }]])('sends %s a photo with no words', async (_who, to) => {
    const onSend = setup({ to });
    await addPhoto();
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(onSend).toHaveBeenCalledWith({ body: '', mediaAttachments: [PHOTO] }));
    expect(await screen.findByText('Sent.')).toBeInTheDocument();
    expect(screen.queryByRole('img', { name: 'gate.png' })).not.toBeInTheDocument();
  });

  it('keeps the words and the photo when the text did not go', async () => {
    setup({ onSend: vi.fn(async () => { throw new Error('Opted out of texts'); }) });
    fireEvent.change(box(), { target: { value: 'On my way' } });
    await addPhoto();
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Opted out of texts');
    expect(box()).toHaveValue('On my way');
    expect(screen.getByRole('img', { name: 'gate.png' })).toBeInTheDocument();
  });

  it('offers a customer the re-service link, and none that the line cannot check', async () => {
    setup();
    const sheet = await openLinks();
    for (const name of ['Reschedule link', 'Review request', 'Card request link', 'Contract signing link', 'Pay balance link']) {
      expect(within(sheet).queryByText(name)).not.toBeInTheDocument();
    }
    fireEvent.click(within(sheet).getByRole('button', { name: 'Text Re-service link' }));
    await waitFor(() => expect(box().value).toContain('https://waves.link/l/r1'));
  });

  it('never cuts a link short: a text over 600 characters stays whole and cannot be sent', async () => {
    const onSend = setup();
    fireEvent.change(box(), { target: { value: 'a'.repeat(590) } });
    fireEvent.click(within(await openLinks()).getByRole('button', { name: 'Text Lawn care page' }));
    expect(box().value).toContain('wavespestcontrol.com/lawn-care');
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(onSend).not.toHaveBeenCalled();
  });

  it('rewrites a text to an on-site contact by the visit, with no phone', async () => {
    setup({ to: { onSiteVisitId: 'visit-1' } });
    fireEvent.change(box(), { target: { value: 'omw' } });
    fireEvent.click(screen.getByRole('button', { name: 'Rewrite message in Waves tone' }));
    await waitFor(() => expect(box()).toHaveValue('We are on our way.'));
    const sent = JSON.parse(adminFetch.mock.calls.find(([p]) => p === '/admin/communications/rewrite-sms')[1].body);
    expect(sent).toEqual({ body: 'omw', onSiteVisitId: 'visit-1', lastInboundMessage: '', recentMessages: [] });
  });
});
