// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const speech = {
  state: {},
  onTranscript: null,
  lastOptions: null,
};

vi.mock('../../hooks/useSpeechDictation', () => ({
  default: (onTranscript, options) => {
    speech.onTranscript = onTranscript;
    speech.lastOptions = options;
    return speech.state;
  },
}));

import HomeNoteSection, { appendHomeNoteText } from './HomeNoteSection';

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

beforeEach(() => { resetSpeech(); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('HomeNoteSection voice dictation', () => {
  it('appends spoken text with clean spacing', () => {
    expect(appendHomeNoteText('', 'Left gate sticks')).toBe('Left gate sticks');
    expect(appendHomeNoteText('Left gate sticks.', 'Two friendly dogs.')).toBe('Left gate sticks. Two friendly dogs.');
    expect(appendHomeNoteText('Line 1\n', 'Line 2')).toBe('Line 1\nLine 2');
  });

  it('opens editor and starts recording synchronously in 1 tap on Speak note, marks data-own-mic, and passes dictationContext', async () => {
    const request = vi.fn(async () => ({ note: NOTE, editable: true, customerId: 'cust-1' }));
    const { rerender } = render(<HomeNoteSection request={request} path={PATH} serviceId="svc-1" framed />);
    const speakBtn = await screen.findByRole('button', { name: /Speak note/i });
    fireEvent.click(speakBtn);

    expect(speech.state.toggle).toHaveBeenCalledTimes(1);
    const box = screen.getByLabelText('About this home');
    expect(box).toHaveAttribute('data-own-mic', 'true');
    expect(box).toHaveValue('Side gate sticks.');
    expect(speech.lastOptions.dictationContext).toEqual({ customerId: 'cust-1', serviceId: 'svc-1' });
    expect(speech.lastOptions.uploadServiceId).toBe('svc-1');

    // Simulate live recording state + timer ticks: editor must STAY open and Save stays disabled while recording.
    resetSpeech({ listening: true, recording: true, elapsedSeconds: 7, liveText: 'Friendly lab inside' });
    rerender(<HomeNoteSection request={request} path={PATH} serviceId="svc-1" framed />);
    expect(screen.getByTestId('home-note-editor')).toBeInTheDocument();
    expect(screen.getByTestId('home-note-recording-status')).toBeInTheDocument();
    expect(screen.getByText('Friendly lab inside')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Waiting for words/i })).toBeDisabled();

    // Simulate transcript returning after stop.
    resetSpeech({ listening: false, recording: false, uploading: false });
    rerender(<HomeNoteSection request={request} path={PATH} serviceId="svc-1" framed />);
    act(() => { speech.onTranscript('Friendly lab inside, knock first.'); });
    expect(screen.getByLabelText('About this home')).toHaveValue('Side gate sticks. Friendly lab inside, knock first.');
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();
  });

  it('abandons active recording on Cancel and ignores late transcripts after Cancel', async () => {
    const abandon = vi.fn();
    resetSpeech({ listening: true, recording: true, abandon });
    const request = vi.fn(async () => ({ note: NOTE, editable: true, customerId: 'cust-1' }));
    render(<HomeNoteSection request={request} path={PATH} serviceId="svc-1" />);
    fireEvent.click(await screen.findByRole('button', { name: /Speak note/i }));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(abandon).toHaveBeenCalledTimes(1);
    act(() => { speech.onTranscript('Late words after cancel'); });
    expect(screen.queryByTestId('home-note-editor')).toBeNull();
  });

  it('abandons active recording when switching to another stop path', async () => {
    const abandon = vi.fn();
    resetSpeech({ listening: true, recording: true, abandon });
    const request = vi.fn(async () => ({ note: NOTE, editable: true, customerId: 'cust-1' }));
    const { rerender } = render(<HomeNoteSection request={request} path="/admin/schedule/svc-1/home-note" serviceId="svc-1" />);
    fireEvent.click(await screen.findByRole('button', { name: /Speak note/i }));
    rerender(<HomeNoteSection request={request} path="/admin/schedule/svc-2/home-note" serviceId="svc-2" />);
    expect(abandon).toHaveBeenCalled();
    expect(screen.queryByTestId('home-note-editor')).toBeNull();
  });
});
