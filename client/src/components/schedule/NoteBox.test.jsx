// @vitest-environment jsdom
// New Appointment's notes: talk into both, and put pictures on the internal one.
import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

vi.mock('../../utils/admin-fetch', () => ({ adminFetch: vi.fn(async () => ({ photos: [] })) }));
vi.mock('../tech/DictationButton', () => ({ default: ({ title, onAppend }) => <button type="button" aria-label={title} onClick={() => onAppend('spoken words')} /> }));
vi.mock('./ScheduleSaveNotice', () => ({ showScheduleSaveNotice: vi.fn() }));
vi.mock('../../utils/ibImages', () => ({
  MAX_ATTACHMENTS: 4,
  filesToImageParts: vi.fn(async (files) => ({ parts: [...files].map(({ name }) => ({ data: `data-${name}`, name, previewUrl: `blob:${name}` })), failed: [], skipped: 0 })),
}));
import { adminFetch } from '../../utils/admin-fetch';
import { showScheduleSaveNotice } from './ScheduleSaveNotice';
import NoteBox, { useNotePhotos } from './NoteBox';

afterEach(() => { cleanup(); vi.clearAllMocks(); });

let photos;
function Form() {
  photos = useNotePhotos();
  const [note, setNote] = React.useState('Side gate.');
  return (
    <>
      <NoteBox id="c" label="Customer notes" value="" onChange={vi.fn()} />
      <NoteBox id="i" label="Internal notes" value={note} onChange={setNote} photos={photos} />
    </>
  );
}
const pick = async (container, ...names) => {
  const input = [...container.querySelectorAll('input[type=file]')].at(-1);
  fireEvent.change(input, { target: { files: names.map((name) => new File(['x'], name, { type: 'image/jpeg' })) } });
  await screen.findByAltText(names.at(-1));
};

it('has a mic in both boxes and a picture button only on the internal one', () => {
  render(<Form />);
  expect(screen.getByRole('button', { name: 'Dictate customer notes' })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Dictate internal notes' })).toBeTruthy();
  expect(screen.getAllByRole('button', { name: 'Add a photo' })).toHaveLength(1);
  fireEvent.click(screen.getByRole('button', { name: 'Dictate internal notes' }));
  expect(screen.getByLabelText('Internal notes').value).toBe('Side gate. spoken words');
});

it('offers no picture for a caller who is not a customer yet', () => {
  render(<NoteBox id="i" label="Internal notes" value="" onChange={vi.fn()} photos={{ list: [], add: vi.fn() }} noHome />);
  expect(screen.queryByRole('button', { name: 'Add a photo' })).toBeNull();
});

it('saves the pictures still in the form to the home, only once asked', async () => {
  const { container } = render(<Form />);
  await pick(container, 'gate.jpg', 'nest.jpg');
  fireEvent.click(screen.getByRole('button', { name: 'Remove gate.jpg' }));
  expect(adminFetch).not.toHaveBeenCalled();
  await act(() => photos.save('c1'));
  expect(adminFetch.mock.calls.map(([path, { body }]) => [path, JSON.parse(body)])).toEqual([
    ['/admin/customers/c1/home-note/photos', { data: 'data-nest.jpg', expectedCustomerId: 'c1' }],
  ]);
  expect(showScheduleSaveNotice).not.toHaveBeenCalled();
});

it('says which picture was not saved and still saves the rest', async () => {
  const { container } = render(<Form />);
  await pick(container, 'gate.jpg', 'nest.jpg');
  adminFetch.mockRejectedValueOnce(new Error('A home can have 12 photos. Remove one first.'));
  await act(() => photos.save('c1'));
  expect(adminFetch).toHaveBeenCalledTimes(2);
  await waitFor(() => expect(showScheduleSaveNotice).toHaveBeenCalledWith('Photo not saved.\n\ngate.jpg: A home can have 12 photos. Remove one first.'));
});
