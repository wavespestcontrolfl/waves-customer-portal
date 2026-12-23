// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import HomeNoteSection from './HomeNoteSection';

class FakeSpeechRecognition {
  static instances = [];
  constructor() {
    this.continuous = false;
    this.interimResults = false;
    this.lang = '';
    this.onresult = null;
    this.onerror = null;
    this.onend = null;
    this.start = vi.fn();
    this.stop = vi.fn();
    this.abort = vi.fn();
    FakeSpeechRecognition.instances.push(this);
  }
}

function fireFinalResult(instance, text) {
  instance.onresult?.({
    resultIndex: 0,
    results: [{ isFinal: true, 0: { transcript: text }, length: 1 }],
  });
}

const PATH = '/admin/schedule/svc-1/home-note';
const NOTE = { id: 'note-1', body: 'Side gate sticks.', revision: 2, updatedAt: '2026-11-28T15:00:00.000Z', updatedByFirstName: 'Ada' };

beforeEach(() => {
  FakeSpeechRecognition.instances = [];
  delete window.SpeechRecognition;
  window.webkitSpeechRecognition = FakeSpeechRecognition;
  delete window.MediaRecorder;
  vi.stubGlobal('alert', vi.fn());
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete window.webkitSpeechRecognition;
});

const setup = async () => {
  const request = vi.fn(async (_path, options) => ({ note: options ? { ...NOTE, revision: 3 } : NOTE, editable: true, customerId: 'cust-1' }));
  render(<HomeNoteSection request={request} path={PATH} serviceId="svc-1" />);
  fireEvent.click(await screen.findByRole('button', { name: 'Tap to talk' }));
  const rec = FakeSpeechRecognition.instances[0];
  act(() => { rec.onstart?.(); });
  return { rec, puts: () => request.mock.calls.filter(([, options]) => options?.method === 'PUT') };
};

describe('HomeNoteSection with the browser\'s own speech recognition', () => {
  it('one tap records; the check mark saves what was said under the note, last words included', async () => {
    const { rec, puts } = await setup();
    fireEvent.click(screen.getByRole('button', { name: /stop dictation|done|finish/i }));
    act(() => {
      fireFinalResult(rec, 'Two friendly labs in the yard.');
      rec.onend();
    });
    await waitFor(() => expect(puts()).toHaveLength(1));
    expect(JSON.parse(puts()[0][1].body).body).toBe('Side gate sticks.\nTwo friendly labs in the yard.');
  });

  it('keeps recording when a refreshed Visit Brief comes back without the note', async () => {
    const request = vi.fn(async () => ({ note: { ...NOTE, revision: 3 }, editable: true, customerId: 'cust-1' }));
    const view = (brief) => <HomeNoteSection request={request} stopKey="stop-1" services={[{ id: 'svc-1', customer_id: 'cust-1' }]} byService={{ 'svc-1': { brief } }} />;
    const { rerender } = render(view({ homeNote: { note: NOTE, customerId: 'cust-1' } }));
    fireEvent.click(screen.getByRole('button', { name: 'Tap to talk' }));
    const rec = FakeSpeechRecognition.instances[0];
    act(() => { rec.onstart?.(); });
    rerender(view({}));
    fireEvent.click(screen.getByRole('button', { name: /stop dictation|done|finish/i }));
    act(() => {
      fireFinalResult(rec, 'Two friendly labs in the yard.');
      rec.onend();
    });
    await waitFor(() => expect(request).toHaveBeenCalledTimes(1));
    expect(request.mock.calls[0][0]).toBe(PATH);
    expect(JSON.parse(request.mock.calls[0][1].body).body).toBe('Side gate sticks.\nTwo friendly labs in the yard.');
  });

  it('a cancelled recording adds nothing', async () => {
    const { rec, puts } = await setup();
    fireEvent.click(screen.getByRole('button', { name: /cancel/i }));
    act(() => {
      fireFinalResult(rec, 'Should be dropped');
      rec.onend?.();
    });
    expect(screen.getByLabelText('About this home')).toHaveValue('');
    expect(puts()).toHaveLength(0);
  });
});
