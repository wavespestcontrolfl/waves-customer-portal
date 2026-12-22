// @vitest-environment jsdom
// The glasses menu in the top bar, the Today page's current visit, and the photo window together.
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import GlassesStatusPill from '../admin/GlassesStatusPill';
import { useGlassesActiveStop } from '../../hooks/useGlassesStopPhotos';

const visit = { id: 'visit-a', status: 'on_site', customerName: 'Test Customer' };
let uploads, flags, flagOk, capabilities;
const send = (detail, name = 'wavesadmin:glasses') => window.dispatchEvent(new CustomEvent(name, { detail }));

function Today({ service, loading = false }) {
  useGlassesActiveStop(service ? { services: [service], primary: service } : null, { loading });
  return null;
}
const page = (today) => <><GlassesStatusPill />{today}</>;
const openMenu = async () => fireEvent.click(await screen.findByRole('button', { name: /glasses controls/i }));
const openWindow = async (name) => {
  await openMenu();
  fireEvent.click(await screen.findByRole('button', { name }));
  const input = await screen.findByLabelText('Choose service photo', {}, { timeout: 5000 });
  await waitFor(() => expect(input).toBeEnabled());
  return input;
};
const choose = (input) => fireEvent.change(input, { target: { files: [new File(['jpeg'], 'a.jpg', { type: 'image/jpeg' })] } });

function installApp() {
  window.webkit = { messageHandlers: { wavesAdmin: { postMessage: (msg) => {
    if (msg.type === 'capabilities') return send({ requestId: msg.requestId, capabilities }, 'wavesadmin:capabilities');
    return send({ requestId: msg.requestId, status: 'ok', connected: true, items: [] });
  } } } };
}

beforeEach(() => {
  uploads = []; flags = []; flagOk = true; capabilities = ['glasses'];
  vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
  installApp();
  vi.stubGlobal('fetch', vi.fn(async (url, options = {}) => {
    if (url.endsWith('/field-flag')) { flags.push(JSON.parse(options.body)); return { ok: flagOk, status: flagOk ? 201 : 503, json: async () => ({}) }; }
    if (url.endsWith('photo-marks')) return { ok: true, json: async () => ({ supported: false }) };
    if (options.method === 'POST') { uploads.push(options.body); return { ok: true, json: async () => ({ photo: { id: `photo-${uploads.length}`, staged: true } }) }; }
    return { ok: true, json: async () => ({ photos: [], staged: true, visit: { status: 'on_site', revision: 'r' } }) };
  }));
});
afterEach(() => { cleanup(); delete window.webkit; vi.unstubAllGlobals(); vi.restoreAllMocks(); });

it('shows the two buttons only while Today has a visit on site', async () => {
  const { rerender } = render(page(<Today service={{ ...visit, status: 'en_route' }} />));
  await openMenu();
  expect(screen.queryByRole('button', { name: 'Damage Shield' })).toBeNull();
  rerender(page(<Today service={visit} />));
  expect(screen.getByRole('button', { name: 'Damage Shield' })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Callback Proof' })).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: /POV Clip/ })).toBeNull();
  rerender(page(<Today service={visit} loading />));
  expect(screen.getByRole('button', { name: 'Damage Shield' })).toBeInTheDocument();
  rerender(page(null));
  expect(screen.queryByRole('button', { name: 'Damage Shield' })).toBeNull();
});

it('explains the button press only in an app that saves it (1.12 and newer)', async () => {
  const { unmount } = render(page(null));
  await openMenu();
  expect(screen.getByText(/To save a photo: open the visit/)).toBeInTheDocument();
  unmount();
  delete window.webkit;
  capabilities = ['glasses', 'glassesStopPhotos'];
  installApp();
  render(page(null));
  await openMenu();
  expect(screen.getByText(/press the glasses’ button once/)).toBeInTheDocument();
  expect(screen.queryByText(/open the visit, tap Photos/)).toBeNull();
});

it('saves a Damage Shield photo as "before" and flags it to the office with its description', async () => {
  render(page(<Today service={visit} />));
  const input = await openWindow('Damage Shield');
  expect(screen.getByText('Test Customer')).toBeInTheDocument();
  fireEvent.change(screen.getByPlaceholderText(/Front yard/), { target: { value: 'Cracked paver' } });
  choose(input);
  expect(await screen.findByText('Office told about 1 photo.')).toBeInTheDocument();
  expect(uploads[0].get('photoType')).toBe('before');
  expect(flags).toEqual([{ kind: 'damage_shield', note: 'Cracked paver', serviceId: 'visit-a', photoMediaId: 'photo-1' }]);
});

it('says when the office was not told, and sends it again on a tap', async () => {
  flagOk = false;
  render(page(<Today service={visit} />));
  choose(await openWindow('Damage Shield'));
  const again = await screen.findByRole('button', { name: 'Tell the office again' });
  await waitFor(() => expect(again).toBeEnabled());
  flagOk = true;
  fireEvent.click(again);
  expect(await screen.findByText('Office told about 1 photo.')).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Tell the office again' })).toBeNull();
  expect(uploads).toHaveLength(1);
  expect(flags.map((flag) => flag.photoMediaId)).toEqual(['photo-1', 'photo-1']);
});

it('flags nothing for Callback Proof, or for another type picked in the Damage Shield window', async () => {
  render(page(<Today service={visit} />));
  choose(await openWindow('Callback Proof'));
  await waitFor(() => expect(uploads).toHaveLength(1));
  expect(uploads[0].get('photoType')).toBe('after');
  await waitFor(() => expect(screen.getByRole('button', { name: 'Close service photos' })).toBeEnabled());
  fireEvent.click(screen.getByRole('button', { name: 'Close service photos' }));
  const input = await openWindow('Damage Shield');
  fireEvent.click(screen.getByRole('button', { name: 'progress' }));
  choose(input);
  await waitFor(() => expect(uploads).toHaveLength(2));
  await screen.findByText(/Photo saved/);
  expect(flags).toEqual([]);
});

it('sends no typed description with several photos at once, as the window itself skips it', async () => {
  render(page(<Today service={visit} />));
  const input = await openWindow('Damage Shield');
  fireEvent.change(screen.getByPlaceholderText(/Front yard/), { target: { value: 'Cracked paver' } });
  fireEvent.change(input, { target: { files: ['a', 'b'].map((name) => new File([name], `${name}.jpg`, { type: 'image/jpeg' })) } });
  expect(await screen.findByText('Office told about 2 photos.')).toBeInTheDocument();
  expect(flags.map((flag) => [flag.photoMediaId, flag.note])).toEqual([
    ['photo-1', 'Photo of damage that was there before the work started.'],
    ['photo-2', 'Photo of damage that was there before the work started.'],
  ]);
});
