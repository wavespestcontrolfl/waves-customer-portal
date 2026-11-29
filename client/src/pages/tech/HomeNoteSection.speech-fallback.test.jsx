// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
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

describe('HomeNoteSection SpeechRecognition fallback one-tap flow', () => {
  it('preserves final speech results when stopping via the editor Stop dictation button after one-tap Speak note', async () => {
    const request = vi.fn(async () => ({ note: NOTE, editable: true, customerId: 'cust-1' }));
    render(<HomeNoteSection request={request} path={PATH} serviceId="svc-1" />);

    // One-tap start unmounts the read-view Speak note button and mounts the editor mic button.
    fireEvent.click(await screen.findByRole('button', { name: /Speak note/i }));
    const rec = FakeSpeechRecognition.instances[0];
    expect(rec).toBeDefined();
    expect(rec.start).toHaveBeenCalledTimes(1);

    // Click inner label of the newly mounted editor Stop dictation button.
    const stopLabel = screen.getByText('Stop dictation');
    fireEvent.click(stopLabel);
    expect(rec.stop).toHaveBeenCalledTimes(1);

    // Browser delivers the trailing final result after stop(): must be kept, not discarded.
    act(() => {
      fireFinalResult(rec, 'Two friendly labs in the yard.');
      rec.onend();
    });
    expect(screen.getByLabelText('About this home')).toHaveValue('Side gate sticks. Two friendly labs in the yard.');
  });

  it('still discards trailing speech results when another button like Cancel is clicked', async () => {
    const request = vi.fn(async () => ({ note: NOTE, editable: true, customerId: 'cust-1' }));
    render(<HomeNoteSection request={request} path={PATH} serviceId="svc-1" />);

    fireEvent.click(await screen.findByRole('button', { name: /Speak note/i }));
    const rec = FakeSpeechRecognition.instances[0];
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(rec.stop).toHaveBeenCalled();

    act(() => {
      fireFinalResult(rec, 'Should be dropped');
      rec.onend();
    });
    expect(screen.queryByTestId('home-note-editor')).toBeNull();
  });
});
