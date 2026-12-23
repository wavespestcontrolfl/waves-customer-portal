// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const speech = {
  state: {},
  onTranscript: null,
  lastOptions: null,
  mounts: 0,
};

vi.mock('../../hooks/useSpeechDictation', () => ({
  default: (onTranscript, options) => {
    React.useEffect(() => { speech.mounts += 1; }, []);
    speech.onTranscript = onTranscript;
    speech.lastOptions = options;
    return speech.state;
  },
}));

import HomeNoteSection from './HomeNoteSection';

const PATH = '/admin/schedule/svc-1/home-note';
const NOTE = { id: 'note-1', body: 'Side gate sticks.', revision: 2, updatedAt: '2026-11-28T15:00:00.000Z', updatedByFirstName: 'Ada' };

function resetSpeech(overrides = {}) {
  speech.state = {
    supported: true,
    listening: false,
    recording: false,
    starting: false,
    uploading: false,
    mode: 'upload',
    liveText: '',
    elapsedSeconds: 0,
    audioLevel: 0,
    toggle: vi.fn(),
    cancel: vi.fn(),
    abandon: vi.fn(),
    ...overrides,
  };
}

beforeEach(() => { speech.mounts = 0; resetSpeech(); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const readsNote = () => vi.fn(async (_path, options) => ({ note: options ? { ...NOTE, revision: 3 } : NOTE, editable: true, customerId: 'cust-1' }));
const saved = (request) => request.mock.calls.filter(([, options]) => options?.method === 'PUT').map(([, options]) => JSON.parse(options.body).body);
const bar = () => screen.getByLabelText('About this home');

describe('HomeNoteSection voice dictation', () => {
  it('one tap records with this home\'s names; the check mark saves the words once they land', async () => {
    const request = readsNote();
    const view = () => <HomeNoteSection request={request} path={PATH} serviceId="svc-1" />;
    const { rerender } = render(view());
    fireEvent.click(await screen.findByRole('button', { name: 'Tap to talk' }));
    expect(speech.state.toggle).toHaveBeenCalledTimes(1);
    expect(bar()).toHaveAttribute('data-own-mic', 'true');
    expect(speech.lastOptions.dictationContext).toEqual({ customerId: 'cust-1', serviceId: 'svc-1' });
    expect(speech.lastOptions.uploadServiceId).toBe('svc-1');

    resetSpeech({ listening: true, recording: true, elapsedSeconds: 7 });
    rerender(view());
    fireEvent.click(screen.getByRole('button', { name: /stop dictation|done|finish/i }));
    resetSpeech({ uploading: true });
    rerender(view());
    act(() => { speech.onTranscript('Friendly lab inside.'); });
    expect(saved(request)).toEqual([]);
    resetSpeech();
    rerender(view());
    await waitFor(() => expect(saved(request)).toEqual(['Side gate sticks.\nFriendly lab inside.']));
  });

  it('words from a recording started before Edit never land in the opened note', async () => {
    const request = readsNote();
    render(<HomeNoteSection request={request} path={PATH} serviceId="svc-1" />);
    await screen.findByText(NOTE.body);
    const before = speech.lastOptions;
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    expect(bar()).toHaveValue(NOTE.body);
    // The mic was remounted, and the hook's own unmount drops the old recording's words.
    expect(speech.lastOptions).not.toBe(before);
    expect(speech.mounts).toBe(2);
  });

  it('a recording keeps its home and its visit while the brief refreshes, and a new stop ends it', () => {
    const request = vi.fn();
    const services = [{ id: 'svc-1', status: 'scheduled', customer_id: 'cust-1' }, { id: 'svc-2', status: 'scheduled', customer_id: 'cust-1' }];
    const carried = { brief: { homeNote: { note: NOTE, customerId: 'cust-1' } } };
    const view = (byService, stopKey = 'stop-1') => <HomeNoteSection request={request} stopKey={stopKey} services={services} byService={byService} />;
    const { rerender } = render(view({ 'svc-1': carried }));
    resetSpeech({ listening: true, recording: true });
    rerender(view({ 'svc-1': carried }));
    for (const refreshed of [{}, { 'svc-2': carried }]) {
      rerender(view(refreshed));
      expect(speech.lastOptions.uploadServiceId).toBe('svc-1');
      expect(speech.mounts).toBe(1);
    }
    rerender(view({ 'svc-2': carried }, 'stop-2'));
    expect(speech.mounts).toBeGreaterThan(1);
  });
});
