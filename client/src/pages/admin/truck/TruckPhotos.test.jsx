// @vitest-environment jsdom
// Truck photos: seven tiles, one Save with all of them, and the last set beside the new one in Equipment.
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import LastTruckPhotos from './LastTruckPhotos';
import TruckPhotos from './TruckPhotos';

vi.mock('../../../utils/imageCompression', async (real) => ({ ...(await real()), shrinkServicePhotoFile: async (file) => file }));

const LABELS = ['Front', 'Rear', 'Driver side', 'Passenger side', 'Cab', 'Cargo area', 'Chemical box'];
const reply = (body, code = 200) => new Response(JSON.stringify(body), { status: code, headers: { 'Content-Type': 'application/json' } });
let posts;
let saved;
let sets;

beforeEach(() => {
  posts = [];
  saved = () => reply({ set: { id: 's1' } }, 201);
  sets = () => reply({ sets: [] });
  let n = 0;
  URL.createObjectURL = vi.fn(() => `blob:${n += 1}`);
  URL.revokeObjectURL = vi.fn();
  vi.stubGlobal('fetch', vi.fn(async (url, options = {}) => {
    if (String(url).endsWith('/admin/equipment-maintenance/v1/photos')) return sets();
    if (options.method !== 'POST') return reply({ truck: { id: 'v1', name: 'Sample truck' }, truckParts: [], kit: [] });
    expect(String(url)).toContain('/tech/truck-check/photos');
    posts.push({ ...JSON.parse(options.body.get('check')), files: [...options.body.entries()].filter(([key]) => key !== 'check').map(([key, file]) => `${key}=${file.name}`) });
    return saved();
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const take = async (label, name = `${label}.jpg`, again = false) => {
  fireEvent.change(await screen.findByLabelText(again ? `Take ${label} again` : `Take ${label}`), { target: { files: [new File(['x'], name, { type: 'image/jpeg' })] } });
  await screen.findByLabelText(`Take ${label} again`);
};
const save = async () => {
  await waitFor(() => expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled());
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
};
const open = () => {
  const events = { onClose: vi.fn(), onSaved: vi.fn() };
  render(<MemoryRouter><TruckPhotos {...events} /></MemoryRouter>);
  return events;
};

it('opens the camera from each tile, names what is not taken, and saves all seven once', async () => {
  const { onSaved } = open();
  expect(await screen.findByLabelText('Take Front')).toHaveAttribute('capture', 'environment');
  for (const label of LABELS.slice(0, 5)) await take(label);
  await save();
  expect(await screen.findByText('Not taken: Cargo area, Chemical box.')).toBeInTheDocument();
  expect(posts).toEqual([]);

  await take('Cargo area');
  expect(screen.getByText('Not taken: Chemical box.')).toBeInTheDocument();
  await take('Chemical box');
  expect(screen.queryByText(/Not taken/)).toBeNull();
  await take('Front', 'better.jpg', true);
  await save();
  await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
  expect(posts).toEqual([{ vehicleId: 'v1', clientKey: expect.any(String), files: [
    'photos:front=better.jpg', 'photos:rear=Rear.jpg', 'photos:driver_side=Driver side.jpg', 'photos:passenger_side=Passenger side.jpg',
    'photos:cab=Cab.jpg', 'photos:cargo=Cargo area.jpg', 'photos:chemical_box=Chemical box.jpg'] }]);
});

it('refuses a picture the server would not keep as soon as it is taken', async () => {
  open();
  fireEvent.change(await screen.findByLabelText('Take Front'), { target: { files: [new File(['x'], 'a.heic', { type: 'image/heic' })] } });
  expect(await screen.findByText('That picture is not a JPG, PNG or WebP. Take it again.')).toBeInTheDocument();
  await take('Front');
  expect(screen.queryByText(/is not a JPG/)).toBeNull();
});

it('asks before the X or Escape drops photos that are not saved', async () => {
  const { onClose } = open();
  await take('Front');
  fireEvent.click(screen.getByRole('button', { name: 'Close' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
  expect(onClose).not.toHaveBeenCalled();
  expect(screen.getByLabelText('Take Front again')).toBeInTheDocument();
  fireEvent.keyDown(document, { key: 'Escape' });
  fireEvent.click(await screen.findByRole('button', { name: 'Leave' }));
  await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
});

it('after a failed save the same photos keep their key, and a new photo is a new set', async () => {
  const { onSaved } = open();
  for (const label of LABELS) await take(label);
  saved = () => reply({ error: 'The photos were not stored.' }, 503);
  await save();
  expect(await screen.findByText('The photos were not stored.')).toBeInTheDocument();
  await save();
  await waitFor(() => expect(posts).toHaveLength(2));
  await take('Cab', 'again.jpg', true);
  saved = () => reply({ set: { id: 's1' } }, 201);
  await save();
  await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
  expect(posts[1].clientKey).toBe(posts[0].clientKey);
  expect(posts[2].clientKey).not.toBe(posts[0].clientKey);
});

it('Equipment shows the last set beside the new one, and a tap enlarges a picture', async () => {
  const all = (day) => Object.fromEntries(['front', 'rear', 'driver_side', 'passenger_side', 'cab', 'cargo', 'chemical_box'].map((slot) => [slot, `https://p/${day}-${slot}`]));
  const { cab: _cab, ...withoutCab } = all('old');
  sets = () => reply({ sets: [{ id: 'b', takenAt: '2027-01-17T15:00:00Z', photos: all('new') }, { id: 'a', takenAt: '2027-01-03T15:00:00Z', photos: withoutCab }] });
  render(<LastTruckPhotos truckId="v1" />);
  expect(await screen.findByText('Last, Jan 3')).toBeInTheDocument();
  expect(screen.getByText('New, Jan 17')).toBeInTheDocument();
  expect(screen.getAllByRole('button')[0]).toHaveAccessibleName('Enlarge Last Front');
  expect(screen.getAllByText('No photo')).toHaveLength(1);
  fireEvent.click(screen.getByRole('button', { name: 'Enlarge New Front' }));
  expect(screen.getByRole('dialog', { name: 'New Front' }).querySelector('img')).toHaveAttribute('src', 'https://p/new-front');
});

it('Equipment shows nothing before the first set, and one line with Retry when the read fails', async () => {
  sets = () => reply({ error: 'down' }, 500);
  const { container } = render(<LastTruckPhotos truckId="v1" />);
  expect(await screen.findByText('Truck photos did not load.')).toBeInTheDocument();
  sets = () => reply({ sets: [] });
  fireEvent.click(screen.getByRole('button', { name: /retry/i }));
  await waitFor(() => expect(container).toBeEmptyDOMElement());
});
