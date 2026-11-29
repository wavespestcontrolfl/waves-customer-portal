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

  it('abandons active recording when Visit Brief stopKey or customer changes mid-recording', () => {
    const abandon = vi.fn();
    resetSpeech({ listening: true, recording: true, abandon });
    const request = vi.fn();
    const s1 = [{ id: 'svc-1', status: 'scheduled', customer_id: 'cust-1' }];
    const b1 = { 'svc-1': { brief: { homeNote: { note: NOTE, customerId: 'cust-1' } } } };
    const { rerender } = render(
      <HomeNoteSection request={request} stopKey="stop-1" services={s1} byService={b1} />,
    );
    fireEvent.click(screen.getByRole('button', { name: /Speak note/i }));
    expect(screen.getByTestId('home-note-editor')).toBeInTheDocument();

    // Switching stopKey invalidates livePin during render; recording must still be abandoned.
    const s2 = [{ id: 'svc-2', status: 'scheduled', customer_id: 'cust-2' }];
    const b2 = { 'svc-2': { brief: { homeNote: { note: null, customerId: 'cust-2' } } } };
    rerender(<HomeNoteSection request={request} stopKey="stop-2" services={s2} byService={b2} />);
    expect(abandon).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('home-note-editor')).toBeNull();

    // Moving the pinned visit to another customer must also abandon active recording.
    abandon.mockClear();
    rerender(<HomeNoteSection request={request} stopKey="stop-1" services={s1} byService={b1} />);
    fireEvent.click(screen.getByRole('button', { name: /Speak note/i }));
    const moved = [{ id: 'svc-1', status: 'scheduled', customer_id: 'cust-9' }];
    rerender(<HomeNoteSection request={request} stopKey="stop-1" services={moved} byService={b1} />);
    expect(abandon).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('home-note-editor')).toBeNull();
  });

  it('rejects a cancelled upload transcript and resend even after reopening Edit on the same home', async () => {
    const request = vi.fn(async () => ({ note: NOTE, editable: true, customerId: 'cust-1' }));
    const { rerender } = render(<HomeNoteSection request={request} path={PATH} serviceId="svc-1" />);
    fireEvent.click(await screen.findByRole('button', { name: /Speak note/i }));

    // Stop recording -> clip is now uploading in flight.
    resetSpeech({ listening: false, recording: false, uploading: true });
    rerender(<HomeNoteSection request={request} path={PATH} serviceId="svc-1" />);
    expect(speech.lastOptions.resendWanted()).toBe(true);

    // User cancels while the upload is still in flight.
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(speech.lastOptions.resendWanted()).toBe(false);
    // Read-view Speak note stays disabled while the cancelled upload settles.
    expect(screen.getByRole('button', { name: /Transcribing/i })).toBeDisabled();

    // User reopens Edit for the SAME home before the cancelled upload returns.
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    expect(screen.getByLabelText('About this home')).toHaveValue('Side gate sticks.');
    expect(speech.lastOptions.resendWanted()).toBe(false);

    // Cancelled upload finishes late: must NOT append into the reopened draft.
    act(() => { speech.onTranscript('Words from cancelled recording'); });
    expect(screen.getByLabelText('About this home')).toHaveValue('Side gate sticks.');
  });

  it('still allows dictation after a 409 save conflict and Keep editing', async () => {
    const conflictErr = Object.assign(new Error('Conflict'), {
      status: 409,
      details: { note: { ...NOTE, body: 'Newer office text.', revision: 3 } },
    });
    const request = vi.fn(async (_url, opts) => {
      if (opts?.method === 'PUT') throw conflictErr;
      return { note: NOTE, editable: true, customerId: 'cust-1' };
    });
    render(<HomeNoteSection request={request} path={PATH} serviceId="svc-1" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Keep editing' }));
    fireEvent.click(screen.getByRole('button', { name: /Speak note/i }));
    act(() => { speech.onTranscript('Check back shed.'); });
    expect(screen.getByLabelText('About this home')).toHaveValue('Side gate sticks. Check back shed.');
  });

  it('keeps dictation serviceId pinned to the open edit when Visit Brief refreshes omit homeNote or switch grouped-stop members', () => {
    const request = vi.fn();
    const services = [
      { id: 'svc-1', status: 'scheduled', customer_id: 'cust-1' },
      { id: 'svc-2', status: 'scheduled', customer_id: 'cust-1' },
    ];
    const b1 = { 'svc-1': { brief: { homeNote: { note: NOTE, customerId: 'cust-1' } } } };
    const { rerender } = render(
      <HomeNoteSection request={request} stopKey="stop-1" services={services} byService={b1} />,
    );
    fireEvent.click(screen.getByRole('button', { name: /Speak note/i }));
    expect(speech.lastOptions.dictationContext).toEqual({ customerId: 'cust-1', serviceId: 'svc-1' });
    expect(speech.lastOptions.uploadServiceId).toBe('svc-1');

    // Refresh omits homeNote (e.g. transient lookup failure): dictation serviceId stays pinned to svc-1.
    rerender(<HomeNoteSection request={request} stopKey="stop-1" services={services} byService={{}} />);
    expect(speech.lastOptions.dictationContext).toEqual({ customerId: 'cust-1', serviceId: 'svc-1' });
    expect(speech.lastOptions.uploadServiceId).toBe('svc-1');

    // Refresh supplies homeNote from sibling grouped-stop member svc-2: dictation serviceId stays pinned to svc-1.
    const b2 = { 'svc-2': { brief: { homeNote: { note: NOTE, customerId: 'cust-1' } } } };
    rerender(<HomeNoteSection request={request} stopKey="stop-1" services={services} byService={b2} />);
    expect(speech.lastOptions.dictationContext).toEqual({ customerId: 'cust-1', serviceId: 'svc-1' });
    expect(speech.lastOptions.uploadServiceId).toBe('svc-1');
  });
});
