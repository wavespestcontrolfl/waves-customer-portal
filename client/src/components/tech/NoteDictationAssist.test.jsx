// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import React, { useCallback, useState } from 'react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { NoteDictationAssist, NOTE_CLIP_ERROR, useNoteClip } from './FastCompleteVoiceFill';

afterEach(cleanup);

function NoteHarness({ request, serviceId = 'svc-1', initial = '', onPendingChange }) {
  const [note, setNote] = useState(initial);
  const append = useCallback((t) => setNote((prev) => (prev.trim() ? `${prev.trimEnd()} ${t}` : t)), []);
  const clip = useNoteClip({ enabled: true, request, serviceId, onText: append, note, setNote, onPendingChange });
  return (
    <div>
      <textarea aria-label="Visit note" value={note} onChange={(e) => setNote(e.target.value)} />
      <button
        type="button"
        onClick={() => clip.onClip?.(new Blob(['audio-data'], { type: 'audio/webm' }), 5)}
      >
        Send Clip
      </button>
      <NoteDictationAssist clip={clip} />
    </div>
  );
}

describe('NoteDictationAssist & useNoteClip Phase 1 upgrades', () => {
  test('holds dropped clip in memory for manual Try again / Discard without auto-retrying', async () => {
    const request = vi.fn()
      .mockRejectedValueOnce(new Error('Load failed'))
      .mockResolvedValueOnce({ text: 'Used 2/3 gallon at 0.06%.', cleaned: true, rawText: 'Used two thirds gallon at point zero six percent.' });

    render(<NoteHarness request={request} />);
    await act(async () => { fireEvent.click(screen.getByText('Send Clip')); });

    expect(request).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('note-dictation-retry-bar')).toHaveTextContent(NOTE_CLIP_ERROR);

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Try again' })); });
    expect(request).toHaveBeenCalledTimes(2);
    expect(screen.getByLabelText('Visit note')).toHaveValue('Used 2/3 gallon at 0.06%.');
    expect(screen.queryByTestId('note-dictation-retry-bar')).toBeNull();
    expect(screen.getByTestId('note-dictation-undo-bar')).toBeInTheDocument();
  });

  test('supports Use raw text, Undo dictation, and clears Undo if tech edits note manually', async () => {
    const request = vi.fn().mockResolvedValue({
      text: 'Gate code 0047#.',
      cleaned: true,
      rawText: 'Gate code zero zero four seven pound.',
    });

    render(<NoteHarness request={request} initial="Front treated." />);
    await act(async () => { fireEvent.click(screen.getByText('Send Clip')); });
    expect(screen.getByLabelText('Visit note')).toHaveValue('Front treated. Gate code 0047#.');

    fireEvent.click(screen.getByRole('button', { name: 'Use raw text' }));
    expect(screen.getByLabelText('Visit note')).toHaveValue('Front treated. Gate code zero zero four seven pound.');
    expect(screen.queryByTestId('note-dictation-undo-bar')).toBeNull();

    // Dictate again, then make a manual edit — Undo must disappear so it never overwrites manual typing.
    await act(async () => { fireEvent.click(screen.getByText('Send Clip')); });
    expect(screen.getByTestId('note-dictation-undo-bar')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Visit note'), { target: { value: 'Manual edit wins.' } });
    expect(screen.queryByTestId('note-dictation-undo-bar')).toBeNull();
  });

  test('renders money warning and tap-to-fix chips and applies selected replacements', async () => {
    const request = vi.fn().mockResolvedValue({
      text: 'Treated perimeter for Thomas at 7:30, balance sixty-one thirty-three.',
      money: { changes: [{ from: 'sixty-one thirty-three', to: '$61.33' }], ambiguous: [] },
      suggestions: [{ kind: 'time', found: 'at 7:30', options: ['at 7:30 AM', 'at 7:30 PM'] }],
    });

    render(<NoteHarness request={request} />);
    await act(async () => { fireEvent.click(screen.getByText('Send Clip')); });

    expect(screen.getByTestId('note-dictation-money-warning')).toBeInTheDocument();
    expect(screen.getByTestId('note-dictation-suggestion-chips')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Use $61.33' }));
    fireEvent.click(screen.getByRole('button', { name: 'at 7:30 AM' }));
    expect(screen.getByLabelText('Visit note')).toHaveValue('Treated perimeter for Thomas at 7:30 AM, balance $61.33.');
  });

  test('propagates manual Try again into onPendingChange until the retried transcript is applied', async () => {
    let resolveRetry;
    const onPendingChange = vi.fn();
    const request = vi.fn()
      .mockRejectedValueOnce(new Error('Load failed'))
      .mockImplementationOnce(() => new Promise((resolve) => { resolveRetry = resolve; }));

    render(<NoteHarness request={request} onPendingChange={onPendingChange} />);
    await act(async () => { fireEvent.click(screen.getByText('Send Clip')); });
    expect(onPendingChange).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(onPendingChange).toHaveBeenCalledWith(true);

    await act(async () => { resolveRetry({ text: 'Retried note applied.' }); });
    expect(screen.getByLabelText('Visit note')).toHaveValue('Retried note applied.');
    expect(onPendingChange).toHaveBeenLastCalledWith(false);
  });
});
