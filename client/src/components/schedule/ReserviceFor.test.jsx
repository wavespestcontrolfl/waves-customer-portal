// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import ReserviceFor from './ReserviceFor';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const reply = (body, ok = true) => ({ ok, status: ok ? 200 : 409, json: async () => body });
const serve = (...replies) => vi.stubGlobal('fetch', vi.fn(async () => replies.shift()));
const RE_SERVICE = { id: 'a', isCallback: true };
const nov = { id: 'n', date: '2026-11-03', service: 'Monthly Pest Control', technician: 'Pat Sample', picked: false };
const oct = { id: 'o', date: '2026-10-01', service: 'Quarterly Pest Control', technician: null, picked: false };
const open = { stamp: ':', none: false, visits: [nov, oct] };
const sent = (call) => JSON.parse(fetch.mock.calls[call][1].body);

it('lists the visits that fit, none chosen, and saves the office\'s pick with one tap', async () => {
  serve(reply({ box: open }), reply({ box: { ...open, stamp: 'office:o', visits: [nov, { ...oct, picked: true }] } }));
  render(<ReserviceFor visit={RE_SERVICE} office />);
  expect(await screen.findByText('Nov 3 · Monthly Pest Control')).toBeInTheDocument();
  expect(screen.getByText('Pat Sample')).toBeInTheDocument();
  expect(screen.getByText('No technician')).toBeInTheDocument();
  screen.getAllByRole('switch').forEach((radio) => expect(radio).not.toBeChecked());
  fireEvent.click(screen.getByRole('switch', { name: /Oct 1/ }));
  await waitFor(() => expect(screen.getByRole('switch', { name: /Oct 1/ })).toBeChecked());
  expect(fetch.mock.calls[1][0]).toContain('/admin/schedule/a/corrects-visit');
  expect(sent(1)).toEqual({ pick: 'o', stamp: ':' });
});

it('None of these clears the visit the app picked', async () => {
  serve(reply({ box: { stamp: 'automatic:n', none: false, visits: [{ ...nov, picked: true }] } }), reply({ box: { stamp: 'cleared:', none: true, visits: [nov] } }));
  render(<ReserviceFor visit={RE_SERVICE} office />);
  fireEvent.click(await screen.findByRole('switch', { name: 'None of these' }));
  await waitFor(() => expect(screen.getByRole('switch', { name: 'None of these' })).toBeChecked());
  expect(sent(1)).toEqual({ pick: null, stamp: 'automatic:n' });
});

it('a refused pick says so and shows the list as it is now; nothing to pick shows no box', async () => {
  serve(reply({ box: open }), reply({ error: 'This visit changed. Check it and try again.' }, false), reply({ box: { ...open, visits: [{ ...nov, picked: true }] } }));
  const { unmount } = render(<ReserviceFor visit={RE_SERVICE} office />);
  fireEvent.click(await screen.findByRole('switch', { name: /Oct 1/ }));
  expect(await screen.findByRole('alert')).toHaveTextContent('This visit changed. Check it and try again.');
  await waitFor(() => expect(screen.getByRole('switch', { name: /Nov 3/ })).toBeChecked());
  unmount();
  serve(reply({ box: null }));
  const { container } = render(<ReserviceFor visit={RE_SERVICE} office />);
  await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
  expect(container).toBeEmptyDOMElement();
});

it('a technician, or a visit that is not a re-service, has no box and asks for none', () => {
  serve();
  const { container } = render(<><ReserviceFor visit={RE_SERVICE} office={false} /><ReserviceFor visit={{ id: 'a', isCallback: false }} office /></>);
  expect(container).toBeEmptyDOMElement();
  expect(fetch).not.toHaveBeenCalled();
});

it('reads the visits again when the open visit changes address', async () => {
  serve(reply({ box: { ...open, visits: [nov] } }), reply({ box: { ...open, visits: [oct] } }));
  const { rerender } = render(<ReserviceFor visit={{ ...RE_SERVICE, address: '1 Palm Ave' }} office />);
  expect(await screen.findByText(/Nov 3/)).toBeInTheDocument();
  rerender(<ReserviceFor visit={{ ...RE_SERVICE, address: '2 Shell St' }} office />);
  expect(await screen.findByText(/Oct 1/)).toBeInTheDocument();
  expect(screen.queryByText(/Nov 3/)).toBeNull();
});
