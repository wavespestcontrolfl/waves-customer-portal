// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import TechServicePhotosModal from './TechServicePhotosModal';

const VISIT = { customerId: 'customer-a', revision: 'revision-a', status: 'on_site' };
const TAKE = { name: 'Take with glasses' };
const STARTING = 'Starting the glasses camera…';
let uploads, photos, captures, holdUpload, queue, windowOpen;

const send = (detail, name = 'wavesadmin:glasses') => window.dispatchEvent(new CustomEvent(name, { detail }));
const push = detail => act(async () => { send(detail); });
const press = kind => push({ event: 'captureButton', press: kind });
// Answers the oldest open camera request, as the iPhone app does.
const answer = (detail = { status: 'ok', contentType: 'image/jpeg', dataBase64: btoa('jpeg-bytes') }) => act(async () => {
  send({ requestId: captures.shift().requestId, ...detail });
});

function installApp({ connected = true, capabilities = ['glasses'] } = {}) {
  window.webkit = { messageHandlers: { wavesAdmin: { postMessage: (msg) => {
    if (msg.type === 'capabilities') send({ requestId: msg.requestId, capabilities }, 'wavesadmin:capabilities');
    if (msg.type === 'glassesStatus') send({ requestId: msg.requestId, status: 'ok', connected });
    if (msg.type === 'glassesCapturePhoto') { captures.push(msg); captures.total += 1; }
    if (msg.type === 'glassesSetPhotoWindow') windowOpen.push(msg.open);
    if (msg.type === 'glassesQueueList') send({ requestId: msg.requestId, status: 'ok', items: queue });
    if (msg.type === 'glassesQueueRead') send({ requestId: msg.requestId, status: 'ok', dataBase64: btoa('queued') });
    if (msg.type === 'glassesQueueMarkStatus') send({ requestId: msg.requestId, status: 'ok' });
    if (msg.type === 'glassesQueueDelete') { queue = queue.filter((entry) => entry.id !== msg.id); send({ requestId: msg.requestId, status: 'ok' }); }
  } } } };
}
const openWindow = async (props) => {
  const view = render(<TechServicePhotosModal serviceId="visit-a" onClose={vi.fn()} {...props} />);
  await screen.findByText(photos.length ? `Attached (${photos.length})` : 'No photos yet.');
  await waitFor(() => expect(screen.getByLabelText('Choose service photo')).toBeEnabled());
  return view;
};

beforeEach(() => {
  uploads = []; photos = []; captures = Object.assign([], { total: 0 }); holdUpload = null; queue = []; windowOpen = [];
  vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
  vi.stubGlobal('fetch', vi.fn(async (url, options) => {
    if (url.endsWith('photo-marks')) return { ok: true, json: async () => ({ supported: false }) };
    if (options?.method === 'POST') {
      uploads.push({ url, body: options.body });
      await holdUpload;
      return { ok: true, json: async () => ({ photo: { id: 'photo-a', staged: true } }) };
    }
    return { ok: true, json: async () => ({ photos, visit: VISIT }) };
  }));
});
afterEach(() => { cleanup(); delete window.webkit; vi.unstubAllGlobals(); vi.restoreAllMocks(); });

it('adds no button and no glasses listener in a normal browser', async () => {
  const listen = vi.spyOn(window, 'addEventListener');
  await openWindow();
  expect(screen.queryByRole('button', TAKE)).not.toBeInTheDocument();
  expect(listen.mock.calls.filter(([name]) => String(name).startsWith('wavesadmin:'))).toEqual([]);
});

it('stays hidden in an app without glasses support', async () => {
  installApp({ capabilities: [] });
  await openWindow();
  await push({ event: 'deviceState', connected: true });
  expect(screen.queryByRole('button', TAKE)).not.toBeInTheDocument();
});

it('follows the live connection', async () => {
  installApp({ connected: false });
  await openWindow();
  expect(screen.queryByRole('button', TAKE)).not.toBeInTheDocument();
  await push({ event: 'deviceState', connected: true });
  expect(screen.getByRole('button', TAKE)).toBeEnabled();
  await push({ event: 'deviceState', connected: false });
  expect(screen.queryByRole('button', TAKE)).not.toBeInTheDocument();
});

it('uploads one JPEG with the chosen type and caption', async () => {
  installApp();
  await openWindow();
  fireEvent.click(screen.getByRole('button', { name: 'before', exact: true }));
  fireEvent.change(screen.getByPlaceholderText(/Front yard before treatment/), { target: { value: 'Lanai corner' } });
  fireEvent.click(await screen.findByRole('button', TAKE));
  expect(await screen.findByText(STARTING)).toBeInTheDocument();
  expect(screen.getByRole('button', TAKE)).toBeDisabled();
  expect(screen.getByRole('button', { name: /Add Photos/ })).toBeDisabled();
  await answer();
  await screen.findByText(/Photo saved — it will attach/);
  expect(screen.queryByText(STARTING)).not.toBeInTheDocument();
  expect(uploads).toHaveLength(1);
  expect(uploads[0].url).toContain('/api/tech/services/visit-a/photos');
  const { body } = uploads[0];
  expect(body.get('photo').type).toBe('image/jpeg');
  expect(body.get('photo').name).toMatch(/^glasses-\d+\.jpg$/);
  expect(body.get('photo').size).toBe('jpeg-bytes'.length);
  expect(body.get('photoType')).toBe('before');
  expect(body.get('caption')).toBe('Lanai corner');
});

it('takes one photo for a short press followed by a double press, and none for a hold', async () => {
  installApp();
  await openWindow();
  await screen.findByRole('button', TAKE);
  await press('hold');
  await press('doublePress');
  expect(captures.total).toBe(0);
  await press('shortPress');
  await press('doublePress');
  await press('shortPress');
  expect(captures.total).toBe(1);
  await answer();
  await screen.findByText(/Photo saved — it will attach/);
  expect(uploads).toHaveLength(1);
});

it('ignores a press while a photo is still saving', async () => {
  let release;
  holdUpload = new Promise((resolve) => { release = resolve; });
  installApp();
  await openWindow();
  await screen.findByRole('button', TAKE);
  fireEvent.change(screen.getByLabelText('Choose service photo'), { target: { files: [new File(['x'], 'phone.jpg', { type: 'image/jpeg' })] } });
  await waitFor(() => expect(uploads).toHaveLength(1));
  expect(screen.getByRole('button', TAKE)).toBeDisabled();
  await press('shortPress');
  expect(captures.total).toBe(0);
  await act(async () => { release(); });
});

it('blocks the button and the press at 10 photos', async () => {
  photos = Array.from({ length: 10 }, (_, i) => ({ id: `p${i}`, url: 'data:,', photo_type: 'after' }));
  installApp();
  await openWindow();
  expect(await screen.findByRole('button', TAKE)).toBeDisabled();
  await press('shortPress');
  expect(captures.total).toBe(0);
});

it('drops a photo that arrives after the window closed', async () => {
  installApp();
  const { unmount } = await openWindow();
  await screen.findByRole('button', TAKE);
  await press('shortPress');
  unmount();
  await answer();
  expect(uploads).toHaveLength(0);
  await press('shortPress');
  expect(captures.total).toBe(1);
});

it('drops a photo after a visit change, even when the first visit is open again', async () => {
  installApp();
  const { rerender } = await openWindow();
  await screen.findByRole('button', TAKE);
  await press('shortPress');
  rerender(<TechServicePhotosModal serviceId="visit-b" onClose={vi.fn()} />);
  await waitFor(() => expect(screen.getByRole('button', { name: /Add Photos/ })).toBeEnabled());
  expect(screen.getByRole('button', TAKE)).toBeDisabled();
  rerender(<TechServicePhotosModal serviceId="visit-a" onClose={vi.fn()} />);
  await answer();
  expect(uploads).toHaveLength(0);
  await waitFor(() => expect(screen.getByRole('button', TAKE)).toBeEnabled());
  await press('shortPress');
  await answer();
  await waitFor(() => expect(uploads).toHaveLength(1));
});

it.each([
  ['Photo capture requires a fresh parked GPS check before capturing.', 'Waiting for a parked GPS reading. Stand outside or near a window, then try again.'],
  ['Photo capture is locked while driving.', 'The glasses camera is off while you drive.'],
  ['Camera permission for Meta glasses was denied. Enable it in Meta AI.', 'Allow the camera for Waves in the Meta AI app, then try again.'],
  ['Photo capture is paused until glasses and iPhone cool down.', 'The glasses are too hot. Let them cool, then try again.'],
  ['DATSessionError 7', 'The glasses camera did not start. Put the glasses on and try again. If it fails twice, restart the glasses.'],
])('shows a plain line for "%s"', async (message, shown) => {
  installApp();
  await openWindow();
  fireEvent.click(await screen.findByRole('button', TAKE));
  await answer({ status: 'failed', message });
  expect(await screen.findByText(shown)).toBeInTheDocument();
  expect(screen.queryByText(message)).not.toBeInTheDocument();
  expect(uploads).toHaveLength(0);
  expect(screen.getByRole('button', TAKE)).toBeEnabled();
});

it('shows the plain error when the app sends an unreadable photo', async () => {
  installApp();
  await openWindow();
  fireEvent.click(await screen.findByRole('button', TAKE));
  await answer({ status: 'ok', dataBase64: '%%%' });
  expect(await screen.findByText(/glasses camera did not start/)).toBeInTheDocument();
  expect(uploads).toHaveLength(0);
});

it('claims the button while it is open, and leaves a press that the app took', async () => {
  installApp();
  const view = await openWindow();
  await push({ event: 'captureButton', press: 'shortPress', handledByApp: true });
  expect(captures.total).toBe(0);
  view.unmount();
  expect(windowOpen).toEqual([true, false]);
});

it('shows a photo held on the phone; only his tap adds it, and Delete removes it', async () => {
  installApp();
  queue = ['1', '2'].map((id) => ({ id, kind: 'service_photo', stopId: 'visit-a', status: 'pending', createdAtISO: '2026-12-21T15:00:00Z' }));
  vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: () => 'blob:x', revokeObjectURL: () => {} }));
  await openWindow();
  await screen.findByText('Still on this phone (2)');
  expect(uploads).toHaveLength(0);
  fireEvent.click(screen.getByRole('button', { name: 'Add glasses photo 1' }));
  await screen.findByText('Still on this phone (1)');
  expect(uploads).toHaveLength(1);
  fireEvent.click(screen.getByRole('button', { name: 'Delete glasses photo 1' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Delete' }));
  await waitFor(() => expect(queue).toEqual([]));
  expect(uploads).toHaveLength(1);
});

it('a full visit takes no more photos, but the ones on the phone can still be deleted', async () => {
  installApp();
  photos = Array.from({ length: 10 }, (_, id) => ({ id, photo_type: 'after', url: 'blob:y' }));
  queue = [{ id: '1', kind: 'service_photo', stopId: 'visit-a', status: 'pending', createdAtISO: '2026-12-21T15:00:00Z' }];
  vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: () => 'blob:x', revokeObjectURL: () => {} }));
  render(<TechServicePhotosModal serviceId="visit-a" onClose={vi.fn()} />);
  await screen.findByText('Still on this phone (1)');
  expect(screen.getByRole('button', { name: 'Add glasses photo 1' })).toBeDisabled();
  await waitFor(() => expect(screen.getByRole('button', { name: 'Delete glasses photo 1' })).toBeEnabled());
  fireEvent.click(screen.getByRole('button', { name: 'Delete glasses photo 1' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Delete' }));
  await waitFor(() => expect(queue).toEqual([]));
});
