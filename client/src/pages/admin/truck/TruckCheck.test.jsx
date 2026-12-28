// @vitest-environment jsdom
// The truck check: every item Here unless an earlier check reported it, one tap per problem, one Save with a state for every
// item. A list the office changed reloads.
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import TruckCheck from './TruckCheck';

const { shrink } = vi.hoisted(() => ({ shrink: vi.fn(async (file) => file) }));
vi.mock('../../../utils/imageCompression', async (real) => ({ ...(await real()), shrinkServicePhotoFile: shrink }));

const METER = { id: 'e1', name: 'Moisture meter', asset_tag: 'T-002', category: 'tool', open_issue: null, photoUrl: 'data:image/webp;base64,AAAA' };
const SPRAYER = { id: 'e2', name: 'B&G sprayer', asset_tag: 'T-001', category: 'sprayer', open_issue: 'missing' };
const TRUCK = { id: 'v1', name: 'Sample truck' };
const PARTS = [['tires', 'Tires'], ['lights', 'Lights'], ['leaks', 'Leaks'], ['warning_lights', 'Warning lights']].map(([part, label]) => ({ part, label, open_issue: false }));
const OK = PARTS.map(({ part }) => ({ part, state: 'ok', note: '' }));
let status;
let saved;
let posts;
const reply = (body, code = 200) => new Response(JSON.stringify(body), { status: code, headers: { 'Content-Type': 'application/json' } });

beforeEach(() => {
  posts = [];
  status = () => reply({ truck: TRUCK, truckParts: PARTS, kit: [METER, SPRAYER] });
  saved = () => reply({ check: { id: 'k1' } }, 201);
  vi.stubGlobal('fetch', vi.fn(async (url, options = {}) => {
    expect(String(url)).toContain('/api/tech/truck-check');
    if (options.method !== 'POST') return status();
    const form = options.body instanceof FormData ? options.body : null;
    posts.push({ ...JSON.parse(form ? form.get('check') : options.body), files: form ? [...form.keys()].filter((key) => key !== 'check') : [] });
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
  expect(posts[0].vehicleId).toBe('v1');
  expect(posts[0].truck).toEqual(OK);
  expect(posts[0].files).toEqual([]);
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
  // The answers are saved nowhere yet, so the X asks first.
  fireEvent.click(screen.getByRole('button', { name: 'Close' }));
  expect(onClose).not.toHaveBeenCalled();
  fireEvent.click(await screen.findByRole('button', { name: 'Leave' }));
  await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
});

it('reloads a list the office changed, and asks for another look before it saves', async () => {
  const { onSaved } = open();
  await screen.findByText('Moisture meter');
  fireEvent.click(item('Moisture meter').getByRole('button', { name: 'Missing' }));
  saved = () => reply({ error: 'The truck list changed since it was loaded', code: 'kit_changed', kit: [] }, 409);
  status = () => reply({ truck: TRUCK, truckParts: PARTS, kit: [METER, { ...METER, id: 'e3', asset_tag: 'T-003' }, { ...METER, id: 'e4', asset_tag: null, serial_number: '48213' }] });
  save();
  expect(await screen.findByRole('alert')).toHaveTextContent('The office changed this list');
  expect(reads()).toBe(2);
  // Items of one name are told apart by their tag, or their serial number, and the old answers are gone.
  for (const own of ['T-002', 'T-003', 'serial 48213']) expect(picked(`Moisture meter ${own}`)).toEqual(['Here']);
  expect(onSaved).not.toHaveBeenCalled();
});

it('says when there is nothing to check, with the way to fix it for the office only', async () => {
  status = () => reply({ truck: null, truckParts: [], kit: [] });
  open();
  expect(await screen.findByText('No truck is assigned to you.')).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument();
  expect(screen.queryByRole('link')).not.toBeInTheDocument();
  cleanup();
  // A truck with no tools on its list is still checked itself, and the office can add the first one.
  status = () => reply({ truck: TRUCK, truckParts: PARTS, kit: [] });
  const { onSaved } = open(true);
  expect(await screen.findByText('Nothing is listed on this truck.')).toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'Add' })).toHaveAttribute('href', '/admin/equipment?tab=assets&new=1&truck=v1');
  save();
  await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
  expect(posts[0]).toMatchObject({ truck: OK, results: [] });
});

it('starts a truck part from what an earlier check reported, and sends a problem with its note and picture', async () => {
  vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: () => 'blob:light', revokeObjectURL: () => {} }));
  status = () => reply({ truck: TRUCK, truckParts: PARTS.map((part) => ({ ...part, open_issue: part.part === 'leaks' })), kit: [METER] });
  const { onSaved } = open();
  await screen.findByText('Tires');
  expect(picked('Tires')).toEqual(['OK']);
  expect(picked('Leaks')).toEqual(['Problem']);
  fireEvent.click(item('Leaks').getByRole('button', { name: 'OK' }));
  fireEvent.click(item('Lights').getByRole('button', { name: 'Problem' }));
  fireEvent.change(screen.getByLabelText('Note about Lights'), { target: { value: 'Left brake light out' } });
  const photo = new File(['x'], 'light.jpg', { type: 'image/jpeg' });
  fireEvent.change(document.querySelector('input[type="file"]'), { target: { files: [photo] } });
  await screen.findByAltText('light.jpg');
  await waitFor(() => expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled());
  save();
  await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
  expect(posts[0].truck).toEqual(OK.map((part) => (part.part === 'lights' ? { part: 'lights', state: 'problem', note: 'Left brake light out' } : part)));
  expect(posts[0].files).toEqual(['photos:lights']);
});

it('saves once a problem is OK after all, though its picture was still being made ready', async () => {
  shrink.mockReturnValueOnce(new Promise(() => {}));
  const { onSaved } = open();
  await screen.findByText('Lights');
  fireEvent.click(item('B&G sprayer').getByRole('button', { name: 'Here' }));
  fireEvent.click(item('Lights').getByRole('button', { name: 'Problem' }));
  fireEvent.change(document.querySelector('input[type="file"]'), { target: { files: [new File(['x'], 'light.jpg', { type: 'image/jpeg' })] } });
  await waitFor(() => expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled());
  fireEvent.click(item('Lights').getByRole('button', { name: 'OK' }));
  expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();
  save();
  await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
  expect(posts[0].truck).toEqual(OK);
});

it('lets a technician ask for equipment that is not on the list', async () => {
  open();
  await screen.findByText('Moisture meter');
  fireEvent.click(screen.getByRole('button', { name: 'Add' }));
  expect(screen.getByRole('form', { name: 'Ask for something not listed' })).toBeInTheDocument();
  expect(screen.queryByRole('radiogroup')).not.toBeInTheDocument();
});

it('shows what the server said when the list does not load, and tries again', async () => {
  status = () => reply({ error: 'More than one truck is assigned to you. Ask the office to fix the assignment.', code: 'ambiguous_truck' }, 409);
  open();
  expect(await screen.findByRole('alert')).toHaveTextContent('More than one truck is assigned to you.');
  status = () => reply({ truck: TRUCK, truckParts: PARTS, kit: [METER] });
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  expect(await screen.findByText('Moisture meter')).toBeInTheDocument();
});

it('says what service the truck is due for above the list, and nothing when none is', async () => {
  const services = [
    { task: 'Brake Inspection', unit: 'days', left: -2 },
    { task: 'Oil change (5W-30)', unit: 'miles', left: 400 },
    { task: 'Air filter', unit: 'days', left: 1 },
  ];
  status = () => reply({ truck: TRUCK, truckParts: PARTS, kit: [], services });
  open();
  const oil = await screen.findByText('Oil change due in 400 miles.');
  expect(oil.compareDocumentPosition(screen.getByRole('heading', { name: 'Truck' })) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(screen.getByText('Brake Inspection overdue.')).toHaveClass('text-alert-fg');
  expect(oil).not.toHaveClass('text-alert-fg');
  expect(screen.getByText('Air filter due in 1 day.')).toBeInTheDocument();
  cleanup();
  status = () => reply({ truck: TRUCK, truckParts: PARTS, kit: [], services: [] });
  open();
  await screen.findByText('Tires');
  expect(screen.queryByText(/due in|overdue/)).not.toBeInTheDocument();
});
