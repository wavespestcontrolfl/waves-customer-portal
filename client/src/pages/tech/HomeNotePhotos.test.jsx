// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../utils/ibImages', () => ({
  filesToImageParts: vi.fn(async (files) => ({ parts: Array.from(files, (file) => ({ data: `bytes-${file.name}` })), failed: [], skipped: 0 })),
}));
import { filesToImageParts } from '../../utils/ibImages';
import HomeNoteSection from './HomeNoteSection';

afterEach(cleanup);
const PATH = '/admin/customers/c1/home-note';
const photo = (id) => ({ id, url: `https://fixture.invalid/${id}.jpg` });
const file = (name) => new File(['x'], name, { type: 'image/jpeg' });
const library = (container) => container.querySelector('input[type="file"]:not([capture])');
const setup = async (answer, photos = []) => {
  const request = vi.fn(async (path, options) => (options ? answer(path, options) : { note: null, editable: true, customerId: 'c1', photos }));
  const view = render(<HomeNoteSection request={request} path={PATH} />);
  await screen.findByLabelText('About this home');
  return { request, ...view, writes: () => request.mock.calls.filter(([, options]) => options) };
};

describe('photos beside About this home', () => {
  it('each picked photo is saved for this customer at once and shows under the bar', async () => {
    let held = [];
    const { container, writes } = await setup(async () => { held = [...held, photo(`p${held.length + 1}`)]; return { photos: held }; });
    fireEvent.change(library(container), { target: { files: [file('a.jpg'), file('b.jpg')] } });
    expect(await screen.findByRole('button', { name: 'Open photo 2' })).toBeInTheDocument();
    expect(writes().map(([path, options]) => [path, options.method, JSON.parse(options.body)])).toEqual([
      [`${PATH}/photos`, 'POST', { data: 'bytes-a.jpg', expectedCustomerId: 'c1' }],
      [`${PATH}/photos`, 'POST', { data: 'bytes-b.jpg', expectedCustomerId: 'c1' }],
    ]);
  });

  it('removing asks first, then takes the photo away', async () => {
    const { writes } = await setup(async () => ({ photos: [] }), [photo('p1')]);
    fireEvent.click(screen.getByRole('button', { name: 'Open photo 1' }));
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
    expect(writes()).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: 'Remove photo' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Open photo 1' })).toBeNull());
    expect(writes()[0]).toEqual([`${PATH}/photos/p1`, { method: 'DELETE' }]);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('says why a photo was not saved, by the server or by the phone', async () => {
    const { container } = await setup(async () => { throw new Error('A home can have 12 photos. Remove one first.'); });
    fireEvent.change(library(container), { target: { files: [file('a.jpg')] } });
    expect(await screen.findByText('A home can have 12 photos. Remove one first.')).toBeInTheDocument();
    filesToImageParts.mockResolvedValueOnce({ parts: [], failed: ['b.heic'], skipped: 0 });
    fireEvent.change(library(container), { target: { files: [file('b.heic')] } });
    expect(await screen.findByText("Couldn't read b.heic.")).toBeInTheDocument();
  });

  it('a photo that lands after the panel moved to another home does not show there', async () => {
    let land;
    const request = vi.fn(async (path, options) => (options ? new Promise((resolve) => { land = () => resolve({ photos: [photo('p1')] }); }) : { note: null, editable: true, customerId: path.includes('c1') ? 'c1' : 'c2', photos: [] }));
    const { container, rerender } = render(<HomeNoteSection request={request} path={PATH} />);
    await screen.findByLabelText('About this home');
    fireEvent.change(library(container), { target: { files: [file('a.jpg')] } });
    await waitFor(() => expect(land).toBeTypeOf('function'));
    rerender(<HomeNoteSection request={request} path="/admin/customers/c2/home-note" />);
    await screen.findByLabelText('About this home');
    land();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Add a photo' })).toBeEnabled());
    expect(screen.queryByRole('button', { name: 'Open photo 1' })).toBeNull();
  });

  it('a home whose photos the server did not send has no plus', async () => {
    render(<HomeNoteSection request={vi.fn(async () => ({ note: null, editable: true, customerId: 'c1' }))} path={PATH} />);
    await screen.findByLabelText('About this home');
    expect(screen.queryByRole('button', { name: 'Add a photo' })).toBeNull();
  });
});
