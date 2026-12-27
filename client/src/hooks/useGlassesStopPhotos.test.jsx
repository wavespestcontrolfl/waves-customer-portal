// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import GlassesStatusPill from '../components/admin/GlassesStatusPill';
import VisitPhotoReview from '../components/tech/VisitPhotoReview';
import { isDraftOfStopPhoto, uploadStopPhotos } from '../lib/glasses-stop-photos';
import { activeGlassesVisit, isLastVisitOfDay, useGlassesActiveStop } from './useGlassesStopPhotos';

vi.mock('../lib/adminAuth', async (original) => ({ ...(await original()), getAdminAuthToken: () => 'token', getAdminUser: () => ({ id: 'staff-1' }) }));

let queue, visits, uploads, posted, answerUpload;
const send = (detail, name = 'wavesadmin:glasses') => window.dispatchEvent(new CustomEvent(name, { detail }));
const item = (id, stopId = 'visit-a', extra = {}) => ({ id, kind: 'service_photo', stopId, status: 'pending', createdAtISO: '2026-12-21T15:00:00Z', ...extra });

const NATIVE = {
  glassesStatus: () => ({ connected: true }),
  glassesQueueList: () => ({ items: queue.map((entry) => ({ ...entry })) }),
  glassesQueueRead: () => ({ dataBase64: btoa('jpeg') }),
  glassesQueueMarkStatus: ({ id, status }) => { Object.assign(queue.find((entry) => entry.id === id), { status }); },
  glassesQueueDelete: ({ id }) => { queue = queue.filter((entry) => entry.id !== id); },
};
beforeEach(() => {
  queue = []; uploads = []; posted = [];
  visits = { 'visit-a': { photos: [] }, 'visit-b': { photos: [] } };
  answerUpload = () => ({ ok: true, status: 200, json: async () => ({ photo: { id: 'p', staged: true } }) });
  window.webkit = { messageHandlers: { wavesAdmin: { postMessage: (msg) => {
    posted.push(msg);
    if (msg.type === 'capabilities') return send({ requestId: msg.requestId, capabilities: ['glasses'] }, 'wavesadmin:capabilities');
    return send({ requestId: msg.requestId, status: 'ok', ...NATIVE[msg.type]?.(msg) });
  } } } };
  vi.stubGlobal('fetch', vi.fn(async (url, options = {}) => {
    const id = url.match(/services\/([^/]+)\/photos/)[1];
    if (options.method === 'POST') { uploads.push({ id, body: options.body }); return answerUpload(id); }
    if (options.method === 'DELETE') { visits[id].photos = visits[id].photos.filter((photo) => !url.endsWith(`/${photo.id}`)); return { ok: true, json: async () => ({}) }; }
    return { ok: true, status: 200, json: async () => ({ staged: true, visit: { status: 'on_site', revision: id }, ...visits[id] }) };
  }));
});
afterEach(() => { cleanup(); delete window.webkit; vi.unstubAllGlobals(); });

describe('sending the saved photos', () => {
  it('sends each photo once to its own visit, then removes it from the phone', async () => {
    queue = [item('1'), item('2', 'visit-b')];
    // The app opening and coming back at the same moment is one run.
    await Promise.all([uploadStopPhotos(), uploadStopPhotos()]);
    expect(uploads.map((upload) => upload.id)).toEqual(['visit-a', 'visit-b']);
    expect(uploads[0].body.get('openVisitOnly')).toBe('true');
    expect(uploads[0].body.get('capturedAt')).toBe('2026-12-21T15:00:00Z');
    expect(JSON.parse(uploads[1].body.get('expectedVisit')).revision).toBe('visit-b');
    expect(queue).toEqual([]);
  });

  it('keeps a failed photo, sends the ones behind it, and sends it the next time', async () => {
    queue = [item('1'), item('2')];
    const good = answerUpload;
    answerUpload = () => { answerUpload = good; return { ok: false, status: 500, json: async () => ({ error: 'down' }) }; };
    const left = await uploadStopPhotos();
    expect(left.map((entry) => [entry.id, entry.status])).toEqual([['1', 'failed']]);
    expect(await uploadStopPhotos()).toEqual([]);
    expect(uploads).toHaveLength(3);
  });

  it('gives the last free place to the first photo that uploads', async () => {
    visits['visit-a'].photos = Array.from({ length: 9 }, (_, id) => ({ id }));
    queue = [item('1'), item('2'), item('3')];
    const good = answerUpload;
    answerUpload = () => { answerUpload = good; return { ok: false, status: 415, json: async () => ({ error: 'bad file' }) }; };
    expect((await uploadStopPhotos()).map((entry) => entry.id)).toEqual(['1', '3']);
  });

  it('only removes a photo that the server already has', async () => {
    queue = [item('1', 'visit-a', { status: 'verified' })];
    await uploadStopPhotos();
    expect(uploads).toEqual([]);
    expect(queue).toEqual([]);
  });

  it.each([
    ['is completed', { staged: false }],
    ['has 10 photos', { photos: Array.from({ length: 10 }, (_, id) => ({ id })) }],
  ])('holds the photo when the visit %s', async (_name, visit) => {
    visits['visit-a'] = visit;
    queue = [item('1')];
    expect(await uploadStopPhotos()).toHaveLength(1);
    expect(uploads).toEqual([]);
  });

  it('knows its own saved draft from the draft of another photo', () => {
    expect(isDraftOfStopPhoto({ fileName: 'glasses-1.jpg' }, item('1'))).toBe(true);
    expect(isDraftOfStopPhoto({ fileName: 'glasses-12.jpg' }, item('1'))).toBe(false);
    expect(isDraftOfStopPhoto({ fileName: 'IMG_1.jpg' }, item('1'))).toBe(false);
    expect(isDraftOfStopPhoto(null, item('1'))).toBe(false);
  });

  it('leaves clips and photos without a visit alone', async () => {
    queue = [item('1', 'visit-a', { kind: 'clip' }), item('2', null)];
    expect(await uploadStopPhotos()).toEqual([]);
    expect(uploads).toEqual([]);
    expect(queue).toHaveLength(2);
  });
});

describe('top bar', () => {
  it('sends on open, after a press and on return, and says what still waits', async () => {
    queue = [item('1')];
    render(<GlassesStatusPill />);
    await waitFor(() => expect(uploads).toHaveLength(1));
    queue = [item('2')];
    act(() => send({ event: 'stopPhoto', status: 'ok', stopId: 'visit-a' }));
    await waitFor(() => expect(uploads).toHaveLength(2));
    visits['visit-a'] = { staged: false };
    queue = [item('3')];
    act(() => { document.dispatchEvent(new Event('visibilitychange')); });
    fireEvent.click(await screen.findByRole('button', { name: /glasses controls/i }));
    expect(await screen.findByText('1 photo still on this phone. Open the visit, then Photos.')).toBeInTheDocument();
    expect(uploads).toHaveLength(2);
  });
});

describe('active visit', () => {
  const stop = (...statuses) => {
    const services = statuses.map((status, i) => ({ id: `visit-${i}`, status, customerName: 'Test Customer', customerId: 'home-a' }));
    return { services, primary: services[0] };
  };
  const Route = (props) => { useGlassesActiveStop(props.stop, { loading: !props.ready, services: props.services }); return null; };
  const sent = () => posted.filter((msg) => msg.type === 'glassesSetActiveStop').map((msg) => msg.stopId ?? null);

  it('is the visit on site, the main one first', () => {
    expect(activeGlassesVisit(stop('on_site', 'on_site')).id).toBe('visit-0');
    expect(activeGlassesVisit(stop('completed', 'on_site')).id).toBe('visit-1');
    expect(activeGlassesVisit(stop('en_route'))).toBeNull();
    expect(activeGlassesVisit(null)).toBeNull();
  });

  it('knows the last visit of the day, for the charge reminder', async () => {
    const here = stop('on_site', 'on_site');
    const other = (status, extra = {}) => ({ id: 'other', status, ...extra });
    expect(isLastVisitOfDay(here, here.services)).toBe(true);
    expect(isLastVisitOfDay(here, [...here.services, other('completed')])).toBe(true);
    expect(isLastVisitOfDay(here, [...here.services, other('confirmed')])).toBe(false);
    expect(isLastVisitOfDay(null, [other('completed')])).toBe(true);
    expect(isLastVisitOfDay(null, [other('on_site', { activeStagedHold: { status: 'pending' } })])).toBe(true);
    expect(isLastVisitOfDay(null, [other('en_route')])).toBe(false);
    expect(isLastVisitOfDay(null, [])).toBe(false);

    const last = () => posted.filter((msg) => msg.type === 'glassesSetActiveStop').map((msg) => msg.isLastOfDay);
    const view = render(<Route stop={here} services={here.services} ready />);
    await waitFor(() => expect(last()).toEqual([true]));
    // A visit is added later that day.
    view.rerender(<Route stop={here} services={[...here.services, other('confirmed')]} ready />);
    await waitFor(() => expect(last()).toEqual([true, false]));
  });

  it('starts and ends with the visit; a route that is loading ends nothing', async () => {
    const view = render(<Route stop={stop('on_site')} ready />);
    await waitFor(() => expect(sent()).toEqual(['visit-0']));
    expect(posted.find((msg) => msg.type === 'glassesSetActiveStop')).toMatchObject({ staffId: 'staff-1', customerId: 'home-a' });
    view.rerender(<Route stop={null} ready={false} />);
    await act(async () => {});
    expect(sent()).toEqual(['visit-0']);
    view.rerender(<Route stop={stop('completed')} ready />);
    await waitFor(() => expect(sent()).toEqual(['visit-0', null]));
    view.unmount();
    expect(sent()).toHaveLength(2);
  });
});

describe('photos in a finish form', () => {
  const photo = { id: 'p1', url: 'https://example.test/p1.jpg', staged: true };
  it('shows a photo that arrives while the form is open, and deletes it after a yes', async () => {
    render(<VisitPhotoReview visit={{ id: 'visit-a' }} />);
    await act(async () => {});
    expect(screen.queryByRole('region')).not.toBeInTheDocument();
    visits['visit-a'].photos = [photo];
    act(() => { window.dispatchEvent(new CustomEvent('waves:stop-photos', { detail: { serviceId: 'visit-a' } })); });
    fireEvent.click(await screen.findByRole('button', { name: 'Delete visit photo 1' }));
    expect(visits['visit-a'].photos).toHaveLength(1);
    fireEvent.click(await screen.findByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(screen.queryByText(/Photos on this visit/)).not.toBeInTheDocument());
    expect(visits['visit-a'].photos).toEqual([]);
  });

  it('says so when the list cannot be read, and Retry loads it', async () => {
    const good = fetch.getMockImplementation();
    fetch.mockImplementation(async () => { throw new Error('offline'); });
    render(<VisitPhotoReview visit={{ id: 'visit-a' }} />);
    const retry = await screen.findByRole('button', { name: 'Retry' });
    fetch.mockImplementation(good);
    visits['visit-a'].photos = [photo];
    fireEvent.click(retry);
    expect(await screen.findByText('Photos on this visit (1)')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
  });

  it('shows nothing for a completed visit', async () => {
    visits['visit-a'] = { staged: false, photos: [photo] };
    render(<VisitPhotoReview visit={{ id: 'visit-a' }} />);
    await act(async () => {});
    expect(screen.queryByText(/Photos on this visit/)).not.toBeInTheDocument();
  });
});
