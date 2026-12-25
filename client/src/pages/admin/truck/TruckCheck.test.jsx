// @vitest-environment jsdom
// The truck check: every item Here unless an earlier check reported it, one tap per problem, one Save with a state for every
// item. A list the office changed reloads.
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import TruckCheck from './TruckCheck';

const METER = { id: 'e1', name: 'Moisture meter', asset_tag: 'T-002', category: 'tool', open_issue: null, photoUrl: 'data:image/webp;base64,AAAA' };
const SPRAYER = { id: 'e2', name: 'B&G sprayer', asset_tag: 'T-001', category: 'sprayer', open_issue: 'missing' };
const TRUCK = { id: 'v1', name: 'Sample truck' };
let status;
let saved;
let posts;
const reply = (body, code = 200) => new Response(JSON.stringify(body), { status: code, headers: { 'Content-Type': 'application/json' } });

beforeEach(() => {
  posts = [];
  status = () => reply({ truck: TRUCK, kit: [METER, SPRAYER] });
  saved = () => reply({ check: { id: 'k1' } }, 201);
  vi.stubGlobal('fetch', vi.fn(async (url, options = {}) => {
    expect(String(url)).toContain('/api/tech/truck-check');
    if (options.method !== 'POST') return status();
    posts.push(JSON.parse(options.body));
    return saved();
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

function open(isAdmin = false) {
  const events = { onClose: vi.fn(), onSaved: vi.fn() };
  render(<MemoryRouter><TruckCheck isAdmin={isAdmin} {...events} /></MemoryRouter>);
  return events;
}
const item = (name) => within(screen.getByRole('group', { name }));
const picked = (name) => item(name).getAllByRole('button', { pressed: true }).map((button) => button.textContent);
const save = () => fireEvent.click(screen.getByRole('button', { name: 'Save' }));
const reads = () => fetch.mock.calls.filter(([, options]) => options?.method !== 'POST').length;

it('starts from Here, or from what an earlier check reported, and saves a state for every item', async () => {
  const { onSaved } = open();
  expect(await screen.findByText('Moisture meter')).toBeInTheDocument();
  expect(screen.getByText('Sample truck')).toBeInTheDocument();
  expect(picked('Moisture meter')).toEqual(['Here']);
  expect(picked('B&G sprayer')).toEqual(['Missing']);
  expect(screen.getByLabelText('Note about B&G sprayer')).toBeInTheDocument();
  // Each with the picture Equipment shows.
  expect(screen.getByText('Moisture meter').closest('li').querySelector('img')).toHaveAttribute('src', METER.photoUrl);

  fireEvent.change(screen.getByLabelText('Note about B&G sprayer'), { target: { value: 'Left at the shop' } });
  fireEvent.click(item('B&G sprayer').getByRole('button', { name: 'Here' }));
  expect(screen.queryByLabelText('Note about B&G sprayer')).not.toBeInTheDocument();
  fireEvent.click(item('Moisture meter').getByRole('button', { name: 'Damaged' }));
  fireEvent.change(screen.getByLabelText('Note about Moisture meter'), { target: { value: 'Cracked screen' } });
  save();

  await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
  expect(posts).toHaveLength(1);
  // What was typed for an item that is here after all stays behind.
  expect(posts[0].results).toEqual([
    { equipmentId: 'e1', state: 'damaged', note: 'Cracked screen' },
    { equipmentId: 'e2', state: 'present', note: '' },
  ]);
  expect(posts[0].clientKey).toMatch(/^[A-Za-z0-9_-]{8,64}$/);
});

it('says why a save failed and keeps the answers: the ones last sent go again as one check, others as a new one', async () => {
  const { onSaved, onClose } = open();
  await screen.findByText('Moisture meter');
  saved = () => reply({ error: 'Database unavailable' }, 503);
  fireEvent.click(item('Moisture meter').getByRole('button', { name: 'Missing' }));
  save();
  // What is being saved is not left behind.
  expect(screen.getByRole('button', { name: 'Close' })).toBeDisabled();
  expect(await screen.findByRole('alert')).toHaveTextContent('Database unavailable');
  expect(picked('Moisture meter')).toEqual(['Missing']);
  // Changed and put back, or tapped again as it was, is still the answer last sent.
  for (const state of ['Here', 'Missing', 'Missing']) fireEvent.click(item('Moisture meter').getByRole('button', { name: state }));
  save();
  await waitFor(() => expect(posts).toHaveLength(2));
  await screen.findByRole('alert');
  fireEvent.click(item('Moisture meter').getByRole('button', { name: 'Here' }));
  save();
  await waitFor(() => expect(posts).toHaveLength(3));
  await screen.findByRole('alert');
  // The first answers after others were sent are the newest word, so a new check.
  fireEvent.click(item('Moisture meter').getByRole('button', { name: 'Missing' }));
  save();
  await waitFor(() => expect(posts).toHaveLength(4));
  const keys = posts.map((post) => post.clientKey);
  expect(keys[1]).toBe(keys[0]);
  expect(new Set(keys).size).toBe(3);
  expect(onSaved).not.toHaveBeenCalled();
  await screen.findByRole('alert');
  fireEvent.click(screen.getByRole('button', { name: 'Close' }));
  expect(onClose).toHaveBeenCalledTimes(1);
});

it('reloads a list the office changed, and asks for another look before it saves', async () => {
  const { onSaved } = open();
  await screen.findByText('Moisture meter');
  fireEvent.click(item('Moisture meter').getByRole('button', { name: 'Missing' }));
  saved = () => reply({ error: 'The truck list changed since it was loaded', code: 'kit_changed', kit: [] }, 409);
  status = () => reply({ truck: TRUCK, kit: [METER, { ...METER, id: 'e3', asset_tag: 'T-003' }, { ...METER, id: 'e4', asset_tag: null, serial_number: '48213' }] });
  save();
  expect(await screen.findByRole('alert')).toHaveTextContent('The office changed this list');
  expect(reads()).toBe(2);
  // Items of one name are told apart by their tag, or their serial number, and the old answers are gone.
  for (const own of ['T-002', 'T-003', 'serial 48213']) expect(picked(`Moisture meter ${own}`)).toEqual(['Here']);
  expect(onSaved).not.toHaveBeenCalled();
});

it('says when there is nothing to check, with the way to fix it for the office only', async () => {
  status = () => reply({ truck: null, kit: [] });
  open();
  expect(await screen.findByText('No truck is assigned to you.')).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument();
  expect(screen.queryByRole('link')).not.toBeInTheDocument();
  cleanup();
  status = () => reply({ truck: TRUCK, kit: [] });
  open(true);
  expect(await screen.findByText('Nothing is listed on this truck.')).toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'Equipment' })).toHaveAttribute('href', '/admin/equipment');
});

it('shows what the server said when the list does not load, and tries again', async () => {
  status = () => reply({ error: 'More than one truck is assigned to you. Ask the office to fix the assignment.', code: 'ambiguous_truck' }, 409);
  open();
  expect(await screen.findByRole('alert')).toHaveTextContent('More than one truck is assigned to you.');
  status = () => reply({ truck: TRUCK, kit: [METER] });
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  expect(await screen.findByText('Moisture meter')).toBeInTheDocument();
});
