// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import TechInstantAnswers from './TechInstantAnswers';

const KINDS = [
  { kind: 'next_stop', label: 'Next stop' },
  { kind: 'access_notes', label: 'Access notes' },
];

const NEXT_STOP_CARD = {
  kind: 'next_stop',
  title: 'Next stop',
  lines: ['Customer: Pat Sample', 'Address: 12 Example Way, Venice'],
};

let originalSpeechSynthesis;
let originalUtterance;

function installSpeechMock() {
  const utterances = [];
  const events = [];
  const cancel = vi.fn(() => { events.push('cancel'); });
  const speak = vi.fn((utterance) => {
    events.push('speak');
    utterances.push(utterance);
  });

  class MockUtterance {
    constructor(text) {
      this.text = text;
      this.onend = null;
      this.onerror = null;
    }
  }

  Object.defineProperty(window, 'speechSynthesis', {
    configurable: true,
    writable: true,
    value: { cancel, speak },
  });
  Object.defineProperty(window, 'SpeechSynthesisUtterance', {
    configurable: true,
    writable: true,
    value: MockUtterance,
  });

  return { cancel, speak, utterances, events };
}

function makeTechFetch(cardResponse = NEXT_STOP_CARD) {
  return vi.fn(async (path) => {
    if (path === '/tech/answers') return { kinds: KINDS };
    if (typeof cardResponse === 'function') return cardResponse(path);
    return cardResponse;
  });
}

async function openNextStopCard(techFetch = makeTechFetch(), props = {}) {
  const view = render(
    <TechInstantAnswers
      techFetch={techFetch}
      expanded={true}
      response={null}
      loading={false}
      {...props}
    />,
  );
  const chip = await screen.findByRole('button', { name: 'Next stop' });
  fireEvent.click(chip);
  await screen.findByText('Close');
  return { ...view, techFetch };
}

beforeEach(() => {
  originalSpeechSynthesis = Object.getOwnPropertyDescriptor(window, 'speechSynthesis');
  originalUtterance = Object.getOwnPropertyDescriptor(window, 'SpeechSynthesisUtterance');
});

afterEach(() => {
  cleanup();
  if (originalSpeechSynthesis) Object.defineProperty(window, 'speechSynthesis', originalSpeechSynthesis);
  else delete window.speechSynthesis;
  if (originalUtterance) Object.defineProperty(window, 'SpeechSynthesisUtterance', originalUtterance);
  else delete window.SpeechSynthesisUtterance;
  vi.clearAllMocks();
});

describe('TechInstantAnswers read-aloud', () => {
  it('hides Read aloud when speechSynthesis is absent', async () => {
    delete window.speechSynthesis;
    delete window.SpeechSynthesisUtterance;

    await openNextStopCard();
    expect(screen.getByText('Customer: Pat Sample')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Read aloud' })).not.toBeInTheDocument();
  });

  it('hides Read aloud on error cards and empty-text cards', async () => {
    installSpeechMock();

    const failFetch = makeTechFetch(async () => { throw new Error('HTTP 500'); });
    const { unmount } = await openNextStopCard(failFetch);
    expect(screen.getByRole('alert')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Read aloud' })).not.toBeInTheDocument();
    unmount();

    const emptyFetch = makeTechFetch({ title: '  ', lines: ['', '   '] });
    await openNextStopCard(emptyFetch);
    expect(screen.queryByRole('button', { name: 'Read aloud' })).not.toBeInTheDocument();
  });

  it('speaks title and lines synchronously on click, toggles to Stop, and cancels on Stop', async () => {
    const speech = installSpeechMock();
    await openNextStopCard();

    const readBtn = screen.getByRole('button', { name: 'Read aloud' });
    expect(readBtn).toHaveAttribute('aria-pressed', 'false');

    // Synchronous invocation check: both cancel() and speak() must run inside the click turn.
    fireEvent.click(readBtn);
    expect(speech.events).toEqual(['cancel', 'speak']);
    expect(speech.utterances).toHaveLength(1);
    expect(speech.utterances[0].text).toBe('Next stop. Customer: Pat Sample. Address: 12 Example Way, Venice');

    const stopBtn = screen.getByRole('button', { name: 'Stop' });
    expect(stopBtn).toHaveAttribute('aria-pressed', 'true');

    fireEvent.click(stopBtn);
    expect(speech.cancel).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('button', { name: 'Read aloud' })).toHaveAttribute('aria-pressed', 'false');
  });

  it('cancels speech on Close, loading=true, and unmount only when this component started speaking', async () => {
    const speech = installSpeechMock();

    // Closing without ever reading aloud must not cancel unrelated speech.
    const { rerender, unmount } = await openNextStopCard();
    fireEvent.click(screen.getByRole('button', { name: 'Close answer' }));
    expect(speech.cancel).not.toHaveBeenCalled();

    // Re-open, read aloud, then Close -> must cancel.
    fireEvent.click(await screen.findByRole('button', { name: 'Next stop' }));
    await screen.findByText('Customer: Pat Sample');
    fireEvent.click(screen.getByRole('button', { name: 'Read aloud' }));
    expect(speech.cancel).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Close answer' }));
    expect(speech.cancel).toHaveBeenCalledTimes(2);

    // Re-open, read aloud, then loading becomes true -> must cancel and hide card.
    fireEvent.click(await screen.findByRole('button', { name: 'Next stop' }));
    await screen.findByText('Customer: Pat Sample');
    fireEvent.click(screen.getByRole('button', { name: 'Read aloud' }));
    expect(speech.cancel).toHaveBeenCalledTimes(3);
    rerender(
      <TechInstantAnswers
        techFetch={makeTechFetch()}
        expanded={true}
        response={null}
        loading={true}
      />,
    );
    expect(speech.cancel).toHaveBeenCalledTimes(4);
    expect(screen.queryByText('Customer: Pat Sample')).not.toBeInTheDocument();

    // Unmounting while not speaking must not cancel again.
    unmount();
    expect(speech.cancel).toHaveBeenCalledTimes(4);

    // Unmounting while actively speaking must cancel.
    const second = await openNextStopCard();
    fireEvent.click(screen.getByRole('button', { name: 'Read aloud' }));
    expect(speech.cancel).toHaveBeenCalledTimes(5);
    second.unmount();
    expect(speech.cancel).toHaveBeenCalledTimes(6);
  });

  it('ignores stale onend/onerror callbacks from an earlier utterance after restarting speech', async () => {
    const speech = installSpeechMock();
    await openNextStopCard();

    // Start utterance #1, stop it, immediately start utterance #2.
    fireEvent.click(screen.getByRole('button', { name: 'Read aloud' }));
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }));
    fireEvent.click(screen.getByRole('button', { name: 'Read aloud' }));
    expect(speech.utterances).toHaveLength(2);
    expect(screen.getByRole('button', { name: 'Stop' })).toBeInTheDocument();

    // Delayed onerror and onend from utterance #1 must NOT clear utterance #2's Stop state.
    act(() => {
      speech.utterances[0].onerror?.();
      speech.utterances[0].onend?.();
    });
    expect(screen.getByRole('button', { name: 'Stop' })).toBeInTheDocument();

    // Utterance #2's own onend clears speaking back to Read aloud.
    act(() => {
      speech.utterances[1].onend?.();
    });
    expect(screen.getByRole('button', { name: 'Read aloud' })).toBeInTheDocument();
  });

  it('routes Read aloud through native glasses bridge and responds to Siri voiceCommand events', async () => {
    const posted = [];
    window.webkit = {
      messageHandlers: {
        wavesAdmin: {
          postMessage: (msg) => {
            posted.push(msg);
            setTimeout(() => {
              if (msg.type === 'glassesConsumeVoiceCommand') {
                window.dispatchEvent(new CustomEvent('wavesadmin:glasses', {
                  detail: { requestId: msg.requestId, status: 'ok' },
                }));
              } else if (msg.type === 'glassesSpeak') {
                window.dispatchEvent(new CustomEvent('wavesadmin:glasses', {
                  detail: { requestId: msg.requestId, status: 'failed', message: 'Glasses audio is silenced while driving.' },
                }));
              }
            }, 0);
          },
        },
      },
    };
    const tf = vi.fn(async (path) => {
      if (path === '/tech/answers') return { kinds: KINDS };
      if (path === '/tech/answers/departure_check') {
        return { kind: 'departure_check', title: 'Departure check', lines: ['1 open service left'] };
      }
      return NEXT_STOP_CARD;
    });
    const voiceEvents = [];
    const onVoice = (e) => voiceEvents.push(e.detail);
    window.addEventListener('waves:voice-command', onVoice);
    try {
      render(<TechInstantAnswers techFetch={tf} expanded={true} response={null} loading={false} />);
      await screen.findByRole('button', { name: 'Close stop' });
      fireEvent.click(screen.getByRole('button', { name: 'Close stop' }));
      expect(voiceEvents).toEqual([{ command: 'close_stop', source: 'chip' }]);

      act(() => {
        window.dispatchEvent(new CustomEvent('wavesadmin:glasses', {
          detail: { event: 'voiceCommand', command: 'what_remains', source: 'siriIntent' },
        }));
      });
      await screen.findByText('1 open service left');
      fireEvent.click(screen.getByRole('button', { name: 'Read aloud' }));
      await screen.findByText('Glasses audio is silenced while driving.');
      expect(posted.some((m) => m.type === 'glassesSpeak' && m.privateOnly === true)).toBe(true);
    } finally {
      window.removeEventListener('waves:voice-command', onVoice);
      delete window.webkit;
    }
  });
});
