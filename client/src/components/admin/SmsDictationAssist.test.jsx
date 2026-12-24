// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import React, { useCallback, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import SmsDictationAssist, { replaceSuggestionWord, SmsMicButton, SmsTalkBarOverlay, SmsTalkComposer, useSmsComposerDictation } from './SmsDictationAssist';
import useSmsDraft from '../../hooks/useSmsDraft';

let lastTranscriptCallback = null;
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
  tidyAvailable: false,
  failedClip: null,
  retryFailedClip: vi.fn(),
  discardFailedClip: vi.fn(),
  toggle: vi.fn(),
  abandon: vi.fn(),
};

vi.mock('../../hooks/useSpeechDictation', () => ({
  default: (cb) => {
    lastTranscriptCallback = cb;
    return mockDictationState;
  },
}));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
  lastTranscriptCallback = null;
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
    tidyAvailable: false,
    toggle: vi.fn(),
    abandon: vi.fn(),
  };
});

function ComposerHarness({ undoBar = true }) {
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
        onChange={(e) => { setMsgBody(e.target.value); dict.clearTransient(); }}
      />
      <button type="button" onClick={dict.dictation.toggle}>Mic</button>
      <SmsTalkBarOverlay dict={dict} hasDraft={Boolean(msgBody.trim())} />
      <SmsDictationAssist dict={dict} undoBar={undoBar} />
    </div>
  );
}

describe('useSmsComposerDictation & SmsDictationAssist', () => {
  test('renders talk bar docked over a non-empty draft without mutating msgBody, and Esc cancels recording', () => {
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
    const overlay = screen.getByTestId('sms-talk-bar-overlay');
    expect(overlay).toHaveAttribute('data-docked', 'true');
    expect(screen.getByTestId('dictation-recording-status')).toHaveTextContent('0:07');
    expect(screen.getByTestId('dictation-live-words')).toHaveTextContent('On my way to Lakewood Ranch now');

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(abandon).toHaveBeenCalledTimes(1);
  });

  test('uses speech cancel handler on Escape and Cancel click when mode is speech', () => {
    const cancel = vi.fn();
    const abandon = vi.fn();
    mockDictationState = {
      ...mockDictationState,
      mode: 'speech',
      listening: true,
      recording: false,
      cancel,
      abandon,
    };

    render(<ComposerHarness />);
    fireEvent.keyDown(window, { key: 'Escape' });
    fireEvent.click(screen.getByRole('button', { name: 'Cancel dictation' }));
    expect(cancel).toHaveBeenCalledTimes(2);
    expect(abandon).not.toHaveBeenCalled();
  });

  test('supports optional 1-tap Tidy with Use raw text and Undo, ignores stale Tidy after manual edit, and renders no Send Now confirm', async () => {
    localStorage.setItem('waves_admin_token', 'staff-jwt');
    const fetchMock = vi.fn(async () => ({
      ok: true,
      json: async () => ({ text: 'See you tomorrow at 7 AM.', cleaned: true }),
    }));
    vi.stubGlobal('fetch', fetchMock);
    mockDictationState = { ...mockDictationState, tidyAvailable: true };

    render(<ComposerHarness />);
    const textarea = screen.getByLabelText('SMS body');
    textarea.focus();
    textarea.setSelectionRange(11, 11);

    await waitFor(() => expect(typeof lastTranscriptCallback).toBe('function'));
    lastTranscriptCallback('um see you tomorrow at 7 AM');

    await waitFor(() => expect(textarea).toHaveValue('Hello world um see you tomorrow at 7 AM'));
    expect(screen.queryByTestId('voice-send-confirm')).toBeNull();

    fireEvent.click(await screen.findByTestId('dictation-tidy-btn'));
    await waitFor(() => expect(textarea).toHaveValue('Hello world See you tomorrow at 7 AM.'));
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/tech/dictation/tidy?customer_id=cust-1&channel=sms',
      expect.objectContaining({ method: 'POST' }),
    );

    fireEvent.click(screen.getByRole('button', { name: 'Use raw text' }));
    expect(textarea).toHaveValue('Hello world um see you tomorrow at 7 AM');
  });

  test('a box with the Rewrite star shows no Tidy or Undo after a dictation', async () => {
    mockDictationState = { ...mockDictationState, tidyAvailable: true };
    render(<ComposerHarness undoBar={false} />);
    await waitFor(() => expect(typeof lastTranscriptCallback).toBe('function'));
    lastTranscriptCallback('um see you tomorrow');
    await waitFor(() => expect(screen.getByLabelText('SMS body').value).toContain('um see you tomorrow'));
    expect(screen.queryByTestId('dictation-undo-bar')).toBeNull();
  });

  test('clears Undo and Tidy after a programmatic edit (a suggestion) so Tidy cannot fire on stale state', async () => {
    mockDictationState = { ...mockDictationState, tidyAvailable: true };

    render(<ComposerHarness />);
    const textarea = screen.getByLabelText('SMS body');
    textarea.focus();
    textarea.setSelectionRange(11, 11);

    await waitFor(() => expect(typeof lastTranscriptCallback).toBe('function'));
    lastTranscriptCallback('Hi Toma, see you at 7 AM', {
      suggestions: [{ found: 'Toma', options: ['Thomas'] }],
    });

    await waitFor(() => expect(screen.getByTestId('dictation-tidy-btn')).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: 'Thomas' }));
    await waitFor(() => expect(screen.queryByTestId('dictation-tidy-btn')).toBeNull());
    expect(screen.queryByRole('button', { name: 'Undo dictation' })).toBeNull();
    expect(textarea).toHaveValue('Hello world Hi Thomas, see you at 7 AM');
  });

  test('unmounting while Tidy is in flight aborts the request and never writes to an external draft store', async () => {
    localStorage.setItem('waves_admin_token', 'staff-jwt');
    let resolveFetch;
    const fetchMock = vi.fn(() => new Promise((resolve) => { resolveFetch = resolve; }));
    vi.stubGlobal('fetch', fetchMock);
    mockDictationState = { ...mockDictationState, tidyAvailable: true };

    const externalWrites = [];
    function ExternalDraftHarness() {
      const [msgBody, setMsgBodyState] = useState('Hello');
      const smsComposerRef = useRef(null);
      const setMsgBody = useCallback((next) => {
        setMsgBodyState((prev) => {
          const val = typeof next === 'function' ? next(prev) : next;
          externalWrites.push(val);
          return val;
        });
      }, []);
      const dict = useSmsComposerDictation({
        selectedCustomerId: 'cust-1',
        toNumber: '+19415550100',
        msgBody,
        smsComposerRef,
        setMsgBody,
      });
      return (
        <div>
          <textarea ref={smsComposerRef} aria-label="SMS body" value={msgBody} onChange={(e) => setMsgBody(e.target.value)} />
          <SmsDictationAssist dict={dict} undoBar />
        </div>
      );
    }

    const { unmount } = render(<ExternalDraftHarness />);
    await waitFor(() => expect(typeof lastTranscriptCallback).toBe('function'));
    lastTranscriptCallback('um see you soon');
    await waitFor(() => expect(screen.getByTestId('dictation-tidy-btn')).toBeInTheDocument());

    fireEvent.click(screen.getByTestId('dictation-tidy-btn'));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const writesBeforeUnmount = externalWrites.length;
    const abortSignal = fetchMock.mock.calls[0][1]?.signal;

    unmount();
    expect(abortSignal?.aborted).toBe(true);

    resolveFetch({ ok: true, json: async () => ({ text: 'See you soon.', cleaned: true }) });
    await Promise.resolve();
    await Promise.resolve();
    expect(externalWrites.length).toBe(writesBeforeUnmount);
  });

  test('Tidy refreshes money warnings so Use $60 replaces capitalized tidied text', async () => {
    localStorage.setItem('waves_admin_token', 'staff-jwt');
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        text: 'Sixty dollars per application.',
        cleaned: true,
        money: { changes: [{ from: 'Sixty dollars', to: '$60' }], ambiguous: [] },
      }),
    }));
    mockDictationState = { ...mockDictationState, tidyAvailable: true };

    render(<ComposerHarness />);
    const textarea = screen.getByLabelText('SMS body');
    fireEvent.change(textarea, { target: { value: '' } });

    await waitFor(() => expect(typeof lastTranscriptCallback).toBe('function'));
    lastTranscriptCallback('um sixty dollars per application', {
      money: { changes: [{ from: 'sixty dollars', to: '$60' }], ambiguous: [] },
    });

    await waitFor(() => expect(textarea).toHaveValue('um sixty dollars per application'));
    fireEvent.click(await screen.findByTestId('dictation-tidy-btn'));
    await waitFor(() => expect(textarea).toHaveValue('Sixty dollars per application.'));

    fireEvent.click(screen.getByRole('button', { name: 'Use $60' }));
    await waitFor(() => expect(textarea).toHaveValue('$60 per application.'));
  });

  test('with production useSmsDraft store: consecutive dictations and Tidy keep Undo/Use raw text and deduplicate unchanged money warnings', async () => {
    localStorage.setItem('waves_admin_token', 'staff-jwt');
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        text: 'Total is sixty dollars.',
        cleaned: true,
        money: { changes: [{ from: 'sixty dollars', to: '$60' }], ambiguous: [] },
      }),
    }));
    mockDictationState = { ...mockDictationState, tidyAvailable: true };

    function ProdDraftHarness() {
      const { msgBody, setMsgBody } = useSmsDraft({ ownerId: 'admin-1', recipientKey: '+19415550199' });
      const smsComposerRef = useRef(null);
      const dict = useSmsComposerDictation({
        selectedCustomerId: 'cust-9',
        toNumber: '+19415550199',
        msgBody,
        smsComposerRef,
        setMsgBody,
      });
      return (
        <div>
          <textarea ref={smsComposerRef} aria-label="SMS body" value={msgBody} onChange={(e) => { setMsgBody(e.target.value); dict.clearTransient(); }} />
          <SmsDictationAssist dict={dict} undoBar />
        </div>
      );
    }

    render(<ProdDraftHarness />);
    const textarea = screen.getByLabelText('SMS body');
    await waitFor(() => expect(typeof lastTranscriptCallback).toBe('function'));

    // Consecutive dictations with useSmsDraft must keep Undo/Tidy alive.
    lastTranscriptCallback('Hi there.');
    await waitFor(() => expect(textarea).toHaveValue('Hi there.'));
    expect(screen.getByTestId('dictation-tidy-btn')).toBeInTheDocument();

    textarea.focus();
    textarea.setSelectionRange(9, 9);
    lastTranscriptCallback('um total is sixty dollars', {
      money: { changes: [{ from: 'sixty dollars', to: '$60' }], ambiguous: [] },
    });
    await waitFor(() => expect(textarea).toHaveValue('Hi there. um total is sixty dollars'));
    expect(screen.getByTestId('dictation-tidy-btn')).toBeInTheDocument();

    // Tidy keeps Use raw text + Undo dictation alive and never duplicates the unchanged money button.
    fireEvent.click(screen.getByTestId('dictation-tidy-btn'));
    await waitFor(() => expect(textarea).toHaveValue('Hi there. Total is sixty dollars.'));
    expect(screen.getByRole('button', { name: 'Use raw text' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Undo dictation' })).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: 'Use $60' })).toHaveLength(1);

    fireEvent.click(screen.getByRole('button', { name: 'Use raw text' }));
    await waitFor(() => expect(textarea).toHaveValue('Hi there. um total is sixty dollars'));
    // Restoring raw text also preserves the original money warning; repeated occurrences stay actionable until all are resolved.
    expect(screen.getByRole('button', { name: 'Use $60' })).toBeInTheDocument();

    // Repeated recordings each get their own fix button without corrupting a larger phrase like "one hundred sixty dollars".
    textarea.focus();
    textarea.setSelectionRange(textarea.value.length, textarea.value.length);
    lastTranscriptCallback('and one hundred sixty dollars next month', {
      money: { changes: [{ from: 'one hundred sixty dollars', to: '$160' }], ambiguous: [] },
    });
    await waitFor(() => expect(textarea).toHaveValue('Hi there. um total is sixty dollars and one hundred sixty dollars next month'));
    fireEvent.click(screen.getByRole('button', { name: 'Use $60' }));
    await waitFor(() => expect(textarea).toHaveValue('Hi there. um total is $60 and one hundred sixty dollars next month'));
    expect(screen.queryByRole('button', { name: 'Use $60' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Use $160' }));
    await waitFor(() => expect(textarea).toHaveValue('Hi there. um total is $60 and $160 next month'));

    // replaceSuggestionWord skips decimal measurements ("at 1.5") and never falls back to corrupt them when bare "at 1" is gone.
    expect(replaceSuggestionWord("I sprayed at 1.5 ounces per gallon. I'll return at 1.", 'at 1', 'at 1 PM'))
      .toBe("I sprayed at 1.5 ounces per gallon. I'll return at 1 PM.");
    expect(replaceSuggestionWord("I sprayed at 1.5 ounces per gallon.", 'at 1', 'at 1 PM'))
      .toBe("I sprayed at 1.5 ounces per gallon.");
    expect(replaceSuggestionWord("Come at 1 PM. Return at 1.", 'at 1', 'at 1 AM'))
      .toBe("Come at 1 PM. Return at 1 AM.");
  });

  test('money fix targets the standalone amount even when a larger amount precedes it, and Undo restores replaced-selection warnings', async () => {
    render(<ComposerHarness />);
    const textarea = screen.getByLabelText('SMS body');
    fireEvent.change(textarea, { target: { value: '' } });
    await waitFor(() => expect(typeof lastTranscriptCallback).toBe('function'));

    lastTranscriptCallback('one hundred sixty dollars', {
      money: { changes: [{ from: 'one hundred sixty dollars', to: '$160' }], ambiguous: [] },
    });
    await waitFor(() => expect(textarea).toHaveValue('one hundred sixty dollars'));

    textarea.focus();
    textarea.setSelectionRange(textarea.value.length, textarea.value.length);
    lastTranscriptCallback('plus sixty dollars', {
      money: { changes: [{ from: 'sixty dollars', to: '$60' }], ambiguous: [] },
    });
    await waitFor(() => expect(textarea).toHaveValue('one hundred sixty dollars plus sixty dollars'));

    fireEvent.click(screen.getByRole('button', { name: 'Use $60' }));
    await waitFor(() => expect(textarea).toHaveValue('one hundred sixty dollars plus $60'));
    expect(screen.getByRole('button', { name: 'Use $160' })).toBeInTheDocument();

    // Replacing a selected dictated amount and tapping Undo restores its warning too.
    textarea.focus();
    textarea.setSelectionRange(0, 25);
    lastTranscriptCallback('fifty dollars', {
      money: { changes: [{ from: 'fifty dollars', to: '$50' }], ambiguous: [] },
    });
    await waitFor(() => expect(textarea).toHaveValue('fifty dollars plus $60'));
    expect(screen.queryByRole('button', { name: 'Use $160' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Undo dictation' }));
    await waitFor(() => expect(textarea).toHaveValue('one hundred sixty dollars plus $60'));
    expect(screen.getByRole('button', { name: 'Use $160' })).toBeInTheDocument();
  });

  test('renders inline Not transcribed retry bar and holds delayed dictation when user edits draft mid-upload', async () => {
    const retryFailedClip = vi.fn();
    const discardFailedClip = vi.fn();
    mockDictationState = {
      ...mockDictationState,
      failedClip: { message: 'The words did not come back.', retryable: true },
      retryFailedClip,
      discardFailedClip,
    };
    render(<ComposerHarness />);
    expect(screen.getByTestId('dictation-retry-bar')).toHaveTextContent('Not transcribed — The words did not come back.');
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(retryFailedClip).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
    expect(discardFailedClip).toHaveBeenCalledTimes(1);

    const textarea = screen.getByLabelText('SMS body');
    fireEvent.click(screen.getByRole('button', { name: 'Mic' }));
    fireEvent.change(textarea, { target: { value: 'Hello world — manual edit' } });

    await waitFor(() => expect(typeof lastTranscriptCallback).toBe('function'));
    lastTranscriptCallback('delayed dictated words');
    expect(await screen.findByTestId('dictation-pending-insert-bar')).toHaveTextContent('Draft changed while transcribing');
    expect(textarea).toHaveValue('Hello world — manual edit');

    fireEvent.click(screen.getByRole('button', { name: 'Insert recording' }));
    await waitFor(() => expect(textarea).toHaveValue('Hello world — manual edit delayed dictated words'));
  });

  test('excludes programmatic composer automation (links/translations) from outcome editDistance while counting typed edits', async () => {
    localStorage.setItem('waves_admin_token', 'staff-jwt');
    const fetchMock = vi.fn(async () => ({ ok: true, status: 204 }));
    vi.stubGlobal('fetch', fetchMock);

    function AutomationHarness() {
      const [msgBody, setMsgBody] = useState('');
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
            onChange={(e) => { setMsgBody(e.target.value); dict.clearTransient(); }}
          />
          <button type="button" onClick={() => setMsgBody((b) => `${b}\n\nReschedule here: https://example.com/r/abc`)}>
            Insert Link
          </button>
          <button type="button" onClick={() => dict.markSubmitted(msgBody.trim())}>Send</button>
          <SmsDictationAssist dict={dict} undoBar />
        </div>
      );
    }

    render(<AutomationHarness />);
    const textarea = screen.getByLabelText('SMS body');
    await waitFor(() => expect(typeof lastTranscriptCallback).toBe('function'));
    lastTranscriptCallback('See you Friday at 2 PM.');
    await waitFor(() => expect(textarea).toHaveValue('See you Friday at 2 PM.'));

    // Programmatic link insertion does NOT call clearTransient -> must count as 0 human editDistance.
    fireEvent.click(screen.getByRole('button', { name: 'Insert Link' }));
    await waitFor(() => expect(textarea.value).toContain('https://example.com/r/abc'));

    // Now make a 1-char human edit ("2 PM." -> "3 PM.") through textarea onChange.
    fireEvent.change(textarea, { target: { value: textarea.value.replace('2 PM.', '3 PM.') } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const [url, opts] = fetchMock.mock.calls[0];
    expect(url).toBe('/api/tech/dictation/outcome');
    expect(JSON.parse(opts.body)).toMatchObject({
      surface: 'sms',
      action: 'submitted',
      clips: 1,
      editDistance: 1,
    });
  });

  test('clicking any SMS dictation assist or mic button inside a form never triggers accidental form submit', () => {
    const onSubmit = vi.fn((e) => e.preventDefault());
    const dict = {
      dictation: {
        starting: false,
        recording: true,
        uploading: false,
        elapsedSeconds: 4,
        audioLevel: 0.5,
        liveText: '',
        tidyAvailable: true,
        failedClip: { message: 'The words did not come back.', retryable: true, kind: 'error' },
        retryFailedClip: vi.fn(),
        discardFailedClip: vi.fn(),
        abandon: vi.fn(),
      },
      undo: { prevBody: 'Hi', afterBody: 'Hi um sixty dollars', rawBody: 'Hi um sixty dollars', tidied: false },
      tidying: false,
      pendingInsert: { text: 'Later clip' },
      money: { changes: [{ from: 'sixty dollars', to: '$60' }], ambiguous: [] },
      suggestions: [{ found: 'Toma', options: ['Thomas'] }],
      dismissMoney: vi.fn(),
      applyMoneyChange: vi.fn(),
      applySuggestion: vi.fn(),
      dismissSuggestion: vi.fn(),
      tidyLast: vi.fn(),
      applyPendingInsert: vi.fn(),
      discardPendingInsert: vi.fn(),
      useRaw: vi.fn(),
      undoLast: vi.fn(),
    };

    const { container } = render(
      <form onSubmit={onSubmit}>
        <SmsMicButton dictation={dict.dictation} listening={false} disabled={false} onClick={vi.fn()} />
        <SmsTalkBarOverlay dict={dict} hasDraft={false} onFinish={vi.fn()} />
        <SmsDictationAssist dict={dict} undoBar />
      </form>,
    );

    const buttons = Array.from(container.querySelectorAll('button'));
    expect(buttons.length).toBeGreaterThanOrEqual(12);
    for (const btn of buttons) {
      expect(btn.getAttribute('type')).toBe('button');
      fireEvent.click(btn);
    }
    expect(onSubmit).not.toHaveBeenCalled();
  });
});

describe('SmsTalkComposer', () => {
  const idle = { hearing: false, dictation: { listening: false } };
  function Box({ initial = '' }) {
    const [text, setText] = useState(initial);
    return (
      <div role="dialog" aria-label="Customer record">
        <SmsTalkComposer dict={idle} hasDraft={Boolean(text)} dictationSupported extra={<button type="button">Links</button>}>
          {(inUse) => <textarea aria-label="Text" placeholder={inUse ? 'Type' : undefined} value={text} onChange={(e) => setText(e.target.value)} />}
        </SmsTalkComposer>
        <button type="button">Outside</button>
      </div>
    );
  }
  const press = (el) => { fireEvent.pointerDown(el); fireEvent.pointerUp(el); act(() => vi.advanceTimersByTime(300)); };
  const buttonsShown = () => Boolean(screen.queryByRole('button', { name: 'Links' }) && screen.queryByRole('button', { name: 'Start voice dictation' }));

  test('shows its words and buttons once tapped, and goes quiet after a press outside it', () => {
    vi.useFakeTimers();
    try {
      render(<Box />);
      expect(buttonsShown()).toBe(false);
      expect(screen.getByLabelText('Text')).not.toHaveAttribute('placeholder');
      fireEvent.focus(screen.getByLabelText('Text'));
      expect(buttonsShown()).toBe(true);
      expect(screen.getByLabelText('Text')).toHaveAttribute('placeholder', 'Type');
      press(screen.getByRole('button', { name: 'Links' }));
      expect(buttonsShown()).toBe(true);
      press(screen.getByRole('button', { name: 'Outside' }));
      expect(buttonsShown()).toBe(false);
    } finally { vi.useRealTimers(); }
  });

  test('keeps its buttons while it holds words, and while a dialog opened from it is used', () => {
    vi.useFakeTimers();
    const sheet = document.body.appendChild(document.createElement('div'));
    sheet.setAttribute('role', 'dialog');
    try {
      const { unmount } = render(<Box />);
      fireEvent.focus(screen.getByLabelText('Text'));
      press(sheet);
      expect(buttonsShown()).toBe(true);
      unmount();
      render(<Box initial="On my way" />);
      press(screen.getByRole('button', { name: 'Outside' }));
      expect(buttonsShown()).toBe(true);
    } finally { sheet.remove(); vi.useRealTimers(); }
  });

  test('a press on a button keeps the caret in the box; a press in a window opened from a button can take it', () => {
    const extra = <><button type="button">Links</button>{createPortal(<input aria-label="Photo note" />, document.body)}</>;
    render(<SmsTalkComposer dict={idle} hasDraft extra={extra}>{() => <textarea aria-label="Text" />}</SmsTalkComposer>);
    // fireEvent returns false when the press was prevented.
    expect(fireEvent.mouseDown(screen.getByRole('button', { name: 'Links' }))).toBe(false);
    expect(fireEvent.mouseDown(screen.getByLabelText('Photo note'))).toBe(true);
  });
});
