// @vitest-environment jsdom
import React, { useRef, useState } from 'react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useSmsComposerDictation } from './SmsDictationAssist';

vi.mock('../../hooks/useSpeechDictation', () => ({
  default: () => ({
    supported: true,
    listening: false,
    starting: false,
    uploading: false,
    mode: 'upload',
    liveText: '',
    audioLevel: 0,
    elapsedSeconds: 0,
    toggle: vi.fn(),
    abandon: vi.fn(),
  }),
}));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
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
      <button type="button" onClick={dict.insertParagraphBreak}>Paragraph</button>
    </div>
  );
}

describe('useSmsComposerDictation', () => {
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
});
