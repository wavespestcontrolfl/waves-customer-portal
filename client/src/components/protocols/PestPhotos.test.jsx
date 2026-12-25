// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import SopPhotos from './PestPhotos';
import PestPhotoLibrary from './PestPhotoLibrary';

const CARD = { id: 'a', subject: 'chinch-bug', name: 'Chinch bug', line: 'lawn', caption: null, looksLike: ['Black body, white wings'], confusedWith: [{ subject: 'big-eyed-bug', name: 'Big-eyed bug', difference: 'It has large eyes.', photoUrl: 'https://photos.example/b.jpg' }], handCheck: 'Float test', protocol: { program: 'lawn', month: 'Apr' }, approved: true, photoUrl: 'https://photos.example/a.jpg' };
const PAIR = { ...CARD, id: 'b', subject: 'big-eyed-bug', name: 'Big-eyed bug', confusedWith: [], protocol: null, photoUrl: 'https://photos.example/b.jpg' };
const LIST = { photos: [{ ...CARD, approved: false }, PAIR], canDecide: true };
const SUBJECTS = { subjects: [{ value: 'chinch-bug', label: 'Chinch bug', group: 'Lawn' }, { value: 'ghost-ant', label: 'Ghost ant', group: 'Ants' }], suggested: '' };
const answers = {};
const reply = (body, status = 200) => ({ ok: status < 400, status, json: async () => body });
beforeEach(() => {
  Object.keys(answers).forEach((key) => delete answers[key]);
  global.fetch = vi.fn(async (url, options = {}) => (answers[`${options.method || 'GET'} ${String(url).replace(/^.*\/api/, '')}`] || (() => reply({}, 404)))(options));
});
afterEach(cleanup);
const show = (ui) => render(<MemoryRouter>{ui}</MemoryRouter>);

it('opens one photo with its facts, the look-alike with its picture, and a link to the protocol', async () => {
  answers['GET /admin/protocols/photos?line=lawn'] = () => reply({ photos: [CARD, PAIR] });
  show(<SopPhotos line="lawn" />);
  fireEvent.click(await screen.findByRole('button', { name: 'Chinch bug' }));
  const sheet = screen.getByRole('dialog', { name: 'Chinch bug' });
  for (const text of ['Black body, white wings', 'Big-eyed bug: It has large eyes.', 'Float test']) expect(within(sheet).getByText(text)).toBeVisible();
  expect(within(sheet).getByRole('img', { name: 'Big-eyed bug' })).toHaveAttribute('src', 'https://photos.example/b.jpg');
  expect(within(sheet).getByRole('link', { name: 'Our protocol' })).toHaveAttribute('href', '/admin/dispatch?tab=protocols&program=lawn&month=Apr');
  fireEvent.click(within(sheet).getByRole('button', { name: 'Close' }));
  expect(screen.getByRole('button', { name: 'Chinch bug' })).toHaveFocus();
  fireEvent.click(screen.getByRole('button', { name: 'Big-eyed bug' }));
  expect(screen.getByText(/Not named in our protocols/)).toBeVisible();
});

it('shows nothing when no photo is approved, and says so when they do not load', async () => {
  answers['GET /admin/protocols/photos?line=pest'] = () => reply({ photos: [] });
  const { container } = show(<SopPhotos line="pest" />);
  await waitFor(() => expect(global.fetch).toHaveBeenCalled());
  expect(container).toBeEmptyDOMElement();
  cleanup();
  show(<SopPhotos line="termite" />);
  expect(await screen.findByText('Photos did not load.')).toBeInTheDocument();
});

it('loads the office list again from Retry', async () => {
  show(<PestPhotoLibrary />);
  expect(await screen.findByText('Could not load the Pest ID photos.')).toBeVisible();
  answers['GET /admin/protocols/pest-photos'] = () => reply(LIST);
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  expect(await screen.findByRole('heading', { name: 'Chinch bug' })).toBeVisible();
});

it('approves a waiting photo from the office list', async () => {
  answers['GET /admin/protocols/pest-photos'] = () => reply(LIST);
  answers['POST /admin/protocols/pest-photos/a/approve'] = vi.fn(() => reply({ success: true }));
  show(<PestPhotoLibrary />);
  fireEvent.click(await screen.findByRole('button', { name: 'Approve' }));
  await waitFor(() => expect(answers['POST /admin/protocols/pest-photos/a/approve']).toHaveBeenCalled());
});

it('hides every write from an admin who is not the owner', async () => {
  answers['GET /admin/protocols/pest-photos'] = () => reply({ ...LIST, canDecide: false });
  show(<PestPhotoLibrary />);
  await screen.findByRole('heading', { name: 'Chinch bug' });
  expect(screen.queryAllByRole('button')).toHaveLength(0);
});

it('will not save a photo until the privacy box is ticked', async () => {
  answers['GET /admin/protocols/pest-photos'] = () => reply(LIST);
  answers['GET /admin/protocols/pest-photos/subjects?name='] = () => reply(SUBJECTS);
  answers['POST /admin/protocols/pest-photos'] = vi.fn(() => reply({ photo: CARD }, 201));
  show(<PestPhotoLibrary />);
  fireEvent.click(await screen.findByRole('button', { name: /Add a photo/ }));
  await screen.findByRole('option', { name: /Ghost ant/ });
  fireEvent.change(screen.getByLabelText('Find in Pest ID'), { target: { value: 'chin' } });
  expect(screen.queryByRole('option', { name: /Ghost ant/ })).not.toBeInTheDocument();
  fireEvent.change(screen.getByLabelText(/What the photo shows/), { target: { value: 'chinch-bug' } });
  fireEvent.change(screen.getByLabelText('Photo'), { target: { files: [new File(['x'], 'x.jpg', { type: 'image/jpeg' })] } });
  const save = screen.getByRole('button', { name: 'Save' });
  expect(save).toBeDisabled();
  fireEvent.click(screen.getByRole('checkbox'));
  fireEvent.submit(save.closest('form'));
  await waitFor(() => expect(answers['POST /admin/protocols/pest-photos']).toHaveBeenCalled());
  const { body } = answers['POST /admin/protocols/pest-photos'].mock.calls[0][0];
  expect([body.get('privacy_confirmed'), body.get('subject')]).toEqual(['true', 'chinch-bug']);
});
