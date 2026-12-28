// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const { adminFetch } = vi.hoisted(() => ({ adminFetch: vi.fn() }));
vi.mock('../../../utils/admin-fetch', () => ({ adminFetch }));

import Review from './Review';

const COVE = { id: 'n4', name: 'Cove at Sample Lakes', county: 'Manatee', propertyCount: 2 };
const LAKES = { id: 'n1', name: 'Sample Lakes', county: 'Manatee', propertyCount: 5 };
const entrance = (id, gateLabel, more) => ({
  id, gateLabel, accessType: 'keypad', code: '#0000', instructions: null, status: 'active', stale: false, conflict: false, lastConfirmedAt: null, ...more,
});
const refusal = (message, status = 409) => Object.assign(new Error(message), { status });

// What the server holds, and what it answers to each kind of request.
let pairs;
let hoods;
let answers;
const kindOf = (path, options) => {
  if (path.endsWith('/dismiss')) return 'different';
  if (path.endsWith('/merge-suggestions')) return 'pairs';
  if (path.endsWith('/unplaced')) return 'homes';
  if (path.startsWith('/admin/access-codes/found')) return 'codes';
  if (path.endsWith('/merge')) return JSON.parse(options.body).dryRun ? 'try' : 'merge';
  return options?.method === 'PATCH' ? 'confirm' : 'hoods';
};
const calls = (kind) => adminFetch.mock.calls.filter(([path, options]) => kindOf(path, options) === kind);
const sent = (kind) => calls(kind).map(([path, { body }]) => [path, JSON.parse(body)]);

beforeEach(() => {
  pairs = [{ source: COVE, target: LAKES }];
  hoods = [{ ...LAKES, id: 'n2', name: 'Sample Preserve', entries: [entrance('e1', 'North gate', { status: 'needs_confirm' }), entrance('e2', 'Main gate')] }];
  answers = {
    pairs: () => ({ suggestions: pairs }),
    hoods: () => ({ neighborhoods: hoods }),
    homes: () => ({ homes: [] }),
    codes: () => ({ items: [] }),
    try: () => ({ homes: 2, entries: 1, duplicatesRetired: 0 }),
    merge: () => { pairs = []; return { mergeId: 'm1' }; },
    different: () => { pairs = []; return { dismissed: true }; },
    confirm: () => { hoods = []; return { id: 'e1', status: 'active' }; },
  };
  adminFetch.mockReset();
  adminFetch.mockImplementation(async (path, options) => answers[kindOf(path, options)](path));
});
afterEach(cleanup);

const page = (props) => <MemoryRouter><Review words="" version={0} linkTo={(id) => `/open/${id}`} {...props} /></MemoryRouter>;
const lines = (title) => within(screen.getByRole('region', { name: title })).getAllByRole('listitem').map((row) => row.textContent);
const tap = (name) => fireEvent.click(screen.getByRole('button', { name }));
const samePlace = async () => {
  tap('Review Cove at Sample Lakes and Sample Lakes');
  const popUp = await screen.findByRole('dialog', { name: 'Same place?' });
  await within(popUp).findByText(/move to Sample Lakes/);
  return within(popUp);
};

it('lists the pairs that may be one place, and each code that waits, under its neighborhood', async () => {
  hoods.push({
    ...LAKES, entries: [
      entrance('e3', 'Main gate', { status: 'needs_confirm', conflict: true, code: '1111' }),
      entrance('e4', 'South gate', { accessType: 'guard', code: null, instructions: 'Say Waves', stale: true }),
      entrance('e5', 'West gate', { status: 'needs_confirm', markedWrongAt: '2026-04-09T16:00:00.000Z', markedWrongBy: 'Sample Tech' }),
    ],
  });
  render(page());
  await screen.findByRole('region', { name: 'Codes to confirm' });
  expect(lines('Possible duplicates')).toEqual(['Cove at Sample LakesSample LakesReview']);
  expect(lines('Codes to confirm')).toEqual([
    'Sample PreserveNorth gate#0000Confirm',
    'Sample LakesMain gateNot confirmed, and another code is on file1111Confirm',
    'Sample LakesSouth gateSay WavesNever confirmedConfirm',
    expect.stringMatching(/^Sample LakesWest gateReported wrong by Sample Tech, .+#0000Confirm$/),
  ]);
  expect(screen.getByRole('link', { name: /^Sample Preserve/ })).toHaveAttribute('href', '/open/n2');
  expect(calls('hoods')[0][0]).toBe('/admin/neighborhood-access?filter=needs_confirm&limit=200&offset=0');
});

it('Review shows the two and what moves; Merge does it, and the pair goes', async () => {
  render(page());
  await screen.findByText('Possible duplicates');
  const popUp = await samePlace();
  expect(popUp.getAllByRole('listitem').map((row) => row.textContent)).toEqual(['Cove at Sample Lakes2 properties', 'Sample Lakes5 properties']);
  expect(popUp.getByText('2 homes and 1 entrance move to Sample Lakes. Cove at Sample Lakes stays as another name for it.')).toBeInTheDocument();
  fireEvent.click(popUp.getByRole('button', { name: 'Merge' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(screen.queryByText('Possible duplicates')).toBeNull();
  expect(sent('merge')).toEqual([['/admin/neighborhood-access/n4/merge', { into: 'n1' }]]);
  expect(calls('different')).toHaveLength(0);
});

it('Different keeps both and never merges; a refusal is said and both answers stay', async () => {
  const keep = answers.different;
  answers.different = () => { throw refusal('Neighborhood not found', 404); };
  render(page());
  await screen.findByText('Possible duplicates');
  const popUp = await samePlace();
  fireEvent.click(popUp.getByRole('button', { name: 'Different' }));
  expect(await popUp.findByRole('alert')).toHaveTextContent('Not saved. Neighborhood not found');
  expect(popUp.getByRole('button', { name: 'Merge' })).toBeEnabled();
  answers.different = keep;
  fireEvent.click(popUp.getByRole('button', { name: 'Different' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(sent('different').at(-1)).toEqual(['/admin/neighborhood-access/merge-suggestions/dismiss', { sourceId: 'n4', targetId: 'n1' }]);
  expect(calls('merge')).toHaveLength(0);
  expect(screen.queryByText('Possible duplicates')).toBeNull();
});

it('two that cannot be merged can still be told apart, also while the count is on its way', async () => {
  let refuse;
  answers.try = () => new Promise((_, reject) => { refuse = () => reject(refusal('Both neighborhoods have a gate location. Clear one, then merge.')); });
  let saved;
  answers.different = () => new Promise((resolve) => { saved = () => resolve({ dismissed: true }); });
  render(page());
  await screen.findByText('Possible duplicates');
  tap('Review Cove at Sample Lakes and Sample Lakes');
  const popUp = within(await screen.findByRole('dialog', { name: 'Same place?' }));
  expect(popUp.getByRole('button', { name: 'Merge' })).toBeDisabled();
  fireEvent.click(popUp.getByRole('button', { name: 'Different' }));
  await act(async () => refuse());
  // The count's late refusal does not free the button that is still saving.
  expect(popUp.getByRole('alert')).toHaveTextContent('Clear one, then merge.');
  expect(popUp.getByRole('button', { name: 'Different' })).toBeDisabled();
  expect(popUp.getByRole('button', { name: 'Merge' })).toBeDisabled();
  await act(async () => saved());
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
});

it('a refused Different keeps the counts that came while it was sent', async () => {
  const ends = {};
  const wait = (name) => () => new Promise((resolve, reject) => { ends[name] = { resolve, reject }; });
  answers.try = wait('counts');
  answers.different = wait('different');
  render(page());
  await screen.findByRole('region', { name: 'Possible duplicates' });
  tap('Review Cove at Sample Lakes and Sample Lakes');
  await screen.findByRole('dialog', { name: 'Same place?' });
  tap('Different');
  await act(async () => ends.counts.resolve({ homes: 2, entries: 1, duplicatesRetired: 0 }));
  await act(async () => ends.different.reject(refusal('That did not work.')));
  expect(screen.getByRole('alert')).toHaveTextContent('Not saved. That did not work.');
  expect(screen.getByText(/move to Sample Lakes/)).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Merge' })).toBeEnabled();
});

it('Confirm keeps the code and its row goes; with nothing left it says so', async () => {
  pairs = [];
  render(page());
  fireEvent.click(await screen.findByRole('button', { name: 'Confirm Sample Preserve, North gate' }));
  expect(await screen.findByText('Nothing to review.')).toBeInTheDocument();
  // With the code the row showed: the server confirms that one, and no other that came since.
  expect(sent('confirm')).toEqual([['/admin/neighborhood-access/entries/e1', { action: 'confirm', shown: '#0000' }]]);
  expect(screen.queryByRole('region')).toBeNull();
});

it('Confirm of an entrance that has no code says that it showed none', async () => {
  pairs = [];
  hoods = [{ ...LAKES, entries: [entrance('e4', 'South gate', { accessType: 'guard', code: null, instructions: 'Say Waves', stale: true })] }];
  render(page());
  fireEvent.click(await screen.findByRole('button', { name: 'Confirm Sample Lakes, South gate' }));
  await waitFor(() => expect(sent('confirm')).toEqual([['/admin/neighborhood-access/entries/e4', { action: 'confirm', shown: null }]]));
});

it('a search asks the server for the codes and keeps the pairs it names; older rows never stand under it', async () => {
  const { rerender } = render(page());
  await screen.findByText('Codes to confirm');
  let answer;
  answers.hoods = () => new Promise((resolve) => { answer = resolve; });
  rerender(page({ words: 'cove' }));
  expect(screen.queryByText('Codes to confirm')).toBeNull();
  expect(lines('Possible duplicates')).toEqual(['Cove at Sample LakesSample LakesReview']);
  expect(calls('hoods').at(-1)[0]).toBe('/admin/neighborhood-access?q=cove&filter=needs_confirm&limit=200&offset=0');
  await act(async () => answer({ neighborhoods: [] }));
  expect(screen.queryByRole('status')).toBeNull();
  answers.hoods = () => ({ neighborhoods: [] });
  rerender(page({ words: 'zzz' }));
  expect(await screen.findByText('Nothing matches.')).toBeInTheDocument();
  expect(calls('pairs')).toHaveLength(1);
});

it('a code confirmed while the search changes reads what the search asks now', async () => {
  const ends = {};
  const wait = (name) => new Promise((resolve) => { ends[name] = resolve; });
  const { rerender } = render(page());
  await screen.findByRole('region', { name: 'Codes to confirm' });
  answers.confirm = () => wait('confirm');
  tap('Confirm Sample Preserve, North gate');
  answers.hoods = (path) => wait(new URLSearchParams(path.split('?')[1]).get('q'));
  rerender(page({ words: 'lakes' }));
  await waitFor(() => expect(ends.lakes).toBeTruthy());
  const first = ends.lakes;
  await act(async () => ends.confirm({}));
  // The refresh asks for the same words, so whichever answer comes last is the list of this search.
  expect(calls('hoods').slice(1).map(([path]) => new URLSearchParams(path.split('?')[1]).get('q'))).toEqual(['lakes', 'lakes']);
  const found = { neighborhoods: [{ ...LAKES, entries: [entrance('e3', 'Main gate', { status: 'needs_confirm' })] }] };
  await act(async () => { first(found); ends.lakes(found); });
  expect(lines('Codes to confirm')).toEqual(['Sample LakesMain gate#0000Confirm']);
});

it('a list that did not load is said, and Retry asks for that one only', async () => {
  const loads = answers.pairs;
  answers.pairs = () => { throw new TypeError('Failed to fetch'); };
  const { rerender } = render(page());
  expect(await screen.findByText('Not everything loaded.')).toBeInTheDocument();
  expect(lines('Codes to confirm')).toHaveLength(1);
  answers.pairs = loads;
  tap('Retry');
  expect(await screen.findByText('Possible duplicates')).toBeInTheDocument();
  expect(screen.queryByRole('alert')).toBeNull();
  expect(calls('hoods')).toHaveLength(1);
  // Read again after a change in a pop-up, it keeps what is known.
  answers.hoods = () => { throw refusal('Could not load gate codes', 500); };
  rerender(page({ version: 1 }));
  expect(await screen.findByText('This may be out of date.')).toBeInTheDocument();
  expect(lines('Codes to confirm')).toHaveLength(1);
  expect(calls('pairs')).toHaveLength(3);
});

it('an answer that comes after its pair was closed leaves the one open now alone', async () => {
  const VILLAGE = { id: 'n7', name: 'Sample Village', county: 'Manatee', propertyCount: 1 };
  pairs = [{ source: COVE, target: LAKES }, { source: VILLAGE, target: LAKES }];
  let end;
  answers.different = () => new Promise((resolve) => { end = resolve; });
  render(page());
  await screen.findByRole('region', { name: 'Possible duplicates' });
  const popUp = await samePlace();
  fireEvent.click(popUp.getByRole('button', { name: 'Different' }));
  await waitFor(() => expect(calls('different')).toHaveLength(1));
  fireEvent.click(popUp.getByRole('button', { name: 'Close' }));
  tap('Review Sample Village and Sample Lakes');
  await screen.findByText(/Sample Village stays as another name for it/);
  pairs = pairs.slice(1);
  await act(async () => end({ dismissed: true }));
  await waitFor(() => expect(lines('Possible duplicates')).toEqual(['Sample VillageSample LakesReview']));
  expect(screen.getByRole('dialog', { name: 'Same place?' })).toHaveTextContent('Sample Village');
});
