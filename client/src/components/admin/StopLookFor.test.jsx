// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import '@testing-library/jest-dom/vitest';
import StopLookFor from './StopLookFor';

vi.mock('../tech/PestPhotos', () => ({ PestPhotoThumb: ({ photo }) => <span data-testid={`thumb-${photo.id}`} />, PestPhotoStrip: ({ photos }) => <span data-testid="strip">{photos?.length || 0}</span> }));

const D = { heading: 'black', border: 'gray', muted: 'gray', teal: 'blue', action: {} };
const problem = (n) => ({ id: `p${n}`, name: `Problem ${n}`, sign: `Sign ${n}`, photo: n === 1 ? 'pic-1' : null });
const card = (fields) => ({ serviceId: 'v1', scheduledDate: '2026-12-23', lookFor: [1, 2, 3, 4, 5, 6, 7].map(problem), lastProducts: null, ...fields });
const entry = { id: 'p1', title: 'Problem 1', traits: ['Orange ring'], fieldChecks: ['Tug the blades.'], techNotes: null, photos: [], libraryPhotos: [{ id: 'pic-1' }], lookAlikes: [{ id: 'x', name: 'Drought stress', difference: 'It greens up after water.', photo: null }] };
const show = (fields, request = vi.fn(async () => ({ entry }))) => { render(<StopLookFor card={card(fields)} request={request} D={D} />); return request; };

afterEach(cleanup);

it('lists the first five for the month, and says how many there are in all', () => {
  show();
  expect(screen.getByRole('heading', { name: 'Look for in December' })).toBeInTheDocument();
  expect(screen.getAllByRole('listitem')).toHaveLength(5);
  expect(screen.getByTestId('thumb-pic-1')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Show all 7' }));
  expect(screen.getAllByRole('listitem')).toHaveLength(7);
  expect(screen.queryByRole('button', { name: /Show all/ })).not.toBeInTheDocument();
  cleanup();
  show({ lookFor: [1, 2, 3, 4, 5, 6].map(problem) });
  expect(screen.getAllByRole('listitem')).toHaveLength(6);
  expect(screen.queryByRole('button', { name: /Show all/ })).not.toBeInTheDocument();
});

it('lists palms apart from shrubs, each with its own five', () => {
  const rows = (section, from, to) => Array.from({ length: to - from + 1 }, (_, i) => ({ ...problem(from + i), section }));
  show({ lookFor: [...rows('Palms', 1, 8), ...rows('Shrubs and hedges', 9, 11)] });
  const palms = screen.getByRole('list', { name: 'Palms' });
  expect(within(palms).getAllByRole('listitem')).toHaveLength(5);
  expect(within(screen.getByRole('list', { name: 'Shrubs and hedges' })).getAllByRole('listitem')).toHaveLength(3);
  fireEvent.click(screen.getByRole('button', { name: 'Show all 8 for palms' }));
  expect(within(palms).getAllByRole('listitem')).toHaveLength(8);
});

it('opens a problem over the stop, and tries again when it does not load', async () => {
  const request = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue({ entry });
  show({}, request);
  fireEvent.click(screen.getByRole('button', { name: /Problem 1/ }));
  const sheet = screen.getByRole('dialog', { name: 'Problem 1' });
  fireEvent.click(await within(sheet).findByRole('button', { name: 'Try again' }));
  expect(await within(sheet).findByText('Tug the blades.')).toBeInTheDocument();
  expect(within(sheet).getByText('Orange ring')).toBeInTheDocument();
  expect(within(sheet).getByTestId('strip')).toHaveTextContent('1');
  expect(within(sheet).getByText('It greens up after water.')).toBeInTheDocument();
  expect(request).toHaveBeenLastCalledWith('/tech/knowledge/species/p1');
  fireEvent.click(within(sheet).getByRole('button', { name: 'Close' }));
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
});

it('shows what was used last time, by short name', () => {
  show({ lookFor: [], lastProducts: { date: '2026-11-20', callback: true, products: [{ name: 'LESCO 90/10 Nonionic Surfactant', amount: '1.28 fl oz' }, { name: 'Celsius WG', amount: null }] } });
  expect(screen.getByRole('heading', { name: 'Used last time, November 20 (callback)' })).toBeInTheDocument();
  expect(screen.getAllByRole('listitem').map((row) => row.textContent)).toEqual(['90/10 Surfactant1.28 fl oz', 'Celsius']);
});

it('says so when last time could not be checked, and shows nothing when there is nothing', () => {
  show({ lookFor: undefined, lastProducts: { unknown: true } });
  expect(screen.getByText('Could not be checked for this address.')).toBeInTheDocument();
  cleanup();
  show({ lookFor: [], lastProducts: null });
  expect(screen.queryByRole('heading')).not.toBeInTheDocument();
});
