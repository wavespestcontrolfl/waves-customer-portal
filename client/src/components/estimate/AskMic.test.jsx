// @vitest-environment jsdom
import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '@testing-library/jest-dom/vitest';
import { EstimateAskBar } from '../../pages/EstimateViewPage';

const native = vi.hoisted(() => ({ app: false }));
vi.mock('../../native/platform', async (original) => ({ ...(await original()), isNativeApp: () => native.app }));

const stopTrack = vi.fn();
let getUserMedia;
class FakeRecorder {
  static isTypeSupported() { return true; }
  constructor(stream, options) { this.mimeType = options?.mimeType || ''; this.state = 'inactive'; }
  start() { this.state = 'recording'; }
  stop() {
    if (this.state !== 'recording') return;
    this.state = 'inactive';
    this.ondataavailable?.({ data: new Blob(['pcm'], { type: this.mimeType }) });
    this.onstop?.();
  }
}

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
let voice;
beforeEach(() => {
  voice = () => json({ text: 'Do you treat for ants?' });
  getUserMedia = vi.fn(async () => ({ getTracks: () => [{ stop: stopTrack }], getAudioTracks: () => [] }));
  vi.stubGlobal('MediaRecorder', FakeRecorder);
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia } });
  vi.stubGlobal('fetch', vi.fn(async (url) => (String(url).endsWith('/ask-voice') ? voice() : json({ answer: 'Yes, ants are covered.' }))));
});
afterEach(() => { native.app = false; cleanup(); vi.unstubAllGlobals(); vi.useRealTimers(); stopTrack.mockClear(); });

const mic = () => screen.queryByRole('button', { name: 'Say your question' });
const box = () => screen.getByLabelText('Ask Waves about this estimate');
const show = (props = {}) => render(<EstimateAskBar token="test-token" askToken="ask-token" askVoice {...props} />);
const calls = (end) => fetch.mock.calls.filter(([url]) => String(url).endsWith(end));

describe('the mic on an estimate', () => {
  it('asks the spoken question and leaves the words in the box', async () => {
    show();
    fireEvent.click(mic());
    fireEvent.click(await screen.findByRole('button', { name: 'Done talking' }));
    expect(await screen.findByText('Yes, ants are covered.')).toBeInTheDocument();
    expect(box()).toHaveValue('Do you treat for ants?');
    expect(JSON.parse(calls('/ask')[0][1].body).question).toBe('Do you treat for ants?');
    expect(calls('/ask-voice')[0][1].headers['X-Estimate-Ask-Token']).toBe('ask-token');
    expect(stopTrack).toHaveBeenCalled();
  });

  it('sends nothing when cancelled, and turns the microphone off', async () => {
    show();
    fireEvent.click(mic());
    await screen.findByRole('button', { name: 'Done talking' });
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(mic()).toBeInTheDocument();
    expect(stopTrack).toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('turns the microphone off when the page goes away before it opened', async () => {
    let open;
    getUserMedia.mockImplementationOnce(() => new Promise((resolve) => { open = resolve; }));
    const { unmount } = show();
    fireEvent.click(mic());
    unmount();
    await act(async () => { open({ getTracks: () => [{ stop: stopTrack }] }); });
    expect(stopTrack).toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('stops by itself after 30 seconds and asks', async () => {
    vi.useFakeTimers();
    show();
    await act(async () => { fireEvent.click(mic()); });
    await act(async () => { await vi.advanceTimersByTimeAsync(30 * 1000); });
    vi.useRealTimers();
    await waitFor(() => expect(calls('/ask')).toHaveLength(1));
  });

  it('says what to do when the microphone is refused or the day is used up', async () => {
    getUserMedia.mockRejectedValueOnce(new Error('NotAllowedError'));
    show();
    fireEvent.click(mic());
    expect(await screen.findByText(/Your microphone is off for this page/)).toBeInTheDocument();
    voice = () => json({ error: 'Talking is not available right now. Type your question instead.' }, 429);
    fireEvent.click(mic());
    fireEvent.click(await screen.findByRole('button', { name: 'Done talking' }));
    expect(await screen.findByText('Talking is not available right now. Type your question instead.')).toBeInTheDocument();
    expect(calls('/ask')).toHaveLength(0);
  });

  it('turns the microphone off when the recorder will not start', async () => {
    vi.stubGlobal('MediaRecorder', class extends FakeRecorder { start() { throw new Error('NotSupportedError'); } });
    show();
    fireEvent.click(mic());
    expect(await screen.findByText(/Your microphone is off for this page/)).toBeInTheDocument();
    expect(stopTrack).toHaveBeenCalled();
  });

  it.each([['while recording', false], ['while the clip is sent', true]])('drops the clip when a sample question is asked %s', async (_when, sent) => {
    let answerVoice;
    voice = () => new Promise((resolve) => { answerVoice = () => resolve(json({ text: 'Do you treat for ants?' })); });
    show({ chips: ['Can you treat inside?'] });
    fireEvent.click(mic());
    const done = await screen.findByRole('button', { name: 'Done talking' });
    if (sent) { fireEvent.click(done); await waitFor(() => expect(calls('/ask-voice')).toHaveLength(1)); }
    fireEvent.click(screen.getByRole('button', { name: /Can you treat inside/ }));
    expect(await screen.findByText('Yes, ants are covered.')).toBeInTheDocument();
    await act(async () => { answerVoice?.(); });
    expect(calls('/ask').map(([, options]) => JSON.parse(options.body).question)).toEqual(['Can you treat inside?']);
    expect(stopTrack).toHaveBeenCalled();
  });

  it('asks with the plan picked when the words arrive', async () => {
    const { rerender } = show({ selectedFrequency: 'quarterly' });
    fireEvent.click(mic());
    const done = await screen.findByRole('button', { name: 'Done talking' });
    rerender(<EstimateAskBar token="test-token" askToken="ask-token" askVoice selectedFrequency="monthly" />);
    fireEvent.click(done);
    await waitFor(() => expect(calls('/ask')).toHaveLength(1));
    expect(JSON.parse(calls('/ask')[0][1].body).selectedFrequency).toBe('monthly');
  });

  it('is not there in the customer app', () => {
    native.app = true;
    show();
    expect(mic()).not.toBeInTheDocument();
  });

  it('is not there when the server did not offer it or the browser cannot record', () => {
    show({ askVoice: false });
    expect(mic()).not.toBeInTheDocument();
    cleanup();
    vi.stubGlobal('MediaRecorder', undefined);
    show();
    expect(mic()).not.toBeInTheDocument();
  });
});
