// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import PickSearch from './PickSearch';

afterEach(cleanup);

const KIM = { id: 'c7', name: 'Kim Sample' };
const open = (find, more) => render(<PickSearch label="Customer" find={find} rowOf={({ name }) => ({ name })} none="No customer matches." onPick={() => {}} {...more} />);
const found = (...rows) => ({ rows, total: rows.length });
const type = (words) => fireEvent.change(screen.getByRole('searchbox', { name: 'Customer' }), { target: { value: words } });

it('lists what matches and hands over the one that is tapped; nothing is asked without words', async () => {
  const find = vi.fn(async () => found(KIM, { id: 'c8', name: 'Lee Sample' }));
  const onPick = vi.fn();
  open(find, { onPick, fits: ({ id }) => id !== 'c8' });
  type('   ');
  type(' sample ');
  fireEvent.click(await screen.findByRole('button', { name: 'Kim Sample' }));
  expect(onPick).toHaveBeenCalledWith(KIM);
  expect(screen.queryByText('Lee Sample')).toBeNull();
  expect(find.mock.calls.map(([words, page]) => [words, page])).toEqual([['sample', 1]]);
});

it('new words drop the old rows at once, and an answer to the old ones never stands under them', async () => {
  const ends = {};
  open((words) => new Promise((resolve, reject) => { ends[words] = { resolve, reject }; }));
  type('kim');
  await vi.waitFor(() => expect(ends.kim).toBeTruthy());
  await act(async () => ends.kim.resolve(found(KIM)));
  expect(screen.getByRole('button', { name: 'Kim Sample' })).toBeInTheDocument();
  type('kims');
  expect(screen.queryByRole('button', { name: 'Kim Sample' })).toBeNull();
  await vi.waitFor(() => expect(ends.kims).toBeTruthy());
  type('lee');
  await act(async () => ends.kims.reject(new Error('late')));
  expect(screen.queryByRole('alert')).toBeNull();
  await vi.waitFor(() => expect(ends.lee).toBeTruthy());
  await act(async () => ends.lee.resolve(found()));
  expect(screen.getByText('No customer matches.')).toBeInTheDocument();
});

it('a search that failed never reads as no match, and Retry asks the same words', async () => {
  const find = vi.fn().mockRejectedValueOnce(new Error('down')).mockResolvedValueOnce(found(KIM));
  open(find);
  type('kim');
  expect(await screen.findByRole('alert')).toHaveTextContent('The search did not answer.');
  expect(screen.queryByText('No customer matches.')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  expect(await screen.findByRole('button', { name: 'Kim Sample' })).toBeInTheDocument();
  expect(find.mock.calls.map(([words]) => words)).toEqual(['kim', 'kim']);
});
