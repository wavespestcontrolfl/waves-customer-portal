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
    fireEvent.click(screen.getByRole('button', { name: 'Add subscriber' }));
    let dialog = await screen.findByRole('dialog', { name: 'Add subscriber' });
    fireEvent.change(within(dialog).getByLabelText(/Email address/), {
      target: { value: 'new@example.com' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(fetchMock.mock.calls.some(([, options = {}]) => options.method === 'POST')).toBe(false);

    fireEvent.click(screen.getByRole('button', { name: 'Add subscriber' }));
    dialog = await screen.findByRole('dialog', { name: 'Add subscriber' });
    fireEvent.change(within(dialog).getByLabelText(/Email address/), {
      target: { value: 'new@example.com' },
    });
    const addButton = within(dialog).getByRole('button', { name: 'Add' });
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
      fireEvent.click(screen.getByRole('button', { name: 'Add subscriber' }));
      const dialog = await screen.findByRole('dialog', { name: 'Add subscriber' });
      fireEvent.change(within(dialog).getByLabelText(/Email address/), { target: { value: email } });
      return dialog;
    };
    render(<SubscribersView />);
    await screen.findByText('reader@example.com');

    const dialog = await openWith('gone@example.com');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('gone@example.com unsubscribed on Mar 4, 2030. Add them again only if they asked.');
    expect(posts()).toEqual([{ email: 'gone@example.com' }]);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Resubscribe' }));
    expect(await screen.findByText('gone@example.com is subscribed again.')).toBeInTheDocument();
    expect(posts()[1]).toEqual({ email: 'gone@example.com', confirmResubscribe: true });

    fireEvent.click(within(await openWith('reader@example.com')).getByRole('button', { name: 'Add' }));
    expect(await screen.findByText('reader@example.com is already subscribed.')).toBeInTheDocument();

    const paused = await openWith('quiet@example.com');
    fireEvent.click(within(paused).getByRole('button', { name: 'Add' }));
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
    fireEvent.click(screen.getByRole('button', { name: 'Add subscriber' }));
    const dialog = await screen.findByRole('dialog', { name: 'Add subscriber' });
    fireEvent.change(within(dialog).getByLabelText(/Email address/), { target: { value: 'not-an-address' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Enter a valid email address.');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add' }));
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
    fireEvent.click(screen.getByRole('button', { name: 'Add subscriber' }));
    const dialog = await screen.findByRole('dialog', { name: 'Add subscriber' });
    const box = within(dialog).getByLabelText(/Email address/);
    fireEvent.change(box, { target: { value: 'gone@example.com' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('gone@example.com unsubscribed. Add them again only if they asked.');

    fireEvent.change(box, { target: { value: 'other@example.com' } });
    expect(within(dialog).queryByRole('alert')).not.toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add' }));
    expect(await screen.findByText('Added other@example.com.')).toBeInTheDocument();
    const second = fetchMock.mock.calls.filter(([, options = {}]) => options.method === 'POST')[1][1];
    expect(JSON.parse(second.body)).toEqual({ email: 'other@example.com' });
  });

  // Picks a CSV and returns the question it opens.
  const pickCsv = (container, text = 'email,first_name,last_name\nimport@example.com,Import,Reader') => {
    fireEvent.change(container.querySelector('input[type="file"]'), { target: { files: [{ text: vi.fn(async () => text) }] } });
    return screen.findByRole('dialog', { name: 'Import subscribers?' });
  };
  const importPosts = (fetchMock) => fetchMock.mock.calls
    .filter(([url, options = {}]) => options.method === 'POST' && String(url).endsWith('/subscribers/import'))
    .map(([, options]) => JSON.parse(options.body));

  it('asks about consent inside the import question, and says who gets a confirmation email', async () => {
    const fetchMock = vi.fn((url, options = {}) => {
      if (options.method === 'POST') return Promise.resolve(response({ inserted: 2, skipped: 1, total: 3, confirmationsQueued: 3 }));
      return Promise.resolve(subscriberList());
    });
    vi.stubGlobal('fetch', fetchMock);
    const { container } = render(<SubscribersView />);
    await screen.findByText('reader@example.com');
    // The choice is made where its effect is spelled out, not in the toolbar.
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();

    let dialog = await pickCsv(container);
    expect(dialog).toHaveTextContent('1 row in this file.');
    expect(within(dialog).getByRole('checkbox', { name: 'They already agreed to get our emails' })).not.toBeChecked();
    expect(dialog).toHaveTextContent('Each address that is new, or never got its confirmation email, gets one now and joins the list after they click it.');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(importPosts(fetchMock)).toEqual([]);

    dialog = await pickCsv(container);
    const importButton = within(dialog).getByRole('button', { name: 'Import and email' });
    expect(importButton).toHaveAttribute('type', 'submit');
    expect(importButton).toHaveFocus();
    fireEvent.submit(importButton.closest('form'));
    expect(await screen.findByRole('status')).toHaveTextContent(
      'Added 2 as pending. 3 confirmation emails are going out. Skipped 1: already on the list, repeated or not valid.',
    );
    expect(importPosts(fetchMock)).toEqual([{
      subscribers: [{ email: 'import@example.com', firstName: 'Import', lastName: 'Reader' }],
      source: 'admin_import',
      preConsented: false,
    }]);
    expect(confirm).not.toHaveBeenCalled();
  });

  it('imports as already agreed only when that box is ticked, and never carries the tick to the next file', async () => {
    const fetchMock = vi.fn((url, options = {}) => {
      if (options.method === 'POST') return Promise.resolve(response({ inserted: 1, skipped: 0, total: 1, confirmationsQueued: 0 }));
      return Promise.resolve(subscriberList());
    });
    vi.stubGlobal('fetch', fetchMock);
    const { container } = render(<SubscribersView />);
    await screen.findByText('reader@example.com');

    let dialog = await pickCsv(container);
    fireEvent.click(within(dialog).getByRole('checkbox', { name: 'They already agreed to get our emails' }));
    expect(dialog).toHaveTextContent('Each new address is subscribed right away. No confirmation email goes out.');
    expect(dialog).not.toHaveTextContent('gets one now');
    fireEvent.submit(within(dialog).getByRole('button', { name: 'Import' }).closest('form'));
    expect(await screen.findByRole('status')).toHaveTextContent('Added 1 subscriber.');
    expect(importPosts(fetchMock).map((body) => body.preConsented)).toEqual([true]);

    dialog = await pickCsv(container);
    expect(within(dialog).getByRole('checkbox', { name: 'They already agreed to get our emails' })).not.toBeChecked();
    expect(within(dialog).getByRole('button', { name: 'Import and email' })).toBeInTheDocument();
  });

  it('says in plain words why a file was not imported, and keeps a failed import in its question', async () => {
    const fetchMock = vi.fn((url, options = {}) => {
      if (options.method === 'POST') return Promise.resolve(response({ error: 'Synthetic failure' }, false, 500));
      return Promise.resolve(subscriberList());
    });
    vi.stubGlobal('fetch', fetchMock);
    const { container } = render(<SubscribersView />);
    await screen.findByText('reader@example.com');
    const fileInput = container.querySelector('input[type="file"]');

    fireEvent.change(fileInput, { target: { files: [{ text: vi.fn(async () => 'name,phone\nReader,555-0100') }] } });
    expect(await screen.findByRole('alert')).toHaveTextContent('This file needs an email column.');
    fireEvent.change(fileInput, { target: { files: [{ text: vi.fn(async () => 'email\n') }] } });
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('No addresses were found in this file.'));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    const dialog = await pickCsv(container);
    fireEvent.submit(within(dialog).getByRole('button', { name: 'Import and email' }).closest('form'));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Could not import this file. Try again.');
    expect(document.body).not.toHaveTextContent('Synthetic failure');
  });

  it('unsubscribes the address the row showed, and says what happened', async () => {
    let answer = { success: true, alreadyUnsubscribed: false };
    const fetchMock = vi.fn((url, options = {}) => {
      if (options.method === 'DELETE') return Promise.resolve(response(answer));
      return Promise.resolve(subscriberList());
    });
    vi.stubGlobal('fetch', fetchMock);
    render(<SubscribersView />);
    const confirmUnsubscribe = async () => {
      fireEvent.click(await screen.findByRole('button', { name: 'Unsubscribe' }));
      const dialog = await screen.findByRole('dialog', { name: 'Unsubscribe subscriber?' });
      fireEvent.submit(within(dialog).getByRole('button', { name: 'Unsubscribe' }).closest('form'));
    };

    await confirmUnsubscribe();
    expect(await screen.findByRole('status')).toHaveTextContent('reader@example.com is unsubscribed.');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    const [url, options] = fetchMock.mock.calls.find(([, o = {}]) => o.method === 'DELETE');
    expect(url).toBe('/api/admin/newsletter/subscribers/subscriber-1');
    expect(JSON.parse(options.body)).toEqual({ email: 'reader@example.com' });

    answer = { success: true, alreadyUnsubscribed: true };
    await confirmUnsubscribe();
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('reader@example.com was already unsubscribed.'));
  });

  it('saves a corrected name for the address the row showed, and never the address', async () => {
    const fetchMock = vi.fn((url, options = {}) => Promise.resolve(options.method === 'PATCH' ? response({ success: true }) : subscriberList()));
    vi.stubGlobal('fetch', fetchMock);
    render(<SubscribersView />);
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
    const dialog = await screen.findByRole('dialog', { name: 'Edit subscriber' });
    expect(within(dialog).queryByLabelText(/email/i)).not.toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: /close/i })).toBeEnabled();
    fireEvent.change(within(dialog).getByLabelText('First name'), { target: { value: 'Jordan' } });
    fireEvent.change(within(dialog).getByLabelText('Last name'), { target: { value: 'Sample' } });
    fireEvent.submit(within(dialog).getByRole('button', { name: 'Save' }).closest('form'));
    expect(await screen.findByRole('status')).toHaveTextContent('reader@example.com is saved.');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    const [url, options] = fetchMock.mock.calls.find(([, o = {}]) => o.method === 'PATCH');
    expect(url).toBe('/api/admin/newsletter/subscribers/subscriber-1');
    expect(JSON.parse(options.body)).toEqual({ email: 'reader@example.com', firstName: 'Jordan', lastName: 'Sample' });
  });

  it('does nothing and reads the list again when the row changed since it was shown', async () => {
    const fetchMock = vi.fn((url, options = {}) => {
      if (options.method === 'DELETE') {
        return Promise.resolve(response({ error: 'This subscriber changed. Reload the list.', code: 'SUBSCRIBER_CHANGED' }, false, 409));
      }
      return Promise.resolve(subscriberList());
    });
    vi.stubGlobal('fetch', fetchMock);
    render(<SubscribersView />);
    fireEvent.click(await screen.findByRole('button', { name: 'Unsubscribe' }));
    const dialog = await screen.findByRole('dialog', { name: 'Unsubscribe subscriber?' });
    const listReads = () => fetchMock.mock.calls.filter(([, o = {}]) => !o.method).length;
    const before = listReads();
    fireEvent.submit(within(dialog).getByRole('button', { name: 'Unsubscribe' }).closest('form'));

    expect(await screen.findByRole('alert')).toHaveTextContent('This subscriber changed. Nothing was done.');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    await waitFor(() => expect(listReads()).toBeGreaterThan(before));

    // The line belongs to that action: a new search starts without it.
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'reader' } });
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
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
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Could not unsubscribe this address. Try again.');
    expect(dialog).not.toHaveTextContent('Synthetic failure');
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

  const listReads = (fetchMock) => fetchMock.mock.calls
    .filter(([url, o = {}]) => !o.method && String(url).includes('/subscribers?'))
    .map(([url]) => new URL(String(url), 'http://portal.invalid').searchParams);

  it('lists active subscribers when nothing is typed, and searches everyone when something is', async () => {
    const fetchMock = vi.fn(() => Promise.resolve(subscriberList()));
    vi.stubGlobal('fetch', fetchMock);
    render(<SubscribersView />);
    await screen.findByText('reader@example.com');
    expect(listReads(fetchMock).at(-1).get('status')).toBe('active');
    expect(listReads(fetchMock).at(-1).has('q')).toBe(false);

    // A typed state word is read by the server, so no state is sent beside it.
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search subscribers' }), { target: { value: ' pending ' } });
    await waitFor(() => expect(listReads(fetchMock).at(-1).get('q')).toBe('pending'));
    expect(listReads(fetchMock).at(-1).has('status')).toBe(false);

    // Only spaces is nothing typed.
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: '  ' } });
    await waitFor(() => expect(listReads(fetchMock).at(-1).get('status')).toBe('active'));
    expect(listReads(fetchMock).at(-1).has('q')).toBe(false);
  });

  it('has no heading, paragraph or row of state buttons: the counts are on the Dashboard tab', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(response({
      subscribers: [subscriber],
      counts: { active: 630, pending: 582, unsubscribed: 42, bounced: 3, all: 1260 },
    }))));
    render(<SubscribersView />);
    await screen.findByText('reader@example.com');
    expect(screen.queryByText(/630|582/)).not.toBeInTheDocument();
    expect(screen.queryByRole('heading')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^(Active|Pending|Unsubscribed|Bounced|All)/ })).not.toBeInTheDocument();
    expect(screen.getAllByRole('button').map((b) => b.textContent.trim())).toEqual(['Subscriber', 'Import', 'Export', 'Edit', 'Unsubscribe']);
    expect(screen.getByRole('searchbox')).toHaveAttribute('placeholder', 'Search');
  });

  it('says who, from where and since when in plain words, and marks only what needs a look', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(response({
      subscribers: [
        // 03:00 UTC on Jan 2 is still Jan 1 in Florida.
        { ...subscriber, id: 'a', email: 'avery@example.invalid', first_name: 'Avery', last_name: 'Example', source: 'astro-website', subscribed_at: '2030-01-02T03:00:00.000Z' },
        { ...subscriber, id: 'b', email: 'blake@example.invalid', status: 'unsubscribed', source: 'beehiiv_migration_orphan' },
        { ...subscriber, id: 'c', email: 'casey@example.invalid', status: 'pending', source: 'new_source_word', bounce_count: 2, customer_id: 'customer-1' },
      ],
      counts: { active: 1, pending: 1, unsubscribed: 1, all: 3 },
    }))));
    render(<SubscribersView />);
    const row = async (email) => (await screen.findByText(email)).closest('li');

    const avery = await row('avery@example.invalid');
    expect(avery).toHaveTextContent('Avery Example · Website · Jan 1, 2030');
    expect(within(avery).getByRole('button', { name: 'Unsubscribe' })).toBeInTheDocument();
    expect(avery).not.toHaveTextContent(/Active|Customer|bounce/);

    const blake = await row('blake@example.invalid');
    expect(blake).toHaveTextContent('Unsubscribed');
    expect(blake).toHaveTextContent('Beehiiv · Jan 2, 2030');
    expect(within(blake).getAllByRole('button').map((b) => b.textContent)).toEqual(['Edit']);

    const casey = await row('casey@example.invalid');
    ['Pending', '2 bounces', 'New source word · Jan 2, 2030'].forEach((text) => expect(casey).toHaveTextContent(text));
    // Most active subscribers are customers: that is not a mark.
    expect(casey).not.toHaveTextContent('Customer');
    expect(within(casey).getAllByRole('button').map((b) => b.textContent)).toEqual(['Edit']);
    // The stored words and the old labels are not printed.
    expect(document.body).not.toHaveTextContent(/astro-website|beehiiv_migration|new_source_word|Source:|Joined/);
  });

  it('exports the list that is on screen: active when nothing is typed, the search when something is', async () => {
    const exported = [];
    const fetchMock = vi.fn((url) => {
      if (String(url).includes('/subscribers.csv')) {
        exported.push(String(url).split('?')[1]);
        return Promise.resolve({ ok: true, status: 200, text: async () => 'email' });
      }
      return Promise.resolve(subscriberList());
    });
    vi.stubGlobal('fetch', fetchMock);
    URL.createObjectURL = vi.fn(() => 'blob:synthetic');
    URL.revokeObjectURL = vi.fn();
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    render(<SubscribersView />);
    await screen.findByText('reader@example.com');

    fireEvent.click(screen.getByRole('button', { name: 'Export' }));
    await waitFor(() => expect(exported).toEqual(['status=active']));
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'unsubscribed' } });
    await waitFor(() => expect(listReads(fetchMock).at(-1).get('q')).toBe('unsubscribed'));
    fireEvent.click(screen.getByRole('button', { name: 'Export' }));
    await waitFor(() => expect(exported).toEqual(['status=active', 'q=unsubscribed']));
  });

  it('discards a Load page that belongs to the previous search', async () => {
    let finishOldPage;
    const fetchMock = vi.fn((url, options = {}) => {
      const qs = new URL(String(url), 'http://portal.invalid').searchParams;
      if (qs.get('status') === 'active' && qs.get('offset') === '100') {
        return new Promise((resolve, reject) => {
          finishOldPage = resolve;
          options.signal?.addEventListener('abort', () => reject(new DOMException('Cancelled', 'AbortError')));
        });
      }
      if (qs.get('q') === 'pending') {
        return Promise.resolve(response({
          subscribers: [{ ...subscriber, id: 'pending-1', email: 'pending@example.invalid', status: 'pending' }],
          counts: { active: 101, pending: 1 },
        }));
      }
      return Promise.resolve(response({ subscribers: fullActivePage, counts: { active: 101, pending: 1 } }));
    });
    vi.stubGlobal('fetch', fetchMock);
    render(<SubscribersView />);

    fireEvent.click(await screen.findByRole('button', { name: 'Load' }));
    await waitFor(() => expect(finishOldPage).toBeTypeOf('function'));
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'pending' } });
    await screen.findByText('pending@example.invalid');
    // The old page's request was aborted; even a late answer adds nothing.
    finishOldPage(response({
      subscribers: [{ ...subscriber, id: 'stale-active', email: 'stale-active@example.invalid' }],
      counts: { active: 101 },
    }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(screen.queryByText('stale-active@example.invalid')).not.toBeInTheDocument();
    expect(screen.getByText('pending@example.invalid')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Load' })).not.toBeInTheDocument();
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

    expect(await screen.findByRole('alert')).toHaveTextContent('Subscribers could not be loaded.');
    expect(document.body).not.toHaveTextContent('Synthetic outage');
    expect(screen.queryByText('No subscribers found.')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await screen.findByText('reader@example.com');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('keeps the rows on screen while a search is read, then shows the rows that match', async () => {
    let finishSearch;
    const fetchMock = vi.fn((url) => {
      const qs = new URL(String(url), 'http://portal.invalid').searchParams;
      if (qs.get('q') === 'smith') return new Promise((resolve) => { finishSearch = resolve; });
      return Promise.resolve(response({ subscribers: fullActivePage, counts: { active: 101 } }));
    });
    vi.stubGlobal('fetch', fetchMock);
    render(<SubscribersView />);
    await screen.findByText('active-0@example.invalid');
    expect(screen.getByRole('button', { name: 'Load' })).toBeInTheDocument();

    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'smith' } });
    await waitFor(() => expect(finishSearch).toBeTypeOf('function'));
    expect(screen.getByText('active-0@example.invalid')).toBeInTheDocument();
    expect(screen.queryByText('Loading…')).not.toBeInTheDocument();
    // A page of the old list must not be added while the new one is on its way.
    expect(screen.queryByRole('button', { name: 'Load' })).not.toBeInTheDocument();

    finishSearch(response({
      subscribers: [{ ...subscriber, id: 'smith-1', email: 'smith@example.invalid' }],
      counts: { active: 101 },
    }));
    expect(await screen.findByText('smith@example.invalid')).toBeInTheDocument();
    expect(screen.queryByText('active-0@example.invalid')).not.toBeInTheDocument();
  });
});
