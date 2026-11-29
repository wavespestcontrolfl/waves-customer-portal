// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import TechIntelligenceBar from './TechIntelligenceBar';
import { isEligibleBox } from '../../lib/dictationInsert';

const micRegistry = vi.hoisted(() => ({ byTitle: new Map() }));

vi.mock('./DictationButton', async () => {
  const { createElement, useEffect } = await import('react');
  return {
    default: (props) => {
      micRegistry.byTitle.set(props.title, props);
      useEffect(() => () => {
        props.onPendingChange?.(false);
        if (micRegistry.byTitle.get(props.title) === props) {
          micRegistry.byTitle.delete(props.title);
        }
      }, [props.title, props.onPendingChange]);
      return createElement('button', {
        type: 'button',
        'data-testid': `mic:${props.title}`,
        'aria-label': props.title,
        disabled: props.disabled,
      });
    },
  };
});

function ok(body) {
  return { ok: true, json: async () => body };
}

let queryResolvers;
let fetchMock;

async function mountBar() {
  const view = render(<TechIntelligenceBar />);
  const box = await screen.findByPlaceholderText('Ask anything...');
  return { ...view, box };
}

async function landAnswer(box, response = 'Next stop is 12 Example Way.') {
  fireEvent.change(box, { target: { value: "What's my next stop?" } });
  fireEvent.keyDown(box, { key: 'Enter' });
  await waitFor(() => expect(queryResolvers).toHaveLength(1));
  await act(async () => {
    queryResolvers[0](ok({ response, conversationHistory: [] }));
  });
  return screen.findByPlaceholderText('Follow up...');
}

beforeEach(() => {
  micRegistry.byTitle.clear();
  localStorage.setItem('waves_admin_token', 'tech-token');
  queryResolvers = [];
  fetchMock = vi.fn((url) => {
    if (String(url).includes('/query')) return new Promise((resolve) => queryResolvers.push(resolve));
    if (String(url).includes('/quick-actions')) {
      return Promise.resolve(ok({
        actions: [{ id: 'route', label: "Today's Route", prompt: "What's my route today?" }],
      }));
    }
    return Promise.resolve(ok({}));
  });
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  cleanup();
  micRegistry.byTitle.clear();
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('TechIntelligenceBar dictation', () => {
  it('renders DictationButton on Ask and follow-up boxes and marks both wrappers data-own-mic so FocusedBoxMic skips them', async () => {
    const { box, unmount } = await mountBar();

    expect(screen.getByTestId('mic:Dictate question')).toBeInTheDocument();
    expect(box.closest('[data-own-mic]')).not.toBeNull();
    expect(isEligibleBox(box)).toBe(false);

    const mainMic = micRegistry.byTitle.get('Dictate question');
    expect(mainMic.size).toBe(32);
    expect(mainMic.resendWanted()).toBe(true);

    const followUp = await landAnswer(box);
    expect(screen.getByTestId('mic:Dictate follow-up')).toBeInTheDocument();
    expect(followUp.closest('[data-own-mic]')).not.toBeNull();
    expect(isEligibleBox(followUp)).toBe(false);

    const followUpMic = micRegistry.byTitle.get('Dictate follow-up');
    expect(followUpMic.size).toBe(32);
    expect(followUpMic.resendWanted()).toBe(true);

    unmount();
    expect(mainMic.resendWanted()).toBe(false);
    expect(followUpMic.resendWanted()).toBe(false);
  });

  it('appends dictated words cleanly into empty and non-empty prompts and expands quick actions', async () => {
    const { box } = await mountBar();
    const mic = micRegistry.byTitle.get('Dictate question');

    // Whitespace-only transcript is a no-op and does not expand.
    act(() => { mic.onAppend('   '); });
    expect(box).toHaveValue('');
    expect(screen.queryByText("Today's Route")).not.toBeInTheDocument();

    // First dictated chunk fills empty prompt and expands the bar.
    act(() => { mic.onAppend('  check gate code  '); });
    expect(box).toHaveValue('check gate code');
    expect(await screen.findByText("Today's Route")).toBeInTheDocument();

    // Subsequent chunk separates by a single space when trailing text is non-whitespace.
    act(() => { mic.onAppend('for next stop'); });
    expect(box).toHaveValue('check gate code for next stop');

    // Trailing whitespace does not introduce a double space.
    fireEvent.change(box, { target: { value: 'check gate code ' } });
    act(() => { mic.onAppend('on arrival'); });
    expect(box).toHaveValue('check gate code on arrival');
  });

  it('holds submit (Go disabled and Enter blocked) while dictation is pending and submits once cleared', async () => {
    const { box } = await mountBar();
    const mainMic = micRegistry.byTitle.get('Dictate question');

    fireEvent.change(box, { target: { value: 'Can I spray right now?' } });
    const goButton = screen.getByRole('button', { name: 'Go' });
    expect(goButton).toBeEnabled();

    act(() => { mainMic.onPendingChange(true); });
    expect(goButton).toBeDisabled();

    fireEvent.click(goButton);
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(queryResolvers).toHaveLength(0);

    act(() => { mainMic.onPendingChange(false); });
    expect(goButton).toBeEnabled();

    fireEvent.keyDown(box, { key: 'Enter' });
    await waitFor(() => expect(queryResolvers).toHaveLength(1));
  });

  it('holds follow-up submit while pending and preserves main mic pending when follow-up clears', async () => {
    const { box } = await mountBar();
    const followUp = await landAnswer(box);
    const mainMic = micRegistry.byTitle.get('Dictate question');
    const followUpMic = micRegistry.byTitle.get('Dictate follow-up');

    fireEvent.change(followUp, { target: { value: 'Any gate code?' } });
    const goButtons = screen.getAllByRole('button', { name: 'Go' });
    expect(goButtons).toHaveLength(2);
    expect(goButtons[0]).toBeEnabled();
    expect(goButtons[1]).toBeEnabled();

    // Pending on follow-up mic disables both Go buttons and blocks Enter.
    act(() => { followUpMic.onPendingChange(true); });
    expect(goButtons[0]).toBeDisabled();
    expect(goButtons[1]).toBeDisabled();
    fireEvent.keyDown(followUp, { key: 'Enter' });
    expect(queryResolvers).toHaveLength(1);

    // Clearing follow-up pending re-enables Go buttons.
    act(() => { followUpMic.onPendingChange(false); });
    expect(goButtons[0]).toBeEnabled();
    expect(goButtons[1]).toBeEnabled();

    // If main mic is pending and user clears the response (unmounting follow-up mic),
    // main mic's pending hold must remain intact.
    act(() => { mainMic.onPendingChange(true); });
    fireEvent.click(screen.getByRole('button', { name: '✕' }));
    expect(screen.queryByPlaceholderText('Follow up...')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Go' })).toBeDisabled();
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(queryResolvers).toHaveLength(1);

    act(() => { mainMic.onPendingChange(false); });
    expect(screen.getByRole('button', { name: 'Go' })).toBeEnabled();
  });
});
