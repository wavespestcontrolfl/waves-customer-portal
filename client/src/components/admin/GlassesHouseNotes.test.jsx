// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import GlassesHouseNotes from './GlassesHouseNotes';
import GlassesStatusPill from './GlassesStatusPill';
import { deleteHouseNote, saveHouseNotes } from '../../lib/glasses-house-notes';
import { HOME_NOTE_SAVED_EVENT } from '../../lib/home-note';

vi.mock('../../lib/adminAuth', async (original) => ({ ...(await original()), getAdminAuthToken: () => 'token', getAdminUser: () => ({ id: signedIn }) }));

// A small server: one home note per visit, with the real stale check.
let signedIn = 'staff-1';
let queue, homes, saves, posted, beforeSave, words;
const send = (detail, name = 'wavesadmin:glasses') => window.dispatchEvent(new CustomEvent(name, { detail }));
const item = (id, stopId = 'visit-a') => ({ id, kind: 'house_note', stopId, note: 'Test Home', status: 'saved_local', takenBy: 'staff-1', customerId: stopId.replace('visit', 'home') });
const encode = (text) => btoa(String.fromCharCode(...new TextEncoder().encode(text)));
const NATIVE = {
  glassesStatus: () => ({ connected: true }),
  glassesQueueList: () => ({ items: queue.map((entry) => ({ ...entry })) }),
  glassesQueueRead: ({ id }) => ({ dataBase64: encode(words[id]) }),
  glassesQueueMarkStatus: ({ id, status }) => { Object.assign(queue.find((entry) => entry.id === id), { status }); },
  glassesQueueDelete: ({ id }) => { queue = queue.filter((entry) => entry.id !== id); },
};
const answer = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const homeNote = (body, revision = 1) => ({ id: 'note-1', body, revision });

beforeEach(() => {
  localStorage.removeItem('waves:glasses-notes-added');
  signedIn = 'staff-1'; queue = []; saves = []; posted = []; beforeSave = null; words = {};
  homes = { 'visit-a': { note: null, customerId: 'home-a', editable: true }, 'visit-b': { note: homeNote('Side gate sticks.'), customerId: 'home-b', editable: true } };
  window.webkit = { messageHandlers: { wavesAdmin: { postMessage: (msg) => {
    posted.push(msg);
    if (msg.type === 'capabilities') return send({ requestId: msg.requestId, capabilities: ['glasses'] }, 'wavesadmin:capabilities');
    return send({ requestId: msg.requestId, status: 'ok', ...NATIVE[msg.type]?.(msg) });
  } } } };
  vi.stubGlobal('fetch', vi.fn(async (url, options = {}) => {
    const home = homes[url.match(/schedule\/([^/]+)\/home-note/)[1]];
    if (home.status) return answer(home.status, { error: 'refused' });
    if (options.method !== 'PUT') return answer(200, home);
    beforeSave?.(home); beforeSave = null;
    const body = JSON.parse(options.body);
    saves.push(body);
    if (body.expectedNoteId !== (home.note?.id || null) || body.expectedRevision !== (home.note?.revision || 0) || body.expectedCustomerId !== home.customerId) {
      return answer(409, { error: 'Someone else changed this note.', code: 'note_changed', note: home.note });
    }
    home.note = body.body ? homeNote(body.body, (home.note?.revision || 0) + 1) : null;
    return answer(200, { note: home.note });
  }));
});
afterEach(() => { cleanup(); delete window.webkit; vi.unstubAllGlobals(); });

describe('notes spoken into the glasses', () => {
  it('of somebody else on this phone wait for them, and are not shown', async () => {
    queue = [{ ...item('1'), takenBy: 'staff-2' }, { ...item('2'), takenBy: undefined }];
    words = { 1: 'Gate 1234', 2: 'Gate 5678' };
    expect(await saveHouseNotes()).toEqual([]);
    expect(queue).toHaveLength(2);
    expect(saves).toEqual([]);
    expect(posted.some((msg) => msg.type === 'glassesQueueRead')).toBe(false);
  });

  it('are not saved or shown when somebody else signs in while the server answers', async () => {
    queue = [item('1')];
    words = { 1: 'Gate 1234' };
    const { fetch } = globalThis;
    vi.stubGlobal('fetch', vi.fn(async (...args) => { const got = await fetch(...args); signedIn = 'staff-2'; return got; }));
    expect(await saveHouseNotes()).toEqual([]);
    expect(saves).toEqual([]);
    expect(queue).toMatchObject([{ id: '1', status: 'saved_local' }]);
  });

  it('never go to another customer when the visit has moved', async () => {
    queue = [item('1')];
    words = { 1: 'Gate 1234' };
    homes['visit-a'].customerId = 'home-b';
    const [result] = await saveHouseNotes();
    expect(result).toMatchObject({ saved: false, reason: expect.stringContaining('another customer') });
    expect(saves).toEqual([]);
    expect(queue).toHaveLength(1);
  });

  it('go under the note of their own home, leave the phone, and tell the open visit', async () => {
    queue = [item('1'), item('2', 'visit-b')];
    words = { 1: 'The dog is in the back yard.', 2: 'Señora López: key under the mat' };
    const told = [];
    const listen = (event) => told.push(event.detail.serviceId);
    window.addEventListener(HOME_NOTE_SAVED_EVENT, listen);
    const results = await saveHouseNotes();
    window.removeEventListener(HOME_NOTE_SAVED_EVENT, listen);
    expect(results.map((note) => note.saved)).toEqual([true, true]);
    expect(homes['visit-a'].note.body).toBe('The dog is in the back yard.');
    expect(homes['visit-b'].note.body).toBe('Side gate sticks.\nSeñora López: key under the mat');
    expect(queue).toEqual([]);
    expect(told).toEqual(['visit-a', 'visit-b']);
  });

  it('never overwrites what somebody else just wrote', async () => {
    queue = [item('1', 'visit-b')]; words = { 1: 'Two cats inside.' };
    beforeSave = (home) => { home.note = homeNote('Side gate is fixed.', 2); };
    await saveHouseNotes();
    expect(saves).toHaveLength(2);
    expect(homes['visit-b'].note.body).toBe('Side gate is fixed.\nTwo cats inside.');
  });

  it('are not added twice when they are in the note already, and Undo cannot take that line away', async () => {
    queue = [item('1', 'visit-b')]; words = { 1: 'Two cats inside.' };
    homes['visit-b'].note = homeNote('Side gate sticks.\nTwo cats inside.', 2);
    render(<GlassesHouseNotes available />);
    expect(await screen.findByText('Saved to the home note: Test Home')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull();
    expect(saves).toEqual([]);
    expect(queue).toEqual([]);
  });

  it.each([
    ['a full note', (home) => { home.note = homeNote('x'.repeat(995)); }, /note is full/],
    ['a home he can no longer change', (home) => { home.editable = false; }, /no longer change/],
    ['a visit that is not his now', (home) => { home.status = 403; }, /no longer change/],
    ['no signal', (home) => { home.status = 500; }, /tries again/],
  ])('stay on the phone, and on the screen, with %s', async (_, change, reason) => {
    queue = [item('1')]; words = { 1: 'The dog is in the back yard.' };
    change(homes['visit-a']);
    render(<GlassesHouseNotes available />);
    expect(await screen.findByText(reason)).toBeInTheDocument();
    expect(screen.getByText('Note not saved: Test Home')).toBeInTheDocument();
    expect(screen.getByText('The dog is in the back yard.')).toBeInTheDocument();
    expect(saves).toEqual([]);
    expect(queue).toHaveLength(1);
    homes['visit-a'] = { note: null, customerId: 'home-a', editable: true };
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('Saved to the home note: Test Home')).toBeInTheDocument();
    expect(queue).toEqual([]);
  });

  it('can be undone, but not over a newer note', async () => {
    queue = [item('1', 'visit-b'), item('2')]; words = { 1: 'Two cats inside.', 2: 'Wrong house' };
    render(<GlassesHouseNotes available />);
    await screen.findByText('Wrong house');
    fireEvent.click(screen.getAllByRole('button', { name: 'Undo' })[1]);
    await waitFor(() => expect(screen.queryByText('Wrong house')).toBeNull());
    expect(homes['visit-a'].note).toBeNull();
    homes['visit-b'].note = homeNote('Somebody wrote this.', 7);
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    expect(await screen.findByText(/changed this note since/)).toBeInTheDocument();
    expect(homes['visit-b'].note.body).toBe('Somebody wrote this.');
    fireEvent.click(screen.getByRole('button', { name: 'OK' }));
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('for the same home offer Undo only for the last one', async () => {
    queue = [item('1'), item('2')]; words = { 1: 'Two cats inside.', 2: 'Wrong house' };
    render(<GlassesHouseNotes available />);
    await screen.findByText('Wrong house');
    expect(screen.getAllByRole('button', { name: 'Undo' })).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    await waitFor(() => expect(homes['visit-a'].note.body).toBe('Two cats inside.'));
  });

  const scratch = (id, target, stopId = 'visit-a') => ({ ...item(id, stopId), kind: 'house_note_scratch', note: target });

  it('thrown away before the page saw them are never saved', async () => {
    queue = [item('1', 'visit-b'), item('2', 'visit-b'), scratch('3', '1', 'visit-b')];
    words = { 1: 'Bathy dog.', 2: 'Two cats inside.', 3: 'Bathy dog.' };
    await saveHouseNotes();
    expect(homes['visit-b'].note.body).toBe('Side gate sticks.\nTwo cats inside.');
    expect(saves).toHaveLength(1);
    expect(queue).toEqual([]);
  });

  it('thrown away after they were saved leave the home note and the screen; what somebody added since stays', async () => {
    queue = [item('1', 'visit-b')]; words = { 1: 'Bathy dog.', 2: 'Bathy dog.' };
    render(<GlassesHouseNotes available />);
    await screen.findByText('Bathy dog.');
    homes['visit-b'].note = homeNote('Side gate sticks.\nBathy dog.\nKey under the mat.', 5);
    queue = [scratch('2', '1', 'visit-b')];
    act(() => { send({ event: 'houseNote', status: 'ok', stopId: 'visit-b' }); });
    await waitFor(() => expect(homes['visit-b'].note.body).toBe('Side gate sticks.\nKey under the mat.'));
    await waitFor(() => expect(screen.queryByText('Bathy dog.')).toBeNull());
    expect(queue).toEqual([]);
  });

  it('whose save got no answer can be in the home note all the same: thrown away there too', async () => {
    queue = [item('1')]; words = { 1: 'Bathy dog.', 2: 'Bathy dog.' };
    const { fetch } = globalThis;
    vi.stubGlobal('fetch', vi.fn(async (url, options) => { const got = await fetch(url, options); if (options?.method === 'PUT') throw new TypeError('Load failed'); return got; }));
    expect((await saveHouseNotes())[0].saved).toBe(false);
    vi.stubGlobal('fetch', fetch);
    expect(homes['visit-a'].note.body).toBe('Bathy dog.');
    queue.push(scratch('2', '1'));
    await saveHouseNotes();
    expect(homes['visit-a'].note).toBeNull();
    expect(queue).toEqual([]);
  });

  it('thrown away never take a line that was there before, also with the same words', async () => {
    homes['visit-b'].note = homeNote('Two cats inside.', 2);
    queue = [item('1', 'visit-b')]; words = { 1: 'Two cats inside.', 2: 'Two cats inside.' };
    await saveHouseNotes();
    queue = [scratch('2', '1', 'visit-b')];
    await saveHouseNotes();
    expect(homes['visit-b'].note.body).toBe('Two cats inside.');
    expect(saves).toEqual([]);
    expect(queue).toEqual([]);
  });

  it('not saved yet and not thrown away yet are still there after "Keep the note"', async () => {
    homes['visit-a'].status = 500;
    queue = [item('1')]; words = { 1: 'Bathy dog.', 2: 'Bathy dog.' };
    await saveHouseNotes();
    queue.push(scratch('2', '1'));
    render(<GlassesHouseNotes available />);
    fireEvent.click(await screen.findByRole('button', { name: 'Keep the note' }));
    await waitFor(() => expect(queue.map((entry) => entry.id)).toEqual(['1']));
    delete homes['visit-a'].status;
    await saveHouseNotes();
    expect(homes['visit-a'].note.body).toBe('Bathy dog.');
  });

  it('that cannot be thrown away say so and wait on the phone', async () => {
    queue = [scratch('2', '1', 'visit-b')]; words = { 2: 'Side gate sticks.' };
    homes['visit-b'].status = 500;
    render(<GlassesHouseNotes available />);
    expect(await screen.findByText('Note not scratched')).toBeInTheDocument();
    expect(queue).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'Keep the note' }));
    await waitFor(() => expect(screen.queryByText('Note not scratched')).toBeNull());
    expect(queue).toEqual([]);
    expect(homes['visit-b'].note.body).toBe('Side gate sticks.');
  });

  it('that are being saved are not discarded in the middle', async () => {
    queue = [item('1')]; words = { 1: 'Two cats inside.' };
    const saving = saveHouseNotes();
    expect(await deleteHouseNote({ id: '1' })).toBe(false);
    expect((await saving)[0].saved).toBe(true);
    queue = [item('2')];
    expect(await deleteHouseNote({ id: '2' })).toBe(true);
    expect(queue).toEqual([]);
  });

  it('are saved right after a hold while the page is open, and a deleted one is gone', async () => {
    render(<GlassesHouseNotes available />);
    await act(async () => {});
    queue = [item('1')]; words = { 1: 'Noise' }; homes['visit-a'].editable = false;
    act(() => { send({ event: 'houseNote', status: 'ok', stopId: 'visit-a' }); });
    fireEvent.click(await screen.findByRole('button', { name: 'Discard' }));
    let ask = await screen.findByRole('dialog');
    fireEvent.click(within(ask).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(queue).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
    ask = await screen.findByRole('dialog');
    fireEvent.click(within(ask).getByRole('button', { name: 'Discard' }));
    await waitFor(() => expect(screen.queryByText('Noise')).toBeNull());
    expect(queue).toEqual([]);
  });
});

describe('the glasses panel', () => {
  const open = (status) => {
    render(<GlassesStatusPill forceVisible initialStatus={{ connected: true, ...status }} />);
    fireEvent.click(screen.getByRole('button', { name: /Waves Vision glasses controls/i }));
  };
  it('asks for the microphone once, and only in an app that takes notes', async () => {
    open({ noteMicrophone: 'denied' });
    expect(screen.queryByText(/hold the glasses’ button/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Allow notes by voice' }));
    await waitFor(() => expect(posted.map((msg) => msg.type)).toContain('glassesAllowNotes'));
    act(() => { send({ event: 'deviceState', noteMicrophone: 'granted' }); });
    expect(screen.queryByRole('button', { name: 'Allow notes by voice' })).toBeNull();
    expect(screen.getByText(/hold the glasses’ button, let go/)).toBeInTheDocument();
    cleanup();
    open({});
    expect(screen.queryByText(/hold the glasses’ button/)).toBeNull();
  });
});
