// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const { adminFetch } = vi.hoisted(() => ({ adminFetch: vi.fn() }));
vi.mock('../../../utils/admin-fetch', () => ({ adminFetch }));

import HoodList from './HoodList';
import Review from './Review';

const LAKES = { id: 'n1', name: 'Sample Lakes', county: 'Manatee', propertyCount: 5, entries: [] };
const OWNER = {
  propertyId: 'p1', customerId: 'c1', customerName: 'Sample Owner', address: '100 Sample Way, Venice', zip: '34211', savedCode: true,
  countyLot: { zip: '34201', county: 'Sarasota', community: 'Heron Pointe' },
};
const OTHER = { propertyId: 'p2', customerId: 'c2', customerName: 'Other Owner', address: '200 Sample Way, Venice', zip: null, savedCode: false, countyLot: { zip: '34202', county: 'Sarasota', community: null } };
const refusal = (message, status = 409) => Object.assign(new Error(message), { status });

// What the server holds, and what it answers to each kind of request.
let homes;
let answers;
const kindOf = (path, options) => {
  if (options?.method === 'PUT') return 'place';
  if (path.endsWith('/merge-suggestions')) return 'pairs';
  if (path.endsWith('/unplaced')) return 'homes';
  if (path.startsWith('/admin/access-codes/found')) return 'codes';
  return path.includes('picker=1') ? 'search' : 'hoods';
};
const calls = (kind) => adminFetch.mock.calls.filter(([path, options]) => kindOf(path, options) === kind);
const sent = () => calls('place').map(([path, { body }]) => [path, JSON.parse(body)]);

beforeEach(() => {
  homes = [OWNER, OTHER];
  answers = {
    pairs: () => ({ suggestions: [] }),
    hoods: () => ({ neighborhoods: [] }),
    homes: () => ({ homes }),
    codes: () => ({ items: [] }),
    search: () => ({ neighborhoods: [LAKES] }),
    place: (path) => { homes = homes.filter(({ propertyId }) => !path.includes(propertyId)); return { id: 'x' }; },
  };
  adminFetch.mockReset();
  adminFetch.mockImplementation(async (path, options) => answers[kindOf(path, options)](path));
});
afterEach(cleanup);

const review = () => render(<MemoryRouter><Review words="" version={0} linkTo={(id) => `/open/${id}`} /></MemoryRouter>);
const lines = (title) => within(screen.getByRole('region', { name: title })).getAllByRole('listitem').map((row) => row.textContent);
const open = async (address, customer) => {
  fireEvent.click(await screen.findByRole('button', { name: `Place ${address}` }));
  return within(screen.getByRole('dialog', { name: customer }));
};
const find = (popUp, words) => fireEvent.change(popUp.getByRole('searchbox', { name: 'Neighborhood' }), { target: { value: words } });

it('Review lists each home that is in no neighborhood, with its address and why it waits', async () => {
  homes.push({ ...OTHER, propertyId: 'p3', address: '300 Sample Way, Venice', savedCode: true, countyLot: null });
  review();
  await screen.findByRole('region', { name: 'Homes to place' });
  expect(lines('Homes to place')).toEqual([
    'Sample Owner100 Sample Way, VeniceZIP 34201 at the county, 34211 herePlace',
    'Other Owner200 Sample Way, VeniceZIP 34202 at the county, none herePlace',
    'Other Owner300 Sample Way, VeniceIts gate code shows only for this customerPlace',
  ]);
  expect(screen.getByRole('link', { name: /^Sample Owner/ })).toHaveAttribute('href', '/admin/customers?customerId=c1');
});

it("Place starts with the county's own community, and says what follows; the home then leaves the list", async () => {
  review();
  const popUp = await open('100 Sample Way, Venice', 'Sample Owner');
  expect(popUp.getByRole('listitem').textContent).toBe('Heron PointeSarasota County');
  expect(popUp.getByText('Its gate codes will show at this home.')).toBeInTheDocument();
  expect(sent()).toEqual([]);
  fireEvent.click(popUp.getByRole('button', { name: 'Place' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(sent()).toEqual([['/admin/neighborhood-access/properties/p1/neighborhood', { create: { name: 'Heron Pointe', county: 'Sarasota' } }]]);
  expect(lines('Homes to place')).toHaveLength(1);
});

it('another neighborhood is found by its name; a pick alone sends nothing', async () => {
  review();
  const popUp = await open('200 Sample Way, Venice', 'Other Owner');
  // The county gives this one no community.
  expect(popUp.queryByRole('button', { name: 'Place' })).toBeNull();
  find(popUp, 'lakes');
  fireEvent.click(await popUp.findByRole('button', { name: /^Sample Lakes/ }));
  expect(popUp.getAllByRole('listitem').map((row) => row.textContent)).toEqual(['Sample LakesManatee County']);
  expect(sent()).toEqual([]);
  fireEvent.click(popUp.getByRole('button', { name: 'Place' }));
  await waitFor(() => expect(sent()).toEqual([['/admin/neighborhood-access/properties/p2/neighborhood', { neighborhoodId: 'n1' }]]));
});

it('a refusal and a lost connection are said by the button, and another pick starts over', async () => {
  const place = answers.place;
  answers.place = () => { throw refusal('That neighborhood is switched off'); };
  review();
  const popUp = await open('100 Sample Way, Venice', 'Sample Owner');
  fireEvent.click(popUp.getByRole('button', { name: 'Place' }));
  expect(await popUp.findByRole('alert')).toHaveTextContent('Not placed. That neighborhood is switched off');
  find(popUp, 'lakes');
  fireEvent.click(await popUp.findByRole('button', { name: /^Sample Lakes/ }));
  expect(popUp.queryByRole('alert')).toBeNull();
  answers.place = () => { throw new TypeError('Failed to fetch'); };
  fireEvent.click(popUp.getByRole('button', { name: 'Place' }));
  expect(await popUp.findByRole('alert')).toHaveTextContent('Not placed. Check your connection and try again.');
  answers.place = place;
  fireEvent.click(popUp.getByRole('button', { name: 'Place' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(sent().at(-1)[1]).toEqual({ neighborhoodId: 'n1' });
});

it('an answer that comes after its home was closed leaves the one open now alone', async () => {
  let end;
  answers.place = () => new Promise((resolve) => { end = resolve; });
  review();
  const first = await open('100 Sample Way, Venice', 'Sample Owner');
  fireEvent.click(first.getByRole('button', { name: 'Place' }));
  await waitFor(() => expect(sent()).toHaveLength(1));
  // One request at a time from a pop-up.
  expect(first.getByRole('searchbox', { name: 'Neighborhood' })).toBeDisabled();
  fireEvent.click(first.getByRole('button', { name: 'Close' }));
  await open('200 Sample Way, Venice', 'Other Owner');
  homes = [OTHER];
  await act(async () => end({ id: 'p1' }));
  await waitFor(() => expect(lines('Homes to place')).toHaveLength(1));
  expect(screen.getByRole('dialog', { name: 'Other Owner' })).toBeInTheDocument();
});

it('a search on Neighborhoods also finds a home that is in none yet', async () => {
  answers.hoods = (path) => ({ neighborhoods: path.includes('q=') ? [] : [LAKES] });
  const list = (words, more) => <MemoryRouter><HoodList words={words} version={0} onOpen={() => {}} {...more} /></MemoryRouter>;
  const { rerender } = render(list(''));
  await screen.findByText('Sample Lakes');
  // Without words they are not even read.
  expect(calls('homes')).toHaveLength(0);
  rerender(list('100 sample'));
  await waitFor(() => expect(lines('Homes to place')).toEqual([expect.stringContaining('Sample Owner100 Sample Way, Venice')]));
  expect(screen.queryByText('Nothing matches.')).toBeNull();
  rerender(list('heron'));
  await waitFor(() => expect(lines('Homes to place')).toHaveLength(1));
  rerender(list('zzz'));
  expect(await screen.findByText('Nothing matches.')).toBeInTheDocument();
  expect(calls('homes')).toHaveLength(1);
  // Missing asks only for neighborhoods without a code.
  cleanup();
  render(list('100 sample', { missing: true }));
  expect(await screen.findByText('Nothing matches.')).toBeInTheDocument();
  expect(calls('homes')).toHaveLength(1);
});
