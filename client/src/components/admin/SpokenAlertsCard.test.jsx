// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('../../lib/adminFetch', () => ({ adminFetch: vi.fn() }));
import { adminFetch } from '../../lib/adminFetch';
import { RECEIPTS_SAVED_EVENT } from '../../native/wavesAdminPush';
import SpokenAlertsCard from './SpokenAlertsCard';

const ALERT = {
  id: '11111111-1111-4111-8111-111111111111', at: '2026-12-16T16:00:00.000Z', outcome: 'spoken', notUseful: false,
  items: [{ kind: 'text', code: 'way_in', name: 'Jane Doe' }, { kind: 'house', code: 'pet', name: 'Jane Doe' }, { kind: 'report', code: 'open', name: null }],
};
let server;
let failing;
beforeEach(() => {
  failing = false;
  server = { available: true, on: false, today: [ALERT] };
  adminFetch.mockImplementation(async (path, options) => {
    if (options?.method === 'PUT') {
      if (failing) return { ok: false, status: 503 };
      if (path.endsWith('/spoken')) server = { ...server, on: options.body.on };
      else server = { ...server, today: [{ ...ALERT, notUseful: options.body.notUseful }] };
    }
    return { ok: true, json: async () => server };
  });
});
afterEach(() => { cleanup(); vi.clearAllMocks(); });

it('stays away without an iPhone that can speak, and when it cannot load', async () => {
  server = { available: false, on: false, today: [] };
  const { container, unmount } = render(<SpokenAlertsCard />);
  await waitFor(() => expect(adminFetch).toHaveBeenCalled());
  expect(container).toBeEmptyDOMElement();
  unmount();
  adminFetch.mockResolvedValue({ ok: false, status: 500 });
  const second = render(<SpokenAlertsCard />);
  await waitFor(() => expect(adminFetch).toHaveBeenCalledTimes(2));
  expect(second.container).toBeEmptyDOMElement();
});

it('lists today, and saves the switch and Not useful', async () => {
  render(<SpokenAlertsCard />);
  const row = await screen.findByRole('listitem');
  expect(row).toHaveTextContent('11:00 AM · Spoken');
  for (const line of ['Jane Doe: text about getting in, notes on pets', 'A customer: report not sent']) expect(within(row).getByText(line)).toBeInTheDocument();
  fireEvent.click(screen.getByRole('switch'));
  await waitFor(() => expect(screen.getByRole('switch')).toBeChecked());
  expect(adminFetch).toHaveBeenCalledWith('/admin/push/spoken', { method: 'PUT', body: { on: true } });
  await waitFor(() => expect(screen.getByRole('button', { name: 'Not useful' })).toBeEnabled());
  fireEvent.click(screen.getByRole('button', { name: 'Not useful' }));
  expect(await screen.findByText('Marked not useful')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Undo' })).toBeInTheDocument();
  expect(adminFetch).toHaveBeenCalledWith(`/admin/push/spoken/${ALERT.id}/not-useful`, { method: 'PUT', body: { notUseful: true } });
});

it('explains nothing: only the switch while there is nothing to list (owner 2026-12-24)', async () => {
  server = { available: true, on: true, today: [] };
  const { container } = render(<SpokenAlertsCard />);
  expect(await screen.findByRole('switch')).toBeChecked();
  expect(container).toHaveTextContent(/^Spoken alerts in the glasses$/);
});

it('an alert he never heard has no Not useful button', async () => {
  server.today = [{ ...ALERT, outcome: 'driving' }];
  render(<SpokenAlertsCard />);
  expect(await screen.findByRole('listitem')).toHaveTextContent('Not spoken, the truck was moving');
  expect(screen.queryByRole('button', { name: 'Not useful' })).toBeNull();
});

it('a switch that was not saved stays where it was and says so', async () => {
  render(<SpokenAlertsCard />);
  const toggle = await screen.findByRole('switch');
  failing = true;
  fireEvent.click(toggle);
  expect(await screen.findByRole('alert')).toHaveTextContent('That was not saved.');
  expect(screen.getByRole('switch')).not.toBeChecked();
});

it('saved, but the list does not load again: the switch shows what was saved, and no error', async () => {
  render(<SpokenAlertsCard />);
  const toggle = await screen.findByRole('switch');
  adminFetch.mockImplementation(async (path, options) => (options?.method === 'PUT' ? { ok: true, json: async () => ({}) } : { ok: false, status: 503 }));
  fireEvent.click(toggle);
  await waitFor(() => expect(screen.getByRole('switch')).toBeChecked());
  fireEvent.click(await screen.findByRole('button', { name: 'Not useful' }));
  expect(await screen.findByRole('button', { name: 'Undo' })).toBeInTheDocument();
  expect(screen.queryByRole('alert')).toBeNull();
});

it('a receipt that was just saved shows without closing the page', async () => {
  server.today = [{ ...ALERT, outcome: 'sent' }];
  render(<SpokenAlertsCard />);
  expect(await screen.findByRole('listitem')).toHaveTextContent('no answer yet');
  server = { ...server, today: [ALERT] };
  window.dispatchEvent(new Event(RECEIPTS_SAVED_EVENT));
  expect(await screen.findByRole('button', { name: 'Not useful' })).toBeInTheDocument();
});

it('an older read that arrives after a save does not put the old value back', async () => {
  render(<SpokenAlertsCard />);
  const toggle = await screen.findByRole('switch');
  let answerLate;
  adminFetch.mockImplementationOnce(() => new Promise((resolve) => { answerLate = () => resolve({ ok: true, json: async () => ({ available: true, on: false, today: [ALERT] }) }); }));
  window.dispatchEvent(new CustomEvent(RECEIPTS_SAVED_EVENT));
  fireEvent.click(toggle);
  await waitFor(() => expect(toggle).toBeChecked());
  await act(async () => { answerLate(); });
  expect(toggle).toBeChecked();
});
