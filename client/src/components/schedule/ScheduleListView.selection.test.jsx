// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import ScheduleListView from './ScheduleListView';

const rows = ['Alpha', 'Beta'].map((name, i) => ({id: `qa-${i}`, customerName: `Synthetic ${name}`, scheduledDate: '2026-09-09', status: 'confirmed'}));
const response = services => ({ok:true, json:async () => ({services,total:services.length})});
const header = () => screen.getByRole('checkbox', {name:'Select all visible appointments'});
const checkbox = name => within(screen.getByText(`Synthetic ${name}`).closest('tr')).getByRole('checkbox');
beforeEach(() => { localStorage.setItem('waves_admin_user', JSON.stringify({ role: 'admin' })); vi.stubGlobal('fetch', vi.fn(async () => response(rows))); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('uses visible IDs after an equal-size disjoint filter and replaces selection with visible rows', async () => {
  fetch.mockResolvedValue(response([rows[0]]));
  render(<ScheduleListView />);
  await screen.findByText('Synthetic Alpha');
  fireEvent.click(checkbox('Alpha'));
  fetch.mockResolvedValue(response([rows[1]]));
  fireEvent.change(screen.getByRole('searchbox', { name: 'Search' }), {target:{value:'Beta'}});
  await screen.findByText('Synthetic Beta');
  expect(header()).not.toBeChecked();
  expect(header()).not.toBePartiallyChecked();
  expect(checkbox('Beta')).not.toBeChecked();
  expect(screen.getByText('1 selected')).toBeInTheDocument();
  fireEvent.click(header());
  expect(checkbox('Beta')).toBeChecked();
  fetch.mockResolvedValue(response(rows));
  fireEvent.change(screen.getByRole('searchbox', { name: 'Search' }), {target:{value:''}});
  await screen.findByText('Synthetic Alpha');
  expect(checkbox('Alpha')).not.toBeChecked();
  expect(checkbox('Beta')).toBeChecked();
  expect(header()).toBePartiallyChecked();
});

it('preserves row identity and partial selection when sorting, then selects and clears the visible set', async () => {
  render(<ScheduleListView />); await screen.findByText('Synthetic Alpha');
  fireEvent.click(checkbox('Beta'));
  fireEvent.click(screen.getByText('Customer'));
  expect(checkbox('Beta')).toBeChecked();
  expect(header()).toBePartiallyChecked();
  fireEvent.click(header());
  expect(header()).toBeChecked();
  expect(header()).not.toBePartiallyChecked();
  expect(screen.getByText('2 selected')).toBeInTheDocument();
  fireEvent.click(header());
  expect(checkbox('Alpha')).not.toBeChecked();
  expect(checkbox('Beta')).not.toBeChecked();
});

it('reassigns every selected visit', async () => {
  render(<ScheduleListView technicians={[{ id: 't1', name: 'Fixture Tech' }]} />); await screen.findByText('Synthetic Alpha');
  fireEvent.click(header());
  fireEvent.change(screen.getByDisplayValue('Choose action…'), { target: { value: 'reassign' } });
  fireEvent.change(screen.getByDisplayValue('Unassign'), { target: { value: 't1' } });
  fireEvent.click(screen.getByRole('button', { name: 'Apply' }));
  const posts = () => fetch.mock.calls.filter(([url]) => String(url).includes('bulk-action')).map(([, init]) => JSON.parse(init.body));
  await waitFor(() => expect(posts()).toEqual([{ action: 'reassign', serviceIds: ['qa-0', 'qa-1'], payload: { technicianId: 't1' } }]));
});

it('does not mark a disjoint next page selected and preserves individual cross-page selection', async () => {
  fetch.mockImplementation(async url => ({ok:true,json:async () => ({services:[rows[new URL(url,'http://test').searchParams.get('page') === '2' ? 1 : 0]], total:51})}));
  render(<ScheduleListView />); await screen.findByText('Synthetic Alpha');
  fireEvent.click(checkbox('Alpha'));
  fireEvent.click(screen.getByRole('button',{name:'Next'}));
  await screen.findByText('Synthetic Beta');
  expect(header()).not.toBeChecked();
  fireEvent.click(checkbox('Beta'));
  expect(header()).toBeChecked();
  expect(screen.getByText('2 selected')).toBeInTheDocument();
});

it.each([true,false])('disables selection for empty or failed results: empty=%s', async empty => {
  fetch.mockResolvedValue(empty ? response([]) : {ok:false,status:503});
  render(<ScheduleListView />);
  if(empty) await screen.findByText('No appointments match your filters');
  else await screen.findByRole('alert');
  expect(header()).toBeDisabled();
  expect(header()).not.toBeChecked();
});

// Audit C13: bulk-action is office-only, so a technician's list has no checkboxes and no bulk bar.
it('a technician gets the plain list: no selection checkboxes, no bulk bar', async () => {
  localStorage.setItem('waves_admin_user', JSON.stringify({ role: 'technician' }));
  render(<ScheduleListView />);
  await screen.findByText('Synthetic Alpha');
  expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
  expect(screen.queryByText(/selected/)).not.toBeInTheDocument();
});
