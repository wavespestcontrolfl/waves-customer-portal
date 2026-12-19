// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import React, { useRef, useState } from 'react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import SmsDictationAssist, { useSmsComposerDictation } from './SmsDictationAssist';

let mockDictationState = {
  supported: true,
  listening: false,
  recording: false,
  starting: false,
  uploading: false,
  mode: 'upload',
  liveText: '',
  audioLevel: 0,
  elapsedSeconds: 0,
  toggle: vi.fn(),
  abandon: vi.fn(),
};

vi.mock('../../hooks/useSpeechDictation', () => ({
  default: () => mockDictationState,
}));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  mockDictationState = {
    supported: true,
    listening: false,
    recording: false,
    starting: false,
    uploading: false,
    mode: 'upload',
    liveText: '',
    audioLevel: 0,
    elapsedSeconds: 0,
    toggle: vi.fn(),
    abandon: vi.fn(),
  };
});

function ComposerHarness() {
  const [msgBody, setMsgBody] = useState('Hello world');
  const smsComposerRef = useRef(null);
  const dict = useSmsComposerDictation({
    selectedCustomerId: 'cust-1',
    toNumber: '+19415550100',
    msgBody,
    smsComposerRef,
    setMsgBody,
  });
  return (
    <div>
      <textarea
        ref={smsComposerRef}
        aria-label="SMS body"
        value={msgBody}
        onChange={(e) => setMsgBody(e.target.value)}
      />
      <SmsDictationAssist dict={dict} msgBody={msgBody} onConfirmVoiceSend={vi.fn()} />
      <button type="button" onClick={dict.insertParagraphBreak}>Paragraph</button>
    </div>
  );
}

describe('useSmsComposerDictation & SmsDictationAssist', () => {
  test('insertParagraphBreak restores caret immediately after inserted blank line', async () => {
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      cb(0);
      return 1;
    });
    render(<ComposerHarness />);
    const textarea = screen.getByLabelText('SMS body');
    const setSelectionRange = vi.spyOn(textarea, 'setSelectionRange');
    textarea.focus();
    textarea.setSelectionRange(5, 5);
    setSelectionRange.mockClear();

    fireEvent.click(screen.getByRole('button', { name: 'Paragraph' }));

    await waitFor(() => expect(textarea.value).toBe('Hello\n\n world'));
    expect(setSelectionRange).toHaveBeenCalledWith(7, 7);
  });

  test('renders anchored full-width live preview and recording pill without mutating msgBody, and Esc cancels recording', () => {
    const abandon = vi.fn();
    mockDictationState = {
      ...mockDictationState,
      listening: true,
      recording: true,
      liveText: 'On my way to Lakewood Ranch now',
      audioLevel: 0.6,
      elapsedSeconds: 7,
      abandon,
    };

    render(<ComposerHarness />);
    expect(screen.getByLabelText('SMS body')).toHaveValue('Hello world');
    expect(screen.getByTestId('sms-dictation-recording-bar')).toBeInTheDocument();
    expect(screen.getByTestId('sms-dictation-live-strip')).toHaveTextContent('On my way to Lakewood Ranch now');

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(abandon).toHaveBeenCalledTimes(1);
  });
});
