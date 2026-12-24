// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SubscribersView } from './NewsletterTabs';

const subscriber = {
  id: 'subscriber-1',
  email: 'reader@example.com',
  status: 'active',
  source: 'footer',
  subscribed_at: '2030-01-02T15:00:00.000Z',
  bounce_count: 0,
};

function response(body, ok = true, status = 200) {
  return { ok, status, json: vi.fn(async () => body) };
}

function subscriberList() {
  return response({
    subscribers: [subscriber],
    counts: { active: 1, pending: 0, unsubscribed: 0, bounced: 0, all: 1 },
  });
}

describe('Newsletter subscriber dialogs', () => {
  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem('waves_admin_token', 'admin-token');
    vi.stubGlobal('prompt', vi.fn());
    vi.stubGlobal('confirm', vi.fn());
    vi.stubGlobal('alert', vi.fn());
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('adds only after dialog confirmation and preserves the POST payload', async () => {
    let resolvePost;
    const postResponse = new Promise((resolve) => { resolvePost = resolve; });
    const fetchMock = vi.fn((url, options = {}) => {
      if (options.method === 'POST') return postResponse;
      return Promise.resolve(subscriberList());
    });
    vi.stubGlobal('fetch', fetchMock);
    render(<SubscribersView />);

    await screen.findByText('reader@example.com');
    fireEvent.click(screen.getByRole('button', { name: 'Add Subscriber' }));
    let dialog = await screen.findByRole('dialog', { name: 'Add subscriber' });
    fireEvent.change(within(dialog).getByLabelText(/Email address/), {
      target: { value: 'new@example.com' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(fetchMock.mock.calls.some(([, options = {}]) => options.method === 'POST')).toBe(false);

    fireEvent.click(screen.getByRole('button', { name: 'Add Subscriber' }));
    dialog = await screen.findByRole('dialog', { name: 'Add subscriber' });
    fireEvent.change(within(dialog).getByLabelText(/Email address/), {
      target: { value: 'new@example.com' },
    });
    const addButton = within(dialog).getByRole('button', { name: 'Add subscriber' });
    expect(addButton).toHaveAttribute('type', 'submit');
    fireEvent.submit(addButton.closest('form'));
    fireEvent.click(addButton);

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
      '/api/admin/newsletter/subscribers',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ email: 'new@example.com' }),
      }),
    ));
    expect(fetchMock.mock.calls.filter(([, options = {}]) => options.method === 'POST')).toHaveLength(1);
    resolvePost(response({ success: true }));
    expect(await screen.findByText('Added new@example.com.')).toBeInTheDocument();
    expect(prompt).not.toHaveBeenCalled();
  });

  it('asks before re-adding an address that unsubscribed, and says what an add did', async () => {
    const answers = [
      response({ error: 'This address unsubscribed.', code: 'UNSUBSCRIBED', unsubscribedAt: '2030-03-04T15:00:00.000Z' }, false, 409),
      response({ success: true, action: 'resubscribed' }),
      response({ success: true, action: 'already_active' }),
      response({ success: true, action: 'skipped_inactive' }),
    ];
    const fetchMock = vi.fn((url, options = {}) => Promise.resolve(options.method === 'POST' ? answers.shift() : subscriberList()));
    vi.stubGlobal('fetch', fetchMock);
    const posts = () => fetchMock.mock.calls.filter(([, options = {}]) => options.method === 'POST').map(([, options]) => JSON.parse(options.body));
    const openWith = async (email) => {
      fireEvent.click(screen.getByRole('button', { name: 'Add Subscriber' }));
      const dialog = await screen.findByRole('dialog', { name: 'Add subscriber' });
      fireEvent.change(within(dialog).getByLabelText(/Email address/), { target: { value: email } });
      return dialog;
    };
    render(<SubscribersView />);
    await screen.findByText('reader@example.com');

    const dialog = await openWith('gone@example.com');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add subscriber' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('gone@example.com unsubscribed on Mar 4, 2030. Add them again only if they asked.');
    expect(posts()).toEqual([{ email: 'gone@example.com' }]);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Resubscribe' }));
    expect(await screen.findByText('gone@example.com is subscribed again.')).toBeInTheDocument();
    expect(posts()[1]).toEqual({ email: 'gone@example.com', confirmResubscribe: true });

    fireEvent.click(within(await openWith('reader@example.com')).getByRole('button', { name: 'Add subscriber' }));
    expect(await screen.findByText('reader@example.com is already subscribed.')).toBeInTheDocument();

    const paused = await openWith('quiet@example.com');
    fireEvent.click(within(paused).getByRole('button', { name: 'Add subscriber' }));
    expect(await within(paused).findByRole('alert')).toHaveTextContent('Not added: quiet@example.com was paused for not opening.');
    expect(posts()[3]).toEqual({ email: 'quiet@example.com' });
  });

  it('shows a refused address as the server said it, and a fault as a plain retry line', async () => {
    const answers = [
      response({ error: 'Enter a valid email address.' }, false, 400),
      response({ error: 'relation "newsletter_subscribers" does not exist' }, false, 500),
    ];
    vi.stubGlobal('fetch', vi.fn((url, options = {}) => Promise.resolve(options.method === 'POST' ? answers.shift() : subscriberList())));
    render(<SubscribersView />);
    await screen.findByText('reader@example.com');
    fireEvent.click(screen.getByRole('button', { name: 'Add Subscriber' }));
    const dialog = await screen.findByRole('dialog', { name: 'Add subscriber' });
    fireEvent.change(within(dialog).getByLabelText(/Email address/), { target: { value: 'not-an-address' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add subscriber' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Enter a valid email address.');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add subscriber' }));
    await waitFor(() => expect(within(dialog).getByRole('alert')).toHaveTextContent('Could not add this address. Try again.'));
  });

  it('drops the second yes when the address is changed after the unsubscribed answer', async () => {
    const answers = [
      response({ error: 'This address unsubscribed.', code: 'UNSUBSCRIBED', unsubscribedAt: null }, false, 409),
      response({ success: true, action: 'created' }),
    ];
    const fetchMock = vi.fn((url, options = {}) => Promise.resolve(options.method === 'POST' ? answers.shift() : subscriberList()));
    vi.stubGlobal('fetch', fetchMock);
    render(<SubscribersView />);
    await screen.findByText('reader@example.com');
    fireEvent.click(screen.getByRole('button', { name: 'Add Subscriber' }));
    const dialog = await screen.findByRole('dialog', { name: 'Add subscriber' });
    const box = within(dialog).getByLabelText(/Email address/);
    fireEvent.change(box, { target: { value: 'gone@example.com' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add subscriber' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('gone@example.com unsubscribed. Add them again only if they asked.');

    fireEvent.change(box, { target: { value: 'other@example.com' } });
    expect(within(dialog).queryByRole('alert')).not.toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add subscriber' }));
    expect(await screen.findByText('Added other@example.com.')).toBeInTheDocument();
    const second = fetchMock.mock.calls.filter(([, options = {}]) => options.method === 'POST')[1][1];
    expect(JSON.parse(second.body)).toEqual({ email: 'other@example.com' });
  });

  it('confirms a CSV import with the selected consent mode and does not import on cancel', async () => {
    const fetchMock = vi.fn((url, options = {}) => {
      if (options.method === 'POST') return Promise.resolve(response({ inserted: 1, skipped: 0 }));
      return Promise.resolve(subscriberList());
    });
    vi.stubGlobal('fetch', fetchMock);
    const { container } = render(<SubscribersView />);
    await screen.findByText('reader@example.com');

    fireEvent.click(screen.getByRole('checkbox', { name: 'Existing opt-in consent' }));
    const fileInput = container.querySelector('input[type="file"]');
    const csv = { text: vi.fn(async () => 'email,first_name,last_name\nimport@example.com,Import,Reader') };
    fireEvent.change(fileInput, { target: { files: [csv] } });
    let dialog = await screen.findByRole('dialog', { name: 'Import subscribers?' });
    expect(dialog).toHaveTextContent('1 subscriber rows as active and immediately mailable');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(fetchMock.mock.calls.some(([, options = {}]) => options.method === 'POST')).toBe(false);

    fireEvent.change(fileInput, { target: { files: [csv] } });
    dialog = await screen.findByRole('dialog', { name: 'Import subscribers?' });
    const importButton = within(dialog).getByRole('button', { name: 'Import subscribers' });
    expect(importButton).toHaveAttribute('type', 'submit');
    expect(importButton).toHaveFocus();
    fireEvent.submit(importButton.closest('form'));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
      '/api/admin/newsletter/subscribers/import',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          subscribers: [{ email: 'import@example.com', firstName: 'Import', lastName: 'Reader' }],
          source: 'admin_import',
          preConsented: true,
        }),
      }),
    ));
    expect(confirm).not.toHaveBeenCalled();
  });

  it('keeps unsubscribe failures in the dialog for a safe retry', async () => {
    const fetchMock = vi.fn((url, options = {}) => {
      if (options.method === 'DELETE') {
        return Promise.resolve(response({ error: 'Synthetic failure' }, false, 500));
      }
      return Promise.resolve(subscriberList());
    });
    vi.stubGlobal('fetch', fetchMock);
    render(<SubscribersView />);
    fireEvent.click(await screen.findByRole('button', { name: 'Unsubscribe' }));

    const dialog = await screen.findByRole('dialog', { name: 'Unsubscribe subscriber?' });
    expect(dialog).toHaveTextContent('Unsubscribe reader@example.com?');
    const unsubscribeButton = within(dialog).getByRole('button', { name: 'Unsubscribe' });
    expect(unsubscribeButton).toHaveAttribute('type', 'submit');
    expect(unsubscribeButton).toHaveFocus();
    fireEvent.submit(unsubscribeButton.closest('form'));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Failed: Synthetic failure');
    expect(screen.getByRole('dialog', { name: 'Unsubscribe subscriber?' })).toBeInTheDocument();
    expect(alert).not.toHaveBeenCalled();
  });
});

// Audit 2026-10-30: NEWS-05 (a page from the previous filter appended to the
// new one) and NEWS-08 (a failed read showed as an empty filter).
describe('Newsletter subscriber list reads', () => {
  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem('waves_admin_token', 'admin-token');
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const fullActivePage = Array.from({ length: 100 }, (_, i) => ({
    ...subscriber, id: `active-${i}`, email: `active-${i}@example.invalid`,
  }));

  it('discards a Load more page that belongs to the previous filter', async () => {
    let finishOldPage;
    const fetchMock = vi.fn((url, options = {}) => {
      const qs = new URL(String(url), 'http://portal.invalid').searchParams;
      if (qs.get('status') === 'active' && qs.get('offset') === '100') {
        return new Promise((resolve, reject) => {
          finishOldPage = resolve;
          options.signal?.addEventListener('abort', () => reject(new DOMException('Cancelled', 'AbortError')));
        });
      }
      if (qs.get('status') === 'pending') {
        return Promise.resolve(response({
          subscribers: [{ ...subscriber, id: 'pending-1', email: 'pending@example.invalid', status: 'pending' }],
          counts: { active: 101, pending: 1 },
        }));
      }
      return Promise.resolve(response({ subscribers: fullActivePage, counts: { active: 101, pending: 1 } }));
    });
    vi.stubGlobal('fetch', fetchMock);
    render(<SubscribersView />);

    fireEvent.click(await screen.findByRole('button', { name: 'Load 100 more' }));
    await waitFor(() => expect(finishOldPage).toBeTypeOf('function'));
    fireEvent.click(screen.getByRole('button', { name: /^Pending/ }));
    await screen.findByText('pending@example.invalid');
    // The old page's request was aborted; even a late answer adds nothing.
    finishOldPage(response({
      subscribers: [{ ...subscriber, id: 'stale-active', email: 'stale-active@example.invalid' }],
      counts: { active: 101 },
    }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(screen.queryByText('stale-active@example.invalid')).not.toBeInTheDocument();
    expect(screen.getByText('pending@example.invalid')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Load 100 more' })).not.toBeInTheDocument();
  });

  it('shows a failed list read as an error with retry, not as an empty filter', async () => {
    let reads = 0;
    const fetchMock = vi.fn(() => {
      reads += 1;
      if (reads === 1) return Promise.resolve(response({ error: 'Synthetic outage' }, false, 503));
      return Promise.resolve(subscriberList());
    });
    vi.stubGlobal('fetch', fetchMock);
    render(<SubscribersView />);

    expect(await screen.findByRole('alert')).toHaveTextContent('Subscribers could not be loaded: Synthetic outage');
    expect(screen.queryByText('No subscribers in this filter.')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await screen.findByText('reader@example.com');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});
