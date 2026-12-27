// @vitest-environment jsdom
// One customer's homes back to back (GATE_FIRST_STOP_RUN_TEXT, owner 2026-12-24): the page the one on-the-way text
// links to lists the day's homes. The server decides when (track-public.js runHomes); an absent key renders nothing.
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import TrackPage from './TrackPage';

vi.mock('socket.io-client', () => ({ io: vi.fn(() => ({ on: vi.fn(), off: vi.fn(), disconnect: vi.fn() })) }));
vi.mock('@react-google-maps/api', () => ({ useJsApiLoader: () => ({ isLoaded: false }), GoogleMap: () => null, Marker: () => null }));

const HOMES = [
  { address: '1 Example Court', service: 'Quarterly Pest Control', windowStart: '2026-12-27T08:00:00', state: 'complete' },
  { address: '2 Example Court', service: 'Quarterly Pest Control', windowStart: '2026-12-27T09:00:00', state: 'en_route' },
  { address: '3 Example Court', service: 'Lawn Care', windowStart: '2026-12-27T09:00:00', state: 'scheduled' },
  { address: null, service: 'Lawn Care', windowStart: null, state: 'scheduled' },
];
let body;
beforeEach(() => {
  body = { state: 'complete', tech: { firstName: 'Alex' }, service: { type: 'Quarterly Pest Control' }, summary: {}, meta: { pollIntervalSeconds: 0 }, runHomes: HOMES };
  global.fetch = vi.fn((url, init) => Promise.resolve(init?.method === 'POST'
    ? { ok: true, status: 204 }
    : { ok: true, status: 200, json: async () => body }));
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const renderTrack = () => render(
  <MemoryRouter initialEntries={['/track/tok-1']}><Routes><Route path="/track/:token" element={<TrackPage />} /></Routes></MemoryRouter>,
);

it('after the first home is done the page still lists every home, in order, with where each one stands', async () => {
  renderTrack();
  const list = (await screen.findByRole('heading', { name: 'Your homes today' })).parentElement.querySelector('ul');
  expect(within(list).getAllByRole('listitem').map((li) => [...li.children].map((d) => d.textContent))).toEqual([
    ['1 Example Court', 'Quarterly Pest Control', 'Done'],
    ['2 Example Court', 'Quarterly Pest Control', 'On the way'],
    ['3 Example Court', 'Lawn Care', 'Arriving 9:00 AM–11:00 AM'],
    ['Lawn Care', 'Later today'],
  ]);
});

it('no list from the server: nothing is added to the page', async () => {
  delete body.runHomes;
  renderTrack();
  await screen.findByText(/Thanks for choosing Waves/);
  expect(screen.queryByText('Your homes today')).toBeNull();
});

it.each(['en_route', 'on_property'])('%s: the top card counts the day\'s services instead of naming one', async (state) => {
  Object.assign(body, { state, service: { type: 'Top Card Service' } });
  renderTrack();
  expect(await screen.findByText('4 services today')).toBeInTheDocument();
  expect(screen.queryByText('Top Card Service')).toBeNull();
});

it('one home: the top card names its service', async () => {
  delete body.runHomes;
  Object.assign(body, { state: 'en_route', service: { type: 'Top Card Service' } });
  renderTrack();
  expect(await screen.findByText('Top Card Service')).toBeInTheDocument();
});
