// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';

// A stand-in for the phone's photo store: one photo per slot, and a save that can be made to fail.
const store = vi.hoisted(() => ({ photos: [], failSaves: false }));
vi.mock('../../lib/photo-local-queue', () => ({
  loadGuidedPhotoState: vi.fn(async () => ({ photos: [...store.photos], skips: {}, identity: null })),
  saveGuidedPhoto: vi.fn(async (_serviceId, entry) => {
    if (store.failSaves) throw new Error('Could not save photo on phone (storage full). Clear old photos and try again.');
    store.photos = [...store.photos.filter((photo) => photo.slot !== entry.slot), entry];
  }),
  removeGuidedSlot: vi.fn(async (_serviceId, slot) => { store.photos = store.photos.filter((photo) => photo.slot !== slot); }),
  clearGuidedPhotoQueue: vi.fn(async () => { store.photos = []; }),
}));
vi.mock('../../lib/completion-photo', () => ({
  prepareCompletionPhoto: vi.fn(async (file) => ({ data: `data:${file.name}`, name: file.name, capturedAt: null })),
}));

import { loadGuidedPhotoState } from '../../lib/photo-local-queue';
import { usePhotoSlotState } from './FastCompletePhotoSlots';

const SLOTS = [{ key: 'front', label: 'Front' }];
const openSheet = () => renderHook(() => usePhotoSlotState({ base: '/admin/dispatch/svc-1', slots: SLOTS }));
const photoFile = (name) => new File(['x'], name, { type: 'image/jpeg' });
// The read of the phone's copy that each opening starts.
const restored = () => act(async () => { await loadGuidedPhotoState.mock.results.at(-1).value; });

beforeEach(() => { store.photos = []; store.failSaves = false; });
afterEach(cleanup);

describe('usePhotoSlotState', () => {
  it('brings a slot photo back when the sheet is opened again', async () => {
    const first = openSheet();
    await act(async () => { await first.result.current.addPhoto('front', photoFile('first.jpg')); });
    first.unmount();

    const second = openSheet();
    await waitFor(() => expect(second.result.current.slots.front?.name).toBe('first.jpg'));
  });

  it('a retake the phone could not save stays on screen, and the photo it replaced does not come back', async () => {
    const first = openSheet();
    await act(async () => { await first.result.current.addPhoto('front', photoFile('first.jpg')); });
    store.failSaves = true;
    await act(async () => { await first.result.current.addPhoto('front', photoFile('retake.jpg')); });
    expect(first.result.current.slots.front.name).toBe('retake.jpg');
    expect(first.result.current.errors.front).toBeFalsy();
    first.unmount();

    const second = openSheet();
    await restored();
    expect(second.result.current.slots.front).toBeUndefined();
  });
});
