// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const { adminFetch } = vi.hoisted(() => ({ adminFetch: vi.fn() }));
vi.mock('../../../utils/admin-fetch', () => ({ adminFetch }));

import NeighborhoodSheet from './NeighborhoodSheet';

const COVE = { id: 'n4', name: 'Cove at Sample Lakes', county: 'Manatee', propertyCount: 2 };
const LAKES = { id: 'n1', name: 'Sample Lakes', county: 'Manatee', propertyCount: 5 };
const MATCHES = [COVE, LAKES, { id: 'n9', name: 'Sample Lakes South', county: 'Sarasota', propertyCount: 3 }];
const MAIN = { id: 'e1', gateLabel: 'Main gate', accessType: 'keypad', code: '#0000', instructions: null, status: 'active', lastConfirmedAt: null, gateLocation: null };
const refusal = (message, status = 409) => Object.assign(new Error(message), { status });

// What the server holds, and what it answers to each kind of request.
let hood;
let answers;
const kindOf = (path, options) => {
  if (path.includes('picker=1')) return 'search';
  if (path.endsWith('/undo')) return 'undo';
  if (path.endsWith('/merge')) return JSON.parse(options.body).dryRun ? 'try' : 'merge';
  return 'read';
};
const calls = (kind) => adminFetch.mock.calls.filter(([path, options]) => kindOf(path, options) === kind);

beforeEach(() => {
  hood = { ...COVE, mergedIn: [], entries: [MAIN], properties: [] };
  answers = {
    read: () => ({ neighborhoods: [hood] }),
    search: () => ({ neighborhoods: MATCHES }),
    try: () => ({ homes: 2, entries: 1, duplicatesRetired: 0 }),
    merge: () => ({ mergeId: 'm1' }),
    undo: () => ({ homesKept: 0, entriesKept: 0 }),
  };
  adminFetch.mockReset();
  adminFetch.mockImplementation(async (path, options) => answers[kindOf(path, options)]());
});
afterEach(cleanup);

const edit = async () => {
  const heard = { onChanged: vi.fn(), onMerged: vi.fn() };
  render(<MemoryRouter><NeighborhoodSheet id={hood.id} onClose={() => {}} {...heard} /></MemoryRouter>);
  fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
  return heard;
};
const into = () => within(screen.getByRole('region', { name: 'Merge into' }));
const find = async (words = 'lakes') => {
  fireEvent.change(into().getByRole('searchbox', { name: 'Merge into' }), { target: { value: words } });
  await waitFor(() => expect(calls('search')).not.toHaveLength(0));
};
const pick = async () => { await find(); fireEvent.click(await into().findByRole('button', { name: /^Sample Lakes/ })); };
const answer = async (label) => fireEvent.click(within(await screen.findByRole('dialog', { name: 'Confirmation' })).getByRole('button', { name: label }));

it('offers only another neighborhood of the same county, says what moves, then merges', async () => {
  const { onMerged } = await edit();
  await find(' lakes ');
  // The server is asked for this county's only, so names of the other county do not fill its list.
  expect(calls('search').map(([path]) => path)).toEqual(['/admin/neighborhood-access?q=lakes&limit=100&offset=0&picker=1&county=Manatee']);
  expect((await into().findAllByRole('listitem')).map((row) => row.textContent)).toEqual(['Sample LakesManatee, 5 homes']);
  fireEvent.click(into().getByRole('button', { name: /Sample Lakes/ }));
  expect(await into().findByText('2 homes and 1 entrance move to Sample Lakes. Cove at Sample Lakes stays as another name for it.')).toBeInTheDocument();
  expect(into().getByRole('heading', { name: 'Merge into Sample Lakes' })).toBeInTheDocument();
  // Reading what moves writes nothing.
  expect(calls('merge')).toHaveLength(0);
  fireEvent.click(into().getByRole('button', { name: 'Merge' }));
  await waitFor(() => expect(onMerged).toHaveBeenCalledWith(LAKES));
  expect(calls('merge').map(([path, { method, body }]) => [method, path, body])).toEqual([['POST', '/admin/neighborhood-access/n4/merge', '{"into":"n1"}']]);
});

it('a code on file in both is said', async () => {
  answers.try = () => ({ homes: 1, entries: 0, duplicatesRetired: 2 });
  await edit();
  await pick();
  expect(await into().findByText(/^1 home and 0 entrances move to Sample Lakes. 2 codes on file in both are kept once./)).toBeInTheDocument();
});

it('a merge that cannot be done is said before it can be tapped, and Back finds another one', async () => {
  answers.try = () => { throw refusal('Both neighborhoods have a gate location. Clear one, then merge.'); };
  await edit();
  await pick();
  expect(await into().findByRole('alert')).toHaveTextContent('Both neighborhoods have a gate location. Clear one, then merge.');
  expect(into().getByRole('button', { name: 'Merge' })).toBeDisabled();
  fireEvent.click(into().getByRole('button', { name: 'Back' }));
  expect(into().getByRole('searchbox')).toHaveValue('');
});

it('a refused merge says so and can be tapped again', async () => {
  const { onMerged } = await edit();
  await pick();
  await into().findByText(/2 homes and 1 entrance/);
  answers.merge = () => { throw refusal('Those neighborhoods are busy right now. Try again in a moment.', 503); };
  fireEvent.click(into().getByRole('button', { name: 'Merge' }));
  expect(await into().findByRole('alert')).toHaveTextContent('Not merged. Those neighborhoods are busy right now.');
  expect(onMerged).not.toHaveBeenCalled();
  answers.merge = () => ({ mergeId: 'm1' });
  fireEvent.click(into().getByRole('button', { name: 'Merge' }));
  await waitFor(() => expect(onMerged).toHaveBeenCalledTimes(1));
});

it('asks before a merge that would lose what was typed for an entrance', async () => {
  const { onMerged } = await edit();
  fireEvent.change(screen.getByLabelText('Code'), { target: { value: '#1234' } });
  await pick();
  await into().findByText(/2 homes and 1 entrance/);
  fireEvent.click(into().getByRole('button', { name: 'Merge' }));
  expect(await screen.findByRole('dialog', { name: 'Confirmation' })).toHaveTextContent('Merge without saving?');
  await answer('Cancel');
  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Confirmation' })).toBeNull());
  expect(calls('merge')).toHaveLength(0);
  fireEvent.click(into().getByRole('button', { name: 'Merge' }));
  await answer('Merge');
  await waitFor(() => expect(onMerged).toHaveBeenCalledTimes(1));
});

it('a merge does not start while a save of the same neighborhood is on its way', async () => {
  const { onMerged } = await edit();
  await pick();
  await into().findByText(/2 homes and 1 entrance/);
  fireEvent.change(screen.getByLabelText('Code'), { target: { value: '#1234' } });
  const read = answers.read;
  let end;
  answers.read = () => new Promise((resolve) => { end = () => resolve({ id: 'e1' }); });
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(end).toBeDefined());
  answers.read = read;
  fireEvent.click(into().getByRole('button', { name: 'Merge' }));
  await act(async () => end());
  await screen.findByRole('button', { name: 'Edit' });
  // It was not even asked about: the save had the neighborhood.
  expect(screen.queryByRole('dialog', { name: 'Confirmation' })).toBeNull();
  expect(calls('merge')).toHaveLength(0);
  expect(onMerged).not.toHaveBeenCalled();
});

it('a merge that ends after the pop-up was closed opens nothing, but the list is read again', async () => {
  let end;
  answers.merge = () => new Promise((resolve) => { end = resolve; });
  const { onChanged, onMerged } = await edit();
  await pick();
  await into().findByText(/2 homes and 1 entrance/);
  fireEvent.click(into().getByRole('button', { name: 'Merge' }));
  await waitFor(() => expect(calls('merge')).toHaveLength(1));
  cleanup();
  await act(async () => end({ mergeId: 'm1' }));
  expect(onChanged).toHaveBeenCalledTimes(1);
  expect(onMerged).not.toHaveBeenCalled();
});

it('a search with no match, and one that did not answer, each say so', async () => {
  await edit();
  answers.search = () => ({ neighborhoods: [COVE] });
  await find('cove');
  expect(await into().findByText('No other neighborhood in this county matches.')).toBeInTheDocument();
  answers.search = () => { throw new TypeError('Failed to fetch'); };
  await find('lakes');
  expect(await into().findByRole('alert')).toHaveTextContent('The search did not answer.');
  answers.search = () => ({ neighborhoods: MATCHES });
  fireEvent.click(into().getByRole('button', { name: 'Retry' }));
  expect(await into().findByRole('button', { name: /Sample Lakes/ })).toBeInTheDocument();
});

it('an answer to older words never shows, and an empty box shows none', async () => {
  await edit();
  let late;
  answers.search = () => new Promise((resolve) => { late = resolve; });
  await find('lakes');
  fireEvent.change(into().getByRole('searchbox'), { target: { value: '' } });
  late({ neighborhoods: MATCHES });
  await new Promise((resolve) => { setTimeout(resolve, 300); });
  expect(into().queryByRole('listitem')).toBeNull();
  expect(calls('search')).toHaveLength(1);
});

it('Undo asks, puts a merge back, and says what stays', async () => {
  hood = { ...hood, ...LAKES, mergedIn: [{ mergeId: 'm1', name: 'Cove at Sample Lakes' }, { mergeId: 'm2', name: 'Old Lakes' }] };
  answers.undo = () => { throw refusal('Undo the later merge into Old Lakes first'); };
  const { onChanged } = await edit();
  const names = within(screen.getByRole('region', { name: 'Other names' }));
  fireEvent.click(names.getByRole('button', { name: 'Undo Cove at Sample Lakes' }));
  expect(await screen.findByRole('dialog', { name: 'Confirmation' })).toHaveTextContent('Undo the merge of Cove at Sample Lakes? Its homes and entrances go back to it.');
  await answer('Undo');
  expect(await names.findByRole('alert')).toHaveTextContent('Not undone. Undo the later merge into Old Lakes first');
  expect(onChanged).not.toHaveBeenCalled();
  answers.undo = () => { hood = { ...hood, mergedIn: [{ mergeId: 'm2', name: 'Old Lakes' }] }; return { homesKept: 1, entriesKept: 1 }; };
  fireEvent.click(names.getByRole('button', { name: 'Undo Cove at Sample Lakes' }));
  await answer('Undo');
  expect(await screen.findByText('Cove at Sample Lakes is on its own again. 2 items changed since stay here.')).toBeInTheDocument();
  expect(calls('undo').at(-1).slice(0, 1)).toEqual(['/admin/neighborhood-access/merges/m1/undo']);
  expect(names.getAllByRole('listitem').map((row) => row.textContent)).toEqual(['Old LakesUndo']);
  expect(onChanged).toHaveBeenCalledTimes(1);
});

it('Undo says when something typed can be lost with it, and Cancel keeps that', async () => {
  hood = { ...hood, ...LAKES, mergedIn: [{ mergeId: 'm1', name: 'Cove at Sample Lakes' }] };
  await edit();
  fireEvent.change(screen.getByLabelText('Code'), { target: { value: '#1234' } });
  fireEvent.click(screen.getByRole('button', { name: 'Undo Cove at Sample Lakes' }));
  expect(await screen.findByRole('dialog', { name: 'Confirmation' })).toHaveTextContent('Undo the merge of Cove at Sample Lakes without saving? Its homes and entrances go back to it.');
  await answer('Cancel');
  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Confirmation' })).toBeNull());
  expect(calls('undo')).toHaveLength(0);
  expect(screen.getByLabelText('Code')).toHaveValue('#1234');
});
